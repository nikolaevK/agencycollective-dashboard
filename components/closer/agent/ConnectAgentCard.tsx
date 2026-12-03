"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, KeyRound, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useConfirm } from "@/components/ui/use-confirm";
import { draftRecentCallsPrompt } from "@/lib/closerAgent/instructions";
import type { CloserAgentToken } from "@/lib/closerAgentTokens";
import { CopyButton, utc } from "./shared";

/**
 * How a closer connects their own agent to the closer MCP: Claude apps via a
 * custom connector (OAuth — sign in + approve), anything else with a bearer
 * token minted here (shown once). Lists live connections with revoke.
 */
export function ConnectAgentCard({ mcpUrl, tokens }: { mcpUrl: string | undefined; tokens: CloserAgentToken[] }) {
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: async (tokenName: string) => {
      const res = await fetch("/api/closer/agent/tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: tokenName }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.token) throw new Error(json.error ?? "Couldn't create the token");
      return { name: tokenName, token: String(json.token) };
    },
    onSuccess: (result) => {
      setCreated(result);
      setName("");
      queryClient.invalidateQueries({ queryKey: ["closer-agent"] });
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Couldn't create the token"),
  });

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/closer/agent/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Couldn't revoke");
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["closer-agent"] }),
    onError: (err) => setError(err instanceof Error ? err.message : "Couldn't revoke"),
  });

  const command = created && mcpUrl
    ? `claude mcp add --transport http agency-closer ${mcpUrl} --header "Authorization: Bearer ${created.token}"`
    : null;

  return (
    <Card>
      <CardHeader className="space-y-1.5">
        <CardTitle className="flex items-center gap-2 text-base">
          <Bot className="size-4 shrink-0" /> Connect your agent
        </CardTitle>
        <CardDescription>
          Your agent reads the sales calendar, GHL contacts and messages, and your Fathom calls, then prepares deal
          drafts for you to review here. It can&apos;t submit deals, send anything or change GHL.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="space-y-2">
          <p className="text-sm font-medium">Server URL</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <code className="min-w-0 flex-1 rounded-lg bg-muted px-3 py-2 font-mono text-xs [overflow-wrap:anywhere]">
              {mcpUrl ?? "…"}
            </code>
            {mcpUrl && <CopyButton value={mcpUrl} />}
          </div>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Claude (web, desktop or mobile)</p>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li>Settings → Connectors → Add custom connector.</li>
            <li>Name it (e.g. “Agency Collective closer”), paste the server URL, leave the OAuth fields empty.</li>
            <li>Click Connect and approve on the page that opens (you must be signed in here).</li>
            <li>In a chat, ask “Draft the deal for my call with …” or pick the draft_recent_calls prompt.</li>
          </ol>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Claude Code or another MCP client</p>
          <p className="text-sm text-muted-foreground">Create a token, then add the server with it.</p>
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              if (name.trim()) create.mutate(name.trim());
            }}
          >
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Token name, e.g. Claude Code on my laptop"
              maxLength={100}
              aria-label="Token name"
              className="sm:flex-1"
            />
            <Button type="submit" size="sm" className="sm:h-9" disabled={!name.trim() || create.isPending}>
              {create.isPending ? <Loader2 className="animate-spin" /> : <KeyRound className="size-3.5" />}
              Create token
            </Button>
          </form>
          {/* Shown even without the server URL (its load failed): the token
              exists now and this is the only time it can be copied. */}
          {created && (
            <div className="space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-3">
              <p className="text-sm font-medium">“{created.name}” — copy it now, it won&apos;t be shown again.</p>
              <code className="block rounded-lg bg-background px-3 py-2 font-mono text-xs [overflow-wrap:anywhere]">
                {command ?? created.token}
              </code>
              <div className="flex flex-wrap gap-2">
                {command && <CopyButton value={command} label="Copy command" />}
                <CopyButton value={created.token} label={command ? "Copy token only" : "Copy token"} />
                <Button type="button" variant="ghost" size="sm" onClick={() => setCreated(null)}>
                  Done
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Ready-made request</p>
          <p className="text-sm text-muted-foreground">Paste into your agent to draft every recent call without a deal.</p>
          <CopyButton value={draftRecentCallsPrompt(2)} label="Copy prompt" />
        </div>

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

        <div className="space-y-2">
          <p className="text-sm font-medium">Connected agents</p>
          {tokens.length === 0 ? (
            <p className="text-sm text-muted-foreground">None yet.</p>
          ) : (
            <ul className="divide-y rounded-xl border">
              {tokens.map((t) => (
                <li key={t.id} className="flex items-center gap-3 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-medium [overflow-wrap:anywhere]">
                      {t.name}
                      <Badge variant="outline" className="font-normal">
                        {t.createdVia === "oauth" ? "Connector" : "Token"}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t.lastUsedAt
                        ? `Last used ${utc(t.lastUsedAt).toLocaleString()} · ${t.requestCount} call${t.requestCount === 1 ? "" : "s"}`
                        : "Never used"}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Revoke ${t.name}`}
                    disabled={revoke.isPending}
                    onClick={async () => {
                      setError(null);
                      const ok = await confirm({
                        title: `Revoke “${t.name}”?`,
                        description: "That agent loses access immediately.",
                        confirmText: "Revoke",
                        destructive: true,
                      });
                      if (ok) revoke.mutate(t.id);
                    }}
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
      {dialog}
    </Card>
  );
}
