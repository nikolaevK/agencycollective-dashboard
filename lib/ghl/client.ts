// GHL API v2 client — Private Integration Token auth.
//
// Supports multiple GHL sub-accounts in parallel. Each request optionally
// names a sub-account via `RequestOpts.subAccountId`; callers that don't
// specify get the default account (kept stable for backward compatibility).
// Sub-account → PIT/locationId mapping lives in `./subAccounts`.

import {
  DEFAULT_SUB_ACCOUNT_ID,
  getSubAccountEnv,
  getConfiguredSubAccountIds,
  type GhlSubAccountId,
} from "./subAccounts";

const BASE_URL = "https://services.leadconnectorhq.com";

// Default Version. Resource modules can override per call — opportunities,
// workflows and conversations need `2023-02-21` while contacts is happy on
// the older one. Sending the wrong Version returns 404/422, not a clear
// error message, so this matters.
const DEFAULT_VERSION = "2021-07-28";

export class GhlApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.name = "GhlApiError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Reduce an arbitrary error to a single safe log line. Avoids dumping the
 * raw `GhlApiError.body` (which can echo PII from GHL) or full stack traces
 * to the request log.
 */
export function describeError(err: unknown): string {
  if (err instanceof GhlApiError) return `${err.status} ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

export class GhlNotConfiguredError extends Error {
  subAccountId: GhlSubAccountId;
  constructor(subAccountId: GhlSubAccountId = DEFAULT_SUB_ACCOUNT_ID) {
    const envHint =
      subAccountId === "agency"
        ? "GHL_PIT_AGENCY and GHL_LOCATION_ID_AGENCY"
        : "GHL_PIT and GHL_LOCATION_ID";
    super(
      `GHL sub-account "${subAccountId}" is not configured. Set ${envHint} in .env.local.`
    );
    this.name = "GhlNotConfiguredError";
    this.subAccountId = subAccountId;
  }
}

export function getGhlConfig(
  subAccountId: GhlSubAccountId = DEFAULT_SUB_ACCOUNT_ID
): { pit: string; locationId: string; subAccountId: GhlSubAccountId } {
  const env = getSubAccountEnv(subAccountId);
  if (!env) throw new GhlNotConfiguredError(subAccountId);
  return { ...env, subAccountId };
}

/** True when the named sub-account has its env vars set, or — when called
 *  without args — when ANY sub-account is configured. The latter shape is
 *  what API routes use to gate "is GHL available at all?" branches. */
export function isGhlConfigured(subAccountId?: GhlSubAccountId): boolean {
  if (subAccountId) return getSubAccountEnv(subAccountId) !== null;
  return getConfiguredSubAccountIds().length > 0;
}

// ── Rate limiter ─────────────────────────────────────────────────────
//
// Token bucket gating every outbound GHL call, per server instance. GHL
// documents 100 requests per 10 s per Private Integration per location; the
// bucket below is deliberately more generous (bulk page loads were tuned
// against what GHL tolerates in practice) and relies on the 429 retry for the
// overshoot. Two things keep the SYNC writes safe from that:
//   - writes jump the queue (`acquire(true)`), so a bulk read fanning out
//     hundreds of GETs can't hold a stage move or tag write behind it;
//   - writes get more 429 patience than reads (MAX_429_RETRIES_WRITE).
//
// The limiter is global, shared across all sub-accounts. GHL rate-limits per
// PIT, so this is conservative across two accounts and keeps things simple.

class RateLimiter {
  private tokens: number;
  private lastRefill: number;
  private waiters: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private capacity: number, private refillPerSec: number) {
    this.tokens = capacity;
    this.lastRefill = Date.now();
  }

  /** `priority` callers (writes) go to the front of the queue. */
  acquire(priority = false): Promise<void> {
    return new Promise<void>((resolve) => {
      if (priority) this.waiters.unshift(resolve);
      else this.waiters.push(resolve);
      this.drain();
    });
  }

  private refill() {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
      this.lastRefill = now;
    }
  }

  private drain() {
    this.refill();
    while (this.tokens >= 1 && this.waiters.length > 0) {
      this.tokens -= 1;
      const next = this.waiters.shift()!;
      next();
    }
    if (this.waiters.length > 0 && !this.timer) {
      const need = 1 - this.tokens;
      const waitMs = Math.max(50, Math.ceil((need / this.refillPerSec) * 1000));
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain();
      }, waitMs);
    }
  }
}

// 50/s sustained lets bulk paginated fetches (calendars, opportunities,
// conversations) drain quickly; the 429 retry below absorbs what GHL rejects.
const limiter = new RateLimiter(50, 50);

// ── Request ──────────────────────────────────────────────────────────

interface RequestOpts {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  query?: Record<string, string | number | undefined | null>;
  body?: unknown;
  /** Override the GHL Version header. Some endpoints require 2023-02-21. */
  version?: string;
  /** Which sub-account's PIT to send. Defaults to DEFAULT_SUB_ACCOUNT_ID. */
  subAccountId?: GhlSubAccountId;
  /** A POST that only READS (GHL's search endpoints): queued and retried
   *  like a GET — no jumping ahead of the sync writes, safe to repeat. */
  readOnly?: boolean;
}

const MAX_429_RETRIES = 4;
// A sync write that gives up is a lead left in the wrong stage — wait longer.
const MAX_429_RETRIES_WRITE = 6;
// No GHL call may hang a request (or a background sync) indefinitely.
const REQUEST_TIMEOUT_MS = 15_000;
// Network errors, timeouts and 5xx on requests that are safe to repeat: reads,
// and PUT/DELETE (same end state however often they run). POSTs create things
// (an opportunity, a note) — a retry after an unanswered one could duplicate.
const MAX_TRANSIENT_RETRIES = 2;

export async function ghlRequest<T>(path: string, opts: RequestOpts = {}): Promise<T> {
  const subAccountId = opts.subAccountId ?? DEFAULT_SUB_ACCOUNT_ID;
  const { pit } = getGhlConfig(subAccountId);
  const method = opts.method ?? "GET";
  const version = opts.version ?? DEFAULT_VERSION;
  const isWrite = method !== "GET" && !opts.readOnly;
  const repeatable = !isWrite || (method !== "POST" && method !== "PATCH");
  const max429 = isWrite ? MAX_429_RETRIES_WRITE : MAX_429_RETRIES;

  const url = new URL(BASE_URL + path);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
  }

  let attempt = 0;
  let transient = 0;
  while (true) {
    await limiter.acquire(isWrite);

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${pit}`,
          Version: version,
          Accept: "application/json",
          ...(opts.body ? { "Content-Type": "application/json" } : {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      // Network failure or timeout — the request may or may not have landed.
      if (repeatable && transient < MAX_TRANSIENT_RETRIES) {
        transient += 1;
        await new Promise((r) => setTimeout(r, 400 * transient));
        continue;
      }
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new GhlApiError(0, null, timedOut ? `GHL ${method} ${path} timed out` : `GHL ${method} ${path} could not be reached`);
    }

    if (res.status >= 500 && repeatable && transient < MAX_TRANSIENT_RETRIES) {
      transient += 1;
      await new Promise((r) => setTimeout(r, 400 * transient));
      continue;
    }

    // Transparent 429 retry — GHL bursts can over-run our limiter when
    // concurrent callers all happen to grab tokens at once. Read the
    // Retry-After header (seconds) if present, otherwise back off
    // exponentially.
    if (res.status === 429 && attempt < max429) {
      attempt += 1;
      const retryAfter = res.headers.get("Retry-After");
      const ra = retryAfter ? Number(retryAfter) : NaN;
      const waitMs = Number.isFinite(ra) && ra > 0
        ? Math.min(15_000, ra * 1000)
        : Math.min(8_000, 500 * Math.pow(2, attempt));
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    let payload: unknown = null;
    const text = await res.text();
    if (text) {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }

    if (!res.ok) {
      const message =
        payload && typeof payload === "object" && "message" in payload && typeof (payload as Record<string, unknown>).message === "string"
          ? String((payload as Record<string, unknown>).message)
          : `GHL ${method} ${path} failed (${res.status})`;
      throw new GhlApiError(res.status, payload, message);
    }

    return payload as T;
  }
}
