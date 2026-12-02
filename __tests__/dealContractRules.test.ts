import { describe, expect, it } from "vitest";
import {
  aggregateContractStatus,
  dealAttention,
  dealStatusForContracts,
  canAdoptSupersededSignature,
  OUTCOME_ATTENTION_DAYS,
} from "@/lib/dealContractRules";
import { pendingFunnelEdge, proposalFieldValues, FUNNEL_EDGE_RETRY_MS } from "@/lib/ghlDealRules";

const c = (status: string, contractTemplateId: string | null = "tpl") => ({ status, contractTemplateId });

describe("aggregateContractStatus — one status for all of a deal's contracts", () => {
  it("a signed contract settles the deal whichever slot it is in", () => {
    // The reported case: the first contract is still out, the second is signed.
    expect(aggregateContractStatus([c("sent"), c("signed")])).toBe("signed");
    expect(aggregateContractStatus([c("signed"), c("sent")])).toBe("signed");
    expect(aggregateContractStatus([c("pending"), c("viewed"), c("signed")])).toBe("signed");
  });

  it("otherwise the furthest-along open contract speaks: viewed, then sent", () => {
    expect(aggregateContractStatus([c("sent"), c("viewed")])).toBe("viewed");
    expect(aggregateContractStatus([c("pending"), c("sent")])).toBe("sent");
    expect(aggregateContractStatus([c("declined"), c("sent")])).toBe("sent");
  });

  it("with nothing open: declined, then expired, then pending", () => {
    expect(aggregateContractStatus([c("expired"), c("declined")])).toBe("declined");
    expect(aggregateContractStatus([c("expired"), c("pending")])).toBe("expired");
    expect(aggregateContractStatus([c("pending"), c("pending")])).toBe("pending");
  });

  it('a pending row with no template is "No contract" and does not count', () => {
    expect(aggregateContractStatus([c("pending", null)])).toBeNull();
    expect(aggregateContractStatus([])).toBeNull();
    expect(aggregateContractStatus([c("pending", null), c("sent")])).toBe("sent");
  });
});

describe("dealStatusForContracts — closed ⇄ pending_signature", () => {
  it("a closed deal with a proposal out is pending signature", () => {
    expect(dealStatusForContracts("closed", "sent")).toBe("pending_signature");
    expect(dealStatusForContracts("closed", "viewed")).toBe("pending_signature");
  });

  it("any outcome — or the proposal being withdrawn — returns it to closed", () => {
    for (const status of ["signed", "declined", "expired", "pending", null] as const) {
      expect(dealStatusForContracts("pending_signature", status)).toBe("closed");
    }
  });

  it("an additional contract sent after one was signed does not re-open the wait", () => {
    // primary signed + a later scope sent → aggregate "signed".
    expect(dealStatusForContracts("closed", aggregateContractStatus([c("signed"), c("sent")]))).toBeNull();
  });

  it("leaves everything else alone, in-flight deals included", () => {
    expect(dealStatusForContracts("closed", "signed")).toBeNull();
    expect(dealStatusForContracts("pending_signature", "sent")).toBeNull();
    expect(dealStatusForContracts("follow_up", "sent")).toBeNull();
    expect(dealStatusForContracts("not_closed", "signed")).toBeNull();
  });
});

describe("dealAttention — what a queued deal still needs from an admin", () => {
  const base = {
    status: "closed" as const,
    invoiceStatus: "draft",
    contractStatus: "pending" as const,
    hasUnsentContract: true,
    clientEmail: "lead@x.com",
    ageDays: 3,
  };

  it("a draft invoice needs review; with no email it can't go out yet", () => {
    expect(dealAttention(base)).toEqual(["review"]);
    expect(dealAttention({ ...base, clientEmail: "  " })).toEqual(["review", "no_email"]);
  });

  it("an invoice that went out without its contract is flagged", () => {
    expect(dealAttention({ ...base, invoiceStatus: "sent", contractStatus: "pending" })).toEqual(["contract_unsent"]);
    // One contract out, another added later and still unsent.
    expect(dealAttention({ ...base, invoiceStatus: "sent", contractStatus: "sent" })).toEqual(["contract_unsent"]);
    // Once the lead signed one, a leftover unsent option is not a to-do.
    expect(dealAttention({ ...base, invoiceStatus: "sent", contractStatus: "signed" })).toEqual([]);
  });

  it("a declined or expired contract asks for a decision — for a while", () => {
    const sent = { ...base, invoiceStatus: "sent", hasUnsentContract: false };
    expect(dealAttention({ ...sent, contractStatus: "declined" })).toEqual(["declined"]);
    expect(dealAttention({ ...sent, contractStatus: "expired", ageDays: OUTCOME_ATTENTION_DAYS })).toEqual(["expired"]);
    expect(dealAttention({ ...sent, contractStatus: "expired", ageDays: OUTCOME_ATTENTION_DAYS + 1 })).toEqual([]);
  });

  it("a sent, awaiting-signature deal waits on the client, not the admin", () => {
    expect(dealAttention({ ...base, invoiceStatus: "sent", contractStatus: "sent", hasUnsentContract: false })).toEqual([]);
  });

  it("deals outside the admin queue never ask", () => {
    expect(dealAttention({ ...base, status: "follow_up" })).toEqual([]);
  });
});

