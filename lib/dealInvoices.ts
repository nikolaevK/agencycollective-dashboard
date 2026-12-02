import { getDb, ensureMigrated } from "./db";
import type { Row } from "@libsql/client";
import type { InvoiceData } from "@/types/invoice";

export interface DealInvoiceRecord {
  id: string;
  dealId: string;
  invoiceNumber: string;
  invoiceData: InvoiceData;
  status: "draft" | "sent";
  clientEmail: string | null;
  sentAt: string | null;
  sentCount: number;
  hasPdf: boolean;
  createdBy: string | null;
  sentBy: string | null;
  createdAt: string;
  updatedAt: string;
}

function rowToInvoice(row: Row): DealInvoiceRecord {
  return {
    id: String(row.id),
    dealId: String(row.deal_id),
    invoiceNumber: String(row.invoice_number),
    invoiceData: (() => { try { return JSON.parse(String(row.invoice_data)) as InvoiceData; } catch { return {} as InvoiceData; } })(),
    status: String(row.status) as "draft" | "sent",
    clientEmail: row.client_email != null ? String(row.client_email) : null,
    sentAt: row.sent_at != null ? String(row.sent_at) : null,
    sentCount: Number(row.sent_count ?? 0),
    // Reads project a SQL `has_pdf` flag instead of the BLOB itself; keep the
    // pdf_data fallback for any read that still selects the raw column.
    hasPdf:
      row.has_pdf != null
        ? Number(row.has_pdf) === 1
        : row.pdf_data != null && row.pdf_data !== "",
    createdBy: row.created_by != null ? String(row.created_by) : null,
    sentBy: row.sent_by != null ? String(row.sent_by) : null,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

// Project everything EXCEPT pdf_data — SELECT * shipped the previously-sent
// PDF (up to 10 MB) over the wire just so rowToInvoice could check its
// presence. Same fix as findAdditionalInvoicesByDealId (lib/
// dealAdditionalInvoices.ts). LENGTH() reads only the record header, not the
// BLOB.
const INVOICE_COLS = `id, deal_id, invoice_number, invoice_data, status, client_email,
       sent_at, sent_count, created_by, sent_by, created_at, updated_at,
       (pdf_data IS NOT NULL AND LENGTH(pdf_data) > 0) AS has_pdf`;

export async function findDealInvoiceByDealId(dealId: string): Promise<DealInvoiceRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: `SELECT ${INVOICE_COLS} FROM deal_invoices WHERE deal_id = ?`, args: [dealId] });
  return result.rows[0] ? rowToInvoice(result.rows[0]) : null;
}

export async function findDealInvoice(id: string): Promise<DealInvoiceRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: `SELECT ${INVOICE_COLS} FROM deal_invoices WHERE id = ?`, args: [id] });
  return result.rows[0] ? rowToInvoice(result.rows[0]) : null;
}

/**
 * Metadata-only read for the send path. id, deal_id, invoice_number are
 * stored physically BEFORE invoice_data/pdf_data in the record, so this read
 * never walks the row's overflow pages nor ships the large payloads
 * (~1s/call observed for the full record vs one plain roundtrip for this).
 */
export interface DealInvoiceMeta {
  id: string;
  dealId: string;
  invoiceNumber: string;
}

export async function findDealInvoiceMeta(id: string): Promise<DealInvoiceMeta | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    sql: "SELECT id, deal_id, invoice_number FROM deal_invoices WHERE id = ?",
    args: [id],
  });
  const row = result.rows[0];
  if (!row) return null;
  return { id: String(row.id), dealId: String(row.deal_id), invoiceNumber: String(row.invoice_number) };
}

/**
 * A deal's primary invoice number + due date, for the lead's GHL contact
 * fields (lib/ghlDealSync.ts). The due date is pulled out of the JSON in SQL,
 * so the ~0.5 MB invoice payload never crosses the wire.
 */
export async function findDealInvoiceBrief(
  dealId: string
): Promise<{ invoiceNumber: string; dueDate: string | null } | null> {
  await ensureMigrated();
  const result = await getDb().execute({
    sql: `SELECT invoice_number, json_extract(invoice_data, '$.details.dueDate') AS due_date
            FROM deal_invoices WHERE deal_id = ?`,
    args: [dealId],
  });
  const row = result.rows[0];
  if (!row) return null;
  return {
    invoiceNumber: String(row.invoice_number),
    dueDate: row.due_date != null ? String(row.due_date) : null,
  };
}

