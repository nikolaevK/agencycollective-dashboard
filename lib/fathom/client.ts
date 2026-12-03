import { z } from "zod";
import { cachedSingleflight } from "../ghl/util";
import { getFathomAccessToken, invalidateFathomAccessToken } from "./connection";

/**
 * Read-only Fathom External API client, called with a closer's OAuth token
 * (lib/fathom/connection.ts) — so it only ever sees recordings that closer
 * recorded or that were shared with them / their team.
 *
 * Fathom limits: 60 calls/min per account; summary + transcript are "heavy"
 * (30/min, can drop to 5/min). Every read is cached per closer in L1 (short
 * TTL, single-flight) and a 429 surfaces as FathomRateLimitError with the
 * Retry-After, never a silent retry loop. OAuth apps can't use
 * include_summary / include_transcript on /meetings — those come from
 * /recordings/{id}/summary and /transcript.
 */

export const FATHOM_API_BASE = "https://api.fathom.ai/external/v1";
const REQUEST_TIMEOUT_MS = 15_000;
const LIST_TTL_SECONDS = 5 * 60;
const CONTENT_TTL_SECONDS = 10 * 60;
const MAX_LIST_PAGES = 5;

export class FathomRateLimitError extends Error {
  constructor(public retryAfterSeconds: number) {
    super(`Fathom rate limit reached — retry in ${retryAfterSeconds}s.`);
  }
}
export class FathomApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Query = Record<string, string | string[] | boolean | undefined>;

function buildUrl(path: string, query?: Query): URL {
  const url = new URL(`${FATHOM_API_BASE}${path}`);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(`${k}[]`, item);
    else url.searchParams.set(k, String(v));
  }
  return url;
}

async function fathomGet(closerId: string, path: string, query?: Query): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getFathomAccessToken(closerId);
    const res = await fetch(buildUrl(path, query), {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: "no-store",
    });
    if (res.status === 401 && attempt === 0) {
      // Expired/revoked access token — force a refresh and try once more.
      await invalidateFathomAccessToken(closerId, token);
      continue;
    }
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after") ?? res.headers.get("ratelimit-reset") ?? 60);
      throw new FathomRateLimitError(Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 60);
    }
    if (res.status === 404) throw new FathomApiError(404, "Fathom recording not found (or not shared with you).");
    if (res.status === 403) throw new FathomApiError(403, "Fathom refused access to this recording.");
    if (!res.ok) throw new FathomApiError(res.status, `Fathom API returned HTTP ${res.status}.`);
    return res.json();
  }
  throw new FathomApiError(401, "Fathom rejected the connection — reconnect Fathom on the AI Agent page.");
}

/* ── Schemas (lenient: unknown keys pass, optional sections may be null) ── */

const inviteeSchema = z.object({
  name: z.string().nullish(),
  email: z.string().nullish(),
  is_external: z.boolean().nullish(),
});
const actionItemSchema = z.object({
  description: z.string().nullish(),
  completed: z.boolean().nullish(),
  recording_timestamp: z.string().nullish(),
  recording_playback_url: z.string().nullish(),
  assignee: z.object({ name: z.string().nullish(), email: z.string().nullish() }).nullish(),
});
const meetingSchema = z.object({
  recording_id: z.union([z.number(), z.string()]),
  title: z.string().nullish(),
  meeting_title: z.string().nullish(),
  url: z.string().nullish(),
  share_url: z.string().nullish(),
  created_at: z.string().nullish(),
  scheduled_start_time: z.string().nullish(),
  scheduled_end_time: z.string().nullish(),
  recording_start_time: z.string().nullish(),
  recording_end_time: z.string().nullish(),
  calendar_invitees: z.array(inviteeSchema).nullish(),
  recorded_by: z.object({ name: z.string().nullish(), email: z.string().nullish() }).nullish(),
  action_items: z.array(actionItemSchema).nullish(),
});
const listSchema = z.object({
  items: z.array(z.unknown()).nullish(),
  next_cursor: z.string().nullish(),
});

export interface FathomMeeting {
  recordingId: string;
  title: string;
  meetingTitle: string | null;
  url: string | null;
  shareUrl: string | null;
  createdAt: string | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  recordingStart: string | null;
  recordingEnd: string | null;
  invitees: { name: string | null; email: string | null; isExternal: boolean }[];
  recordedBy: { name: string | null; email: string | null } | null;
  actionItems: { description: string; completed: boolean; timestamp: string | null; playbackUrl: string | null; assignee: string | null }[];
}

