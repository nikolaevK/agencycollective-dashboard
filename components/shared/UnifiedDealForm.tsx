"use client";

import { useEffect, useRef, useState } from "react";
import { DollarSign, Tag, FileText, Send, Building2, Globe, X, Loader2 } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClientAutocomplete } from "@/components/closer/ClientAutocomplete";
import { ServiceMultiSelect } from "@/components/shared/ServiceMultiSelect";
import { INDUSTRIES, DEAL_STATUSES, PAYMENT_TYPES } from "@/components/closers/types";
import { parseServiceCategory, serializeServiceCategory } from "@/lib/serviceCategory";
import { createDealAction } from "@/app/actions/closerDeals";
import { SETTER_TIERS, SETTER_TIER_LABELS, type SetterTier } from "@/lib/appointmentRules";
import type { CreatedDeal } from "@/lib/dealCreation";
import { dealValueRequired } from "@/lib/dealDraftFields";
import type { DealStatus } from "@/lib/deals";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DatePicker } from "@/components/ui/date-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useConfirm } from "@/components/ui/use-confirm";

/** Radix SelectItem can't hold "" — stands in for the empty ("none") option. */
const NONE = "__none__";

/** POST /api/admin/deals result — the new deal and its draft invoice. */
export type AdminCreatedDeal = CreatedDeal;

/** Every deal list/metric an admin deal create or edit can change. */
const ADMIN_DEAL_QUERY_KEYS = [
  "closer-stats",
  "closer-deals",
  "closer-detail",
  "closers-stats",
  "admin-all-deals",
  "admin-all-deals-calendar",
  "admin-deals",
  "admin-deal-queue-metrics",
  // The invoice drawer seeds its recipient from the deal's invoice — an
  // edited client email must not reopen on the old address.
  "deal-invoice",
];

interface CreditOption {
  id: string;
  displayName: string;
}

/** GET /api/admin/deals/create-options — who an admin-entered deal can credit. */
interface AdminCreateOptions {
  house: CreditOption;
  closers: CreditOption[];
  setters: CreditOption[];
}

interface UnifiedDealFormProps {
  mode: "create" | "edit";
  /** "agent-draft": the closer reviewing their agent's deal draft — submits
   *  it (with their edits) through /api/closer/deal-drafts/[id]/submit. */
  context: "closer" | "admin" | "calendar-link" | "agent-draft";
  /** agent-draft only: the draft + the version the form was seeded from. */
  agentDraft?: { id: string; baseUpdatedAt: string };
  initialData?: {
    id?: string;
    clientName?: string;
    clientUserId?: string | null;
    clientEmail?: string | null;
    dealValue?: number; // cents
    closingDate?: string | null;
    serviceCategory?: string | null;
    industry?: string | null;
    status?: string;
    notes?: string | null;
    googleEventId?: string | null;
    paymentType?: string;
    brandName?: string | null;
    website?: string | null;
    additionalCcEmails?: string[];
    setterId?: string | null;
    setterTier?: SetterTier | null;
    noRetainer?: boolean;
  };
  calendarEvent?: {
    id: string;
    title: string;
    date: string; // YYYY-MM-DD
    /** The event's own start / end (ISO) — sent along so GHL can find an
     *  event the calendar hasn't linked yet. */
    start?: string;
    end?: string;
  };
  readOnlyDate?: boolean;
  onSuccess?: () => void;
  onCancel?: () => void;
  /** Fires when the form starts/stops differing from what it mounted with —
   *  lets a hosting modal confirm before discarding edits. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Fires while a submit is in flight — lets a hosting modal block closing. */
  onPendingChange?: (pending: boolean) => void;
  /** Admin create only: the created deal (+ its invoice id) for follow-up. */
  onCreated?: (result: AdminCreatedDeal) => void;
}

