// GHL CRM funnel sync — pipeline stage, opportunity value/status + contact tags.
//
// Separate from lib/attendanceSync.ts on purpose: that module keeps GHL's
// appointmentStatus in step with the dashboard's show/no-show axis. THIS
// module drives the agency's sales funnel in GHL based on dashboard events:
//
//   - A closer marks "showed" on a calendar event (bestEffortSyncShowedDidntClose)
//        → tag the contact `showed_didnt_close`, move their opportunity into
//          the "Showed didn't close" stage. Never moves a Won / "Active
//          Client" opportunity back down. Where the opportunity came from is
//          remembered, so correcting a mistaken mark puts it back
//          (bestEffortUndoShowed).
//   - A deal closes (syncTargetShowedDidntClose, driven by lib/ghlDealSync.ts)
//        → the same move, with the deal value stamped on the opportunity.
//   - The deal's proposal is signed (lib/ghlDealSync.ts)
//        → the opportunity is marked Won with the deal value (stage kept).
//   - The deal is marked "paid" (syncTargetPaid, driven by lib/ghlDealSync.ts)
//        → swap the tag (`showed_didnt_close` → `active_client`), move the
//          opportunity into "Active Client" and mark it Won with the value.
//
// The two DEAL moves (closed, paid) are one-time events that the deal sync
// records as requested → delivered (lib/dealGhlSyncState.ts): a failed attempt
// is retried by the deal's next sync instead of being lost, and a delivered
// one is never repeated (it could drag a lead back from wherever a person
// moved them since).
//
// Pipeline differs per sub-account (Agency Collective uses "MASTER PIPELINE",
// Peptide Ads uses "Website Leads"); stage + tag names are shared.
//
// Bridging a deal to its GHL contact (resolveDealGhlContact):
//   1. the deal's own calendar event → `ghl_appointment_links` row
//      (composite-key matched + sub-account-stamped);
//   2. dashboard deals only (`dealId` + `clientEmail` given): another deal for
//      the same client email whose event IS linked — a deal recreated from an
//      earlier one (revised contract) carries no event, and the original still
//      holds it. The linked contact must carry that email OR the deal's client
//      name (the contract email often isn't the one the lead booked with);
//   3. GHL's exact duplicate-contact lookup by email across the configured
//      sub-accounts — used only when exactly ONE sub-account has the contact.
// Calendar attendance marks pass the event only, so a non-GHL event stays a
// no-op; every DEAL (closer portal included) resolves with its id + client
// email. Everything here is best-effort: it never throws and never blocks (or
// rolls back) the dashboard write that triggered it.

import { describeError, isGhlConfigured } from "./ghl/client";
import { ensureLinkForEvent } from "./attendanceSync";
import {
  listLinksByGoogleEventIds,
  findLinkByGoogleEventId,
  rememberFunnelMove,
  clearFunnelMove,
} from "./ghlAppointmentLinks";
import { resolvePipelineStageByName } from "./ghl/pipelines";
import {
  findOpportunityForContactInPipeline,
  createOpportunity,
  updateOpportunity,
} from "./ghl/opportunities";
import {
  addContactTags,
  removeContactTags,
  getContactById,
  findContactByEmail,
} from "./ghl/contacts";
import { getConfiguredSubAccountIds, SUB_ACCOUNTS, type GhlSubAccountId } from "./ghl/subAccounts";
import { ghlMonetaryValue } from "./ghlDealRules";
import { getDb, ensureMigrated } from "./db";

// Pipeline name per sub-account. `Record<GhlSubAccountId, …>` so adding a third
// sub-account to the registry forces a pipeline name to be supplied here.
const PIPELINE_NAME_BY_SUB: Record<GhlSubAccountId, string> = {
  agency: "MASTER PIPELINE",
  peptide: "Website Leads",
};

// Stage names are identical across both pipelines.
const STAGE_SHOWED_DIDNT_CLOSE = "Showed didn't close";
const STAGE_ACTIVE_CLIENT = "Active Client";

const TAG_SHOWED_DIDNT_CLOSE = "showed_didnt_close";
const TAG_ACTIVE_CLIENT = "active_client";

