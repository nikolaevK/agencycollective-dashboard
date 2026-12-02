// Deal proposal → GHL contact sync (both sub-accounts).
//
// Whenever a deal's contracts change (sent, resent, viewed, signed, declined,
// expired, replaced, deleted), the lead's GHL contact is brought in line with
// the CURRENT proposal state (pure rules in lib/ghlDealRules.ts):
//   1. Contact fields "Proposal Link", "Proposal Link 2", 3, … (one per open
//      contract, however many — a missing "Proposal Link N" is created),
//      "Proposal Status", "Proposal Value", "Proposal Sent Date", and — where
//      the sub-account has them — "Proposal Closer", "Invoice Number",
//      "Invoice Due Date". Written FIRST, so a workflow fired by the tag below
//      already merges the right links into its first email / SMS.
//   2. Signed → the funnel opportunity is marked Won with the deal value
//      (paid → "Active Client" + Won, lib/ghlCrmSync.ts).
//   3. proposal_* tags — one per status; GHL workflows trigger on "tag added":
//      proposal_sent starts the follow-ups, proposal_viewed texts the closer,
//      proposal_signed ends the follow-ups.
//
// One GHL contact, possibly several deals (a deal recreated with a revised
// contract, a later upsell): the contact mirrors the deal with the latest
// proposal ACTIVITY — a send or a signature — among the deals sharing the
// client email that resolve to the SAME contact (`drivingDealId`). An older
// deal's late view / expiry can't overwrite the newer proposal, while the lead
// signing an older deal's still-live link does take over (it's newer).
//
// Level-based + idempotent: it re-derives the state from the DB every run, so
// re-running (DocuSeal webhook retries, the drawer's Sync button) is safe and
// heals a missed event. Lead resolution goes through resolveDealGhlContact, so
// a deal recreated without a calendar event still reaches its lead. Runs in
// the background (waitUntil), never throws into the caller's write path, and
// is a no-op when GHL isn't configured or the lead isn't in GHL.
//
// The same run also delivers the deal's one-time FUNNEL moves — "Showed didn't
// close" when it closes, "Active Client" when it's paid (`opts.edge`). Those
// are recorded as requested before the attempt and delivered once they land
// (lib/dealGhlSyncState.ts), so a move GHL didn't take is retried by the
// deal's next run instead of being lost. Every run's outcome — synced, lead
// not in GHL, or which part failed — is recorded there too: it's what the Deal
// queue's GHL flag and the invoice drawer's GHL panel show.

import { waitUntil } from "@vercel/functions";
import { describeError } from "./ghl/client";
import { isAnyGhlConfigured, type GhlSubAccountId } from "./ghl/subAccounts";
import { listContactFields, createContactTextField, updateContactCustomFields } from "./ghl/customFields";
import {
  resolveDealGhlContact,
  applyTags,
  syncTargetActiveClient,
  syncTargetWon,
  syncTargetShowedDidntClose,
  syncTargetPaid,
  type GhlLeadTarget,
} from "./ghlCrmSync";
import {
  deriveProposal,
  proposalTagPlan,
  proposalFieldValues,
  proposalLinkFieldName,
  proposalLinkIndex,
  pendingFunnelEdge,
  PROPOSAL_FIELDS,
  OPTIONAL_PROPOSAL_FIELDS,
  DATE_PROPOSAL_FIELDS,
  type DerivedProposal,
  type ProposalFieldValues,
  type FunnelEdge,
} from "./ghlDealRules";
import { businessTodayYmd, isRealYmd } from "./businessTime";
import { getDb, ensureMigrated } from "./db";
import { findDeal, type DealRecord } from "./deals";
import { findDealContractByDealId } from "./dealContracts";
import { findAdditionalContractsByDealId } from "./dealAdditionalContracts";
import { findDealInvoiceBrief } from "./dealInvoices";
import { findCloser } from "./closers";
import {
  getDealGhlSync,
  requestFunnelEdge,
  markFunnelEdgeDelivered,
  recordDealGhlSync,
  clearDealGhlSyncOutcome,
} from "./dealGhlSyncState";

