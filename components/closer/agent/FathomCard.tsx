"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Video } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { useConfirm } from "@/components/ui/use-confirm";
import type { FathomConnectionInfo } from "@/lib/fathom/connection";
import { utc } from "./shared";

/**
 * Connect the closer's OWN Fathom account (OAuth with the agency's Fathom
 * app) so their agent can read call recordings, summaries and transcripts.
 * Connect is a top-level navigation (Fathom's consent screen and back).
 */
export function FathomCard({ info }: { info: FathomConnectionInfo | undefined }) {
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const disconnect = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/closer/fathom", { method: "DELETE" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Couldn't disconnect");
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["closer-agent"] }),
    onError: (err) => setError(err instanceof Error ? err.message : "Couldn't disconnect"),
  });

  const state = !info
    ? null
    : !info.configured
      ? { tone: "neutral" as const, label: "Not set up" }
      : !info.connected
        ? { tone: "neutral" as const, label: "Not connected" }
        : info.status === "reauth_required"
          ? { tone: "warning" as const, label: "Reconnect needed" }
          : { tone: "success" as const, label: "Connected" };

  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-3 space-y-0">
        <div className="min-w-0 space-y-1.5">
          <CardTitle className="flex items-center gap-2 text-base">
            <Video className="size-4 shrink-0" /> Fathom
          </CardTitle>
          <CardDescription>Lets your agent read your call recordings, summaries and transcripts.</CardDescription>
        </div>
        {state && <StatusBadge tone={state.tone} className="shrink-0">{state.label}</StatusBadge>}
      </CardHeader>
      <CardContent className="space-y-3">
        {info && !info.configured && (
          <p className="text-sm text-muted-foreground">The agency hasn&apos;t set up its Fathom app yet — ask an admin.</p>
        )}
        {info?.configured && info.status === "reauth_required" && (
          <p className="text-sm text-muted-foreground">Fathom stopped accepting the saved access. Connect again to continue.</p>
        )}
        {info?.configured && info.connected && info.connectedAt && info.status !== "reauth_required" && (
          <p className="text-sm text-muted-foreground">
            Connected {utc(info.connectedAt).toLocaleDateString()}.
            Only your own recordings (and ones shared with you) are visible.
          </p>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {info?.configured && (
          <div className="flex flex-wrap gap-2">
            {(!info.connected || info.status === "reauth_required") && (
              <a href="/api/closer/fathom/connect" className={buttonVariants({ size: "sm" })}>
                {info.connected ? "Reconnect Fathom" : "Connect Fathom"}
              </a>
            )}
            {info.connected && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disconnect.isPending}
                onClick={async () => {
                  setError(null);
                  const ok = await confirm({
                    title: "Disconnect Fathom?",
                    description: "Your agent won't be able to read your recordings until you connect again.",
                    confirmText: "Disconnect",
                    destructive: true,
                  });
                  if (ok) disconnect.mutate();
                }}
              >
                {disconnect.isPending && <Loader2 className="animate-spin" />}
                Disconnect
              </Button>
            )}
          </div>
        )}
      </CardContent>
      {dialog}
    </Card>
  );
}
