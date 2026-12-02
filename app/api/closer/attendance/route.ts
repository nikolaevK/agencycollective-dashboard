export const dynamic = "force-dynamic";
// PATCH/DELETE include the synchronous GHL PUT (with the GET-for-body
// pre-fetch). With rate limiting + jittered retries that round-trip can
// take several seconds in the worst case.
export const maxDuration = 30;

import { NextResponse } from "next/server";
import { getActiveCloserSession } from "@/lib/closerGuards";
import {
  setEventAttendance,
  getAttendanceByCloser,
  deleteEventAttendance,
  getLatestAttendanceByEvent,
} from "@/lib/eventAttendance";
import {
  syncEventAttendanceToGhl,
  type SyncResult,
} from "@/lib/attendanceSync";
import { bestEffortSyncShowedDidntClose, bestEffortUndoShowed, type FunnelSyncOutcome } from "@/lib/ghlCrmSync";
import { businessTodayYmd } from "@/lib/businessTime";

export async function GET() {
  const session = await getActiveCloserSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const attendance = await getAttendanceByCloser(session.closerId);
  // Convert Map to plain object for JSON
  const data: Record<string, string> = {};
  attendance.forEach((status, eventId) => {
    data[eventId] = status;
  });
  return NextResponse.json({ data });
}

interface AttendancePatchBody {
  eventId?: string;
  showStatus?: string;
  // Optional event coordinates so the sync layer can resolve a new GHL
  // appointment link via composite key on first sight. Without them, sync
  // only fires for events that already have a stored link.
  eventTitle?: string | null;
  eventStart?: string | null;
  eventEnd?: string | null;
}

export async function PATCH(request: Request) {
  const session = await getActiveCloserSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: AttendancePatchBody;
  try {
    body = (await request.json()) as AttendancePatchBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const eventId = String(body.eventId ?? "").trim();
  const showStatus = String(body.showStatus ?? "").trim();

  if (!eventId) {
    return NextResponse.json({ error: "eventId is required" }, { status: 400 });
  }
  if (showStatus !== "showed" && showStatus !== "no_show") {
    return NextResponse.json(
      { error: "showStatus must be 'showed' or 'no_show'" },
      { status: 400 }
    );
  }

  // Business-timezone day the event happened — anchors windowed show rates
  // to the call date instead of the marking date. Null when the client
  // didn't send coordinates (queries fall back to created_at).
  const startMs = body.eventStart ? Date.parse(body.eventStart) : NaN;
  const eventDate = Number.isNaN(startMs) ? null : businessTodayYmd(new Date(startMs));

  // Was this event marked "showed" until now? Only then does a no-show have a
  // GHL funnel move to take back (step 3).
  const wasShowed =
    showStatus === "no_show" &&
    (await getLatestAttendanceByEvent([eventId]).catch(() => ({} as Record<string, string>)))[eventId] === "showed";

  // Step 1: write dashboard side. Succeeds even if GHL is unreachable.
  try {
    await setEventAttendance(eventId, session.closerId, showStatus, eventDate);
  } catch (err) {
    console.error("[closer/attendance PATCH] dashboard write failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }

  // Step 2: best-effort GHL sync. Failures don't roll back the dashboard
  // write — the out-of-sync chip + force-sync button cover recovery.
  let sync: SyncResult;
  try {
    sync = await syncEventAttendanceToGhl({
      evt: {
        googleEventId: eventId,
        title: body.eventTitle ?? null,
        startTime: body.eventStart ?? null,
        endTime: body.eventEnd ?? null,
      },
      dashboardStatus: showStatus,
    });
  } catch (err) {
    console.error("[closer/attendance PATCH] sync failed:", err);
    sync = {
      outcome: "out_of_sync",
      syncState: "out_of_sync",
      ghlStatus: null,
      dashboardStatus: showStatus,
      subAccountId: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Step 3: CRM funnel sync. A "showed" mark advances the lead to the "Showed
  // didn't close" stage + tag; a no-show takes that back when the event had
  // been marked showed by mistake. Best-effort and self-catching; never
  // affects the dashboard write. The outcome is returned so the calendar can
  // tell the closer when GHL didn't take it.
  let funnel: FunnelSyncOutcome | null = null;
  if (showStatus === "showed") {
    funnel = await bestEffortSyncShowedDidntClose({
      googleEventId: eventId,
      title: body.eventTitle ?? null,
      startTime: body.eventStart ?? null,
      endTime: body.eventEnd ?? null,
      leadName: body.eventTitle ?? null,
    });
  } else if (wasShowed) {
    await bestEffortUndoShowed({ googleEventId: eventId });
  }

  return NextResponse.json({
    data: {
      eventId,
      showStatus,
      sync: {
        outcome: sync.outcome,
        syncState: sync.syncState,
        ghlStatus: sync.ghlStatus,
      },
      funnel,
    },
  });
}

export async function DELETE(request: Request) {
  const session = await getActiveCloserSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const eventId = searchParams.get("eventId");
  if (!eventId) {
    return NextResponse.json({ error: "eventId is required" }, { status: 400 });
  }

  const wasShowed =
    (await getLatestAttendanceByEvent([eventId]).catch(() => ({} as Record<string, string>)))[eventId] === "showed";

  // Step 1: clear the dashboard row.
  try {
    await deleteEventAttendance(eventId, session.closerId);
  } catch (err) {
    console.error("[closer/attendance DELETE] dashboard write failed:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }

  // Step 2: best-effort GHL reset to "confirmed". Only fires for events
  // that already have a link row — non-GHL events and never-synced events
  // are no-ops. We deliberately don't accept event coords here: the closer
  // must have marked the event at least once before being able to clear
  // it, so the link row already exists from that prior PATCH. Skipping
  // coords keeps event titles (potential PII) out of access logs.
  let sync: SyncResult;
  try {
    sync = await syncEventAttendanceToGhl({
      evt: {
        googleEventId: eventId,
        title: null,
        startTime: null,
        endTime: null,
      },
      dashboardStatus: null,
    });
  } catch (err) {
    console.error("[closer/attendance DELETE] sync failed:", err);
    sync = {
      outcome: "out_of_sync",
      syncState: "out_of_sync",
      ghlStatus: null,
      dashboardStatus: null,
      subAccountId: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Clearing a mistaken "showed" takes the GHL funnel signal back too — unless
  // a teammate's showed mark still stands for this event.
  if (wasShowed) {
    const latest = await getLatestAttendanceByEvent([eventId]).catch(() => ({} as Record<string, string>));
    if (latest[eventId] !== "showed") await bestEffortUndoShowed({ googleEventId: eventId });
  }

  return NextResponse.json({
    ok: true,
    sync: {
      outcome: sync.outcome,
      syncState: sync.syncState,
      ghlStatus: sync.ghlStatus,
    },
  });
}
