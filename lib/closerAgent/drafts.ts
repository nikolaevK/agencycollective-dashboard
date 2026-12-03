import { findDealByCloserAndEvent } from "../deals";
import {
  countDealDrafts,
  createDealDraft,
  deleteDealDraft,
  getDealDraft,
  listDealDrafts,
  rejectDealDraft,
  updateDealDraft,
  DealDraftEventConflictError,
  type DealDraft,
  type DealDraftStatus,
  type DraftEventSnapshot,
} from "../dealDrafts";
import { parseDealDraftFields, type DealDraftFields } from "../dealDraftFields";
import { parseServiceCategory } from "../serviceCategory";
import { parseEvidence } from "../dealDraftEvidence";
import { approveDealDraft, buildDealDraftInvoicePreview } from "../dealDraftApproval";
import { logAuditEvent } from "../auditLog";
import { sendPushToAllAdmins } from "../pushNotifications";
import type { CloserRecord } from "../closers";
import { CloserAgentError } from "./errors";
import { requireCallEvent } from "./calls";

/**
 * Deal drafts prepared by a closer's OWN agent (source = 'closer_agent'):
 * always credited to that closer, reviewed + submitted by them in the closer
 * portal (an admin can approve them from the Deal queue too). The agent can
 * create, revise and withdraw PENDING drafts — never submit one.
 *
 * Fields follow the closer portal's rules, not the admin API's: no explicit
 * setter (credit comes from the calendar claim), always unpaid, no
 * "no retainer", and the agent can't link a client account (the closer can,
 * in the review form). A deal value is required only for closed /
 * pending_signature, like the New Deal page.
 */

const AGENT_BLOCKED_KEYS = ["closerId", "setterId", "setterTier", "paidStatus", "noRetainer", "clientUserId"];
const FATHOM_ID_RE = /^\d{1,20}$/;
/** A runaway agent loop can't bury the closer's review list (or the admin queue). */
export const MAX_PENDING_AGENT_DRAFTS = 50;
const MAX_SERVICE_NAME = 200;

/** The statuses a closer can pick (pending_signature is set by the contract flow). */
export const AGENT_DRAFT_STATUSES = ["closed", "follow_up", "not_closed", "rescheduled"] as const;

/** Closer-portal invariants, re-applied after every parse. */
function enforceCloserRules(f: DealDraftFields, closerId: string): DealDraftFields {
  if (!(AGENT_DRAFT_STATUSES as readonly string[]).includes(f.status)) {
    throw new CloserAgentError("invalid_request", `status must be one of: ${AGENT_DRAFT_STATUSES.join(", ")}`);
  }
  if (parseServiceCategory(f.serviceCategory).some((name) => name.length > MAX_SERVICE_NAME)) {
    throw new CloserAgentError("invalid_request", "serviceCategory names must be the service names from getDealOptions");
  }
  return { ...f, closerId, setterId: null, setterTier: null, paidStatus: "unpaid", noRetainer: false };
}

function auditActor(closer: CloserRecord, via: "agent" | "portal") {
  return {
    adminId: closer.id,
    adminUsername: `${via === "agent" ? "closer-agent" : "closer"}:${closer.slug}`,
  };
}

/** A draft this closer may see/act on: their own closer-agent draft. */
async function ownDraft(closer: CloserRecord, draftId: string): Promise<DealDraft> {
  const draft = await getDealDraft(draftId);
  if (!draft || draft.source !== "closer_agent" || draft.fields.closerId !== closer.id) {
    throw new CloserAgentError("not_found", "No such draft (see listDealDrafts).");
  }
  return draft;
}

async function eventSnapshotFor(closerId: string, eventId: string): Promise<DraftEventSnapshot> {
  const event = await requireCallEvent(eventId);
  const existing = await findDealByCloserAndEvent(closerId, eventId);
  if (existing) {
    throw new CloserAgentError("conflict", "You already have a deal linked to this call — nothing to draft.", {
      dealId: existing.id,
    });
  }
  return { eventId: event.id, title: event.title, start: event.start, end: event.end };
}

