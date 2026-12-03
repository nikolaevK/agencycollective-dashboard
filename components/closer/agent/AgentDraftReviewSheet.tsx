"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { useConfirm } from "@/components/ui/use-confirm";
import { useToast } from "@/components/providers/ToastProvider";
import { UnifiedDealForm } from "@/components/shared/UnifiedDealForm";
import { parseServiceCategory } from "@/lib/serviceCategory";
import type { DealDraft } from "@/lib/dealDrafts";
import type { DraftEvidence } from "@/lib/dealDraftEvidence";
import type { AgentInvoicePreview } from "@/lib/closerAgent/drafts";
import { EVIDENCE_FIELD_LABEL, EVIDENCE_SOURCE_LABEL, formatCents } from "./shared";

interface DraftDetail {
  draft: DealDraft;
  invoicePreview: AgentInvoicePreview | null;
}

function EvidenceList({ evidence }: { evidence: DraftEvidence[] }) {
  if (evidence.length === 0) {
    return <p className="text-sm text-muted-foreground">Your agent didn&apos;t cite sources — check every field.</p>;
  }
  return (
    <ul className="space-y-2">
      {evidence.map((e, i) => (
        <li key={i} className="rounded-xl border bg-muted/30 p-3 text-sm">
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            <span className="font-medium">{EVIDENCE_FIELD_LABEL[e.field]}</span>
            <Badge variant="outline" className="font-normal">
              {EVIDENCE_SOURCE_LABEL[e.source]}
              {e.at ? ` · ${e.at}` : ""}
            </Badge>
            {e.url && (
              <a
                href={e.url}
                target="_blank"
                rel="noreferrer noopener"
                className="relative inline-flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-x-1 [@media(pointer:coarse)]:after:-inset-y-2.5 [@media(pointer:coarse)]:after:content-['']"
              >
                Open <ExternalLink className="size-3" />
              </a>
            )}
          </div>
          <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{e.detail}</p>
        </li>
      ))}
    </ul>
  );
}

/**
 * Review one of the closer's agent drafts: what the agent proposes (in the
 * normal deal form, editable), where each value came from, and what the
 * invoice will look like. Submit creates the deal; Discard keeps a rejected
 * record (with the reason) the agent can read.
 */