/** What the dashboard knows about the lead behind a deal / calendar event. */
export interface DealGhlIdentity {
  googleEventId?: string | null;
  /** Title/start/end let `ensureLinkForEvent` resolve a brand-new GHL link via
   *  composite key on first sight. Omit them and sync only fires for events
   *  that already have a stored link row. */
  title?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  /** Dashboard deals: with `clientEmail`, enables the related-deal + email
   *  fallbacks for a deal with no GHL-linked event. */
  dealId?: string | null;
  clientEmail?: string | null;
  /** The deal's client name — also opportunity names. Lets a related deal's
   *  contact that carries a DIFFERENT email still count when its name matches. */
  leadName?: string | null;
}

export interface GhlLeadTarget {
  contactId: string;
  subAccountId: GhlSubAccountId;
  via: "event" | "related_deal" | "email";
}

/** Resolve the GHL contact (and its sub-account) a deal belongs to, or null
 *  when the lead can't be found unambiguously. See the header for the order.
 *  `diag.lookupFailed` is set when a GHL lookup errored, so a caller can tell
 *  "couldn't look" from "no such contact". */
export async function resolveDealGhlContact(
  id: DealGhlIdentity,
  diag?: { lookupFailed?: boolean }
): Promise<GhlLeadTarget | null> {
  if (id.googleEventId) {
    const link = await ensureLinkForEvent({
      googleEventId: id.googleEventId,
      title: id.title ?? null,
      startTime: id.startTime ?? null,
      endTime: id.endTime ?? null,
    });
    if (link) {
      // A link's stamped sub-account is authoritative and never re-resolved:
      // an unusable link (sub-account unconfigured, no contact) means "don't
      // sync", never "go find this lead somewhere else".
      if (link.ghlContactId && isGhlConfigured(link.subAccountId)) {
        return { contactId: link.ghlContactId, subAccountId: link.subAccountId, via: "event" };
      }
      if (!link.ghlContactId) {
        console.warn(
          `[ghl-crm] no GHL contactId on link for googleEventId=${id.googleEventId} (sub=${link.subAccountId})`
        );
      }
      return null;
    }
  }

  const email = (id.clientEmail ?? "").trim();
  if (!id.dealId || !email) return null;

  const related = await relatedDealEventTarget(id.dealId, email, id.leadName, diag);
  if (related === "stop") return null;
  if (related) return related;

  return emailTarget(email, diag);
}

function contactHasEmail(contact: { email?: string | null; additionalEmails?: string[] }, email: string): boolean {
  const want = email.trim().toLowerCase();
  return [contact.email, ...(contact.additionalEmails ?? [])].some((e) => (e ?? "").trim().toLowerCase() === want);
}

const normName = (s: string | null | undefined) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

function contactHasName(
  contact: { firstName?: string | null; lastName?: string | null; contactName?: string | null },
  name: string | null | undefined
): boolean {
  const want = normName(name);
  if (!want) return false;
  const full = normName(`${contact.firstName ?? ""} ${contact.lastName ?? ""}`);
  return full === want || normName(contact.contactName) === want;
}

/**
 * A linked event on another deal for the same client email (newest first).
 * The linked GHL contact must itself carry that email or this deal's client
 * name — a shared / placeholder address typed on two different leads' deals
 * must not hand one lead's signing link to the other. The name is compared
 * with the GHL contact, never with the other deal: deal names can be
 * placeholders too ("Client"). "stop" = the lead's home sub-account is known but
 * unusable (unconfigured / lookup failed): don't fall back to an email search.
 */
