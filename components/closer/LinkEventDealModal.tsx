"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { UnifiedDealForm } from "@/components/shared/UnifiedDealForm";
import { Button } from "@/components/ui/button";
import { dialogOverlayClass, dialogPanelClass } from "@/components/ui/dialog";
import type { CalendarEvent, LinkDealLead } from "./CalendarEventList";

interface Props {
  event: CalendarEvent;
  /** Name / email the event card already knows about the lead. */
  lead?: LinkDealLead;
  onClose: () => void;
}

export function LinkEventDealModal({ event, lead, onClose }: Props) {
  const eventDate = event.start.slice(0, 10); // YYYY-MM-DD
  // A submit in flight must finish in view: closing mid-request used to hide
  // its error (the deal might not exist) behind a dismissed modal.
  const [saving, setSaving] = useState(false);
  const close = () => {
    if (!saving) onClose();
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center">
      <div className={dialogOverlayClass} onClick={close} />
      <div className={cn(dialogPanelClass, "relative z-50 w-full max-w-lg mx-4 max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain")}>
        {/* Header — sticky like the Edit Deal modal, so close stays in reach
            while scrolling the long form on a phone. */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-4 py-4 border-b bg-popover sm:px-6">
          <div className="min-w-0">
            <h3 className="text-base font-medium">Link as Deal</h3>
            <p className="text-xs text-muted-foreground mt-0.5 [overflow-wrap:anywhere]">
              Create a deal from &ldquo;{event.title}&rdquo;
            </p>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={close} disabled={saving} className="-mr-2 shrink-0">
            <span className="sr-only">Close</span>
            <X />
          </Button>
        </div>

        {/* Form */}
        <div className="p-4 sm:p-6">
          <UnifiedDealForm
            key={event.id}
            mode="create"
            context="calendar-link"
            calendarEvent={{ id: event.id, title: event.title, date: eventDate, start: event.start, end: event.end }}
            initialData={{ clientName: lead?.name || event.title, clientEmail: lead?.email ?? null }}
            readOnlyDate
            onSuccess={onClose}
            onCancel={close}
            onPendingChange={setSaving}
          />
        </div>
      </div>
    </div>
  );
}
