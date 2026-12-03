import { getContactById, getContactNotes, findContactByEmail, getContactBatch } from "../ghl/contacts";
import { getContactConversations, getConversationMessages } from "../ghl/conversations";
import { searchOpportunitiesByContact } from "../ghl/opportunities";
import { listPipelines } from "../ghl/pipelines";
import { isGhlConfigured, describeError } from "../ghl/client";
import {
  getConfiguredSubAccountIds,
  isValidSubAccountId,
  type GhlSubAccountId,
} from "../ghl/subAccounts";
import { ensureLinkForEvent } from "../attendanceSync";
import { CloserAgentError } from "./errors";
import { clip, plain, untrusted } from "./untrusted";
import { extractPageText } from "../urlValidation";

/**
 * GHL reads for a closer's agent — the same reach as the closer portal's GHL
 * Contacts page (any contact in either sub-account), shaped for deal drafting:
 * who the lead is, where their opportunity sits, and what was said in
 * messages and notes. Phone numbers and street addresses are left out (a deal
 * doesn't need them). Read-only: nothing here writes to GHL.
 */

const MAX_THREADS = 3;
export const DEFAULT_MESSAGE_LIMIT = 30;
export const MAX_MESSAGE_LIMIT = 100;

export interface LeadContact {
  contactId: string;
  subAccount: GhlSubAccountId;
  name: string | null;
  email: string | null;
  additionalEmails: string[];
  companyName: string | null;
  source: string | null;
  tags: string[];
  country: string | null;
  timezone: string | null;
  dateAdded: string | null;
}

export interface LeadDetail {
  contact: LeadContact;
  opportunities: {
    id: string;
    name: string | null;
    pipeline: string | null;
    stage: string | null;
    status: string | null;
    monetaryValueDollars: number | null;
    updatedAt: string | null;
  }[];
  notes: { date: string | null; body: string | null }[];
  messages: { date: string; direction: string; channel: string; body: string | null; attachments: number }[];
  messagesTruncated: boolean;
}

/** GHL keeps notes (and email messages) as HTML — the agent gets text, not markup. */
export function ghlText(body: string | null | undefined): string | null {
  if (!body) return null;
  return /<\/?[a-z!][^>]*>/i.test(body) ? extractPageText(body, 8000) : body;
}

export function parseSubAccount(raw: unknown): GhlSubAccountId {
  if (!isValidSubAccountId(raw)) {
    throw new CloserAgentError("invalid_request", `subAccount must be one of: ${getConfiguredSubAccountIds().join(", ")}`);
  }
  if (!isGhlConfigured(raw)) throw new CloserAgentError("unavailable", `GHL sub-account "${raw}" is not configured`);
  return raw;
}

function toLeadContact(c: Awaited<ReturnType<typeof getContactById>>, sub: GhlSubAccountId): LeadContact | null {
  if (!c) return null;
  // Lead-controlled text: clipped + bracket-free (see untrusted.ts).
  const name = c.contactName || [c.firstName, c.lastName].filter(Boolean).join(" ") || null;
  return {
    contactId: c.id,
    subAccount: sub,
    name: plain(name, 120),
    email: plain(c.email?.toLowerCase(), 254),
    additionalEmails: (c.additionalEmails ?? [])
      .slice(0, 10)
      .map((e) => plain(String(e).toLowerCase(), 254))
      .filter((e): e is string => !!e),
    companyName: plain(c.companyName, 200),
    source: plain(c.source, 120),
    tags: (c.tags ?? []).slice(0, 30).map((t) => plain(t, 60)).filter((t): t is string => !!t),
    country: plain(c.country, 60),
    timezone: plain(c.timezone, 60),
    dateAdded: c.dateAdded ?? null,
  };
}

async function stageNames(sub: GhlSubAccountId): Promise<Map<string, { pipeline: string; stages: Map<string, string> }>> {
  const out = new Map<string, { pipeline: string; stages: Map<string, string> }>();
  try {
    for (const p of await listPipelines(sub)) {
      out.set(p.id, { pipeline: p.name, stages: new Map(p.stages.map((s) => [s.id, s.name])) });
    }
  } catch {
    // names are a nicety — ids still identify the opportunity
  }
  return out;
}

async function recentMessages(contactId: string, sub: GhlSubAccountId, limit: number) {
  const threads = (await getContactConversations(contactId, sub)).slice(0, MAX_THREADS);
  const perThread = await Promise.all(threads.map((t) => getConversationMessages(t.id, sub).catch(() => [])));
  const all = perThread.flat().filter((m) => m.dateAdded);
  all.sort((a, b) => Date.parse(b.dateAdded) - Date.parse(a.dateAdded));
  const picked = all.slice(0, limit).reverse(); // oldest → newest reads naturally
  return {
    truncated: all.length > limit,
    messages: picked.map((m) => ({
      date: m.dateAdded,
      direction: m.direction,
      channel: m.type.replace(/^TYPE_/, "").toLowerCase(),
      body: untrusted("ghl_message", ghlText(m.body), 1000),
      attachments: m.attachments.length,
    })),
  };
}