export interface DealGhlSyncOptions {
  /** A sent contract was just replaced / deleted: when nothing is open any
   *  more, still drop the open tags + clear the links (otherwise a deal whose
   *  proposal state is "none" is left alone — nothing was ever sent). */
  clearIfNone?: boolean;
  /** The deal just closed ("showed") or was just marked paid: deliver that
   *  one-time funnel move. It is recorded as requested BEFORE the attempt, so
   *  a failed one is retried by this deal's later syncs (pendingFunnelEdge). */
  edge?: FunnelEdge;
  /** The deal's calendar event, when the caller has it — lets a GHL link be
   *  resolved for an event the calendar hasn't discovered yet. */
  coords?: { title: string | null; startTime: string | null; endTime: string | null };
  /** A person asked for this run (the drawer's Retry / Sync now): a funnel
   *  move that aged out of the automatic retry window is still delivered, and
   *  when nothing is left to sync an earlier recorded failure is dropped. */
  manual?: boolean;
}

/** What a sync run did. "skipped" = nothing to do (GHL off, deal gone, or a
 *  deal with nothing to mirror) — no outcome is recorded for those. */
export interface DealGhlSyncResult {
  state: "synced" | "not_in_ghl" | "failed" | "skipped";
  detail?: string;
}

interface DealState {
  deal: DealRecord;
  proposal: DerivedProposal;
}

async function loadState(dealId: string): Promise<DealState | null> {
  const [deal, primary, additional] = await Promise.all([
    findDeal(dealId),
    findDealContractByDealId(dealId),
    findAdditionalContractsByDealId(dealId),
  ]);
  if (!deal) return null;
  const contracts = [...(primary ? [primary] : []), ...additional].map((c) => ({
    status: c.status,
    signingUrl: c.signingUrl,
    sentAt: c.sentAt,
  }));
  return { deal, proposal: deriveProposal(contracts) };
}

const stateKey = (s: DealState) =>
  JSON.stringify([s.proposal.state, s.proposal.links, s.proposal.sentAt, s.deal.paidStatus, s.deal.dealValue]);

/**
 * Among the deals sharing `clientEmail` (case-insensitive), the one with the
 * latest proposal activity: a contract send or signature, primary or
 * additional (both stamps are ISO strings, so MAX is chronological). Null when
 * none was ever sent. The caller still checks it's the SAME GHL contact.
 */
async function drivingDealId(clientEmail: string, excludeDealId?: string): Promise<string | null> {
  await ensureMigrated();
  // Correlated per-deal MAX()es: evaluated only for the few deals matching the
  // email, each an index SEARCH on deal_id (a JOIN against a UNION of the two
  // contract tables scanned both tables in full + built a temp index per run).
  const rows = await getDb().execute({
    sql: `SELECT id, last_activity FROM (
            SELECT d.id AS id,
                   MAX((SELECT MAX(COALESCE(MAX(c.sent_at), ''), COALESCE(MAX(c.signed_at), ''))
                          FROM deal_contracts c WHERE c.deal_id = d.id),
                       (SELECT MAX(COALESCE(MAX(a.sent_at), ''), COALESCE(MAX(a.signed_at), ''))
                          FROM deal_additional_contracts a WHERE a.deal_id = d.id)) AS last_activity
              FROM deals d
             WHERE d.client_email = ? COLLATE NOCASE AND d.id != ?
          )
          WHERE last_activity IS NOT NULL AND last_activity != ''
          ORDER BY last_activity DESC
          LIMIT 1`,
    args: [clientEmail, excludeDealId ?? ""],
  });
  return rows.rows[0]?.id != null ? String(rows.rows[0].id) : null;
}

const resolveTarget = (deal: DealRecord, coords?: DealGhlSyncOptions["coords"], diag?: { lookupFailed?: boolean }) =>
  resolveDealGhlContact(
    {
      dealId: deal.id,
      googleEventId: deal.googleEventId,
      clientEmail: deal.clientEmail,
      leadName: deal.clientName,
      ...(coords ?? {}),
    },
    diag
  );

const sameTarget = (a: GhlLeadTarget, b: GhlLeadTarget) =>
  a.contactId === b.contactId && a.subAccountId === b.subAccountId;

// Field names already reported missing per sub-account (log once per process).
const warnedMissing = new Set<string>();

const normName = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

// "Proposal Link N" creations in flight (concurrent syncs share one), and the
// ones GHL refused recently (e.g. the token lacks customFields.write) — not
// retried on every sync.
const creatingLinkField = new Map<string, Promise<string | null>>();
const linkFieldRefusedAt = new Map<string, number>();
const LINK_FIELD_RETRY_MS = 10 * 60_000;

/** The id of "Proposal Link N", creating it when the lead has more open
 *  contracts than the sub-account has link fields. Null when GHL refuses —
 *  that link is skipped (logged), the others still land. */
