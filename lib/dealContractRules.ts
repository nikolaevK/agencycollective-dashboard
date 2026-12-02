// Pure rules for a deal's contracts taken TOGETHER (the primary + any
// additional ones) — no db / network imports, so it's unit-tested directly.
//
// A deal can carry several contracts (options sent side by side, a later
// scope). The lead signing ANY of them settles the deal, whichever slot it
// sits in — so every "what state is this deal's paperwork in?" read (queue
// badges, the pending_signature lifecycle, payout import) goes through here.

import type { DealContractStatus } from "./dealContracts";
import type { DealStatus } from "./deals";

export interface ContractLike {
  status: string;
  contractTemplateId?: string | null;
}

/**
 * One status for the whole deal. A pending row with no template is "No
 * contract" (nothing will be sent) and doesn't count. Any signed → signed;
 * else an open one (viewed, then sent); else declined, expired; else pending.
 * Null when the deal has no contract to speak of.
 */
export function aggregateContractStatus(contracts: ContractLike[]): DealContractStatus | null {
  const live = contracts.filter((c) => c.status !== "pending" || !!c.contractTemplateId);
  if (live.length === 0) return null;
  const has = (s: DealContractStatus) => live.some((c) => c.status === s);
  if (has("signed")) return "signed";
  if (has("viewed")) return "viewed";
  if (has("sent")) return "sent";
  if (has("declined")) return "declined";
  if (has("expired")) return "expired";
  return "pending";
}

/** A proposal is out and nobody has signed any of it yet. */
export function isAwaitingSignature(status: DealContractStatus | null): boolean {
  return status === "sent" || status === "viewed";
}

/**
 * The deal status its contracts imply, or null to leave it alone: a closed
 * deal with a proposal out is `pending_signature`; once nothing is awaiting a
 * signature any more (signed — any contract —, declined, expired, replaced
 * back to a draft, deleted) it returns to `closed`. In-flight statuses are
 * never touched.
 */
export function dealStatusForContracts(
  current: DealStatus,
  aggregate: DealContractStatus | null
): DealStatus | null {
  const awaiting = isAwaitingSignature(aggregate);
  if (current === "closed" && awaiting) return "pending_signature";
  if (current === "pending_signature" && !awaiting) return "closed";
  return null;
}

/**
 * A signature arrived on a submission the contract row no longer points at
 * (a resend whose predecessor couldn't be archived). It is credited to the
 * contract only when what the lead signed is what is out for them now: the
 * contract is still awaiting a signature AND the signed submission was made
 * from the template the contract sends from today. A contract replaced back
 * to a draft, or re-sent from another template / per-deal copy, was withdrawn
 * on purpose — its old signature must not settle the deal.
 */
export function canAdoptSupersededSignature(input: {
  contractStatus: string;
  /** The DocuSeal template the contract sends from now (its per-deal copy, else the base). */
  currentTemplateId: number | null;
  /** The template of the submission that was signed (webhook `template.id`). */
  signedTemplateId: number | null;
}): boolean {
  if (input.contractStatus !== "sent" && input.contractStatus !== "viewed") return false;
  return input.currentTemplateId != null && input.currentTemplateId === input.signedTemplateId;
}

// ── What a deal in the admin queue is still waiting on the ADMIN for ────

export type DealAttention =
  /** The invoice is a draft — review it and send the proposal. */
  | "review"
  /** …and there is no client email to send it to yet. */
  | "no_email"
  /** The invoice went out but a contract with a template never did
   *  (DocuSeal failed during the send, or it was replaced / added later). */
  | "contract_unsent"
  /** The lead declined, or the signing link expired — decide what's next. */
  | "declined"
  | "expired";

/** A declined / expired contract stops asking for attention after this long:
 *  a dead deal nobody acted on shouldn't sit in "Needs attention" for good. */
export const OUTCOME_ATTENTION_DAYS = 60;

export function dealAttention(deal: {
  status: DealStatus;
  invoiceStatus: string | null | undefined;
  contractStatus: DealContractStatus | null | undefined;
  hasUnsentContract: boolean;
  clientEmail: string | null | undefined;
  /** Days since the deal closed (closing date, else creation); null = unknown. */
  ageDays: number | null;
}): DealAttention[] {
  if (deal.status !== "closed" && deal.status !== "pending_signature") return [];
  const out: DealAttention[] = [];
  if (deal.invoiceStatus === "draft") {
    out.push("review");
    if (!(deal.clientEmail ?? "").trim()) out.push("no_email");
  } else if (deal.invoiceStatus === "sent" && deal.hasUnsentContract && deal.contractStatus !== "signed") {
    out.push("contract_unsent");
  }
  const recent = deal.ageDays === null || deal.ageDays <= OUTCOME_ATTENTION_DAYS;
  if (recent && (deal.contractStatus === "declined" || deal.contractStatus === "expired")) {
    out.push(deal.contractStatus);
  }
  return out;
}