describe("canAdoptSupersededSignature — a signature on a link we replaced", () => {
  it("is credited when the lead signed what is still out for them (a plain resend)", () => {
    expect(canAdoptSupersededSignature({ contractStatus: "sent", currentTemplateId: 77, signedTemplateId: 77 })).toBe(true);
    expect(canAdoptSupersededSignature({ contractStatus: "viewed", currentTemplateId: 77, signedTemplateId: 77 })).toBe(true);
  });

  it("is not credited once the contract was withdrawn or changed", () => {
    // Replaced back to a draft: nothing is out for them any more.
    expect(canAdoptSupersededSignature({ contractStatus: "pending", currentTemplateId: 77, signedTemplateId: 77 })).toBe(false);
    // Re-sent from another template / a per-deal copy made after the first send.
    expect(canAdoptSupersededSignature({ contractStatus: "sent", currentTemplateId: 91, signedTemplateId: 77 })).toBe(false);
    for (const status of ["declined", "expired", "signed"]) {
      expect(canAdoptSupersededSignature({ contractStatus: status, currentTemplateId: 77, signedTemplateId: 77 })).toBe(false);
    }
  });

  it("fails closed when either template is unknown", () => {
    expect(canAdoptSupersededSignature({ contractStatus: "sent", currentTemplateId: null, signedTemplateId: 77 })).toBe(false);
    expect(canAdoptSupersededSignature({ contractStatus: "sent", currentTemplateId: 77, signedTemplateId: null })).toBe(false);
    expect(canAdoptSupersededSignature({ contractStatus: "sent", currentTemplateId: null, signedTemplateId: null })).toBe(false);
  });
});

describe("pendingFunnelEdge — the one-time GHL funnel moves", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const row = (over: Partial<Record<"showedRequestedAt" | "showedAt" | "paidRequestedAt" | "paidAt", string | null>>) => ({
    showedRequestedAt: null,
    showedAt: null,
    paidRequestedAt: null,
    paidAt: null,
    ...over,
  });
  const recent = "2026-12-01T11:00:00.000Z";
  const closed = { status: "closed", paidStatus: "unpaid" };

  it("nothing recorded means nothing owed — historical deals are never moved", () => {
    expect(pendingFunnelEdge(null, closed, "none", now)).toBeNull();
    expect(pendingFunnelEdge(row({}), closed, "sent", now)).toBeNull();
  });

  it("a requested, undelivered move is owed until it lands", () => {
    expect(pendingFunnelEdge(row({ showedRequestedAt: recent }), closed, "none", now)).toBe("showed");
    expect(pendingFunnelEdge(row({ showedRequestedAt: recent, showedAt: recent }), closed, "none", now)).toBeNull();
  });

  it("stops retrying after the window — a person may have moved the lead since", () => {
    const stale = new Date(now - FUNNEL_EDGE_RETRY_MS - 1).toISOString();
    expect(pendingFunnelEdge(row({ showedRequestedAt: stale }), closed, "none", now)).toBeNull();
  });

  it("a person's retry ignores the window — but never repeats a delivered move", () => {
    const stale = new Date(now - FUNNEL_EDGE_RETRY_MS - 1).toISOString();
    const manual = { ignoreWindow: true };
    expect(pendingFunnelEdge(row({ showedRequestedAt: stale }), closed, "none", now, manual)).toBe("showed");
    expect(pendingFunnelEdge(row({ showedRequestedAt: stale, showedAt: stale }), closed, "none", now, manual)).toBeNull();
    expect(pendingFunnelEdge(row({}), closed, "none", now, manual)).toBeNull();
  });

  it("showed is moot once the deal is signed, paid, or back in flight", () => {
    const owed = row({ showedRequestedAt: recent });
    expect(pendingFunnelEdge(owed, closed, "signed", now)).toBeNull();
    expect(pendingFunnelEdge(owed, { status: "follow_up", paidStatus: "unpaid" }, "none", now)).toBeNull();
    expect(pendingFunnelEdge(owed, { status: "closed", paidStatus: "paid" }, "none", now)).toBeNull();
    expect(pendingFunnelEdge(owed, { status: "pending_signature", paidStatus: "unpaid" }, "sent", now)).toBe("showed");
  });

  it("paid wins over showed and needs the deal to still be paid", () => {
    const both = row({ showedRequestedAt: recent, paidRequestedAt: recent });
    expect(pendingFunnelEdge(both, { status: "closed", paidStatus: "paid" }, "signed", now)).toBe("paid");
    expect(pendingFunnelEdge(row({ paidRequestedAt: recent }), closed, "signed", now)).toBeNull();
  });
});

describe("proposalFieldValues — closer + invoice fields", () => {
  const open = { state: "sent" as const, links: ["https://docuseal.com/s/a"], sentAt: "2026-11-25T18:00:00.000Z" };
  const ctx = { dealValueCents: 500_000, sentDateYmd: "2026-11-25" };

  it("are written alongside an existing proposal, and left out when unknown", () => {
    const withExtras = proposalFieldValues(open, { ...ctx, closerName: " Dana ", invoiceNumber: "INV-1", invoiceDueYmd: "2026-12-05" });
    expect(withExtras.fields).toMatchObject({ closer: "Dana", invoiceNumber: "INV-1", invoiceDueDate: "2026-12-05" });
    const bare = proposalFieldValues(open, { ...ctx, closerName: null, invoiceNumber: "", invoiceDueYmd: null });
    expect(bare.fields).not.toHaveProperty("closer");
    expect(bare.fields).not.toHaveProperty("invoiceNumber");
    expect(bare.fields).not.toHaveProperty("invoiceDueDate");
  });

  it("are not touched when the proposal was withdrawn", () => {
    const none = proposalFieldValues({ state: "none", links: [], sentAt: null }, { ...ctx, closerName: "Dana", invoiceNumber: "INV-1" });
    expect(none.fields).toEqual({ status: "" });
  });
});
