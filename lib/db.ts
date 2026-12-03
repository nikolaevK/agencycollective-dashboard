import { createClient, type Client } from "@libsql/client";

// Singleton client — one connection per Node.js process
let _client: Client | null = null;

// Migration state lives on globalThis, NOT module scope: Next dev re-evaluates
// this module on every server-bundle recompile, and module-scoped flags would
// reset and re-run the full migrate() round-trip sequence after every code
// edit. Keyed by SCHEMA_VERSION so bumping the version re-arms it without a
// server restart. Production is unaffected (fresh process = fresh globalThis).
interface MigrateState {
  version: string;
  done: boolean;
  promise: Promise<void> | null;
}
const globalWithMigrate = globalThis as typeof globalThis & {
  __acMigrateState?: MigrateState;
};

export function getDb(): Client {
  if (_client) return _client;

  const url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    throw new Error(
      "TURSO_DATABASE_URL is not set. Add it to .env.local:\n" +
        "  TURSO_DATABASE_URL=libsql://your-db.turso.io\n" +
        "  TURSO_AUTH_TOKEN=your-token"
    );
  }

  _client = createClient({
    url,
    authToken: process.env.TURSO_AUTH_TOKEN,
  });

  return _client;
}

/** A UNIQUE / constraint failure from libSQL (a concurrent insert won). */
export function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unique constraint|constraint failed/i.test(msg);
}

/** `column IN (?, …)` plus its args for a parameterized filter. An empty list matches nothing. */
export function sqlIn(column: string, values: readonly string[]): { sql: string; args: string[] } {
  if (values.length === 0) return { sql: "0", args: [] };
  return { sql: `${column} IN (${values.map(() => "?").join(", ")})`, args: [...values] };
}

/**
 * Ensure migration has run before executing queries.
 * Safe to call from any server-side code — deduplicates concurrent calls.
 */
export async function ensureMigrated(): Promise<void> {
  let state = globalWithMigrate.__acMigrateState;
  if (!state || state.version !== SCHEMA_VERSION) {
    state = globalWithMigrate.__acMigrateState = {
      version: SCHEMA_VERSION,
      done: false,
      promise: null,
    };
  }
  if (state.done) return;
  if (!state.promise) {
    const s = state;
    s.promise = migrate()
      .then(() => { s.done = true; })
      .catch((err) => { s.promise = null; throw err; });
  }
  await state.promise;
}

// ── Migration ──────────────────────────────────────────────────────────

/**
 * Check if the admins table has the expanded schema (profile + permission columns).
 * Uses UNQUOTED column names — SQLite treats double-quoted unknown identifiers
 * as string literals (not errors), so we must use unquoted names to get a real
 * "no such column" error when a column is missing.
 */
/**
 * Check if the users table has the expanded schema (email, status, mrr, etc.).
 */
