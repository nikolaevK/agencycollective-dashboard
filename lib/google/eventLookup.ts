/**
 * Looking ONE event id up across every subscribed calendar (getCalendarEventById):
 * each calendar answers with the event, "missing" (404/410), "forbidden" (a 403
 * that isn't a quota/rate limit — e.g. a free/busy-only calendar that can never
 * show the event) or "failed" (anything else). Pure + tested.
 */

export type CalendarAnswer<T extends object> = T | "missing" | "forbidden" | "failed";

/** Google reports quota / rate limits as 403 too — those are failures, not "no access". */
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded"]);

export function classifyLookupError(status: number | undefined, reason: string | undefined): "missing" | "forbidden" | "failed" {
  if (status === 404 || status === 410) return "missing";
  if (status === 403 && !(reason && RATE_LIMIT_REASONS.has(reason))) return "forbidden";
  return "failed";
}

/**
 * The event when any calendar has it; "failed" when a calendar errored, or when
 * EVERY calendar refused (an auth problem, not a missing event); null — really
 * not found — when some calendar said "not found" and the rest at most refused.
 */
export function lookupOutcome<T extends object>(answers: CalendarAnswer<T>[]): T | null | "failed" {
  const hit = answers.find((a): a is T => typeof a === "object");
  if (hit) return hit;
  if (answers.includes("failed")) return "failed";
  if (answers.length > 0 && !answers.includes("missing")) return "failed";
  return null;
}
