export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import {
  exchangeFathomCode,
  getFathomOAuthConfig,
  verifyFathomState,
  FATHOM_STATE_COOKIE,
} from "@/lib/fathom/oauth";
import { saveFathomConnection } from "@/lib/fathom/connection";
import { logAuditEvent } from "@/lib/auditLog";

/**
 * Fathom redirects here (FATHOM_REDIRECT_URI) with ?code&state. The state
 * must match the signed cookie for the closer signed in NOW (login-CSRF
 * guard) before the code is exchanged; the tokens are stored encrypted.
 * Always lands back on the AI Agent page with ?fathom=<outcome>.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const back = (status: string) => {
    const res = NextResponse.redirect(new URL(`/closer/agent?fathom=${status}`, request.url));
    res.cookies.set(FATHOM_STATE_COOKIE, "", { path: "/api/closer/fathom", maxAge: 0 });
    return res;
  };

  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.redirect(new URL("/?portal=closer", request.url));
  const config = getFathomOAuthConfig();
  if (!config) return back("not_configured");
  if (url.searchParams.get("error")) return back("denied");

  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  const cookie = cookies().get(FATHOM_STATE_COOKIE)?.value;
  if (!code || !verifyFathomState(cookie, state, closer.id)) return back("expired");

  try {
    await saveFathomConnection(closer.id, await exchangeFathomCode(config, code));
    logAuditEvent({
      adminId: closer.id,
      adminUsername: `closer:${closer.slug}`,
      action: "closer.fathom_connect",
      targetType: "closer",
      targetId: closer.id,
    }).catch(() => {});
    return back("connected");
  } catch (err) {
    console.error("[fathom] code exchange failed:", err instanceof Error ? err.message : "unknown error");
    return back("error");
  }
}
