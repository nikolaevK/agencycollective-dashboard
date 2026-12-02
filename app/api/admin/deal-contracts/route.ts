export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/adminSession";
import { findDealContractByDealId } from "@/lib/dealContracts";
import { findDeal } from "@/lib/deals";
import { findTemplateForServices, findContractTemplate } from "@/lib/contractTemplates";
import { generateContractFromDeal } from "@/lib/dealContractGenerator";
import { insertDealContract, updateDealContract } from "@/lib/dealContracts";
import { findAdditionalContractsByDealId } from "@/lib/dealAdditionalContracts";
import { parseServiceCategory } from "@/lib/serviceCategory";
import { docusealArchiveSubmission, archiveSupersededSubmission, DocuSealApiError } from "@/lib/docuseal/client";
import { scheduleDealGhlSync } from "@/lib/ghlDealSync";
import { syncDealStatusWithContracts, promoteAdditionalContract } from "@/lib/dealContractLifecycle";
import { claimDealSend, releaseDealSend } from "@/lib/dealSendClaim";
import { isValidEmail } from "@/lib/invoice/email";
import { archiveClone } from "@/lib/dealContractScope";
import { logAuditEvent } from "@/lib/auditLog";
import crypto from "crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const dealId = req.nextUrl.searchParams.get("dealId");
  if (!dealId || !UUID_RE.test(dealId)) {
    return NextResponse.json({ error: "Invalid dealId" }, { status: 400 });
  }

  const contract = await findDealContractByDealId(dealId);
  return NextResponse.json({ data: contract });
}

