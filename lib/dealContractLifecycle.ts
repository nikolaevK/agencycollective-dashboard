// What a deal's contracts — primary + additional, taken together — mean for
// the deal itself. Every path that changes a contract's status (send, resend,
// replace, delete, DocuSeal webhook, manual status sync) calls
// syncDealStatusWithContracts instead of deciding from the one contract it
// touched: the lead signing a SECOND contract settles the deal exactly like
// the first one would.

import { waitUntil } from "@vercel/functions";
import { getDb, ensureMigrated } from "./db";
import { findDeal, updateDeal, type DealStatus } from "./deals";
import { findDealContractByDealId, type DealContractStatus } from "./dealContracts";
import { findAdditionalContractsByDealId } from "./dealAdditionalContracts";
import { aggregateContractStatus, dealStatusForContracts } from "./dealContractRules";
import { docusealArchiveSubmission, DocuSealApiError } from "./docuseal/client";

export interface DealContractsSummary {
  status: DealContractStatus | null;
  contracts: Array<{
    kind: "primary" | "additional";
    id: string;
    status: DealContractStatus;
    contractTemplateId: string | null;
    docusealSubmissionId: number | null;
  }>;
}

export async function loadDealContracts(dealId: string): Promise<DealContractsSummary> {
  const [primary, additional] = await Promise.all([
    findDealContractByDealId(dealId),
    findAdditionalContractsByDealId(dealId),
  ]);
  const contracts: DealContractsSummary["contracts"] = [
    ...(primary ? [{ kind: "primary" as const, ...primary }] : []),
    ...additional.map((c) => ({ kind: "additional" as const, ...c })),
  ].map((c) => ({
    kind: c.kind,
    id: c.id,
    status: c.status,
    contractTemplateId: c.contractTemplateId,
    docusealSubmissionId: c.docusealSubmissionId,
  }));
  return { status: aggregateContractStatus(contracts), contracts };
}

/**
 * Bring the deal's `closed` ⇄ `pending_signature` status in line with its
 * contracts. Returns the new status when it changed. Best-effort: a failure
 * is logged, never thrown into the contract write that triggered it.
 */
export async function syncDealStatusWithContracts(dealId: string): Promise<DealStatus | null> {
  try {
    const [deal, summary] = await Promise.all([findDeal(dealId), loadDealContracts(dealId)]);
    if (!deal) return null;
    const next = dealStatusForContracts(deal.status, summary.status);
    if (!next) return null;
    await updateDeal(dealId, { status: next });
    return next;
  } catch (err) {
    console.error("[deal-contracts] deal status sync failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * The DocuSeal submissions a deal still has out for signature — read BEFORE
 * deleting the deal (its contract rows go with it).
 */
export async function openSubmissionIdsForDeal(dealId: string): Promise<number[]> {
  const { contracts } = await loadDealContracts(dealId).catch(() => ({ contracts: [] as DealContractsSummary["contracts"] }));
  return contracts
    .filter((c) => (c.status === "sent" || c.status === "viewed") && c.docusealSubmissionId)
    .map((c) => c.docusealSubmissionId as number);
}

/**
 * Background archive of submissions whose deal was just deleted, so the
 * client's signing links stop working (a signature on one would otherwise
 * arrive for a contract that no longer exists and be dropped).
 */
export function scheduleArchiveSubmissions(submissionIds: number[]): void {
  if (submissionIds.length === 0) return;
  waitUntil(
    Promise.all(
      submissionIds.map((id) =>
        docusealArchiveSubmission(id).catch((err) => {
          if (err instanceof DocuSealApiError && err.statusCode === 404) return; // already gone
          console.error(
            "[deal-contracts] archiving a deleted deal's submission failed (its signing link may still be live):",
            err instanceof Error ? err.message : err
          );
        })
      )
    )
  );
}

/**
 * The primary contract was removed while the deal still has additional ones:
 * the first additional contract moves into the primary slot (its template,
 * DocuSeal submission, status, signed copy — everything), in one write. The
 * webhook keeps matching: it looks submissions up in both tables.
 */
export async function promoteAdditionalContract(primaryId: string, additionalId: string): Promise<boolean> {
  await ensureMigrated();
  const db = getDb();
  const results = await db.batch(
    [
      {
        sql: `UPDATE deal_contracts SET
                (contract_template_id, docuseal_submission_id, docuseal_submitter_id,
                 docuseal_template_override_id, status, client_email, signing_url,
                 sent_at, signed_at, document_urls) =
                (SELECT contract_template_id, docuseal_submission_id, docuseal_submitter_id,
                        docuseal_template_override_id, status, client_email, signing_url,
                        sent_at, signed_at, document_urls
                   FROM deal_additional_contracts WHERE id = ?),
                updated_at = datetime('now')
              WHERE id = ? AND EXISTS (SELECT 1 FROM deal_additional_contracts WHERE id = ?)`,
        args: [additionalId, primaryId, additionalId],
      },
      {
        sql: `DELETE FROM deal_additional_contracts
               WHERE id = ? AND EXISTS (SELECT 1 FROM deal_contracts WHERE id = ?)`,
        args: [additionalId, primaryId],
      },
    ],
    "write"
  );
  return (results[0]?.rowsAffected ?? 0) > 0;
}