async function relatedDealEventTarget(
  dealId: string,
  email: string,
  leadName: string | null | undefined,
  diag?: { lookupFailed?: boolean }
): Promise<GhlLeadTarget | "stop" | null> {
  await ensureMigrated();
  const rows = await getDb().execute({
    sql: `SELECT google_event_id FROM deals
           WHERE id != ? AND google_event_id IS NOT NULL AND client_email = ? COLLATE NOCASE
           ORDER BY created_at DESC LIMIT 10`,
    args: [dealId, email],
  });
  const eventIds = rows.rows.map((r) => String(r.google_event_id)).filter(Boolean);
  if (eventIds.length === 0) return null;
  const links = await listLinksByGoogleEventIds(eventIds);
  for (const eventId of eventIds) {
    const link = links[eventId];
    if (!link?.ghlContactId) continue;
    if (!isGhlConfigured(link.subAccountId)) return "stop";
    let contact;
    try {
      contact = await getContactById(link.ghlContactId, link.subAccountId);
    } catch (err) {
      console.error(`[ghl-crm] related-deal contact lookup failed (sub=${link.subAccountId}):`, describeError(err));
      if (diag) diag.lookupFailed = true;
      return "stop";
    }
    if (contact && (contactHasEmail(contact, email) || contactHasName(contact, leadName))) {
      return { contactId: link.ghlContactId, subAccountId: link.subAccountId, via: "related_deal" };
    }
  }
  return null;
}

/** Exact email match in exactly one sub-account. Only when EVERY registered
 *  sub-account is configured — with one missing, "exactly one match" proves
 *  nothing. Fails closed for the same reason if any lookup errors. */
async function emailTarget(email: string, diag?: { lookupFailed?: boolean }): Promise<GhlLeadTarget | null> {
  const subs = getConfiguredSubAccountIds();
  if (subs.length !== SUB_ACCOUNTS.length) return null;
  const hits = await Promise.all(
    subs.map(async (sub) => {
      try {
        const contact = await findContactByEmail(email, sub);
        return contact ? { contactId: contact.id, subAccountId: sub } : null;
      } catch (err) {
        console.error(`[ghl-crm] contact lookup by email failed (sub=${sub}):`, describeError(err));
        return "error" as const;
      }
    })
  );
  if (hits.includes("error")) {
    if (diag) diag.lookupFailed = true;
    return null;
  }
  const found = hits.filter((h): h is { contactId: string; subAccountId: GhlSubAccountId } => !!h && h !== "error");
  if (found.length === 1) return { ...found[0], via: "email" };
  if (found.length > 1) {
    console.warn(
      `[ghl-crm] the deal's client email matches a contact in ${found.length} sub-accounts (${found
        .map((f) => f.subAccountId)
        .join(", ")}); skipping CRM sync rather than guessing`
    );
  }
  return null;
}

interface StageSync {
  stageName: string;
  addTags: string[];
  removeTags: string[];
  leadName?: string | null;
  dealValueCents?: number | null;
  /** Force the opportunity status (e.g. "won"); otherwise it's preserved. */
  status?: "won";
  /** Skip everything when the opportunity is already Won / Active Client —
   *  a later "showed" signal must never move a client back down the funnel. */
  neverRegress?: boolean;
  /** Level-based callers (the proposal sync re-runs on every contract event /
   *  Sync click): act only on a still-OPEN opportunity, so a re-run never
   *  undoes a person's later move (lost, churned, another stage). */
  onlyIfOpen?: boolean;
}

/** GHL reports open opportunities as "open" (older rows: empty). */
function isOpenOpp(opp: { status: string | null | undefined }): boolean {
  return !opp.status || opp.status === "open";
}

interface StageSyncResult {
  /** False when a GHL write failed, or the pipeline / stage couldn't be found
   *  by name — the caller records it (and may retry) instead of losing it. */
  ok: boolean;
  /** An existing opportunity was moved here from another stage. */
  moved?: { opportunityId: string; fromStageId: string };
}

/**
 * Core: move the target contact's opportunity into `stageName` (updating an
 * existing opportunity in the funnel pipeline, else creating one), stamp the
 * deal value, and apply the tag changes. GHL failures are logged per step and
 * reported through `ok`; only unexpected errors throw.
 */