export function UnifiedDealForm({
  mode,
  context,
  agentDraft,
  initialData,
  calendarEvent,
  readOnlyDate,
  onSuccess,
  onCancel,
  onDirtyChange,
  onPendingChange,
  onCreated,
}: UnifiedDealFormProps) {
  // Plain state, not useTransition: on React 18 an async transition's
  // isPending clears at the first await, so the button re-enabled mid-request
  // (double submits) and the "Saving..." state never really showed.
  const [isPending, setIsPending] = useState(false);
  // agent-draft: the draft version our OWN failed submit saved (retry from it).
  const [agentDraftBase, setAgentDraftBase] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();

  const [clientName, setClientName] = useState(initialData?.clientName ?? calendarEvent?.title ?? "");
  const [clientUserId, setClientUserId] = useState<string | null>(initialData?.clientUserId ?? null);
  const [clientEmail, setClientEmail] = useState(initialData?.clientEmail ?? "");
  const [dealValue, setDealValue] = useState(
    initialData?.dealValue ? String(initialData.dealValue / 100) : ""
  );
  const [closingDate, setClosingDate] = useState(
    initialData?.closingDate ?? calendarEvent?.date ?? ""
  );
  const [selectedServices, setSelectedServices] = useState<string[]>(
    parseServiceCategory(initialData?.serviceCategory ?? null)
  );
  const [industry, setIndustry] = useState(initialData?.industry ?? "");
  const [status, setStatus] = useState(initialData?.status ?? "closed");
  const [notes, setNotes] = useState(initialData?.notes ?? "");
  const [paymentType, setPaymentType] = useState(initialData?.paymentType ?? "local");
  const [brandName, setBrandName] = useState(initialData?.brandName ?? "");
  const [website, setWebsite] = useState(initialData?.website ?? "");
  const [additionalCcEmails, setAdditionalCcEmails] = useState<string[]>(initialData?.additionalCcEmails ?? []);
  const [ccInputValue, setCcInputValue] = useState("");
  const [ccInputError, setCcInputError] = useState<string | null>(null);
  const ccFieldRef = useRef<HTMLDivElement>(null);
  // Admin-only tier override + no-retainer flag (1099 §3.3, §3.8). Initialized
  // from the deal so the form reflects what the setter picked, but admin has
  // the final say. `setterTier === ""` means "no tier — drops setter from
  // commission for this deal" (setter attribution itself is preserved so
  // history is auditable).
  const [setterTier, setSetterTier] = useState<"" | SetterTier>(initialData?.setterTier ?? "");
  const [noRetainer, setNoRetainer] = useState<boolean>(initialData?.noRetainer ?? false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const showAdminTierFields = context === "admin" && mode === "edit";
  const hasSetter = Boolean(initialData?.setterId);

  // Admin create (Deal queue "New deal"): the admin picks who gets credit —
  // the built-in House closer by default — and an optional setter + tier.
  const adminCreate = context === "admin" && mode === "create";
  const createOptionsQuery = useQuery<AdminCreateOptions>({
    queryKey: ["admin-deal-create-options"],
    queryFn: async () => {
      const res = await fetch("/api/admin/deals/create-options");
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      return json.data;
    },
    enabled: adminCreate,
    staleTime: 5 * 60_000,
  });
  const createOptions = createOptionsQuery.data;
  // "" = the House default (its id arrives with the options).
  const [creditCloserId, setCreditCloserId] = useState("");
  const [creditSetterId, setCreditSetterId] = useState("");
  const effectiveCloserId = creditCloserId || createOptions?.house.id || "";

  // Dirty = any field differs from the values the form mounted with.
  const fieldsKey = JSON.stringify([
    clientName, clientUserId, clientEmail, dealValue, closingDate, selectedServices, industry,
    status, notes, paymentType, brandName, website, additionalCcEmails, ccInputValue, setterTier, noRetainer,
    creditCloserId, creditSetterId,
  ]);
  const [initialFieldsKey] = useState(fieldsKey);
  const dirty = fieldsKey !== initialFieldsKey;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => { onPendingChange?.(isPending); }, [isPending, onPendingChange]);

  // The success banner auto-dismisses so it doesn't linger into the next entry.
  useEffect(() => {
    if (!success) return;
    const t = setTimeout(() => setSuccess(false), 4000);
    return () => clearTimeout(t);
  }, [success]);

  const clientEmailLc = clientEmail.trim().toLowerCase();

  function tryCommitCc(raw: string): boolean {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return false;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) || trimmed.length > 254) {
      setCcInputError("Enter a valid email address");
      return false;
    }
    if (trimmed === clientEmailLc) {
      setCcInputError("That's the client email");
      return false;
    }
    if (additionalCcEmails.includes(trimmed)) {
      setCcInputError("Already added");
      return false;
    }
    if (additionalCcEmails.length >= 10) {
      setCcInputError("Maximum 10 additional CCs");
      return false;
    }
    setAdditionalCcEmails((prev) => [...prev, trimmed]);
    setCcInputValue("");
    setCcInputError(null);
    return true;
  }

  function removeCc(email: string) {
    setAdditionalCcEmails((prev) => prev.filter((e) => e !== email));
    setCcInputError(null);
  }

  function commitCcBatch(tokens: string[]) {
    const next = [...additionalCcEmails];
    const seen = new Set(next);
    let firstError: string | null = null;
    for (const raw of tokens) {
      const v = raw.trim().toLowerCase();
      if (!v) continue;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || v.length > 254) {
        if (firstError === null) firstError = "Some entries were invalid and skipped";
        continue;
      }
      if (v === clientEmailLc) {
        if (firstError === null) firstError = "That's the client email";
        continue;
      }
      if (seen.has(v)) continue;
      if (next.length >= 10) {
        if (firstError === null) firstError = "Maximum 10 additional CCs";
        break;
      }
      next.push(v);
      seen.add(v);
    }
    if (next.length !== additionalCcEmails.length) setAdditionalCcEmails(next);
    setCcInputValue("");
    setCcInputError(firstError);
  }

  const googleEventId = calendarEvent?.id ?? initialData?.googleEventId ?? null;

  function resetForm() {
    setClientName("");
    setClientUserId(null);
    setClientEmail("");
    setDealValue("");
    setClosingDate("");
    setSelectedServices([]);
    setIndustry("");
    setStatus("closed");
    setNotes("");
    setPaymentType("local");
    setBrandName("");
    setWebsite("");
    setAdditionalCcEmails([]);
    setCcInputValue("");
    setCcInputError(null);
    setError(null);
    setSuccess(false);
  }

  async function handleDiscard() {
    if (dirty && !(await confirm({ title: "Discard unsaved changes?", destructive: true, confirmText: "Discard" }))) return;
    resetForm();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (isPending) return;
    setError(null);
    setSuccess(false);

    // A blocked CC is flagged next to the field AND by the submit button, with
    // the field scrolled into view — on a phone the field is far above Submit.
    function blockOnCc(message: string) {
      setCcInputError(message);
      setError(`Additional CCs: ${message}`);
      ccFieldRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
    }

    // Commit any pending CC input (so typed-but-unconfirmed values aren't dropped)
    let ccList = additionalCcEmails;
    if (ccInputValue.trim()) {
      const pending = ccInputValue.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pending) || pending.length > 254) {
        blockOnCc("Enter a valid email address");
        return;
      }
      if (pending === clientEmailLc) {
        blockOnCc("That's the client email");
        return;
      }
      if (!ccList.includes(pending) && ccList.length < 10) {
        ccList = [...ccList, pending];
        setAdditionalCcEmails(ccList);
        setCcInputValue("");
        setCcInputError(null);
      }
    }

    // The client is already the invoice's To: address — a CC of it is a
    // duplicate (e.g. left over from before the email was edited, or legacy
    // data on an older deal). Drop it rather than block an unrelated save;
    // the send route de-dupes it anyway.
    if (clientEmailLc && ccList.includes(clientEmailLc)) {
      ccList = ccList.filter((e) => e !== clientEmailLc);
      setAdditionalCcEmails(ccList);
    }
    const trimmedEmail = clientEmail.trim();

    // Validation
    if (!clientName.trim()) {
      setError("Client name is required");
      return;
    }
    if (adminCreate) {
      if (!effectiveCloserId) {
        setError(createOptionsQuery.isError ? "Couldn't load closers — close and try again" : "Still loading closers…");
        return;
      }
      if (creditSetterId && !setterTier) {
        setError("Pick the setter's tier (or remove the setter)");
        return;
      }
    }
    // A value is needed once the deal reaches the admin queue (it's invoiced
    // from it); a follow-up or rescheduled deal can be saved without one.
    if (dealValueRequired(status as DealStatus)) {
      const dv = parseFloat(dealValue) || 0;
      if (dv <= 0) {
        setError("Deal value must be greater than 0");
        return;
      }
    }

    // Admin downgrade guard: changing a deal from a visible status
    // (closed / pending_signature) to a hidden one (rescheduled / follow_up
    // / not_closed) makes it disappear from the admin queue. Confirm only
    // after validation passes so the admin doesn't accept the warning and
    // then have it re-prompt on the next attempt.
    const ADMIN_HIDDEN = new Set(["rescheduled", "follow_up", "not_closed"]);
    if (
      context === "admin" &&
      mode === "edit" &&
      initialData?.status &&
      !ADMIN_HIDDEN.has(initialData.status) &&
      ADMIN_HIDDEN.has(status)
    ) {
      const ok = await confirm({
        title: `Changing status to "${status.replace(/_/g, " ")}" moves this deal back to the closer's queue and removes it from your view. Continue?`,
      });
      if (!ok) return;
    }

    const serializedServices = serializeServiceCategory(selectedServices);

    // "Showed" for a calendar-linked deal that closes is decided by the server,
    // on the transition into closed. This form must NOT send showStatus: it
    // re-sends every field on each save, and doing so used to switch the
    // server's attendance write + GHL sync off.

    setIsPending(true);
    try {
      if (context === "closer" && mode === "create") {
        // Server action
        const fd = new FormData();
        fd.set("clientName", clientName);
        if (clientUserId) fd.set("clientUserId", clientUserId);
        if (trimmedEmail) fd.set("clientEmail", trimmedEmail);
        fd.set("dealValue", dealValue || "0");
        fd.set("closingDate", closingDate);
        fd.set("serviceCategory", serializedServices ?? "");
        fd.set("industry", industry);
        fd.set("status", status);
        fd.set("notes", notes);
        fd.set("paymentType", paymentType);
        if (brandName) fd.set("brandName", brandName);
        if (website) fd.set("website", website);
        if (googleEventId) fd.set("googleEventId", googleEventId);
        for (const addr of ccList) fd.append("additionalCcEmails", addr);

        const result = await createDealAction(fd);
        if (result.error) {
          setError(result.error);
          return;
        }
        // Reset first — resetForm clears `success`, so the other order
        // batched the banner away before it ever rendered.
        resetForm();
        setSuccess(true);
        onSuccess?.();
      } else if (context === "calendar-link") {
        // POST to link-deal API
        const res = await fetch("/api/closer/calendar/link-deal", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventId: calendarEvent?.id,
            eventTitle: clientName || calendarEvent?.title,
            eventDate: closingDate,
            eventName: calendarEvent?.title,
            eventStart: calendarEvent?.start,
            eventEnd: calendarEvent?.end,
            dealValue: parseFloat(dealValue) || 0,
            serviceCategory: serializedServices,
            industry: industry || null,
            status,
            notes: notes || null,
            clientUserId,
            clientEmail: trimmedEmail || null,
            paymentType,
            brandName: brandName || null,
            website: website || null,
            additionalCcEmails: ccList,
          }),
        });
        const json = await res.json();
        if (json.error) {
          setError(json.error);
          return;
        }
        queryClient.invalidateQueries({ queryKey: ["closer-stats"] });
        queryClient.invalidateQueries({ queryKey: ["calendar-events"] });
        queryClient.invalidateQueries({ queryKey: ["closer-deals"] });
        // A closed deal marks its event "showed" server-side.
        queryClient.invalidateQueries({ queryKey: ["team-attendance"] });
        onSuccess?.();
      } else if (context === "agent-draft" && agentDraft) {
        // The closer submits their agent's draft: the server applies these
        // fields to the draft (unless the agent changed it since it was
        // opened → 409) and creates the deal like "Link as Deal".
        const res = await fetch(`/api/closer/deal-drafts/${encodeURIComponent(agentDraft.id)}/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            baseUpdatedAt: agentDraftBase ?? agentDraft.baseUpdatedAt,
            fields: {
              clientName: clientName.trim(),
              clientUserId,
              clientEmail: trimmedEmail || null,
              dealValue: Math.round((parseFloat(dealValue) || 0) * 100), // cents
              closingDate: closingDate || null,
              serviceCategory: selectedServices,
              industry: industry || null,
              status,
              notes: notes || null,
              paymentType,
              brandName: brandName || null,
              website: website || null,
              additionalCcEmails: ccList,
            },
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          // The server saved these edits before the deal insert failed — retry
          // from that version (it's ours), not the one the form opened with.
          if (typeof json.updatedAt === "string") setAgentDraftBase(json.updatedAt);
          setError(json.error || "Couldn't submit the deal");
          return;
        }
        for (const key of ["closer-stats", "closer-deals", "calendar-events", "team-attendance", "closer-agent", "closer-deal-drafts"]) {
          queryClient.invalidateQueries({ queryKey: [key] });
        }
        onSuccess?.();
      } else if (adminCreate) {
        // Created closed: lands in the Deal queue with its draft invoice.
        const res = await fetch("/api/admin/deals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fields: {
              closerId: effectiveCloserId,
              clientName: clientName.trim(),
              clientEmail: trimmedEmail || null,
              dealValue: Math.round((parseFloat(dealValue) || 0) * 100), // cents
              closingDate: closingDate || null,
              serviceCategory: selectedServices,
              industry: industry || null,
              notes: notes || null,
              paymentType,
              brandName: brandName || null,
              website: website || null,
              additionalCcEmails: ccList,
              setterId: creditSetterId || null,
              setterTier: creditSetterId ? setterTier || null : null,
              noRetainer: creditSetterId ? noRetainer : false,
            },
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(json.error || "Failed to create the deal");
          return;
        }
        for (const key of ADMIN_DEAL_QUERY_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
        onCreated?.(json.data as AdminCreatedDeal);
        onSuccess?.();
      } else if (mode === "edit") {
        // PATCH to appropriate endpoint
        const endpoint = context === "admin" ? "/api/admin/deals" : "/api/closer/deals";
        const body: Record<string, unknown> = {
          id: initialData?.id,
          clientName,
          dealValue: parseFloat(dealValue) || 0,
          serviceCategory: serializedServices,
          industry: industry || null,
          closingDate: closingDate || null,
          status,
          notes: notes || null,
        };
        if (clientUserId !== undefined) body.clientUserId = clientUserId;
        body.clientEmail = trimmedEmail || null;
        body.paymentType = paymentType;
        body.brandName = brandName || null;
        body.website = website || null;
        body.additionalCcEmails = ccList;
        if (showAdminTierFields) {
          // Empty string → null (clears tier on the deal so it pays $0
          // without disturbing the setter attribution). Admin sees the
          // setter row but commission math drops them.
          body.setterTier = setterTier === "" ? null : setterTier;
          body.noRetainer = noRetainer;
        }

        const res = await fetch(endpoint, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = await res.json();
        if (json.error) {
          setError(json.error);
          return;
        }
        // Invalidate relevant queries
        for (const key of ADMIN_DEAL_QUERY_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
        onSuccess?.();
      }
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setIsPending(false);
    }
  }

  const showClientAutocomplete =
    (context === "closer" || context === "calendar-link" || context === "agent-draft") && mode === "create";
  const submitLabel =
    mode === "create"
      ? context === "agent-draft"
        ? "Submit Deal"
        : context === "calendar-link" || adminCreate
          ? "Create Deal"
          : "Submit Entry"
      : "Save Changes";
  const cancelLabel = mode === "create" && context === "closer" ? "Discard" : "Cancel";

  return (
    <>
    <form onSubmit={handleSubmit} className="space-y-4">
      {/* Credit — admin create only. House is the default: the deal belongs to
          the agency, with no closer commission. */}
      {adminCreate && (
        <div className="rounded-2xl bg-muted/50 p-4 space-y-4">
          <div className="grid gap-2">
            <Label htmlFor="admin-deal-closer">
              Credited closer
            </Label>
            <Select
              value={effectiveCloserId}
              onValueChange={(v) => setCreditCloserId(v)}
              disabled={!createOptions}
            >
              <SelectTrigger id="admin-deal-closer">
                <SelectValue placeholder={createOptionsQuery.isError ? "Couldn't load closers" : "Loading…"} />
              </SelectTrigger>
              <SelectContent>
                {createOptions && (
                  <>
                    <SelectItem value={createOptions.house.id}>
                      {createOptions.house.displayName} — agency deal, no closer commission
                    </SelectItem>
                    {createOptions.closers.map((c) => (
                      <SelectItem key={c.id} value={c.id}>{c.displayName}</SelectItem>
                    ))}
                  </>
                )}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {effectiveCloserId && effectiveCloserId !== createOptions?.house.id
                ? "Counts toward this closer's revenue and commission, and shows in their portal."
                : "Counts toward company revenue only — no closer gets credit."}
            </p>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="admin-deal-setter">
              Setter <span className="text-muted-foreground font-normal">(optional)</span>
            </Label>
            <Select
              value={creditSetterId || NONE}
              onValueChange={(v) => setCreditSetterId(v === NONE ? "" : v)}
              disabled={!createOptions}
            >
              <SelectTrigger id="admin-deal-setter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>No setter</SelectItem>
                {createOptions?.setters.map((s) => (
                  <SelectItem key={s.id} value={s.id}>{s.displayName}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {creditSetterId && (
            <>
              <div className="grid gap-2">
                <Label htmlFor="admin-deal-tier">
                  Setter tier
                </Label>
                <Select
                  value={setterTier || NONE}
                  onValueChange={(v) => setSetterTier((v === NONE ? "" : v) as "" | SetterTier)}
                >
                  <SelectTrigger id="admin-deal-tier">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>Select tier…</SelectItem>
                    {SETTER_TIERS.map((t) => (
                      <SelectItem key={t} value={t}>
                        Tier {t} — {SETTER_TIER_LABELS[t]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={noRetainer}
                  onCheckedChange={(c) => setNoRetainer(c === true)}
                />
                <span>
                  No-retainer deal —{" "}
                  <span className="text-muted-foreground">cap setter commission at $500 (§3.8)</span>
                </span>
              </label>
            </>
          )}
        </div>
      )}

      {/* Client Name */}
      {showClientAutocomplete ? (
        <ClientAutocomplete
          clientName={clientName}
          onClientNameChange={setClientName}
          clientUserId={clientUserId}
          onClientUserIdChange={setClientUserId}
        />
      ) : (
        <div className="grid gap-2">
          <Label>Client Name</Label>
          <Input
            type="text"
            value={clientName}
            onChange={(e) => setClientName(e.target.value)}
            required
            aria-label="Client Name"
          />
        </div>
      )}

      {/* Client Email */}
      <div className="grid gap-2">
        <Label>Client Email <span className="text-muted-foreground font-normal">(optional)</span></Label>
        <Input
          type="email"
          value={clientEmail}
          onChange={(e) => setClientEmail(e.target.value)}
          placeholder="client@example.com"
          aria-label="Client Email"
        />
        <p className="text-xs text-muted-foreground">
          Where the invoice and contract are sent. It can be added later, but the proposal can&apos;t go out without it.
        </p>
      </div>

      {/* Additional CCs */}
      <div ref={ccFieldRef} className="grid gap-2">
        <Label>
          Additional CCs <span className="text-muted-foreground font-normal">(optional)</span>
        </Label>
        <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-3xl border border-transparent bg-input/50 px-3 py-1.5 text-sm transition-[color,box-shadow,background-color] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/30">
          {additionalCcEmails.map((addr) => (
            <span
              key={addr}
              className="inline-flex items-center gap-1 rounded-3xl bg-background py-0.5 pl-2 pr-1 text-xs font-medium"
            >
              {addr}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => removeCc(addr)}
                className="size-4 rounded-full text-muted-foreground"
                aria-label={`Remove ${addr}`}
              >
                <X className="size-3" />
              </Button>
            </span>
          ))}
          <input
            type="text"
            inputMode="email"
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            value={ccInputValue}
            onChange={(e) => {
              const v = e.target.value;
              // Auto-commit if the user types a separator character
              if (/[,;]$/.test(v)) {
                const raw = v.replace(/[,;]+$/, "").trim();
                if (raw) tryCommitCc(raw); else setCcInputValue("");
              } else {
                setCcInputValue(v);
                if (ccInputError) setCcInputError(null);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === "Tab") {
                if (ccInputValue.trim()) {
                  e.preventDefault();
                  tryCommitCc(ccInputValue);
                }
              } else if (e.key === "Backspace" && !ccInputValue && additionalCcEmails.length > 0) {
                e.preventDefault();
                removeCc(additionalCcEmails[additionalCcEmails.length - 1]);
              }
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text");
              if (!/[\s,;]/.test(text)) return; // single email — normal paste
              e.preventDefault();
              commitCcBatch(text.split(/[\s,;]+/));
            }}
            onBlur={() => { if (ccInputValue.trim()) tryCommitCc(ccInputValue); }}
            placeholder={additionalCcEmails.length === 0 ? "manager@example.com" : ""}
            aria-label="Additional CCs"
            className="flex-1 min-w-[160px] bg-transparent py-0.5 text-base placeholder:text-muted-foreground focus:outline-none md:text-sm"
          />
        </div>
        {ccInputError && (
          <p className="text-xs text-destructive">{ccInputError}</p>
        )}
        <p className="text-xs text-muted-foreground">
          Press Enter or comma to add. These are CC&apos;d on the client invoice email (your own email is always CC&apos;d automatically).
        </p>
      </div>

      {/* Brand Name */}
      <div className="grid gap-2">
        <Label>Brand Name <span className="text-muted-foreground font-normal">(optional)</span></Label>
        <div className="relative">
          <Building2 className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="text"
            value={brandName}
            onChange={(e) => setBrandName(e.target.value)}
            placeholder="Brand or company name"
            aria-label="Brand Name"
            className="pl-9"
          />
        </div>
      </div>

      {/* Website */}
      <div className="grid gap-2">
        <Label>Website <span className="text-muted-foreground font-normal">(optional)</span></Label>
        <div className="relative">
          <Globe className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="text"
            value={website}
            onChange={(e) => setWebsite(e.target.value)}
            placeholder="https://example.com"
            aria-label="Website"
            className="pl-9"
          />
        </div>
      </div>

      {/* Payment Type */}
      <div className="grid gap-2">
        <Label>Payment Type</Label>
        <Select value={paymentType} onValueChange={(v) => setPaymentType(v)}>
          <SelectTrigger aria-label="Payment Type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PAYMENT_TYPES.map((p) => (
              <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Status — an admin-entered deal is always created closed: only closed
          deals get the invoice (+ contract) to review and send. */}
      {adminCreate ? (
        <p className="text-xs text-muted-foreground">
          Created as <span className="font-medium text-foreground">Closed</span> — its invoice lands in the Deal
          queue for review. Nothing is emailed until you send it.
        </p>
      ) : (
        <div className="grid gap-2">
          <Label>Status</Label>
          <Select value={status} onValueChange={(v) => setStatus(v)}>
            <SelectTrigger aria-label="Status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DEAL_STATUSES
                .filter((s) => context === "admin" || s.value !== "pending_signature")
                .map((s) => (
                  <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
                ))}
            </SelectContent>
          </Select>
          {context === "agent-draft" && status !== "closed" && (
            <p className="text-xs text-muted-foreground">
              Needs a proposal (invoice + contract)? Set it to Closed — only closed deals reach the admin team,
              who send the proposal.
            </p>
          )}
        </div>
      )}

      {/* Deal Value — hidden when not_closed */}
      {status !== "not_closed" && (
        <div className="grid gap-2">
          <Label>Deal Value (USD)</Label>
          <div className="relative">
            <DollarSign className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={dealValue}
              onChange={(e) => setDealValue(e.target.value)}
              placeholder="0.00"
              required
              aria-label="Deal Value (USD)"
              className="pl-9"
            />
          </div>
        </div>
      )}

      {/* Closing Date */}
      <div className="grid gap-2">
        <Label>Closing Date</Label>
        <DatePicker
          value={closingDate}
          onValueChange={setClosingDate}
          disabled={readOnlyDate}
          aria-label="Closing Date"
        />
      </div>

      {/* Services Purchased (multi-select) */}
      <div className="grid gap-2">
        <Label>Services Purchased</Label>
        <ServiceMultiSelect value={selectedServices} onChange={setSelectedServices} />
      </div>

      {/* Industry */}
      <div className="grid gap-2">
        <Label>Industry</Label>
        <Select value={industry || NONE} onValueChange={(v) => setIndustry(v === NONE ? "" : v)}>
          <SelectTrigger aria-label="Industry" className="gap-2">
            <Tag className="size-4 shrink-0 text-muted-foreground" />
            <SelectValue className="flex-1 text-left" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>Select industry...</SelectItem>
            {INDUSTRIES.map((ind) => (
              <SelectItem key={ind} value={ind}>{ind}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Admin-only setter payout override. Surfaces the tier the setter
          picked and lets admin override per the 1099 contract §3.3, plus
          a no-retainer flag that caps tier A/B at $500 per §3.8. */}
      {showAdminTierFields && (
        <div className="rounded-2xl bg-muted/50 p-4 space-y-4">
          <div>
            <p className="text-sm font-medium">Setter payout</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {hasSetter
                ? "Override the tier the setter picked. Set to none to drop them from this deal's commission."
                : "No setter attributed to this deal."}
            </p>
          </div>
          {hasSetter && (
            <>
              <div className="grid gap-2">
                <Label>Tier</Label>
                <Select
                  value={setterTier || NONE}
                  onValueChange={(v) => setSetterTier((v === NONE ? "" : v) as "" | SetterTier)}
                >
                  <SelectTrigger aria-label="Tier">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>None — no setter commission</SelectItem>
                    {SETTER_TIERS.map((t) => (
                      <SelectItem key={t} value={t}>
                        Tier {t} — {SETTER_TIER_LABELS[t]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={noRetainer}
                  onCheckedChange={(c) => setNoRetainer(c === true)}
                />
                <span>
                  No-retainer deal —{" "}
                  <span className="text-muted-foreground">cap setter commission at $500 (§3.8)</span>
                </span>
              </label>
            </>
          )}
        </div>
      )}

      {/* Notes */}
      <div className="grid gap-2">
        <Label>Notes</Label>
        <div className="relative">
          <FileText className="absolute left-3 top-3 size-4 text-muted-foreground" />
          <Textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Add notes..."
            rows={4}
            aria-label="Notes"
            className="min-h-[96px] pl-9 resize-y"
          />
        </div>
      </div>

      {/* Error/Success messages */}
      {error && (
        <div className="rounded-2xl bg-destructive/10 px-4 py-3">
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}
      {success && (
        <div className="flex items-center gap-2 rounded-2xl bg-muted/50 px-4 py-3">
          <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
          <p className="text-sm">Deal recorded successfully!</p>
        </div>
      )}

      {/* Action buttons */}
      <div className="flex items-center justify-end gap-2 pt-2">
        {onCancel && (
          <Button
            type="button"
            variant="outline"
            onClick={onCancel}
            disabled={isPending}
          >
            {cancelLabel}
          </Button>
        )}
        {!onCancel && mode === "create" && (
          <Button
            type="button"
            variant="outline"
            onClick={handleDiscard}
            disabled={isPending}
          >
            {cancelLabel}
          </Button>
        )}
        <Button
          type="submit"
          disabled={isPending || !clientName.trim() || (dealValueRequired(status as DealStatus) && !dealValue)}
        >
          {isPending ? (
            <>
              <Loader2 className="animate-spin" />
              {mode === "edit" ? "Saving..." : "Submitting..."}
            </>
          ) : (
            <>
              <Send className="size-3.5" />
              {submitLabel}
            </>
          )}
        </Button>
      </div>
    </form>
    {dialog}
    </>
  );
}
