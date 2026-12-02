"use server";

import { revalidatePath } from "next/cache";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { insertDeal, findDealByCloserAndEvent, sanitizeCcEmails } from "@/lib/deals";
import { ensureMigrated } from "@/lib/db";
import type { DealStatus } from "@/lib/deals";
import { buildDealRecord, finishDealCreation } from "@/lib/dealCreation";
import { dealValueRequired } from "@/lib/dealDraftFields";
import { sendPushToAllAdmins } from "@/lib/pushNotifications";

const VALID_STATUSES: DealStatus[] = ["closed", "not_closed", "pending_signature", "rescheduled", "follow_up"];

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Stored dates feed string-comparison window filters — only accept a real
 *  YYYY-MM-DD (or empty). */
function isValidDateOrEmpty(value: string | null): boolean {
  return !value || (YMD_RE.test(value) && !Number.isNaN(Date.parse(value)));
}

/**
 * A closer records a deal from the New Deal page. Shares lib/dealCreation.ts
 * with every other creation path (calendar "Link as Deal", admin-entered
 * deals, approved agent drafts): invoice + contract records first, then the
 * attendance / GHL side effects in the background.
 *
 * Server actions are directly invocable, so the closers-only page gate is not
 * enough — a setter session (shared c_sess) must not create closer-attributed
 * deals, and a deactivated row must be rejected. Editing and deleting go
 * through /api/closer/deals, which carries the status guards.
 */
export async function createDealAction(formData: FormData): Promise<{ error?: string }> {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return { error: "Unauthorized" };
  const closerId = closer.id;

  await ensureMigrated();

  const clientName = String(formData.get("clientName") ?? "").trim();
  const clientUserId = String(formData.get("clientUserId") ?? "").trim() || null;
  const dealValueStr = String(formData.get("dealValue") ?? "0").trim();
  const serviceCategory = String(formData.get("serviceCategory") ?? "").trim() || null;
  const industry = String(formData.get("industry") ?? "").trim() || null;
  const closingDate = String(formData.get("closingDate") ?? "").trim() || null;
  const status = (String(formData.get("status") ?? "follow_up").trim()) as DealStatus;
  const notes = String(formData.get("notes") ?? "").trim() || null;
  const googleEventId = String(formData.get("googleEventId") ?? "").trim() || null;

  if (!clientName) {
    return { error: "Client name is required" };
  }

  if (!VALID_STATUSES.includes(status)) {
    return { error: "Invalid status" };
  }

  const dealValueDollars = parseFloat(dealValueStr) || 0;
  if (!Number.isFinite(dealValueDollars) || dealValueDollars < 0 || dealValueDollars > 10_000_000) {
    return { error: "Invalid deal value" };
  }
  if (dealValueRequired(status) && dealValueDollars <= 0) {
    return { error: "Deal value must be greater than 0" };
  }
  const dealValue = Math.round(dealValueDollars * 100);

  if (!isValidDateOrEmpty(closingDate)) {
    return { error: "Invalid closing date" };
  }

  // One deal per (closer, event): a double-submit or a retry otherwise
  // duplicates the deal and its invoice.
  if (googleEventId) {
    const existing = await findDealByCloserAndEvent(closerId, googleEventId);
    if (existing) {
      return { error: "You already have a deal linked to this event." };
    }
  }

  const rawEmail = String(formData.get("clientEmail") ?? "").trim();
  const clientEmail = rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) && rawEmail.length <= 254 ? rawEmail : null;
  const paymentType = String(formData.get("paymentType") ?? "").trim() === "international" ? "international" : "local";
  const brandName = String(formData.get("brandName") ?? "").trim() || null;
  const website = String(formData.get("website") ?? "").trim() || null;
  const additionalCcEmails = sanitizeCcEmails(formData.getAll("additionalCcEmails"));

  // Setter credit comes from the calendar claim (resolved in buildDealRecord)
  // — never an explicit pick in the closer portal.
  const record = await buildDealRecord({
    closerId,
    clientName,
    dealValue,
    status,
    clientEmail,
    clientUserId,
    serviceCategory,
    industry,
    closingDate,
    notes,
    paymentType,
    brandName,
    website,
    paidStatus: "unpaid",
    additionalCcEmails,
    setterId: null,
    setterTier: null,
    noRetainer: false,
    googleEventId,
  });
  await insertDeal(record);
  await finishDealCreation(record, { actorId: closerId, invoiceSpec: null });

  revalidatePath("/closer/dashboard");

  // Notify admins only when the deal is closed and lands in their queue
  // for invoice review. In-flight statuses (rescheduled, follow_up,
  // not_closed) stay with the closer per project policy — pinging admin
  // about a deal they can't see and didn't action would just be noise.
  if (status === "closed") {
    try {
      await sendPushToAllAdmins({
        title: `New Deal: ${clientName}`,
        body: `Closed deal worth $${dealValueDollars.toLocaleString()} needs review`,
        url: "/dashboard/closers/deals",
        tag: `deal-${record.id}`,
      });
    } catch (err) {
      console.error("[createDealAction] Push failed:", err);
    }
  }

  return {};
}
