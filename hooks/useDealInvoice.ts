"use client";

import { useQuery } from "@tanstack/react-query";
import type { DealInvoiceRecord } from "@/lib/dealInvoices";

export function useDealInvoice(dealId: string | null) {
  return useQuery<DealInvoiceRecord | null>({
    queryKey: ["deal-invoice", dealId],
    queryFn: async () => {
      if (!dealId) return null;
      const res = await fetch(`/api/admin/deal-invoices?dealId=${dealId}`);
      // A failed load is an error, not "this deal has no invoice" — the
      // drawer says which and offers a retry.
      if (!res.ok) throw new Error(`Failed to load the invoice (${res.status})`);
      const json = await res.json();
      return json.data ?? null;
    },
    enabled: !!dealId,
    staleTime: 30_000,
  });
}