async function syncTargetToStage(target: GhlLeadTarget, input: StageSync): Promise<StageSyncResult> {
  const sub = target.subAccountId;
  const contactId = target.contactId;
  const pipelineName = PIPELINE_NAME_BY_SUB[sub];
  const resolved = await resolvePipelineStageByName(pipelineName, input.stageName, sub);
  if (!resolved) return { ok: false }; // resolvePipelineStageByName already logged what was missing
  const monetaryValue = ghlMonetaryValue(input.dealValueCents) ?? undefined;
  let ok = true;
  let moved: StageSyncResult["moved"];

  // Move-or-create the opportunity inside the target pipeline. Caught on its
  // own so a stage-move failure (GHL hiccup, validation) doesn't suppress the
  // tag write below — the two are independent funnel signals.
  try {
    const existing = await findOpportunityForContactInPipeline(contactId, resolved.pipelineId, sub);
    if (existing) {
      if (input.neverRegress && (await isAdvanced(existing, sub))) return { ok: true };
      if (input.onlyIfOpen && !isOpenOpp(existing)) return { ok: true };
      await updateOpportunity(
        existing.id,
        {
          pipelineId: resolved.pipelineId,
          pipelineStageId: resolved.pipelineStageId,
          // Preserve the opportunity's current open/won/lost status unless
          // this transition decides it (signed / paid → won).
          status: input.status ?? (existing.status || "open"),
          // Round-trip the existing name so a PUT that validates required
          // fields doesn't blank it out.
          name: existing.name ?? undefined,
          // A Won opportunity keeps its value: a later (upsell) deal being
          // paid must not replace the value the lead was won at.
          monetaryValue: existing.status === "won" ? undefined : monetaryValue,
        },
        sub
      );
      if (existing.pipelineStageId && existing.pipelineStageId !== resolved.pipelineStageId) {
        moved = { opportunityId: existing.id, fromStageId: existing.pipelineStageId };
      }
    } else {
      await createOpportunity(
        {
          contactId,
          pipelineId: resolved.pipelineId,
          pipelineStageId: resolved.pipelineStageId,
          name: await resolveOpportunityName(input.leadName, contactId, sub),
          status: input.status,
          monetaryValue,
        },
        sub
      );
    }
  } catch (err) {
    console.error(`[ghl-crm] opportunity stage move failed (sub=${sub}):`, describeError(err));
    ok = false;
  }

  const tagsOk = await applyTags(target, input.addTags, input.removeTags);
  return { ok: ok && tagsOk, moved };
}

/** Won, or already in "Active Client". */
async function isAdvanced(
  opp: { status: string | null | undefined; pipelineStageId: string },
  sub: GhlSubAccountId
): Promise<boolean> {
  if (opp.status === "won") return true;
  const active = await resolvePipelineStageByName(PIPELINE_NAME_BY_SUB[sub], STAGE_ACTIVE_CLIENT, sub);
  return !!active && opp.pipelineStageId === active.pipelineStageId;
}

/** Tags are applied independently of the opportunity write (and each other)
 *  so one failure can't undo the others. Each is caught individually; the
 *  result says whether every tag write landed. */
export async function applyTags(target: GhlLeadTarget, add: string[], remove: string[]): Promise<boolean> {
  const sub = target.subAccountId;
  let ok = true;
  if (add.length) {
    await addContactTags(target.contactId, add, sub).catch((err) => {
      ok = false;
      console.error(`[ghl-crm] addContactTags failed (sub=${sub}):`, describeError(err));
    });
  }
  if (remove.length) {
    await removeContactTags(target.contactId, remove, sub).catch((err) => {
      ok = false;
      console.error(`[ghl-crm] removeContactTags failed (sub=${sub}):`, describeError(err));
    });
  }
  return ok;
}

/** GHL requires a `name` on opportunity creation. Prefer the caller-supplied
 *  lead name (deal client name / event title); fall back to the GHL contact's
 *  own name/email; last resort a generic placeholder. */
async function resolveOpportunityName(
  leadName: string | null | undefined,
  contactId: string,
  sub: GhlSubAccountId
): Promise<string> {
  const provided = (leadName ?? "").trim();
  if (provided) return provided;
  const contact = await getContactById(contactId, sub).catch(() => null);
  const fromContact =
    contact?.contactName?.trim() ||
    [contact?.firstName, contact?.lastName].filter(Boolean).join(" ").trim() ||
    contact?.email ||
    "";
  return fromContact || "Lead";
}

type LeadSyncInput = DealGhlIdentity & { dealValueCents?: number | null };

const SHOWED_DIDNT_CLOSE: Omit<StageSync, "leadName" | "dealValueCents"> = {
  stageName: STAGE_SHOWED_DIDNT_CLOSE,
  addTags: [TAG_SHOWED_DIDNT_CLOSE],
  removeTags: [],
  neverRegress: true,
};