function parseFathomId(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const id = String(raw).trim();
  if (!FATHOM_ID_RE.test(id)) throw new CloserAgentError("invalid_request", "fathomRecordingId must be a Fathom recording id (digits)");
  return id;
}

function conflictFrom(err: unknown): never {
  if (err instanceof DealDraftEventConflictError) {
    throw new CloserAgentError("conflict", err.message, { existingDraftId: err.existingDraftId });
  }
  throw err;
}

export interface AgentDraftInput extends Record<string, unknown> {
  eventId?: string | null;
  fathomRecordingId?: string | null;
  evidence?: unknown;
  note?: string | null;
}

export async function createAgentDraft(
  closer: CloserRecord,
  tokenName: string,
  input: AgentDraftInput
): Promise<DealDraft> {
  const body: Record<string, unknown> = { ...input };
  for (const k of AGENT_BLOCKED_KEYS) delete body[k];
  body.closerId = closer.id;
  body.googleEventId = input.eventId ?? null;
  const parsed = parseDealDraftFields(body, undefined, { valueRule: "closer" });
  if (!parsed.ok) throw new CloserAgentError("invalid_request", parsed.error);
  const fields = enforceCloserRules(parsed.value, closer.id);

  const evidence = parseEvidence(input.evidence);
  if (!evidence.ok) throw new CloserAgentError("invalid_request", evidence.error);
  const fathomRecordingId = parseFathomId(input.fathomRecordingId) ?? null;
  const eventSnapshot = fields.googleEventId ? await eventSnapshotFor(closer.id, fields.googleEventId) : null;
  const note = input.note ? String(input.note).trim().slice(0, 2000) || null : null;
  const pending = await countDealDrafts({ closerId: closer.id, source: "closer_agent", status: "pending" });
  if (pending >= MAX_PENDING_AGENT_DRAFTS) {
    throw new CloserAgentError(
      "conflict",
      `${pending} drafts are already waiting for review — update those (or ask the closer to review them) before adding more.`
    );
  }

  const draft = await createDealDraft({
    fields,
    invoice: null,
    note,
    source: "closer_agent",
    createdBy: closer.id,
    createdByName: `${closer.displayName}'s agent (${tokenName})`.slice(0, 200),
    fathomRecordingId,
    evidence: evidence.value,
    eventSnapshot,
  }).catch(conflictFrom);

  logAuditEvent({
    ...auditActor(closer, "agent"),
    action: "deal_draft.create",
    targetType: "deal_draft",
    targetId: draft.id,
    details: JSON.stringify({ clientName: fields.clientName, dealValue: fields.dealValue, eventId: fields.googleEventId }),
  }).catch(() => {});
  return draft;
}

export async function updateAgentDraft(
  closer: CloserRecord,
  draftId: string,
  input: AgentDraftInput & { baseUpdatedAt: string }
): Promise<DealDraft> {
  // Required: without it an agent edit could overwrite the closer's own
  // edits (saved by a submit whose deal insert then failed).
  if (!input.baseUpdatedAt) {
    throw new CloserAgentError("invalid_request", "baseUpdatedAt is required — pass the draft's updatedAt from your last read.");
  }
  const draft = await ownDraft(closer, draftId);
  if (draft.status !== "pending") {
    throw new CloserAgentError("conflict", `This draft was already ${draft.status} — create a new one if needed.`);
  }
  if (input.baseUpdatedAt !== draft.updatedAt) {
    throw new CloserAgentError("stale", "The draft changed since you read it — call getDealDraft and retry.");
  }
  const body: Record<string, unknown> = { ...input };
  for (const k of [...AGENT_BLOCKED_KEYS, "eventId", "evidence", "note", "fathomRecordingId", "baseUpdatedAt"]) {
    delete body[k];
  }
  if (input.eventId !== undefined) body.googleEventId = input.eventId;
  const parsed = parseDealDraftFields(body, draft.fields, { valueRule: "closer" });
  if (!parsed.ok) throw new CloserAgentError("invalid_request", parsed.error);
  const fields = enforceCloserRules(parsed.value, closer.id);

  const patch: Parameters<typeof updateDealDraft>[1] = { fields };
  if (fields.googleEventId !== draft.fields.googleEventId) {
    patch.eventSnapshot = fields.googleEventId ? await eventSnapshotFor(closer.id, fields.googleEventId) : null;
  }
  if (input.evidence !== undefined) {
    const evidence = parseEvidence(input.evidence);
    if (!evidence.ok) throw new CloserAgentError("invalid_request", evidence.error);
    patch.evidence = evidence.value;
  }
  const fathomRecordingId = parseFathomId(input.fathomRecordingId);
  if (fathomRecordingId !== undefined) patch.fathomRecordingId = fathomRecordingId;
  if (input.note !== undefined) patch.note = input.note ? String(input.note).trim().slice(0, 2000) || null : null;

  const updated = await updateDealDraft(draft.id, patch, draft.updatedAt).catch(conflictFrom);
  if (!updated) {
    throw new CloserAgentError("stale", "The draft changed or was reviewed meanwhile — call getDealDraft and retry.");
  }
  logAuditEvent({
    ...auditActor(closer, "agent"),
    action: "deal_draft.update",
    targetType: "deal_draft",
    targetId: draft.id,
  }).catch(() => {});
  return updated;
}