function ensureLinkField(n: number, sub: GhlSubAccountId): Promise<string | null> {
  const name = proposalLinkFieldName(n);
  const key = `${sub}:${name}`;
  const refusedAt = linkFieldRefusedAt.get(key);
  if (refusedAt !== undefined && Date.now() - refusedAt < LINK_FIELD_RETRY_MS) return Promise.resolve(null);
  const inflight = creatingLinkField.get(key);
  if (inflight) return inflight;
  const run = (async () => {
    // Re-read first: another instance may have just created it.
    const existing = (await listContactFields(sub, { fresh: true })).find((f) => proposalLinkIndex(f.name) === n);
    if (existing) return existing.id;
    const created = await createContactTextField(name, sub);
    console.log(`[ghl-deal-sync] created contact field "${name}" (sub=${sub})`);
    return created.id;
  })()
    .catch((err) => {
      linkFieldRefusedAt.set(key, Date.now());
      console.warn(
        `[ghl-deal-sync] could not create contact field "${name}" (sub=${sub}): ${describeError(err)} — ` +
          `add it in GHL as a single-line text field, or give the token locations/customFields.write`
      );
      return null;
    })
    .finally(() => creatingLinkField.delete(key));
  creatingLinkField.set(key, run);
  return run;
}

interface FieldWrite {
  name: string;
  id: string;
  value: string | number;
}

/** Did GHL store what we sent? Numbers compare numerically; a date only has
 *  to come back non-empty (GHL may echo it as a timestamp). */
function verified(w: FieldWrite, observed: string): boolean {
  if (typeof w.value === "number") return observed !== "" && Number(observed) === w.value;
  if (DATE_PROPOSAL_FIELDS.has(w.name)) return w.value === "" ? observed === "" : observed !== "";
  return observed === w.value;
}

/** Writes the values and returns what did NOT land, as short field-name
 *  notes (never values — they are signing links / money). */
async function writeProposalFields(target: GhlLeadTarget, values: ProposalFieldValues): Promise<string[]> {
  const sub: GhlSubAccountId = target.subAccountId;
  const keys = (Object.keys(values.fields) as Array<keyof ProposalFieldValues["fields"]>).filter(
    (k) => values.fields[k] !== undefined
  );
  if (keys.length === 0 && values.links === null) return [];
  const problems: string[] = [];
  const fields = await listContactFields(sub);
  const idByName = new Map(fields.map((f) => [normName(f.name), f.id]));
  const writes: FieldWrite[] = [];
  for (const key of keys) {
    const name = PROPOSAL_FIELDS[key];
    const id = idByName.get(normName(name));
    if (id) {
      writes.push({ name, id, value: values.fields[key] as string | number });
      continue;
    }
    // A missing optional field is skipped quietly; a missing core one is why
    // the lead's follow-ups won't carry the proposal.
    if (!OPTIONAL_PROPOSAL_FIELDS.has(key)) problems.push(`GHL has no "${name}" field`);
    if (!warnedMissing.has(`${sub}:${name}`)) {
      warnedMissing.add(`${sub}:${name}`);
      console.warn(`[ghl-deal-sync] contact custom field "${name}" not found (sub=${sub}) — run scripts/ghl-setup-proposal-fields.mjs`);
    }
  }
  if (values.links) {
    const linkIds = new Map<number, string>();
    for (const f of fields) {
      const n = proposalLinkIndex(f.name);
      if (n !== null && !linkIds.has(n)) linkIds.set(n, f.id);
    }
    for (let n = 1; n <= values.links.length; n++) {
      const id = linkIds.get(n) ?? (await ensureLinkField(n, sub));
      if (id) writes.push({ name: proposalLinkFieldName(n), id, value: values.links[n - 1] });
      else problems.push(`GHL has no "${proposalLinkFieldName(n)}" field`);
    }
    // Slots this proposal doesn't use any more (fewer open contracts than a
    // previous send) are cleared, so no follow-up carries a dead link.
    for (const [n, id] of Array.from(linkIds)) {
      if (n > values.links.length) writes.push({ name: proposalLinkFieldName(n), id, value: "" });
    }
  }
  if (writes.length === 0) return problems;
  const observed = await updateContactCustomFields(
    target.contactId,
    writes.map(({ id, value }) => ({ id, value })),
    sub
  );
  const failed = writes.filter((w) => !verified(w, observed.get(w.id) ?? "")).map((w) => w.name);
  if (failed.length > 0) {
    // Field names only — the values are signing links / money.
    console.warn(`[ghl-deal-sync] proposal field(s) did not verify after the write (sub=${sub}): ${failed.join(", ")}`);
    problems.push(`GHL didn't keep: ${failed.join(", ")}`);
  }
  return problems;
}

