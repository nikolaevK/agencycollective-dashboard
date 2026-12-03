export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getPublicOrigin } from "mcp-handler";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { listCloserAgentTokens } from "@/lib/closerAgentTokens";
import { getFathomConnectionInfo } from "@/lib/fathom/connection";
import { countPendingAgentDrafts } from "@/lib/closerAgent/drafts";
import { CLOSER_MCP_PATH } from "@/lib/closerAgent/instructions";

/** The closer portal's AI Agent page: MCP URL, connections, pending drafts. */
export async function GET(request: Request) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const [tokens, fathom, pendingDrafts] = await Promise.all([
      listCloserAgentTokens(closer.id),
      getFathomConnectionInfo(closer.id),
      countPendingAgentDrafts(closer.id),
    ]);
    return NextResponse.json({
      mcpUrl: `${getPublicOrigin(request)}${CLOSER_MCP_PATH}`,
      tokens: tokens.filter((t) => !t.revokedAt),
      fathom,
      pendingDrafts,
    });
  } catch (err) {
    console.error("GET /api/closer/agent error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
