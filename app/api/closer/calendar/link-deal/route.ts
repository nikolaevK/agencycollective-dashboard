export const dynamic = "force-dynamic";
// Paperwork generation (invoice + contract records) runs in the request; the
// GHL attendance push and funnel sync run in the background.
export const maxDuration = 30;

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { insertDeal, findDealByCloserAndEvent, sanitizeCcEmails, type DealStatus } from "@/lib/deals";
import { ensureMigrated } from "@/lib/db";
import { buildDealRecord, finishDealCreation } from "@/lib/dealCreation";
import { dealValueRequired } from "@/lib/dealDraftFields";
import { sendPushToAllAdmins } from "@/lib/pushNotifications";
import { businessTodayYmd } from "@/lib/businessTime";

const VALID_STATUSES: DealStatus[] = ["closed", "not_closed", "pending_signature", "rescheduled", "follow_up"];

/** A calendar timestamp the GHL composite key can use, else null. */
function isoOrNull(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim() : "";
  return v && Number.isFinite(Date.parse(v)) ? v : null;
}

/**
 * A closer records a deal from a calendar event ("Link as Deal"). Shares
 * lib/dealCreation.ts with the New Deal page, admin-entered deals and approved
 * agent drafts — setter credit from the calendar claim, invoice + contract
 * records, auto-"showed", the GHL funnel move, and the deal-prep queue.
 *
 * Body: `eventId`, `eventTitle` (the CLIENT name the closer confirmed — it
 * starts as the event title), `eventDate` (yyyy-mm-dd, the closing date), and
 * the event's own `eventName` / `eventStart` / `eventEnd` so GHL can find an
 * event the calendar hasn't linked yet.
 */
export async function POST(request: Request) {
  // Closer-only: setters share the c_sess cookie but must not create deals.
  const closer = await getCloserOnlyFromSession();
  if (!closer) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const closerId = closer.id;

  try {
    await ensureMigrated();
    const body = await request.json();

    const eventId = String(body.eventId ?? "").trim();
    const clientName = String(body.eventTitle ?? "").trim();
    const eventDate = String(body.eventDate ?? "").trim() || null;
    const dealValue = Number(body.dealValue ?? 0);
    const serviceCategory = String(body.serviceCategory ?? "").trim() || null;
    const industry = String(body.industry ?? "").trim() || null;
    const status = String(body.status ?? "closed").trim() as DealStatus;
    const notes = String(body.notes ?? "").trim() || null;
    const clientUserId = String(body.clientUserId ?? "").trim() || null;
    const rawEmail = String(body.clientEmail ?? "").trim();
    const clientEmail = rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) && rawEmail.length <= 254 ? rawEmail : null;
    const paymentType = String(body.paymentType ?? "").trim() === "international" ? "international" : "local";
    const brandName = String(body.brandName ?? "").trim() || null;
    const website = String(body.website ?? "").trim() || null;
    const additionalCcEmails = sanitizeCcEmails(body.additionalCcEmails);

    if (!clientName) {
      return NextResponse.json({ error: "Client name is required" }, { status: 400 });
    }
    if (!VALID_STATUSES.includes(status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }
    // NaN/Infinity pass a plain `<= 0` check and would persist garbage into
    // revenue SUM/AVG math.
    if (!Number.isFinite(dealValue) || dealValue < 0 || dealValue > 10_000_000) {
      return NextResponse.json({ error: "Invalid deal value" }, { status: 400 });
    }
    if (dealValueRequired(status) && dealValue <= 0) {
      return NextResponse.json({ error: "Deal value must be greater than 0" }, { status: 400 });
    }
    if (eventDate && (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || Number.isNaN(Date.parse(eventDate)))) {
      return NextResponse.json({ error: "Invalid event date" }, { status: 400 });
    }

    // One deal per (closer, event) through this flow — a double-submit or a
    // client retry otherwise duplicates the deal and its invoice.
    if (eventId) {
      const existing = await findDealByCloserAndEvent(closerId, eventId);
      if (existing) {
        return NextResponse.json(
          { error: "You already have a deal linked to this event." },
          { status: 409 }
        );
      }
    }

    const eventStart = isoOrNull(body.eventStart);
    const record = await buildDealRecord({
      closerId,
      clientName,
      dealValue: Math.round(dealValue * 100), // dollars to cents
      status,
      clientEmail,
      clientUserId,
      serviceCategory,
      industry,
      closingDate: eventDate,
      notes,
      paymentType,
      brandName,
      website,
      paidStatus: "unpaid",
      additionalCcEmails,
      setterId: null,
      setterTier: null,
      noRetainer: false,
      googleEventId: eventId || null,
    });
    await insertDeal(record);
    await finishDealCreation(record, {
      actorId: closerId,
      invoiceSpec: null,
      event: {
        title: typeof body.eventName === "string" && body.eventName.trim() ? body.eventName.trim() : null,
        startTime: eventStart,
        endTime: isoOrNull(body.eventEnd),
        // The same day a calendar mark stores (business timezone, from the
        // event's start) — the form's date is the calendar-local one and
        // would move an evening call's show into the next day.
        dateYmd: eventStart ? businessTodayYmd(new Date(eventStart)) : eventDate,
      },
    });

    // Notify admins only when the deal is closed and lands in their queue.
    // In-flight statuses stay with the closer; pinging admin about a deal
    // they can't see in the queue would just be noise.
    if (status === "closed") {
      try {
        await sendPushToAllAdmins({
          title: `New Deal: ${clientName}`,
          body: `Closed deal worth $${dealValue.toLocaleString()} linked from calendar`,
          url: "/dashboard/closers/deals",
          tag: `deal-${record.id}`,
        });
      } catch (err) {
        console.error("[link-deal] Push failed:", err);
      }
    }

    return NextResponse.json({ data: { id: record.id } }, { status: 201 });
  } catch (err) {
    console.error("[link-deal] Error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
