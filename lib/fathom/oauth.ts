import crypto from "crypto";
import { z } from "zod";

/**
 * Fathom OAuth app (one app for the agency; each closer authorizes it for
 * their own Fathom account). URLs are the ones Fathom's official TypeScript
 * SDK (fathom-typescript 0.0.43) uses — the public docs don't list the
 * authorize URL. Only scope: `public_api`. Access tokens are short-lived
 * (`expires_in` seconds); refresh tokens are SINGLE-USE (each refresh returns
 * a new one) — see lib/fathom/connection.ts for the race-safe refresh.
 *
 * Env (all three or nothing — unset hides "Connect Fathom"):
 *   FATHOM_CLIENT_ID, FATHOM_CLIENT_SECRET,
 *   FATHOM_REDIRECT_URI = https://<domain>/api/closer/fathom/callback
 *   (must match the redirect registered on the Fathom app exactly).
 */

export const FATHOM_AUTHORIZE_URL = "https://fathom.video/external/v1/oauth2/authorize";
export const FATHOM_TOKEN_URL = "https://fathom.video/external/v1/oauth2/token";
export const FATHOM_SCOPE = "public_api";
/** Refresh this long before Fathom's stated expiry (the SDK uses 5 min). */
const EXPIRY_SKEW_SECONDS = 5 * 60;
const TOKEN_TIMEOUT_MS = 15_000;

export interface FathomOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function getFathomOAuthConfig(): FathomOAuthConfig | null {
  const clientId = process.env.FATHOM_CLIENT_ID?.trim();
  const clientSecret = process.env.FATHOM_CLIENT_SECRET?.trim();
  const redirectUri = process.env.FATHOM_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, redirectUri };
}

export function isFathomConfigured(): boolean {
  return getFathomOAuthConfig() !== null;
}

export function buildFathomAuthorizeUrl(config: FathomOAuthConfig, state: string): string {
  const url = new URL(FATHOM_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", FATHOM_SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("response_type", "code");
  return url.toString();
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
});

export interface FathomTokenSet {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms after which the access token is treated as expired. */
  accessExpiresAt: number;
}

/** The refresh token / code was refused — the closer has to reconnect. */
export class FathomGrantError extends Error {}

async function postToken(config: FathomOAuthConfig, params: Record<string, string>): Promise<FathomTokenSet> {
  const res = await fetch(FATHOM_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  if (res.status === 400 || res.status === 401) {
    // invalid_grant / revoked app — never log the body (it may echo secrets).
    throw new FathomGrantError(`Fathom refused the grant (HTTP ${res.status})`);
  }
  if (!res.ok) throw new Error(`Fathom token endpoint returned HTTP ${res.status}`);
  const parsed = tokenResponseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new Error("Fathom token endpoint returned an unexpected response");
  // No expires_in → assume a short life and refresh early rather than late.
  const lifetime = parsed.data.expires_in ?? 30 * 60;
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    accessExpiresAt: Date.now() + Math.max(60, lifetime - EXPIRY_SKEW_SECONDS) * 1000,
  };
}

export function exchangeFathomCode(config: FathomOAuthConfig, code: string): Promise<FathomTokenSet> {
  return postToken(config, { code, redirect_uri: config.redirectUri, grant_type: "authorization_code" });
}

export function refreshFathomToken(config: FathomOAuthConfig, refreshToken: string): Promise<FathomTokenSet> {
  return postToken(config, { refresh_token: refreshToken, grant_type: "refresh_token" });
}

/* ── OAuth `state`: bound to the closer's session, carried in a cookie ── */

export const FATHOM_STATE_COOKIE = "fathom_oauth";
export const FATHOM_STATE_TTL_SECONDS = 10 * 60;

function stateSecret(): string {
  const s = process.env.SESSION_SECRET;
  if (!s) throw new Error("SESSION_SECRET is required");
  return s;
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", stateSecret()).update(`fathom-state:${payload}`).digest("base64url");
}

/** A fresh state + the signed cookie value that binds it to this closer. */
export function createFathomState(closerId: string, nowMs = Date.now()): { state: string; cookie: string } {
  const state = crypto.randomBytes(24).toString("base64url");
  const exp = Math.floor(nowMs / 1000) + FATHOM_STATE_TTL_SECONDS;
  // base64url so an id can never inject the "." separator.
  const payload = `${state}.${Buffer.from(closerId).toString("base64url")}.${exp}`;
  return { state, cookie: `${payload}.${sign(payload)}` };
}

/**
 * The callback's `state` must equal the one in OUR signed cookie, for the SAME
 * closer who is signed in now, within 10 minutes — otherwise a forged callback
 * could attach someone else's Fathom account (login CSRF).
 */
export function verifyFathomState(
  cookie: string | undefined,
  state: string,
  closerId: string,
  nowMs = Date.now()
): boolean {
  if (!cookie || !state) return false;
  const parts = cookie.split(".");
  if (parts.length !== 4) return false;
  const [cState, cCloser, cExp, sig] = parts;
  const expected = sign(`${cState}.${cCloser}.${cExp}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  if (Number(cExp) * 1000 < nowMs) return false;
  return cState === state && cCloser === Buffer.from(closerId).toString("base64url");
}
