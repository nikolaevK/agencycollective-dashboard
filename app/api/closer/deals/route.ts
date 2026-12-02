export const dynamic = "force-dynamic";
// A status→closed transition generates the deal's paperwork in the request;
// the GHL attendance push + funnel sync run in the background.
export const maxDuration = 30;

import { NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { readDealsByCloser, findDeal, deleteDeal, updateDeal, sanitizeCcEmails, type DealStatus } from "@/lib/deals";
import { setEventAttendance } from "@/lib/eventAttendance";
import { bestEffortPushAttendanceToGhl } from "@/lib/attendanceSync";
import { snapshotDealForGhl, scheduleDeletedDealGhlSync, scheduleDealGhlSync } from "@/lib/ghlDealSync";
import { getDealInvoiceStatuses, syncDealInvoiceEmail } from "@/lib/dealInvoices";
import { getDealContractStatuses } from "@/lib/dealContracts";
import { ensureDealPaperwork, dealPaperworkWasSent } from "@/lib/dealPaperwork";
import { scheduleDealPrepSync } from "@/lib/dealPrep";
import { isValidEmail } from "@/lib/invoice/email";
import { dealValueRequired } from "@/lib/dealDraftFields";
import { sendPushToAllAdmins } from "@/lib/pushNotifications";

/** Statuses that put a deal in the admin's Deal queue. */
const isQueueStatus = (s: DealStatus) => s === "closed" || s === "pending_signature";

export async function GET() {
  // Closer-only: setters share the c_sess cookie but have no deals surface.
  const closer = await getCloserOnlyFromSession();
  if (!closer) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const session = { closerId: closer.id };

  const deals = await readDealsByCloser(session.closerId);

  // Attach invoice and contract statuses
  const dealIds = deals.map((d) => d.id);
  const [invoiceStatuses, contractStatuses] = await Promise.all([
    getDealInvoiceStatuses(dealIds),
    getDealContractStatuses(dealIds),
  ]);
  const dealsWithStatuses = deals.map((d) => ({
    ...d,
    invoiceStatus: invoiceStatuses[d.id]?.status ?? null,
    invoiceNumber: invoiceStatuses[d.id]?.invoiceNumber ?? null,
    contractStatus: contractStatuses[d.id]?.status ?? null,
  }));

  return NextResponse.json({ data: dealsWithStatuses });
}

export async function PATCH(request: Request) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const session = { closerId: closer.id };

  try {
    const body = await request.json();
    const id = String(body.id ?? "").trim();
    if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });

    const deal = await findDeal(id);
    if (!deal || deal.closerId !== session.closerId) {
      return NextResponse.json({ error: "Deal not found" }, { status: 404 });
    }

    const changes: Parameters<typeof updateDeal>[1] = {};

    if (body.showStatus !== undefined) {
      const valid = ["showed", "no_show", null];
      if (!valid.includes(body.showStatus)) {
        return NextResponse.json({ error: "Invalid show status" }, { status: 400 });
      }
      changes.showStatus = body.showStatus;
    }

    if (body.clientName !== undefined) changes.clientName = String(body.clientName).trim();
    if (body.dealValue !== undefined) {
      const dv = Number(body.dealValue);
      if (!Number.isFinite(dv) || dv < 0 || dv > 10_000_000) {
        return NextResponse.json({ error: "Invalid deal value" }, { status: 400 });
      }
      changes.dealValue = Math.round(dv * 100);
    }
    if (body.serviceCategory !== undefined) changes.serviceCategory = body.serviceCategory ? String(body.serviceCategory).trim() : null;
    if (body.industry !== undefined) changes.industry = body.industry ? String(body.industry).trim() : null;
    if (body.closingDate !== undefined) {
      const cd = body.closingDate ? String(body.closingDate).trim() : null;
      // Stored dates feed string-comparison window filters — reject anything
      // that isn't a real YYYY-MM-DD so stats bucketing can't be skewed.
      if (cd && (!/^\d{4}-\d{2}-\d{2}$/.test(cd) || Number.isNaN(Date.parse(cd)))) {
        return NextResponse.json({ error: "Invalid closing date" }, { status: 400 });
      }
      changes.closingDate = cd;
    }
    if (body.status !== undefined) {
      const s = String(body.status).trim();
      const validStatuses = ["closed", "not_closed", "pending_signature", "rescheduled", "follow_up"];
      if (!validStatuses.includes(s)) {
        return NextResponse.json({ error: "Invalid status" }, { status: 400 });
      }
      changes.status = s as "closed" | "not_closed" | "pending_signature" | "rescheduled" | "follow_up";
    }
    if (body.notes !== undefined) changes.notes = body.notes ? String(body.notes).trim() : null;
    if (body.clientEmail !== undefined) {
      const email = body.clientEmail ? String(body.clientEmail).trim() : "";
      if (email && !isValidEmail(email)) {
        return NextResponse.json({ error: "Invalid client email" }, { status: 400 });
      }
      changes.clientEmail = email || null;
    }
    if (body.paymentType !== undefined) changes.paymentType = String(body.paymentType).trim() || "local";
    if (body.brandName !== undefined) changes.brandName = body.brandName ? String(body.brandName).trim() : null;
    if (body.website !== undefined) changes.website = body.website ? String(body.website).trim() : null;
    if (body.additionalCcEmails !== undefined) changes.additionalCcEmails = sanitizeCcEmails(body.additionalCcEmails);

    // A deal in the admin queue is invoiced from its value. The form checks
    // this, but a follow-up can be saved without a value — so closing one must
    // not depend on the browser (it would land in the queue with no invoice).
    if (
      (changes.status !== undefined || changes.dealValue !== undefined) &&
      dealValueRequired(changes.status ?? deal.status) &&
      (changes.dealValue ?? deal.dealValue) <= 0
    ) {
      return NextResponse.json({ error: "Deal value must be greater than 0" }, { status: 400 });
    }

    // Once the invoice or a contract has gone to the client, the deal is the
    // admin's: pulling it back to an in-flight status would hide it from the
    // Deal queue and make it deletable here — sent / signed paperwork and all.
    const wasInQueue = isQueueStatus(deal.status);
    if (changes.status && wasInQueue && !isQueueStatus(changes.status) && (await dealPaperworkWasSent(id))) {
      return NextResponse.json(
        { error: "This deal's invoice or contract was already sent to the client — ask an admin to change its status." },
        { status: 409 }
      );
    }

    // Auto-show on the transition INTO closed (not on every re-save): a
    // calendar-linked deal that closed means the lead showed. Decided here,
    // from the stored status — the edit form re-sends every field, so nothing
    // it sends may switch this off.
    const becameClosed = changes.status === "closed" && !wasInQueue;
    const autoShow = becameClosed && !!deal.googleEventId && changes.showStatus !== "no_show";
    if (autoShow) changes.showStatus = "showed";

    await updateDeal(id, changes);

    // Sync email to linked invoice when clientEmail changes
    if (changes.clientEmail !== undefined) await syncDealInvoiceEmail(id, changes.clientEmail);

    const updated = await findDeal(id);

    // A transition to closed lands the deal in the admin review queue —
    // backfill the invoice/contract records it would have got had it been
    // created closed (best-effort, idempotent). BEFORE the GHL work: paperwork
    // is what the admin acts on next.
    if (updated && changes.status === "closed") {
      await ensureDealPaperwork(updated, session.closerId);
    }

    // Side effects AFTER the deal write and best-effort: a failed attendance
    // or GHL round-trip must never fail an update that already landed. GHL
    // runs in the background (429 backoff must not hold the closer's save).
    if (autoShow && deal.googleEventId) {
      try {
        await setEventAttendance(deal.googleEventId, deal.closerId, "showed");
      } catch (err) {
        console.error("[closer/deals PATCH] attendance write failed:", err);
      }
      waitUntil(bestEffortPushAttendanceToGhl({ googleEventId: deal.googleEventId, dashboardStatus: "showed" }));
    }
    if (becameClosed) {
      // The lead to "Showed didn't close" (tag + stage + value) — recorded, and
      // retried by the deal's later syncs if GHL is unreachable now.
      scheduleDealGhlSync(id, "deal closed", { edge: "showed" });
      try {
        await sendPushToAllAdmins({
          title: `New Deal: ${updated?.clientName ?? deal.clientName}`,
          body: `Closed deal worth $${((updated?.dealValue ?? deal.dealValue) / 100).toLocaleString()} needs review`,
          url: "/dashboard/closers/deals",
          tag: `deal-${id}`,
        });
      } catch (err) {
        console.error("[closer/deals PATCH] Push failed:", err);
      }
    } else if (
      (changes.dealValue !== undefined && changes.dealValue !== deal.dealValue) ||
      (changes.clientEmail !== undefined && changes.clientEmail !== deal.clientEmail)
    ) {
      // Value / email feed the lead's "Proposal Value" + which contact the
      // deal binds to (a no-op for a deal whose proposal was never sent).
      scheduleDealGhlSync(id, "deal changed");
    }
    scheduleDealPrepSync(id, changes.status === "closed" ? "closed" : "deal changed");

    return NextResponse.json({ data: updated });
  } catch (err) {
    console.error("[closer/deals PATCH]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const session = { closerId: closer.id };

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  // Verify the deal belongs to this closer
  const deal = await findDeal(id);
  if (!deal || deal.closerId !== session.closerId) {
    return NextResponse.json({ error: "Deal not found" }, { status: 404 });
  }

  // Closers can only delete their in-flight deals. Once a deal is closed
  // (with its generated invoice) or sitting at pending_signature awaiting
  // DocuSeal, it's the admin's queue — closer must escalate to delete.
  // Mirrors the visibility split on the admin side.
  const PROTECTED_STATUSES: ReadonlySet<DealStatus> = new Set([
    "closed",
    "pending_signature",
  ]);
  if (PROTECTED_STATUSES.has(deal.status)) {
    return NextResponse.json(
      {
        error:
          "Closed and pending-signature deals can only be removed by an admin.",
      },
      { status: 403 }
    );
  }
  // Belt for a deal moved back in flight after its paperwork went out (an
  // admin can do that): deleting it would take the sent invoice and any
  // signed contract with it.
  if (await dealPaperworkWasSent(id)) {
    return NextResponse.json(
      { error: "This deal's invoice or contract was already sent to the client — only an admin can remove it." },
      { status: 403 }
    );
  }

  const ghlSnapshot = await snapshotDealForGhl(id);
  const deleted = await deleteDeal(id);
  if (!deleted) {
    return NextResponse.json({ error: "Failed to delete" }, { status: 500 });
  }
  scheduleDeletedDealGhlSync(ghlSnapshot);

  return NextResponse.json({ ok: true });
}
