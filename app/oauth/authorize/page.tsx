import { getAdminSession } from "@/lib/adminSession";
import { getCloserSession } from "@/lib/closerSession";
import { getActiveCloserFromSession } from "@/lib/closerGuards";
import { findOAuthClient } from "@/lib/oauth";
import { CLOSER_MCP_PATH } from "@/lib/closerAgent/instructions";
import { CloserOAuthConsentForm } from "@/components/oauth/CloserOAuthConsentForm";
import { OAuthConsent } from "@/components/oauth/OAuthConsent";
import { OAuthShell } from "@/components/oauth/OAuthShell";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader } from "@/components/ui/card";

export const dynamic = "force-dynamic";

/**
 * OAuth consent page for MCP custom connectors (Claude.ai etc.). Deliberately
 * OUTSIDE the middleware matcher — the login redirect there drops query
 * params, so this page does its own admin-session + `apitokens` permission
 * check and asks a logged-out admin to sign in from another tab and retry.
 * Approval mints a regular api_token (scoped here) bound to a one-time code.
 *
 * The CLOSER MCP (/api/closer-mcp/mcp) shares this authorization server: a
 * request whose RFC 8707 `resource` is that endpoint — or, without one, a
 * browser with only a closer session — gets the closer consent instead
 * (closer portal sign-in, mints an `ac_clsr_` token for that closer).
 */

function ErrorCard({ title, body }: { title: string; body: string }) {
  return (
    <OAuthShell>
      <Card>
        <CardHeader>
          <h1 className="text-lg font-semibold leading-snug">{title}</h1>
          <CardDescription>{body}</CardDescription>
        </CardHeader>
      </Card>
    </OAuthShell>
  );
}

export default async function OAuthAuthorizePage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const param = (key: string): string => {
    const value = searchParams[key];
    return typeof value === "string" ? value : "";
  };

  const clientId = param("client_id");
  const redirectUri = param("redirect_uri");
  const responseType = param("response_type");
  const codeChallenge = param("code_challenge");
  const codeChallengeMethod = param("code_challenge_method") || "S256";
  const state = param("state");

  // Validate BEFORE rendering anything actionable — and never redirect to an
  // unvalidated redirect_uri.
  if (!clientId || !redirectUri || !codeChallenge) {
    return (
      <ErrorCard
        title="Invalid authorization request"
        body="client_id, redirect_uri, and code_challenge are required."
      />
    );
  }
  if (responseType !== "code" || codeChallengeMethod !== "S256") {
    return (
      <ErrorCard
        title="Unsupported authorization request"
        body="Only response_type=code with PKCE S256 is supported."
      />
    );
  }
  const client = await findOAuthClient(clientId);
  if (!client) {
    return (
      <ErrorCard
        title="Unknown client"
        body="This client is not registered. The connector should register itself automatically — try adding it again."
      />
    );
  }
  if (!client.redirectUris.includes(redirectUri)) {
    return (
      <ErrorCard
        title="Redirect URI mismatch"
        body="The redirect_uri does not match the one registered by this client."
      />
    );
  }

  const session = getAdminSession();
  const resource = param("resource").replace(/\/+$/, "");
  const closerFlow = resource ? resource.endsWith(CLOSER_MCP_PATH) : !session && !!getCloserSession();
  if (closerFlow) {
    return (
      <CloserAuthorize
        clientName={client.clientName ?? clientId}
        clientId={clientId}
        redirectUri={redirectUri}
        codeChallenge={codeChallenge}
        state={state}
      />
    );
  }

  if (!session) {
    return (
      <OAuthShell>
        <Card>
          <CardHeader>
            <h1 className="text-lg font-semibold leading-snug">Sign in required</h1>
            <CardDescription>
              <span className="font-medium text-foreground">{client.clientName ?? "An MCP client"}</span>{" "}
              wants to connect to the Agency Collective API. Sign in to the admin dashboard in
              another tab, then reload this page to continue.
            </CardDescription>
          </CardHeader>
          <CardFooter className="flex-wrap gap-2 p-4 pt-0 md:p-6 md:pt-0">
            <a
              href="/?portal=admin"
              target="_blank"
              rel="noreferrer"
              className={buttonVariants()}
            >
              Open admin login
            </a>
            <a href="" className={buttonVariants({ variant: "outline" })}>
              Reload
            </a>
          </CardFooter>
        </Card>
      </OAuthShell>
    );
  }
  if (!session.isSuper && !session.permissions.apitokens) {
    return (
      <ErrorCard
        title="Not allowed"
        body="Your admin account does not have the API Tokens permission required to authorize connectors."
      />
    );
  }

  return (
    <OAuthConsent
      clientName={client.clientName ?? clientId}
      clientId={clientId}
      redirectUri={redirectUri}
      codeChallenge={codeChallenge}
      state={state}
      adminName={session.displayName ?? session.username}
    />
  );
}

async function CloserAuthorize(form: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}) {
  const closer = await getActiveCloserFromSession();
  if (!closer) {
    return (
      <OAuthShell>
        <Card>
          <CardHeader>
            <h1 className="text-lg font-semibold leading-snug">Sign in required</h1>
            <CardDescription>
              <span className="font-medium text-foreground">{form.clientName}</span> wants to connect to your
              Agency Collective closer tools. Sign in to the closer portal in another tab, then reload this page.
            </CardDescription>
          </CardHeader>
          <CardFooter className="flex-wrap gap-2 p-4 pt-0 md:p-6 md:pt-0">
            <a href="/?portal=closer" target="_blank" rel="noreferrer" className={buttonVariants()}>
              Open closer login
            </a>
            <a href="" className={buttonVariants({ variant: "outline" })}>
              Reload
            </a>
          </CardFooter>
        </Card>
      </OAuthShell>
    );
  }
  if (closer.role === "setter") {
    return <ErrorCard title="Not available" body="The AI agent tools are for closers — setter accounts can't connect them." />;
  }
  // The client NAME is whatever its registrant typed — the redirect host is
  // where access actually goes, so show it (and flag anything that isn't a
  // Claude app or this machine) before the closer approves.
  const redirectHost = new URL(form.redirectUri).hostname;
  const knownHost =
    /(^|\.)claude\.(ai|com)$/i.test(redirectHost) || ["localhost", "127.0.0.1", "[::1]"].includes(redirectHost);
  return (
    <OAuthShell className="max-w-lg">
      <Card>
        <CardHeader>
          <h1 className="text-lg font-semibold leading-snug break-words">Connect {form.clientName}</h1>
          <CardDescription>
            Signed in as <span className="font-medium text-foreground">{closer.displayName}</span>. Your agent will be
            able to read the sales calendar, GHL contacts and messages, and your Fathom recordings, and to prepare deal
            drafts that wait for your review. It can&apos;t submit deals, send anything or change GHL. Revoke it any
            time from AI Agent in your portal.
          </CardDescription>
          <p className="pt-2 text-sm [overflow-wrap:anywhere]">
            Access goes to <span className="font-mono font-medium">{redirectHost}</span>
          </p>
          {!knownHost && (
            <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
              That isn&apos;t a Claude app. Only approve if you started this connection yourself from that agent — a
              link someone sent you could hand your leads&apos; data to them.
            </p>
          )}
        </CardHeader>
        <CloserOAuthConsentForm {...form} />
      </Card>
    </OAuthShell>
  );
}
