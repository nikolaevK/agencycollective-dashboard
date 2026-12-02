"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { X, Send, ExternalLink, Loader2, FileSignature, CheckCircle2, AlertCircle, RefreshCw } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useDealContract } from "@/hooks/useDealContract";
import { useAdditionalContracts } from "@/hooks/useAdditionalContracts";
import { useEscapeKey } from "@/hooks/useEscapeKey";
import { StatusBadge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { dialogOverlayClass } from "@/components/ui/dialog";
import { sheetPanelClass } from "@/components/ui/sheet";
import { useConfirm } from "@/components/ui/use-confirm";
import { cn } from "@/lib/utils";

interface Props {
  dealId: string | null;
  clientEmail?: string | null;
  onClose: () => void;
  isAdmin?: boolean;
}

// `dot` = the status badge's dot color.
const STATUS_INFO: Record<string, { label: string; tone: BadgeTone; icon: typeof CheckCircle2 }> = {
  pending: { label: "Pending", tone: "warning", icon: FileSignature },
  sent: { label: "Sent — Awaiting Signature", tone: "info", icon: FileSignature },
  viewed: { label: "Viewed by Client", tone: "info", icon: FileSignature },
  signed: { label: "Signed", tone: "success", icon: CheckCircle2 },
  expired: { label: "Expired", tone: "danger", icon: AlertCircle },
  declined: { label: "Declined", tone: "danger", icon: AlertCircle },
};

export function DealContractDrawer({ dealId, clientEmail, onClose, isAdmin }: Props) {
  const { data: contract, isLoading } = useDealContract(dealId);
  // The queue's badge speaks for ALL of a deal's contracts (any one signed =
  // signed), so this drawer lists every one of them, not just the first.
  const { data: additionalContracts = [] } = useAdditionalContracts(dealId);
  const [resending, setResending] = useState(false);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resendSuccess, setResendSuccess] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();

  // Blocked mid-send (Escape, backdrop and ×) so closing can't drop the
  // result of an email in flight.
  function requestClose() {
    if (!resending) onClose();
  }
  // Stays registered while sending (requestClose no-ops) so Escape is absorbed
  // here instead of falling through to whatever layer sits underneath.
  useEscapeKey(requestClose);

  async function handleResend() {
    if (!dealId || !clientEmail) return;
    // This emails the client immediately — confirm the recipient first.
    const verb = contract ? "Resend" : "Send";
    if (
      !(await confirm({
        title: `${verb} the contract to ${clientEmail}?`,
        description: "They'll get a new signing email right away.",
        confirmText: verb,
      }))
    )
      return;
    setResending(true);
    setResendError(null);
    setResendSuccess(null);
    try {
      const res = await fetch("/api/admin/deal-contracts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dealId, email: clientEmail }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        setResendError(json.error || "Failed to send contract");
        return;
      }
      setResendSuccess(`Contract sent to ${clientEmail}`);
      queryClient.invalidateQueries({ queryKey: ["deal-contract", dealId] });
      queryClient.invalidateQueries({ queryKey: ["closer-deals"] });
      queryClient.invalidateQueries({ queryKey: ["closer-stats"] });
      // Sending moves a closed deal to pending_signature — refresh the queue.
      queryClient.invalidateQueries({ queryKey: ["admin-deals"] });
      queryClient.invalidateQueries({ queryKey: ["admin-deal-queue-metrics"] });
      queryClient.invalidateQueries({ queryKey: ["admin-all-deals"] });
      queryClient.invalidateQueries({ queryKey: ["closer-detail"] });
    } catch {
      setResendError("Network error");
    } finally {
      setResending(false);
    }
  }

  /** Re-pull a contract's status from DocuSeal — the first contract, or an
   *  additional one by id — and report what the GHL re-mirror did. */
  async function handleSync(additionalContractId?: string) {
    if (!dealId) return;
    setSyncing(true);
    setSyncMessage(null);
    try {
      const res = await fetch("/api/admin/deal-contracts/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(additionalContractId ? { additionalContractId } : { dealId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSyncMessage(json.error || "Sync failed");
        return;
      }
      const data = json.data ?? {};
      const parts: string[] = [
        data.note
          ? data.note
          : data.changed
            ? `Status updated: ${data.previousStatus} → ${data.currentStatus}`
            : "Already up to date",
      ];
      // `ghl` is absent while the GHL update is still running in the background.
      if (data.ghl?.state === "synced") parts.push("GHL updated");
      else if (data.ghl?.state === "not_in_ghl") parts.push("lead not found in GHL");
      else if (data.ghl?.state === "failed") parts.push(`GHL update failed${data.ghl.detail ? ` (${data.ghl.detail})` : ""}`);
      setSyncMessage(parts.join(" · "));
      queryClient.invalidateQueries({ queryKey: ["deal-contract", dealId] });
      queryClient.invalidateQueries({ queryKey: ["deal-additional-contracts", dealId] });
      queryClient.invalidateQueries({ queryKey: ["closer-deals"] });
      queryClient.invalidateQueries({ queryKey: ["admin-all-deals"] });
      queryClient.invalidateQueries({ queryKey: ["admin-deals"] });
    } catch {
      setSyncMessage("Network error");
    } finally {
      setSyncing(false);
    }
  }

  const statusInfo = contract ? STATUS_INFO[contract.status] ?? STATUS_INFO.pending : null;
  const StatusIcon = statusInfo?.icon ?? FileSignature;

  // Rendered into <body> (like the invoice drawer) so the confirm dialog
  // stacks above it and it stacks above the app chrome.
  const drawer = (
    <>
      <div className={dialogOverlayClass} onClick={requestClose} />
      <div
        className={cn(
          sheetPanelClass,
          "fixed inset-y-0 right-0 z-50 h-full w-full max-w-md overflow-y-auto overscroll-contain border-l"
        )}
      >
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-center justify-between border-b bg-popover px-4 py-4 sm:px-6">
          <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight text-foreground">
            <FileSignature className="size-4 text-muted-foreground" />
            Contract
          </h2>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={requestClose}
            disabled={resending}
            aria-label="Close"
            className="-mr-2 text-muted-foreground"
          >
            <X />
          </Button>
        </div>

        <div className="space-y-6 p-4 sm:p-6">
          {isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : !contract ? (
            <div className="text-center py-12">
              <FileSignature className="h-10 w-10 mx-auto text-muted-foreground/50 mb-3" />
              <p className="text-sm text-muted-foreground">No contract for this deal</p>
              {isAdmin && (
                <>
                  <Button
                    onClick={handleResend}
                    disabled={resending || !clientEmail}
                    className="mt-4"
                  >
                    {resending ? <Loader2 className="animate-spin" /> : <Send />}
                    Send Contract
                  </Button>
                  <RecipientNote email={clientEmail} className="mt-2" />
                </>
              )}
              {resendError && <p className="mt-2 text-xs text-destructive">{resendError}</p>}
              {resendSuccess && <p className="mt-2 text-xs text-emerald-600 dark:text-emerald-400">{resendSuccess}</p>}
            </div>
          ) : (
            <>
              {/* Status */}
              <Card>
                <CardContent className="flex items-start gap-3 p-4 md:p-4">
                  <StatusIcon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                  <div className="space-y-1.5">
                    <StatusBadge tone={statusInfo?.tone}>{statusInfo?.label}</StatusBadge>
                    {contract.sentAt && (
                      <p className="text-xs text-muted-foreground">
                        Sent {new Date(contract.sentAt).toLocaleDateString()}
                      </p>
                    )}
                    {contract.signedAt && (
                      <p className="text-xs text-emerald-600 dark:text-emerald-400">
                        Signed {new Date(contract.signedAt).toLocaleDateString()}
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Details */}
              <div className="space-y-4">
                {contract.clientEmail && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground">Client Email</p>
                    <p className="text-sm text-foreground break-all">{contract.clientEmail}</p>
                  </div>
                )}

                {contract.signingUrl && contract.status !== "signed" && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground">Signing Link</p>
                    <a
                      href={contract.signingUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline"
                    >
                      <ExternalLink className="size-3.5 text-muted-foreground" />
                      Open signing page
                    </a>
                  </div>
                )}

                {contract.documentUrls && contract.documentUrls.length > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground">Signed Documents</p>
                    <div className="space-y-1">
                      {contract.documentUrls.map((url, i) => (
                        <a
                          key={i}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline"
                        >
                          <ExternalLink className="size-3.5 text-muted-foreground" />
                          Document {i + 1}
                        </a>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Actions */}
              {isAdmin && (
                <div className="space-y-3 border-t pt-4">
                  <div className="flex flex-wrap items-center gap-2">
                    {contract.status !== "signed" && (
                      <Button
                        onClick={handleResend}
                        disabled={resending || !clientEmail}
                      >
                        {resending ? <Loader2 className="animate-spin" /> : <Send />}
                        Resend Contract
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      onClick={() => handleSync()}
                      disabled={syncing}
                    >
                      {syncing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                      Sync Status
                    </Button>
                  </div>
                  {contract.status !== "signed" && <RecipientNote email={clientEmail} />}
                  {resendError && <p className="text-xs text-destructive">{resendError}</p>}
                  {resendSuccess && <p className="text-xs text-emerald-600 dark:text-emerald-400">{resendSuccess}</p>}
                  {syncMessage && <p className="text-xs text-muted-foreground">{syncMessage}</p>}
                </div>
              )}
            </>
          )}

          {/* The deal's other contracts — any of them being signed settles
              the deal, so they're shown with their own status and link. */}
          {additionalContracts.length > 0 && (
            <div className="space-y-3 border-t pt-4">
              <p className="text-xs font-medium text-muted-foreground">Other contracts on this deal</p>
              {additionalContracts.map((ac, i) => {
                const info = STATUS_INFO[ac.status] ?? STATUS_INFO.pending;
                return (
                  <Card key={ac.id}>
                    <CardContent className="space-y-2 p-4 md:p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">Contract {i + 2}</span>
                        <StatusBadge tone={info.tone}>{info.label}</StatusBadge>
                      </div>
                      {ac.sentAt && (
                        <p className="text-xs text-muted-foreground">Sent {new Date(ac.sentAt).toLocaleDateString()}</p>
                      )}
                      {ac.signedAt && (
                        <p className="text-xs text-emerald-600 dark:text-emerald-400">
                          Signed {new Date(ac.signedAt).toLocaleDateString()}
                        </p>
                      )}
                      {ac.signingUrl && ac.status !== "signed" && ac.status !== "pending" && (
                        <a
                          href={ac.signingUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline"
                        >
                          <ExternalLink className="size-3.5 text-muted-foreground" />
                          Open signing page
                        </a>
                      )}
                      {ac.documentUrls?.map((url, d) => (
                        <a
                          key={d}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline"
                        >
                          <ExternalLink className="size-3.5 text-muted-foreground" />
                          Signed document {d + 1}
                        </a>
                      ))}
                      {isAdmin && ac.docusealSubmissionId && (
                        <Button variant="outline" size="sm" onClick={() => handleSync(ac.id)} disabled={syncing}>
                          {syncing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                          Sync Status
                        </Button>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
              {!contract && syncMessage && <p className="text-xs text-muted-foreground">{syncMessage}</p>}
              <p className="text-xs text-muted-foreground">
                Resend, replace or delete these from the deal&apos;s invoice drawer.
              </p>
            </div>
          )}
        </div>
      </div>
      {dialog}
    </>
  );

  return typeof document === "undefined" ? drawer : createPortal(drawer, document.body);
}

/** Where Send/Resend will email — the deal's current client email, which can
 *  differ from the address an earlier send went to. */
function RecipientNote({ email, className }: { email?: string | null; className?: string }) {
  return email ? (
    <p className={cn("text-xs text-muted-foreground", className)}>
      Sends to <span className="font-medium text-foreground break-all">{email}</span>
    </p>
  ) : (
    <p className={cn("text-xs text-amber-600 dark:text-amber-400", className)}>
      No client email on this deal — edit the deal to add one.
    </p>
  );
}
