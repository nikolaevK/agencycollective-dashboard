import { getDb, ensureMigrated } from "../db";
import {
  getCalendarEventById,
  getCalendarEvents,
  CalendarNotConnectedError,
  type CalendarEvent,
} from "../google/calendar";
import { getAppointmentsIndex } from "../appointments";
import { businessDayStartMs, isRealYmd } from "../businessTime";
import type { CloserRecord } from "../closers";
import { CloserAgentError } from "./errors";
import { plain } from "./untrusted";

/**
 * The calls a closer's agent works from: the shared sales calendar (the same
 * events the closer portal's calendar shows), annotated per closer — their
 * deal / pending draft / attendance mark on each event, the setter claim, and
 * a `mine` flag (the closer is an attendee, or already marked/linked it).
 */

const MAX_WINDOW_DAYS = 31;
const DAY = 86_400_000;

export interface CallSummary {
  eventId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  cancelled: boolean;
  attendees: { email: string; name: string | null }[];
  mine: boolean;
  myDeal: { id: string; status: string; dealValueCents: number } | null;
  pendingDraftId: string | null;
  myAttendance: "showed" | "no_show" | null;
  setterClaim: { setterName: string | null; clientName: string | null; clientEmail: string | null } | null;
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

interface EventLinks {
  deals: Map<string, { id: string; status: string; dealValueCents: number }>;
  drafts: Map<string, string>;
  attendance: Map<string, "showed" | "no_show">;
}

/** This closer's deals, pending agent drafts and attendance marks on the events. */
export async function loadCloserEventLinks(closerId: string, eventIds: string[]): Promise<EventLinks> {
  await ensureMigrated();
  const db = getDb();
  const links: EventLinks = { deals: new Map(), drafts: new Map(), attendance: new Map() };
  for (const ids of chunk([...new Set(eventIds)].filter(Boolean), 200)) {
    const marks = ids.map(() => "?").join(",");
    const [deals, drafts, attendance] = await db.batch(
      [
        {
          sql: `SELECT id, google_event_id, status, deal_value FROM deals
                WHERE closer_id = ? AND google_event_id IN (${marks})`,
          args: [closerId, ...ids],
        },
        {
          // Only the closer's OWN agent drafts — admin/API drafts aren't this
          // agent's to see or edit (they carry setter/paid fields).
          sql: `SELECT id, google_event_id FROM deal_drafts
                WHERE closer_id = ? AND status = 'pending' AND source = 'closer_agent'
                  AND google_event_id IN (${marks})`,
          args: [closerId, ...ids],
        },
        {
          sql: `SELECT google_event_id, show_status FROM event_attendance
                WHERE closer_id = ? AND google_event_id IN (${marks})`,
          args: [closerId, ...ids],
        },
      ],
      "read"
    );
    for (const r of deals.rows) {
      links.deals.set(String(r.google_event_id), {
        id: String(r.id),
        status: String(r.status),
        dealValueCents: Number(r.deal_value ?? 0),
      });
    }
    for (const r of drafts.rows) links.drafts.set(String(r.google_event_id), String(r.id));
    for (const r of attendance.rows) {
      const s = String(r.show_status);
      if (s === "showed" || s === "no_show") links.attendance.set(String(r.google_event_id), s);
    }
  }
  return links;
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const ROUND_MS = 10 * 60_000;

/** A window bound: yyyy-mm-dd = that BUSINESS-timezone day (from = its start,
 *  to = its end, inclusive), anything else an ISO timestamp. NaN when invalid. */
function parseBound(raw: string, edge: "start" | "end"): number {
  const v = raw.trim();
  if (YMD_RE.test(v)) {
    if (!isRealYmd(v)) return NaN;
    if (edge === "start") return businessDayStartMs(v);
    const next = new Date(Date.UTC(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8, 10) + 1)).toISOString().slice(0, 10);
    return businessDayStartMs(next) - 1;
  }
  return Date.parse(v);
}

/** A calendar failure as the agent should see it: "unavailable", never an empty answer. */
function calendarUnavailable(err: unknown): CloserAgentError {
  if (err instanceof CalendarNotConnectedError) {
    return new CloserAgentError("unavailable", "The sales calendar isn't connected — an admin has to connect Google Calendar.");
  }
  console.warn("[closerAgent] calendar lookup failed:", err instanceof Error ? err.message : err);
  return new CloserAgentError("unavailable", "The sales calendar didn't answer — try again in a moment.");
}

/** The calendar event behind an eventId: not_found only when Google says so. */
export async function requireCallEvent(eventId: string): Promise<CalendarEvent> {
  let event: CalendarEvent | null;
  try {
    event = await getCalendarEventById(eventId);
  } catch (err) {
    throw calendarUnavailable(err);
  }
  if (!event) throw new CloserAgentError("not_found", "No calendar event with that eventId (see listMyCalls).");
  return event;
}

/**
 * from/to → an ISO window. Defaults are relative to "now" ROUNDED UP to
 * 10 min, so repeated default calls hit the same calendar/Fathom cache entry
 * instead of a new millisecond-keyed one each time.
 */
export function parseWindow(
  from?: string | null,
  to?: string | null,
  defaults: { beforeMs: number; afterMs: number } = { beforeMs: 7 * DAY, afterMs: DAY }
): { timeMin: string; timeMax: string } {
  const now = Math.ceil(Date.now() / ROUND_MS) * ROUND_MS;
  const fromMs = from ? parseBound(from, "start") : now - defaults.beforeMs;
  const toMs = to ? parseBound(to, "end") : now + defaults.afterMs;
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    throw new CloserAgentError("invalid_request", "from/to must be dates (yyyy-mm-dd, US Pacific days) or ISO timestamps");
  }
  if (toMs <= fromMs) throw new CloserAgentError("invalid_request", "to must be after from");
  if (toMs - fromMs > MAX_WINDOW_DAYS * DAY) {
    throw new CloserAgentError("invalid_request", `The window can span at most ${MAX_WINDOW_DAYS} days`);
  }
  return { timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString() };
}