async function usersHasNewColumns(db: Client): Promise<boolean> {
  try {
    await db.execute(`SELECT email, status, mrr, category, created_at FROM users LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

async function adminsHasNewColumns(db: Client): Promise<boolean> {
  try {
    await db.execute(
      `SELECT display_name, email, avatar_path, role,
              perm_dashboard, perm_analyst, perm_studio,
              perm_adcopy, perm_users, perm_closers, perm_admin
       FROM admins LIMIT 0`
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Bumped whenever the migration body changes. The sentinel SELECT below is
 * one DB roundtrip; if the stored version matches we skip the ~30-stmt body.
 * Critical on Vercel where every cold lambda runs migrate() — without the
 * guard we burn 1–2s of cold-start time and N×30 Turso calls across
 * concurrent cold starts.
 */
const SCHEMA_VERSION = "2026-06-17.invoice-agency-profiles.r1";

/**
 * Critical column-add ALTERs that MUST exist for runtime queries to work.
 * Run unconditionally on every cold start, BEFORE the SCHEMA_VERSION probe —
 * because if a previous run stamped the version but the ALTER silently
 * failed, the body would be skipped forever and the column would never
 * appear. Each block is a SELECT probe + ALTER, so it costs one extra
 * roundtrip when the column already exists. Acceptable tax for self-healing.
 *
 * Strictly additive: every ALTER here is `ADD COLUMN` against an existing
 * table. No data is rewritten, no table is dropped, no column is altered.
 */
async function ensureCriticalColumns(db: Client): Promise<void> {
  // Hot-path DDL that must exist even when a stuck SCHEMA_VERSION stamp skips
  // the gated body. Everything here is applied in TWO batched round-trips
  // (one read probe + one write) — it used to be ~30 sequential Turso calls,
  // which dominated every cold start (and, in dev, every recompile).
  //
  // The tables, created in the write batch at the end:
  // - meta_cache — persistent Meta Graph API response cache (default 24h
  //   TTL). Shields Meta from repeated polling that can trigger automation
  //   bans (see lib/meta/persistentCache.ts). Non-fatal if creation fails:
  //   the cache helpers degrade to "no cache" (fetch from Meta).
  // - media_folders / media_document_reads — Media Buyers folder metadata and
  //   read receipts, queried on every directory load, so they must self-heal
  //   too. Non-fatal: the directory degrades to document-derived folders.
  const CRITICAL_TABLE_DDL = [
    `CREATE TABLE IF NOT EXISTS meta_cache (
      cache_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS media_folders (
      name             TEXT PRIMARY KEY,
      color            TEXT NOT NULL DEFAULT 'gray',
      important        INTEGER NOT NULL DEFAULT 0,
      created_by       TEXT,
      created_by_name  TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS media_document_reads (
      document_id  TEXT NOT NULL,
      admin_id     TEXT NOT NULL,
      admin_name   TEXT,
      read_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (document_id, admin_id)
    )`,
    // Admin-managed extra "Ad Platforms" roster chips, on top of the in-code
    // built-ins (Orange Trail / Concept / Personal). Created here (not the
    // gated body) so it self-heals WITHOUT a SCHEMA_VERSION bump — the existing
    // migration body never re-runs. A brand-new empty table: touches no
    // existing rows. Reads degrade to [] if it's somehow absent.
    `CREATE TABLE IF NOT EXISTS ad_platform_options (
      value      TEXT PRIMARY KEY,
      label      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Admin-managed extra Stage / Client Health roster chips (kind-discriminated,
    // see lib/rosterOptions.ts) — same rationale and lifecycle as
    // ad_platform_options above: self-heals without a SCHEMA_VERSION bump,
    // brand-new empty table, reads degrade to [] if it's somehow absent.
    `CREATE TABLE IF NOT EXISTS roster_options (
      kind       TEXT NOT NULL,
      value      TEXT NOT NULL,
      label      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (kind, value)
    )`,
    // External API bearer tokens (lib/apiTokens.ts) — verified on EVERY
    // /api/v1/* and /api/mcp request, so they must self-heal without a
    // SCHEMA_VERSION bump (same rationale as media_folders). Secret is stored
    // as a SHA-256 hex digest only; `prefix` is the visible non-secret id
    // (UNIQUE gives it a lookup index). scopes/client_ids/closer_ids are JSON
    // TEXT so new resources/levels never need a migration.
    `CREATE TABLE IF NOT EXISTS api_tokens (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      prefix           TEXT NOT NULL UNIQUE,
      token_hash       TEXT NOT NULL,
      scopes           TEXT NOT NULL DEFAULT '{}',
      client_ids       TEXT,
      closer_ids       TEXT,
      workspaces       TEXT,
      expires_at       TEXT,
      revoked_at       TEXT,
      last_used_at     TEXT,
      request_count    INTEGER NOT NULL DEFAULT 0,
      created_by       TEXT,
      created_by_name  TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Per-token per-day request rollup for the usage UI, upserted
    // fire-and-forget on each authenticated request (lib/apiTokens.ts).
    `CREATE TABLE IF NOT EXISTS api_token_usage (
      token_id  TEXT NOT NULL,
      day       TEXT NOT NULL,
      count     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (token_id, day)
    )`,
    // OAuth 2.1 layer for MCP custom connectors (lib/oauth.ts) — dynamically
    // registered public clients (PKCE only, no secret) and single-use
    // authorization codes carrying the consent-minted api_token encrypted
    // until exchange. Read on OAuth flows, so self-heal like api_tokens.
    `CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id     TEXT PRIMARY KEY,
      client_name   TEXT,
      redirect_uris TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS oauth_codes (
      code             TEXT PRIMARY KEY,
      client_id        TEXT NOT NULL,
      redirect_uri     TEXT NOT NULL,
      code_challenge   TEXT NOT NULL,
      token_ciphertext TEXT NOT NULL,
      api_token_id     TEXT NOT NULL,
      expires_at       TEXT NOT NULL,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      token_kind       TEXT NOT NULL DEFAULT 'api'
    )`,
    // Per-client Peptide AI access (lib/peptideAi.ts). No row = the defaults:
    // enabled, default monthly budget. cap_cents NULL = the default budget.
    // anchor_day = reset day pinned for a client with no billing dates.
    // deleted_at = the client was deleted: the row stays as a marker until
    // Peptide AI confirms the account is switched off (deleteUser sets it).
    // Same lifecycle as roster_options above: self-heals WITHOUT a
    // SCHEMA_VERSION bump, a brand-new table that touches no existing rows.
    `CREATE TABLE IF NOT EXISTS client_peptide_ai (
      user_id    TEXT PRIMARY KEY,
      enabled    INTEGER NOT NULL DEFAULT 1,
      cap_cents  INTEGER,
      anchor_day INTEGER,
      deleted_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Meta Accounts Directory — inventory of aged FB accounts being provisioned
    // and warmed into Meta ad accounts (lib/metaAccounts.ts). Same lifecycle as
    // roster_options/ad_platform_options above: self-heals WITHOUT a
    // SCHEMA_VERSION bump, brand-new empty tables that touch no existing rows.
    // stage/status hold a meta_account_options `value` slug; client_id is an
    // optional link to a client (nulled by deleteUser — libSQL cascade isn't
    // guaranteed). Credentials are stored as-is (plaintext) by product decision,
    // mirroring the spreadsheets this replaces — gated only by the meta_accounts
    // permission. Reads degrade to [] if a table is somehow absent.
    `CREATE TABLE IF NOT EXISTS meta_accounts (
      id               TEXT PRIMARY KEY,
      fb_email         TEXT NOT NULL DEFAULT '',
      fb_password      TEXT,
      twofa_secret     TEXT,
      twofa_link       TEXT,
      mail_password    TEXT,
      recovery_email   TEXT,
      profile_name     TEXT,
      profile_link     TEXT,
      bm_id            TEXT,
      login_ok         INTEGER NOT NULL DEFAULT 0,
      page_made        INTEGER NOT NULL DEFAULT 0,
      ad_account_made  INTEGER NOT NULL DEFAULT 0,
      bm_made          INTEGER NOT NULL DEFAULT 0,
      card_added       INTEGER NOT NULL DEFAULT 0,
      stage            TEXT,
      status           TEXT,
      assignee         TEXT,
      client_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
      batch            TEXT,
      notes            TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Admin-managed Stage / Status chip vocabulary for the Meta Accounts
    // Directory (kind-discriminated). Unlike roster_options, there are NO in-code
    // built-ins — the full vocabulary lives here and is fully editable
    // (add/rename/recolor/reorder/remove). Initial values are seeded once via an
    // agency_config marker (lib/metaAccountOptions.ts), so deleting a seeded
    // option never resurrects it on the next boot.
    `CREATE TABLE IF NOT EXISTS meta_account_options (
      kind       TEXT NOT NULL,
      value      TEXT NOT NULL,
      label      TEXT NOT NULL,
      color      TEXT NOT NULL DEFAULT 'slate',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (kind, value)
    )`,
    // meta_accounts indexes (same batch, ordered after the CREATE TABLE):
    // the unique email index is the race-proof backstop behind the import
    // de-dupe (bulk insert is INSERT OR IGNORE against it; single writes map
    // a violation to DuplicateMetaAccountEmailError). Partial — the '' default
    // never conflicts. client_id serves deleteUser's unattach + API filters.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_accounts_email
     ON meta_accounts (lower(fb_email)) WHERE fb_email <> ''`,
    `CREATE INDEX IF NOT EXISTS idx_meta_accounts_client
     ON meta_accounts (client_id) WHERE client_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_meta_accounts_created
     ON meta_accounts (created_at DESC, fb_email)`,
    // Team Hub (lib/teamMembers.ts / teamTasks.ts / teamActionItems.ts /
    // teamHub.ts) — per-member workspaces combining Client Directory rollups
    // with Asana-style tasks and an action-item inbox. Same lifecycle as
    // meta_accounts above: self-heals WITHOUT a SCHEMA_VERSION bump, brand-new
    // empty tables that touch no existing rows. libSQL cascade isn't
    // guaranteed, so deleteAdmin/deleteUser clean these explicitly.
    //
    // team_members: manual roster satellite over admins. `attribution` drives
    // how the member's clients/MRR derive from the directory (book = whole
    // active book, else client_team role match).
    `CREATE TABLE IF NOT EXISTS team_members (
      id          TEXT PRIMARY KEY,
      admin_id    TEXT NOT NULL UNIQUE,
      position    TEXT NOT NULL DEFAULT '',
      attribution TEXT NOT NULL DEFAULT 'lead',
      sort_order  INTEGER NOT NULL DEFAULT 0,
      split_share_percent INTEGER,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Per-month MRR-managed goal history ('yyyy-mm', business TZ). A month
    // without a row inherits the latest earlier goal (carry-forward).
    `CREATE TABLE IF NOT EXISTS team_member_goals (
      admin_id   TEXT NOT NULL,
      month      TEXT NOT NULL,
      goal_cents INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (admin_id, month)
    )`,
    // Tasks are assigned to ONE individual admin (never a team). checklist is
    // a JSON [{id,text,done}] TEXT column (client_profile JSON convention).
    // sort_pos orders the Kanban board within an (admin_id, status) lane —
    // spaced floats, midpoint on drop, lane rebalance when gaps vanish.
    `CREATE TABLE IF NOT EXISTS team_tasks (
      id              TEXT PRIMARY KEY,
      admin_id        TEXT NOT NULL,
      client_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
      title           TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'todo',
      priority        TEXT NOT NULL DEFAULT 'normal',
      due_date        TEXT,
      source          TEXT NOT NULL DEFAULT 'manual',
      lineup          INTEGER NOT NULL DEFAULT 0,
      checklist       TEXT NOT NULL DEFAULT '[]',
      sort_pos        REAL NOT NULL DEFAULT 0,
      completed_at    TEXT,
      created_by      TEXT,
      created_by_name TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_team_tasks_admin
     ON team_tasks (admin_id, status, sort_pos)`,
    `CREATE INDEX IF NOT EXISTS idx_team_tasks_client
     ON team_tasks (client_id) WHERE client_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_team_tasks_due
     ON team_tasks (due_date) WHERE due_date IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS team_task_comments (
      id          TEXT PRIMARY KEY,
      task_id     TEXT NOT NULL,
      admin_id    TEXT,
      author_name TEXT NOT NULL DEFAULT '',
      body        TEXT NOT NULL,
      kind        TEXT NOT NULL DEFAULT 'comment',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_team_task_comments_task
     ON team_task_comments (task_id, created_at)`,
    // Action items: inbox entries (Slack/dashboard reports via the external
    // API, or system sweeps) routed to one member. Each auto-creates a linked
    // team_tasks row; solving one side syncs the other. dedup_key makes the
    // system sweep idempotent (NULL for non-system items — SQLite UNIQUE
    // allows many NULLs).
    `CREATE TABLE IF NOT EXISTS team_action_items (
      id             TEXT PRIMARY KEY,
      admin_id       TEXT NOT NULL,
      client_id      TEXT REFERENCES users(id) ON DELETE SET NULL,
      task_id        TEXT,
      source_type    TEXT NOT NULL DEFAULT 'dashboard',
      source_channel TEXT,
      author_label   TEXT,
      external_ts    TEXT,
      body           TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'unsolved',
      solved_at      TEXT,
      solved_by      TEXT,
      dedup_key      TEXT UNIQUE,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_team_action_items_admin
     ON team_action_items (admin_id, status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_team_action_items_task
     ON team_action_items (task_id) WHERE task_id IS NOT NULL`,
    // Task attachments: PDF BLOBs ≤10 MB (payout_documents pattern — Vercel FS
    // is read-only). `data` is deliberately the LAST column: columns stored
    // after a BLOB force a per-row overflow-chain walk (the deal-queue trap),
    // so metadata reads must never touch it. List queries SELECT metadata
    // columns only, forced onto the covering index below via INDEXED BY
    // (Turso disallows ANALYZE, so the planner won't pick it unaided).
    `CREATE TABLE IF NOT EXISTS team_task_documents (
      id               TEXT PRIMARY KEY,
      task_id          TEXT NOT NULL,
      file_name        TEXT NOT NULL,
      file_size        INTEGER NOT NULL,
      uploaded_by      TEXT,
      uploaded_by_name TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      data             BLOB NOT NULL
    )`,
    // Covers every metadata read (list by task_id + point lookups scan the
    // small index instead of blob-bearing rows) — also heals a DB where the
    // table was created by an earlier build with data mid-row.
    `CREATE INDEX IF NOT EXISTS idx_team_task_documents_meta
     ON team_task_documents (task_id, created_at, id, file_name, file_size,
       uploaded_by, uploaded_by_name)`,
    // Teammate tags on a task — the tagged member sees the task in their
    // hub's Tagged section. One row per (task, member); tags ride along on
    // reassignment.
    `CREATE TABLE IF NOT EXISTS team_task_tags (
      task_id        TEXT NOT NULL,
      admin_id       TEXT NOT NULL,
      tagged_by      TEXT,
      tagged_by_name TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (task_id, admin_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_team_task_tags_admin
     ON team_task_tags (admin_id, created_at DESC)`,
    // Deal drafts — a proposed deal (typically from an agent via the v1 API /
    // MCP) awaiting a human's approval. Approval runs the normal creation path
    // and stamps deal_id; until then the proposal touches no deal, metric,
    // payout or GHL state. `fields` = JSON deal payload, `invoice_spec` = JSON
    // InvoiceSpec (lib/invoice/invoiceSpec.ts) applied to the deal's invoice.
    `CREATE TABLE IF NOT EXISTS deal_drafts (
      id               TEXT PRIMARY KEY,
      closer_id        TEXT NOT NULL,
      client_name      TEXT NOT NULL,
      deal_value       INTEGER NOT NULL DEFAULT 0,
      fields           TEXT NOT NULL,
      invoice_spec     TEXT,
      note             TEXT,
      status           TEXT NOT NULL DEFAULT 'pending',
      source           TEXT NOT NULL DEFAULT 'api',
      created_by       TEXT,
      created_by_name  TEXT,
      reviewed_by      TEXT,
      reviewed_by_name TEXT,
      reviewed_at      TEXT,
      review_note      TEXT,
      deal_id          TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      google_event_id     TEXT,
      fathom_recording_id TEXT,
      evidence            TEXT,
      event_snapshot      TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_deal_drafts_status
     ON deal_drafts (status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_deal_drafts_closer
     ON deal_drafts (closer_id, status)`,
    // One PENDING draft per (closer, calendar event) — an agent retry or a
    // second run returns the existing draft instead of a duplicate (approval
    // would refuse the second one anyway: one deal per closer + event). The
    // column is written for new drafts only (never backfilled), so existing
    // rows can't collide. The ALTER loop adds the column before this batch.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_deal_drafts_pending_event
     ON deal_drafts (closer_id, google_event_id)
     WHERE status = 'pending' AND google_event_id IS NOT NULL`,
    // Closer agent tokens (lib/closerAgentTokens.ts) — `ac_clsr_…` bearer
    // tokens for the closer MCP server (/api/closer-mcp), each bound to ONE
    // closer. Separate from api_tokens on purpose: a closer token must be
    // structurally unable to reach the admin API (different prefix, table and
    // endpoint). SHA-256 hash only; minted from the closer portal or by the
    // OAuth consent flow. Verified on every MCP call, so it self-heals here.
    `CREATE TABLE IF NOT EXISTS closer_agent_tokens (
      id                TEXT PRIMARY KEY,
      closer_id         TEXT NOT NULL,
      name              TEXT NOT NULL,
      prefix            TEXT NOT NULL UNIQUE,
      token_hash        TEXT NOT NULL,
      created_via       TEXT NOT NULL DEFAULT 'manual',
      last_used_at      TEXT,
      request_count     INTEGER NOT NULL DEFAULT 0,
      revoked_at        TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_closer_agent_tokens_closer
     ON closer_agent_tokens (closer_id, created_at DESC)`,
    // A closer's Fathom connection (lib/fathom/connection.ts) — OAuth tokens
    // AES-256-GCM encrypted. Fathom refresh tokens are single-use, so a
    // refresh claims `refresh_lease_until` first (one refresher across all
    // instances); `status` = connected | reauth_required.
    `CREATE TABLE IF NOT EXISTS closer_fathom_connections (
      closer_id            TEXT PRIMARY KEY,
      access_token_ct      TEXT,
      access_expires_at    INTEGER NOT NULL DEFAULT 0,
      refresh_token_ct     TEXT NOT NULL,
      refresh_lease_until  INTEGER NOT NULL DEFAULT 0,
      status               TEXT NOT NULL DEFAULT 'connected',
      last_error           TEXT,
      connected_at         TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Invoice drafts — a prepared client re-bill or ad-account invoice
    // (agent via v1/MCP, or "Save draft" in a drawer) that a human reviews and
    // sends. Sending through the normal drawer flow stamps sent_invoice_id;
    // until then nothing is emailed, filed or recorded on the billing ledger.
    `CREATE TABLE IF NOT EXISTS invoice_drafts (
      id               TEXT PRIMARY KEY,
      kind             TEXT NOT NULL,
      user_id          TEXT,
      ad_account_id    TEXT,
      invoice_number   TEXT NOT NULL,
      amount_cents     INTEGER NOT NULL DEFAULT 0,
      recipient_email  TEXT,
      cc_emails        TEXT,
      payment_type     TEXT NOT NULL DEFAULT 'local',
      options          TEXT,
      note             TEXT,
      status           TEXT NOT NULL DEFAULT 'pending',
      source           TEXT NOT NULL DEFAULT 'api',
      created_by       TEXT,
      created_by_name  TEXT,
      reviewed_by      TEXT,
      reviewed_by_name TEXT,
      reviewed_at      TEXT,
      review_note      TEXT,
      sent_invoice_id  TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      invoice_data     TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_drafts_status
     ON invoice_drafts (status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_drafts_user
     ON invoice_drafts (user_id, status) WHERE user_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_drafts_ad_account
     ON invoice_drafts (ad_account_id, status) WHERE ad_account_id IS NOT NULL`,
    // Follow-ups on a SENT invoice (client re-bill or ad-account) — reminder
    // emails that re-attach the originally filed PDF, plus logged manual
    // touches (call / message / note). Append-only history keyed by
    // (invoice_kind, invoice_id); the invoice row itself is never modified,
    // superseded or re-sent by a follow-up (lib/invoiceFollowUps.ts). A
    // brand-new table — self-heals without a SCHEMA_VERSION bump.
    `CREATE TABLE IF NOT EXISTS invoice_followups (
      id               TEXT PRIMARY KEY,
      invoice_kind     TEXT NOT NULL,
      invoice_id       TEXT NOT NULL,
      channel          TEXT NOT NULL,
      recipient_email  TEXT,
      cc_emails        TEXT,
      message          TEXT,
      attached_pdf     INTEGER NOT NULL DEFAULT 0,
      created_by       TEXT,
      created_by_name  TEXT,
      created_at       TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_invoice_followups_invoice
     ON invoice_followups (invoice_kind, invoice_id, created_at DESC)`,
    // Deal-prep agent (lib/dealPrep.ts): one row per closed deal the agent
    // pre-builds paperwork for (draft invoices + per-deal DocuSeal scope
    // clones). Drives the Deal queue "Agent ready" badge. input_hash = the
    // deal fields the run used — a change re-queues or stales it;
    // prepared_snapshot = what the agent left (diffed against what was sent).
    `CREATE TABLE IF NOT EXISTS deal_agent_preps (
      deal_id           TEXT PRIMARY KEY,
      status            TEXT NOT NULL DEFAULT 'queued',
      input_hash        TEXT NOT NULL,
      reason            TEXT,
      attempts          INTEGER NOT NULL DEFAULT 0,
      dispatched_at     TEXT,
      run_started_at    TEXT,
      finished_at       TEXT,
      session_url       TEXT,
      summary           TEXT,
      flags             TEXT,
      error             TEXT,
      prepared_snapshot TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_deal_agent_preps_status
     ON deal_agent_preps (status, updated_at DESC)`,
    // What actually went out for a deal (captured on every invoice send, and
    // backfilled from history): invoice lines + each contract's per-deal
    // DocuSeal edits vs its base template. The agent's worked examples;
    // corrections = the reviewer's changes to an agent-prepared deal.
    `CREATE TABLE IF NOT EXISTS deal_prep_exemplars (
      deal_id          TEXT PRIMARY KEY,
      client_name      TEXT,
      deal_value       INTEGER NOT NULL DEFAULT 0,
      industry         TEXT,
      service_category TEXT,
      notes            TEXT,
      paperwork        TEXT NOT NULL,
      corrections      TEXT,
      source           TEXT NOT NULL DEFAULT 'send',
      captured_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_deal_prep_exemplars_captured
     ON deal_prep_exemplars (captured_at DESC)`,
    // What the last GHL sync of a deal did (lib/dealGhlSyncState.ts): whether
    // the lead was found + updated — the Deal queue's GHL chip — and the
    // one-time funnel moves ("Showed didn't close" on close, "Active Client"
    // on paid) as requested → delivered, so a failed move is retried by the
    // deal's next sync instead of being lost. One row per deal, read by PK.
    `CREATE TABLE IF NOT EXISTS deal_ghl_sync (
      deal_id             TEXT PRIMARY KEY,
      state               TEXT,
      detail              TEXT,
      sub_account         TEXT,
      via                 TEXT,
      proposal_state      TEXT,
      showed_requested_at TEXT,
      showed_at           TEXT,
      paid_requested_at   TEXT,
      paid_at             TEXT,
      synced_at           TEXT,
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Client onboarding questionnaire (portal → Onboarding → Questionnaire;
    // lib/clientOnboarding.ts, vocab in lib/onboardingForm.ts). Normalized:
    // one row of scalar answers per client (money in CENTS, percentages in
    // BPS), multi-select answers one row per chosen value, platform access one
    // row per platform. Every read/write is per client, served by the PKs.
    // Brand-new tables — self-heal without a SCHEMA_VERSION bump.
    `CREATE TABLE IF NOT EXISTS client_onboarding (
      user_id              TEXT PRIMARY KEY,
      status               TEXT NOT NULL DEFAULT 'draft',
      brand_name           TEXT,
      website              TEXT,
      hero_product         TEXT,
      main_contact         TEXT,
      ad_approver          TEXT,
      monthly_revenue      TEXT,
      ad_spend_now_cents   INTEGER,
      roas_now             TEXT,
      ad_spend_start_cents INTEGER,
      ad_spend_90d_cents   INTEGER,
      primary_goal         TEXT,
      target               TEXT,
      win_90d              TEXT,
      aov_cents            INTEGER,
      cogs_cents           INTEGER,
      shipping_cents       INTEGER,
      fulfillment_cents    INTEGER,
      processing_bps       INTEGER,
      other_cents          INTEGER,
      refunds_bps          INTEGER,
      repeat_purchase      TEXT,
      store_platform       TEXT,
      access_contact       TEXT,
      website_manager      TEXT,
      assets_url           TEXT,
      notes                TEXT,
      submitted_at         TEXT,
      created_at           TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS client_onboarding_selections (
      user_id   TEXT NOT NULL,
      question  TEXT NOT NULL,
      value     TEXT NOT NULL,
      PRIMARY KEY (user_id, question, value)
    )`,
    `CREATE TABLE IF NOT EXISTS client_onboarding_access (
      user_id   TEXT NOT NULL,
      platform  TEXT NOT NULL,
      status    TEXT NOT NULL,
      PRIMARY KEY (user_id, platform)
    )`,
    // Client assets — portal "My Brand" (section 'brand': brand book, product
    // photos, Drive links; client + admin upload) and "Ad Creatives" (section
    // 'creative'; admin upload, client view). lib/clientAssets.ts.
    // client_assets is METADATA ONLY — the bytes live in client_asset_chunks,
    // so a gallery listing never touches a blob page (no overflow-chain walk,
    // no INDEXED BY needed). Originals are stored in ≤3 MB chunks (uploads
    // stay under Vercel's 4.5 MB body cap; downloads stream one chunk at a
    // time); 'thumb'/'preview' are small server-made WebP variants (seq 0).
    `CREATE TABLE IF NOT EXISTS client_assets (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL,
      section          TEXT NOT NULL,
      category         TEXT NOT NULL,
      media_type       TEXT NOT NULL,
      title            TEXT NOT NULL,
      file_name        TEXT,
      mime_type        TEXT,
      file_size        INTEGER NOT NULL DEFAULT 0,
      chunk_size       INTEGER NOT NULL DEFAULT 0,
      chunk_count      INTEGER NOT NULL DEFAULT 0,
      width            INTEGER,
      height           INTEGER,
      duration_ms      INTEGER,
      has_thumb        INTEGER NOT NULL DEFAULT 0,
      has_preview      INTEGER NOT NULL DEFAULT 0,
      link_url         TEXT,
      status           TEXT NOT NULL DEFAULT 'ready',
      uploaded_by_role TEXT NOT NULL,
      uploaded_by_id   TEXT,
      uploaded_by_name TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Gallery pages (user, section, ready) newest-first with an (created_at,
    // id) keyset cursor; also the per-client media-type counts + stale-upload
    // sweep (prefix user_id).
    `CREATE INDEX IF NOT EXISTS idx_client_assets_owner
     ON client_assets (user_id, section, status, created_at DESC, id DESC)`,
    // Abandoned-upload sweep across ALL clients — partial, so it only ever
    // holds the few in-progress rows.
    `CREATE INDEX IF NOT EXISTS idx_client_assets_uploading
     ON client_assets (created_at, id) WHERE status = 'uploading'`,
    `CREATE TABLE IF NOT EXISTS client_asset_chunks (
      asset_id  TEXT NOT NULL,
      variant   TEXT NOT NULL,
      seq       INTEGER NOT NULL,
      data      BLOB NOT NULL,
      PRIMARY KEY (asset_id, variant, seq)
    )`,
    // Portal "More from Agency Collective" (lib/portalOffers.ts, rules in
    // lib/portalOfferRules.ts): the admin-managed catalog of our other
    // services, what each client opened, and their Request Info / Book a Call
    // leads. Images (logos, covers, the page header) live in their own table
    // so catalog reads never touch a blob; the page's copy + colors are the
    // agency_config value 'portal_offers_page' (overrides only). Brand-new
    // tables — self-heal without a SCHEMA_VERSION bump.
    `CREATE TABLE IF NOT EXISTS portal_offers (
      id           TEXT PRIMARY KEY,
      slug         TEXT NOT NULL UNIQUE,
      title        TEXT NOT NULL,
      tagline      TEXT NOT NULL DEFAULT '',
      category     TEXT NOT NULL DEFAULT '',
      body         TEXT NOT NULL DEFAULT '',
      highlights   TEXT NOT NULL DEFAULT '[]',
      badge        TEXT,
      links        TEXT NOT NULL DEFAULT '[]',
      cta_type     TEXT NOT NULL DEFAULT 'request_info',
      cta_label    TEXT,
      cta_url      TEXT,
      accent       TEXT NOT NULL DEFAULT '#6d28d9',
      featured     INTEGER NOT NULL DEFAULT 0,
      active       INTEGER NOT NULL DEFAULT 0,
      sort_order   INTEGER NOT NULL DEFAULT 0,
      logo_version  INTEGER,
      cover_version INTEGER,
      published_at TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // owner_id = an offer id (kind 'logo' | 'cover') or 'page' (kind 'hero').
    // version = the ?v= of the image's URL (the serve route only answers the
    // current one); stored before the BLOB so reading it never touches it.
    `CREATE TABLE IF NOT EXISTS portal_offer_images (
      owner_id     TEXT NOT NULL,
      kind         TEXT NOT NULL,
      content_type TEXT NOT NULL,
      version      INTEGER NOT NULL,
      data         BLOB NOT NULL,
      PRIMARY KEY (owner_id, kind)
    )`,
    `CREATE TABLE IF NOT EXISTS portal_offer_views (
      user_id         TEXT NOT NULL,
      offer_id        TEXT NOT NULL,
      view_count      INTEGER NOT NULL DEFAULT 1,
      link_clicks     INTEGER NOT NULL DEFAULT 0,
      first_viewed_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_viewed_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, offer_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_portal_offer_views_offer
     ON portal_offer_views (offer_id)`,
    // When a client last opened the catalog — drives the sidebar "New" pill.
    `CREATE TABLE IF NOT EXISTS portal_offer_seen (
      user_id TEXT PRIMARY KEY,
      seen_at TEXT NOT NULL
    )`,
    // offer_title is a snapshot: a lead outlives a renamed or deleted offer.
    `CREATE TABLE IF NOT EXISTS portal_offer_requests (
      id              TEXT PRIMARY KEY,
      offer_id        TEXT NOT NULL,
      offer_title     TEXT NOT NULL,
      user_id         TEXT NOT NULL,
      kind            TEXT NOT NULL,
      contact_email   TEXT,
      contact_phone   TEXT,
      message         TEXT,
      status          TEXT NOT NULL DEFAULT 'new',
      note            TEXT,
      updated_by_name TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_portal_offer_requests_status
     ON portal_offer_requests (status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_portal_offer_requests_created
     ON portal_offer_requests (created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_portal_offer_requests_user
     ON portal_offer_requests (user_id, created_at DESC)`,
    // One OPEN request per client per offer — a double click or a second tab
    // can't file the lead twice.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_offer_requests_open
     ON portal_offer_requests (user_id, offer_id) WHERE status IN ('new', 'contacted')`,
    // Ad Copy "Create draft ad" attempts (lib/adCopyDraftAttempts.ts): the
    // cross-instance duplicate guard for Meta writes. Ids land as soon as each
    // Meta step succeeds; `stage` is set BEFORE each create, so a crash leaves
    // it behind and a retry asks the person instead of creating twice.
    // Timestamps are epoch ms. Rows older than ~24h are pruned on use.
    `CREATE TABLE IF NOT EXISTS ad_copy_draft_attempts (
      admin_id         TEXT NOT NULL,
      idempotency_key  TEXT NOT NULL,
      account_id       TEXT NOT NULL,
      fingerprint      TEXT NOT NULL,
      image_hash       TEXT,
      creative_id      TEXT,
      ad_id            TEXT,
      stage            TEXT,
      stage_started_at INTEGER,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL,
      PRIMARY KEY (admin_id, idempotency_key)
    )`,
  ];

  const adds: { table: string; column: string; defn: string }[] = [
    // API Tokens page permission (lib/permissions.ts `apitokens`) — written by
    // every Admins-page permission save (insert/updateAdmin emit the column
    // unconditionally), so it must self-heal on existing deploys.
    { table: "admins",                 column: "perm_apitokens",     defn: "INTEGER NOT NULL DEFAULT 0" },
    // Meta Accounts Directory page permission (lib/permissions.ts `meta_accounts`)
    // — written by every Admins-page permission save (insert/updateAdmin emit
    // the column unconditionally), so it must self-heal on existing deploys.
    { table: "admins",                 column: "perm_meta_accounts", defn: "INTEGER NOT NULL DEFAULT 0" },
    { table: "appointments",           column: "setter_tier",        defn: "TEXT" },
    { table: "appointments",           column: "setter_tier_at",     defn: "TEXT" },
    { table: "deals",                  column: "setter_tier",        defn: "TEXT" },
    { table: "deals",                  column: "no_retainer",        defn: "INTEGER NOT NULL DEFAULT 0" },
    // Admin pinned setter attribution (§3.4 dispute overrides). When 1,
    // reassignDealsForEvent skips the deal so setter-side saves can't
    // revert the admin's setter_id/setter_tier. Read on every attribution
    // pass, so it must self-heal here.
    { table: "deals",                  column: "setter_override",    defn: "INTEGER NOT NULL DEFAULT 0" },
    // Built-in "House" closer (lib/closers.ts HOUSE_CLOSER_ID) for deals an
    // admin creates without crediting a real closer. readClosers() filters
    // system rows out on EVERY closer list, so the column must self-heal here
    // (the gated CREATE carries it inline for a fresh DB).
    { table: "closers",                column: "is_system",          defn: "INTEGER NOT NULL DEFAULT 0" },
    // Deals entered by an admin from the Deal queue (POST /api/admin/deals) —
    // provenance for the "Admin" badge. Only written by that path (insert
    // emits it conditionally); inline in the gated CREATE for a fresh DB.
    { table: "deals",                  column: "created_by_admin_id", defn: "TEXT" },
    // Closer reassignment from the payout Sales Rep (lib/dealCloserReassign.ts):
    // the submitting closer (written once, on the first move) + when/how the
    // deal last moved. Only written by that path; inline in the gated CREATE
    // for a fresh DB.
    { table: "deals",                  column: "original_closer_id",       defn: "TEXT" },
    { table: "deals",                  column: "closer_reassigned_at",     defn: "TEXT" },
    { table: "deals",                  column: "closer_reassigned_source", defn: "TEXT" },
    // Proposal send lease (lib/dealSendClaim.ts): a send in progress for this
    // deal — a second send (double click, another admin, a retry while the
    // first is still running) gets 409 instead of emailing the client twice.
    // Inline in the gated CREATE for a fresh DB.
    { table: "deals",                  column: "send_claimed_at",          defn: "TEXT" },
    // Where a calendar "showed" mark moved the lead's GHL opportunity from —
    // lets a corrected mark put it back (lib/ghlCrmSync.ts). Inline in the
    // gated CREATE for a fresh DB.
    { table: "ghl_appointment_links",  column: "funnel_opp_id",            defn: "TEXT" },
    { table: "ghl_appointment_links",  column: "funnel_prev_stage_id",     defn: "TEXT" },
    // Multi-sub-account GHL — runtime push/pull breaks without this.
    // Must self-heal because the SCHEMA_VERSION probe below was already
    // stamped on existing deploys when this column didn't exist yet.
    { table: "ghl_appointment_links",  column: "ghl_sub_account_id", defn: "TEXT" },
    // Welcome Kit downloadable PDF — runtime upload/serve depends on these.
    // welcome_kit's CREATE TABLE is gated by the version body (created inline
    // with these columns on a fresh DB), so "no such table" here is benign.
    { table: "welcome_kit",            column: "pdf_data",           defn: "BLOB" },
    { table: "welcome_kit",            column: "pdf_name",           defn: "TEXT" },
    { table: "welcome_kit",            column: "pdf_size",           defn: "INTEGER" },
    { table: "welcome_kit",            column: "pdf_uploaded_at",    defn: "TEXT" },
    // Client brand logo stored as a BLOB (filesystem is read-only on Vercel).
    { table: "users",                  column: "logo_data",          defn: "BLOB" },
    { table: "users",                  column: "logo_type",          defn: "TEXT" },
    // Per-client MRR source override (yyyy-mm). Read on every directory build
    // to pin recurring MRR to a chosen month instead of the latest payment.
    // client_billing's CREATE TABLE is gated by the version body, so "no such
    // table" here is benign on a fresh DB (the body creates it with the column).
    { table: "client_billing",         column: "mrr_month_override", defn: "TEXT" },
    // Per-ad-account billing-schedule controls — read on every Ad Accounts
    // directory build to compute pause/billing-day/lead/extend/override. The
    // ad_accounts CREATE TABLE is gated by the version body, so "no such table"
    // here is benign on a fresh DB (the body creates it with these columns).
    { table: "ad_accounts",            column: "billing_paused",       defn: "INTEGER NOT NULL DEFAULT 0" },
    { table: "ad_accounts",            column: "billing_day",          defn: "INTEGER" },
    { table: "ad_accounts",            column: "lead_days",            defn: "INTEGER NOT NULL DEFAULT 5" },
    { table: "ad_accounts",            column: "extend_until",         defn: "TEXT" },
    { table: "ad_accounts",            column: "last_billed_override", defn: "TEXT" },
    // Source deal for payouts imported from a closed+signed deal. Read on every
    // importable-deals build (de-dupe) and written by insertPayout, so it must
    // self-heal here rather than only in the gated body.
    { table: "payouts",                column: "source_deal_id",       defn: "TEXT" },
    // Media Buyers "important" flags — read on every directory load.
    // media_documents' CREATE is gated by the version body, so "no such table"
    // here is benign on a fresh DB (handled below).
    { table: "media_documents",        column: "important",            defn: "INTEGER NOT NULL DEFAULT 0" },
    { table: "media_folders",          column: "important",            defn: "INTEGER NOT NULL DEFAULT 0" },
    // Free-form filter tags on a document, stored as a JSON string array.
    { table: "media_documents",        column: "tags",                 defn: "TEXT NOT NULL DEFAULT '[]'" },
    // PepAds-book manual MRR / LTV (cents) — read on every directory build for
    // pepads rows (computed payout MRR / totalRevenue don't apply to the manual
    // book). client_profile's CREATE TABLE is gated by the version body, so
    // "no such table" here is benign on a fresh DB (created with the columns).
    { table: "client_profile",         column: "manual_mrr_cents",     defn: "INTEGER" },
    { table: "client_profile",         column: "manual_ltv_cents",     defn: "INTEGER" },
    // TikTok ads running toggle (directory Ads column, alongside the Meta
    // toggle ads_running). Read on every directory build, so it self-heals
    // here. Defaults OFF (unlike Meta's ads_running, which defaults on).
    { table: "client_profile",         column: "tiktok_ads_running",   defn: "INTEGER NOT NULL DEFAULT 0" },
    // Internal-only label to disambiguate preset services that share an
    // invoice header (e.g. "(Ads + Creatives + Email)"). Written by
    // insert/updateInvoiceService, so it must self-heal here. invoice_services'
    // CREATE TABLE is gated by the version body, so "no such table" here is
    // benign on a fresh DB (created with the column inline).
    { table: "invoice_services",       column: "internal_label",       defn: "TEXT" },
    // Business-timezone calendar day the marked event actually happened
    // (yyyy-mm-dd). Windowed show-rate queries bucket by this (falling back
    // to created_at for legacy/backfilled rows) so late marks, GHL re-syncs,
    // and the closed-deals backfill don't relocate attendance into the wrong
    // period. Read on every stats poll, so it must self-heal here.
    { table: "event_attendance",       column: "event_date",           defn: "TEXT" },
    // Team hub — CSM auto-split weight (null = equal share) and the
    // comment/activity discriminator on task comments. Both tables live in
    // CRITICAL_TABLE_DDL (created inline with these columns on a fresh DB).
    { table: "team_members",           column: "split_share_percent",  defn: "INTEGER" },
    { table: "team_task_comments",     column: "kind",                 defn: "TEXT NOT NULL DEFAULT 'comment'" },
    // Meta Accounts Directory — FB profile display name (not a credential;
    // returned by API reads). meta_accounts lives in CRITICAL_TABLE_DDL, so a
    // fresh DB creates it with the column inline; existing DBs self-heal here.
    { table: "meta_accounts",          column: "profile_name",         defn: "TEXT" },
    // Agency-profile website — rendered in branded invoice emails when a
    // drawer send uses that profile as its invoice style. The table's CREATE
    // is gated by the version body, so "no such table" here is benign on a
    // fresh DB (created with the column inline).
    { table: "invoice_agency_profiles", column: "website",             defn: "TEXT NOT NULL DEFAULT ''" },
    // Workspaces ("books") — separate Client Directory + Team scopes for
    // outside teams (lib/workspaces.ts). users/ad_accounts rows belong to one
    // workspace (existing rows default to 'main' — the current book, data
    // untouched); admins carry an allow-list JSON (NULL = legacy default
    // ['main']; supers/admin-perm are unscoped). Read on every directory
    // build and admin resolve, so they must self-heal here.
    { table: "admins",                  column: "workspaces",          defn: "TEXT" },
    { table: "users",                   column: "workspace",           defn: "TEXT NOT NULL DEFAULT 'main'" },
    { table: "ad_accounts",             column: "workspace",           defn: "TEXT NOT NULL DEFAULT 'main'" },
    // Filed PDFs carry the book they were filed under (partner invoice sends
    // stamp their workspace) so cross-book brand collisions can't leak files.
    // Read on every client Documents tab load, so it must self-heal here.
    { table: "payout_documents",        column: "workspace",           defn: "TEXT NOT NULL DEFAULT 'main'" },
    // API-token workspace restriction (NULL = every book) — read by
    // verifyApiToken on EVERY /api/v1 + /api/mcp request, so it must
    // self-heal (the CREATE above includes it inline for fresh DBs).
    { table: "api_tokens",              column: "workspaces",          defn: "TEXT" },
    // Manual invoice overrides (client re-bill + ad-account invoices). Read on
    // EVERY directory build (paid-cycle months + the reconcile lock) and
    // written by the manual-status routes, so they must self-heal here. Both
    // CREATE TABLEs are gated by the version body and carry these inline for
    // a fresh DB.
    //   paid_source      'auto' (payout reconciliation) | 'manual' | 'payout'
    //                    (admin linked a specific payouts.id)
    //   paid_payout_id   explicit payouts.id relationship (nullable)
    //   reconcile_locked 1 = an admin set the status by hand; the read-time
    //                    auto-promotion must leave the row alone until Resync.
    { table: "client_rebill_invoices",  column: "paid_source",         defn: "TEXT" },
    { table: "client_rebill_invoices",  column: "paid_payout_id",      defn: "TEXT" },
    { table: "client_rebill_invoices",  column: "paid_by_admin_id",    defn: "TEXT" },
    { table: "client_rebill_invoices",  column: "manual_note",         defn: "TEXT" },
    { table: "client_rebill_invoices",  column: "reconcile_locked",    defn: "INTEGER NOT NULL DEFAULT 0" },
    { table: "ad_account_invoices",     column: "paid_source",         defn: "TEXT" },
    { table: "ad_account_invoices",     column: "paid_payout_id",      defn: "TEXT" },
    { table: "ad_account_invoices",     column: "paid_by_admin_id",    defn: "TEXT" },
    { table: "ad_account_invoices",     column: "manual_note",         defn: "TEXT" },
    { table: "ad_account_invoices",     column: "reconcile_locked",    defn: "INTEGER NOT NULL DEFAULT 0" },
    // Original-send details kept on the invoice row so a follow-up reminder
    // reaches the same people with the same branding: cc_emails (JSON array)
    // and the Agency Profile used as the invoice/email style (NULL = default
    // Agency Collective). Written by every send INSERT, so they must self-heal
    // here; both gated CREATE TABLEs carry them inline for a fresh DB.
    { table: "client_rebill_invoices",  column: "cc_emails",           defn: "TEXT" },
    { table: "client_rebill_invoices",  column: "style_profile_id",    defn: "TEXT" },
    { table: "ad_account_invoices",     column: "cc_emails",           defn: "TEXT" },
    { table: "ad_account_invoices",     column: "style_profile_id",    defn: "TEXT" },
    // Deal-prep agent: when the current run passed its start gate (lib/dealPrep.ts
    // assertDealPreparable) — its later context reads must not mistake the run's
    // own edits for a person's. Table is in CRITICAL_TABLE_DDL (inline there).
    { table: "deal_agent_preps",        column: "run_started_at",      defn: "TEXT" },
    // Closer agent MCP (lib/closerAgent/*): drafts carry their calendar event
    // (the pending-per-event unique index), the Fathom recording they came
    // from, per-field evidence and the event's title/start/end (so approval
    // syncs GHL like "Link as Deal"). OAuth codes say which token table their
    // access token belongs to ('api' | 'closer'). Both tables are in
    // CRITICAL_TABLE_DDL (created inline with these columns on a fresh DB).
    { table: "deal_drafts",             column: "google_event_id",     defn: "TEXT" },
    { table: "deal_drafts",             column: "fathom_recording_id", defn: "TEXT" },
    { table: "deal_drafts",             column: "evidence",            defn: "TEXT" },
    { table: "deal_drafts",             column: "event_snapshot",      defn: "TEXT" },
    { table: "oauth_codes",             column: "token_kind",          defn: "TEXT NOT NULL DEFAULT 'api'" },
  ];
  // ── Probe: every table's columns in ONE read round-trip ────────────────
  // PRAGMA table_info on a missing table returns zero rows (not an error),
  // so one batch replaces the previous per-column `SELECT col LIMIT 0`
  // probes — ~25 sequential Turso calls collapsed into one.
  const probeTables = [...new Set(adds.map((a) => a.table))];
  // Not in `adds`; gate index creates below.
  probeTables.push("event_attendance", "deal_invoices", "deal_contracts", "sops");
  const probed = await db.batch(
    probeTables.map((t) => `PRAGMA table_info(${t})`),
    "read"
  );
  const colsByTable = new Map<string, Set<string>>();
  probeTables.forEach((table, i) => {
    const rows = probed[i]?.rows ?? [];
    if (rows.length > 0) {
      colsByTable.set(table, new Set(rows.map((r) => String(r.name))));
    }
  });

  // ── ALTERs: only genuinely missing columns (steady state: none) ────────
  // A missing TABLE is skipped outright — its CREATE in the gated body (or
  // the write batch below) includes these columns inline on the same run.
  for (const { table, column, defn } of adds) {
    const cols = colsByTable.get(table);
    if (!cols || cols.has(column)) continue;
    try {
      await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${defn}`);
      console.log(`[migrate] Added ${column} column to ${table}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Two concurrent Vercel cold starts can both observe the column as
      // missing and both race the ALTER. The second one fails with
      // "duplicate column name" — that's exactly the success outcome we
      // wanted (column now exists). Swallow and continue.
      if (/duplicate column name/i.test(msg)) {
        continue;
      }
      // Surface as error (not warn) so a real failure is visible. Rethrow
      // so ensureMigrated retries on the next call rather than declaring
      // success while the schema is broken.
      console.error(`[migrate] Failed to add ${column} to ${table}:`, err);
      throw err;
    }
  }

  // ── Idempotent remainder in ONE write round-trip ───────────────────────
  // Statements that target a gated-body table are included only when the
  // probe saw it (and their column dependencies are guaranteed by the ALTER
  // loop above), so on a healthy DB nothing here can fail. The batch is
  // transactional: an unexpected failure rolls everything back, gets logged
  // (non-fatal, as each statement was before), and retries next cold start.
  const writes: string[] = [...CRITICAL_TABLE_DDL];
  if (colsByTable.has("ghl_appointment_links")) {
    // Backfill the multi-sub-account stamp on any pre-existing rows. Safe
    // to re-run: matches zero rows once every row has an id.
    writes.push(
      `UPDATE ghl_appointment_links SET ghl_sub_account_id = 'peptide' WHERE ghl_sub_account_id IS NULL`
    );
  }
  if (colsByTable.has("payouts")) {
    // One payout per imported deal — DB-level backstop for the app-level
    // de-dupe in /api/admin/payouts/from-deal (guards the read-then-insert
    // race). Partial index so the many NULL source_deal_id manual rows are
    // unaffected.
    writes.push(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_payouts_source_deal
       ON payouts(source_deal_id) WHERE source_deal_id IS NOT NULL`
    );
  }
  // Hot-path indexes, here (not the gated body) so existing deploys pick
  // them up without a SCHEMA_VERSION bump:
  //  - event_attendance: latest-mark-per-event window queries on every
  //    calendar load (admin map + closer/setter team view)
  //  - deals: status-filtered, recency-ordered lists (payout import picker)
  if (colsByTable.has("event_attendance")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_event_attendance_event_updated
       ON event_attendance(google_event_id, updated_at DESC)`
    );
  }
  if (colsByTable.has("deals")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_deals_status_created
       ON deals(status, created_at DESC)`
    );
  }
  //  - deals.google_event_id: attribution UPDATEs (reassignDealsForEvent on
  //    every setter claim/tier save + deal link), setter Tier-C anti-stacking
  //    NOT EXISTS (per appointment row), and the calendar/lead joins were all
  //    full-table scans without it. Partial: most manual deals have NULL.
  if (colsByTable.get("deals")?.has("google_event_id")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_deals_google_event
       ON deals(google_event_id) WHERE google_event_id IS NOT NULL`
    );
  }
  // COVERING indexes for the deal-queue status lookups
  // (getDealInvoiceStatuses / getDealContractStatuses). These tables carry
  // ~0.5 MB of TEXT/BLOB per row (invoice_data JSON + pdf_data), and `status`
  // is stored AFTER invoice_data in the record — so a plain deal_id index
  // still walks each row's overflow-page chain to project it (observed: 60s+
  // for an 81-row IN(...) lookup on a cold Turso page cache). A covering
  // index answers the query without ever touching the row.
  if (colsByTable.has("deal_invoices")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_deal_invoices_deal_cover
       ON deal_invoices(deal_id, status, invoice_number)`
    );
  }
  if (colsByTable.has("deal_contracts")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_deal_contracts_deal_cover
       ON deal_contracts(deal_id, status, signing_url)`
    );
  }
  // COVERING indexes for the other in-row PDF/image stores — same trap as
  // the deal-queue fix above: metadata columns stored AFTER a BLOB force an
  // overflow-chain walk per row, so list queries degrade linearly with total
  // stored bytes. Their queries opt in via INDEXED BY.
  //  - media_documents: important/tags were ALTER-added after file_data, so
  //    EVERY directory listing walked every PDF.
  //  - sops: the list projects status/updated_at/created_at, all stored
  //    after both the doc JSON and pdf_data.
  //  - users: SELECT * shipped logo_data on every read; the index serves all
  //    metadata reads without touching rows. Gated on design_board_url since
  //    that column comes from the gated body, not `adds`.
  if (colsByTable.get("media_documents")?.has("tags")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_media_docs_meta_cover
       ON media_documents(id, folder, doc_type, platform, file_name, mime_type,
         file_size, important, tags, uploaded_by, uploaded_by_name, updated_at, created_at)`
    );
  }
  if (colsByTable.has("sops")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_sops_list_cover
       ON sops(updated_at DESC, id, title, description, folder, tags, status, created_at)`
    );
  }
  if (colsByTable.get("users")?.has("design_board_url")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_users_directory_cover
       ON users(id, slug, account_id, display_name, logo_path, password_hash,
         email, status, mrr, category, analyst_enabled, joined_at, payout_brand,
         design_board_enabled, design_board_url)`
    );
  }
  // v2 covering index adds `workspace` (book scoping) so directory reads stay
  // BLOB-free. Gated on the probe, so it lands one startup AFTER the ALTER
  // above adds the column; selectUserRows falls back to the v1 index (then
  // SELECT *) until then.
  if (colsByTable.get("users")?.has("workspace")) {
    writes.push(
      `CREATE INDEX IF NOT EXISTS idx_users_directory_cover2
       ON users(id, slug, account_id, display_name, logo_path, password_hash,
         email, status, mrr, category, analyst_enabled, joined_at, payout_brand,
         design_board_enabled, design_board_url, workspace)`
    );
  }
  try {
    await db.batch(writes, "write");
  } catch (err) {
    console.error("[migrate] critical DDL batch failed (retries next start):", err);
  }
}

export async function migrate(): Promise<void> {
  const db = getDb();

  // Always run critical column ALTERs first. Idempotent, and survives a
  // stuck SCHEMA_VERSION stamp where the body got skipped after a prior
  // partial migration silently warned-and-stamped.
  await ensureCriticalColumns(db);

  // Cheap sentinel probe. Wrapped in try/catch because schema_meta itself
  // doesn't exist on the very first migrate of a fresh DB — the catch falls
  // through to the full body, which creates schema_meta at the end and
  // stamps the version.
  try {
    const probe = await db.execute("SELECT version FROM schema_meta WHERE id = 1");
    if (probe.rows[0]?.version === SCHEMA_VERSION) return;
  } catch {
    // No schema_meta yet — fall through to the full migration body.
  }

  console.log("[migrate] Starting database migration...");

  // ── Users table ────────────────────────────────────────────────────
  // logo_data/logo_type hold the brand logo as a BLOB (served via
  // /api/clients/[id]/logo) — Vercel's filesystem is read-only at runtime, so
  // public/uploads logos 404 in prod. logo_path holds the serve URL.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id           TEXT PRIMARY KEY,
      slug         TEXT NOT NULL UNIQUE,
      account_id   TEXT NOT NULL,
      display_name TEXT NOT NULL,
      logo_path    TEXT,
      logo_data    BLOB,
      logo_type    TEXT,
      password_hash TEXT,
      workspace    TEXT NOT NULL DEFAULT 'main'
    )
  `);

  // ── Admins table (full schema for new databases) ───────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS admins (
      id             TEXT PRIMARY KEY,
      username       TEXT NOT NULL UNIQUE,
      password_hash  TEXT,
      is_super       INTEGER NOT NULL DEFAULT 0,
      display_name   TEXT,
      email          TEXT,
      avatar_path    TEXT,
      role           TEXT NOT NULL DEFAULT 'admin',
      perm_dashboard INTEGER NOT NULL DEFAULT 0,
      perm_analyst   INTEGER NOT NULL DEFAULT 0,
      perm_studio    INTEGER NOT NULL DEFAULT 0,
      perm_jsoneditor INTEGER NOT NULL DEFAULT 0,
      perm_adcopy    INTEGER NOT NULL DEFAULT 0,
      perm_invoice   INTEGER NOT NULL DEFAULT 0,
      perm_users     INTEGER NOT NULL DEFAULT 0,
      perm_closers   INTEGER NOT NULL DEFAULT 0,
      perm_media     INTEGER NOT NULL DEFAULT 0,
      perm_media_manage INTEGER NOT NULL DEFAULT 0,
      perm_admin     INTEGER NOT NULL DEFAULT 0,
      perm_apitokens INTEGER NOT NULL DEFAULT 0,
      perm_meta_accounts INTEGER NOT NULL DEFAULT 0,
      workspaces     TEXT
    )
  `);

  // Seed the super admin on first run (no-op if already exists)
  await db.execute(`
    INSERT OR IGNORE INTO admins (id, username, password_hash, is_super)
    VALUES ('agencycollective', 'agencycollective', NULL, 1)
  `);

  // ── Migrate existing databases with old 4-column schema ────────────
  // If the table was created before the schema expansion, it only has
  // (id, username, password_hash, is_super). We detect this and rebuild.
  const hasNewCols = await adminsHasNewColumns(db);

  if (!hasNewCols) {
    console.log("[migrate] Old admins schema detected — rebuilding table with full schema...");

    // Figure out which columns exist in the old table for data copy
    const oldBaseCols = ["id", "username", "password_hash", "is_super"];
    const copyable: string[] = [];
    for (const col of oldBaseCols) {
      try {
        await db.execute(`SELECT ${col} FROM admins LIMIT 0`);
        copyable.push(col);
      } catch {
        // Column doesn't exist — skip
      }
    }

    // Create new table with full schema
    await db.execute(`DROP TABLE IF EXISTS admins_new`);
    await db.execute(`
      CREATE TABLE admins_new (
        id             TEXT PRIMARY KEY,
        username       TEXT NOT NULL UNIQUE,
        password_hash  TEXT,
        is_super       INTEGER NOT NULL DEFAULT 0,
        display_name   TEXT,
        email          TEXT,
        avatar_path    TEXT,
        role           TEXT NOT NULL DEFAULT 'admin',
        perm_dashboard INTEGER NOT NULL DEFAULT 0,
        perm_analyst   INTEGER NOT NULL DEFAULT 0,
        perm_studio    INTEGER NOT NULL DEFAULT 0,
        perm_jsoneditor INTEGER NOT NULL DEFAULT 0,
        perm_adcopy    INTEGER NOT NULL DEFAULT 0,
        perm_invoice   INTEGER NOT NULL DEFAULT 0,
        perm_users     INTEGER NOT NULL DEFAULT 0,
        perm_closers   INTEGER NOT NULL DEFAULT 0,
        perm_media     INTEGER NOT NULL DEFAULT 0,
        perm_media_manage INTEGER NOT NULL DEFAULT 0,
        perm_admin     INTEGER NOT NULL DEFAULT 0,
        perm_apitokens INTEGER NOT NULL DEFAULT 0,
        perm_meta_accounts INTEGER NOT NULL DEFAULT 0,
        workspaces     TEXT
      )
    `);

    // Copy existing data
    if (copyable.length > 0) {
      const colList = copyable.join(", ");
      await db.execute(
        `INSERT OR IGNORE INTO admins_new (${colList}) SELECT ${colList} FROM admins`
      );
      console.log(`[migrate] Copied data from old table (columns: ${colList})`);
    }

    // Swap tables
    await db.execute(`DROP TABLE admins`);
    await db.execute(`ALTER TABLE admins_new RENAME TO admins`);
    console.log("[migrate] Admins table rebuilt successfully");
  }

  // ── Add perm_jsoneditor column to existing admins tables ────────────
  try {
    await db.execute(`SELECT perm_jsoneditor FROM admins LIMIT 0`);
  } catch {
    await db.execute(`ALTER TABLE admins ADD COLUMN perm_jsoneditor INTEGER NOT NULL DEFAULT 0`);
    console.log("[migrate] Added perm_jsoneditor column to admins");
  }

  // ── Add perm_invoice column to existing admins tables ──────────────
  try {
    await db.execute(`SELECT perm_invoice FROM admins LIMIT 0`);
  } catch {
    await db.execute(`ALTER TABLE admins ADD COLUMN perm_invoice INTEGER NOT NULL DEFAULT 0`);
    console.log("[migrate] Added perm_invoice column to admins");
  }

  // ── Add perm_media / perm_media_manage columns to existing admins ───
  // Media Buyers section: `media` = Media Buyer access, `media_manage` =
  // Head of Paid Media (delete docs + oversight). Additive, default off.
  try {
    await db.execute(`SELECT perm_media FROM admins LIMIT 0`);
  } catch {
    await db.execute(`ALTER TABLE admins ADD COLUMN perm_media INTEGER NOT NULL DEFAULT 0`);
    console.log("[migrate] Added perm_media column to admins");
  }
  try {
    await db.execute(`SELECT perm_media_manage FROM admins LIMIT 0`);
  } catch {
    await db.execute(`ALTER TABLE admins ADD COLUMN perm_media_manage INTEGER NOT NULL DEFAULT 0`);
    console.log("[migrate] Added perm_media_manage column to admins");
  }

  // ── Set permissions for seed super admin (idempotent) ──────────────
  await db.execute(`
    UPDATE admins
    SET display_name = 'Agency Collective',
        role = 'super_admin',
        perm_dashboard = 1, perm_analyst = 1, perm_studio = 1, perm_jsoneditor = 1,
        perm_adcopy = 1, perm_invoice = 1, perm_users = 1, perm_closers = 1,
        perm_media = 1, perm_media_manage = 1, perm_admin = 1
    WHERE id = 'agencycollective' AND display_name IS NULL
  `);

  // ── Audit log table ────────────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id TEXT NOT NULL,
      admin_username TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at)`
    );
  } catch {
    // Index may already exist
  }

  // ── Client accounts junction table ──────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS client_accounts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account_id  TEXT NOT NULL,
      label       TEXT,
      is_active   INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, account_id)
    )
  `);

  // ── Expand users table with new columns ─────────────────────────────
  const usersExpanded = await usersHasNewColumns(db);

  if (!usersExpanded) {
    console.log("[migrate] Expanding users table with new columns...");

    const alterCols = [
      "ALTER TABLE users ADD COLUMN email TEXT",
      "ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'",
      "ALTER TABLE users ADD COLUMN mrr INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE users ADD COLUMN category TEXT",
      "ALTER TABLE users ADD COLUMN created_at TEXT NOT NULL DEFAULT (datetime('now'))",
    ];

    for (const sql of alterCols) {
      try {
        await db.execute(sql);
      } catch {
        // Column may already exist
      }
    }

    console.log("[migrate] Users table columns added");
  }

  // ── Per-user feature flags (additive, idempotent) ──────────────────
  // Default 1 (enabled). Admin can toggle off from /dashboard/users/[id]
  // to revoke a client's portal AI Analyst access.
  try {
    await db.execute(
      "ALTER TABLE users ADD COLUMN analyst_enabled INTEGER NOT NULL DEFAULT 1"
    );
  } catch {
    // Column already exists — no-op.
  }

  // ── Design Board (per-client Figma embed) — additive, idempotent ────
  // design_board_enabled — master on/off (DEFAULT 1, like analyst_enabled).
  // design_board_url      — raw Figma share link; NULL = no board set. The
  //                         portal nav item shows only when enabled AND a url
  //                         is set, so existing clients (url NULL) are unaffected.
  for (const sql of [
    "ALTER TABLE users ADD COLUMN design_board_enabled INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE users ADD COLUMN design_board_url TEXT",
  ]) {
    try {
      await db.execute(sql);
    } catch {
      // Column already exists — no-op.
    }
  }

  // ── Client Directory: payout cross-reference + join date (additive) ──
  // joined_at    — client start date, seeded from the matching payout's
  //                date_joined; drives the directory "Date Joined" column and
  //                the re-bill schedule anchor. Nullable; resolved with a
  //                read-time fallback (payout date_joined → users.created_at).
  // payout_brand — canonical Payout-DB brand_name this client maps to (the
  //                explicit client↔payout link). The normalized key is derived
  //                in JS at read time, so no _norm column is stored.
  // Both nullable + additive. Does NOT touch slug/account_id/portal linkage.
  for (const sql of [
    "ALTER TABLE users ADD COLUMN joined_at TEXT",
    "ALTER TABLE users ADD COLUMN payout_brand TEXT",
  ]) {
    try {
      await db.execute(sql);
    } catch {
      // Column already exists — no-op.
    }
  }

  // ── Migrate existing single account_id to client_accounts ───────────
  // For users that have an account_id set but no rows in client_accounts,
  // create a row so the junction table becomes the source of truth.
  await db.execute(`
    INSERT OR IGNORE INTO client_accounts (user_id, account_id, is_active)
    SELECT id, account_id, 1 FROM users
    WHERE account_id != ''
      AND id NOT IN (SELECT user_id FROM client_accounts)
  `);

  // ── Closers table ──────────────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS closers (
      id              TEXT PRIMARY KEY,
      slug            TEXT NOT NULL UNIQUE,
      display_name    TEXT NOT NULL,
      email           TEXT NOT NULL,
      password_hash   TEXT,
      role            TEXT NOT NULL DEFAULT 'closer',
      commission_rate INTEGER NOT NULL DEFAULT 0,
      quota           INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'active',
      avatar_path     TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      is_system       INTEGER NOT NULL DEFAULT 0
    )
  `);

  // ── Add notes_last_viewed_at to closers for unread-shares badge ────
  try {
    await db.execute(`SELECT notes_last_viewed_at FROM closers LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE closers ADD COLUMN notes_last_viewed_at TEXT`);
      console.log("[migrate] Added notes_last_viewed_at column to closers");
    } catch (err) {
      console.warn("[migrate] Could not add notes_last_viewed_at column:", err);
    }
  }

  // ── Deals table ───────────────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS deals (
      id              TEXT PRIMARY KEY,
      closer_id       TEXT NOT NULL REFERENCES closers(id) ON DELETE CASCADE,
      client_name     TEXT NOT NULL,
      client_user_id  TEXT REFERENCES users(id) ON DELETE SET NULL,
      deal_value      INTEGER NOT NULL DEFAULT 0,
      service_category TEXT,
      closing_date    TEXT,
      status          TEXT NOT NULL DEFAULT 'in_progress',
      notes           TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      created_by_admin_id TEXT,
      original_closer_id  TEXT,
      closer_reassigned_at TEXT,
      closer_reassigned_source TEXT,
      send_claimed_at TEXT
    )
  `);

  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_deals_closer_id ON deals(closer_id)`
    );
  } catch {
    // Index may already exist
  }

  // ── Add google_event_id to deals (if not present) ────────────────
  try {
    await db.execute(`SELECT google_event_id FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN google_event_id TEXT`);
      console.log("[migrate] Added google_event_id column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add google_event_id column:", err);
    }
  }

  // ── Add show_status to deals (if not present) ───────────────────
  try {
    await db.execute(`SELECT show_status FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN show_status TEXT`);
      console.log("[migrate] Added show_status column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add show_status column:", err);
    }
  }

  // ── Add industry to deals (if not present) ──────────────────────
  try {
    await db.execute(`SELECT industry FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN industry TEXT`);
      console.log("[migrate] Added industry column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add industry column:", err);
    }
  }

  // ── Add brand_name and website to deals (if not present) ────────
  try {
    await db.execute(`SELECT brand_name FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN brand_name TEXT`);
      console.log("[migrate] Added brand_name column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add brand_name column:", err);
    }
  }
  try {
    await db.execute(`SELECT website FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN website TEXT`);
      console.log("[migrate] Added website column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add website column:", err);
    }
  }

  // ── Add paid_status to deals (if not present) ──────────────────
  try {
    await db.execute(`SELECT paid_status FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN paid_status TEXT DEFAULT 'unpaid'`);
      console.log("[migrate] Added paid_status column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add paid_status column:", err);
    }
  }

  // ── Migrate old statuses to new ones ────────────────────────────
  try {
    await db.execute(`UPDATE deals SET status = 'follow_up' WHERE status = 'in_progress'`);
    await db.execute(`UPDATE deals SET status = 'rescheduled' WHERE status = 'pending'`);
  } catch {
    // Ignore if already migrated
  }

  // ── Appointments table (setter-claimed calendar events + call flags) ──
  // A setter "claims" a Google Calendar event by creating a row keyed on
  // (setter_id, google_event_id). Pre/post-call statuses and notes track
  // the setter's work on the appointment. Deal auto-assignment (Phase 3)
  // matches deals.google_event_id → appointments.google_event_id to credit
  // the setter.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS appointments (
      id                 TEXT PRIMARY KEY,
      setter_id          TEXT NOT NULL REFERENCES closers(id) ON DELETE CASCADE,
      google_event_id    TEXT NOT NULL,
      client_name        TEXT,
      client_email       TEXT,
      scheduled_at       TEXT,
      pre_call_status    TEXT NOT NULL DEFAULT 'not_called',
      post_call_status   TEXT NOT NULL DEFAULT 'not_called',
      notes              TEXT,
      created_at         TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (setter_id, google_event_id)
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_appointments_setter ON appointments(setter_id)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_appointments_event ON appointments(google_event_id)`);
  } catch {
    // indexes may already exist
  }

  // ── Event attendance table (show/no-show per calendar event) ──────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS event_attendance (
      google_event_id TEXT NOT NULL,
      closer_id       TEXT NOT NULL,
      show_status     TEXT NOT NULL,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (google_event_id, closer_id)
    )
  `);

  // Supports no-show CTE lookups (filter by status, latest-per-event via
  // updated_at) and the closer-scoped no-show list (closer_id + status).
  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_event_attendance_status_updated ON event_attendance(show_status, updated_at DESC)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_event_attendance_closer_status ON event_attendance(closer_id, show_status)`);
  } catch {
    // Indexes may already exist.
  }

  // ── Backfill attendance from closed deals with calendar links ─────
  // One-time only, gated by an agency_config marker (the
  // meta_account_options_seeded pattern): this block used to re-run on every
  // SCHEMA_VERSION bump, silently resurrecting attendance rows that closers/
  // GHL syncs had deliberately cleared (clearing deletes the row).
  try {
    const marker = await db.execute({
      sql: "SELECT 1 FROM agency_config WHERE config_key = ?",
      args: ["attendance_backfill_done"],
    });
    if (marker.rows.length === 0) {
      await db.execute(`
        INSERT OR IGNORE INTO event_attendance (google_event_id, closer_id, show_status)
        SELECT google_event_id, closer_id, 'showed'
        FROM deals
        WHERE google_event_id IS NOT NULL AND status = 'closed'
      `);
      await db.execute({
        sql: `INSERT INTO agency_config (id, config_key, config_value, updated_at)
              VALUES (lower(hex(randomblob(16))), ?, ?, datetime('now'))
              ON CONFLICT(config_key) DO NOTHING`,
        args: ["attendance_backfill_done", "1"],
      });
    }
  } catch {
    // Ignore if backfill fails
  }

  // ── Google Calendar config table ──────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS google_calendar_config (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      label         TEXT NOT NULL DEFAULT 'Main Calendar',
      email         TEXT,
      access_token  TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at    INTEGER NOT NULL,
      calendar_id   TEXT NOT NULL DEFAULT 'primary',
      connected_by  TEXT NOT NULL,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Add scope column to isolate dev vs prod tokens in a shared DB ──
  // Different NODE_ENVs use different SESSION_SECRETs, so their encrypted
  // tokens can't be decrypted across environments. Without a scope, the
  // single row thrashes between dev and prod. Existing rows are stamped as
  // 'production' — that's where the working connection came from.
  try {
    await db.execute(`SELECT scope FROM google_calendar_config LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE google_calendar_config ADD COLUMN scope TEXT`);
      await db.execute(`UPDATE google_calendar_config SET scope = 'production' WHERE scope IS NULL`);
      console.log("[migrate] Added scope column to google_calendar_config (existing rows → 'production')");
    } catch (err) {
      console.warn("[migrate] Could not add scope column to google_calendar_config:", err);
    }
  }

  // ── Payouts table (payout tracker) ───────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS payouts (
      id                TEXT PRIMARY KEY,
      payout_month      INTEGER NOT NULL,
      payout_year       INTEGER NOT NULL,
      date_joined       TEXT,
      first_day_ad_spend TEXT,
      brand_name        TEXT NOT NULL,
      vertical          TEXT,
      point_of_contact  TEXT,
      service           TEXT,
      is_signed         INTEGER NOT NULL DEFAULT 0,
      is_paid           INTEGER NOT NULL DEFAULT 0,
      added_to_slack    INTEGER NOT NULL DEFAULT 0,
      amount_due        INTEGER NOT NULL DEFAULT 0,
      amount_paid       INTEGER NOT NULL DEFAULT 0,
      payment_notes     TEXT,
      sales_rep         TEXT,
      pay_distributed   TEXT NOT NULL DEFAULT 'No',
      source_deal_id    TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await db.execute(`
    CREATE INDEX IF NOT EXISTS idx_payouts_month_year
    ON payouts(payout_year, payout_month)
  `);

  // ── Add new payout columns (if not present) ────────────────────────
  const payoutNewCols = [
    { col: "pay_distributed_date", sql: "ALTER TABLE payouts ADD COLUMN pay_distributed_date TEXT" },
    { col: "commission_split", sql: "ALTER TABLE payouts ADD COLUMN commission_split INTEGER NOT NULL DEFAULT 0" },
    { col: "split_details", sql: "ALTER TABLE payouts ADD COLUMN split_details TEXT" },
    { col: "referral", sql: "ALTER TABLE payouts ADD COLUMN referral TEXT" },
    { col: "referral_pct", sql: "ALTER TABLE payouts ADD COLUMN referral_pct INTEGER" },
  ];

  for (const { col, sql } of payoutNewCols) {
    try {
      await db.execute(`SELECT ${col} FROM payouts LIMIT 0`);
    } catch {
      try {
        await db.execute(sql);
        console.log(`[migrate] Added ${col} column to payouts`);
      } catch (err) {
        console.warn(`[migrate] Could not add ${col} column:`, err);
      }
    }
  }

  // ── Sales rep options table ─────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS sales_rep_options (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    )
  `);

  // ── Vertical options table ──────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS vertical_options (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    )
  `);

  // ── Referral options table ────────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS referral_options (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    )
  `);

  // ── Onboarding progress (per-user step tracking) ─────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS onboarding_progress (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL,
      step_id      TEXT NOT NULL,
      completed    INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, step_id)
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_onboarding_user ON onboarding_progress(user_id)`);
  } catch (err) {
    console.warn("[migrate] Could not create idx_onboarding_user:", err);
  }

  // ── Payout documents table ───────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS payout_documents (
      id                TEXT PRIMARY KEY,
      normalized_brand  TEXT NOT NULL,
      brand_name        TEXT NOT NULL,
      doc_type          TEXT NOT NULL CHECK (doc_type IN ('project_scope', 'invoice')),
      file_name         TEXT NOT NULL,
      file_path         TEXT NOT NULL,
      file_size         INTEGER NOT NULL DEFAULT 0,
      payout_month      INTEGER,
      payout_year       INTEGER,
      uploaded_by       TEXT,
      workspace         TEXT NOT NULL DEFAULT 'main',
      created_at        TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_payout_docs_brand ON payout_documents(normalized_brand)`);
  } catch (err) {
    console.warn("[migrate] Could not create idx_payout_docs_brand:", err);
  }

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_payout_docs_type ON payout_documents(doc_type)`);
  } catch (err) {
    console.warn("[migrate] Could not create idx_payout_docs_type:", err);
  }

  // ── Add file_data BLOB column (replaces filesystem storage) ─────
  try {
    await db.execute(`ALTER TABLE payout_documents ADD COLUMN file_data BLOB`);
  } catch {
    // column already exists
  }

  // ── Media Buyers document directory ──────────────────────────────
  // PDF uploads + AI-generated markdown docs for the paid-media team,
  // stored as BLOBs (Vercel FS is read-only). mime_type distinguishes
  // application/pdf uploads from text/markdown AI output. See
  // lib/mediaDocuments.ts.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS media_documents (
      id                TEXT PRIMARY KEY,
      folder            TEXT NOT NULL DEFAULT 'general',
      doc_type          TEXT NOT NULL DEFAULT 'other',
      platform          TEXT,
      file_name         TEXT NOT NULL,
      mime_type         TEXT NOT NULL DEFAULT 'application/pdf',
      file_size         INTEGER NOT NULL DEFAULT 0,
      important         INTEGER NOT NULL DEFAULT 0,
      tags              TEXT NOT NULL DEFAULT '[]',
      uploaded_by       TEXT,
      uploaded_by_name  TEXT,
      updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      file_data         BLOB
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_media_docs_folder ON media_documents(folder)`);
  } catch (err) {
    console.warn("[migrate] Could not create idx_media_docs_folder:", err);
  }

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_media_docs_type ON media_documents(doc_type)`);
  } catch (err) {
    console.warn("[migrate] Could not create idx_media_docs_type:", err);
  }
  // NOTE: media_folders is created in ensureCriticalColumns (hot-path table,
  // must self-heal), not here.

  // ── Add client_email to deals (if not present) ──────────────────
  try {
    await db.execute(`SELECT client_email FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN client_email TEXT`);
      console.log("[migrate] Added client_email column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add client_email column:", err);
    }
  }

  // ── Invoice services table (admin-managed presets) ──────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS invoice_services (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      internal_label  TEXT,
      rate            INTEGER NOT NULL DEFAULT 0,
      deal_service_key TEXT,
      sort_order      INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Backstops the count-then-insert seed below against two concurrent cold
  // starts on a fresh DB double-seeding. try/catch'd: a pre-existing DB that
  // already contains duplicate names just skips the index (its count is >0,
  // so the seed never runs there anyway).
  try {
    await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_services_name ON invoice_services(name)`);
  } catch {
    // Duplicate names already present — index skipped.
  }

  // ── Seed default invoice services if empty ───────────────────────
  {
    const cnt = await db.execute("SELECT COUNT(*) as cnt FROM invoice_services");
    if (Number(cnt.rows[0]?.cnt ?? 0) === 0) {
      const seeds: [string, string, number, string | null][] = [
        ["Ad Creatives Creation Retainer", "Creative Strategy & Concepts\nAd Copy & Messaging\nVisual Assets & Templates\nReady to use Ad Creatives", 200000, "Creative Design"],
        ["Ad Management Retainer", "Full-funnel ad strategy & creative direction.\nCampaign setup, audience building, and optimization.\nReporting dashboards and insights.", 500000, "Meta Ads"],
        ["All-In-One Peptide Marketing for Startups", "Meta Ads + Creative Production + Email Marketing (No SMS)", 550000, null],
        ["All-In-One Telemed Marketing Package", "Meta Ads + Creative Production + Email Marketing (No SMS)", 550000, null],
        ["Email Marketing", "Complete email strategy & setup\n3 core flows\n1-2 campaigns per month\nList segmentation & reporting", 150000, "Email Marketing"],
        ["Email Retainer", "Email & SMS Flows\nAbandonment Cart Recovery\nEmail & SMS Campaigns\nAutomated Flow Optimization", 200000, null],
        ["Premium Package", "Meta Ads + Unlimited Creatives + Email & SMS Marketing\nDedicated support & consultation", 1200000, null],
        ["Web Development - Research Peptides", "Website Setup & Customization\nPayment & Compliance Integration", 300000, "Web Design"],
      ];
      for (let i = 0; i < seeds.length; i++) {
        const [name, desc, rate, key] = seeds[i];
        await db.execute({
          sql: `INSERT OR IGNORE INTO invoice_services (id, name, description, rate, deal_service_key, sort_order) VALUES (?, ?, ?, ?, ?, ?)`,
          args: [crypto.randomUUID(), name, desc, rate, key, i],
        });
      }
      console.log("[migrate] Seeded default invoice services");
    }
  }

  // ── Deal invoices table ─────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS deal_invoices (
      id              TEXT PRIMARY KEY,
      deal_id         TEXT NOT NULL UNIQUE,
      invoice_number  TEXT NOT NULL UNIQUE,
      invoice_data    TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'draft',
      client_email    TEXT,
      sent_at         TEXT,
      sent_count      INTEGER NOT NULL DEFAULT 0,
      created_by      TEXT,
      sent_by         TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_invoices_deal_id ON deal_invoices(deal_id)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_invoices_status ON deal_invoices(status)`);
  } catch {
    // indexes may already exist
  }

  // ── Add pdf_data BLOB column to deal_invoices ───────────────────
  try {
    await db.execute(`SELECT pdf_data FROM deal_invoices LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deal_invoices ADD COLUMN pdf_data BLOB`);
      console.log("[migrate] Added pdf_data column to deal_invoices");
    } catch {
      // already exists
    }
  }

  // ── Add payment_type to deals (if not present) ──────────────────
  try {
    await db.execute(`SELECT payment_type FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN payment_type TEXT NOT NULL DEFAULT 'local'`);
      console.log("[migrate] Added payment_type column to deals");
    } catch {
      // already exists
    }
  }

  // ── Agency config table ─────────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS agency_config (
      id              TEXT PRIMARY KEY,
      config_key      TEXT NOT NULL UNIQUE,
      config_value    TEXT NOT NULL,
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Seed agency config if empty
  {
    const cnt = await db.execute("SELECT COUNT(*) as cnt FROM agency_config");
    if (Number(cnt.rows[0]?.cnt ?? 0) === 0) {
      const sender = JSON.stringify({
        name: "Agency Collective LLC",
        address: "30 N Gould St",
        city: "Sheridan",
        zipCode: "82801",
        country: "WY, USA",
        email: "sales@agencycollective.ai",
        phone: "+1 (310) 559-1655",
      });
      const noteLocal = "Payment through Wire or Zelle\n\nZelle info:\nPhone number: 3109805141\n\nWire info:\nAccount number: 4215126533380992\nRouting number: 121145433\nBank Name: Column N.A.\nBank Address:\n1 Letterman Drive, Building A,\nSuite A4-700\nSan Francisco, CA 94129\nUSA\n\nBeneficiary Name: AGENCY COLLECTIVE LLC\nBeneficiary Address: 30 North Gould Street, #25048\nSheridan, WY 82801\nUSA\n\nDigital Service/Work - Non Refundable";
      const noteInternational = "Payment through Wire\n\nWire info:\nSWIFT / BIC Code: CLNOUS66MER\nAccount number: 421512653380992\nRouting number: 121145433\nIf the sending bank doesn't recognize this ABA Routing Number,\nplease use: 121145307\n\nBank Name: Column N.A.\nBank Address:\n1 Letterman Drive, Building A,\nSuite A4-700\nSan Francisco, CA 94129\nUSA\n\nBeneficiary Name: AGENCY COLLECTIVE LLC\nBeneficiary Address: 30 North Gould Street, #25046\nSheridan, WY 82801\nUSA\n\nDigital Service/Work - Non Refundable";

      await db.execute({ sql: `INSERT INTO agency_config (id, config_key, config_value) VALUES (?, ?, ?)`, args: [crypto.randomUUID(), "sender", sender] });
      await db.execute({ sql: `INSERT INTO agency_config (id, config_key, config_value) VALUES (?, ?, ?)`, args: [crypto.randomUUID(), "note_local", noteLocal] });
      await db.execute({ sql: `INSERT INTO agency_config (id, config_key, config_value) VALUES (?, ?, ?)`, args: [crypto.randomUUID(), "note_international", noteInternational] });
      console.log("[migrate] Seeded agency config");
    }
  }

  // Seed default_logo and default_theme_color if not present
  {
    const logoCheck = await db.execute({ sql: "SELECT id FROM agency_config WHERE config_key = ?", args: ["default_logo"] });
    if (logoCheck.rows.length === 0) {
      await db.execute({ sql: `INSERT INTO agency_config (id, config_key, config_value) VALUES (?, ?, ?)`, args: [crypto.randomUUID(), "default_logo", ""] });
    }
    const themeCheck = await db.execute({ sql: "SELECT id FROM agency_config WHERE config_key = ?", args: ["default_theme_color"] });
    if (themeCheck.rows.length === 0) {
      await db.execute({ sql: `INSERT INTO agency_config (id, config_key, config_value) VALUES (?, ?, ?)`, args: [crypto.randomUUID(), "default_theme_color", "#475569"] });
    }
  }

  // ── Invoice agency profiles table ───────────────────────────────
  // Saved, reusable "bill from" agency identities for the standalone Invoice
  // Generator (/dashboard/invoice) ONLY. Each row bundles a logo, sender block,
  // theme colour and local/international payment templates that an admin can
  // apply to a draft in one click. Deliberately SEPARATE from the singular
  // `agency_config` (which deal / client-rebill / ad-account invoices share) so
  // this feature never touches those flows. sender + payment blocks are stored
  // as JSON TEXT, consistent with how `agency_config` persists them.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS invoice_agency_profiles (
      id                    TEXT PRIMARY KEY,
      name                  TEXT NOT NULL,
      sender                TEXT NOT NULL DEFAULT '{}',
      logo                  TEXT NOT NULL DEFAULT '',
      theme_color           TEXT NOT NULL DEFAULT '#2563eb',
      website               TEXT NOT NULL DEFAULT '',
      payment_local         TEXT NOT NULL DEFAULT '{}',
      payment_international  TEXT NOT NULL DEFAULT '{}',
      sort_order            INTEGER NOT NULL DEFAULT 0,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Contract templates table (DocuSeal integration) ─────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS contract_templates (
      id                    TEXT PRIMARY KEY,
      name                  TEXT NOT NULL,
      docuseal_template_id  INTEGER NOT NULL,
      service_keys          TEXT,
      is_default            INTEGER NOT NULL DEFAULT 0,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Deal contracts table (DocuSeal submissions per deal) ───────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS deal_contracts (
      id                      TEXT PRIMARY KEY,
      deal_id                 TEXT NOT NULL UNIQUE,
      contract_template_id    TEXT REFERENCES contract_templates(id) ON DELETE SET NULL,
      docuseal_submission_id  INTEGER,
      docuseal_submitter_id   INTEGER,
      status                  TEXT NOT NULL DEFAULT 'pending',
      client_email            TEXT,
      signing_url             TEXT,
      sent_at                 TEXT,
      signed_at               TEXT,
      document_urls           TEXT,
      created_by              TEXT,
      created_at              TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_contracts_deal_id ON deal_contracts(deal_id)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_contracts_status ON deal_contracts(status)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_contracts_submission_id ON deal_contracts(docuseal_submission_id)`);
  } catch {
    // indexes may already exist
  }

  // Per-contract Docuseal template override (set when admin edits this contract's template via clone-on-edit)
  try {
    await db.execute(`ALTER TABLE deal_contracts ADD COLUMN docuseal_template_override_id INTEGER`);
  } catch {
    // column already exists
  }

  // ── Additional invoices per deal ─────────────────────────────────────
  // Drop and recreate if the table has a stale schema (e.g. a 'title' column from earlier dev)
  try {
    await db.execute(`SELECT title FROM deal_additional_invoices LIMIT 0`);
    await db.execute(`DROP TABLE IF EXISTS deal_additional_invoices`);
    console.log("[migrate] Dropped deal_additional_invoices (stale schema with title column)");
  } catch {
    // no title column — schema is correct or table doesn't exist
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS deal_additional_invoices (
      id              TEXT PRIMARY KEY,
      deal_id         TEXT NOT NULL,
      invoice_number  TEXT NOT NULL UNIQUE,
      invoice_data    TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'draft',
      sort_order      INTEGER NOT NULL DEFAULT 0,
      pdf_data        BLOB,
      created_by      TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_add_inv_deal_id ON deal_additional_invoices(deal_id)`);
  } catch {
    // index may already exist
  }

  // ── Additional contracts per deal (DocuSeal submissions beyond primary) ──
  // Drop and recreate if the table has a stale schema (e.g. a 'title' column from earlier dev)
  try {
    await db.execute(`SELECT title FROM deal_additional_contracts LIMIT 0`);
    await db.execute(`DROP TABLE IF EXISTS deal_additional_contracts`);
    console.log("[migrate] Dropped deal_additional_contracts (stale schema with title column)");
  } catch {
    // no title column — schema is correct or table doesn't exist
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS deal_additional_contracts (
      id                      TEXT PRIMARY KEY,
      deal_id                 TEXT NOT NULL,
      contract_template_id    TEXT REFERENCES contract_templates(id) ON DELETE SET NULL,
      docuseal_submission_id  INTEGER,
      docuseal_submitter_id   INTEGER,
      status                  TEXT NOT NULL DEFAULT 'pending',
      client_email            TEXT,
      signing_url             TEXT,
      sent_at                 TEXT,
      signed_at               TEXT,
      document_urls           TEXT,
      sort_order              INTEGER NOT NULL DEFAULT 0,
      created_by              TEXT,
      created_at              TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_add_contracts_deal_id ON deal_additional_contracts(deal_id)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deal_add_contracts_submission_id ON deal_additional_contracts(docuseal_submission_id)`);
  } catch {
    // indexes may already exist
  }

  // Per-contract Docuseal template override (set when admin edits this contract's template via clone-on-edit)
  try {
    await db.execute(`ALTER TABLE deal_additional_contracts ADD COLUMN docuseal_template_override_id INTEGER`);
  } catch {
    // column already exists
  }

  // ── Add additional_cc_emails to deals (JSON array of extra CCs) ─
  try {
    await db.execute(`SELECT additional_cc_emails FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN additional_cc_emails TEXT`);
      console.log("[migrate] Added additional_cc_emails column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add additional_cc_emails column:", err);
    }
  }

  // ── Add setter_id to deals (auto-assigned from appointments) ─────
  try {
    await db.execute(`SELECT setter_id FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN setter_id TEXT`);
      console.log("[migrate] Added setter_id column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add setter_id column:", err);
    }
  }

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_deals_setter_id ON deals(setter_id)`);
  } catch {
    // index may already exist
  }

  // ── Setter tier columns (1099 contract: A/B/C/D commission tiers) ────
  // Setter is no longer auto-credited just because they claimed an event;
  // they must explicitly pick a tier on the appointment, which then flows
  // into the linked deal. The `no_retainer` flag on deals lets admin cap
  // tier-A/B payouts at $500 per the contract's no-retainer-deal clause.
  try {
    await db.execute(`SELECT setter_tier FROM appointments LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE appointments ADD COLUMN setter_tier TEXT`);
      console.log("[migrate] Added setter_tier column to appointments");
    } catch (err) {
      console.warn("[migrate] Could not add setter_tier column to appointments:", err);
    }
  }
  try {
    await db.execute(`SELECT setter_tier_at FROM appointments LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE appointments ADD COLUMN setter_tier_at TEXT`);
      console.log("[migrate] Added setter_tier_at column to appointments");
    } catch (err) {
      console.warn("[migrate] Could not add setter_tier_at column:", err);
    }
  }
  try {
    await db.execute(`SELECT setter_tier FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN setter_tier TEXT`);
      console.log("[migrate] Added setter_tier column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add setter_tier column to deals:", err);
    }
  }
  try {
    await db.execute(`SELECT no_retainer FROM deals LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE deals ADD COLUMN no_retainer INTEGER NOT NULL DEFAULT 0`);
      console.log("[migrate] Added no_retainer column to deals");
    } catch (err) {
      console.warn("[migrate] Could not add no_retainer column:", err);
    }
  }

  // ── Notes (per-user scratchpad: priority, due date, tags, lead linkage) ──
  // Owned by a closer-or-setter (both live in the `closers` table). Linked
  // leads are stored loosely — we don't enforce FK on google_event_id /
  // deal_id so a deleted deal doesn't orphan the note; the UI resolves
  // linked lead info at read time.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS notes (
      id                      TEXT PRIMARY KEY,
      owner_id                TEXT NOT NULL,
      title                   TEXT NOT NULL DEFAULT 'Untitled',
      body                    TEXT NOT NULL DEFAULT '',
      priority                TEXT NOT NULL DEFAULT 'medium',
      due_date                TEXT,
      tags                    TEXT,
      linked_google_event_id  TEXT,
      linked_deal_id          TEXT,
      created_at              TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_notes_owner_updated ON notes(owner_id, updated_at DESC)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_notes_owner_priority ON notes(owner_id, priority)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_notes_owner_due ON notes(owner_id, due_date)`);
  } catch {
    // Indexes may already exist.
  }

  // ── Note sharing (setter ↔ closer) ────────────────────────────────────
  // Junction table: one row per (note, recipient). Owner keeps full control;
  // recipients get read-only visibility. Deleting the note cascades so we
  // don't leave dangling share rows.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS note_shares (
      note_id        TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      shared_with_id TEXT NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (note_id, shared_with_id)
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_note_shares_recipient ON note_shares(shared_with_id)`);
  } catch {
    // Index may already exist.
  }

  // ── Recipient-side archive flag on note_shares ──────────────────────
  // Soft-dismiss for the recipient. Null = active (shown on their board),
  // timestamp = archived (hidden by default, reachable via the archive
  // section). Owner's copy and other recipients are unaffected.
  try {
    await db.execute(`SELECT archived_at FROM note_shares LIMIT 0`);
  } catch {
    try {
      await db.execute(`ALTER TABLE note_shares ADD COLUMN archived_at TEXT`);
      console.log("[migrate] Added archived_at column to note_shares");
    } catch (err) {
      console.warn("[migrate] Could not add archived_at column:", err);
    }
  }

  // ── Support: client ↔ admin conversations + messages ───────────────────
  // One conversation per client (UNIQUE on user_id). Read receipts live as
  // last_*_read_at columns on the conversation row so unread counts can be
  // computed without scanning all messages. last_message_at is denormalized
  // so the admin inbox can sort + show "new" badges without a JOIN.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS conversations (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      last_message_at     TEXT,
      last_user_read_at   TEXT,
      last_admin_read_at  TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Loose FK — sender_id points at either users.id (client) or admins.id (admin)
  // depending on sender_type, so we resolve identity at read time per row.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS messages (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_type     TEXT NOT NULL CHECK (sender_type IN ('client','admin','system')),
      sender_id       TEXT NOT NULL,
      body            TEXT NOT NULL,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      edited_at       TEXT,
      deleted_at      TEXT
    )
  `);

  try {
    // Used for the cursor-based ?since polling and the last-message inbox sort.
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at DESC)`);
  } catch {
    // index may already exist
  }

  // ── Support: structured feedback (sentiment + rating + free-form) ──────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS feedback (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sentiment   TEXT NOT NULL CHECK (sentiment IN ('happy','neutral','concerned')),
      rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      body        TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'open',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_feedback_user_created ON feedback(user_id, created_at DESC)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_feedback_status_created ON feedback(status, created_at DESC)`);
  } catch {
    // indexes may already exist
  }

  // Per-feedback admin replies. Owner client + admins see them; nobody else.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS feedback_replies (
      id           TEXT PRIMARY KEY,
      feedback_id  TEXT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
      admin_id     TEXT NOT NULL,
      body         TEXT NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_feedback_replies_fid ON feedback_replies(feedback_id, created_at)`);
  } catch {
    // index may already exist
  }

  // ── Admin presence (heartbeat-driven "Team is online" indicator) ───────
  // One row per admin, upserted every 30s while their tab is focused. Client
  // sees "online" if ANY row's last_seen_at is within the last 60s.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS admin_presence (
      admin_id      TEXT PRIMARY KEY,
      last_seen_at  TEXT NOT NULL
    )
  `);

  // ── Push notification subscriptions ──────────────────────────────────────
  await db.execute(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id         TEXT PRIMARY KEY,
      admin_id   TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      endpoint   TEXT NOT NULL UNIQUE,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_push_subs_admin ON push_subscriptions(admin_id)`);
  } catch {
    // index may already exist
  }

  // ── GHL appointment links (dashboard ↔ GHL appointment id mapping) ─────
  // Bridges Google Calendar event id (what event_attendance uses) to GHL's
  // own appointment id, so dashboard show/no-show writes can PUT to the
  // right GHL appointment without re-resolving via composite key on every
  // call. Per-event row, mirrors the dashboard's "one event at a time"
  // model. Absence of a row = non-GHL event, sync code skips entirely.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS ghl_appointment_links (
      google_event_id     TEXT PRIMARY KEY,
      ghl_appointment_id  TEXT NOT NULL UNIQUE,
      ghl_contact_id      TEXT,
      ghl_calendar_id     TEXT,
      dashboard_status    TEXT,
      ghl_status          TEXT,
      sync_state          TEXT NOT NULL DEFAULT 'synced',
      last_push_at        TEXT,
      last_pull_at        TEXT,
      last_error          TEXT,
      funnel_opp_id       TEXT,
      funnel_prev_stage_id TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_ghl_appt_links_sync_state ON ghl_appointment_links(sync_state)`);
  } catch {
    // index may already exist
  }

  // Multi-sub-account support: every link row is owned by exactly one GHL
  // sub-account. The ALTER + backfill live in `ensureCriticalColumns` so
  // they survive the SCHEMA_VERSION sentinel — runtime push/pull depends on
  // this column, and a stuck version stamp would otherwise leave the column
  // missing forever. Here we just add the index, which is cosmetic.
  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_ghl_appt_links_sub_account ON ghl_appointment_links(ghl_sub_account_id)`);
  } catch {
    // index may already exist
  }

  // ── Client billing config (per-client re-bill schedule + overrides) ────
  // One row per client, created lazily on first edit — absence means "use
  // defaults" (monthly cadence anchored on the client's joined_at). Holds the
  // exception (paused), extension (extend_until), manual hybrid override
  // (last_rebilled_override), and the alert lead window. Re-bill history is
  // otherwise derived from the Payout DB. FK CASCADE so deleting a client
  // cleans this up. Strictly additive.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS client_billing (
      user_id                TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      cadence                TEXT NOT NULL DEFAULT 'monthly',
      billing_day            INTEGER,
      paused                 INTEGER NOT NULL DEFAULT 0,
      pause_reason           TEXT,
      extend_until           TEXT,
      last_rebilled_override TEXT,
      mrr_month_override     TEXT,
      lead_days              INTEGER NOT NULL DEFAULT 5,
      settings_notes         TEXT,
      created_at             TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Client notes + reminders (admin-side, per-client) ──────────────────
  // Internal scratchpad shown on the per-client info page. A note with
  // remind_at set is a reminder; due reminders surface in the re-bill alert
  // panel. Distinct from the closer/setter `notes` table (different audience).
  await db.execute(`
    CREATE TABLE IF NOT EXISTS client_notes (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      author_id   TEXT,
      author_name TEXT,
      body        TEXT NOT NULL DEFAULT '',
      remind_at   TEXT,
      done        INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_client_notes_user ON client_notes(user_id, updated_at)`);
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_client_notes_remind ON client_notes(remind_at)`);
  } catch {
    // indexes may already exist
  }

  // ── Client re-bill invoices (sent-invoice lifecycle, per cycle) ────────
  // One row per re-bill invoice sent from the Billing tab. Bridges the
  // dashboard's "I sent this" with the Payout DB's "money landed" so a client
  // can carry a transient `invoice_sent` status between the two events
  // (otherwise they'd stay 'overdue' until the payment row appears).
  //
  //   cycle_anchor = the schedule.nextRebillAt at send time — which billing
  //     period this invoice is paying for. Used to match against payouts and
  //     decide when the invoice has been recognised.
  //   status       = sent → paid (auto-promoted when a payout for the cycle's
  //                   month-or-later lands after sent_at), unpaid (admin marks
  //                   the period as gone unpaid — historical only; does NOT
  //                   advance the schedule), superseded (a fresh invoice was
  //                   sent for the same client while this one was still sent).
  //   payout_document_id = id from payout_documents (best-effort link; the
  //                   doc save is already non-fatal in the send route).
  //
  // FK CASCADE on user_id so deleting a client cleans this up. Strictly
  // additive — no other tables touched.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS client_rebill_invoices (
      id                       TEXT PRIMARY KEY,
      user_id                  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      invoice_number           TEXT NOT NULL,
      payout_document_id       TEXT,
      cycle_anchor             TEXT NOT NULL,
      amount_cents             INTEGER NOT NULL DEFAULT 0,
      recipient_email          TEXT,
      sent_at                  TEXT NOT NULL DEFAULT (datetime('now')),
      sent_by_admin_id         TEXT,
      status                   TEXT NOT NULL DEFAULT 'sent',
      paid_at                  TEXT,
      paid_payout_month        INTEGER,
      paid_payout_year         INTEGER,
      marked_unpaid_at         TEXT,
      marked_unpaid_by_admin_id TEXT,
      marked_unpaid_reason     TEXT,
      paid_source              TEXT,
      paid_payout_id           TEXT,
      paid_by_admin_id         TEXT,
      manual_note              TEXT,
      reconcile_locked         INTEGER NOT NULL DEFAULT 0,
      cc_emails                TEXT,
      style_profile_id         TEXT,
      created_at               TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_client_rebill_invoices_user_status ON client_rebill_invoices(user_id, status, sent_at)`
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_client_rebill_invoices_status_sent ON client_rebill_invoices(status, sent_at)`
    );
  } catch {
    // indexes may already exist
  }

  // ── Client roster profile (Client Directory roster columns) ─────────────
  // One row per client, created lazily on first edit — absence means defaults
  // (book 'agency', ads running, no chips), mirroring client_billing. The
  // JSON-array columns are TEXT parsed defensively (see lib/clientProfile.ts).
  // book: 'agency' (default — billing statuses computed by the re-bill engine
  // as before) | 'pepads' (separate book; billing status + next re-bill are
  // maintained MANUALLY via manual_billing / manual_next_rebill and the client
  // is excluded from computed re-bill alerts). FK CASCADE declared but
  // deleteUser() also cleans explicitly (libSQL cascade not guaranteed).
  // Strictly additive.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS client_profile (
      user_id            TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      book               TEXT NOT NULL DEFAULT 'agency',
      website            TEXT,
      is_top             INTEGER NOT NULL DEFAULT 0,
      ads_running        INTEGER NOT NULL DEFAULT 1,
      tiktok_ads_running INTEGER NOT NULL DEFAULT 0,
      ad_platforms       TEXT,
      stages             TEXT,
      health             TEXT,
      services           TEXT,
      perf_fee           TEXT,
      rev_threshold      TEXT,
      manual_billing     TEXT,
      manual_next_rebill TEXT,
      manual_mrr_cents   INTEGER,
      manual_ltv_cents   INTEGER,
      roster_notes       TEXT,
      created_at         TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Client team assignments (roster Lead / Media Buyer / CSM columns) ───
  // Links a client (users row) to people from the admins table. role is
  // 'media_buyer' | 'lead' | 'csm'. Multi-assign allowed; replace-set writes go
  // through db.batch (atomic). Cleaned explicitly on user AND admin delete
  // (libSQL cascade not guaranteed); the reader also LEFT JOINs admins and
  // drops orphans. Strictly additive.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS client_team (
      id          TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      admin_id    TEXT NOT NULL,
      role        TEXT NOT NULL,
      assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
      assigned_by TEXT,
      UNIQUE(user_id, admin_id, role)
    )
  `);
  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_client_team_user ON client_team(user_id)`
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_client_team_admin ON client_team(admin_id)`
    );
  } catch {
    // indexes may already exist
  }

  // ── Welcome Kit (single global, builder-editable client onboarding doc) ──
  // One row (id = 'default') holding the whole kit as a JSON `doc` blob — hero,
  // sections, blocks, CTA. Absence means "use the in-code default kit". The
  // client portal renders this; `share_enabled` gates the public /welcome-kit
  // page. Content is a structured block model (see lib/welcomeKit.ts), kept as
  // JSON rather than normalized tables because it's one document edited as a
  // whole. Strictly additive.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS welcome_kit (
      id              TEXT PRIMARY KEY,
      doc             TEXT NOT NULL,
      share_enabled   INTEGER NOT NULL DEFAULT 0,
      pdf_data        BLOB,
      pdf_name        TEXT,
      pdf_size        INTEGER,
      pdf_uploaded_at TEXT,
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_by      TEXT
    )
  `);

  // ── SOP Builder (Standard Operating Procedures) ──────────────────
  // Admin-authored SOPs for Sales / Media Buyer / other departments.
  // Unlike the singleton welcome_kit, this is MANY documents. `doc` is the
  // block model (see lib/sop.ts), kept as JSON — each SOP is edited as a
  // whole. PDF export is rendered on demand (browser print), not stored.
  // Strictly additive.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS sops (
      id              TEXT PRIMARY KEY,
      title           TEXT NOT NULL,
      description     TEXT,
      folder          TEXT NOT NULL DEFAULT 'General',
      tags            TEXT NOT NULL DEFAULT '[]',
      doc             TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'draft',
      created_by      TEXT,
      updated_by      TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  try {
    await db.execute(`CREATE INDEX IF NOT EXISTS idx_sops_folder ON sops(folder)`);
  } catch (err) {
    console.warn("[migrate] Could not create idx_sops_folder:", err);
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS sop_folders (
      name       TEXT PRIMARY KEY,
      color      TEXT,
      icon       TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Ad Accounts (optional client purchase: monthly retainer + ad-spend fee) ──
  // One row = one agency ad account, optionally linked to one client
  // (user_id nullable → an unattached account can still be invoiced freely).
  // The per-assignment ad-spend fee (basis points, 200–700 in 50 steps =
  // 2–7% in 0.5% steps) and monthly retainer (cents) live on the row. Mirrors
  // the client_accounts one-to-many shape but with billing fields. user_id FK
  // is ON DELETE SET NULL — libSQL cascade isn't guaranteed, so deleteUser()
  // also explicitly nulls it (keeps the account, just unattaches it).
  await db.execute(`
    CREATE TABLE IF NOT EXISTS ad_accounts (
      id                     TEXT PRIMARY KEY,
      user_id                TEXT REFERENCES users(id) ON DELETE SET NULL,
      account_name           TEXT NOT NULL,
      vendor                 TEXT,
      platform               TEXT,
      ad_spend_fee_bps       INTEGER NOT NULL DEFAULT 350,
      monthly_retainer_cents INTEGER NOT NULL DEFAULT 0,
      status                 TEXT NOT NULL DEFAULT 'active',
      notes                  TEXT,
      billing_paused         INTEGER NOT NULL DEFAULT 0,
      billing_day            INTEGER,
      lead_days              INTEGER NOT NULL DEFAULT 5,
      extend_until           TEXT,
      last_billed_override   TEXT,
      workspace              TEXT NOT NULL DEFAULT 'main',
      created_at             TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_ad_accounts_user ON ad_accounts(user_id, status)`
    );
  } catch {
    // index may already exist
  }

  // ── Ad-account invoices (send + payout reconciliation) ────────────────────
  // Mirrors client_rebill_invoices: when an ad-account invoice is sent we file
  // a tracking row, then auto-promote sent → paid on read once a payout for the
  // matching brand flagged as an "Ad Account" in the Sales Rep column lands
  // (see lib/adAccountInvoices.ts). ad_account_id is nullable so a free invoice
  // (no account attached) can still be recorded; user_id/brand are snapshots of
  // the attached client at send time, used to match the payout.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS ad_account_invoices (
      id                        TEXT PRIMARY KEY,
      ad_account_id             TEXT,
      user_id                   TEXT,
      brand                     TEXT,
      invoice_number            TEXT NOT NULL,
      invoice_type              TEXT NOT NULL DEFAULT 'retainer',
      payout_document_id        TEXT,
      cycle_anchor              TEXT NOT NULL,
      amount_cents              INTEGER NOT NULL DEFAULT 0,
      spend_cents               INTEGER,
      fee_bps                   INTEGER,
      recipient_email           TEXT,
      sent_at                   TEXT NOT NULL DEFAULT (datetime('now')),
      sent_by_admin_id          TEXT,
      status                    TEXT NOT NULL DEFAULT 'sent',
      paid_at                   TEXT,
      paid_payout_month         INTEGER,
      paid_payout_year          INTEGER,
      marked_unpaid_at          TEXT,
      marked_unpaid_by_admin_id TEXT,
      marked_unpaid_reason      TEXT,
      paid_source               TEXT,
      paid_payout_id            TEXT,
      paid_by_admin_id          TEXT,
      manual_note               TEXT,
      reconcile_locked          INTEGER NOT NULL DEFAULT 0,
      cc_emails                 TEXT,
      style_profile_id          TEXT,
      created_at                TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at                TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try {
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_ad_account_invoices_acct_status ON ad_account_invoices(ad_account_id, status, sent_at)`
    );
    await db.execute(
      `CREATE INDEX IF NOT EXISTS idx_ad_account_invoices_status_sent ON ad_account_invoices(status, sent_at)`
    );
  } catch {
    // indexes may already exist
  }

  // One-time cleanup: the built-in /Agency_Collective_Welcome_Kit.pdf was
  // removed in favour of admin-uploaded PDFs. Scrub the dead link from any kit
  // that was already saved with it (precise JSON key/value replace, idempotent)
  // so no client is left with a 404 "Download PDF" link.
  try {
    await db.execute(
      `UPDATE welcome_kit
         SET doc = REPLACE(doc, '"pdfUrl":"/Agency_Collective_Welcome_Kit.pdf"', '"pdfUrl":""')
       WHERE doc LIKE '%/Agency_Collective_Welcome_Kit.pdf%'`
    );
  } catch (err) {
    console.warn("[migrate] welcome_kit pdfUrl cleanup skipped:", err);
  }

  // ── Best-effort backfill: link existing clients to a Payout-DB brand ────
  // Fills NULLs only (idempotent, never clobbers an admin-set value). Uses a
  // crude compacted-name match in SQL (brand contains the client's name);
  // the robust normaliser re-matches at read time, and admins can correct the
  // mapping in client Settings. Additive UPDATEs on existing rows.
  try {
    await db.execute(`
      UPDATE users SET joined_at = (
        SELECT MIN(p.date_joined) FROM payouts p
        WHERE p.date_joined IS NOT NULL AND p.date_joined != ''
          AND LENGTH(REPLACE(LOWER(users.display_name), ' ', '')) >= 4
          AND REPLACE(LOWER(p.brand_name), ' ', '') LIKE
              '%' || REPLACE(LOWER(users.display_name), ' ', '') || '%'
      )
      WHERE joined_at IS NULL
    `);
    await db.execute(`
      UPDATE users SET payout_brand = (
        SELECT p.brand_name FROM payouts p
        WHERE LENGTH(REPLACE(LOWER(users.display_name), ' ', '')) >= 4
          AND REPLACE(LOWER(p.brand_name), ' ', '') LIKE
              '%' || REPLACE(LOWER(users.display_name), ' ', '') || '%'
        ORDER BY p.created_at DESC LIMIT 1
      )
      WHERE payout_brand IS NULL
    `);
  } catch (err) {
    console.error("[migrate] client↔payout backfill failed (non-fatal):", err);
  }

  // ── Schema-version sentinel ───────────────────────────────────────────
  // Stamped at the very end so a partial migration (process killed mid-run)
  // doesn't get marked complete — the next cold start re-runs the body.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      id      INTEGER PRIMARY KEY,
      version TEXT NOT NULL
    )
  `);
  await db.execute({
    sql: "INSERT OR REPLACE INTO schema_meta (id, version) VALUES (1, ?)",
    args: [SCHEMA_VERSION],
  });

  console.log("[migrate] Database migration complete");
}
