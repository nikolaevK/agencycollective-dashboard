export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/adminSession";
import {
  findDealInvoiceByDealId,
  findDealInvoiceMeta,
  updateDealInvoice,
  replacePrimaryInvoiceWithNext,
  getDealInvoiceStatuses,
} from "@/lib/dealInvoices";
import { logAuditEvent } from "@/lib/auditLog";
import { findDeal, updateDeal } from "@/lib/deals";
import { scheduleDealGhlSync } from "@/lib/ghlDealSync";
import { isValidEmail } from "@/lib/invoice/email";

export async function GET(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const dealId = req.nextUrl.searchParams.get("dealId");
  if (!dealId) return NextResponse.json({ error: "dealId required" }, { status: 400 });

  const invoice = await findDealInvoiceByDealId(dealId);
  if (!invoice) return NextResponse.json({ data: null });

  return NextResponse.json({ data: invoice });
}

export async function PATCH(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const body = await req.json();
    const { id, invoiceData, clientEmail } = body;
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

    const meta = await findDealInvoiceMeta(id);
    if (!meta) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });

    const changes: Record<string, string | number | null> = {};
    if (invoiceData !== undefined) {
      const serialized = typeof invoiceData === "string" ? invoiceData : JSON.stringify(invoiceData);
      if (serialized.length > 1_000_000) {
        return NextResponse.json({ error: "Invoice data too large" }, { status: 413 });
      }
      changes.invoiceData = serialized;
    }
    if (clientEmail !== undefined) {
      if (clientEmail && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail) || clientEmail.length > 254)) {
        return NextResponse.json({ error: "Invalid email" }, { status: 400 });
      }
      changes.clientEmail = clientEmail || null;
    }

    await updateDealInvoice(id, changes);

    // The address saved here is the deal's client email: the deal's GHL lead
    // is matched by it and every later deal edit re-sends it to this invoice.
    // (It used to stay on the invoice only, so the next deal edit silently put
    // the old address back.) An emptied field doesn't erase the deal's.
    const email = typeof clientEmail === "string" ? clientEmail.trim() : "";
    if (email && isValidEmail(email)) {
      const deal = await findDeal(meta.dealId);
      if (deal && (deal.clientEmail ?? "").trim().toLowerCase() !== email.toLowerCase()) {
        await updateDeal(meta.dealId, { clientEmail: email });
        scheduleDealGhlSync(meta.dealId, "deal changed");
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[deal-invoices PATCH]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * Remove a deal's FIRST invoice: its first additional invoice takes the
 * primary slot (number, contents, status, stored PDF). With no additional
 * invoice there is nothing to promote — a deal in the queue keeps one invoice,
 * which stays fully editable.
 */
export async function DELETE(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const id = req.nextUrl.searchParams.get("id");
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

    const meta = await findDealInvoiceMeta(id);
    if (!meta) return NextResponse.json({ error: "Invoice not found" }, { status: 404 });

    // Read before it goes: removing a SENT invoice drops our record of what
    // the client was emailed, so the trail says which one it was.
    const statusBefore = (await getDealInvoiceStatuses([meta.dealId]).catch(() => null))?.[meta.dealId]?.status ?? null;
    const promoted = await replacePrimaryInvoiceWithNext(id, meta.dealId);
    if (!promoted) {
      return NextResponse.json(
        { error: "This is the deal's only invoice — add another invoice first, or edit this one." },
        { status: 400 }
      );
    }
    logAuditEvent({
      adminId: session.adminId,
      adminUsername: session.username,
      action: "deal.invoice_delete",
      targetType: "deal",
      targetId: meta.dealId,
      details: JSON.stringify({ invoiceNumber: meta.invoiceNumber, status: statusBefore }),
    }).catch(() => {});
    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[deal-invoices DELETE]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
