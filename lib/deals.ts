import { getDb, ensureMigrated } from "./db";
import type { Row } from "@libsql/client";
import { isSetterTier, type SetterTier } from "./appointments";
import { businessTodayYmd } from "./businessTime";
import type { DealDayRow } from "./metricSeries";

export type DealStatus = "closed" | "not_closed" | "pending_signature" | "rescheduled" | "follow_up";

export type ShowStatus = "showed" | "no_show" | null;

export interface DealRecord {
  id: string;
  closerId: string;
  setterId: string | null;
  clientName: string;
  clientUserId: string | null;
  clientEmail: string | null;
  dealValue: number; // cents
  serviceCategory: string | null;
  industry: string | null;
  closingDate: string | null;
  status: DealStatus;
  showStatus: ShowStatus;
  notes: string | null;
  googleEventId: string | null;
  paymentType: string;
  brandName: string | null;
  website: string | null;
  paidStatus: "paid" | "unpaid";
  additionalCcEmails: string[];
  /** Snapshot of `appointment.setter_tier` taken when the deal was created
   *  or when the setter changed their tier. Admin can override on the deal
   *  level for §3.4 disputes — see updateDeal. Null = no setter credit. */
  setterTier: SetterTier | null;
  /** Admin-set flag (§3.8): caps total commission at $500 for this deal. */
  noRetainer: boolean;
  /** Admin pinned setter attribution (§3.4). When true,
   *  reassignDealsForEvent leaves setter_id/setter_tier untouched. */
  setterOverride: boolean;
  /** Admin who entered the deal from the Deal queue (POST /api/admin/deals);
   *  null for closer-portal, draft-approval and API deals. */
  createdByAdminId?: string | null;
  /** The closer who submitted the deal, set the first time the payout Sales
   *  Rep moved it to another closer (lib/dealCloserReassign.ts); null = never
   *  moved. Equal to closerId when it was moved back. */
  originalCloserId?: string | null;
  closerReassignedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

function parseCcEmails(raw: unknown): string[] {
  if (raw == null) return [];
  try {
    const parsed = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  } catch {
    return [];
  }
}

const CC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_CC_EMAILS = 10;

export function sanitizeCcEmails(input: unknown): string[] {
  const raw: unknown[] = Array.isArray(input)
    ? input
    : typeof input === "string" && input.length > 0
      ? (() => { try { const p = JSON.parse(input); return Array.isArray(p) ? p : [input]; } catch { return [input]; } })()
      : [];
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim().toLowerCase();
    if (!trimmed || trimmed.length > 254) continue;
    if (!CC_EMAIL_REGEX.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleaned.push(trimmed);
    if (cleaned.length >= MAX_CC_EMAILS) break;
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

function rowToDeal(row: Row): DealRecord {
  const tierRaw = row.setter_tier != null ? String(row.setter_tier) : null;
  return {
    id: String(row.id),
    closerId: String(row.closer_id),
    setterId: row.setter_id != null ? String(row.setter_id) : null,
    clientName: String(row.client_name),
    clientUserId: row.client_user_id != null ? String(row.client_user_id) : null,
    clientEmail: row.client_email != null ? String(row.client_email) : null,
    dealValue: Number(row.deal_value ?? 0),
    serviceCategory: row.service_category != null ? String(row.service_category) : null,
    industry: row.industry != null ? String(row.industry) : null,
    closingDate: row.closing_date != null ? String(row.closing_date) : null,
    status: (String(row.status || "follow_up") as DealStatus),
    showStatus: row.show_status != null ? (String(row.show_status) as "showed" | "no_show") : null,
    notes: row.notes != null ? String(row.notes) : null,
    googleEventId: row.google_event_id != null ? String(row.google_event_id) : null,
    paymentType: String(row.payment_type ?? "local"),
    brandName: row.brand_name != null ? String(row.brand_name) : null,
    website: row.website != null ? String(row.website) : null,
    paidStatus: (String(row.paid_status ?? "unpaid")) as "paid" | "unpaid",
    additionalCcEmails: parseCcEmails(row.additional_cc_emails),
    setterTier: isSetterTier(tierRaw) ? tierRaw : null,
    noRetainer: Number(row.no_retainer ?? 0) === 1,
    setterOverride: Number(row.setter_override ?? 0) === 1,
    createdByAdminId: row.created_by_admin_id != null ? String(row.created_by_admin_id) : null,
    originalCloserId: row.original_closer_id != null ? String(row.original_closer_id) : null,
    closerReassignedAt: row.closer_reassigned_at != null ? String(row.closer_reassigned_at) : null,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

/**
 * `since` / `until` are YYYY-MM-DD boundaries applied to a deal's effective
 * date: `closing_date` when set, else the `created_at` day. Both bounds are
 * optional so the default call (`readDeals()`) still returns everything —
 * admin surfaces use the window for progressive loading.
 */
export async function readDeals(
  options: { since?: string; until?: string; status?: DealStatus; limit?: number } = {}
): Promise<DealRecord[]> {
  await ensureMigrated();
  const db = getDb();
  const clauses: string[] = [];
  const args: string[] = [];
  if (options.since) {
    clauses.push("COALESCE(closing_date, SUBSTR(created_at, 1, 10)) >= ?");
    args.push(options.since);
  }
  if (options.until) {
    clauses.push("COALESCE(closing_date, SUBSTR(created_at, 1, 10)) <= ?");
    args.push(options.until);
  }
  if (options.status) {
    clauses.push("status = ?");
    args.push(options.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit =
    options.limit && Number.isInteger(options.limit) && options.limit > 0
      ? ` LIMIT ${options.limit}`
      : "";
  const result = await db.execute({
    sql: `SELECT * FROM deals ${where} ORDER BY created_at DESC${limit}`,
    args,
  });
  return result.rows.map(rowToDeal);
}

/** The given deals, newest first (at most 500 — the status lookups' cap). */
export async function readDealsByIds(ids: string[]): Promise<DealRecord[]> {
  if (ids.length === 0) return [];
  const capped = ids.slice(0, 500);
  await ensureMigrated();
  const result = await getDb().execute({
    sql: `SELECT * FROM deals WHERE id IN (${capped.map(() => "?").join(",")}) ORDER BY created_at DESC`,
    args: capped,
  });
  return result.rows.map(rowToDeal);
}

/**
 * Bounded so the polled closer dashboard/deals list doesn't re-download an
 * ever-growing full history every refetch. 500 covers the visible tables;
 * lifetime numbers come from getCloserDealStats aggregates, not this list.
 */
export async function readDealsByCloser(closerId: string, limit = 500): Promise<DealRecord[]> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    // Ordered by the date the lists display (closing date, else added day) —
    // a deal entered early but closed later (or moved in from another
    // closer) otherwise sinks below everything added after it.
    sql: `SELECT * FROM deals WHERE closer_id = ?
          ORDER BY COALESCE(closing_date, SUBSTR(created_at, 1, 10)) DESC, created_at DESC
          LIMIT ${Math.max(1, Math.floor(limit))}`,
    args: [closerId],
  });
  return result.rows.map(rowToDeal);
}

/** Duplicate guard for event-linked deal creation (served by
 *  idx_deals_google_event). */
export async function findDealByCloserAndEvent(
  closerId: string,
  googleEventId: string
): Promise<DealRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    sql: "SELECT * FROM deals WHERE google_event_id = ? AND closer_id = ? LIMIT 1",
    args: [googleEventId, closerId],
  });
  return result.rows[0] ? rowToDeal(result.rows[0]) : null;
}

export async function findDeal(id: string): Promise<DealRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    sql: "SELECT * FROM deals WHERE id = ?",
    args: [id],
  });
  return result.rows[0] ? rowToDeal(result.rows[0]) : null;
}

