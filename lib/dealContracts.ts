import { getDb, ensureMigrated } from "./db";
import type { Row } from "@libsql/client";
import { aggregateContractStatus } from "./dealContractRules";

export type DealContractStatus = "pending" | "sent" | "viewed" | "signed" | "expired" | "declined";

const VALID_STATUSES = new Set<string>(["pending", "sent", "viewed", "signed", "expired", "declined"]);

export interface DealContractRecord {
  id: string;
  dealId: string;
  contractTemplateId: string | null;
  docusealSubmissionId: number | null;
  docusealSubmitterId: number | null;
  docusealTemplateOverrideId: number | null;
  status: DealContractStatus;
  clientEmail: string | null;
  signingUrl: string | null;
  sentAt: string | null;
  signedAt: string | null;
  documentUrls: string[] | null; // parsed JSON array of signed doc URLs
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

function rowToContract(row: Row): DealContractRecord {
  let documentUrls: string[] | null = null;
  if (row.document_urls) {
    try {
      documentUrls = JSON.parse(String(row.document_urls));
    } catch {
      documentUrls = null;
    }
  }

  return {
    id: String(row.id),
    dealId: String(row.deal_id),
    contractTemplateId: row.contract_template_id != null ? String(row.contract_template_id) : null,
    docusealSubmissionId: row.docuseal_submission_id != null ? Number(row.docuseal_submission_id) : null,
    docusealSubmitterId: row.docuseal_submitter_id != null ? Number(row.docuseal_submitter_id) : null,
    docusealTemplateOverrideId: row.docuseal_template_override_id != null ? Number(row.docuseal_template_override_id) : null,
    status: VALID_STATUSES.has(String(row.status)) ? (String(row.status) as DealContractStatus) : "pending",
    clientEmail: row.client_email != null ? String(row.client_email) : null,
    signingUrl: row.signing_url != null ? String(row.signing_url) : null,
    sentAt: row.sent_at != null ? String(row.sent_at) : null,
    signedAt: row.signed_at != null ? String(row.signed_at) : null,
    documentUrls,
    createdBy: row.created_by != null ? String(row.created_by) : null,
    createdAt: String(row.created_at || new Date().toISOString()),
    updatedAt: String(row.updated_at || new Date().toISOString()),
  };
}

export async function findDealContractByDealId(dealId: string): Promise<DealContractRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: "SELECT * FROM deal_contracts WHERE deal_id = ?", args: [dealId] });
  return result.rows[0] ? rowToContract(result.rows[0]) : null;
}

export async function findDealContract(id: string): Promise<DealContractRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: "SELECT * FROM deal_contracts WHERE id = ?", args: [id] });
  return result.rows[0] ? rowToContract(result.rows[0]) : null;
}

