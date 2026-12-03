/**
 * A refusal the closer's agent (or the portal) should see verbatim, with a
 * stable code — mapped to an MCP tool error / an HTTP status by the callers.
 */
export type CloserAgentErrorCode =
  | "invalid_request"
  | "not_found"
  | "conflict"
  | "stale"
  | "rate_limited"
  | "unavailable";

const STATUS: Record<CloserAgentErrorCode, number> = {
  invalid_request: 400,
  not_found: 404,
  conflict: 409,
  stale: 409,
  rate_limited: 429,
  unavailable: 503,
};

export class CloserAgentError extends Error {
  constructor(
    public code: CloserAgentErrorCode,
    message: string,
    public details?: Record<string, unknown>
  ) {
    super(message);
  }
  get status(): number {
    return STATUS[this.code];
  }
}
