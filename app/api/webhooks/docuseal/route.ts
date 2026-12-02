export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { findDealContractBySubmissionId, findDealContract, updateDealContract } from "@/lib/dealContracts";
import type { DealContractStatus } from "@/lib/dealContracts";
import {
  findAdditionalContractBySubmissionId,
  findAdditionalContract,
  updateAdditionalContract,
} from "@/lib/dealAdditionalContracts";
import { scheduleDealGhlSync } from "@/lib/ghlDealSync";
import { syncDealStatusWithContracts } from "@/lib/dealContractLifecycle";
import { archiveSupersededSubmission } from "@/lib/docuseal/client";
import { findContractTemplate } from "@/lib/contractTemplates";
import { canAdoptSupersededSignature } from "@/lib/dealContractRules";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Health check — visit /api/webhooks/docuseal in a browser to verify the route is reachable. */
export async function GET() {
  return NextResponse.json({ status: "ok", webhook: "docuseal" });
}

/**
 * DocuSeal webhook handler.
 * Public endpoint — verified by header secret, NOT by session cookie.
 * Not included in middleware matcher so it bypasses auth automatically.
 *
 * In DocuSeal webhook settings:
 *   1. Set URL to: https://your-domain.com/api/webhooks/docuseal
 *   2. Click "Add Secret" and set key/value matching your env vars:
 *      - Header key = DOCUSEAL_WEBHOOK_SECRET_KEY (default: "x-docuseal-secret")
 *      - Header value = DOCUSEAL_WEBHOOK_SECRET
 *   3. If DOCUSEAL_WEBHOOK_SECRET is not set, all requests are accepted (dev mode).
 */
