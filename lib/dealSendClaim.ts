// A short lease on a deal while its proposal is being sent — the invoice
// email plus the DocuSeal submissions are not idempotent, so two sends
// overlapping (a double click, two admins, a retry while the first request is
// still running) would email the client twice and leave two live signing
// links. Same idea as claimInvoiceDraftForSend (lib/invoiceDrafts.ts).

import { getDb, ensureMigrated } from "./db";

/** Long enough for a slow SMTP + DocuSeal round-trip; a crashed send frees
 *  itself after this. */
const SEND_LEASE_MS = 2 * 60_000;

/** True when this request now owns the send; false = one is in progress. */
export async function claimDealSend(dealId: string): Promise<boolean> {
  await ensureMigrated();
  const now = Date.now();
  try {
    const result = await getDb().execute({
      sql: `UPDATE deals SET send_claimed_at = ?
             WHERE id = ? AND (send_claimed_at IS NULL OR send_claimed_at < ?)`,
      args: [new Date(now).toISOString(), dealId, new Date(now - SEND_LEASE_MS).toISOString()],
    });
    return (result.rowsAffected ?? 0) > 0;
  } catch (err) {
    // The lease is a safety net, not a gate: if it can't be taken for a reason
    // of its own (the column not added yet on a process that migrated before
    // this code), the send still goes — exactly as it did before the lease.
    console.error("[deal-send] taking the send lease failed — sending without it:", err instanceof Error ? err.message : err);
    return true;
  }
}

export async function releaseDealSend(dealId: string): Promise<void> {
  try {
    await ensureMigrated();
    await getDb().execute({ sql: "UPDATE deals SET send_claimed_at = NULL WHERE id = ?", args: [dealId] });
  } catch (err) {
    // The lease expires on its own.
    console.error("[deal-send] releasing the send lease failed:", err instanceof Error ? err.message : err);
  }
}
