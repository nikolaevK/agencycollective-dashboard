export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import {
  buildFathomAuthorizeUrl,
  createFathomState,
  getFathomOAuthConfig,
  FATHOM_STATE_COOKIE,
  FATHOM_STATE_TTL_SECONDS,
} from "@/lib/fathom/oauth";

/**
 * Start "Connect Fathom": a top-level navigation from the AI Agent page →
 * Fathom's consent screen. The OAuth `state` is bound to this closer by a
 * signed, httpOnly cookie that only the callback path receives.
 */
export async function GET(request: Request) {
  const back = (status: string) => NextResponse.redirect(new URL(`/closer/agent?fathom=${status}`, request.url));
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.redirect(new URL("/?portal=closer", request.url));
  const config = getFathomOAuthConfig();
  if (!config) return back("not_configured");

  const { state, cookie } = createFathomState(closer.id);
  const res = NextResponse.redirect(buildFathomAuthorizeUrl(config, state));
  res.cookies.set(FATHOM_STATE_COOKIE, cookie, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/closer/fathom",
    maxAge: FATHOM_STATE_TTL_SECONDS,
  });
  return res;
}
