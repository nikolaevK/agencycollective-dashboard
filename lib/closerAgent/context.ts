import { readAdmins } from "../admins";
import { internalEmailMatcher, leadEmailsOf } from "./leadEmails";
import { getAppointmentsIndex } from "../appointments";
import { readClosers, type CloserRecord } from "../closers";
import { getDb } from "../db";
import { isFathomConfigured } from "../fathom/oauth";
import {
  getFathomConnectionInfo,
  FathomNotConnectedError,
  FathomReauthError,
} from "../fathom/connection";
import {
  listFathomMeetings,
  getFathomSummary,
  getFathomTranscript,
  FathomRateLimitError,
  FathomApiError,
  type FathomMeeting,
} from "../fathom/client";
import { matchRecordingToEvent, type RankedRecording } from "../fathom/match";
import { getDealDraft } from "../dealDrafts";
import { agentDraftFields } from "./drafts";
import { loadCloserEventLinks, parseWindow, requireCallEvent, summarizeCall } from "./calls";
import { getLeadDetail, resolveLeadForCall, type LeadContact, type LeadDetail } from "./lead";
import { clip, plain, untrusted } from "./untrusted";
import type { GhlSubAccountId } from "../ghl/subAccounts";

/**
 * Everything a closer's agent needs to draft the deal for ONE call, in one
 * read: the calendar event, the setter's claim, this closer's existing deal /
 * pending draft on it, other deals for the same lead, the GHL lead (contact,
 * opportunity, notes, recent messages) and the Fathom recording of the call
 * (matched by time + invitee email, see lib/fathom/match.ts). Every section
 * degrades on its own — GHL being down still returns the Fathom summary.
 */

const HOUR = 3_600_000;

type Section<T> =
  | ({ status: "ok" } & T)
  | { status: "not_configured" | "not_connected" | "reauth_required" | "not_found"; message?: string }
  | { status: "rate_limited"; retryAfterSeconds: number; message: string }
  | { status: "error"; message: string };

function fathomFailure(err: unknown): Section<never> {
  if (err instanceof FathomNotConnectedError) return { status: "not_connected", message: err.message };
  if (err instanceof FathomReauthError) return { status: "reauth_required", message: err.message };
  if (err instanceof FathomRateLimitError) {
    return { status: "rate_limited", retryAfterSeconds: err.retryAfterSeconds, message: err.message };
  }
  if (err instanceof FathomApiError && err.status === 404) return { status: "not_found", message: err.message };
  const message = err instanceof Error ? err.message : "Fathom request failed";
  if (!(err instanceof FathomApiError)) console.error("[closerAgent] fathom read failed:", message);
  return { status: "error", message: clip(message, 300) };
}

export function presentMeeting(m: FathomMeeting) {
  return {
    recordingId: m.recordingId,
    title: plain(m.title, 300),
    url: m.url,
    shareUrl: m.shareUrl,
    scheduledStart: m.scheduledStart,
    recordingStart: m.recordingStart,
    recordingEnd: m.recordingEnd,
    invitees: m.invitees.slice(0, 50).map((i) => ({ ...i, name: plain(i.name, 120), email: plain(i.email, 254) })),
    recordedBy: m.recordedBy
      ? { name: plain(m.recordedBy.name, 120), email: plain(m.recordedBy.email, 254) }
      : null,
  };
}

function presentActionItems(m: FathomMeeting | undefined) {
  return (m?.actionItems ?? []).slice(0, 30).map((a) => ({
    description: untrusted("fathom_action_item", a.description, 500),
    completed: a.completed,
    at: a.timestamp,
    playbackUrl: a.playbackUrl,
    assignee: plain(a.assignee, 120),
  }));
}

async function readFathomGate(closerId: string): Promise<Section<never> | null> {
  if (!isFathomConfigured()) {
    return { status: "not_configured", message: "The agency's Fathom app isn't set up yet — ask an admin." };
  }
  const info = await getFathomConnectionInfo(closerId);
  if (!info.connected) return { status: "not_connected", message: new FathomNotConnectedError().message };
  if (info.status === "reauth_required") return { status: "reauth_required", message: new FathomReauthError().message };
  return null;
}