/** Column list + values for inserting a deal — shared by insertDeal and the
 *  draft approval's atomic claim-and-insert batch (lib/dealDrafts.ts). */
export function dealInsertParts(deal: DealRecord): { columns: string; args: (string | number | null)[] } {
  const parts = {
    columns:
      "id, closer_id, setter_id, client_name, client_user_id, client_email, deal_value, service_category, industry, closing_date, status, show_status, notes, google_event_id, payment_type, brand_name, website, paid_status, additional_cc_emails, setter_tier, no_retainer, setter_override",
    args: [
      deal.id,
      deal.closerId,
      deal.setterId,
      deal.clientName,
      deal.clientUserId,
      deal.clientEmail,
      deal.dealValue,
      deal.serviceCategory,
      deal.industry,
      // Same backfill as updateDeal: a deal born closed must carry a closing
      // date or month-scoped revenue misses it.
      deal.closingDate ?? (deal.status === "closed" ? businessTodayYmd() : null),
      deal.status,
      deal.showStatus,
      deal.notes,
      deal.googleEventId,
      deal.paymentType ?? "local",
      deal.brandName,
      deal.website,
      deal.paidStatus ?? "unpaid",
      deal.additionalCcEmails && deal.additionalCcEmails.length > 0 ? JSON.stringify(deal.additionalCcEmails) : null,
      deal.setterTier,
      deal.noRetainer ? 1 : 0,
      // A deliberately chosen setter is pinned so a later calendar claim on
      // the event (reassignDealsForEvent) doesn't overwrite it.
      deal.setterOverride ? 1 : 0,
    ] as (string | number | null)[],
  };
  // Emitted only for admin-entered deals, so every other insert path keeps
  // working even before the column self-heals (lib/db.ts).
  if (deal.createdByAdminId) {
    parts.columns += ", created_by_admin_id";
    parts.args.push(deal.createdByAdminId);
  }
  return parts;
}