/** The parts of a proposal's contact fields that live outside the contracts:
 *  who closed it and its primary invoice. Loaded once per run. */
interface DealExtras {
  closerName: string | null;
  invoiceNumber: string | null;
  invoiceDueYmd: string | null;
}

async function loadExtras(deal: DealRecord): Promise<DealExtras> {
  const [closer, invoice] = await Promise.all([
    findCloser(deal.closerId).catch(() => null),
    findDealInvoiceBrief(deal.id).catch(() => null),
  ]);
  const due = (invoice?.dueDate ?? "").slice(0, 10);
  return {
    // The House closer is a system row, not a person a workflow could text.
    closerName: closer && !closer.isSystem ? closer.displayName : null,
    invoiceNumber: invoice?.invoiceNumber ?? null,
    invoiceDueYmd: isRealYmd(due) ? due : null,
  };
}

/** Steps 1 + 2: contact fields, then the opportunity. Each logs its own
 *  failure and adds a short note to `problems`. `skipOpportunity`: this run
 *  already made a funnel move — the opportunity is left alone here. */
async function applyFieldsAndOpportunity(
  state: DealState,
  target: GhlLeadTarget,
  extras: DealExtras,
  problems: Set<string>,
  skipOpportunity: boolean
): Promise<void> {
  const { deal, proposal } = state;
  const values = proposalFieldValues(proposal, {
    dealValueCents: deal.dealValue,
    sentDateYmd: proposal.sentAt ? businessTodayYmd(new Date(proposal.sentAt)) : null,
    ...extras,
  });
  try {
    for (const note of await writeProposalFields(target, values)) problems.add(note);
  } catch (err) {
    console.error(`[ghl-deal-sync] proposal field write failed (sub=${target.subAccountId}):`, describeError(err));
    problems.add("contact fields not written");
  }

  if (skipOpportunity) return;
  // Opportunity before the tags: a workflow keyed on proposal_signed then
  // sees an opportunity that is already Won.
  const lead = { leadName: deal.clientName, dealValueCents: deal.dealValue };
  try {
    if (deal.paidStatus === "paid") {
      if ((await syncTargetActiveClient(target, lead)) === false) problems.add("opportunity not updated");
    } else if (proposal.state === "signed") {
      await syncTargetWon(target, lead);
    }
  } catch (err) {
    console.error(`[ghl-deal-sync] opportunity update failed (sub=${target.subAccountId}):`, describeError(err));
    problems.add("opportunity not updated");
  }
}

const nothingToMirror = (s: DealState, opts: DealGhlSyncOptions) =>
  s.proposal.state === "none" && s.deal.paidStatus !== "paid" && !opts.clearIfNone;

/**
 * Steps 1–3 for one deal on its resolved contact. Re-reads before the tags
 * and after them: if the deal moved on while we were writing (a view and a
 * signature webhook landing back to back on two instances), redo the run with
 * the newer state — a slower, older run must not add a stale tag (tags fire
 * workflows) or leave one behind. The last pass always writes its tags, so a
 * deal that keeps moving still lands. Returns the state it finished on.
 */
async function mirrorProposal(
  dealId: string,
  initial: DealState,
  target: GhlLeadTarget,
  problems: Set<string>,
  skipOpportunity: boolean
): Promise<DealState> {
  let state = initial;
  const extras = state.proposal.state === "none"
    ? { closerName: null, invoiceNumber: null, invoiceDueYmd: null }
    : await loadExtras(state.deal);
  const PASSES = 3;
  for (let pass = 1; pass <= PASSES; pass++) {
    await applyFieldsAndOpportunity(state, target, extras, problems, skipOpportunity);
    const beforeTags = await loadState(dealId);
    if (!beforeTags) return state;
    if (stateKey(beforeTags) !== stateKey(state) && pass < PASSES) {
      state = beforeTags;
      continue;
    }
    state = beforeTags;
    const plan = proposalTagPlan(state.proposal.state);
    if ((await applyTags(target, plan.add, plan.remove)) === false) problems.add("tags not updated");
    const after = await loadState(dealId);
    if (!after || stateKey(after) === stateKey(state)) return state;
    state = after;
  }
  return state;
}

