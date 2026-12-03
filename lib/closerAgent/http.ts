import { NextResponse } from "next/server";
import { CloserAgentError } from "./errors";

/** Portal routes: CloserAgentError → its status + message (+ code/details), else a logged 500. */
export function closerAgentErrorResponse(err: unknown, where: string): NextResponse {
  if (err instanceof CloserAgentError) {
    return NextResponse.json({ error: err.message, code: err.code, ...(err.details ?? {}) }, { status: err.status });
  }
  console.error(`${where} error:`, err instanceof Error ? err.message : err);
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}