/** Contact + opportunities + notes + recent messages. Null when the contact doesn't exist. */
export async function getLeadDetail(
  contactId: string,
  sub: GhlSubAccountId,
  opts: { messageLimit?: number } = {}
): Promise<LeadDetail | null> {
  const contact = toLeadContact(await getContactById(contactId, sub), sub);
  if (!contact) return null;
  const limit = Math.min(Math.max(opts.messageLimit ?? DEFAULT_MESSAGE_LIMIT, 0), MAX_MESSAGE_LIMIT);
  const [opps, names, notes, msgs] = await Promise.all([
    searchOpportunitiesByContact(contactId, sub).catch(() => []),
    stageNames(sub),
    getContactNotes(contactId, sub).catch(() => []),
    limit > 0 ? recentMessages(contactId, sub, limit).catch(() => ({ truncated: false, messages: [] })) : null,
  ]);
  return {
    contact,
    opportunities: opps.map((o) => {
      const p = names.get(o.pipelineId);
      return {
        id: o.id,
        name: plain(o.name, 200),
        pipeline: p?.pipeline ?? null,
        stage: p?.stages.get(o.pipelineStageId) ?? null,
        status: o.status,
        monetaryValueDollars: o.monetaryValue,
        updatedAt: o.updatedAt,
      };
    }),
    notes: notes
      .slice(0, 10)
      .map((n) => ({ date: n.dateAdded ?? null, body: untrusted("ghl_note", ghlText(n.body), 1500) })),
    messages: msgs?.messages ?? [],
    messagesTruncated: msgs?.truncated ?? false,
  };
}

export type LeadResolution =
  | { status: "found"; via: "event_link" | "email"; contactId: string; subAccount: GhlSubAccountId }
  | { status: "ambiguous"; candidates: LeadContact[] }
  | { status: "not_found" }
  | { status: "not_configured" }
  | { status: "error"; message: string };

/**
 * The lead behind a calendar call: the event's GHL appointment link first
 * (its stamped sub-account is authoritative, same rule as the deal sync),
 * then an exact email lookup in every configured sub-account. Two different
 * contacts → ambiguous (the agent passes ghlContactId to pick).
 */
export async function resolveLeadForCall(input: {
  eventId: string;
  title: string;
  start: string;
  end: string;
  emails: string[];
}): Promise<LeadResolution> {
  const subs = getConfiguredSubAccountIds();
  if (subs.length === 0) return { status: "not_configured" };
  try {
    const link = await ensureLinkForEvent({
      googleEventId: input.eventId,
      title: input.title,
      startTime: input.start,
      endTime: input.end,
    });
    if (link?.ghlContactId && isGhlConfigured(link.subAccountId)) {
      return { status: "found", via: "event_link", contactId: link.ghlContactId, subAccount: link.subAccountId };
    }
  } catch (err) {
    console.warn("[closerAgent] event link lookup failed:", describeError(err));
  }

  const hits = new Map<string, { contactId: string; sub: GhlSubAccountId }>();
  let failed = false;
  // Every (email, sub-account) pair at once — a slow GHL shouldn't stack
  // five sequential lookups toward the tool's time limit.
  const pairs = input.emails.slice(0, 5).flatMap((email) => subs.map((sub) => ({ email, sub })));
  const results = await Promise.allSettled(pairs.map((p) => findContactByEmail(p.email, p.sub)));
  results.forEach((r, i) => {
    if (r.status === "rejected") failed = true;
    else if (r.value) hits.set(`${pairs[i].sub}:${r.value.id}`, { contactId: r.value.id, sub: pairs[i].sub });
  });
  const found = [...hits.values()];
  if (found.length === 1) {
    return { status: "found", via: "email", contactId: found[0].contactId, subAccount: found[0].sub };
  }
  if (found.length > 1) {
    const contacts = await Promise.all(
      found.slice(0, 5).map(async (h) => toLeadContact(await getContactById(h.contactId, h.sub).catch(() => null), h.sub))
    );
    return { status: "ambiguous", candidates: contacts.filter((c): c is LeadContact => !!c) };
  }
  return failed ? { status: "error", message: "GHL lookup failed — try again" } : { status: "not_found" };
}

/** Contact search, like the portal's GHL Contacts page (one sub-account or all). */
export async function searchLeads(query: string, opts: { subAccount?: GhlSubAccountId; limit?: number }) {
  const q = query.trim();
  if (q.length < 2) throw new CloserAgentError("invalid_request", "query must be at least 2 characters");
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 25);
  const subs = opts.subAccount ? [opts.subAccount] : getConfiguredSubAccountIds();
  if (subs.length === 0) throw new CloserAgentError("unavailable", "GHL is not configured");
  const results = await Promise.allSettled(
    subs.map((sub) => getContactBatch({ query: q, page: 1, pageLimit: limit, subAccountId: sub }))
  );
  const contacts: (LeadContact & { lastAppointmentTime: string | null; nextAppointmentTime: string | null })[] = [];
  const errors: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      errors.push(`${subs[i]}: ${clip(describeError(r.reason), 200)}`);
      return;
    }
    for (const c of r.value.contacts.slice(0, limit)) {
      const lead = toLeadContact(c, subs[i]);
      if (lead) {
        contacts.push({
          ...lead,
          lastAppointmentTime: c.lastAppointmentTime ?? null,
          nextAppointmentTime: c.nextAppointmentTime ?? null,
        });
      }
    }
  });
  return { contacts, errors };
}
