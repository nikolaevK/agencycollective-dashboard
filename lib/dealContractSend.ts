// Sending a deal's contracts to DocuSeal — shared by the proposal send
// (invoice email + contracts) and the contracts-only send, so the two can't
// drift apart.

import { findDealContractByDealId, updateDealContract } from "./dealContracts";
import { findAdditionalContractsByDealId, updateAdditionalContract } from "./dealAdditionalContracts";
import { findContractTemplate, type ContractTemplateRecord } from "./contractTemplates";
import { generateContractFromDeal, fetchDocusealTemplate } from "./dealContractGenerator";
import { archiveSupersededSubmission, docusealArchiveSubmission } from "./docuseal/client";
import { findDeal, type DealRecord } from "./deals";
import type { DocuSealTemplate } from "./docuseal/schemas";
import { syncDealStatusWithContracts } from "./dealContractLifecycle";
import { scheduleDealGhlSync } from "./ghlDealSync";

// One entry per contract to send: primary (deal_contracts row) or an
// additional contract (deal_additional_contracts row). `id` is the row id in
// the respective table.
export type SendTarget = {
  kind: "primary" | "additional";
  id: string;
  templateId: string;
  overrideId: number | null;
  /** The submission a resend replaces — archived once the new one is saved. */
  previousSubmissionId: number | null;
};

/**
 * Which contracts a send covers:
 *  - "pending" — only contracts that are not out yet (never sent, or replaced
 *    back to a draft). The default: fixing an invoice and resending it must
 *    not re-issue signing links the lead already holds.
 *  - "all" — every unsigned contract with a template, re-issuing the ones
 *    already sent (their old links are archived).
 * Signed contracts are never sent again.
 */
export type ContractSendMode = "pending" | "all";

export async function buildSendTargets(dealId: string, mode: ContractSendMode): Promise<SendTarget[]> {
  const [contract, additional] = await Promise.all([
    findDealContractByDealId(dealId),
    findAdditionalContractsByDealId(dealId),
  ]);
  const eligible = (c: { status: string; contractTemplateId: string | null }) =>
    !!c.contractTemplateId && c.status !== "signed" && (mode === "all" || c.status === "pending");
  const targets: SendTarget[] = [];
  if (contract && eligible(contract)) {
    targets.push({
      kind: "primary",
      id: contract.id,
      templateId: contract.contractTemplateId as string,
      overrideId: contract.docusealTemplateOverrideId ?? null,
      previousSubmissionId: contract.docusealSubmissionId ?? null,
    });
  }
  for (const ac of additional) {
    if (!eligible(ac)) continue;
    targets.push({
      kind: "additional",
      id: ac.id,
      templateId: ac.contractTemplateId as string,
      overrideId: ac.docusealTemplateOverrideId ?? null,
      previousSubmissionId: ac.docusealSubmissionId ?? null,
    });
  }
  return targets;
}

export interface ContractContext {
  deal: DealRecord | null;
  templateById: Map<string, ContractTemplateRecord | null>;
  docusealTemplateByEffectiveId: Map<number, DocuSealTemplate>;
  error?: string;
}

/**
 * Everything the DocuSeal sends need — deal row, local template rows, and
 * each unique DocuSeal template — fetched up front so the caller can overlap
 * it with the SMTP send. Never rejects: a total failure comes back as
 * `{ deal: null, error }`, and individual DocuSeal template misses just fall
 * back to a per-contract fetch inside generateContractFromDeal.
 */
