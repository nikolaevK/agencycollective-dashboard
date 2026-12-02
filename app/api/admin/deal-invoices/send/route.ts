export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/adminSession";
import { findDealInvoiceMeta, updateDealInvoice, getDealInvoiceStatuses } from "@/lib/dealInvoices";
import { updateAdditionalInvoice } from "@/lib/dealAdditionalInvoices";
import { sendInvoiceEmail, isEmailConfigured } from "@/lib/invoice/emailService";
import { EMAIL_RE } from "@/lib/invoice/email";
import { findDeal, updateDeal } from "@/lib/deals";
import { scheduleRecordDealSent } from "@/lib/dealPrep";
import { scheduleDealGhlSync } from "@/lib/ghlDealSync";
import { claimDealSend, releaseDealSend } from "@/lib/dealSendClaim";
import {
  buildSendTargets,
  prefetchContractContext,
  sendDealContracts,
  type ContractSendMode,
} from "@/lib/dealContractSend";

export async function POST(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  if (!isEmailConfigured()) {
    return NextResponse.json({ error: "Email not configured" }, { status: 503 });
  }

  const t0 = Date.now();
  let claimedDealId: string | null = null;
  try {
    const formData = await req.formData();
    const invoiceId = formData.get("invoiceId") as string;
    const email = formData.get("email") as string;
    const pdfFile = formData.get("pdf") as File;
    const sendContract = formData.get("sendContract") === "true";
    // "pending" (default): only contracts not out yet. "all": also re-issue the
    // ones already sent — the admin ticked "resend" in the drawer.
    const contractMode: ContractSendMode = formData.get("contractMode") === "all" ? "all" : "pending";
    const ccRaw = formData.getAll("cc").filter((v): v is string => typeof v === "string");

    // Invoice JSON piggybacked on the send — persisted alongside the sent
    // status so the client doesn't need a separate save round-trip first.
    const invoiceDataRaw = formData.get("invoiceData");
    const invoiceDataStr = typeof invoiceDataRaw === "string" ? invoiceDataRaw : null;
    const additionalInvoiceDataRaw = formData
      .getAll("additionalInvoiceData")
      .filter((v): v is string => typeof v === "string");

    // Additional invoice PDFs
    const additionalPdfFiles = formData.getAll("additionalPdfs") as File[];
    const additionalIdsRaw = formData.get("additionalInvoiceIds") as string | null;
    let additionalInvoiceIds: string[] = [];
    if (additionalIdsRaw) {
      try {
        const parsed = JSON.parse(additionalIdsRaw);
        if (Array.isArray(parsed)) {
          additionalInvoiceIds = parsed.filter((v): v is string => typeof v === "string");
        }
      } catch { /* ignore */ }
    }

    if (!invoiceId || !email || !pdfFile) {
      return NextResponse.json({ error: "invoiceId, email, and pdf required" }, { status: 400 });
    }

    // Shared address rule (no `<>`/spaces etc.) — this address also goes to DocuSeal.
    const emailRegex = EMAIL_RE;
    if (!emailRegex.test(email) || email.length > 254) {
      return NextResponse.json({ error: "Invalid email" }, { status: 400 });
    }

    // Same caps as the PATCH route — reject before anything is emailed
    for (const s of [invoiceDataStr, ...additionalInvoiceDataRaw]) {
      if (s == null) continue;
      if (s.length > 1_000_000) {
        return NextResponse.json({ error: "Invoice data too large" }, { status: 413 });
      }
      try {
        JSON.parse(s);
      } catch {
        return NextResponse.json({ error: "Invalid invoice data" }, { status: 400 });
      }
    }

    // Validate total size across all PDFs (25MB limit)
    let totalSize = pdfFile.size;
    for (const f of additionalPdfFiles) totalSize += f.size;
    if (totalSize > 25 * 1024 * 1024) {
      return NextResponse.json({ error: "Total PDF size exceeds 25MB" }, { status: 413 });
    }
    if (pdfFile.size > 10 * 1024 * 1024) {
      return NextResponse.json({ error: "PDF too large" }, { status: 413 });
    }

    const tParsed = Date.now();
    const invoice = await findDealInvoiceMeta(invoiceId);
    if (!invoice) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
    const tInvoice = Date.now();

    // One send per deal at a time: the email and the DocuSeal submissions are
    // not idempotent, so an overlapping send (double click, a second admin, a
    // retry while this one is still running) would email the client twice and
    // leave two live signing links. Released in `finally`.
    if (!(await claimDealSend(invoice.dealId))) {
      return NextResponse.json(
        { error: "This deal's proposal is already being sent — wait a moment, then check its status before sending again.", code: "send_in_progress" },
        { status: 409 }
      );
    }
    claimedDealId = invoice.dealId;

    // The contracts to send alongside: the primary (if eligible) + additionals
    // with a template.
    const targets = sendContract ? await buildSendTargets(invoice.dealId, contractMode) : [];
    const anyContractEligible = targets.length > 0;

    const buffer = Buffer.from(await pdfFile.arrayBuffer());
    const safeNumber = invoice.invoiceNumber.replace(/[\r\n\x00-\x1f]/g, "").slice(0, 100);

    // Build additional PDF buffers (invoiceData aligned by index with the
    // files — the drawer appends both per entry in the same order)
    const additionalPdfs: Array<{ buffer: Buffer; invoiceNumber: string; id: string; invoiceData: string | null }> = [];
    for (let i = 0; i < additionalPdfFiles.length; i++) {
      const file = additionalPdfFiles[i];
      if (file.size > 10 * 1024 * 1024) {
        return NextResponse.json({ error: `Additional PDF ${i + 1} too large` }, { status: 413 });
      }
      const buf = Buffer.from(await file.arrayBuffer());
      const invNumber = file.name.replace(/^invoice-/, "").replace(/\.pdf$/, "") || `additional-${i + 1}`;
      additionalPdfs.push({
        buffer: buf,
        invoiceNumber: invNumber,
        id: additionalInvoiceIds[i] || "",
        invoiceData: additionalInvoiceDataRaw[i] ?? null,
      });
    }

    // Validate + dedupe CC emails; exclude the primary recipient (case-insensitive)
    // to prevent the client from being sent duplicate copies.
    const toLower = email.trim().toLowerCase();
    const ccEmails: string[] = [];
    const seenCc = new Set<string>([toLower]);
    for (const raw of ccRaw) {
      const v = raw.trim().toLowerCase();
      if (!v) continue;
      if (!emailRegex.test(v) || v.length > 254) {
        return NextResponse.json({ error: "Invalid CC email" }, { status: 400 });
      }
      if (seenCc.has(v)) continue;
      seenCc.add(v);
      ccEmails.push(v);
      // The closer is CC'd on top of the deal's up-to-10 additional CCs, so a
      // deal invoice legitimately carries 11 (was 10 — the last one silently
      // dropped).
      if (ccEmails.length >= 11) break;
    }

    // Kick off the contract context prefetch now so it overlaps the SMTP
    // send. DocuSeal submissions themselves are only created AFTER the email
    // succeeds — otherwise a failed email + retry would double-send signing
    // requests.
    const contractContextPromise = anyContractEligible
      ? prefetchContractContext(invoice.dealId, targets)
      : null;

    const tPrepared = Date.now();
    // The deal as it stands (its client email is compared below) and whether
    // this invoice already went out once — both index/small-row reads.
    const [dealBefore, invoiceStatuses] = await Promise.all([
      findDeal(invoice.dealId),
      getDealInvoiceStatuses([invoice.dealId]),
    ]);
    const sent = await sendInvoiceEmail(email, buffer, safeNumber, {
      includesContract: anyContractEligible,
      isResend: invoiceStatuses[invoice.dealId]?.status === "sent",
      cc: ccEmails.length > 0 ? ccEmails : undefined,
      additionalPdfs: additionalPdfs.length > 0
        ? additionalPdfs.map((p) => ({ buffer: p.buffer, invoiceNumber: p.invoiceNumber }))
        : undefined,
    });
    if (!sent) return NextResponse.json({ error: "Failed to send invoice email" }, { status: 500 });

    // The address the proposal went to IS the deal's client email from here
    // on: the deal's GHL lead is matched by it, later edits re-send it, and a
    // contract resend from the contract drawer uses it. (The drawer's email
    // used to live on the invoice only, so a corrected address never reached
    // the deal.) Written before the contracts go out — their GHL sync reads it.
    const emailChanged = !!dealBefore && (dealBefore.clientEmail ?? "").trim().toLowerCase() !== email.trim().toLowerCase();
    if (emailChanged) {
      await updateDeal(invoice.dealId, { clientEmail: email.trim() }).catch((err) =>
        console.error("[deal-invoices/send] Deal email update failed:", err instanceof Error ? err.message : err)
      );
    }
    const tEmail = Date.now();

    // Invoice DB updates and DocuSeal contract sends are independent — run
    // them concurrently. Both are best-effort: the email is already out.
    let dbWritesMs = 0;
    let contractsMs = 0;
    const [dbResults, contractOutcome] = await Promise.all([
      Promise.allSettled([
        updateDealInvoice(invoiceId, {
          ...(invoiceDataStr != null ? { invoiceData: invoiceDataStr } : {}),
          status: "sent",
          sentAt: new Date().toISOString(),
          incrementSentCount: true,
          sentBy: session.adminId,
          clientEmail: email,
          pdfData: buffer,
        }),
        ...additionalPdfs
          .filter((ap) => ap.id)
          .map((ap) =>
            updateAdditionalInvoice(ap.id, {
              ...(ap.invoiceData != null ? { invoiceData: ap.invoiceData } : {}),
              status: "sent",
              pdfData: ap.buffer,
            })
          ),
      ]).then((r) => { dbWritesMs = Date.now() - tEmail; return r; }),
      sendDealContracts(targets, contractContextPromise, email, invoice.dealId)
        .then((r) => { contractsMs = Date.now() - tEmail; return r; }),
    ]);

    // A contract send re-mirrors the lead itself; an invoice-only send to a
    // new address still needs the re-bind.
    if (emailChanged && contractOutcome.sent === 0) scheduleDealGhlSync(invoice.dealId, "deal changed");

    // What went out becomes a worked example for the deal-prep agent (with the
    // reviewer's corrections when the agent prepared it). Background, and only
    // once the primary invoice is recorded as sent; never affects this response.
    if (dbResults[0]?.status === "fulfilled") scheduleRecordDealSent(invoice.dealId);

    const dbFailures = dbResults.filter((r) => r.status === "rejected");
    if (dbFailures.length > 0) {
      for (const f of dbFailures) {
        console.error("[deal-invoices/send] DB update failed:", (f as PromiseRejectedResult).reason);
      }
    }

    // Phase timing — durations and counts only. parse = formData/PDF upload
    // read; email = SMTP round-trip (the contract-context prefetch overlaps
    // it); dbWrites/contracts run concurrently after the email.
    const tDone = Date.now();
    console.log(
      `[deal-invoices/send] timing totalMs=${tDone - t0} parseMs=${tParsed - t0} invoiceLookupMs=${tInvoice - tParsed} prepMs=${tPrepared - tInvoice} emailMs=${tEmail - tPrepared} dbWritesMs=${dbWritesMs} contractsMs=${contractsMs} pdfBytes=${totalSize} contracts=${contractOutcome.sent}/${targets.length}`
    );

    return NextResponse.json({
      success: true,
      invoiceSent: true,
      contractsSent: contractOutcome.sent,
      contractsFailed: contractOutcome.failed,
      contractError: contractOutcome.errors.length > 0 ? contractOutcome.errors.join("; ") : undefined,
      dbUpdateErrors: dbFailures.length > 0 ? dbFailures.length : undefined,
    });
  } catch (err) {
    console.error("[deal-invoices/send]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  } finally {
    if (claimedDealId) await releaseDealSend(claimedDealId);
  }
}
