export const dynamic = "force-dynamic";
export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { generateProtectedResourceMetadata, getPublicOrigin } from "mcp-handler";
import { supportedScopes, CLOSER_AGENT_SCOPE } from "@/lib/oauth";
import { CLOSER_MCP_PATH } from "@/lib/closerAgent/instructions";

/**
 * RFC 9728 protected-resource metadata for the MCP endpoint — points MCP
 * clients (Claude.ai custom connectors etc.) at our authorization server
 * (same origin). The optional catch-all also answers the path-suffixed form
 * (/.well-known/oauth-protected-resource/api/mcp/mcp).
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, mcp-protocol-version",
};

export function GET(request: Request) {
  const origin = getPublicOrigin(request);
  // The closer MCP (/api/closer-mcp/mcp) is its own protected resource: its
  // 401s point here with that path, and the consent screen keys off the
  // `resource` the client sends back (closer sign-in instead of admin).
  const closer = new URL(request.url).pathname.endsWith(CLOSER_MCP_PATH);
  const metadata = generateProtectedResourceMetadata({
    authServerUrls: [origin],
    resourceUrl: `${origin}${closer ? CLOSER_MCP_PATH : "/api/mcp/mcp"}`,
    additionalMetadata: {
      scopes_supported: closer ? [CLOSER_AGENT_SCOPE] : supportedScopes(),
      bearer_methods_supported: ["header"],
      resource_name: closer ? "Agency Collective — closer tools" : "Agency Collective API",
    },
  });
  return NextResponse.json(metadata, { headers: CORS });
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}
