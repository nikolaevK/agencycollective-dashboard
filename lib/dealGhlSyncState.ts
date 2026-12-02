// What the last GHL sync of a deal did (table `deal_ghl_sync`, one row per
// deal) — so the Deal queue can SHOW whether a lead was found and updated,
// and so a funnel move that failed is retried instead of lost.
//
// The two funnel moves ("Showed didn't close" when a deal closes, "Active
// Client" when it's paid) are one-time events — repeating them later could
// drag a lead back from wherever a person moved them. So each is recorded as
// REQUESTED before it is attempted and DELIVERED once it lands; a requested,
// undelivered move is retried by the deal's next sync (lib/ghlDealSync.ts),
// within the window in pendingFunnelEdge (lib/ghlDealRules.ts).

import { getDb, ensureMigrated } from "./db";
import type { DealGhlSyncRow, DealGhlSyncStateName, FunnelEdge } from "./ghlDealRules";

function rowToSync(row: Record<string, unknown>): DealGhlSyncRow {
  const str = (v: unknown) => (v != null ? String(v) : null);
  const state = str(row.state);
  return {
    dealId: String(row.deal_id),
    state: state === "synced" || state === "not_in_ghl" || state === "failed" ? state : null,
    detail: str(row.detail),
    subAccountId: str(row.sub_account),
    via: str(row.via),
    proposalState: str(row.proposal_state),
    showedRequestedAt: str(row.showed_requested_at),
    showedAt: str(row.showed_at),
    paidRequestedAt: str(row.paid_requested_at),
    paidAt: str(row.paid_at),
    syncedAt: str(row.synced_at),
    updatedAt: str(row.updated_at),
  };
}

export async function getDealGhlSync(dealId: string): Promise<DealGhlSyncRow | null> {
  await ensureMigrated();
  const result = await getDb().execute({ sql: "SELECT * FROM deal_ghl_sync WHERE deal_id = ?", args: [dealId] });
  return result.rows[0] ? rowToSync(result.rows[0] as Record<string, unknown>) : null;
}

/** Batch read for the Deal queue — only deals whose sync has an outcome. */
export async function getDealGhlSyncStates(dealIds: string[]): Promise<Record<string, DealGhlSyncRow>> {
  if (dealIds.length === 0) return {};
  const capped = dealIds.slice(0, 500);
  await ensureMigrated();
  const result = await getDb().execute({
    sql: `SELECT * FROM deal_ghl_sync WHERE state IS NOT NULL AND deal_id IN (${capped.map(() => "?").join(",")})`,
    args: capped,
  });
  const map: Record<string, DealGhlSyncRow> = {};
  for (const row of result.rows) {
    const sync = rowToSync(row as Record<string, unknown>);
    map[sync.dealId] = sync;
  }
  return map;
}

const EDGE_COLUMNS: Record<FunnelEdge, { requested: string; delivered: string }> = {
  showed: { requested: "showed_requested_at", delivered: "showed_at" },
  paid: { requested: "paid_requested_at", delivered: "paid_at" },
};

/** Note that the deal just closed / was just paid. A move that was already
 *  delivered once is never requested again. */
export async function requestFunnelEdge(dealId: string, edge: FunnelEdge): Promise<void> {
  await ensureMigrated();
  const { requested, delivered } = EDGE_COLUMNS[edge];
  const now = new Date().toISOString();
  await getDb().execute({
    sql: `INSERT INTO deal_ghl_sync (deal_id, ${requested}) VALUES (?, ?)
          ON CONFLICT(deal_id) DO UPDATE SET
            ${requested} = CASE WHEN ${delivered} IS NULL THEN excluded.${requested} ELSE ${requested} END,
            updated_at = datetime('now')`,
    args: [dealId, now],
  });
}

export async function markFunnelEdgeDelivered(dealId: string, edge: FunnelEdge): Promise<void> {
  await ensureMigrated();
  const { delivered } = EDGE_COLUMNS[edge];
  await getDb().execute({
    sql: `UPDATE deal_ghl_sync SET ${delivered} = ?, updated_at = datetime('now') WHERE deal_id = ?`,
    args: [new Date().toISOString(), dealId],
  });
}

/** Drop a recorded outcome (the funnel-move stamps stay): a person's retry
 *  found nothing left to sync, so an earlier failure has nothing to retry and
 *  must not keep the Deal queue's flag up for good. */
export async function clearDealGhlSyncOutcome(dealId: string): Promise<void> {
  await ensureMigrated();
  await getDb().execute({
    sql: "UPDATE deal_ghl_sync SET state = NULL, detail = NULL, updated_at = datetime('now') WHERE deal_id = ?",
    args: [dealId],
  });
}

export async function recordDealGhlSync(
  dealId: string,
  outcome: {
    state: DealGhlSyncStateName;
    /** Short and free of client data — it is shown in the Deal queue. */
    detail?: string | null;
    subAccountId?: string | null;
    via?: string | null;
    proposalState?: string | null;
  }
): Promise<void> {
  await ensureMigrated();
  const syncedAt = outcome.state === "synced" ? new Date().toISOString() : null;
  await getDb().execute({
    sql: `INSERT INTO deal_ghl_sync (deal_id, state, detail, sub_account, via, proposal_state, synced_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(deal_id) DO UPDATE SET
            state = excluded.state,
            detail = excluded.detail,
            sub_account = excluded.sub_account,
            via = excluded.via,
            proposal_state = excluded.proposal_state,
            synced_at = COALESCE(excluded.synced_at, synced_at),
            updated_at = datetime('now')`,
    args: [
      dealId,
      outcome.state,
      outcome.detail ?? null,
      outcome.subAccountId ?? null,
      outcome.via ?? null,
      outcome.proposalState ?? null,
      syncedAt,
    ],
  });
}