export async function prefetchContractContext(dealId: string, targets: SendTarget[]): Promise<ContractContext> {
  try {
    const uniqueTemplateIds = Array.from(new Set(targets.map((t) => t.templateId)));
    const [deal, templates] = await Promise.all([
      findDeal(dealId),
      Promise.all(uniqueTemplateIds.map((tid) => findContractTemplate(tid))),
    ]);
    const templateById = new Map(uniqueTemplateIds.map((tid, i) => [tid, templates[i]]));

    // One GET per unique effective DocuSeal template — contracts often share
    // a template, and generateContractFromDeal would otherwise re-fetch it
    // once per contract.
    const effectiveIds = new Set<number>();
    for (const t of targets) {
      const local = templateById.get(t.templateId);
      if (local) effectiveIds.add(t.overrideId ?? local.docusealTemplateId);
    }
    const docusealTemplateByEffectiveId = new Map<number, DocuSealTemplate>();
    const fetched = await Promise.allSettled(
      Array.from(effectiveIds).map(async (id) => [id, await fetchDocusealTemplate(id)] as const)
    );
    for (const r of fetched) {
      if (r.status === "fulfilled") docusealTemplateByEffectiveId.set(r.value[0], r.value[1]);
    }
    return { deal, templateById, docusealTemplateByEffectiveId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { deal: null, templateById: new Map(), docusealTemplateByEffectiveId: new Map(), error: msg };
  }
}

export interface ContractSendOutcome {
  sent: number;
  failed: number;
  errors: string[];
}

/**
 * Send every target contract in parallel (each gets its own DocuSeal
 * submission / signing email), then bring the deal's status and the lead's
 * GHL contact in line. Never throws: failures are tallied per contract.
 */
export async function sendDealContracts(
  targets: SendTarget[],
  contextPromise: Promise<ContractContext> | null,
  email: string,
  dealId: string
): Promise<ContractSendOutcome> {
  if (targets.length === 0 || !contextPromise) return { sent: 0, failed: 0, errors: [] };

  const ctx = await contextPromise;
  if (!ctx.deal) {
    return { sent: 0, failed: targets.length, errors: [ctx.error ?? "Deal not found"] };
  }
  const deal = ctx.deal;

  const sendResults = await Promise.allSettled(
    targets.map(async (t) => {
      const template = ctx.templateById.get(t.templateId);
      if (!template) throw new Error("Contract template not found");
      const effectiveId = t.overrideId ?? template.docusealTemplateId;
      const result = await generateContractFromDeal(
        deal,
        email,
        template,
        t.overrideId,
        ctx.docusealTemplateByEffectiveId.get(effectiveId),
        t.id
      );
      const changes = {
        docusealSubmissionId: result.submissionId,
        docusealSubmitterId: result.submitterId,
        signingUrl: result.signingUrl,
        status: "sent" as const,
        clientEmail: email,
        sentAt: new Date().toISOString(),
      };
      const saved =
        t.kind === "primary"
          ? await updateDealContract(t.id, changes, { unlessSigned: true })
          : await updateAdditionalContract(t.id, changes, { unlessSigned: true });
      if (!saved) {
        // The lead signed the previous link while this send was in flight (or
        // the row is gone): the signed contract stands — withdraw the
        // duplicate we just created instead of the one they signed.
        await docusealArchiveSubmission(result.submissionId).catch(() => {});
        throw new Error("This contract was signed (or removed) while sending — nothing was re-sent");
      }
      await archiveSupersededSubmission(t.previousSubmissionId, result.submissionId);
      return result;
    })
  );

  let sent = 0;
  let failed = 0;
  const errors: string[] = [];
  for (let i = 0; i < sendResults.length; i++) {
    const r = sendResults[i];
    if (r.status === "fulfilled") {
      sent += 1;
      continue;
    }
    failed += 1;
    const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
    const target = targets[i];
    const label = target.kind === "primary" ? "primary contract" : `additional contract ${target.id}`;
    console.error(`[deal-contracts/send] Contract send failed for ${label}:`, msg);
    errors.push(msg);
  }

  if (sent > 0) {
    // closed → pending_signature while a proposal is out and unsigned.
    await syncDealStatusWithContracts(dealId);
    // Proposal links + proposal_sent tag onto the lead's GHL contact.
    scheduleDealGhlSync(dealId, "proposal sent");
  }

  return { sent, failed, errors };
}
