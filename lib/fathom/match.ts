/**
 * Which Fathom recording is this calendar call? Pure + tested.
 *
 * Fathom's /meetings can't filter by invitee email, so the closer's recordings
 * around the call are listed and scored here:
 *   time   +3  scheduled start within 5 min of the event start
 *          +2  scheduled start within 30 min, OR the recording overlaps the event
 *   email  +3  a recording invitee is one of the lead's emails (event attendees
 *              minus the closer, the GHL contact's email, the setter claim's)
 *   title  +1  the titles share most of their meaningful words
 * high ≥ 5 (time AND email agree), medium 3–4, low 2. A match needs at least
 * medium confidence AND a unique top score; otherwise the closer (or agent)
 * picks from the candidates.
 */

export interface MatchEvent {
  start: string;
  end: string;
  title: string;
  /** Emails that identify the lead (lower-cased by the matcher). */
  leadEmails: string[];
}

export interface MatchRecording {
  recordingId: string;
  title: string;
  scheduledStart: string | null;
  recordingStart: string | null;
  recordingEnd: string | null;
  inviteeEmails: (string | null)[];
}

export type MatchConfidence = "high" | "medium" | "low";

export interface RankedRecording {
  recordingId: string;
  score: number;
  confidence: MatchConfidence;
  reasons: string[];
}

export type RecordingMatchResult =
  | { status: "matched"; match: RankedRecording }
  | { status: "ambiguous"; candidates: RankedRecording[] }
  | { status: "no_match"; candidates: RankedRecording[] };

const MIN = 60_000;
const STOPWORDS = new Set([
  "a", "an", "and", "the", "with", "x", "call", "meeting", "zoom", "google", "meet",
  "intro", "discovery", "strategy", "session", "consult", "consultation", "for", "of", "to",
]);

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

export function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !STOPWORDS.has(t))
  );
}

function titlesAgree(a: string, b: string): boolean {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.min(ta.size, tb.size) >= 0.5;
}

function confidenceOf(score: number): MatchConfidence | null {
  if (score >= 5) return "high";
  if (score >= 3) return "medium";
  if (score >= 2) return "low";
  return null;
}

export function scoreRecording(event: MatchEvent, rec: MatchRecording): RankedRecording | null {
  const reasons: string[] = [];
  const evStart = ms(event.start);
  const evEnd = ms(event.end) ?? (evStart !== null ? evStart + 60 * MIN : null);

  let time = 0;
  const sched = ms(rec.scheduledStart);
  if (evStart !== null && sched !== null) {
    const diff = Math.abs(sched - evStart);
    if (diff <= 5 * MIN) {
      time = 3;
      reasons.push("scheduled for the same start time");
    } else if (diff <= 30 * MIN) {
      time = 2;
      reasons.push(`scheduled ${Math.round(diff / MIN)} min from the event start`);
    }
  }
  const rStart = ms(rec.recordingStart);
  const rEnd = ms(rec.recordingEnd) ?? rStart;
  if (time < 2 && evStart !== null && evEnd !== null && rStart !== null && rEnd !== null) {
    // Calls start late and run over — allow some slack on both sides.
    if (rStart <= evEnd + 30 * MIN && rEnd >= evStart - 10 * MIN) {
      time = 2;
      reasons.push("recorded during the call's time slot");
    }
  }

  let email = 0;
  const lead = new Set(event.leadEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const hit = rec.inviteeEmails.find((e) => e && lead.has(e.toLowerCase()));
  if (hit) {
    email = 3;
    reasons.push(`the lead (${hit.toLowerCase()}) was invited`);
  }

  let title = 0;
  if (titlesAgree(event.title, rec.title)) {
    title = 1;
    reasons.push("similar title");
  }

  const score = time + email + title;
  const confidence = confidenceOf(score);
  return confidence ? { recordingId: rec.recordingId, score, confidence, reasons } : null;
}

export function matchRecordingToEvent(event: MatchEvent, recordings: MatchRecording[]): RecordingMatchResult {
  const ranked = recordings
    .map((r) => scoreRecording(event, r))
    .filter((r): r is RankedRecording => r !== null)
    .sort((a, b) => b.score - a.score);
  const [top, second] = ranked;
  if (!top || top.confidence === "low") return { status: "no_match", candidates: ranked.slice(0, 3) };
  if (second && second.score >= top.score) {
    return { status: "ambiguous", candidates: ranked.filter((r) => r.confidence !== "low").slice(0, 5) };
  }
  return { status: "matched", match: top };
}
