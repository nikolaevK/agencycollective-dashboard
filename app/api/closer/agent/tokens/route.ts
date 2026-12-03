export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { createCloserAgentToken, CloserTokenLimitError } from "@/lib/closerAgentTokens";
import { logAuditEvent } from "@/lib/auditLog";

/**
 * Mint a closer agent token for an MCP client that takes a static bearer
 * (Claude Code, Cursor, …). The plaintext is returned ONCE; only its hash is
 * stored. Claude.ai connectors use the OAuth consent instead.
 */
export async function POST(request: Request) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
    const name = String(body?.name ?? "").trim().slice(0, 100);
    if (!name) return NextResponse.json({ error: "Name the token (e.g. “Claude Code on my laptop”)" }, { status: 400 });
    const { record, token } = await createCloserAgentToken({ closerId: closer.id, name, via: "manual" });
    logAuditEvent({
      adminId: closer.id,
      adminUsername: `closer:${closer.slug}`,
      action: "closer_agent_token.create",
      targetType: "closer_agent_token",
      targetId: record.id,
      details: JSON.stringify({ name, via: "portal" }),
    }).catch(() => {});
    return NextResponse.json({ token, record }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof CloserTokenLimitError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error("POST /api/closer/agent/tokens error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