const ACTIVE_CLIENT: Omit<StageSync, "leadName" | "dealValueCents"> = {
  stageName: STAGE_ACTIVE_CLIENT,
  addTags: [TAG_ACTIVE_CLIENT],
  removeTags: [TAG_SHOWED_DIDNT_CLOSE],
  status: "won",
};

/** What a calendar-side funnel sync did — the attendance route passes it on
 *  so the closer sees a failure instead of nothing. */
export type FunnelSyncOutcome = "synced" | "non_ghl" | "failed";

/**
 * A closer marked "showed" on a calendar event (no deal yet). Tag the contact
 * `showed_didnt_close` and move their opportunity into the matching stage —
 * unless it's already Won / an Active Client. Where the opportunity came from
 * is remembered on the event's link row, so correcting a mistaken mark can put
 * it back (bestEffortUndoShowed). Best-effort: never throws, never blocks the
 * dashboard write. Deals don't come through here: their funnel moves are
 * requested + retried by the deal sync (lib/ghlDealSync.ts).
 */
export async function bestEffortSyncShowedDidntClose(input: LeadSyncInput): Promise<FunnelSyncOutcome> {
  try {
    if (!isGhlConfigured()) return "non_ghl";
    const target = await resolveDealGhlContact(input);
    if (!target) return "non_ghl"; // non-GHL lead — nothing to sync
    const result = await syncTargetToStage(target, {
      ...SHOWED_DIDNT_CLOSE,
      leadName: input.leadName ?? null,
      dealValueCents: input.dealValueCents ?? null,
    });
    if (result.moved && input.googleEventId && target.via === "event") {
      await rememberFunnelMove(input.googleEventId, result.moved.opportunityId, result.moved.fromStageId).catch((err) =>
        console.error("[ghl-crm] could not remember the previous stage:", describeError(err))
      );
    }
    return result.ok ? "synced" : "failed";
  } catch (err) {
    console.error("[ghl-crm] showed_didnt_close sync failed:", describeError(err));
    return "failed";
  }
}

/**
 * The "showed" mark on an event was a mistake (changed to no-show, or
 * cleared): drop the `showed_didnt_close` tag and, when the showed sync had
 * moved an opportunity that is still open and still sitting in "Showed didn't
 * close", put it back in the stage it came from. Nothing happens when a deal
 * on this event reached the Deal queue — that lead did show. Best-effort.
 */
export async function bestEffortUndoShowed(input: { googleEventId: string }): Promise<void> {
  try {
    if (!isGhlConfigured()) return;
    const link = await findLinkByGoogleEventId(input.googleEventId);
    if (!link?.ghlContactId || !isGhlConfigured(link.subAccountId)) return;
    await ensureMigrated();
    const queued = await getDb().execute({
      sql: `SELECT 1 FROM deals
             WHERE google_event_id = ? AND status IN ('closed', 'pending_signature') LIMIT 1`,
      args: [input.googleEventId],
    });
    if (queued.rows.length > 0) return;

    const sub = link.subAccountId;
    const target: GhlLeadTarget = { contactId: link.ghlContactId, subAccountId: sub, via: "event" };
    // The tag stays when the lead earned it on ANOTHER call: a different event
    // of this contact that is still marked showed, or carries a queued deal.
    const elsewhere = await getDb().execute({
      sql: `SELECT 1 FROM ghl_appointment_links l
             WHERE l.ghl_contact_id = ? AND l.google_event_id != ?
               AND (
                 EXISTS (SELECT 1 FROM deals d
                          WHERE d.google_event_id = l.google_event_id
                            AND d.status IN ('closed', 'pending_signature'))
                 OR (SELECT ea.show_status FROM event_attendance ea
                      WHERE ea.google_event_id = l.google_event_id
                      ORDER BY ea.updated_at DESC LIMIT 1) = 'showed'
               )
             LIMIT 1`,
      args: [link.ghlContactId, input.googleEventId],
    });
    if (elsewhere.rows.length === 0) await applyTags(target, [], [TAG_SHOWED_DIDNT_CLOSE]);

    if (!link.funnelOppId || !link.funnelPrevStageId) return;
    const showed = await resolvePipelineStageByName(PIPELINE_NAME_BY_SUB[sub], STAGE_SHOWED_DIDNT_CLOSE, sub);
    if (showed) {
      const opp = await findOpportunityForContactInPipeline(target.contactId, showed.pipelineId, sub);
      // Only an opportunity nobody touched since: same one, still open, still
      // in the stage the showed sync put it in.
      if (opp && opp.id === link.funnelOppId && isOpenOpp(opp) && opp.pipelineStageId === showed.pipelineStageId) {
        await updateOpportunity(
          opp.id,
          {
            pipelineId: showed.pipelineId,
            pipelineStageId: link.funnelPrevStageId,
            status: opp.status || "open",
            name: opp.name ?? undefined,
          },
          sub
        );
      }
    }
    await clearFunnelMove(input.googleEventId);
  } catch (err) {
    console.error("[ghl-crm] undoing showed_didnt_close failed:", describeError(err));
  }
}

