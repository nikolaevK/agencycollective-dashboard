"use client";

import { useState, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, UserRound, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { format, startOfWeek, endOfWeek, addWeeks } from "date-fns";
import { GoogleConnectCard } from "@/components/closer/GoogleConnectCard";
import { CalendarEventList, type CalendarEvent, type GhlSyncEntry, type LinkedDealInfo, type LinkDealLead } from "@/components/closer/CalendarEventList";
import { LinkEventDealModal } from "@/components/closer/LinkEventDealModal";
import { UnifiedDealForm } from "@/components/shared/UnifiedDealForm";
import {
  SubAccountFilterPills,
  type SubAccountFilterValue,
} from "@/components/ghl/SubAccountFilterPills";
import { SUB_ACCOUNTS } from "@/lib/ghl/subAccounts";
import { useElementHeightVar } from "@/hooks/useElementHeightVar";
import { MobileFiltersSheet } from "@/components/closer/MobileFiltersSheet";
import { ScrollToTopButton } from "@/components/closer/ScrollToTopButton";
import { Button } from "@/components/ui/button";
import { dialogOverlayClass, dialogPanelClass } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { DealPublic } from "@/components/closers/types";
import type { AppointmentIndexEntry } from "@/lib/appointments";
import { useToast } from "@/components/providers/ToastProvider";

export default function CloserCalendarPage() {
  const [weekOffset, setWeekOffset] = useState(0);
  const [calendarFilter, setCalendarFilter] = useState("all");
  const [subFilter, setSubFilter] = useState<SubAccountFilterValue>("all");
  const [linkingEvent, setLinkingEvent] = useState<{ event: CalendarEvent; lead: LinkDealLead } | null>(null);
  const { toastError } = useToast();
  const [editingDealId, setEditingDealId] = useState<string | null>(null);
  const queryClient = useQueryClient();

  // Sticky nav height is mirrored into --calendar-nav-h on <html> so the
  // sticky day headers below stick flush with the bottom of this nav,
  // regardless of how many filter rows are visible.
  const navRef = useRef<HTMLDivElement>(null);
  useElementHeightVar(navRef, "--calendar-nav-h");

  const currentWeekStart = useMemo(() => {
    const base = startOfWeek(new Date(), { weekStartsOn: 1 });
    return weekOffset === 0 ? base : addWeeks(base, weekOffset);
  }, [weekOffset]);

  const currentWeekEnd = endOfWeek(currentWeekStart, { weekStartsOn: 1 });

  const { data: status } = useQuery<{ connected: boolean; email?: string }>({
    queryKey: ["google-calendar-status"],
    queryFn: async () => {
      const res = await fetch("/api/auth/google/status");
      const json = await res.json();
      return json.data;
    },
    staleTime: 60_000,
  });

  const { data: events = [], isLoading: eventsLoading } = useQuery<CalendarEvent[]>({
    queryKey: ["calendar-events", currentWeekStart.toISOString()],
    queryFn: async () => {
      const res = await fetch(
        `/api/calendar/events?timeMin=${currentWeekStart.toISOString()}&timeMax=${currentWeekEnd.toISOString()}`
      );
      const json = await res.json();
      return json.data ?? [];
    },
    enabled: status?.connected === true,
    staleTime: 30_000,
  });

  // Deals for linked event indicators
  const { data: deals = [] } = useQuery<DealPublic[]>({
    queryKey: ["closer-deals"],
    queryFn: async () => {
      const res = await fetch("/api/closer/deals");
      const json = await res.json();
      return json.data ?? [];
    },
    staleTime: 30_000,
  });

  // Team-wide attendance (read): closers see every mark, not only their own.
  // Writes still go through /api/closer/attendance, scoped to this closer_id.
  // `sync` carries per-event GHL state for events linked to a GHL appointment
  // (including which sub-account it lives in, for the chip badge); events
  // without a link entry are non-GHL and render exactly like today.
  // Stable id list keys the sync query so it refetches only when the
  // visible-events set actually changes, not on every render of `events`.
  const visibleEventIds = useMemo(() => events.map((e) => e.id).sort().join(","), [events]);
  const { data: attendanceResp = { data: {} as Record<string, string>, sync: {} as Record<string, GhlSyncEntry> } } = useQuery<{
    data: Record<string, string>;
    sync: Record<string, GhlSyncEntry>;
  }>({
    queryKey: ["team-attendance", visibleEventIds],
    queryFn: async () => {
      // POST with event coords so the server can discover GHL link rows for
      // events that have never been interacted with. Without this, the sync
      // chip wouldn't appear until first click.
      const res = await fetch("/api/calendar/attendance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          events: events.map((e) => ({
            id: e.id,
            title: e.title,
            start: e.start,
            end: e.end,
          })),
        }),
      });
      if (!res.ok) return { data: {}, sync: {} };
      const json = await res.json();
      return { data: json.data ?? {}, sync: json.sync ?? {} };
    },
    enabled: events.length > 0,
    staleTime: 30_000,
    // Poll while the calendar is open so GHL-side status changes surface
    // without the closer having to refresh. Cadence matches the setter
    // dashboard so concurrent tabs share refetch ticks.
    refetchInterval: 120_000,
  });
  const attendance = attendanceResp.data;
  const syncMap = attendanceResp.sync;

  // Setter claims per event (notes, pre/post-call flags) — team-wide view
  const { data: setterAppointments = {} } = useQuery<Record<string, AppointmentIndexEntry>>({
    queryKey: ["calendar-appointments"],
    queryFn: async () => {
      const res = await fetch("/api/calendar/appointments");
      if (!res.ok) return {};
      const json = await res.json();
      return json.data ?? {};
    },
    staleTime: 30_000,
  });

  const linkedEventIds = useMemo(() => {
    const ids = new Set<string>();
    for (const deal of deals) {
      if (deal.googleEventId) ids.add(deal.googleEventId);
    }
    return ids;
  }, [deals]);

  const linkedDeals: LinkedDealInfo[] = useMemo(() => {
    return deals
      .filter((d) => d.googleEventId)
      .map((d) => ({
        dealId: d.id,
        googleEventId: d.googleEventId!,
        closerId: d.closerId,
        status: d.status,
      }));
  }, [deals]);

  async function handleAttendanceChange(eventId: string, showStatus: "showed" | "no_show" | null) {
    // Send event coords so the sync layer can resolve a new GHL link via
    // composite key on first sight. Falls back to dashboard-only behavior
    // when the event has no GHL counterpart.
    const evt = events.find((e) => e.id === eventId);
    const coords = evt
      ? { eventTitle: evt.title, eventStart: evt.start, eventEnd: evt.end }
      : {};

    // A failed save used to just stop the spinner: the mark looked untouched
    // and nothing said why. Every outcome is reported now — including the
    // mark landing here while GHL didn't take it.
    try {
      const res =
        showStatus === null
          ? // No event coords on DELETE — the link row already exists from the
            // prior PATCH that originally set the status. Keeps PII out of logs.
            await fetch(`/api/closer/attendance?eventId=${encodeURIComponent(eventId)}`, { method: "DELETE" })
          : await fetch("/api/closer/attendance", {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ eventId, showStatus, ...coords }),
            });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastError(
          res.status === 401
            ? "You're signed out — log in again to mark attendance."
            : json.error || "Couldn't save the attendance mark. Try again."
        );
        return;
      }
      queryClient.invalidateQueries({ queryKey: ["team-attendance"] });
      queryClient.invalidateQueries({ queryKey: ["closer-stats"] });
      const sync = json.data?.sync ?? json.sync;
      if (sync?.outcome === "out_of_sync") {
        toastError("Saved here, but GHL's appointment didn't update — use Push on the event's sync chip to retry.");
      } else if (json.data?.funnel === "failed") {
        toastError("Marked as showed, but GHL's pipeline wasn't updated. Clear the mark and set it again to retry.");
      }
    } catch {
      toastError("Couldn't reach the server. Check your connection and try again.");
    }
  }

  async function handleResync(eventId: string, direction: "push" | "pull") {
    const evt = events.find((e) => e.id === eventId);
    try {
      const res = await fetch("/api/closer/attendance/resync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId,
          direction,
          eventTitle: evt?.title ?? null,
          eventStart: evt?.start ?? null,
          eventEnd: evt?.end ?? null,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastError(json.error || `Couldn't ${direction} the attendance status. Try again.`);
        return;
      }
      queryClient.invalidateQueries({ queryKey: ["team-attendance"] });
      queryClient.invalidateQueries({ queryKey: ["closer-stats"] });
      const outcome = json.data?.outcome;
      if (outcome === "out_of_sync" || outcome === "ghl_unavailable") {
        const reason = typeof json.data?.error === "string" ? json.data.error : null;
        toastError(
          reason
            ? `GHL didn't accept the update: ${reason}`
            : "GHL didn't accept the update — the two are still out of sync. Try again in a moment."
        );
      } else if (outcome === "needs_attribution") {
        toastError("GHL's status couldn't be pulled: its assigned user doesn't match a closer here.");
      }
    } catch {
      toastError("Couldn't reach the server. Check your connection and try again.");
    }
  }

  // Extract unique calendar owners for filter
  const calendarOwners = useMemo(() => {
    const names = new Set<string>();
    for (const e of events) {
      if (e.calendarName) names.add(e.calendarName);
    }
    return [...names].sort();
  }, [events]);

  // Auto-reset filter if selected owner has no events in current week
  const activeFilter = calendarFilter !== "all" && !calendarOwners.includes(calendarFilter) ? "all" : calendarFilter;

  // Step 1: filter by calendar owner. Sub-account counts below are computed
  // off this pre-filtered set so they reflect "events in THIS owner's view"
  // — switching closer filter doesn't show counts from hidden events.
  const ownerFilteredEvents = useMemo(() => {
    if (activeFilter === "all") return events;
    return events.filter((e) => e.calendarName === activeFilter);
  }, [events, activeFilter]);

  // Step 2: compute per-sub-account + non-GHL counts for the filter row.
  // A missing sync entry means the event isn't GHL-linked at all (non-GHL).
  // A present entry with null subAccountId is a discovery edge case — not
  // counted in any specific bucket so it doesn't fabricate a category.
  const subFilterCounts = useMemo(() => {
    const bySub: Partial<Record<(typeof SUB_ACCOUNTS)[number]["id"], number>> = {};
    let nonGhl = 0;
    for (const e of ownerFilteredEvents) {
      const entry = syncMap[e.id];
      if (!entry) {
        nonGhl += 1;
        continue;
      }
      const sub = entry.subAccountId;
      if (sub) bySub[sub] = (bySub[sub] ?? 0) + 1;
    }
    return { all: ownerFilteredEvents.length, bySub, nonGhl };
  }, [ownerFilteredEvents, syncMap]);

  // Auto-reset subFilter when the chosen bucket has 0 events in the
  // current owner-filtered view. Without this, picking "Peptide" then
  // changing owner to one whose calls are all Agency would leave subFilter
  // stuck on "Peptide", the matching pill would hide (SubAccountFilterPills
  // suppresses zero-count buckets), and the user would have no way to
  // restore the view — they'd see only an empty event list.
  const activeSubFilter: SubAccountFilterValue = useMemo(() => {
    if (subFilter === "all") return "all";
    if (subFilter === "non-ghl") {
      return subFilterCounts.nonGhl > 0 ? "non-ghl" : "all";
    }
    return (subFilterCounts.bySub[subFilter] ?? 0) > 0 ? subFilter : "all";
  }, [subFilter, subFilterCounts]);

  // Step 3: apply the sub-account filter on top of the owner filter.
  const filteredEvents = useMemo(() => {
    if (activeSubFilter === "all") return ownerFilteredEvents;
    if (activeSubFilter === "non-ghl") return ownerFilteredEvents.filter((e) => !syncMap[e.id]);
    return ownerFilteredEvents.filter((e) => syncMap[e.id]?.subAccountId === activeSubFilter);
  }, [ownerFilteredEvents, activeSubFilter, syncMap]);

  const connected = status?.connected ?? false;

  return (
    <main className="flex-1 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto max-w-6xl px-4 py-8 md:px-6">
        {/* Header */}
        <div className="mb-6">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">Calendar</h1>
          <p className="text-sm text-muted-foreground mt-1">
            View appointments and link them to deals
          </p>
        </div>

        {/* Connection status */}
        <div className="mb-6">
          <GoogleConnectCard
            connected={connected}
            email={status?.email}
            isAdmin={false}
          />
        </div>

        {connected && (
          <>
            {/* Sticky week navigator + filter — keeps prev/next + filter
                chips reachable from any scroll position. */}
            <div
              ref={navRef}
              className="sticky top-0 z-20 -mx-4 md:-mx-6 px-4 md:px-6 pt-2 pb-3 mb-4 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80 border-b"
            >
              <div className="flex items-center justify-between">
                <Button
                  variant="outline"
                  size="icon-sm"
                  onClick={() => setWeekOffset((w) => w - 1)}
                  aria-label="Previous week"
                >
                  <ChevronLeft />
                </Button>
                <div className="flex flex-col items-center text-center">
                  <p className="text-sm font-semibold tracking-tight text-foreground">
                    {format(currentWeekStart, "MMM d")} – {format(currentWeekEnd, "MMM d, yyyy")}
                  </p>
                  {weekOffset !== 0 && (
                    <Button
                      variant="link"
                      size="xs"
                      onClick={() => setWeekOffset(0)}
                      className="h-auto px-0 mt-0.5 text-muted-foreground hover:text-foreground"
                    >
                      Back to this week
                    </Button>
                  )}
                </div>
                <Button
                  variant="outline"
                  size="icon-sm"
                  onClick={() => setWeekOffset((w) => w + 1)}
                  aria-label="Next week"
                >
                  <ChevronRight />
                </Button>
              </div>

              {/* Desktop filter rows — hidden on mobile where they'd wrap
                  to 7+ lines for long pill labels (emails). */}
              {calendarOwners.length > 1 && (
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={activeFilter}
                  // Radix reports "" when the active pill is clicked again;
                  // that pill is `activeFilter`, so this sets exactly what
                  // its old onClick did (incl. clearing a stale owner on "All").
                  onValueChange={(v) => setCalendarFilter(v || activeFilter)}
                  aria-label="Filter by calendar"
                  className="hidden sm:flex flex-wrap justify-start mt-3"
                >
                  <ToggleGroupItem value="all" className="px-3 text-xs">
                    All ({events.length})
                  </ToggleGroupItem>
                  {calendarOwners.map((owner) => {
                    const count = events.filter((e) => e.calendarName === owner).length;
                    return (
                      <ToggleGroupItem key={owner} value={owner} className="px-3 text-xs">
                        <UserRound className="size-3" />
                        {owner} ({count})
                      </ToggleGroupItem>
                    );
                  })}
                </ToggleGroup>
              )}

              <div className="hidden sm:block">
                <SubAccountFilterPills
                  value={activeSubFilter}
                  onChange={setSubFilter}
                  counts={subFilterCounts}
                />
              </div>

              {/* Mobile filter sheet — same pill choices, in a dialog so they
                  don't eat 60% of the viewport. */}
              <MobileFiltersSheet
                activeCount={
                  (activeFilter !== "all" ? 1 : 0) + (activeSubFilter !== "all" ? 1 : 0)
                }
              >
                {calendarOwners.length > 1 && (
                  <div>
                    <p className="text-sm font-medium text-foreground mb-2">
                      Calendar
                    </p>
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      value={activeFilter}
                      onValueChange={(v) => setCalendarFilter(v || activeFilter)}
                      aria-label="Filter by calendar"
                      className="flex-wrap justify-start"
                    >
                      <ToggleGroupItem value="all" className="px-3 text-xs">
                        All ({events.length})
                      </ToggleGroupItem>
                      {calendarOwners.map((owner) => {
                        const count = events.filter((e) => e.calendarName === owner).length;
                        return (
                          <ToggleGroupItem key={owner} value={owner} className="px-3 text-xs">
                            <UserRound className="size-3" />
                            {owner} ({count})
                          </ToggleGroupItem>
                        );
                      })}
                    </ToggleGroup>
                  </div>
                )}
                <SubAccountFilterPills
                  value={activeSubFilter}
                  onChange={setSubFilter}
                  counts={subFilterCounts}
                />
              </MobileFiltersSheet>
            </div>

            {/* Events */}
            {eventsLoading ? (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-20" />
                ))}
              </div>
            ) : (
              <CalendarEventList
                events={filteredEvents}
                linkedEventIds={linkedEventIds}
                linkedDeals={linkedDeals}
                attendance={attendance}
                ghlSync={syncMap}
                appointments={setterAppointments}
                onLinkDeal={(event, lead) => setLinkingEvent({ event, lead })}
                onAttendanceChange={handleAttendanceChange}
                onResync={handleResync}
                onEditDeal={(dealId) => setEditingDealId(dealId)}
              />
            )}

            <ScrollToTopButton />
          </>
        )}

        {/* Link deal modal */}
        {linkingEvent && (
          <LinkEventDealModal
            event={linkingEvent.event}
            lead={linkingEvent.lead}
            onClose={() => {
              setLinkingEvent(null);
              queryClient.invalidateQueries({ queryKey: ["closer-deals"] });
              // A closed deal marks its event "showed" server-side.
              queryClient.invalidateQueries({ queryKey: ["team-attendance"] });
            }}
          />
        )}

        {/* Edit deal modal */}
        {editingDealId && (() => {
          const deal = deals.find((d) => d.id === editingDealId);
          if (!deal) return null;
          return (
            <div className="fixed inset-0 z-[60] flex items-center justify-center">
              <div className={dialogOverlayClass} onClick={() => setEditingDealId(null)} />
              <div className={cn(dialogPanelClass, "relative z-50 w-full max-w-lg mx-4 max-h-[90dvh] overflow-y-auto overscroll-contain")}>
                <div className="sticky top-0 z-10 flex items-center justify-between px-4 sm:px-6 py-4 border-b bg-popover">
                  <h3 className="text-base font-medium">Edit Deal</h3>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => setEditingDealId(null)}
                    aria-label="Close"
                    className="-mr-2"
                  >
                    <X />
                  </Button>
                </div>
                <div className="p-4 sm:p-6">
                  <UnifiedDealForm
                    key={deal.id}
                    mode="edit"
                    context="closer"
                    initialData={deal}
                    onSuccess={() => {
                      setEditingDealId(null);
                      queryClient.invalidateQueries({ queryKey: ["closer-deals"] });
                      queryClient.invalidateQueries({ queryKey: ["closer-stats"] });
                    }}
                    onCancel={() => setEditingDealId(null)}
                  />
                </div>
              </div>
            </div>
          );
        })()}
      </div>
    </main>
  );
}