/** Update contract template selection or per-contract Docuseal override. */
export async function PATCH(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const body = await req.json();
    const { dealId, contractTemplateId, docusealTemplateOverrideId, replace } = body as {
      dealId?: string;
      contractTemplateId?: string | null;
      docusealTemplateOverrideId?: number | null;
      replace?: boolean;
    };
    if (!dealId || !UUID_RE.test(dealId)) {
      return NextResponse.json({ error: "Invalid dealId" }, { status: 400 });
    }

    const isOverrideUpdate = docusealTemplateOverrideId !== undefined;
    const isTemplateUpdate = contractTemplateId !== undefined;

    const contract = await findDealContractByDealId(dealId);

    if (replace === true) {
      // Replace a sent (not-yet-signed) contract with a fresh one: archive the
      // old DocuSeal submission so its signing link dies, then reset the row to
      // "pending" with the chosen template so it sends fresh with the next
      // invoice (the normal pending → send flow). Clears the per-contract
      // override + any stale signed-doc pointers.
      if (!contract) {
        return NextResponse.json({ error: "Contract not found" }, { status: 404 });
      }
      if (contract.status === "signed") {
        return NextResponse.json({ error: "Cannot replace a signed contract" }, { status: 400 });
      }
      let newTemplateId = contract.contractTemplateId;
      if (contractTemplateId !== undefined) {
        if (contractTemplateId) {
          const template = await findContractTemplate(contractTemplateId);
          if (!template) {
            return NextResponse.json({ error: "Contract template not found" }, { status: 404 });
          }
        }
        newTemplateId = contractTemplateId || null;
      }
      // Best-effort archive: a failed archive (other than already-gone) must not
      // block the replace — but surface it as a warning, because the old signing
      // link may still be live and a signature on it would be dropped (the row no
      // longer points at that submission). Admin should verify/void it in DocuSeal.
      let archiveWarning: string | undefined;
      if (contract.docusealSubmissionId) {
        try {
          await docusealArchiveSubmission(contract.docusealSubmissionId);
        } catch (err) {
          const isNotFound = err instanceof DocuSealApiError && err.statusCode === 404;
          if (!isNotFound) {
            console.error("[deal-contracts PATCH replace] archive failed:", err instanceof Error ? err.message : err);
            archiveWarning = "Contract was replaced, but the previous DocuSeal signing link could not be archived and may still be active — void it in DocuSeal if needed.";
          }
        }
      }
      await updateDealContract(contract.id, {
        contractTemplateId: newTemplateId,
        docusealSubmissionId: null,
        docusealSubmitterId: null,
        docusealTemplateOverrideId: null,
        signingUrl: null,
        documentUrls: null,
        signedAt: null,
        sentAt: null,
        status: "pending",
      });
      // The replaced proposal's link is dead — the deal stops waiting on it,
      // and the lead's GHL links/tags are refreshed.
      if (contract.status !== "pending") {
        await syncDealStatusWithContracts(contract.dealId);
        scheduleDealGhlSync(contract.dealId, "contract replaced", { clearIfNone: true });
      }
      return NextResponse.json({ success: true, warning: archiveWarning });
    }

    if (isOverrideUpdate) {
      // Per-contract Docuseal clone pointer — allowed even after send (for resend edits),
      // but not once the contract is signed.
      if (!contract) {
        return NextResponse.json({ error: "Contract not found" }, { status: 404 });
      }
      if (contract.status === "signed") {
        return NextResponse.json({ error: "Cannot edit a signed contract" }, { status: 400 });
      }
      if (docusealTemplateOverrideId !== null && !Number.isFinite(docusealTemplateOverrideId)) {
        return NextResponse.json({ error: "Invalid override id" }, { status: 400 });
      }
      await updateDealContract(contract.id, { docusealTemplateOverrideId });
      return NextResponse.json({ success: true });
    }

    if (isTemplateUpdate) {
      if (!contract) {
        await insertDealContract({
          id: crypto.randomUUID(),
          dealId,
          contractTemplateId: contractTemplateId || null,
          status: "pending",
          createdBy: session.adminId,
        });
      } else if (contract.status === "pending") {
        // Switching templates clears any prior per-contract override
        await updateDealContract(contract.id, {
          contractTemplateId: contractTemplateId || null,
          docusealTemplateOverrideId: null,
        });
      } else {
        return NextResponse.json({ error: "Cannot change template after contract is sent" }, { status: 400 });
      }
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "No changes provided" }, { status: 400 });
  } catch (err) {
    console.error("[deal-contracts PATCH]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** Manually send/resend a deal's PRIMARY contract (the contract drawer). */
export async function POST(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let claimedDealId: string | null = null;
  try {
    const body = await req.json();
    const { dealId, email } = body;
    if (!dealId || !UUID_RE.test(dealId)) {
      return NextResponse.json({ error: "Invalid dealId" }, { status: 400 });
    }

    const deal = await findDeal(dealId);
    if (!deal) return NextResponse.json({ error: "Deal not found" }, { status: 404 });

    const clientEmail = String(email || deal.clientEmail || "").trim();
    if (!clientEmail) {
      return NextResponse.json({ error: "Client email is required to send a contract" }, { status: 400 });
    }
    if (!isValidEmail(clientEmail)) {
      return NextResponse.json({ error: "That client email isn't a valid address" }, { status: 400 });
    }

    // One send per deal at a time (shared with the proposal send): creating a
    // DocuSeal submission is not idempotent. Taken BEFORE the contract is
    // read — a row read first could be stale by the time this request owns
    // the send (a second submission, the first link never archived).
    if (!(await claimDealSend(dealId))) {
      return NextResponse.json(
        { error: "This deal's proposal is already being sent — wait a moment, then check its status before sending again.", code: "send_in_progress" },
        { status: 409 }
      );
    }
    claimedDealId = dealId;

    // Check if contract already exists for this deal — use its selected template + override if present,
    // else fall back to service-key template matching
    const existing = await findDealContractByDealId(dealId);
    // A resend would replace (and archive) a SIGNED submission — never.
    if (existing?.status === "signed") {
      return NextResponse.json({ error: "This contract is already signed" }, { status: 400 });
    }
    let template = existing?.contractTemplateId
      ? await findContractTemplate(existing.contractTemplateId)
      : null;
    if (!template) {
      const serviceKeys = parseServiceCategory(deal.serviceCategory);
      template = await findTemplateForServices(serviceKeys);
    }
    if (!template) {
      return NextResponse.json({ error: "No matching contract template found" }, { status: 400 });
    }

    // The row first (when there is none), so the DocuSeal submitter can carry
    // its id — a webhook for this submission is then traceable to the contract
    // even if saving the submission id below fails.
    const contractId = existing?.id ?? crypto.randomUUID();
    if (!existing) {
      await insertDealContract({
        id: contractId,
        dealId,
        contractTemplateId: template.id,
        status: "pending",
        clientEmail,
        createdBy: session.adminId,
      });
    }

    const result = await generateContractFromDeal(
      deal,
      clientEmail,
      template,
      existing?.docusealTemplateOverrideId ?? null,
      undefined,
      contractId
    );
    const saved = await updateDealContract(
      contractId,
      {
        // The template that actually went out — a row with none picked had it
        // matched from the deal's services above, and would otherwise stay
        // "No contract" (left out of every later resend) while being sent.
        contractTemplateId: template.id,
        docusealSubmissionId: result.submissionId,
        docusealSubmitterId: result.submitterId,
        signingUrl: result.signingUrl,
        status: "sent",
        clientEmail,
        sentAt: new Date().toISOString(),
      },
      { unlessSigned: true }
    );
    if (!saved) {
      // Signed while this resend was in flight — keep the signed contract and
      // withdraw the duplicate just created.
      await docusealArchiveSubmission(result.submissionId).catch(() => {});
      return NextResponse.json({ error: "This contract was signed while sending — nothing was re-sent" }, { status: 409 });
    }
    await archiveSupersededSubmission(existing?.docusealSubmissionId, result.submissionId);

    // closed → pending_signature while a proposal is out and unsigned.
    await syncDealStatusWithContracts(dealId);
    scheduleDealGhlSync(dealId, "proposal sent");

    return NextResponse.json({ success: true, data: { signingUrl: result.signingUrl } });
  } catch (err) {
    console.error("[deal-contracts POST]", err instanceof Error ? err.message : err);
    // The DocuSeal / template reason is what the admin needs to fix it.
    const reason = err instanceof Error && err.message ? `: ${err.message.slice(0, 200)}` : "";
    return NextResponse.json({ error: `Failed to send contract${reason}` }, { status: 500 });
  } finally {
    if (claimedDealId) await releaseDealSend(claimedDealId);
  }
}

/**
 * Remove a deal's PRIMARY (first) contract. Its DocuSeal submission is
 * archived so the signing link dies. With additional contracts on the deal,
 * the next one takes the primary slot; with none, the row is kept as "No
 * contract" (a missing row would be re-created the next time the deal is
 * saved as closed). A signed contract is a record — it can't be removed.
 */
export async function DELETE(req: NextRequest) {
  const session = getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  try {
    const dealId = req.nextUrl.searchParams.get("dealId");
    if (!dealId || !UUID_RE.test(dealId)) {
      return NextResponse.json({ error: "Invalid dealId" }, { status: 400 });
    }
    const contract = await findDealContractByDealId(dealId);
    if (!contract) return NextResponse.json({ error: "Contract not found" }, { status: 404 });
    if (contract.status === "signed") {
      return NextResponse.json({ error: "A signed contract can't be deleted" }, { status: 400 });
    }

    // Archive first so the signing link is invalidated; if that fails, keep
    // the row so the admin can retry (same rule as additional contracts).
    if (contract.docusealSubmissionId) {
      try {
        await docusealArchiveSubmission(contract.docusealSubmissionId);
      } catch (err) {
        const isNotFound = err instanceof DocuSealApiError && err.statusCode === 404;
        if (!isNotFound) {
          const message = err instanceof Error ? err.message : "DocuSeal archive failed";
          console.error("[deal-contracts DELETE] archive failed:", message);
          return NextResponse.json({ error: `Failed to archive the DocuSeal submission: ${message}` }, { status: 502 });
        }
      }
    }

    const [next] = await findAdditionalContractsByDealId(dealId);
    if (next) {
      await promoteAdditionalContract(contract.id, next.id);
    } else {
      await updateDealContract(contract.id, {
        contractTemplateId: null,
        docusealSubmissionId: null,
        docusealSubmitterId: null,
        docusealTemplateOverrideId: null,
        signingUrl: null,
        documentUrls: null,
        signedAt: null,
        sentAt: null,
        status: "pending",
      });
    }

    await syncDealStatusWithContracts(dealId);
    if (contract.status !== "pending") {
      scheduleDealGhlSync(dealId, "contract deleted", { clearIfNone: true });
    }
    // Its per-deal copy of the template has no contract left (best-effort,
    // and never a base template or a copy another contract still uses).
    await archiveClone(contract.docusealTemplateOverrideId);

    logAuditEvent({
      adminId: session.adminId,
      adminUsername: session.username,
      action: "deal.contract_delete",
      targetType: "deal",
      targetId: dealId,
      details: JSON.stringify({ contractId: contract.id, status: contract.status, promoted: !!next }),
    }).catch(() => {});

    return NextResponse.json({ success: true, promoted: !!next });
  } catch (err) {
    console.error("[deal-contracts DELETE]", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
