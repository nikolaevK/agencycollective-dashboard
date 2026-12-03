export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { countPendingAgentDrafts, listAgentDrafts } from "@/lib/closerAgent/drafts";
import { closerAgentErrorResponse } from "@/lib/closerAgent/http";
import type { DealDraftStatus } from "@/lib/dealDrafts";

const STATUSES: DealDraftStatus[] = ["pending", "approved", "rejected"];

/** The signed-in closer's agent-prepared drafts (default: EVERY pending one, then recent history). */
export async function GET(request: Request) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const params = new URL(request.url).searchParams;
    // ?count=1 → just the pending count (the sidebar badge).
    if (params.get("count") === "1") return NextResponse.json({ pending: await countPendingAgentDrafts(closer.id) });
    const raw = params.get("status");
    const status = STATUSES.includes(raw as DealDraftStatus) ? (raw as DealDraftStatus) : undefined;
    if (status) return NextResponse.json({ drafts: await listAgentDrafts(closer, status, 100) });
    // Pending drafts are never cut by the history window (the badge counts them all).
    const [pending, recent] = await Promise.all([listAgentDrafts(closer, "pending", 200), listAgentDrafts(closer, undefined, 40)]);
    const seen = new Set(pending.map((d) => d.id));
    return NextResponse.json({ drafts: [...pending, ...recent.filter((d) => !seen.has(d.id))] });
  } catch (err) {
    return closerAgentErrorResponse(err, "GET /api/closer/deal-drafts");
  }
}