/**
 * Bring the lead's GHL contact in line with `dealId`: deliver a funnel move it
 * still owes (the deal closed / was paid), then mirror the proposal state —
 * its own, or the lead's more recently sent deal's when there is one. The
 * outcome is recorded (lib/dealGhlSyncState.ts) for the Deal queue. Throws
 * only on unexpected errors (DB); GHL failures are logged per step.
 */
export async function syncDealToGhl(dealId: string, opts: DealGhlSyncOptions = {}): Promise<DealGhlSyncResult> {
  if (!isAnyGhlConfigured()) return { state: "skipped" };
  const requestedId = dealId;
  const manual = !!opts.manual;
  let state = await loadState(dealId);
  if (!state) return { state: "skipped" };
  const own = state;

  if (opts.edge) {
    await requestFunnelEdge(requestedId, opts.edge).catch((err) =>
      console.error("[ghl-deal-sync] recording the funnel move failed:", describeError(err))
    );
  }
  const row = await getDealGhlSync(requestedId).catch(() => null);
  const edge = pendingFunnelEdge(row, own.deal, own.proposal.state, Date.now(), { ignoreWindow: manual });
  // Set when a GHL lookup errored while finding the lead.
  const diag: { lookupFailed?: boolean } = {};

  let target: GhlLeadTarget | null | undefined; // undefined = not resolved yet
  if (state.deal.clientEmail) {
    const driving = await drivingDealId(state.deal.clientEmail);
    if (driving && driving !== dealId) {
      const newer = await loadState(driving);
      if (newer && !nothingToMirror(newer, {})) {
        const [mine, theirs] = await Promise.all([resolveTarget(own.deal, opts.coords, diag), resolveTarget(newer.deal)]);
        target = mine;
        // Hand over only when both deals are the SAME GHL contact — the same
        // email can be a lead in each sub-account, and each contact mirrors
        // its own deals.
        if (mine && theirs && sameTarget(mine, theirs)) {
          dealId = driving;
          state = newer;
          opts = {}; // the newer deal's own state decides; nothing of it was cleared
        }
      }
    }
  }
  const mirror = !nothingToMirror(state, opts);
  if (!mirror && !edge) {
    // Never sent, nothing owed — no GHL calls at all. A person's retry that
    // finds nothing left to do drops an earlier failure: there is nothing to
    // retry any more, and the Deal queue's flag must not stay up for good.
    if (manual && row?.state === "failed") {
      await clearDealGhlSyncOutcome(requestedId).catch((err) =>
        console.error("[ghl-deal-sync] clearing the recorded failure failed:", describeError(err))
      );
    }
    return { state: "skipped" };
  }

  // Either way this is the REQUESTED deal's contact (a hand-over only happens
  // onto the same one).
  if (target === undefined) target = await resolveTarget(own.deal, opts.coords, diag);

  const finish = async (result: DealGhlSyncResult, proposalState: string): Promise<DealGhlSyncResult> => {
    await recordDealGhlSync(requestedId, {
      state: result.state as "synced" | "not_in_ghl" | "failed",
      detail: result.detail ?? null,
      subAccountId: target?.subAccountId ?? null,
      via: target?.via ?? null,
      proposalState,
    }).catch((err) => console.error("[ghl-deal-sync] recording the outcome failed:", describeError(err)));
    return result;
  };

  if (!target) {
    // GHL couldn't be searched — a failure to retry, not "this lead isn't in GHL".
    if (diag.lookupFailed) {
      return finish({ state: "failed", detail: "GHL couldn't be searched for this lead" }, own.proposal.state);
    }
    // Lead not in GHL, or ambiguous (logged by the resolver).
    return finish(
      { state: "not_in_ghl", detail: "No GHL contact matches this deal's calendar event or client email" },
      own.proposal.state
    );
  }

  const problems = new Set<string>();
  if (edge) {
    const lead = { leadName: own.deal.clientName, dealValueCents: own.deal.dealValue };
    const landed = await (edge === "paid" ? syncTargetPaid(target, lead) : syncTargetShowedDidntClose(target, lead)).catch(
      (err) => {
        console.error(`[ghl-deal-sync] funnel move failed (sub=${target?.subAccountId}):`, describeError(err));
        return false;
      }
    );
    if (landed) {
      await markFunnelEdgeDelivered(requestedId, edge).catch((err) =>
        console.error("[ghl-deal-sync] recording the delivered funnel move failed:", describeError(err))
      );
    } else {
      problems.add(edge === "paid" ? "not moved to Active Client" : "not moved to Showed didn't close");
    }
  }

  // A run that just made a funnel move leaves the opportunity alone in the
  // mirror: GHL's search can lag its own writes, so the "Active Client" / Won
  // step would not see the opportunity that move created and create a second.
  if (mirror) state = await mirrorProposal(dealId, state, target, problems, !!edge);

  return finish(
    problems.size > 0 ? { state: "failed", detail: Array.from(problems).join("; ") } : { state: "synced" },
    state.proposal.state
  );
}