export async function insertDeal(deal: DealRecord): Promise<void> {
  await ensureMigrated();
  const db = getDb();
  const { columns, args } = dealInsertParts(deal);
  await db.execute({
    sql: `INSERT INTO deals (${columns}) VALUES (${args.map(() => "?").join(", ")})`,
    args,
  });
}

export async function updateDeal(
  id: string,
  changes: Partial<Omit<DealRecord, "id">>
): Promise<void> {
  const fields: string[] = [];
  const args: (string | number | null)[] = [];

  if (changes.clientName !== undefined) {
    fields.push("client_name = ?");
    args.push(changes.clientName);
  }
  if (changes.clientUserId !== undefined) {
    fields.push("client_user_id = ?");
    args.push(changes.clientUserId);
  }
  if (changes.dealValue !== undefined) {
    fields.push("deal_value = ?");
    args.push(changes.dealValue);
  }
  if (changes.serviceCategory !== undefined) {
    fields.push("service_category = ?");
    args.push(changes.serviceCategory);
  }
  if (changes.industry !== undefined) {
    fields.push("industry = ?");
    args.push(changes.industry);
  }
  if (changes.showStatus !== undefined) {
    fields.push("show_status = ?");
    args.push(changes.showStatus);
  }
  // A deal saved as closed must end up WITH a closing date: without one it
  // buckets by its created_at day (possibly a prior month), so month-scoped
  // revenue and the quota bar would miss it. The edit forms re-send every
  // field, so an empty date arrives as an explicit null — treated like "not
  // provided": keep the stored date, else backfill the business-timezone
  // today. A real date always wins.
  const closingWithoutDate = changes.status === "closed" && !changes.closingDate;
  if (changes.closingDate !== undefined && !closingWithoutDate) {
    fields.push("closing_date = ?");
    args.push(changes.closingDate);
  }
  if (changes.status !== undefined) {
    fields.push("status = ?");
    args.push(changes.status);
    if (closingWithoutDate) {
      fields.push("closing_date = COALESCE(closing_date, ?)");
      args.push(businessTodayYmd());
    }
  }
  if (changes.notes !== undefined) {
    fields.push("notes = ?");
    args.push(changes.notes);
  }
  if (changes.googleEventId !== undefined) {
    fields.push("google_event_id = ?");
    args.push(changes.googleEventId);
  }
  if (changes.clientEmail !== undefined) {
    fields.push("client_email = ?");
    args.push(changes.clientEmail);
  }
  if (changes.paymentType !== undefined) {
    fields.push("payment_type = ?");
    args.push(changes.paymentType);
  }
  if (changes.brandName !== undefined) {
    fields.push("brand_name = ?");
    args.push(changes.brandName);
  }
  if (changes.website !== undefined) {
    fields.push("website = ?");
    args.push(changes.website);
  }
  if (changes.paidStatus !== undefined) {
    fields.push("paid_status = ?");
    args.push(changes.paidStatus);
  }
  if (changes.additionalCcEmails !== undefined) {
    fields.push("additional_cc_emails = ?");
    args.push(changes.additionalCcEmails.length > 0 ? JSON.stringify(changes.additionalCcEmails) : null);
  }
  if (changes.setterId !== undefined) {
    fields.push("setter_id = ?");
    args.push(changes.setterId);
  }
  if (changes.setterTier !== undefined) {
    fields.push("setter_tier = ?");
    args.push(changes.setterTier);
  }
  if (changes.noRetainer !== undefined) {
    fields.push("no_retainer = ?");
    args.push(changes.noRetainer ? 1 : 0);
  }
  if (changes.setterOverride !== undefined) {
    fields.push("setter_override = ?");
    args.push(changes.setterOverride ? 1 : 0);
  }

  if (fields.length === 0) return;

  fields.push("updated_at = datetime('now')");
  args.push(id);

  await ensureMigrated();
  const db = getDb();
  await db.execute({
    sql: `UPDATE deals SET ${fields.join(", ")} WHERE id = ?`,
    args,
  });
}

