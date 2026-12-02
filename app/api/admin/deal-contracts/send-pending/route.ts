export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/adminSession";
import { findDeal, updateDeal } from "@/lib/deals";
import { isValidEmail } from "@/lib/invoice/email";
import { claimDealSend, releaseDealSend } from "@/lib/dealSendClaim";
import { buildSendTargets, prefetchContractContext, sendDealContracts } from "@/lib/dealContractSend";
import { getDealInvoiceStatuses } from "@/lib/dealInvoices";
import { scheduleRecordDealSent } from "@/lib/dealPrep";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Send a deal's contracts WITHOUT re-emailing its invoice: every contract
 * that is not out yet (never sent, replaced back to a draft, or left behind
 * when DocuSeal failed during a proposal send) — primary and additional.
 * Contracts already sent are left alone; resending one of those is the
 * proposal send's "resend contracts" option or a Replace.
 *
 * Body: `{ dealId, email? }` — `email` defaults to the deal's client email.
 */
export async function POST(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let claimedDealId: string | null = null;
  try {
    const body = (await req.json().catch(() => null)) as { dealId?: unknown; email?: unknown } | null;
    const dealId = typeof body?.dealId === "string" ? body.dealId : "";
    if (!UUID_RE.test(dealId)) {
      return NextResponse.json({ error: "Invalid dealId" }, { status: 400 });
    }
    const deal = await findDeal(dealId);
    if (!deal) return NextResponse.json({ error: "Deal not found" }, { status: 404 });

    const email = String((typeof body?.email === "string" && body.email) || deal.clientEmail || "").trim();
    if (!isValidEmail(email)) {
      return NextResponse.json({ error: "A valid client email is required to send a contract" }, { status: 400 });
    }

    // The lease first, then the contracts: a list read before it could be
    // stale by the time this request owns the send (a second submission for a
    // contract the other request just sent, its link never archived).
    if (!(await claimDealSend(dealId))) {
      return NextResponse.json(
        { error: "This deal's proposal is already being sent — wait a moment, then check its status before sending again.", code: "send_in_progress" },
        { status: 409 }
      );
    }
    claimedDealId = dealId;

    const targets = await buildSendTargets(dealId, "pending");
    if (targets.length === 0) {
      return NextResponse.json({ error: "This deal has no unsent contract with a template" }, { status: 400 });
    }

    // The address the contracts go to is the deal's client email from here on
    // — written first: the GHL sync the send schedules matches the lead by it.
    if ((deal.clientEmail ?? "").trim().toLowerCase() !== email.toLowerCase()) {
      await updateDeal(dealId, { clientEmail: email }).catch((err) =>
        console.error("[deal-contracts/send-pending] Deal email update failed:", err instanceof Error ? err.message : err)
      );
    }

    const outcome = await sendDealContracts(targets, prefetchContractContext(dealId, targets), email, dealId);

    // The contracts join what the deal-prep agent learns from this deal — the
    // proposal send recorded it without them. Same rule as that send: only a
    // deal whose invoice is recorded as sent.
    if (outcome.sent > 0) {
      const invoices = await getDealInvoiceStatuses([dealId]).catch(() => null);
      if (invoices?.[dealId]?.status === "sent") scheduleRecordDealSent(dealId);
    }

    return NextResponse.json({
      success: outcome.sent > 0,
      contractsSent: outcome.sent,
      contractsFailed: outcome.failed,
      contractError: outcome.errors.length > 0 ? outcome.errors.join("; ") : undefined,
    });
  } catch (err) {
    console.error("[deal-contracts/send-pending]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  } finally {
    if (claimedDealId) await releaseDealSend(claimedDealId);
  }
}
