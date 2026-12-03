/**
 * Evidence on an agent-prepared deal draft: WHERE each proposed value came
 * from, shown next to the form in the review drawer so the closer can check
 * the agent's work instead of trusting it. Pure + tested.
 *
 * Agent input is strict about shape (unknown sources/fields → 400 with the
 * reason) but lenient about size (quotes are clipped — a citation is a
 * pointer, not the transcript).
 */

export const EVIDENCE_SOURCES = ["fathom", "ghl", "calendar", "setter", "closer_notes", "agent"] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

/** Deal fields a citation can point at ("general" = the deal as a whole). */
export const EVIDENCE_FIELDS = [
  "general",
  "clientName",
  "clientEmail",
  "dealValue",
  "status",
  "serviceCategory",
  "industry",
  "closingDate",
  "paymentType",
  "brandName",
  "website",
  "notes",
  "additionalCcEmails",
] as const;
export type EvidenceField = (typeof EVIDENCE_FIELDS)[number];

export interface DraftEvidence {
  field: EvidenceField;
  source: EvidenceSource;
  /** Short quote or explanation (≤ 400 chars). */
  detail: string;
  /** Recording timestamp (HH:MM:SS) for Fathom citations. */
  at: string | null;
  /** https link (e.g. the Fathom moment) — anything else is dropped. */
  url: string | null;
}

export const MAX_EVIDENCE_ITEMS = 40;
const MAX_DETAIL = 400;
const TIMESTAMP_RE = /^\d{1,2}:\d{2}(:\d{2})?$/;

export type EvidenceResult = { ok: true; value: DraftEvidence[] } | { ok: false; error: string };

function httpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" ? u.toString().slice(0, 1000) : null;
  } catch {
    return null;
  }
}

export function parseEvidence(raw: unknown): EvidenceResult {
  if (raw == null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "evidence must be an array" };
  if (raw.length > MAX_EVIDENCE_ITEMS) {
    return { ok: false, error: `evidence holds at most ${MAX_EVIDENCE_ITEMS} items` };
  }
  const out: DraftEvidence[] = [];
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== "object") return { ok: false, error: `evidence[${i}] must be an object` };
    const o = item as Record<string, unknown>;
    const field = String(o.field ?? "general") as EvidenceField;
    if (!EVIDENCE_FIELDS.includes(field)) {
      return { ok: false, error: `evidence[${i}].field must be one of: ${EVIDENCE_FIELDS.join(", ")}` };
    }
    const source = String(o.source ?? "") as EvidenceSource;
    if (!EVIDENCE_SOURCES.includes(source)) {
      return { ok: false, error: `evidence[${i}].source must be one of: ${EVIDENCE_SOURCES.join(", ")}` };
    }
    const detail = String(o.detail ?? "").replace(/\s+/g, " ").trim();
    if (!detail) return { ok: false, error: `evidence[${i}].detail is required` };
    const atRaw = typeof o.at === "string" ? o.at.trim() : "";
    out.push({
      field,
      source,
      detail: detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL - 1)}…` : detail,
      at: TIMESTAMP_RE.test(atRaw) ? atRaw : null,
      url: httpsUrl(o.url),
    });
  }
  return { ok: true, value: out };
}

/** Stored JSON → evidence; corrupt rows read as none (display-only data). */
export function readStoredEvidence(raw: unknown): DraftEvidence[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = parseEvidence(JSON.parse(raw));
    return parsed.ok ? parsed.value : [];
  } catch {
    return [];
  }
}