export async function deleteDeal(id: string): Promise<boolean> {
  await ensureMigrated();
  const db = getDb();
  // Delete linked invoices and contracts first (libSQL FK cascade isn't
  // guaranteed to fire — clean every satellite table explicitly)
  await db.execute({ sql: "DELETE FROM deal_invoices WHERE deal_id = ?", args: [id] });
  await db.execute({ sql: "DELETE FROM deal_additional_invoices WHERE deal_id = ?", args: [id] });
  await db.execute({ sql: "DELETE FROM deal_contracts WHERE deal_id = ?", args: [id] });
  await db.execute({ sql: "DELETE FROM deal_additional_contracts WHERE deal_id = ?", args: [id] });
  await db.execute({ sql: "DELETE FROM deal_agent_preps WHERE deal_id = ?", args: [id] });
  await db.execute({ sql: "DELETE FROM deal_prep_exemplars WHERE deal_id = ?", args: [id] });
  // Best-effort: these deletes are not one transaction, so a failure here
  // (e.g. the table not created yet on a long-running dev server) must not
  // stop before the deal row itself goes.
  await db.execute({ sql: "DELETE FROM deal_ghl_sync WHERE deal_id = ?", args: [id] }).catch(() => {});
  const result = await db.execute({
    sql: "DELETE FROM deals WHERE id = ?",
    args: [id],
  });
  return (result.rowsAffected ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Aggregate helpers
// ---------------------------------------------------------------------------

/**
 * Bucket of metrics scoped to either lifetime or a specific time window.
 * `paidRevenue` follows Phase-1 semantics: a closed deal counts toward
 * paid revenue when its `closing_date` falls inside the window AND its
 * `paid_status` is "paid". A future `paid_at` column would let us key on
 * payment timestamp instead.
 */
export interface DealMetricBucket {
  /** Revenue from deals marked closed in this window (any payment status). */
  closedRevenue: number;
  /** Cash collected — sum of any visible-status deal (closed OR
   *  pending_signature) that's been marked paid. A client can pay before
   *  signing, so pending_signature paid deals count too. */
  paidRevenue: number;
  /** Subset of closedRevenue where paid_status is 'unpaid' (or NULL). */
  outstandingRevenue: number;
  /** Sum of pending_signature deal values — pipeline awaiting paperwork. */
  pendingPipeline: number;
  /** Count of closed deals in this window. */
  closedCount: number;
  /** Count of pending_signature deals in this window. */
  pendingCount: number;
  /** Count of in-flight deals (rescheduled / follow_up / not_closed) in
   *  this window. Not exposed as individual rows in the admin queue, but
   *  aggregated here so the team Close Rate has a true denominator. */
  inFlightCount: number;
  /** Average closed deal_value in this window. 0 when no closed deals. */
  avgClosedValue: number;
  /** Attendance counts in this window (independent of deal status). */
  showCount: number;
  noShowCount: number;
  /** Percentage with one decimal: showCount / (showCount + noShowCount). */
  showRate: number;
}

export interface CloserDealStats {
  /** Lifetime totals — never narrowed by time frame. Closer's "career" view. */
  lifetime: DealMetricBucket;
  /** Time-frame-scoped bucket. Equals lifetime when no since/until passed. */
  window: DealMetricBucket;
  /** Same-length period immediately before the window — for Δ-vs-previous
   *  chips. Null when no window is set (lifetime has no "previous"). */
  previous: DealMetricBucket | null;
}

export async function getCloserDealStats(
  closerId: string,
  opts: {
    /** Inclusive YYYY-MM-DD start of the window. Omit for lifetime-only. */
    since?: string;
    /** Inclusive YYYY-MM-DD end of the window. Omit for lifetime-only. */
    until?: string;
  } = {}
): Promise<CloserDealStats> {
  await ensureMigrated();
  const db = getDb();
  if (!(opts.since && opts.until)) {
    const lifetime = await aggregateBucket(db, { closerId });
    return { lifetime, window: lifetime, previous: null };
  }
  // All three buckets are independent scans — one parallel wave, not three
  // serial Turso round-trips (this endpoint is polled every 120s per closer).
  const prev = previousWindowBounds(opts.since, opts.until);
  const [lifetime, window, previous] = await Promise.all([
    aggregateBucket(db, { closerId }),
    aggregateBucket(db, { closerId, since: opts.since, until: opts.until }),
    prev ? aggregateBucket(db, { closerId, since: prev.since, until: prev.until }) : null,
  ]);
  return { lifetime, window, previous };
}

/**
 * The comparison window immediately before [since, until].
 *
 * Whole-calendar-month windows (since = 1st, until = last day of a month —
 * the "Last month" preset, or any full quarter/year range) compare against
 * the same number of whole months immediately before, so June's baseline is
 * all of May — not a same-length window that drops May 1.
 *
 * Everything else (today / week / month-to-date / last-30 / custom) shifts
 * back by its own span. Pure UTC string math so server and client agree.
 * Returns null on unparseable bounds.
 */
export function previousWindowBounds(
  since: string,
  until: string
): { since: string; until: string } | null {
  const dayMs = 24 * 60 * 60 * 1000;
  const sinceMs = Date.parse(`${since}T00:00:00Z`);
  const untilMs = Date.parse(`${until}T00:00:00Z`);
  if (Number.isNaN(sinceMs) || Number.isNaN(untilMs) || untilMs < sinceMs) return null;

  const sinceD = new Date(sinceMs);
  const untilD = new Date(untilMs);
  const isMonthStart = sinceD.getUTCDate() === 1;
  // `until` is a month end iff the next day is the 1st.
  const isMonthEnd = new Date(untilMs + dayMs).getUTCDate() === 1;
  if (isMonthStart && isMonthEnd) {
    const monthsSpan =
      untilD.getUTCFullYear() * 12 +
      untilD.getUTCMonth() -
      (sinceD.getUTCFullYear() * 12 + sinceD.getUTCMonth()) +
      1;
    const prevStart = new Date(
      Date.UTC(sinceD.getUTCFullYear(), sinceD.getUTCMonth() - monthsSpan, 1)
    );
    return {
      since: prevStart.toISOString().slice(0, 10),
      until: new Date(sinceMs - dayMs).toISOString().slice(0, 10),
    };
  }

  const spanDays = Math.round((untilMs - sinceMs) / dayMs) + 1;
  const prevUntilMs = sinceMs - dayMs;
  const prevSinceMs = prevUntilMs - (spanDays - 1) * dayMs;
  return {
    since: new Date(prevSinceMs).toISOString().slice(0, 10),
    until: new Date(prevUntilMs).toISOString().slice(0, 10),
  };
}

export { computeCloseRate } from "./closeRate";

/**
 * Current-calendar-month bucket for one closer, in the BUSINESS timezone
 * (lib/businessTime.ts) — the server's UTC clock would flip the quota bar to
 * a new month a day early every evening PT, disagreeing with the "This
 * month" cards computed from the browser's local date. Powers the quota
 * progress bar, which must track the calendar month regardless of the
 * dashboard's selected time frame.
 */
export async function getCloserMonthToDate(closerId: string): Promise<DealMetricBucket> {
  await ensureMigrated();
  const db = getDb();
  const today = businessTodayYmd();
  const since = `${today.slice(0, 7)}-01`;
  return aggregateBucket(db, { closerId, since, until: today });
}

/** Minimal deal shape for the Performance Trends chart. */
export interface ChartDeal {
  dealValue: number;
  status: string;
  paidStatus: string;
  createdAt: string;
  closingDate: string | null;
}

/**
 * Complete chart feed for the closer's Performance Trends graph: every
 * closed/pending deal dated in the trailing ~12 months, five small columns.
 * Exists because `readDealsByCloser` caps at the 500 newest rows — enough
 * for the deals table, but a high-volume closer's 12-month chart would
 * silently undercount its oldest buckets from that list.
 * Window matches the chart's bucketing (and aggregateBucket): a deal's
 * metric date is `closing_date` when set, else the `created_at` day — a
 * created_at-only window dropped deals closed inside the window but added
 * before it, and vice versa.
 */
export async function getCloserChartDeals(closerId: string): Promise<ChartDeal[]> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    sql: `SELECT deal_value, status, paid_status, created_at, closing_date
          FROM deals
          WHERE closer_id = ?
            AND status IN ('closed', 'pending_signature')
            AND COALESCE(closing_date, substr(created_at,1,10)) >= date('now', '-370 days')
          ORDER BY created_at ASC`,
    args: [closerId],
  });
  return result.rows.map((row) => ({
    dealValue: Number(row.deal_value ?? 0),
    status: String(row.status),
    paidStatus: String(row.paid_status ?? "unpaid"),
    createdAt: String(row.created_at),
    closingDate: row.closing_date != null ? String(row.closing_date) : null,
  }));
}