/** The Fathom section of a call: the explicitly chosen recording, else the matched one. */
async function fathomForCall(
  closerId: string,
  call: { start: string; end: string; title: string },
  leadEmails: string[],
  chosenRecordingId: string | null
) {
  const gate = await readFathomGate(closerId);
  if (gate) return gate;
  try {
    const startMs = Date.parse(call.start);
    const endMs = Date.parse(call.end) || startMs + HOUR;
    // created_at ≈ when the recording finished processing — widen generously.
    const { meetings, truncated } = await listFathomMeetings(closerId, {
      createdAfter: new Date(startMs - 3 * HOUR).toISOString(),
      createdBefore: new Date(endMs + 18 * HOUR).toISOString(),
    });
    const byId = new Map(meetings.map((m) => [m.recordingId, m]));
    const brief = (r: RankedRecording) => {
      const m = byId.get(r.recordingId);
      return { ...(m ? presentMeeting(m) : { recordingId: r.recordingId }), confidence: r.confidence, reasons: r.reasons };
    };

    let recordingId = chosenRecordingId;
    let match: { confidence: string; reasons: string[] } | null = chosenRecordingId
      ? { confidence: "chosen", reasons: ["picked explicitly"] }
      : null;
    if (!recordingId) {
      const result = matchRecordingToEvent(
        { start: call.start, end: call.end, title: call.title, leadEmails },
        meetings.map((m) => ({
          recordingId: m.recordingId,
          title: m.title,
          scheduledStart: m.scheduledStart,
          recordingStart: m.recordingStart,
          recordingEnd: m.recordingEnd,
          inviteeEmails: m.invitees.map((i) => i.email),
        }))
      );
      if (result.status === "ambiguous") {
        return {
          status: "ok" as const,
          match: "ambiguous",
          message: "Several recordings fit this call — pass fathomRecordingId to pick one.",
          candidates: result.candidates.map(brief),
        };
      }
      if (result.status === "no_match") {
        return {
          status: "ok" as const,
          match: "no_match",
          message:
            "No Fathom recording matched this call. If it was recorded, pass fathomRecordingId (see listFathomRecordings)." +
            (truncated ? " Not every recording around the call could be checked (too many in that window)." : ""),
          nearby: meetings.slice(0, 5).map(presentMeeting),
        };
      }
      recordingId = result.match.recordingId;
      match = { confidence: result.match.confidence, reasons: result.match.reasons };
    }

    const summary = await getFathomSummary(closerId, recordingId);
    const meeting = byId.get(recordingId);
    return {
      status: "ok" as const,
      match: "matched",
      confidence: match?.confidence,
      reasons: match?.reasons,
      recording: meeting ? presentMeeting(meeting) : { recordingId },
      summary: untrusted("fathom_summary", summary, 12_000),
      actionItems: presentActionItems(meeting),
      transcriptHint: "Call getCallTranscript for the full transcript (paged) when the summary isn't enough.",
    };
  } catch (err) {
    return fathomFailure(err);
  }
}

async function relatedDeals(emails: string[], excludeEventId: string) {
  if (emails.length === 0) return [];
  const marks = emails.map(() => "?").join(",");
  const res = await getDb().execute({
    sql: `SELECT d.id, d.client_name, d.status, d.deal_value, d.service_category, d.closing_date,
                 d.google_event_id, c.display_name AS closer_name
          FROM deals d LEFT JOIN closers c ON c.id = d.closer_id
          WHERE LOWER(d.client_email) IN (${marks})
          ORDER BY d.created_at DESC LIMIT 6`,
    args: emails,
  });
  return res.rows
    .filter((r) => String(r.google_event_id ?? "") !== excludeEventId)
    .slice(0, 5)
    .map((r) => ({
      dealId: String(r.id),
      clientName: plain(String(r.client_name ?? ""), 200),
      closer: r.closer_name != null ? plain(String(r.closer_name), 120) : null,
      status: String(r.status),
      dealValueCents: Number(r.deal_value ?? 0),
      serviceCategory: r.service_category != null ? plain(String(r.service_category), 1000) : null,
      closingDate: r.closing_date != null ? String(r.closing_date) : null,
    }));
}

