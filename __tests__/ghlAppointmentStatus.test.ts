import { beforeEach, describe, expect, it, vi } from "vitest";

// updateGhlAppointmentStatus: the attendance push. GHL validates every field
// it's sent, so an echoed host that isn't on the calendar's team rejects the
// whole update — the push must still land the status.
const calls: Array<{ method: string; body?: unknown }> = [];
let putResults: Array<unknown | Error> = [];

vi.mock("@/lib/db", () => ({ getDb: () => ({}), ensureMigrated: async () => {} }));
vi.mock("@/lib/cache", () => ({ default: { delete: () => {} } }));
vi.mock("@/lib/ghl/client", async () => {
  class GhlApiError extends Error {
    status: number;
    constructor(status: number, _body: unknown, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    GhlApiError,
    getGhlConfig: () => ({ locationId: "loc" }),
    ghlRequest: async (_path: string, opts: { method?: string; body?: unknown } = {}) => {
      const method = opts.method ?? "GET";
      calls.push({ method, body: opts.body });
      if (method === "GET") {
        return {
          appointment: {
            id: "a1",
            appointmentStatus: "confirmed",
            calendarId: "cal",
            assignedUserId: "outsider",
            title: "Call",
            startTime: "2026-12-02T11:30:00-08:00",
            endTime: "2026-12-02T12:00:00-08:00",
          },
        };
      }
      const next = putResults.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
});

import { updateGhlAppointmentStatus } from "@/lib/ghl/appointments";
import { GhlApiError } from "@/lib/ghl/client";

const showed = { appointment: { id: "a1", appointmentStatus: "showed" } };

beforeEach(() => {
  calls.length = 0;
  putResults = [];
});

describe("updateGhlAppointmentStatus", () => {
  it("sends the full appointment first (what works for every normal push)", async () => {
    putResults = [showed];
    const snap = await updateGhlAppointmentStatus("a1", "showed", "agency");
    expect(snap?.appointmentStatus).toBe("showed");
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toMatchObject({ appointmentStatus: "showed", calendarId: "cal", assignedUserId: "outsider" });
  });

  it("retries with the status alone when GHL rejects an echoed field", async () => {
    putResults = [new GhlApiError(422, null, "The user id not part of calendar team."), showed];
    const snap = await updateGhlAppointmentStatus("a1", "showed", "agency");
    expect(snap?.appointmentStatus).toBe("showed");
    const puts = calls.filter((c) => c.method === "PUT");
    expect(puts.map((p) => p.body)).toEqual([expect.objectContaining({ assignedUserId: "outsider" }), { appointmentStatus: "showed" }]);
  });

  it("doesn't retry auth, missing or server errors", async () => {
    for (const status of [401, 403, 404, 500, 0]) {
      calls.length = 0;
      putResults = [new GhlApiError(status, null, "nope"), showed];
      await expect(updateGhlAppointmentStatus("a1", "showed", "agency")).rejects.toThrow("nope");
      expect(calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    }
  });

  it("surfaces the second rejection when the status alone is refused too", async () => {
    putResults = [new GhlApiError(400, null, "bad host"), new GhlApiError(400, null, "bad status")];
    await expect(updateGhlAppointmentStatus("a1", "showed", "agency")).rejects.toThrow("bad status");
  });
});
