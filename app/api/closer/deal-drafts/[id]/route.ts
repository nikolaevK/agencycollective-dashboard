export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { getAgentDraft } from "@/lib/closerAgent/drafts";
import { closerAgentErrorResponse } from "@/lib/closerAgent/http";

/** One of the closer's agent drafts + the invoice submitting it would generate. */
export async function GET(_request: Request, { params }: { params: { id: string } }) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await getAgentDraft(closer, params.id));
  } catch (err) {
    return closerAgentErrorResponse(err, "GET /api/closer/deal-drafts/[id]");
  }
}
