import crypto from "crypto";
import { getDb, ensureMigrated } from "../db";
import {
  getFathomOAuthConfig,
  refreshFathomToken,
  FathomGrantError,
  type FathomTokenSet,
} from "./oauth";

/**
 * A closer's Fathom connection (table closer_fathom_connections): the OAuth
 * tokens, AES-256-GCM encrypted (key derived from SESSION_SECRET, its own
 * salt). Never returned to a browser or an agent, never logged.
 *
 * Refresh is the delicate part: Fathom refresh tokens are SINGLE-USE, so two
 * instances refreshing at once would burn the token and disconnect the closer.
 * The refresher first claims a short DB lease (`refresh_lease_until`, compare-
 * and-set); everyone else waits for the new access token to land. Only a
 * refused grant under the lease marks the connection `reauth_required`.
 */

export type FathomConnectionStatus = "connected" | "reauth_required";

export class FathomNotConnectedError extends Error {
  constructor() {
    super("Fathom is not connected — connect it on the AI Agent page of the closer portal.");
  }
}
export class FathomReauthError extends Error {
  constructor() {
    super("The Fathom connection expired or was revoked — reconnect Fathom on the AI Agent page.");
  }
}

const LEASE_MS = 20_000;
const WAIT_STEP_MS = 400;
/** A waiter outlasts the lease (the refresher's token call alone may take 15 s),
 *  and stops early once the lease is released without a new token. */
const WAIT_MAX_MS = LEASE_MS + 2_000;
/** Treat an access token this close to expiry as expired. */
const MIN_REMAINING_MS = 30_000;

let cachedKey: Buffer | null = null;
function key(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET is required for Fathom token encryption");
  cachedKey = crypto.scryptSync(secret, "fathom-token-salt", 32);
  return cachedKey;
}