export async function withdrawAgentDraft(closer: CloserRecord, draftId: string): Promise<void> {
  const draft = await ownDraft(closer, draftId);
  if (draft.status !== "pending") throw new CloserAgentError("conflict", `This draft was already ${draft.status}.`);
  if (!(await deleteDealDraft(draft.id, { pendingOnly: true }))) {
    throw new CloserAgentError("conflict", "The draft was reviewed meanwhile.");
  }
  logAuditEvent({
    ...auditActor(closer, "agent"),
    action: "deal_draft.delete",
    targetType: "deal_draft",
    targetId: draft.id,
  }).catch(() => {});
}

export async function listAgentDrafts(closer: CloserRecord, status?: DealDraftStatus, limit = 50): Promise<DealDraft[]> {
  return listDealDrafts({ closerId: closer.id, source: "closer_agent", status, limit: Math.min(Math.max(limit, 1), 200) });
}

export interface AgentInvoicePreview {
  items: { name: string; description: string; quantity: number; unitPriceCents: number }[];
  totalCents: number;
}

const toCents = (dollars: unknown) => Math.round(Number(dollars ?? 0) * 100);

/** One draft + the invoice approval would generate (summary only, CENTS like everything else here). */
export async function getAgentDraft(closer: CloserRecord, draftId: string) {
  const draft = await ownDraft(closer, draftId);
  let invoicePreview: AgentInvoicePreview | null = null;
  if (draft.status === "pending") {
    const inv = await buildDealDraftInvoicePreview(draft).catch(() => null);
    if (inv) {
      invoicePreview = {
        items: inv.details.items.map((i) => ({
          name: i.name,
          description: i.description,
          quantity: Number(i.quantity),
          unitPriceCents: toCents(i.unitPrice),
        })),
        totalCents: toCents(inv.details.totalAmount),
      };
    }
  }
  return { draft, invoicePreview };
}

/** Draft fields as the AGENT writes them (serviceCategory as the array of
 *  service names, not the stored JSON string) — every agent-facing response. */
export function agentDraftFields(f: DealDraftFields) {
  return { ...f, serviceCategory: parseServiceCategory(f.serviceCategory) };
}

/** Same fields, key order aside. */
function sameFields(a: DealDraftFields, b: DealDraftFields): boolean {
  const norm = (f: DealDraftFields) =>
    JSON.stringify(Object.fromEntries(Object.entries(f).sort(([x], [y]) => x.localeCompare(y))));
  return norm(a) === norm(b);
}

/* ── Portal review (the closer, signed in) ─────────────────────────────── */

/**
 * The closer submits their agent's draft — optionally with their edits from
 * the review form (same fields as the New Deal page, CENTS) — which creates
 * the deal through the shared creation path (lib/dealDraftApproval.ts).
 * `baseUpdatedAt` = the version the form was seeded from: an agent revision
 * since then must be looked at, not submitted blind (409 stale).
 */
