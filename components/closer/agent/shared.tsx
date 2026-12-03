"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { EvidenceField, EvidenceSource } from "@/lib/dealDraftEvidence";

export const EVIDENCE_FIELD_LABEL: Record<EvidenceField, string> = {
  general: "Overall",
  clientName: "Client name",
  clientEmail: "Client email",
  dealValue: "Deal value",
  status: "Status",
  serviceCategory: "Services",
  industry: "Industry",
  closingDate: "Closing date",
  paymentType: "Payment type",
  brandName: "Brand",
  website: "Website",
  notes: "Notes",
  additionalCcEmails: "CC emails",
};

export const EVIDENCE_SOURCE_LABEL: Record<EvidenceSource, string> = {
  fathom: "Fathom",
  ghl: "GHL",
  calendar: "Calendar",
  setter: "Setter",
  closer_notes: "Your notes",
  agent: "Agent's reasoning",
};

/** A stored timestamp as a Date — SQLite's zone-less "YYYY-MM-DD HH:MM:SS"
 *  is UTC; the space separator is swapped too (Safari can't parse it). */
export function utc(ts: string): Date {
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts.replace(" ", "T")}Z`);
}

export function formatCents(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
}

/** Copy-to-clipboard button; shows a check for 2 s. */
export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setFailed(false);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          setFailed(true);
        }
      }}
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {copied ? "Copied" : failed ? "Select & copy" : label}
    </Button>
  );
}