function encrypt(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${data.toString("hex")}`;
}

function decrypt(encoded: string): string {
  const [ivHex, tagHex, dataHex] = encoded.split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
}

interface ConnectionRow {
  accessTokenCt: string | null;
  accessExpiresAt: number;
  refreshTokenCt: string;
  refreshLeaseUntil: number;
  status: FathomConnectionStatus;
  lastError: string | null;
  connectedAt: string;
}

async function readRow(closerId: string): Promise<ConnectionRow | null> {
  const res = await getDb().execute({
    sql: "SELECT * FROM closer_fathom_connections WHERE closer_id = ?",
    args: [closerId],
  });
  const r = res.rows[0];
  if (!r) return null;
  return {
    accessTokenCt: r.access_token_ct != null ? String(r.access_token_ct) : null,
    accessExpiresAt: Number(r.access_expires_at ?? 0),
    refreshTokenCt: String(r.refresh_token_ct),
    refreshLeaseUntil: Number(r.refresh_lease_until ?? 0),
    status: r.status === "reauth_required" ? "reauth_required" : "connected",
    lastError: r.last_error != null ? String(r.last_error) : null,
    connectedAt: String(r.connected_at),
  };
}

/** Store (or replace) a closer's tokens after a successful authorization. */
export async function saveFathomConnection(closerId: string, tokens: FathomTokenSet): Promise<void> {
  await ensureMigrated();
  await getDb().execute({
    sql: `INSERT INTO closer_fathom_connections
            (closer_id, access_token_ct, access_expires_at, refresh_token_ct, refresh_lease_until,
             status, last_error, connected_at, updated_at)
          VALUES (?, ?, ?, ?, 0, 'connected', NULL, datetime('now'), datetime('now'))
          ON CONFLICT(closer_id) DO UPDATE SET
            access_token_ct = excluded.access_token_ct,
            access_expires_at = excluded.access_expires_at,
            refresh_token_ct = excluded.refresh_token_ct,
            refresh_lease_until = 0,
            status = 'connected',
            last_error = NULL,
            connected_at = datetime('now'),
            updated_at = datetime('now')`,
    args: [closerId, encrypt(tokens.accessToken), tokens.accessExpiresAt, encrypt(tokens.refreshToken)],
  });
}

export async function deleteFathomConnection(closerId: string): Promise<boolean> {
  await ensureMigrated();
  const res = await getDb().execute({
    sql: "DELETE FROM closer_fathom_connections WHERE closer_id = ?",
    args: [closerId],
  });
  return (res.rowsAffected ?? 0) > 0;
}

export interface FathomConnectionInfo {
  /** The agency's Fathom app is set up (env). */
  configured: boolean;
  connected: boolean;
  status: FathomConnectionStatus | null;
  connectedAt: string | null;
  lastError: string | null;
}

/** Safe-to-show connection state (no token material). */
export async function getFathomConnectionInfo(closerId: string): Promise<FathomConnectionInfo> {
  await ensureMigrated();
  const row = await readRow(closerId);
  return {
    configured: getFathomOAuthConfig() !== null,
    connected: !!row,
    status: row?.status ?? null,
    connectedAt: row?.connectedAt ?? null,
    lastError: row?.lastError ?? null,
  };
}

function usableAccess(row: ConnectionRow, now = Date.now()): string | null {
  if (row.status !== "connected" || !row.accessTokenCt) return null;
  if (row.accessExpiresAt - now < MIN_REMAINING_MS) return null;
  try {
    return decrypt(row.accessTokenCt);
  } catch {
    return null;
  }
}

const inflight = new Map<string, Promise<string>>();

/**
 * A valid access token for the closer, refreshing it when needed. Throws
 * FathomNotConnectedError / FathomReauthError when the closer must act.
 */
export async function getFathomAccessToken(closerId: string): Promise<string> {
  await ensureMigrated();
  const row = await readRow(closerId);
  if (!row) throw new FathomNotConnectedError();
  if (row.status === "reauth_required") throw new FathomReauthError();
  const usable = usableAccess(row);
  if (usable) return usable;

  // One refresh per closer per process; the DB lease covers other instances.
  const existing = inflight.get(closerId);
  if (existing) return existing;
  const p = refreshUnderLease(closerId).finally(() => inflight.delete(closerId));
  inflight.set(closerId, p);
  return p;
}

/** The API refused this access token (401) — force the next call to refresh. */
export async function invalidateFathomAccessToken(closerId: string, failedToken: string): Promise<void> {
  const row = await readRow(closerId);
  if (!row?.accessTokenCt) return;
  let current: string | null = null;
  try {
    current = decrypt(row.accessTokenCt);
  } catch {
    // unreadable — expire it below
  }
  if (current !== null && current !== failedToken) return; // already replaced
  await getDb().execute({
    sql: `UPDATE closer_fathom_connections SET access_expires_at = 0
          WHERE closer_id = ? AND access_token_ct = ?`,
    args: [closerId, row.accessTokenCt],
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function refreshUnderLease(closerId: string): Promise<string> {
  const config = getFathomOAuthConfig();
  if (!config) throw new FathomNotConnectedError();
  const db = getDb();
  const now = Date.now();
  const lease = now + LEASE_MS;
  const claim = await db.execute({
    sql: `UPDATE closer_fathom_connections SET refresh_lease_until = ?
          WHERE closer_id = ? AND status = 'connected' AND refresh_lease_until < ?`,
    args: [lease, closerId, now],
  });

  if ((claim.rowsAffected ?? 0) === 0) {
    // Another instance holds the lease (or the row is gone / needs reauth):
    // wait for its new access token instead of burning the refresh token.
    for (let waited = 0; waited < WAIT_MAX_MS; waited += WAIT_STEP_MS) {
      await sleep(WAIT_STEP_MS);
      const row = await readRow(closerId);
      if (!row) throw new FathomNotConnectedError();
      if (row.status === "reauth_required") throw new FathomReauthError();
      const usable = usableAccess(row);
      if (usable) return usable;
      // The other refresh ended (lease released or lapsed) without a token.
      if (row.refreshLeaseUntil < Date.now()) break;
    }
    throw new Error("The Fathom token refresh didn't finish — try again in a moment.");
  }

  // Writes only while THIS refresh still holds the lease: a reconnect (which
  // resets the lease to 0) or another instance re-claiming an expired lease
  // means the row isn't ours any more — never overwrite a fresh connection's
  // tokens, or mark it reauth_required, from an old token chain.
  const release = async (extraSql = "", extraArgs: (string | number | null)[] = []) => {
    const res = await db.execute({
      sql: `UPDATE closer_fathom_connections SET refresh_lease_until = 0${extraSql}, updated_at = datetime('now')
            WHERE closer_id = ? AND refresh_lease_until = ?`,
      args: [...extraArgs, closerId, lease],
    });
    return (res.rowsAffected ?? 0) > 0;
  };

  try {
    // Re-read under the lease: someone may have refreshed between our
    // expiry check and the claim.
    const row = await readRow(closerId);
    if (!row) throw new FathomNotConnectedError();
    const fresh = usableAccess(row);
    if (fresh) {
      await release();
      return fresh;
    }
    const tokens = await refreshFathomToken(config, decrypt(row.refreshTokenCt));
    const saved = await release(", access_token_ct = ?, access_expires_at = ?, refresh_token_ct = ?, last_error = NULL", [
      encrypt(tokens.accessToken),
      tokens.accessExpiresAt,
      encrypt(tokens.refreshToken),
    ]);
    if (!saved) {
      // Reconnected (or re-claimed) mid-refresh — use whatever is current now.
      const current = await readRow(closerId);
      const usable = current ? usableAccess(current) : null;
      if (usable) return usable;
      throw new Error("Fathom connection changed while refreshing — try again.");
    }
    return tokens.accessToken;
  } catch (err) {
    if (err instanceof FathomGrantError) {
      const marked = await release(", status = 'reauth_required', last_error = ?", [err.message]).catch(() => false);
      // Not ours any more: an OLD grant was refused — the new connection is fine.
      if (!marked) throw new Error("Fathom connection changed while refreshing — try again.");
      throw new FathomReauthError();
    }
    await release().catch(() => {});
    throw err;
  }
}
