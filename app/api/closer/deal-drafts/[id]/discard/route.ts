export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { discardAgentDraft } from "@/lib/closerAgent/drafts";
import { closerAgentErrorResponse } from "@/lib/closerAgent/http";

/** The closer discards their agent's draft (kept as rejected history, with an optional reason the agent can read). */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const body = (await request.json().catch(() => null)) as { note?: unknown } | null;
    await discardAgentDraft(closer, params.id, typeof body?.note === "string" ? body.note : null);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return closerAgentErrorResponse(err, "POST /api/closer/deal-drafts/[id]/discard");
  }
}
