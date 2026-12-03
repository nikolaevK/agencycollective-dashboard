export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { submitAgentDraft } from "@/lib/closerAgent/drafts";
import { closerAgentErrorResponse } from "@/lib/closerAgent/http";
import { readJsonCapped } from "@/lib/api/readBodyCapped";

/**
 * The closer submits their agent's draft (with their edits from the review
 * form, CENTS) → the deal is created through the shared creation path, like
 * "Link as Deal". `baseUpdatedAt` = the version the form was opened on.
 */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const parsed = await readJsonCapped(request, 64 * 1024);
    if (!parsed.ok && parsed.reason === "too_large") {
      return NextResponse.json({ error: "Request too large" }, { status: 413 });
    }
    const body = parsed.ok && parsed.value && typeof parsed.value === "object"
      ? (parsed.value as Record<string, unknown>)
      : null;
    const fields = body?.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : undefined;
    const baseUpdatedAt = typeof body?.baseUpdatedAt === "string" ? body.baseUpdatedAt : null;
    const result = await submitAgentDraft(closer, params.id, { fields, baseUpdatedAt });
    return NextResponse.json({
      deal: { id: result.deal.id, status: result.deal.status, clientName: result.deal.clientName },
    });
  } catch (err) {
    return closerAgentErrorResponse(err, "POST /api/closer/deal-drafts/[id]/submit");
  }
}
