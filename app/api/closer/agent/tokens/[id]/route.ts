export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { revokeCloserAgentToken } from "@/lib/closerAgentTokens";
import { logAuditEvent } from "@/lib/auditLog";

/** Revoke one of the closer's own agent tokens (takes effect on the next call). */
export async function DELETE(_request: Request, { params }: { params: { id: string } }) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const ok = await revokeCloserAgentToken(params.id, closer.id);
    if (!ok) return NextResponse.json({ error: "Not found" }, { status: 404 });
    logAuditEvent({
      adminId: closer.id,
      adminUsername: `closer:${closer.slug}`,
      action: "closer_agent_token.revoke",
      targetType: "closer_agent_token",
      targetId: params.id,
    }).catch(() => {});
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/closer/agent/tokens/[id] error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