export async function POST(req: NextRequest) {
  try {
    // Verify webhook authenticity.
    // DocuSeal sends configured secrets as request headers (key-value pairs).
    // We also support ?token= query param as a fallback.
    const webhookSecret = process.env.DOCUSEAL_WEBHOOK_SECRET;
    if (webhookSecret) {
      const secretKey = process.env.DOCUSEAL_WEBHOOK_SECRET_KEY || "x-docuseal-secret";
      const headerValue = req.headers.get(secretKey) || "";
      const urlToken = req.nextUrl.searchParams.get("token") || "";
      const candidate = headerValue || urlToken;

      try {
        const a = Buffer.from(webhookSecret, "utf8");
        const b = Buffer.from(candidate, "utf8");
        if (!candidate || a.length !== b.length || !timingSafeEqual(a, b)) {
          console.warn("[docuseal-webhook] Auth failed — header or token mismatch");
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
      } catch {
        console.warn("[docuseal-webhook] Auth failed — comparison error");
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    }

    const body = await req.json();
    const eventType = body.event_type as string;
    const data = body.data as Record<string, unknown> | undefined;

    if (!eventType || !data) {
      return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
    }

    console.log(`[docuseal-webhook] ${eventType}`);

    // Consistent submission ID extraction across all event types.
    // DocuSeal sends it in different places depending on the event.
    const submissionObj = data.submission as Record<string, unknown> | undefined;
    const submissionId = Number(submissionObj?.id ?? data.submission_id ?? data.id ?? 0);
    if (!submissionId) {
      console.warn(`[docuseal-webhook] No submission ID in ${eventType} payload`);
      return NextResponse.json({ ok: true });
    }

    // Resolve the submission to a primary contract OR an additional contract /
    // scope. A resend repoints the stored docuseal_submission_id on whichever
    // row was sent, so the live submission id is the lookup key in both tables.
    // (Previously only deal_contracts was searched, so additional contracts /
    // scopes never advanced past "Awaiting Signature" when opened/signed.)
    let primaryContract = await findDealContractBySubmissionId(submissionId);
    let additionalContract = primaryContract
      ? null
      : await findAdditionalContractBySubmissionId(submissionId);

    // A SIGNATURE on a submission no row points at any more: a resend whose
    // predecessor couldn't be archived leaves the old link live, and the lead
    // signed that one. Submissions carry our contract id (`external_id`), so
    // the signature is credited to its contract instead of being dropped —
    // the row adopts the signed submission below and the unsigned duplicate
    // it pointed at is archived. Only when what they signed is what is out
    // for them now (canAdoptSupersededSignature): a contract replaced back to
    // a draft, or re-sent from another template, was withdrawn on purpose.
    let adoptedFrom: number | null = null;
    if (!primaryContract && !additionalContract && eventType === "form.completed") {
      const externalId = typeof data.external_id === "string" ? data.external_id : "";
      if (UUID_RE.test(externalId)) {
        primaryContract = await findDealContract(externalId);
        additionalContract = primaryContract ? null : await findAdditionalContract(externalId);
        const owner = primaryContract ?? additionalContract;
        const base = owner?.contractTemplateId ? await findContractTemplate(owner.contractTemplateId) : null;
        const signedTemplateId = Number((data.template as { id?: unknown } | undefined)?.id ?? 0) || null;
        if (
          owner &&
          canAdoptSupersededSignature({
            contractStatus: owner.status,
            currentTemplateId: owner.docusealTemplateOverrideId ?? base?.docusealTemplateId ?? null,
            signedTemplateId,
          })
        ) {
          adoptedFrom = owner.docusealSubmissionId;
          console.warn(`[docuseal-webhook] Signature on a superseded submission ${submissionId} — crediting contract ${owner.id}`);
        } else {
          if (owner && owner.status !== "signed") {
            console.warn(
              `[docuseal-webhook] Signature on a WITHDRAWN submission ${submissionId} (contract ${owner.id} is now ${owner.status}) — not credited; void it in DocuSeal`
            );
          }
          primaryContract = null;
          additionalContract = null;
        }
      }
    }

    const contract = primaryContract ?? additionalContract;
    if (!contract) {
      console.warn(`[docuseal-webhook] No contract for submission ${submissionId} (event: ${eventType})`);
      return NextResponse.json({ ok: true });
    }
    const isPrimary = primaryContract !== null;
    // Route status writes to the correct table. The deal's own status follows
    // ALL its contracts together (syncDealStatusWithContracts): the lead
    // signing a second contract settles the deal just like the first would.
    const applyStatus = (changes: {
      status?: DealContractStatus;
      signedAt?: string | null;
      documentUrls?: string[] | null;
      docusealSubmissionId?: number | null;
      docusealSubmitterId?: number | null;
    }) =>
      isPrimary
        ? updateDealContract(contract.id, changes)
        : updateAdditionalContract(contract.id, changes);

    if (eventType === "form.completed") {
      // Idempotent — skip if already signed
      if (contract.status === "signed") {
        return NextResponse.json({ ok: true });
      }

      const documents = data.documents as Array<{ url?: string }> | undefined;
      const documentUrls = documents
        ?.map((d) => d.url)
        .filter((u): u is string => !!u) ?? null;

      const submitterId = Number(data.id ?? 0);
      await applyStatus({
        status: "signed",
        signedAt: new Date().toISOString(),
        documentUrls: documentUrls && documentUrls.length > 0 ? documentUrls : null,
        ...(adoptedFrom !== null || contract.docusealSubmissionId !== submissionId
          ? { docusealSubmissionId: submissionId, ...(submitterId ? { docusealSubmitterId: submitterId } : {}) }
          : {}),
      });
      // The duplicate the row pointed at must not be signable too.
      if (adoptedFrom !== null) await archiveSupersededSubmission(adoptedFrom, submissionId);

      await syncDealStatusWithContracts(contract.dealId);
      console.log(`[docuseal-webhook] ${isPrimary ? "Contract" : "Additional contract"} ${contract.id} signed`);
      scheduleDealGhlSync(contract.dealId, "proposal signed");
    }

    if (eventType === "form.declined") {
      if (contract.status === "signed") {
        return NextResponse.json({ ok: true });
      }

      await applyStatus({ status: "declined" });
      await syncDealStatusWithContracts(contract.dealId);
      console.log(`[docuseal-webhook] ${isPrimary ? "Contract" : "Additional contract"} ${contract.id} declined`);
      scheduleDealGhlSync(contract.dealId, "proposal declined");
    }

    if (eventType === "submission.expired") {
      if (contract.status === "signed") {
        return NextResponse.json({ ok: true });
      }

      await applyStatus({ status: "expired" });
      await syncDealStatusWithContracts(contract.dealId);
      console.log(`[docuseal-webhook] ${isPrimary ? "Contract" : "Additional contract"} ${contract.id} expired`);
      scheduleDealGhlSync(contract.dealId, "proposal expired");
    }

    if (eventType === "form.started" || eventType === "form.viewed") {
      if (contract.status === "sent" || contract.status === "pending") {
        await applyStatus({ status: "viewed" });
        // Like every contract status write: a deal left `closed` when the
        // send-time status sync failed catches up here.
        await syncDealStatusWithContracts(contract.dealId);
        console.log(`[docuseal-webhook] ${isPrimary ? "Contract" : "Additional contract"} ${contract.id} viewed`);
        scheduleDealGhlSync(contract.dealId, "proposal viewed");
      }
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[docuseal-webhook] Error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