export async function insertDealInvoice(record: {
  id: string;
  dealId: string;
  invoiceNumber: string;
  invoiceData: string; // JSON string
  status?: string;
  clientEmail?: string | null;
  createdBy?: string | null;
}): Promise<void> {
  await ensureMigrated();
  const db = getDb();
  await db.execute({
    sql: `INSERT INTO deal_invoices (id, deal_id, invoice_number, invoice_data, status, client_email, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      record.id,
      record.dealId,
      record.invoiceNumber,
      record.invoiceData,
      record.status ?? "draft",
      record.clientEmail ?? null,
      record.createdBy ?? null,
    ],
  });

}

export async function updateDealInvoice(
  id: string,
  changes: {
    invoiceData?: string;
    status?: string;
    clientEmail?: string | null;
    sentAt?: string | null;
    sentCount?: number;
    /** Atomic sent_count bump — avoids the read-modify-write race of sentCount. */
    incrementSentCount?: boolean;
    sentBy?: string | null;
    pdfData?: Buffer;
  }
): Promise<void> {
  const fields: string[] = [];
  const args: (string | number | Buffer | null)[] = [];

  if (changes.invoiceData !== undefined) { fields.push("invoice_data = ?"); args.push(changes.invoiceData); }
  if (changes.status !== undefined) { fields.push("status = ?"); args.push(changes.status); }
  if (changes.clientEmail !== undefined) { fields.push("client_email = ?"); args.push(changes.clientEmail); }
  if (changes.sentAt !== undefined) { fields.push("sent_at = ?"); args.push(changes.sentAt); }
  if (changes.sentCount !== undefined) { fields.push("sent_count = ?"); args.push(changes.sentCount); }
  if (changes.incrementSentCount) { fields.push("sent_count = COALESCE(sent_count, 0) + 1"); }
  if (changes.sentBy !== undefined) { fields.push("sent_by = ?"); args.push(changes.sentBy); }
  if (changes.pdfData !== undefined) { fields.push("pdf_data = ?"); args.push(changes.pdfData); }

  if (fields.length === 0) return;
  fields.push("updated_at = datetime('now')");
  args.push(id);

  await ensureMigrated();
  const db = getDb();
  await db.execute({ sql: `UPDATE deal_invoices SET ${fields.join(", ")} WHERE id = ?`, args });

}

/**
 * Keep the deal's invoice addressed to the deal's client email (the deal edit
 * paths). Writes only when the address actually changed: every write bumps
 * updated_at, which the deal-prep agent reads as a person editing paperwork.
 */
export async function syncDealInvoiceEmail(dealId: string, clientEmail: string | null): Promise<void> {
  const invoice = await findDealInvoiceByDealId(dealId);
  if (!invoice) return;
  const email = clientEmail || "";
  const invoiceData = invoice.invoiceData;
  if ((invoice.clientEmail ?? "") === email && (invoiceData.receiver?.email ?? "") === email) return;
  invoiceData.receiver.email = email;
  await updateDealInvoice(invoice.id, { clientEmail, invoiceData: JSON.stringify(invoiceData) });
}

export async function getDealInvoicePdf(id: string): Promise<Buffer | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: "SELECT pdf_data FROM deal_invoices WHERE id = ?", args: [id] });
  const row = result.rows[0];
  if (!row || !row.pdf_data) return null;
  return Buffer.from(row.pdf_data as ArrayBuffer);
}

export async function deleteDealInvoice(id: string): Promise<boolean> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: "DELETE FROM deal_invoices WHERE id = ?", args: [id] });

  return (result.rowsAffected ?? 0) > 0;
}

/**
 * Remove a deal's PRIMARY (first) invoice by letting its first additional
 * invoice take its place: number, contents, status and stored PDF move into
 * the primary row and the additional row goes, in one write. The primary row
 * itself stays (it anchors the deal's drawer and recipient); its send history
 * follows the promoted invoice — additional invoices keep no count of their
 * own, so a sent one reads "sent once" at the time it last went out, and a
 * draft reads as never sent (not the deleted invoice's count).
 * False when the deal has no additional invoice to promote — a deal in the
 * queue always keeps one invoice.
 */
export async function replacePrimaryInvoiceWithNext(primaryId: string, dealId: string): Promise<boolean> {
  await ensureMigrated();
  const db = getDb();
  const next = await db.execute({
    sql: `SELECT id FROM deal_additional_invoices WHERE deal_id = ?
           ORDER BY sort_order ASC, created_at ASC LIMIT 1`,
    args: [dealId],
  });
  if (!next.rows[0]) return false;
  const additionalId = String(next.rows[0].id);
  const results = await db.batch(
    [
      {
        sql: `UPDATE deal_invoices SET
                (invoice_number, invoice_data, status, pdf_data, sent_at, sent_count) =
                (SELECT invoice_number, invoice_data, status, pdf_data,
                        CASE WHEN status = 'sent' THEN strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) END,
                        CASE WHEN status = 'sent' THEN 1 ELSE 0 END
                   FROM deal_additional_invoices WHERE id = ?),
                updated_at = datetime('now')
              WHERE id = ? AND deal_id = ?
                AND EXISTS (SELECT 1 FROM deal_additional_invoices WHERE id = ?)`,
        args: [additionalId, primaryId, dealId, additionalId],
      },
      {
        sql: `DELETE FROM deal_additional_invoices
               WHERE id = ? AND EXISTS (SELECT 1 FROM deal_invoices WHERE id = ? AND deal_id = ?)`,
        args: [additionalId, primaryId, dealId],
      },
    ],
    "write"
  );
  return (results[0]?.rowsAffected ?? 0) > 0;
}

/** Generate next sequential invoice number for the current day (checks both tables). */
export async function generateInvoiceNumber(): Promise<string> {
  await ensureMigrated();
  const db = getDb();
  const now = new Date();
  const prefix = `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;

  const result = await db.execute({
    sql: `SELECT MAX(max_seq) as max_seq FROM (
      SELECT MAX(CAST(SUBSTR(invoice_number, LENGTH(?) + 2) AS INTEGER)) as max_seq
      FROM deal_invoices WHERE invoice_number LIKE ?
      UNION ALL
      SELECT MAX(CAST(SUBSTR(invoice_number, LENGTH(?) + 2) AS INTEGER)) as max_seq
      FROM deal_additional_invoices WHERE invoice_number LIKE ?
    )`,
    args: [prefix, `${prefix}-%`, prefix, `${prefix}-%`],
  });
  const seq = Number(result.rows[0]?.max_seq ?? 0) + 1;
  return `${prefix}-${String(seq).padStart(3, "0")}`;
}

/**
 * Batch-resolve which of the given deals have an invoice with a stored PDF blob
 * — checking BOTH the primary (`deal_invoices`) and additional
 * (`deal_additional_invoices`) tables, since the importer attaches every
 * invoice PDF a deal has. Mirrors `hasPdf` (pdf_data present & non-empty) so a
 * caller can tell whether a real PDF is available to attach/serve.
 */
export async function getDealsWithInvoicePdf(
  dealIds: string[]
): Promise<Set<string>> {
  if (dealIds.length === 0) return new Set();
  const capped = dealIds.slice(0, 500);
  await ensureMigrated();
  const db = getDb();
  const placeholders = capped.map(() => "?").join(",");
  const result = await db.execute({
    sql: `SELECT deal_id FROM deal_invoices
          WHERE deal_id IN (${placeholders})
            AND pdf_data IS NOT NULL AND LENGTH(pdf_data) > 0
          UNION
          SELECT deal_id FROM deal_additional_invoices
          WHERE deal_id IN (${placeholders})
            AND pdf_data IS NOT NULL AND LENGTH(pdf_data) > 0`,
    args: [...capped, ...capped],
  });
  return new Set(result.rows.map((r) => String(r.deal_id)));
}

/** Batch fetch invoice statuses for a list of deal IDs. */
export async function getDealInvoiceStatuses(
  dealIds: string[]
): Promise<Record<string, { status: string; invoiceNumber: string }>> {
  if (dealIds.length === 0) return {};
  const capped = dealIds.slice(0, 500);
  await ensureMigrated();
  const db = getDb();
  const placeholders = capped.map(() => "?").join(",");
  // Force the covering index (created in ensureCriticalColumns). Rows here
  // carry ~0.5 MB of invoice_data/pdf_data and `status` is stored AFTER
  // invoice_data, so the planner's natural pick — the UNIQUE deal_id
  // autoindex — walks each matched row's overflow-page chain to project it
  // (observed 60–110s for ~80 deals on a cold Turso page cache). Turso
  // disallows ANALYZE, so without stats the planner never prefers the
  // covering index on its own. Fall back to the natural plan only if the
  // index doesn't exist yet (fresh DB before its second migrate pass).
  const cols = "deal_id, status, invoice_number";
  let result;
  try {
    result = await db.execute({
      sql: `SELECT ${cols} FROM deal_invoices INDEXED BY idx_deal_invoices_deal_cover WHERE deal_id IN (${placeholders})`,
      args: capped,
    });
  } catch {
    result = await db.execute({
      sql: `SELECT ${cols} FROM deal_invoices WHERE deal_id IN (${placeholders})`,
      args: capped,
    });
  }
  const map: Record<string, { status: string; invoiceNumber: string }> = {};
  for (const row of result.rows) {
    map[String(row.deal_id)] = {
      status: String(row.status),
      invoiceNumber: String(row.invoice_number),
    };
  }
  return map;
}
