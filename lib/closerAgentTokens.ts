import crypto from "crypto";
import { getDb, ensureMigrated } from "./db";
import { findCloser, type CloserRecord } from "./closers";

/**
 * Closer agent tokens (`ac_clsr_…`) — bearer tokens for the closer MCP server
 * (/api/closer-mcp/mcp), each bound to exactly ONE closer.
 *
 * Deliberately separate from the admin `api_tokens` (lib/apiTokens.ts): a
 * different prefix (the admin verifier only accepts `ac_live_`), table and
 * endpoint, so a closer's token can never reach an admin tool. Same secret
 * handling: the plaintext is shown once, only a SHA-256 digest is stored.
 *
 * A token is only as good as its closer: `verifyCloserAgentToken` re-reads the
 * closer row on EVERY call, so deactivating a closer (or turning them into a
 * setter) cuts their agent off immediately — no token sweep needed.
 */

export const CLOSER_TOKEN_PREFIX = "ac_clsr_";
const PREFIX_RE = /^ac_clsr_[0-9a-f]{8}/;
const PREFIX_LENGTH = CLOSER_TOKEN_PREFIX.length + 8;
/** A closer can hold at most this many live tokens (agents, devices). */
export const MAX_TOKENS_PER_CLOSER = 10;

export type CloserTokenVia = "manual" | "oauth";

export interface CloserAgentToken {
  id: string;
  closerId: string;
  name: string;
  prefix: string;
  createdVia: CloserTokenVia;
  lastUsedAt: string | null;
  requestCount: number;
  revokedAt: string | null;
  createdAt: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/** New plaintext token + its stored parts. Plaintext is never persisted. */
export function generateCloserToken(): { token: string; prefix: string; hash: string } {
  const prefix = `${CLOSER_TOKEN_PREFIX}${crypto.randomBytes(4).toString("hex")}`;
  const secret = crypto.randomBytes(32).toString("base64url");
  const token = `${prefix}_${secret}`;
  return { token, prefix, hash: sha256Hex(token) };
}

/** True when the string has the closer-token shape (cheap pre-check, no DB). */
export function looksLikeCloserToken(raw: string): boolean {
  return PREFIX_RE.test(raw.trim());
}

function rowToToken(row: Record<string, unknown>): CloserAgentToken {
  return {
    id: String(row.id),
    closerId: String(row.closer_id),
    name: String(row.name),
    prefix: String(row.prefix),
    createdVia: row.created_via === "oauth" ? "oauth" : "manual",
    lastUsedAt: row.last_used_at != null ? String(row.last_used_at) : null,
    requestCount: Number(row.request_count ?? 0),
    revokedAt: row.revoked_at != null ? String(row.revoked_at) : null,
    createdAt: String(row.created_at),
  };
}

export class CloserTokenLimitError extends Error {
  constructor() {
    super(`You already have ${MAX_TOKENS_PER_CLOSER} active agent connections — revoke one first.`);
  }
}

/** Mint a token for a closer. Returns the plaintext ONCE. */
export async function createCloserAgentToken(input: {
  closerId: string;
  name: string;
  via: CloserTokenVia;
}): Promise<{ record: CloserAgentToken; token: string }> {
  await ensureMigrated();
  const db = getDb();
  const name = input.name.trim().slice(0, 100) || "Agent";
  const { token, prefix, hash } = generateCloserToken();
  const id = crypto.randomUUID();
  // The cap is checked INSIDE the insert, so two parallel mints can't both
  // pass a read-then-insert check.
  const res = await db.execute({
    sql: `INSERT INTO closer_agent_tokens (id, closer_id, name, prefix, token_hash, created_via)
          SELECT ?, ?, ?, ?, ?, ?
          WHERE (SELECT COUNT(*) FROM closer_agent_tokens
                 WHERE closer_id = ? AND revoked_at IS NULL) < ?`,
    args: [id, input.closerId, name, prefix, hash, input.via, input.closerId, MAX_TOKENS_PER_CLOSER],
  });
  if ((res.rowsAffected ?? 0) === 0) throw new CloserTokenLimitError();
  const row = await db.execute({ sql: "SELECT * FROM closer_agent_tokens WHERE id = ?", args: [id] });
  return { record: rowToToken(row.rows[0] as Record<string, unknown>), token };
}

/** A closer's LIVE tokens, newest first — every one revocable (≤ MAX_TOKENS_PER_CLOSER). */
export async function listCloserAgentTokens(closerId: string): Promise<CloserAgentToken[]> {
  await ensureMigrated();
  const res = await getDb().execute({
    sql: `SELECT * FROM closer_agent_tokens WHERE closer_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`,
    args: [closerId],
  });
  return res.rows.map((r) => rowToToken(r as Record<string, unknown>));
}

/** Only an active, non-setter, non-system closer may hold or mint agent tokens. */
export function canUseCloserAgent(closer: CloserRecord | null): closer is CloserRecord {
  return !!closer && !closer.isSystem && closer.status === "active" && closer.role !== "setter";
}

/** Revoke one of the closer's own tokens. False when not found / already revoked. */
export async function revokeCloserAgentToken(id: string, closerId: string): Promise<boolean> {
  await ensureMigrated();
  const res = await getDb().execute({
    sql: `UPDATE closer_agent_tokens
          SET revoked_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND closer_id = ? AND revoked_at IS NULL`,
    args: [id, closerId],
  });
  return (res.rowsAffected ?? 0) > 0;
}

export interface VerifiedCloserToken {
  token: CloserAgentToken;
  closer: CloserRecord;
}

/**
 * Verify a presented bearer. Returns null (identical for every failure mode —
 * no oracle) unless the token exists, the hash matches (timing-safe), it is
 * not revoked, AND its closer is still an active, non-setter, non-system row.
 */
export async function verifyCloserAgentToken(bearer: string): Promise<VerifiedCloserToken | null> {
  const candidate = bearer.trim();
  if (!PREFIX_RE.test(candidate)) return null;
  const prefix = candidate.slice(0, PREFIX_LENGTH);

  await ensureMigrated();
  const res = await getDb().execute({
    sql: "SELECT * FROM closer_agent_tokens WHERE prefix = ?",
    args: [prefix],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  try {
    const ok = crypto.timingSafeEqual(
      Buffer.from(sha256Hex(candidate), "hex"),
      Buffer.from(String(row.token_hash ?? ""), "hex")
    );
    if (!ok) return null;
  } catch {
    return null;
  }
  const token = rowToToken(row);
  if (token.revokedAt) return null;

  const closer = await findCloser(token.closerId);
  if (!canUseCloserAgent(closer)) return null;
  return { token, closer };
}

/** last_used_at / request_count bump — fire-and-forget, never fails a call. */
export async function bumpCloserTokenUsage(id: string): Promise<void> {
  try {
    await getDb().execute({
      sql: `UPDATE closer_agent_tokens
            SET last_used_at = datetime('now'), request_count = request_count + 1
            WHERE id = ?`,
      args: [id],
    });
  } catch (err) {
    console.error("[closerAgentTokens] usage bump failed:", err instanceof Error ? err.message : err);
  }
}