export function AgentDraftReviewSheet({ draftId, onClose }: { draftId: string | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { toastSuccess } = useToast();
  const { confirm, dialog } = useConfirm();
  const [dirty, setDirty] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardNote, setDiscardNote] = useState("");

  const query = useQuery<DraftDetail>({
    queryKey: ["closer-deal-drafts", "detail", draftId],
    queryFn: async () => {
      const res = await fetch(`/api/closer/deal-drafts/${encodeURIComponent(draftId!)}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Couldn't load the draft");
      return json as DraftDetail;
    },
    enabled: !!draftId,
    // A refetch re-seeds the form (keyed by updatedAt) — only on request.
    refetchOnWindowFocus: false,
  });

  const discard = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/closer/deal-drafts/${encodeURIComponent(draftId!)}/discard`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: discardNote.trim() || null }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Couldn't discard");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["closer-deal-drafts"] });
      queryClient.invalidateQueries({ queryKey: ["closer-agent"] });
      toastSuccess("Draft discarded");
      reset();
      onClose();
    },
  });

  function reset() {
    setDirty(false);
    setDiscarding(false);
    setDiscardNote("");
  }

  async function requestClose() {
    if (submitting || discard.isPending) return;
    if (dirty && !(await confirm({ title: "Discard your edits?", confirmText: "Discard edits", destructive: true }))) return;
    reset();
    onClose();
  }

  const draft = query.data?.draft;
  const pending = draft?.status === "pending";
  const snap = draft?.eventSnapshot;

  return (
    <Sheet open={!!draftId} onOpenChange={(open) => !open && requestClose()}>
      <SheetContent className="w-full overflow-y-auto overscroll-contain p-0 sm:max-w-2xl">
        <SheetHeader className="border-b pr-14">
          <SheetTitle className="[overflow-wrap:anywhere]">{draft?.fields.clientName ?? "Deal draft"}</SheetTitle>
          <SheetDescription>
            {snap?.start
              ? `Call “${snap.title ?? "Untitled"}” · ${new Date(snap.start).toLocaleString()}`
              : "Not tied to a calendar call"}
          </SheetDescription>
          {draft && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <StatusBadge tone={pending ? "warning" : draft.status === "approved" ? "success" : "danger"}>
                {pending ? "Waiting for you" : draft.status === "approved" ? "Submitted" : "Discarded"}
              </StatusBadge>
              <span className="text-xs text-muted-foreground">by {draft.createdByName ?? "your agent"}</span>
              {pending && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={query.isFetching || submitting}
                  onClick={async () => {
                    if (dirty && !(await confirm({ title: "Reload and lose your edits?", confirmText: "Reload", destructive: true }))) return;
                    setDirty(false);
                    query.refetch();
                  }}
                >
                  <RefreshCw className={query.isFetching ? "animate-spin" : undefined} /> Reload
                </Button>
              )}
            </div>
          )}
        </SheetHeader>

        <div className="space-y-6 p-4 sm:p-6">
          {query.isLoading && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Loading…
            </div>
          )}
          {query.isError && (
            <p role="alert" className="text-sm text-destructive">
              {query.error instanceof Error ? query.error.message : "Couldn't load the draft"}
            </p>
          )}

          {draft && (
            <>
              {draft.note && (
                <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
                  <p className="mb-1 font-medium">From your agent</p>
                  <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{draft.note}</p>
                </section>
              )}

              {!pending && (
                <section className="space-y-2 text-sm">
                  {draft.status === "approved" ? (
                    <p>Submitted{draft.reviewedByName ? ` by ${draft.reviewedByName}` : ""} — the deal is in your deals list.</p>
                  ) : (
                    <p>Discarded{draft.reviewedByName ? ` by ${draft.reviewedByName}` : ""}.</p>
                  )}
                  {draft.reviewNote && <p className="text-muted-foreground">“{draft.reviewNote}”</p>}
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl border p-3">
                    <dt className="text-muted-foreground">Value</dt>
                    <dd>{formatCents(draft.fields.dealValue)}</dd>
                    <dt className="text-muted-foreground">Status</dt>
                    <dd>{draft.fields.status.replace(/_/g, " ")}</dd>
                    <dt className="text-muted-foreground">Services</dt>
                    <dd>{parseServiceCategory(draft.fields.serviceCategory).join(", ") || "—"}</dd>
                  </dl>
                </section>
              )}

              <section className="space-y-2">
                <h3 className="text-sm font-medium">Where it came from</h3>
                <EvidenceList evidence={draft.evidence} />
              </section>

              {pending && query.data?.invoicePreview && (
                <section className="space-y-2">
                  <h3 className="text-sm font-medium">Invoice it will create (draft — nothing is sent)</h3>
                  <ul className="divide-y rounded-xl border text-sm">
                    {query.data.invoicePreview.items.map((item, i) => (
                      <li key={i} className="flex items-baseline justify-between gap-3 px-3 py-2">
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {item.name}
                          {item.quantity !== 1 ? ` × ${item.quantity}` : ""}
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatCents(item.unitPriceCents * item.quantity)}
                        </span>
                      </li>
                    ))}
                    <li className="flex justify-between px-3 py-2 font-medium">
                      <span>Total</span>
                      <span className="tabular-nums">
                        {formatCents(query.data.invoicePreview.totalCents)}
                      </span>
                    </li>
                  </ul>
                </section>
              )}

              {pending && (
                <section className="space-y-3">
                  <h3 className="text-sm font-medium">Review and submit</h3>
                  <UnifiedDealForm
                    key={`${draft.id}:${draft.updatedAt}`}
                    mode="create"
                    context="agent-draft"
                    agentDraft={{ id: draft.id, baseUpdatedAt: draft.updatedAt }}
                    initialData={{
                      clientName: draft.fields.clientName,
                      clientUserId: draft.fields.clientUserId,
                      clientEmail: draft.fields.clientEmail,
                      dealValue: draft.fields.dealValue,
                      closingDate: draft.fields.closingDate,
                      serviceCategory: draft.fields.serviceCategory,
                      industry: draft.fields.industry,
                      status: draft.fields.status,
                      notes: draft.fields.notes,
                      paymentType: draft.fields.paymentType,
                      brandName: draft.fields.brandName,
                      website: draft.fields.website,
                      additionalCcEmails: draft.fields.additionalCcEmails,
                    }}
                    onDirtyChange={setDirty}
                    onPendingChange={setSubmitting}
                    onCancel={requestClose}
                    onSuccess={() => {
                      toastSuccess("Deal submitted");
                      reset();
                      onClose();
                    }}
                  />
                </section>
              )}

              {pending && (
                <section className="space-y-2 border-t pt-4">
                  {!discarding ? (
                    <Button type="button" variant="ghost" size="sm" className="text-destructive" onClick={() => setDiscarding(true)} disabled={submitting}>
                      Discard this draft
                    </Button>
                  ) : (
                    <div className="space-y-2">
                      <label htmlFor="discard-note" className="text-sm font-medium">
                        Why? (optional — your agent can read this)
                      </label>
                      <Textarea
                        id="discard-note"
                        value={discardNote}
                        onChange={(e) => setDiscardNote(e.target.value)}
                        maxLength={2000}
                        rows={2}
                        placeholder="e.g. wrong call, the lead didn't buy"
                      />
                      {discard.isError && (
                        <p role="alert" className="text-sm text-destructive">
                          {discard.error instanceof Error ? discard.error.message : "Couldn't discard"}
                        </p>
                      )}
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" variant="destructive" size="sm" disabled={discard.isPending} onClick={() => discard.mutate()}>
                          {discard.isPending && <Loader2 className="animate-spin" />}
                          Discard draft
                        </Button>
                        <Button type="button" variant="ghost" size="sm" onClick={() => setDiscarding(false)} disabled={discard.isPending}>
                          Keep it
                        </Button>
                      </div>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </SheetContent>
      {dialog}
    </Sheet>
  );
}