/** What a deal looked like for GHL — captured BEFORE deleting it (its
 *  contracts are deleted with it). */
export async function snapshotDealForGhl(dealId: string): Promise<DealState | null> {
  if (!isAnyGhlConfigured()) return null;
  return loadState(dealId).catch(() => null);
}

/**
 * After a deal is deleted: if it had an OPEN proposal, the lead's contact must
 * not keep running follow-ups for it. Mirror the lead's next most recently
 * active deal on the same contact; with none left, clear the links/status and
 * drop the open tags.
 */
async function syncAfterDealDeleted(snapshot: DealState): Promise<void> {
  const open = snapshot.proposal.state === "sent" || snapshot.proposal.state === "viewed";
  if (!open) return;
  // The deal row is gone, so the related-deal fallback naturally excludes it.
  const target = await resolveTarget(snapshot.deal);
  if (!target) return;
  const email = snapshot.deal.clientEmail;
  if (email) {
    const nextId = await drivingDealId(email, snapshot.deal.id);
    const next = nextId ? await loadState(nextId) : null;
    if (next) {
      const theirs = await resolveTarget(next.deal);
      if (theirs && sameTarget(theirs, target)) {
        await syncDealToGhl(next.deal.id);
        return;
      }
    }
  }
  const none: DerivedProposal = { state: "none", links: [], sentAt: null };
  await writeProposalFields(target, proposalFieldValues(none, { dealValueCents: null, sentDateYmd: null })).catch((err) =>
    console.error(`[ghl-deal-sync] proposal field clear failed (sub=${target.subAccountId}):`, describeError(err))
  );
  const plan = proposalTagPlan("none");
  await applyTags(target, plan.add, plan.remove);
}

// One run per deal at a time within a process (webhooks for one submission
// often arrive in bursts: form.started + form.viewed).
const chains = new Map<string, Promise<void>>();

function enqueue<T>(key: string, reason: string, run: () => Promise<T>, onError: T): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const result = prev.then(run).catch((err) => {
    console.error(`[ghl-deal-sync] sync failed (${reason}):`, describeError(err));
    return onError;
  });
  const next = result.then(() => undefined);
  chains.set(key, next);
  void next.finally(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
  waitUntil(next);
  return result;
}

/**
 * `syncDealToGhl`, serialized per deal and kept alive via waitUntil. Never
 * rejects. Await it when the caller wants to show the outcome (the drawer's
 * GHL panel); otherwise use scheduleDealGhlSync.
 */
export function runDealGhlSync(dealId: string, reason: string, opts: DealGhlSyncOptions = {}): Promise<DealGhlSyncResult> {
  const crashed: DealGhlSyncResult = { state: "failed", detail: "The sync hit an unexpected error" };
  return enqueue(
    dealId,
    reason,
    () =>
      syncDealToGhl(dealId, opts).catch(async (err) => {
        // Recorded like any other failure — otherwise the queue and the drawer
        // keep showing the outcome of the run BEFORE this one.
        console.error(`[ghl-deal-sync] sync failed (${reason}):`, describeError(err));
        await recordDealGhlSync(dealId, { state: "failed", detail: crashed.detail }).catch(() => {});
        return crashed;
      }),
    crashed
  );
}

/**
 * Background `syncDealToGhl`. Never throws into the caller. Call after any
 * write that changes a deal's contracts, and — with `edge` — when a deal
 * closes or is marked paid.
 */
export function scheduleDealGhlSync(dealId: string, reason: string, opts: DealGhlSyncOptions = {}): void {
  void runDealGhlSync(dealId, reason, opts);
}

/** Background follow-up to a deal deletion — pass `snapshotDealForGhl(id)`
 *  taken before the delete. No-op for null. */
export function scheduleDeletedDealGhlSync(snapshot: DealState | null): void {
  if (!snapshot) return;
  void enqueue(snapshot.deal.id, "deal deleted", () => syncAfterDealDeleted(snapshot), undefined);
}