export async function insertDealContract(record: {
  id: string;
  dealId: string;
  contractTemplateId?: string | null;
  docusealSubmissionId?: number | null;
  docusealSubmitterId?: number | null;
  status?: DealContractStatus;
  clientEmail?: string | null;
  signingUrl?: string | null;
  sentAt?: string | null;
  createdBy?: string | null;
}): Promise<void> {
  await ensureMigrated();
  const db = getDb();
  await db.execute({
    sql: `INSERT INTO deal_contracts (id, deal_id, contract_template_id, docuseal_submission_id, docuseal_submitter_id, status, client_email, signing_url, sent_at, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      record.id,
      record.dealId,
      record.contractTemplateId ?? null,
      record.docusealSubmissionId ?? null,
      record.docusealSubmitterId ?? null,
      record.status ?? "pending",
      record.clientEmail ?? null,
      record.signingUrl ?? null,
      record.sentAt ?? null,
      record.createdBy ?? null,
    ],
  });

}

export async function updateDealContract(
  id: string,
  changes: {
    status?: DealContractStatus;
    signingUrl?: string | null;
    sentAt?: string | null;
    signedAt?: string | null;
    documentUrls?: string[] | null;
    docusealSubmissionId?: number | null;
    docusealSubmitterId?: number | null;
    docusealTemplateOverrideId?: number | null;
    clientEmail?: string | null;
    contractTemplateId?: string | null;
  },
  /** `unlessSigned`: skip the write when the row is signed by now (a send
   *  that raced a signature must never turn a signed contract back to sent). */
  opts: { unlessSigned?: boolean } = {}
): Promise<boolean> {
  const fields: string[] = [];
  const args: (string | number | null)[] = [];

  if (changes.status !== undefined) { fields.push("status = ?"); args.push(changes.status); }
  if (changes.contractTemplateId !== undefined) { fields.push("contract_template_id = ?"); args.push(changes.contractTemplateId); }
  if (changes.signingUrl !== undefined) { fields.push("signing_url = ?"); args.push(changes.signingUrl); }
  if (changes.sentAt !== undefined) { fields.push("sent_at = ?"); args.push(changes.sentAt); }
  if (changes.signedAt !== undefined) { fields.push("signed_at = ?"); args.push(changes.signedAt); }
  if (changes.documentUrls !== undefined) { fields.push("document_urls = ?"); args.push(changes.documentUrls ? JSON.stringify(changes.documentUrls) : null); }
  if (changes.docusealSubmissionId !== undefined) { fields.push("docuseal_submission_id = ?"); args.push(changes.docusealSubmissionId); }
  if (changes.docusealSubmitterId !== undefined) { fields.push("docuseal_submitter_id = ?"); args.push(changes.docusealSubmitterId); }
  if (changes.docusealTemplateOverrideId !== undefined) { fields.push("docuseal_template_override_id = ?"); args.push(changes.docusealTemplateOverrideId); }
  if (changes.clientEmail !== undefined) { fields.push("client_email = ?"); args.push(changes.clientEmail); }

  if (fields.length === 0) return false;
  fields.push("updated_at = datetime('now')");
  args.push(id);

  await ensureMigrated();
  const db = getDb();
  const guard = opts.unlessSigned ? " AND status != 'signed'" : "";
  const result = await db.execute({ sql: `UPDATE deal_contracts SET ${fields.join(", ")} WHERE id = ?${guard}`, args });
  return (result.rowsAffected ?? 0) > 0;

}

export async function deleteDealContract(id: string): Promise<boolean> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({ sql: "DELETE FROM deal_contracts WHERE id = ?", args: [id] });

  return (result.rowsAffected ?? 0) > 0;
}

/**
 * Batch fetch each deal's contract status — ONE status per deal across its
 * primary AND additional contracts (aggregateContractStatus: any signed →
 * signed, whichever slot it's in). A deal whose only contract is a pending
 * row with no template ("No contract") has no entry. `signingUrl` is the
 * first still-open contract's link; `hasUnsent` = a contract with a template
 * is still waiting to go out.
 */
export async function getDealContractStatuses(
  dealIds: string[]
): Promise<Record<string, { status: DealContractStatus; signingUrl: string | null; hasUnsent: boolean }>> {
  if (dealIds.length === 0) return {};
  const capped = dealIds.slice(0, 500);
  await ensureMigrated();
  const db = getDb();
  const placeholders = capped.map(() => "?").join(",");
  const cols = "deal_id, status, signing_url, contract_template_id";
  // deal_id lookups through the per-table deal indexes; contract rows are
  // small (no BLOBs), so reading the template id off the row is cheap.
  const [primary, additional] = await Promise.all([
    db.execute({ sql: `SELECT ${cols} FROM deal_contracts WHERE deal_id IN (${placeholders})`, args: capped }),
    db.execute({
      sql: `SELECT ${cols} FROM deal_additional_contracts WHERE deal_id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`,
      args: capped,
    }),
  ]);
  // Primary first, then additionals in their order.
  const byDeal = new Map<string, Array<{ status: DealContractStatus; signingUrl: string | null; contractTemplateId: string | null }>>();
  for (const row of [...primary.rows, ...additional.rows]) {
    const dealId = String(row.deal_id);
    const list = byDeal.get(dealId) ?? [];
    list.push({
      status: VALID_STATUSES.has(String(row.status)) ? (String(row.status) as DealContractStatus) : "pending",
      signingUrl: row.signing_url != null ? String(row.signing_url) : null,
      contractTemplateId: row.contract_template_id != null ? String(row.contract_template_id) : null,
    });
    byDeal.set(dealId, list);
  }
  const map: Record<string, { status: DealContractStatus; signingUrl: string | null; hasUnsent: boolean }> = {};
  for (const [dealId, contracts] of byDeal) {
    const status = aggregateContractStatus(contracts);
    if (!status) continue;
    const open = contracts.find((c) => (c.status === "sent" || c.status === "viewed") && c.signingUrl);
    map[dealId] = {
      status,
      signingUrl: open?.signingUrl ?? null,
      hasUnsent: contracts.some((c) => c.status === "pending" && !!c.contractTemplateId),
    };
  }
  return map;
}

/** Find contract by DocuSeal submission ID (used by webhooks). */
export async function findDealContractBySubmissionId(submissionId: number): Promise<DealContractRecord | null> {
  await ensureMigrated();
  const db = getDb();
  const result = await db.execute({
    sql: "SELECT * FROM deal_contracts WHERE docuseal_submission_id = ?",
    args: [submissionId],
  });
  return result.rows[0] ? rowToContract(result.rows[0]) : null;
}
