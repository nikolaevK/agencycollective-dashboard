export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getPublicOrigin } from "mcp-handler";
import { getCloserOnlyFromSession } from "@/lib/closerGuards";
import { listCloserAgentTokens, CloserTokenLimitError, MAX_TOKENS_PER_CLOSER } from "@/lib/closerAgentTokens";
import { findOAuthClient, createCloserAuthorizationCode } from "@/lib/oauth";
import { logAuditEvent } from "@/lib/auditLog";

/**
 * Consent approval for the CLOSER MCP (/api/closer-mcp/mcp) — the closer
 * signed in to their portal (c_sess, closer role, checked against the DB)
 * connects their own agent. Issues a one-time code naming the closer; the
 * closer agent token (`ac_clsr_`, scoped to that closer only) is minted when
 * the client redeems it at /api/oauth/token (PKCE checked there), so a
 * connect that never completes leaves no token behind. Outside the middleware
 * matcher like the rest of /api/oauth, so the session is checked here.
 */
export async function POST(request: Request) {
  const closer = await getCloserOnlyFromSession();
  if (!closer) return NextResponse.json({ error: "Sign in to the closer portal first" }, { status: 401 });
  // CSRF defense in depth: a cross-site POST carries a foreign Origin.
  const origin = request.headers.get("origin");
  if (origin && origin !== getPublicOrigin(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    const clientId = String(body.clientId ?? "");
    const redirectUri = String(body.redirectUri ?? "");
    const codeChallenge = String(body.codeChallenge ?? "");
    const state = typeof body.state === "string" ? body.state : "";
    const tokenName = String(body.tokenName ?? "").trim().slice(0, 100);
    if (!clientId || !redirectUri || !codeChallenge || !tokenName) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }
    const client = await findOAuthClient(clientId);
    if (!client || !client.redirectUris.includes(redirectUri)) {
      return NextResponse.json({ error: "Unknown client or redirect URI" }, { status: 400 });
    }

    // Friendly early answer; the limit itself is enforced when the token is minted.
    if ((await listCloserAgentTokens(closer.id)).length >= MAX_TOKENS_PER_CLOSER) {
      throw new CloserTokenLimitError();
    }
    const code = await createCloserAuthorizationCode({
      clientId,
      redirectUri,
      codeChallenge,
      closerId: closer.id,
      tokenName,
    });

    logAuditEvent({
      adminId: closer.id,
      adminUsername: `closer:${closer.slug}`,
      action: "closer_agent_token.authorize",
      targetType: "oauth_client",
      targetId: clientId,
      details: JSON.stringify({ name: tokenName, oauthClient: client.clientName ?? clientId, redirectHost: new URL(redirectUri).host }),
    }).catch(() => {});

    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    if (state) redirect.searchParams.set("state", state);
    return NextResponse.json({ redirectTo: redirect.toString() });
  } catch (err) {
    if (err instanceof CloserTokenLimitError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error("POST /api/oauth/authorize/closer-decision error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