export async function submitAgentDraft(
  closer: CloserRecord,
  draftId: string,
  input: { fields?: Record<string, unknown>; baseUpdatedAt?: string | null }
) {
  let draft = await ownDraft(closer, draftId);
  if (draft.status !== "pending") throw new CloserAgentError("conflict", `This draft was already ${draft.status}.`);
  let submitted: DealDraftFields | null = null;
  if (input.fields) {
    const body = { ...input.fields };
    for (const k of ["closerId", "setterId", "setterTier", "paidStatus", "noRetainer", "googleEventId"]) delete body[k];
    const parsed = parseDealDraftFields(body, draft.fields, { valueRule: "closer" });
    if (!parsed.ok) throw new CloserAgentError("invalid_request", parsed.error);
    submitted = enforceCloserRules(parsed.value, closer.id);
  }
  if (input.baseUpdatedAt && input.baseUpdatedAt !== draft.updatedAt) {
    throw new CloserAgentError("stale", "Your agent changed this draft since you opened it — reload it.");
  }
  // Saved edits bump the draft's version. If the deal insert then fails, the
  // error carries that new version so the form's retry isn't refused as
  // "stale" over the closer's OWN write (the check above stays strict).
  let saved: { updatedAt: string } | undefined;
  if (submitted && !sameFields(submitted, draft.fields)) {
    const updated = await updateDealDraft(draft.id, { fields: submitted }, draft.updatedAt).catch(conflictFrom);
    if (!updated) throw new CloserAgentError("stale", "This draft changed since you opened it — reload it.");
    draft = updated;
    saved = { updatedAt: updated.updatedAt };
  }

  const result = await approveDealDraft(draft, { id: closer.id, name: closer.displayName }, null);
  if (!result.ok) {
    if (result.status === 409) {
      const now = await getDealDraft(draft.id);
      if (now?.status === "pending") {
        throw new CloserAgentError("conflict", result.error, saved);
      }
      throw new CloserAgentError("conflict", `This draft was already ${now?.status ?? "removed"}.`);
    }
    throw new CloserAgentError(result.status === 400 ? "invalid_request" : "unavailable", result.error, saved);
  }

  logAuditEvent({
    ...auditActor(closer, "portal"),
    action: "deal_draft.approve",
    targetType: "deal_draft",
    targetId: draft.id,
    details: JSON.stringify({ dealId: result.deal.id, createdBy: draft.createdByName }),
  }).catch(() => {});

  // Same admin ping as a closer-created deal: only a closed deal lands in the queue.
  if (result.deal.status === "closed") {
    sendPushToAllAdmins({
      title: `New Deal: ${result.deal.clientName}`,
      body: `Closed deal worth $${(result.deal.dealValue / 100).toLocaleString()} (prepared by ${closer.displayName}'s agent)`,
      url: "/dashboard/closers/deals",
      tag: `deal-${result.deal.id}`,
    }).catch((err) => console.error("[closerAgent] admin push failed:", err));
  }
  return result;
}

export async function discardAgentDraft(closer: CloserRecord, draftId: string, note: string | null): Promise<void> {
  const draft = await ownDraft(closer, draftId);
  if (draft.status !== "pending") throw new CloserAgentError("conflict", `This draft was already ${draft.status}.`);
  const ok = await rejectDealDraft(draft.id, {
    reviewedBy: closer.id,
    reviewedByName: closer.displayName,
    note: note ? note.trim().slice(0, 2000) || null : null,
  });
  if (!ok) throw new CloserAgentError("conflict", "This draft was reviewed meanwhile.");
  logAuditEvent({
    ...auditActor(closer, "portal"),
    action: "deal_draft.reject",
    targetType: "deal_draft",
    targetId: draft.id,
  }).catch(() => {});
}

/** Pending closer-agent drafts for the portal badge. */
export async function countPendingAgentDrafts(closerId: string): Promise<number> {
  return countDealDrafts({ closerId, source: "closer_agent", status: "pending" });
}