/** The deal sync's "Showed didn't close" move for an already-resolved
 *  contact. True when it landed (or the lead is already further along). */
export async function syncTargetShowedDidntClose(
  target: GhlLeadTarget,
  lead: { leadName?: string | null; dealValueCents?: number | null }
): Promise<boolean> {
  return (await syncTargetToStage(target, { ...SHOWED_DIDNT_CLOSE, ...lead })).ok;
}

/** The deal sync's paid move: tag swap, "Active Client", Won with the value —
 *  whatever the opportunity's status (a signed deal's is already Won). */
export async function syncTargetPaid(
  target: GhlLeadTarget,
  lead: { leadName?: string | null; dealValueCents?: number | null }
): Promise<boolean> {
  return (await syncTargetToStage(target, { ...ACTIVE_CLIENT, ...lead })).ok;
}

/** syncTargetPaid, but only while the opportunity is still OPEN (or missing)
 *  — the proposal sync's level-based heal for a paid deal, safe to repeat on
 *  every run. False when a GHL write failed. */
export async function syncTargetActiveClient(
  target: GhlLeadTarget,
  lead: { leadName?: string | null; dealValueCents?: number | null }
): Promise<boolean> {
  return (await syncTargetToStage(target, { ...ACTIVE_CLIENT, onlyIfOpen: true, ...lead })).ok;
}

/**
 * The lead signed: mark their funnel opportunity Won with the deal value,
 * keeping its stage (paid moves it to "Active Client" later). With no
 * opportunity in the funnel pipeline yet, one is created in "Showed didn't
 * close" — they showed and closed. Only an OPEN opportunity is changed: a
 * re-run must not flip a person's "lost" back, or rewrite a Won one's value.
 * Throws — the caller owns error handling.
 */
export async function syncTargetWon(
  target: GhlLeadTarget,
  lead: { leadName?: string | null; dealValueCents?: number | null }
): Promise<void> {
  const sub = target.subAccountId;
  const pipelineName = PIPELINE_NAME_BY_SUB[sub];
  const fallbackStage = await resolvePipelineStageByName(pipelineName, STAGE_SHOWED_DIDNT_CLOSE, sub);
  if (!fallbackStage) return;
  const monetaryValue = ghlMonetaryValue(lead.dealValueCents) ?? undefined;
  const existing = await findOpportunityForContactInPipeline(target.contactId, fallbackStage.pipelineId, sub);
  if (existing) {
    if (!isOpenOpp(existing)) return;
    await updateOpportunity(
      existing.id,
      {
        pipelineId: existing.pipelineId || fallbackStage.pipelineId,
        pipelineStageId: existing.pipelineStageId || fallbackStage.pipelineStageId,
        status: "won",
        name: existing.name ?? undefined,
        monetaryValue,
      },
      sub
    );
    return;
  }
  await createOpportunity(
    {
      contactId: target.contactId,
      pipelineId: fallbackStage.pipelineId,
      pipelineStageId: fallbackStage.pipelineStageId,
      name: await resolveOpportunityName(lead.leadName, target.contactId, sub),
      status: "won",
      monetaryValue,
    },
    sub
  );
}
