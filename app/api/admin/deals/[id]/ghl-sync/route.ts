export const dynamic = "force-dynamic";
// POST awaits a GHL sync (bounded by the GHL client's request timeouts).
export const maxDuration = 60;

import { NextResponse } from "next/server";
import { requireDealReviewer } from "@/lib/api/dealDraftActor";
import { findDeal } from "@/lib/deals";
import { getDealGhlSync } from "@/lib/dealGhlSyncState";
import { runDealGhlSync } from "@/lib/ghlDealSync";
import { isAnyGhlConfigured } from "@/lib/ghl/subAccounts";
import type { DealGhlSyncRow } from "@/lib/ghlDealRules";

/** What the invoice drawer's GHL panel shows — never a contact id. */
function present(row: DealGhlSyncRow | null) {
  if (!row || !row.state) return null;
  return {
    state: row.state,
    detail: row.detail,
    subAccountId: row.subAccountId,
    via: row.via,
    syncedAt: row.syncedAt,
    updatedAt: row.updatedAt,
  };
}

/** The last GHL sync outcome for this deal (null = it never had one). */
export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const guard = await requireDealReviewer();
  if (guard.response) return guard.response;

  const row = await getDealGhlSync(params.id).catch(() => null);
  return NextResponse.json({ data: { configured: isAnyGhlConfigured(), sync: present(row) } });
}

/**
 * Run the deal's GHL sync now and report what it did: the lead's contact is
 * brought in line with the deal's proposal, and a funnel move that failed
 * earlier (the deal closing / being paid) is retried — even past the automatic
 * retry window, since a person asked. A deal with nothing to mirror (never
 * sent, nothing owed) answers `ran: false`, and a failure recorded earlier is
 * dropped: nothing is left to retry.
 */
export async function POST(_req: Request, { params }: { params: { id: string } }) {
  const guard = await requireDealReviewer();
  if (guard.response) return guard.response;

  try {
    const deal = await findDeal(params.id);
    if (!deal) return NextResponse.json({ error: "Deal not found" }, { status: 404 });
    if (!isAnyGhlConfigured()) {
      return NextResponse.json({ data: { configured: false, ran: false, sync: null } });
    }
    const result = await runDealGhlSync(params.id, "manual sync", { manual: true });
    const row = await getDealGhlSync(params.id).catch(() => null);
    return NextResponse.json({ data: { configured: true, ran: result.state !== "skipped", sync: present(row) } });
  } catch (err) {
    console.error("[admin/deals/ghl-sync POST]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