export async function getCallContext(
  closer: CloserRecord,
  input: {
    eventId: string;
    fathomRecordingId?: string | null;
    ghlContactId?: string | null;
    ghlSubAccount?: GhlSubAccountId | null;
    messageLimit?: number;
  }
) {
  const event = await requireCallEvent(input.eventId);

  const [links, claims, team, admins] = await Promise.all([
    loadCloserEventLinks(closer.id, [event.id]),
    getAppointmentsIndex([event.id]),
    readClosers(),
    readAdmins().catch(() => []),
  ]);
  const call = summarizeCall(event, closer, links, claims);
  const claim = claims[event.id];
  const pendingDraft = call.pendingDraftId ? await getDealDraft(call.pendingDraftId) : null;

  // Lead emails: external attendees + the setter claim's — never the agency's
  // own addresses (shared calendar, closers, setters, admins, their domain).
  const isInternal = internalEmailMatcher([closer.email, ...team.map((c) => c.email), ...admins.map((a) => a.email)]);
  const emails = new Set(leadEmailsOf(call.attendees, claim?.clientEmail, isInternal));
  // "Other deals for this lead" only follows emails the CALL ties to the lead
  // (attendees, setter claim, the GHL contact the event resolves to) — not a
  // contact the agent picked, or any GHL contact would expose other closers'
  // deals for that address.
  const relatedEmails = new Set(emails);

  // GHL lead: an explicit pick, else resolved from the event.
  let ghl: Section<{ via: string; lead: LeadDetail }> | ({ status: "ambiguous"; candidates: LeadContact[]; message: string });
  try {
    let target: { contactId: string; subAccount: GhlSubAccountId; via: string } | null = null;
    if (input.ghlContactId && input.ghlSubAccount) {
      target = { contactId: input.ghlContactId, subAccount: input.ghlSubAccount, via: "chosen" };
    } else {
      const r = await resolveLeadForCall({
        eventId: event.id,
        title: event.title,
        start: event.start,
        end: event.end,
        emails: [...emails],
      });
      if (r.status === "found") target = { contactId: r.contactId, subAccount: r.subAccount, via: r.via };
      else if (r.status === "ambiguous") {
        ghl = {
          status: "ambiguous",
          candidates: r.candidates,
          message: "More than one GHL contact matches — pass ghlContactId + ghlSubAccount to pick one.",
        };
      } else if (r.status === "error") ghl = { status: "error", message: r.message };
      else ghl = { status: r.status };
    }
    if (target) {
      const lead = await getLeadDetail(target.contactId, target.subAccount, { messageLimit: input.messageLimit });
      ghl = lead ? { status: "ok", via: target.via, lead } : { status: "not_found" };
      if (lead?.contact.email && !isInternal(lead.contact.email)) {
        emails.add(lead.contact.email);
        if (target.via !== "chosen") relatedEmails.add(lead.contact.email);
      }
    }
  } catch (err) {
    console.error("[closerAgent] GHL context failed:", err instanceof Error ? err.message : err);
    ghl = { status: "error", message: "GHL lookup failed — try again" };
  }

  const [fathom, otherDealsForThisLead] = await Promise.all([
    fathomForCall(
      closer.id,
      { start: event.start, end: event.end, title: event.title },
      [...emails],
      input.fathomRecordingId ?? pendingDraft?.fathomRecordingId ?? null
    ),
    relatedDeals([...relatedEmails], event.id).catch(() => []),
  ]);

  return {
    call: {
      ...call,
      description: untrusted("calendar_description", event.description, 3000),
      location: plain(event.location, 300),
      meetLink: event.meetLink,
    },
    setterClaim: claim
      ? {
          setterName: plain(claim.setterName, 120),
          clientName: plain(claim.clientName, 200),
          clientEmail: plain(claim.clientEmail, 254),
          preCallStatus: claim.preCallStatus,
          postCallStatus: claim.postCallStatus,
          notes: untrusted("setter_notes", claim.notes, 2000),
        }
      : null,
    existing: {
      myDealOnThisCall: call.myDeal,
      pendingDraft: pendingDraft
        ? { draftId: pendingDraft.id, updatedAt: pendingDraft.updatedAt, fields: agentDraftFields(pendingDraft.fields) }
        : null,
      otherDealsForThisLead,
    },
    leadEmails: [...emails],
    ghl: ghl!,
    fathom,
  };
}