async function aggregateBucket(
  db: ReturnType<typeof getDb>,
  args: { closerId?: string; since?: string; until?: string }
): Promise<DealMetricBucket> {
  // Window predicate uses COALESCE(closing_date, substr(created_at,1,10))
  // so deals without an explicit closing_date still bucket by their
  // creation day — matches the admin queue's existing date-window logic.
  const conditions: string[] = [];
  const values: (string | number)[] = [];
  if (args.closerId) {
    conditions.push("closer_id = ?");
    values.push(args.closerId);
  }
  if (args.since) {
    conditions.push("COALESCE(closing_date, substr(created_at,1,10)) >= ?");
    values.push(args.since);
  }
  if (args.until) {
    conditions.push("COALESCE(closing_date, substr(created_at,1,10)) <= ?");
    values.push(args.until);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const result = await db.execute({
    sql: `SELECT
            COALESCE(SUM(CASE WHEN status = 'closed' THEN deal_value ELSE 0 END), 0) AS closed_revenue,
            COALESCE(SUM(CASE WHEN status IN ('closed', 'pending_signature') AND paid_status = 'paid' THEN deal_value ELSE 0 END), 0) AS paid_revenue,
            COALESCE(SUM(CASE WHEN status = 'closed' AND IFNULL(paid_status, 'unpaid') = 'unpaid' THEN deal_value ELSE 0 END), 0) AS outstanding_revenue,
            COALESCE(SUM(CASE WHEN status = 'pending_signature' THEN deal_value ELSE 0 END), 0) AS pending_pipeline,
            COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS closed_count,
            COALESCE(SUM(CASE WHEN status = 'pending_signature' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('rescheduled', 'follow_up', 'not_closed') THEN 1 ELSE 0 END), 0) AS in_flight_count,
            COALESCE(AVG(CASE WHEN status = 'closed' THEN deal_value ELSE NULL END), 0) AS avg_closed_value,
            COALESCE(SUM(CASE WHEN show_status = 'showed' THEN 1 ELSE 0 END), 0) AS show_count,
            COALESCE(SUM(CASE WHEN show_status = 'no_show' THEN 1 ELSE 0 END), 0) AS no_show_count
          FROM deals ${where}`,
    args: values,
  });
  const row = result.rows[0];
  const showCount = Number(row?.show_count ?? 0);
  const noShowCount = Number(row?.no_show_count ?? 0);
  const tracked = showCount + noShowCount;
  return {
    closedRevenue: Number(row?.closed_revenue ?? 0),
    paidRevenue: Number(row?.paid_revenue ?? 0),
    outstandingRevenue: Number(row?.outstanding_revenue ?? 0),
    pendingPipeline: Number(row?.pending_pipeline ?? 0),
    closedCount: Number(row?.closed_count ?? 0),
    pendingCount: Number(row?.pending_count ?? 0),
    inFlightCount: Number(row?.in_flight_count ?? 0),
    avgClosedValue: Number(row?.avg_closed_value ?? 0),
    showCount,
    noShowCount,
    showRate: tracked > 0 ? Math.round((showCount / tracked) * 1000) / 10 : 0,
  };
}

export interface TeamStats {
  /** Lifetime team aggregates. */
  lifetime: DealMetricBucket;
  /** Time-frame bucket — equals lifetime when no since/until passed. */
  window: DealMetricBucket;
  /** Same-length period before the window (Δ chips). Null when no window. */
  previous: DealMetricBucket | null;
  /** Per-closer breakdown for the leaderboard, scoped to the time frame. */
  closerBreakdowns: Array<{
    closerId: string;
    displayName: string;
    avatarPath: string | null;
    commissionRate: number;
    revenue: number; // closed revenue
    paidRevenue: number;
    outstandingRevenue: number;
    closedCount: number;
    totalCount: number; // closed + pending
    /** rescheduled / follow_up / not_closed — the close-rate denominator's
     *  in-flight share, so the leaderboard rate matches the team card. */
    inFlightCount: number;
    showCount: number;
    noShowCount: number;
    showRate: number;
  }>;
}

export async function getTeamStats(
  opts: { since?: string; until?: string } = {}
): Promise<TeamStats> {
  await ensureMigrated();
  const db = getDb();

  // The three bucket scans are independent — one parallel wave, not three
  // serial Turso round-trips.
  const prevBounds =
    opts.since && opts.until ? previousWindowBounds(opts.since, opts.until) : null;
  const [lifetime, windowResult, previous] = await Promise.all([
    aggregateBucket(db, {}),
    opts.since && opts.until
      ? aggregateBucket(db, { since: opts.since, until: opts.until })
      : null,
    prevBounds
      ? aggregateBucket(db, { since: prevBounds.since, until: prevBounds.until })
      : null,
  ]);
  const window = windowResult ?? lifetime;

  // Per-closer breakdown scoped to the same window. closing_date is the
  // bucketing field so the leaderboard reflects the period the admin selected.
  const dateConditions: string[] = [];
  const dateValues: string[] = [];
  if (opts.since) {
    dateConditions.push("AND COALESCE(d.closing_date, substr(d.created_at,1,10)) >= ?");
    dateValues.push(opts.since);
  }
  if (opts.until) {
    dateConditions.push("AND COALESCE(d.closing_date, substr(d.created_at,1,10)) <= ?");
    dateValues.push(opts.until);
  }
  // Collapse predicates into a single SQL fragment. dateConditions only ever
  // contains literal templates ("AND COALESCE(...) >= ?"), no user input —
  // bound values flow through args.
  const dateClause = dateConditions.join(" ");

  const breakdowns = await db.execute({
    sql: `SELECT
            c.id AS closer_id,
            c.display_name,
            c.avatar_path,
            c.commission_rate,
            COALESCE(SUM(CASE WHEN d.status = 'closed' THEN d.deal_value ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN d.status IN ('closed', 'pending_signature') AND d.paid_status = 'paid' THEN d.deal_value ELSE 0 END), 0) AS paid_revenue,
            COALESCE(SUM(CASE WHEN d.status = 'closed' AND IFNULL(d.paid_status, 'unpaid') = 'unpaid' THEN d.deal_value ELSE 0 END), 0) AS outstanding_revenue,
            COALESCE(SUM(CASE WHEN d.status = 'closed' THEN 1 ELSE 0 END), 0) AS closed_count,
            COALESCE(SUM(CASE WHEN d.status IN ('closed', 'pending_signature') THEN 1 ELSE 0 END), 0) AS total_count,
            COALESCE(SUM(CASE WHEN d.status IN ('rescheduled', 'follow_up', 'not_closed') THEN 1 ELSE 0 END), 0) AS in_flight_count,
            COALESCE(SUM(CASE WHEN d.show_status = 'showed' THEN 1 ELSE 0 END), 0) AS show_count,
            COALESCE(SUM(CASE WHEN d.show_status = 'no_show' THEN 1 ELSE 0 END), 0) AS no_show_count
          FROM closers c
          LEFT JOIN deals d ON d.closer_id = c.id ${dateClause}
          WHERE c.status = 'active' AND c.role != 'setter' AND c.is_system = 0
          GROUP BY c.id
          ORDER BY revenue DESC`,
    args: dateValues,
  });

  return {
    lifetime,
    window,
    previous,
    closerBreakdowns: breakdowns.rows.map((row) => {
      const sc = Number(row.show_count ?? 0);
      const nsc = Number(row.no_show_count ?? 0);
      const tracked = sc + nsc;
      return {
        closerId: String(row.closer_id),
        displayName: String(row.display_name),
        avatarPath: row.avatar_path != null ? String(row.avatar_path) : null,
        commissionRate: Number(row.commission_rate ?? 0),
        revenue: Number(row.revenue ?? 0),
        paidRevenue: Number(row.paid_revenue ?? 0),
        outstandingRevenue: Number(row.outstanding_revenue ?? 0),
        closedCount: Number(row.closed_count ?? 0),
        totalCount: Number(row.total_count ?? 0),
        inFlightCount: Number(row.in_flight_count ?? 0),
        showCount: sc,
        noShowCount: nsc,
        showRate: tracked > 0 ? Math.round((sc / tracked) * 1000) / 10 : 0,
      };
    }),
  };
}

export interface TeamMonthlyTrendPoint {
  /** YYYY-MM bucket keyed by each deal's effective date (closing_date,
   *  falling back to created_at day — same basis as aggregateBucket). */
  month: string;
  closedRevenue: number;
  paidRevenue: number;
  closedCount: number;
}

/**
 * Team-wide monthly revenue series for the trend chart. Fixed last-N-months
 * regardless of the dashboard's selected window — the trend gives context,
 * the cards give the window. Months with no deals are filled with zeros so
 * the chart doesn't silently skip quiet months.
 */
export async function getTeamMonthlyTrend(months = 12): Promise<TeamMonthlyTrendPoint[]> {
  await ensureMigrated();
  const db = getDb();
  // Current month in the BUSINESS timezone — the UTC clock would start a new
  // (empty) trailing month a day early every evening PT.
  const [cy, cm] = businessTodayYmd().split("-").map(Number);
  const startIndex = cy * 12 + (cm - 1) - (months - 1);
  const start = new Date(Date.UTC(Math.floor(startIndex / 12), startIndex % 12, 1));
  const sinceMonth = start.toISOString().slice(0, 7);

  const result = await db.execute({
    sql: `SELECT
            substr(COALESCE(closing_date, substr(created_at,1,10)), 1, 7) AS month,
            COALESCE(SUM(CASE WHEN status = 'closed' THEN deal_value ELSE 0 END), 0) AS closed_revenue,
            COALESCE(SUM(CASE WHEN status IN ('closed', 'pending_signature') AND paid_status = 'paid' THEN deal_value ELSE 0 END), 0) AS paid_revenue,
            COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS closed_count
          FROM deals
          WHERE substr(COALESCE(closing_date, substr(created_at,1,10)), 1, 7) >= ?
          GROUP BY month
          ORDER BY month ASC`,
    args: [sinceMonth],
  });

  const byMonth = new Map(
    result.rows.map((row) => [
      String(row.month),
      {
        closedRevenue: Number(row.closed_revenue ?? 0),
        paidRevenue: Number(row.paid_revenue ?? 0),
        closedCount: Number(row.closed_count ?? 0),
      },
    ])
  );

  const series: TeamMonthlyTrendPoint[] = [];
  for (let i = 0; i < months; i++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
    const key = d.toISOString().slice(0, 7);
    const hit = byMonth.get(key);
    series.push({
      month: key,
      closedRevenue: hit?.closedRevenue ?? 0,
      paidRevenue: hit?.paidRevenue ?? 0,
      closedCount: hit?.closedCount ?? 0,
    });
  }
  return series;
}

/**
 * Per-day, per-closer deal sums for the Sales Overview card trend lines
 * (bucketed by lib/metricSeries.ts). Effective date and CASE definitions are
 * aggregateBucket's — keep them in lockstep, so the buckets of a window add
 * up to that window's card totals. `only` narrows to one closer's deals (the
 * closer dashboard) or the deals credited to one setter (setter dashboard —
 * the same sums and date basis as lib/setterStats' cards).
 */
export async function getDealDayRows(
  since: string,
  until: string,
  only: { closerId?: string; setterId?: string } = {}
): Promise<DealDayRow[]> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    sql: `SELECT
            COALESCE(closing_date, substr(created_at,1,10)) AS day,
            closer_id,
            COALESCE(SUM(CASE WHEN status = 'closed' THEN deal_value ELSE 0 END), 0) AS closed_revenue,
            COALESCE(SUM(CASE WHEN status IN ('closed', 'pending_signature') AND paid_status = 'paid' THEN deal_value ELSE 0 END), 0) AS paid_revenue,
            COALESCE(SUM(CASE WHEN status = 'closed' AND IFNULL(paid_status, 'unpaid') = 'unpaid' THEN deal_value ELSE 0 END), 0) AS outstanding_revenue,
            COALESCE(SUM(CASE WHEN status = 'pending_signature' THEN deal_value ELSE 0 END), 0) AS pending_pipeline,
            COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0) AS closed_count,
            COALESCE(SUM(CASE WHEN status = 'pending_signature' THEN 1 ELSE 0 END), 0) AS pending_count,
            COALESCE(SUM(CASE WHEN status IN ('rescheduled', 'follow_up', 'not_closed') THEN 1 ELSE 0 END), 0) AS in_flight_count
          FROM deals
          WHERE COALESCE(closing_date, substr(created_at,1,10)) >= ?
            AND COALESCE(closing_date, substr(created_at,1,10)) <= ?${
              only.closerId ? "\n            AND closer_id = ?" : ""
            }${only.setterId ? "\n            AND setter_id = ?" : ""}
          GROUP BY day, closer_id`,
    args: [
      since,
      until,
      ...(only.closerId ? [only.closerId] : []),
      ...(only.setterId ? [only.setterId] : []),
    ],
  });
  return result.rows.map((row) => ({
    day: String(row.day),
    closerId: String(row.closer_id),
    closedRevenue: Number(row.closed_revenue ?? 0),
    paidRevenue: Number(row.paid_revenue ?? 0),
    outstandingRevenue: Number(row.outstanding_revenue ?? 0),
    pendingPipeline: Number(row.pending_pipeline ?? 0),
    closedCount: Number(row.closed_count ?? 0),
    pendingCount: Number(row.pending_count ?? 0),
    inFlightCount: Number(row.in_flight_count ?? 0),
  }));
}