function normMeeting(raw: z.infer<typeof meetingSchema>): FathomMeeting {
  return {
    recordingId: String(raw.recording_id),
    title: raw.title ?? raw.meeting_title ?? "(untitled)",
    meetingTitle: raw.meeting_title ?? null,
    url: raw.url ?? null,
    shareUrl: raw.share_url ?? null,
    createdAt: raw.created_at ?? null,
    scheduledStart: raw.scheduled_start_time ?? null,
    scheduledEnd: raw.scheduled_end_time ?? null,
    recordingStart: raw.recording_start_time ?? null,
    recordingEnd: raw.recording_end_time ?? null,
    invitees: (raw.calendar_invitees ?? []).map((i) => ({
      name: i.name ?? null,
      email: i.email ? i.email.toLowerCase() : null,
      isExternal: !!i.is_external,
    })),
    recordedBy: raw.recorded_by ? { name: raw.recorded_by.name ?? null, email: raw.recorded_by.email ?? null } : null,
    actionItems: (raw.action_items ?? [])
      .filter((a) => a.description)
      .map((a) => ({
        description: a.description ?? "",
        completed: !!a.completed,
        timestamp: a.recording_timestamp ?? null,
        playbackUrl: a.recording_playback_url ?? null,
        assignee: a.assignee?.name ?? a.assignee?.email ?? null,
      })),
  };
}

/**
 * The closer's meetings CREATED in [after, before] (a recording is created when
 * the call ends — widen the window accordingly). Includes action items (not a
 * "heavy" include). Cached 5 min per closer + window. At most MAX_LIST_PAGES
 * pages are read; `truncated` says the window held more.
 */
export async function listFathomMeetings(
  closerId: string,
  window: { createdAfter: string; createdBefore: string }
): Promise<{ meetings: FathomMeeting[]; truncated: boolean }> {
  return cachedSingleflight(
    `fathom:meetings:${closerId}:${window.createdAfter}:${window.createdBefore}`,
    LIST_TTL_SECONDS,
    async () => {
      const out: FathomMeeting[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const raw = listSchema.safeParse(
          await fathomGet(closerId, "/meetings", {
            created_after: window.createdAfter,
            created_before: window.createdBefore,
            include_action_items: true,
            cursor,
          })
        );
        if (!raw.success) throw new FathomApiError(502, "Fathom returned an unexpected meetings response.");
        for (const item of raw.data.items ?? []) {
          const m = meetingSchema.safeParse(item);
          if (m.success) out.push(normMeeting(m.data));
        }
        cursor = raw.data.next_cursor ?? undefined;
        if (!cursor) break;
      }
      return { meetings: out, truncated: !!cursor };
    }
  );
}

const summarySchema = z.object({
  summary: z.object({ template_name: z.string().nullish(), markdown_formatted: z.string().nullish() }).nullish(),
});

/** The recording's AI summary (markdown), or null when Fathom has none yet. */
export async function getFathomSummary(closerId: string, recordingId: string): Promise<string | null> {
  return cachedSingleflight(`fathom:summary:${closerId}:${recordingId}`, CONTENT_TTL_SECONDS, async () => {
    const raw = summarySchema.safeParse(
      await fathomGet(closerId, `/recordings/${encodeURIComponent(recordingId)}/summary`)
    );
    if (!raw.success) throw new FathomApiError(502, "Fathom returned an unexpected summary response.");
    return raw.data.summary?.markdown_formatted ?? null;
  });
}

const transcriptSchema = z.object({
  transcript: z
    .array(
      z.object({
        speaker: z
          .object({ display_name: z.string().nullish(), matched_calendar_invitee_email: z.string().nullish() })
          .nullish(),
        text: z.string().nullish(),
        timestamp: z.string().nullish(),
      })
    )
    .nullish(),
});

export interface FathomTranscriptLine {
  speaker: string;
  speakerEmail: string | null;
  text: string;
  timestamp: string | null;
}

export async function getFathomTranscript(closerId: string, recordingId: string): Promise<FathomTranscriptLine[]> {
  return cachedSingleflight(`fathom:transcript:${closerId}:${recordingId}`, CONTENT_TTL_SECONDS, async () => {
    const raw = transcriptSchema.safeParse(
      await fathomGet(closerId, `/recordings/${encodeURIComponent(recordingId)}/transcript`)
    );
    if (!raw.success) throw new FathomApiError(502, "Fathom returned an unexpected transcript response.");
    return (raw.data.transcript ?? [])
      .filter((l) => l.text)
      .map((l) => ({
        speaker: l.speaker?.display_name ?? "Unknown",
        speakerEmail: l.speaker?.matched_calendar_invitee_email ?? null,
        text: l.text ?? "",
        timestamp: l.timestamp ?? null,
      }));
  });
}
