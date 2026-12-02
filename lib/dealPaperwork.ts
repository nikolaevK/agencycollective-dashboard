import crypto from "crypto";
import { getDb, ensureMigrated } from "./db";
import type { DealRecord } from "./deals";
import { generateInvoiceFromDeal } from "./dealInvoiceGenerator";
import { insertDealInvoice, generateInvoiceNumber, findDealInvoiceByDealId, getDealInvoiceStatuses } from "./dealInvoices";
import { findDealContractByDealId, insertDealContract, getDealContractStatuses } from "./dealContracts";
import { findTemplateForServices } from "./contractTemplates";
import { parseServiceCategory } from "./serviceCategory";

/**
 * Backfill the invoice + contract records a closed deal is expected to carry.
 *
 * createDealAction auto-generates these only when a deal is CREATED already
 * closed — a deal created in-flight (follow_up/rescheduled) and later flipped
 * to closed skipped that step, so the admin table had no invoice/contract
 * badge and therefore no review drawer to create/send from. Called from every
 * status-update path on a transition to closed.
 *
 * Idempotent (existing records are never touched, so re-saving a closed deal
 * is safe and also heals older stuck deals) and best-effort: a failed
 * generation must never fail the status update that triggered it.
 */
export async function ensureDealPaperwork(
  deal: DealRecord,
  createdBy: string | null
): Promise<void> {
  if (deal.status !== "closed" || deal.dealValue <= 0) return;

  try {
    const existingInvoice = await findDealInvoiceByDealId(deal.id);
    if (!existingInvoice) {
      const invoiceNumber = await generateInvoiceNumber();
      const invoiceData = await generateInvoiceFromDeal(deal, deal.clientEmail, invoiceNumber);
      await insertDealInvoice({
        id: crypto.randomUUID(),
        dealId: deal.id,
        invoiceNumber,
        invoiceData: JSON.stringify(invoiceData),
        clientEmail: deal.clientEmail,
        createdBy,
      });
    }
  } catch (err) {
    console.error("[ensureDealPaperwork] Invoice generation failed:", err instanceof Error ? err.message : err);
  }

  // Contract record (NOT sent yet — admin sends with invoice). Created with
  // or without a client email: the address is only needed at SEND time, and
  // the reviewer enters it in the invoice drawer. (It used to be skipped
  // without one, so a deal entered with no email silently had no contract.)
  try {
    const existingContract = await findDealContractByDealId(deal.id);
    if (!existingContract) {
      const serviceKeys = parseServiceCategory(deal.serviceCategory);
      const template = await findTemplateForServices(serviceKeys);
      if (template) {
        await insertDealContract({
          id: crypto.randomUUID(),
          dealId: deal.id,
          contractTemplateId: template.id,
          status: "pending",
          clientEmail: deal.clientEmail,
          createdBy,
        });
      }
    }
  } catch (err) {
    console.error("[ensureDealPaperwork] Contract record creation failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * Has anything of this deal's paperwork gone to the client — the invoice
 * emailed, or a contract sent (whatever became of it since)? Once it has, the
 * deal belongs to the admin queue: a closer may not pull it back to an
 * in-flight status or delete it (deleting takes the invoices and contracts
 * with it).
 */
export async function dealPaperworkWasSent(dealId: string): Promise<boolean> {
  const [invoices, contracts] = await Promise.all([
    getDealInvoiceStatuses([dealId]),
    getDealContractStatuses([dealId]),
  ]);
  if (invoices[dealId]?.status === "sent") return true;
  const contract = contracts[dealId]?.status;
  return !!contract && contract !== "pending";
}


/**
 * Deals that MAY be waiting on an admin, from every month: a draft invoice, a
 * contract with a template still unsent, or a declined / expired contract.
 * Candidates only — the caller reads the deals and keeps the ones
 * dealAttention (lib/dealContractRules.ts) actually flags. Deals in the queue
 * only, newest first — both decided in SQL BEFORE the cap, so a long tail of
 * old drafts can never push a recent deal off the list.
 */
export async function listAttentionCandidateDealIds(limit = 500): Promise<string[]> {
  await ensureMigrated();
  const db = getDb();
  // The invoice status comes off the covering index (the row itself carries
  // ~0.5 MB of invoice JSON / PDF) — same reason as getDealInvoiceStatuses.
  const query = (invoices: string) => ({
    sql: `SELECT d.id FROM deals d
           WHERE d.status IN ('closed', 'pending_signature')
             AND d.id IN (
               SELECT deal_id FROM ${invoices} WHERE status = 'draft'
               UNION
               SELECT deal_id FROM deal_contracts
                WHERE status IN ('declined', 'expired') OR (status = 'pending' AND contract_template_id IS NOT NULL)
               UNION
               SELECT deal_id FROM deal_additional_contracts
                WHERE status IN ('declined', 'expired') OR (status = 'pending' AND contract_template_id IS NOT NULL)
             )
           ORDER BY d.created_at DESC
           LIMIT ?`,
    args: [limit],
  });
  let result;
  try {
    result = await db.execute(query("deal_invoices INDEXED BY idx_deal_invoices_deal_cover"));
  } catch {
    // A fresh DB where the covering index hasn't been created yet.
    result = await db.execute(query("deal_invoices"));
  }
  return result.rows.map((row) => String(row.id));
}
