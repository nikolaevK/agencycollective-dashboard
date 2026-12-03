"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Inbox, Loader2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { useToast } from "@/components/providers/ToastProvider";
import type { DealDraft } from "@/lib/dealDrafts";
import type { CloserAgentToken } from "@/lib/closerAgentTokens";
import type { FathomConnectionInfo } from "@/lib/fathom/connection";
import { ConnectAgentCard } from "./ConnectAgentCard";
import { FathomCard } from "./FathomCard";
import { AgentDraftReviewSheet } from "./AgentDraftReviewSheet";
import { formatCents } from "./shared";

interface AgentStatus {
  mcpUrl: string;
  tokens: CloserAgentToken[];
  fathom: FathomConnectionInfo;
  pendingDrafts: number;
}

const FATHOM_RESULT: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: "Fathom connected" },
  denied: { ok: false, text: "Fathom connection cancelled" },
  expired: { ok: false, text: "The Fathom sign-in expired — try again" },
  not_configured: { ok: false, text: "The agency's Fathom app isn't set up yet" },
  error: { ok: false, text: "Fathom didn't accept the connection — try again" },
};

function DraftRow({ draft, onOpen }: { draft: DealDraft; onOpen: () => void }) {
  const snap = draft.eventSnapshot;
  const tone = draft.status === "pending" ? "warning" : draft.status === "approved" ? "success" : "danger";
  const label = draft.status === "pending" ? "To review" : draft.status === "approved" ? "Submitted" : "Discarded";
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none sm:px-4"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{draft.fields.clientName}</p>
          <p className="truncate text-xs text-muted-foreground">
            {draft.fields.status.replace(/_/g, " ")}
            {draft.fields.dealValue > 0 ? ` · ${formatCents(draft.fields.dealValue)}` : ""}
            {snap?.start ? ` · call ${new Date(snap.start).toLocaleDateString()}` : ""}
          </p>
        </div>
        <StatusBadge tone={tone} className="shrink-0">{label}</StatusBadge>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

/**
 * Closer portal → AI Agent: drafts the closer's agent prepared (review +
 * submit), how to connect the agent, and the Fathom connection.
 */
export function AgentPage() {
  const { toastSuccess, toastError } = useToast();
  const [openId, setOpenId] = useState<string | null>(null);

  // Outcome of the Fathom OAuth round trip (?fathom=…), shown once.
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get("fathom");
    if (!result) return;
    const msg = FATHOM_RESULT[result];
    if (msg) (msg.ok ? toastSuccess : toastError)(msg.text);
    url.searchParams.delete("fathom");
    window.history.replaceState(null, "", url.pathname + url.search);
  }, [toastSuccess, toastError]);

  const status = useQuery<AgentStatus>({
    queryKey: ["closer-agent"],
    queryFn: async () => {
      const res = await fetch("/api/closer/agent");
      if (!res.ok) throw new Error("Couldn't load the agent settings");
      return res.json();
    },
    staleTime: 120_000,
  });

  const drafts = useQuery<DealDraft[]>({
    queryKey: ["closer-deal-drafts", "list"],
    queryFn: async () => {
      const res = await fetch("/api/closer/deal-drafts");
      if (!res.ok) throw new Error("Couldn't load drafts");
      return (await res.json()).drafts;
    },
    staleTime: 30_000,
  });

  const pending = (drafts.data ?? []).filter((d) => d.status === "pending");
  const history = (drafts.data ?? []).filter((d) => d.status !== "pending").slice(0, 20);

  return (
    <main className="flex-1 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-6xl space-y-6 px-4 py-8 md:px-6">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">AI Agent</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Your agent drafts deals from your calls — you check them and submit.
          </p>
        </div>

        <Card>
          <CardHeader className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <Inbox className="size-4 shrink-0" /> Drafts to review
              {pending.length > 0 && <span className="text-muted-foreground">({pending.length})</span>}
            </CardTitle>
            <CardDescription>Nothing reaches the deal queue until you submit it.</CardDescription>
          </CardHeader>
          <CardContent className="p-0 pb-2">
            {drafts.isLoading ? (
              <div className="flex items-center gap-2 px-4 pb-4 text-sm text-muted-foreground sm:px-6">
                <Loader2 className="size-4 animate-spin" /> Loading…
              </div>
            ) : drafts.isError ? (
              <p role="alert" className="px-4 pb-4 text-sm text-destructive sm:px-6">Couldn&apos;t load drafts.</p>
            ) : pending.length === 0 ? (
              <p className="px-4 pb-4 text-sm text-muted-foreground sm:px-6">
                No drafts waiting. Ask your agent to draft the deal for a call.
              </p>
            ) : (
              <ul className="divide-y border-t">
                {pending.map((d) => (
                  <DraftRow key={d.id} draft={d} onOpen={() => setOpenId(d.id)} />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <div className="grid gap-6 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-7">
            <ConnectAgentCard mcpUrl={status.data?.mcpUrl} tokens={status.data?.tokens ?? []} />
          </div>
          <div className="min-w-0 space-y-6 lg:col-span-5">
            <FathomCard info={status.data?.fathom} />
            {history.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Recent drafts</CardTitle>
                </CardHeader>
                <CardContent className="p-0 pb-2">
                  <ul className="divide-y border-t">
                    {history.map((d) => (
                      <DraftRow key={d.id} draft={d} onOpen={() => setOpenId(d.id)} />
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      </div>
      <AgentDraftReviewSheet draftId={openId} onClose={() => setOpenId(null)} />
    </main>
  );
}