/** The closer's Fathom recordings in a window (default: last 7 days). */
export async function listCloserRecordings(closerId: string, opts: { from?: string; to?: string }) {
  const gate = await readFathomGate(closerId);
  if (gate) return gate;
  // Same window rules as listMyCalls (Pacific days, rounded default "now").
  const { timeMin, timeMax } = parseWindow(opts.from, opts.to, { beforeMs: 7 * 24 * HOUR, afterMs: 0 });
  try {
    const { meetings, truncated } = await listFathomMeetings(closerId, { createdAfter: timeMin, createdBefore: timeMax });
    return {
      status: "ok" as const,
      recordings: meetings.map((m) => ({ ...presentMeeting(m), actionItemCount: m.actionItems.length })),
      truncated,
      ...(truncated ? { message: "Not every recording in this window fit — narrow from/to to see the rest." } : {}),
    };
  } catch (err) {
    return fathomFailure(err);
  }
}

/** One recording's summary (+ metadata/action items when it's from the last 30 days). */
export async function getCloserRecording(closerId: string, recordingId: string) {
  const gate = await readFathomGate(closerId);
  if (gate) return gate;
  try {
    const now = Date.now();
    const [summary, recent] = await Promise.all([
      getFathomSummary(closerId, recordingId),
      listFathomMeetings(closerId, {
        createdAfter: new Date(now - 30 * 24 * HOUR).toISOString().slice(0, 13) + ":00:00.000Z",
        createdBefore: new Date(now + HOUR).toISOString().slice(0, 13) + ":00:00.000Z",
      }).catch(() => ({ meetings: [] as FathomMeeting[] })),
    ]);
    const meeting = recent.meetings.find((m) => m.recordingId === recordingId);
    return {
      status: "ok" as const,
      recording: meeting ? presentMeeting(meeting) : { recordingId },
      summary: untrusted("fathom_summary", summary, 12_000),
      actionItems: presentActionItems(meeting),
    };
  } catch (err) {
    return fathomFailure(err);
  }
}

export const DEFAULT_TRANSCRIPT_CHARS = 20_000;
export const MAX_TRANSCRIPT_CHARS = 60_000;

/** The transcript as "[hh:mm:ss] Speaker: text" lines, paged by character budget. */
export async function getCloserTranscript(
  closerId: string,
  recordingId: string,
  opts: { offset?: number; maxChars?: number }
) {
  const gate = await readFathomGate(closerId);
  if (gate) return gate;
  try {
    const lines = await getFathomTranscript(closerId, recordingId);
    const offset = Math.max(0, Math.floor(opts.offset ?? 0));
    const budget = Math.min(Math.max(opts.maxChars ?? DEFAULT_TRANSCRIPT_CHARS, 1000), MAX_TRANSCRIPT_CHARS);
    const out: string[] = [];
    let used = 0;
    let i = offset;
    for (; i < lines.length; i++) {
      const l = lines[i];
      const text = `${l.timestamp ? `[${l.timestamp}] ` : ""}${l.speaker}: ${l.text}`;
      if (used + text.length > budget && out.length > 0) break;
      out.push(text);
      used += text.length + 1;
    }
    return {
      status: "ok" as const,
      recordingId,
      totalLines: lines.length,
      fromLine: offset,
      toLine: i,
      nextOffset: i < lines.length ? i : null,
      transcript: untrusted("fathom_transcript", out.join("\n"), MAX_TRANSCRIPT_CHARS + 1000),
    };
  } catch (err) {
    return fathomFailure(err);
  }
}
