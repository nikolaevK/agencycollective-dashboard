"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleSlash, Loader2, RefreshCw, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { getSubAccount, isValidSubAccountId } from "@/lib/ghl/subAccounts";

interface GhlSyncPayload {
  configured: boolean;
  /** POST only: false when the deal had nothing to mirror yet. */
  ran?: boolean;
  sync: {
    state: "synced" | "not_in_ghl" | "failed";
    detail: string | null;
    subAccountId: string | null;
    via: string | null;
    syncedAt: string | null;
    updatedAt: string | null;
  } | null;
}

const VIA_LABEL: Record<string, string> = {
  event: "matched by the calendar event",
  related_deal: "matched through the lead's earlier deal",
  email: "matched by the client email",
};

/**
 * What the last GHL sync did for this deal's lead, and a way to run it again:
 * whether a contact was found, whether its proposal fields / opportunity /
 * tags took the update, and — when a write failed — which part. Renders
 * nothing when GHL isn't connected, or the deal has no recorded sync and
 * nothing went out yet (`offerFirstSync` — a proposal sent before outcomes
 * were recorded still gets a "Sync now").
 */
export function DealGhlSyncPanel({ dealId, offerFirstSync = false }: { dealId: string; offerFirstSync?: boolean }) {
  const queryClient = useQueryClient();
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const queryKey = ["deal-ghl-sync", dealId];

  const { data } = useQuery<GhlSyncPayload | null>({
    queryKey,
    queryFn: async () => {
      const res = await fetch(`/api/admin/deals/${dealId}/ghl-sync`);
      if (!res.ok) return null;
      return (await res.json()).data ?? null;
    },
    staleTime: 15_000,
  });

  if (!data?.configured) return null;
  if (!data.sync && !offerFirstSync) return null;
  const sync = data.sync;

  async function runSync() {
    setSyncing(true);
    setNote(null);
    try {
      const res = await fetch(`/api/admin/deals/${dealId}/ghl-sync`, { method: "POST" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNote(json.error || "The sync couldn't be started. Try again.");
        return;
      }
      queryClient.setQueryData(queryKey, json.data ?? null);
      if (json.data?.ran === false) setNote("Nothing to sync — this deal has no contract out and no pipeline move pending.");
      queryClient.invalidateQueries({ queryKey: ["admin-deals"] });
    } catch {
      setNote("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setSyncing(false);
    }
  }

  const state = sync?.state ?? null;
  const account =
    sync?.subAccountId && isValidSubAccountId(sync.subAccountId) ? getSubAccount(sync.subAccountId).label : null;
  const Icon = state === "synced" ? CheckCircle2 : state === "failed" ? XCircle : CircleSlash;
  const headline =
    state === "synced"
      ? "GHL is up to date"
      : state === "failed"
        ? "The last GHL update didn't fully land"
        : state === "not_in_ghl"
          ? "This lead wasn't found in GHL"
          : "No GHL sync recorded for this deal yet";
  const detail =
    state === "synced"
      ? [account, sync?.via ? VIA_LABEL[sync.via] : null].filter(Boolean).join(" · ")
      : (sync?.detail ?? null);
  const when = state === "synced" ? (sync?.syncedAt ?? null) : (sync?.updatedAt ?? null);

  return (
    <div className="flex items-start gap-3 rounded-2xl bg-muted/50 px-4 py-3">
      <Icon
        className={cn(
          "mt-0.5 size-4 shrink-0",
          state === "synced" && "text-emerald-600 dark:text-emerald-400",
          state === "failed" && "text-destructive",
          state !== "synced" && state !== "failed" && "text-muted-foreground"
        )}
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-xs font-medium text-foreground">{headline}</p>
        {detail && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>}
        {when && (
          <p className="text-xs text-muted-foreground">
            {/* SQLite stamps are zone-less UTC; ISO stamps carry their own zone. */}
            {new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(when) ? when : `${when.replace(" ", "T")}Z`).toLocaleString()}
          </p>
        )}
        {note && <p className="text-xs text-foreground">{note}</p>}
      </div>
      <Button type="button" variant="outline" size="sm" onClick={runSync} disabled={syncing} className="shrink-0">
        {syncing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
        {state === "synced" ? "Sync again" : state ? "Retry" : "Sync now"}
      </Button>
    </div>
  );
}
