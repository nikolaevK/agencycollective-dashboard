export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { deleteFathomConnection, getFathomConnectionInfo } from "@/lib/fathom/connection";
import { logAuditEvent } from "@/lib/auditLog";

/** The signed-in closer's Fathom connection (no token material). */
export async function GET() {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json(await getFathomConnectionInfo(closer.id));
}

/**
 * Disconnect: forget the stored tokens. (Fathom's OAuth has no revoke
 * endpoint — the closer can also remove the app from their Fathom settings.)
 */
export async function DELETE() {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    await deleteFathomConnection(closer.id);
    logAuditEvent({
      adminId: closer.id,
      adminUsername: `closer:${closer.slug}`,
      action: "closer.fathom_disconnect",
      targetType: "closer",
      targetId: closer.id,
    }).catch(() => {});
    return NextResponse.json(await getFathomConnectionInfo(closer.id));
  } catch (err) {
    console.error("DELETE /api/closer/fathom error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