export function summarizeCall(
  e: CalendarEvent,
  closer: CloserRecord,
  links: EventLinks,
  claims: Awaited<ReturnType<typeof getAppointmentsIndex>>
): CallSummary {
  const closerEmail = closer.email.trim().toLowerCase();
  const attendees = e.attendees.map((a) => ({ email: a.email.toLowerCase(), name: plain(a.displayName, 120) }));
  const myDeal = links.deals.get(e.id) ?? null;
  const pendingDraftId = links.drafts.get(e.id) ?? null;
  const myAttendance = links.attendance.get(e.id) ?? null;
  const claim = claims[e.id];
  return {
    eventId: e.id,
    title: plain(e.title, 300) ?? "",
    start: e.start,
    end: e.end,
    allDay: e.allDay,
    cancelled: e.status === "cancelled",
    attendees,
    mine:
      attendees.some((a) => a.email === closerEmail) || !!myDeal || !!pendingDraftId || !!myAttendance,
    myDeal,
    pendingDraftId,
    myAttendance,
    setterClaim: claim
      ? {
          setterName: plain(claim.setterName, 120),
          clientName: plain(claim.clientName, 200),
          clientEmail: plain(claim.clientEmail, 254),
        }
      : null,
  };
}

export async function listCloserCalls(
  closer: CloserRecord,
  opts: { from?: string; to?: string; query?: string; onlyMine?: boolean; onlyWithoutDeal?: boolean; limit?: number }
): Promise<CallSummary[]> {
  const { timeMin, timeMax } = parseWindow(opts.from, opts.to);
  // strict: an outage must read as "unavailable", not as "no calls".
  const events = (await getCalendarEvents(timeMin, timeMax, { strict: true }).catch((err) => {
    throw calendarUnavailable(err);
  })).filter((e) => !e.allDay);
  const ids = events.map((e) => e.id);
  const [links, claims] = await Promise.all([loadCloserEventLinks(closer.id, ids), getAppointmentsIndex(ids)]);
  const q = opts.query?.trim().toLowerCase() ?? "";
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 250);
  // Newest first, so a busy window cut at `limit` drops the OLDEST calls.
  return events
    .reverse()
    .map((e) => summarizeCall(e, closer, links, claims))
    .filter((c) => !opts.onlyMine || c.mine)
    .filter((c) => !opts.onlyWithoutDeal || !c.myDeal)
    .filter(
      (c) =>
        !q ||
        c.title.toLowerCase().includes(q) ||
        c.attendees.some((a) => a.email.includes(q) || (a.name ?? "").toLowerCase().includes(q)) ||
        (c.setterClaim?.clientName ?? "").toLowerCase().includes(q) ||
        (c.setterClaim?.clientEmail ?? "").toLowerCase().includes(q)
    )
    .slice(0, limit);
}
