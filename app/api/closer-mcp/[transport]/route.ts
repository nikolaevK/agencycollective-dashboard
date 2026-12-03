export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 120;

import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { z } from "zod";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { verifyCloserAgentToken, bumpCloserTokenUsage, type CloserAgentToken } from "@/lib/closerAgentTokens";
import type { CloserRecord } from "@/lib/closers";
import { readDealsByCloser } from "@/lib/deals";
import { readInvoiceServices } from "@/lib/invoiceServices";
import { parseServiceCategory } from "@/lib/serviceCategory";
import { getConfiguredSubAccountIds } from "@/lib/ghl/subAccounts";
import { getFathomConnectionInfo } from "@/lib/fathom/connection";
import { checkRate } from "@/lib/rateLimit";
import { INDUSTRIES, PAYMENT_TYPES } from "@/components/closers/types";
import { EVIDENCE_FIELDS, EVIDENCE_SOURCES, MAX_EVIDENCE_ITEMS } from "@/lib/dealDraftEvidence";
import { CloserAgentError } from "@/lib/closerAgent/errors";
import { listCloserCalls } from "@/lib/closerAgent/calls";
import {
  getCallContext,
  getCloserRecording,
  getCloserTranscript,
  listCloserRecordings,
  DEFAULT_TRANSCRIPT_CHARS,
  MAX_TRANSCRIPT_CHARS,
} from "@/lib/closerAgent/context";
import { getLeadDetail, parseSubAccount, searchLeads, DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT } from "@/lib/closerAgent/lead";
import {
  AGENT_DRAFT_STATUSES,
  createAgentDraft,
  getAgentDraft,
  agentDraftFields,
  listAgentDrafts,
  updateAgentDraft,
  withdrawAgentDraft,
} from "@/lib/closerAgent/drafts";
import {
  CLOSER_AGENT_INSTRUCTIONS,
  CLOSER_MCP_PATH,
  draftCallPrompt,
  draftRecentCallsPrompt,
} from "@/lib/closerAgent/instructions";
import { plain, untrusted } from "@/lib/closerAgent/untrusted";

/**
 * Closer MCP server (Streamable HTTP) at /api/closer-mcp/mcp — a closer
 * connects their OWN agent (Claude.ai connector via OAuth, or Claude Code /
 * any MCP client with an `ac_clsr_…` token from the portal's AI Agent page).
 *
 * Separate from the admin MCP (/api/mcp) on purpose: different token type
 * (admin tokens are `ac_live_`, rejected here and vice versa), every call is
 * scoped to the token's closer, and the only write is a deal DRAFT the closer
 * reviews + submits in the portal. Reads: the sales calendar, GHL (same reach
 * as the portal's GHL Contacts page) and the closer's own Fathom. The closer
 * row is re-checked on every request (deactivated / turned setter → 401).
 * Deliberately OUT of the middleware matcher (bearer auth, Node runtime).
 */

const RATE_PER_MIN = 60;

interface Ctx {
  closer: CloserRecord;
  token: CloserAgentToken;
}

type ToolExtra = { authInfo?: AuthInfo };
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

async function run(extra: ToolExtra, tool: string, fn: (ctx: Ctx) => Promise<unknown>): Promise<ToolResult> {
  const ctx = extra.authInfo?.extra as Partial<Ctx> | undefined;
  if (!ctx?.closer || !ctx.token) return errorResult("Error (unauthorized): missing or invalid bearer token.");
  // Per CLOSER, not per token — several tokens can't multiply the budget
  // (Fathom itself allows 60 calls/min per user).
  const rate = checkRate(`closer-mcp:${ctx.closer.id}`, RATE_PER_MIN, 60_000);
  if (!rate.ok) return errorResult(`Error (rate_limited): too many calls — retry in ${rate.retryAfter}s.`);
  bumpCloserTokenUsage(ctx.token.id).catch(() => {});
  try {
    const data = await fn(ctx as Ctx);
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  } catch (err) {
    if (err instanceof CloserAgentError) {
      const details = err.details ? ` ${JSON.stringify(err.details)}` : "";
      return errorResult(`Error (${err.code}): ${err.message}${details}`);
    }
    console.error(`[closer-mcp] ${tool} failed:`, err instanceof Error ? err.message : err);
    return errorResult("Error (internal): something went wrong — try again shortly.");
  }
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

/* ── Input schemas ─────────────────────────────────────────────────────── */

/* Id shapes — checked before any outside call, so no odd string ("..",
   slashes) ever lands in a Google / Fathom / GHL URL path. Event ids stop at
   300 chars: that's what a draft stores (lib/dealDraftFields.ts) — a longer
   one would be cut and point at another event. */
const EVENT_ID = z.string().regex(/^[A-Za-z0-9_-]{1,300}$/, "a calendar event id from listMyCalls");
const RECORDING_ID = z.string().regex(/^\d{1,20}$/, "a Fathom recording id (digits)");
const CONTACT_ID = z.string().regex(/^[A-Za-z0-9]{1,64}$/, "a GHL contact id");

const evidenceItem = z.object({
  field: z.enum(EVIDENCE_FIELDS).describe("Deal field this supports (general = the deal as a whole)"),
  source: z.enum(EVIDENCE_SOURCES),
  detail: z.string().describe("Short quote or reason (≤ 400 chars)"),
  at: z.string().nullable().optional().describe("Fathom timestamp hh:mm:ss"),
  url: z.string().nullable().optional().describe("https link, e.g. the Fathom moment"),
});

/** Only closed deals reach the admin Deal queue, where the proposal goes out. */
const STATUS_RULE =
  "closed whenever a proposal (invoice + contract) should be sent to the lead — they agreed, or asked for / were promised a proposal. Only closed deals reach the admin Deal queue, where proposals are sent; follow_up / not_closed / rescheduled never get one.";

const draftFields = {
  clientName: z.string().optional().describe("Lead's full name"),
  clientEmail: z.string().nullable().optional().describe("Lead's email — the invoice goes here"),
  dealValue: z.number().int().optional().describe("Agreed amount in integer CENTS (required when status is closed)"),
  status: z.enum(AGENT_DRAFT_STATUSES).optional().describe(STATUS_RULE),
  serviceCategory: z.array(z.string()).optional().describe("Service names exactly as getDealOptions.services lists them"),
  industry: z.string().nullable().optional().describe("One of getDealOptions.industries"),
  closingDate: z.string().nullable().optional().describe("yyyy-mm-dd — the day they agreed"),
  paymentType: z.enum(["local", "international"]).optional(),
  brandName: z.string().nullable().optional(),
  website: z.string().nullable().optional(),
  notes: z.string().nullable().optional().describe("Deal summary for whoever prepares the invoice + contract"),
  additionalCcEmails: z.array(z.string()).optional().describe("Extra invoice recipients (max 10)"),
  fathomRecordingId: RECORDING_ID.nullable().optional().describe("The Fathom recording you drew from"),
  evidence: z.array(evidenceItem).max(MAX_EVIDENCE_ITEMS).optional().describe("Where each value came from"),
  note: z.string().nullable().optional().describe("Message to the closer: open questions, missing info"),
};

/* ── Server ────────────────────────────────────────────────────────────── */

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "getStarted",
      {
        title: "Get started",
        description: "Call this first: the procedure for drafting deals, who you work for, and which sources are connected.",
        inputSchema: {},
        annotations: { ...READ, openWorldHint: false },
      },
      async (_args, extra) =>
        run(extra, "getStarted", async ({ closer, token }) => {
          const fathom = await getFathomConnectionInfo(closer.id);
          return {
            instructions: CLOSER_AGENT_INSTRUCTIONS,
            closer: { name: closer.displayName, email: closer.email },
            token: token.name,
            sources: {
              calendar: "shared sales calendar",
              ghlSubAccounts: getConfiguredSubAccountIds(),
              fathom: !fathom.configured
                ? "not set up by the agency yet"
                : !fathom.connected
                  ? "not connected — the closer can connect it on the AI Agent page"
                  : fathom.status === "reauth_required"
                    ? "needs reconnecting on the AI Agent page"
                    : "connected",
            },
          };
        })
    );

    server.registerTool(
      "listMyCalls",
      {
        title: "List calls",
        description:
          "Sales-calendar calls in a window (default: last 7 days → tomorrow, max 31 days), NEWEST FIRST, with this closer's deal / pending draft / attendance on each and the setter's claim.",
        inputSchema: {
          from: z.string().optional().describe("yyyy-mm-dd (a US Pacific day) or ISO (default: 7 days ago)"),
          to: z.string().optional().describe("yyyy-mm-dd (a US Pacific day, inclusive) or ISO (default: tomorrow)"),
          query: z.string().optional().describe("Filter by title, attendee or lead name/email"),
          onlyMine: z.boolean().optional().describe("Only calls this closer attended or already worked"),
          onlyWithoutDeal: z.boolean().optional().describe("Skip calls that already have this closer's deal"),
          limit: z.number().int().optional().describe("Max results (default 100, max 250)"),
        },
        annotations: READ,
      },
      async (args, extra) => run(extra, "listMyCalls", ({ closer }) => listCloserCalls(closer, args).then((calls) => ({ calls })))
    );

    server.registerTool(
      "getCallContext",
      {
        title: "Get call context",
        description:
          "Everything to draft one call's deal: calendar event, setter claim, GHL lead (contact, opportunities, notes, recent messages), the matched Fathom recording (summary + action items) and existing deals/drafts.",
        inputSchema: {
          eventId: EVENT_ID.describe("From listMyCalls"),
          fathomRecordingId: RECORDING_ID.optional().describe("Pick the recording when the match is ambiguous / missing"),
          ghlContactId: CONTACT_ID.optional().describe("Pick the GHL contact when ambiguous (with ghlSubAccount)"),
          ghlSubAccount: z.string().optional(),
          messageLimit: z
            .number()
            .int()
            .optional()
            .describe(`Recent GHL messages to include (default ${DEFAULT_MESSAGE_LIMIT}, max ${MAX_MESSAGE_LIMIT})`),
        },
        annotations: READ,
      },
      async (args, extra) =>
        run(extra, "getCallContext", ({ closer }) =>
          getCallContext(closer, {
            eventId: args.eventId,
            fathomRecordingId: args.fathomRecordingId ?? null,
            ghlContactId: args.ghlContactId ?? null,
            ghlSubAccount: args.ghlContactId ? parseSubAccount(args.ghlSubAccount) : null,
            messageLimit: args.messageLimit,
          })
        )
    );

    server.registerTool(
      "getCallTranscript",
      {
        title: "Get call transcript",
        description: `A Fathom recording's transcript, paged ("[hh:mm:ss] Speaker: text" lines; ${DEFAULT_TRANSCRIPT_CHARS} chars per page by default). Use when the summary doesn't settle price or terms.`,
        inputSchema: {
          recordingId: RECORDING_ID,
          offset: z.number().int().optional().describe("Line to start from (nextOffset of the previous page)"),
          maxChars: z.number().int().optional().describe(`Page size in characters (max ${MAX_TRANSCRIPT_CHARS})`),
        },
        annotations: READ,
      },
      async (args, extra) =>
        run(extra, "getCallTranscript", ({ closer }) => getCloserTranscript(closer.id, args.recordingId, args))
    );

    server.registerTool(
      "listFathomRecordings",
      {
        title: "List Fathom recordings",
        description: "This closer's Fathom recordings in a window (default: last 7 days, max 31 days).",
        inputSchema: {
          from: z.string().optional().describe("yyyy-mm-dd (a US Pacific day) or ISO"),
          to: z.string().optional().describe("yyyy-mm-dd (a US Pacific day, inclusive) or ISO"),
        },
        annotations: READ,
      },
      async (args, extra) => run(extra, "listFathomRecordings", ({ closer }) => listCloserRecordings(closer.id, args))
    );

    server.registerTool(
      "getFathomRecording",
      {
        title: "Get Fathom recording",
        description: "One recording's summary and action items.",
        inputSchema: { recordingId: RECORDING_ID },
        annotations: READ,
      },
      async (args, extra) => run(extra, "getFathomRecording", ({ closer }) => getCloserRecording(closer.id, args.recordingId))
    );

    server.registerTool(
      "searchGhlContacts",
      {
        title: "Search GHL contacts",
        description: "Search GHL contacts by name, email or company — one sub-account or all.",
        inputSchema: {
          query: z.string(),
          subAccount: z.string().optional().describe(`One of: ${getConfiguredSubAccountIds().join(", ") || "(none configured)"}`),
          limit: z.number().int().optional().describe("Per sub-account (default 10, max 25)"),
        },
        annotations: READ,
      },
      async (args, extra) =>
        run(extra, "searchGhlContacts", () =>
          searchLeads(args.query, {
            subAccount: args.subAccount ? parseSubAccount(args.subAccount) : undefined,
            limit: args.limit,
          })
        )
    );

    server.registerTool(
      "getGhlContact",
      {
        title: "Get GHL contact",
        description: "A GHL contact with opportunities, notes and recent messages.",
        inputSchema: {
          contactId: CONTACT_ID,
          subAccount: z.string(),
          messageLimit: z.number().int().optional().describe(`default ${DEFAULT_MESSAGE_LIMIT}, max ${MAX_MESSAGE_LIMIT}`),
        },
        annotations: READ,
      },
      async (args, extra) =>
        run(extra, "getGhlContact", async () => {
          const lead = await getLeadDetail(args.contactId, parseSubAccount(args.subAccount), {
            messageLimit: args.messageLimit,
          });
          if (!lead) throw new CloserAgentError("not_found", "No such contact in that sub-account.");
          return lead;
        })
    );

    server.registerTool(
      "getDealOptions",
      {
        title: "Get deal options",
        description: "Allowed values for a deal draft: services (exact names), industries, statuses, payment types.",
        inputSchema: {},
        annotations: { ...READ, openWorldHint: false },
      },
      async (_args, extra) =>
        run(extra, "getDealOptions", async () => {
          const services = await readInvoiceServices();
          const seen = new Set<string>();
          return {
            services: services
              .map((s) => ({ name: s.internalLabel || s.name, invoiceHeader: s.name, presetRateCents: s.rate }))
              .filter((s) => !seen.has(s.name) && seen.add(s.name)),
            industries: INDUSTRIES,
            statuses: AGENT_DRAFT_STATUSES,
            paymentTypes: PAYMENT_TYPES.map((p) => ({ value: p.value, label: p.label })),
            statusRule: STATUS_RULE,
            valueRule: "dealValue (cents) is required when status is closed",
          };
        })
    );

    server.registerTool(
      "listMyDeals",
      {
        title: "List my deals",
        description: "This closer's recent deals (newest first) — how they usually record service, value and notes.",
        inputSchema: { limit: z.number().int().optional().describe("default 20, max 100") },
        annotations: { ...READ, openWorldHint: false },
      },
      async (args, extra) =>
        run(extra, "listMyDeals", async ({ closer }) => {
          const deals = await readDealsByCloser(closer.id, Math.min(Math.max(args.limit ?? 20, 1), 100));
          return {
            deals: deals.map((d) => ({
              dealId: d.id,
              clientName: plain(d.clientName, 200),
              clientEmail: d.clientEmail,
              brandName: plain(d.brandName, 200),
              status: d.status,
              dealValueCents: d.dealValue,
              serviceCategory: parseServiceCategory(d.serviceCategory),
              industry: d.industry,
              closingDate: d.closingDate,
              paymentType: d.paymentType,
              notes: untrusted("deal_notes", d.notes, 800),
              eventId: d.googleEventId,
            })),
          };
        })
    );

    server.registerTool(
      "listDealDrafts",
      {
        title: "List deal drafts",
        description: "Drafts you prepared for this closer (pending = waiting for review; approved → dealId; rejected → reviewNote).",
        inputSchema: {
          status: z.enum(["pending", "approved", "rejected"]).optional(),
          limit: z.number().int().optional().describe("default 50, max 200"),
        },
        annotations: { ...READ, openWorldHint: false },
      },
      async (args, extra) =>
        run(extra, "listDealDrafts", async ({ closer }) => ({
          drafts: (await listAgentDrafts(closer, args.status, args.limit)).map((d) => ({
            draftId: d.id,
            status: d.status,
            clientName: d.fields.clientName,
            dealValueCents: d.fields.dealValue,
            dealStatus: d.fields.status,
            eventId: d.fields.googleEventId,
            dealId: d.dealId,
            reviewNote: d.reviewNote,
            updatedAt: d.updatedAt,
          })),
        }))
    );

    server.registerTool(
      "getDealDraft",
      {
        title: "Get deal draft",
        description:
          "One draft with its fields, evidence, review outcome and invoicePreview — the invoice approval would generate (CENTS: unitPriceCents, totalCents). invoicePreview is null unless the draft is closed with a value: only closed deals get paperwork.",
        inputSchema: { draftId: z.string() },
        annotations: { ...READ, openWorldHint: false },
      },
      async (args, extra) =>
        run(extra, "getDealDraft", async ({ closer }) => {
          const { draft, invoicePreview } = await getAgentDraft(closer, args.draftId);
          return { draft: { ...draft, fields: agentDraftFields(draft.fields) }, invoicePreview };
        })
    );

    server.registerTool(
      "createDealDraft",
      {
        title: "Create deal draft",
        description:
          "Create a deal draft for this closer to review. Pass eventId to tie it to the call (one pending draft per call — a second one answers conflict with existingDraftId). Nothing is sent and no deal exists until the closer submits it.",
        inputSchema: {
          eventId: EVENT_ID.nullable().optional().describe("The call (from listMyCalls)"),
          ...draftFields,
          clientName: z.string().describe("Lead's full name"),
          status: z.enum(AGENT_DRAFT_STATUSES).describe(STATUS_RULE),
        },
        annotations: WRITE,
      },
      async (args, extra) =>
        run(extra, "createDealDraft", async ({ closer, token }) => {
          const draft = await createAgentDraft(closer, token.name, args);
          return { draftId: draft.id, updatedAt: draft.updatedAt, status: draft.status, fields: agentDraftFields(draft.fields) };
        })
    );

    server.registerTool(
      "updateDealDraft",
      {
        title: "Update deal draft",
        description:
          "Revise a PENDING draft (only the fields you pass change; evidence, when passed, replaces the list). baseUpdatedAt is required: the draft's updatedAt from your last read — a newer version answers stale (re-read, then retry).",
        inputSchema: {
          draftId: z.string(),
          baseUpdatedAt: z
            .string()
            .describe("updatedAt from your last read (createDealDraft, getDealDraft, listDealDrafts or getCallContext)"),
          eventId: EVENT_ID.nullable().optional(),
          ...draftFields,
        },
        annotations: { ...WRITE, idempotentHint: true },
      },
      async (args, extra) =>
        run(extra, "updateDealDraft", async ({ closer }) => {
          const { draftId, ...rest } = args;
          const draft = await updateAgentDraft(closer, draftId, rest);
          return { draftId: draft.id, updatedAt: draft.updatedAt, status: draft.status, fields: agentDraftFields(draft.fields) };
        })
    );

    server.registerTool(
      "deleteDealDraft",
      {
        title: "Withdraw deal draft",
        description: "Withdraw a PENDING draft you created (e.g. drafted for the wrong call).",
        inputSchema: { draftId: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      },
      async (args, extra) =>
        run(extra, "deleteDealDraft", async ({ closer }) => {
          await withdrawAgentDraft(closer, args.draftId);
          return { deleted: true, draftId: args.draftId };
        })
    );

    server.registerPrompt(
      "draft_deal_from_call",
      {
        title: "Draft the deal for a call",
        description: "Prepare one call's deal draft from Fathom, GHL and the calendar. The closer reviews + submits it.",
        argsSchema: {
          eventId: z.string().optional().describe("Calendar event id (optional)"),
          lead: z.string().optional().describe("Or the lead's name / email to find the call"),
        },
      },
      ({ eventId, lead }) => ({
        messages: [
          {
            role: "user" as const,
            content: { type: "text" as const, text: draftCallPrompt(eventId?.trim() || null, lead?.trim() || null) },
          },
        ],
      })
    );

    server.registerPrompt(
      "draft_recent_calls",
      {
        title: "Draft deals for recent calls",
        description: "Prepare drafts for every recent call that has no deal yet.",
        argsSchema: { days: z.string().optional().describe("How many days back (1–14, default 2)") },
      },
      ({ days }) => {
        const n = Math.min(Math.max(Number.parseInt(days ?? "", 10) || 2, 1), 14);
        return { messages: [{ role: "user" as const, content: { type: "text" as const, text: draftRecentCallsPrompt(n) } }] };
      }
    );
  },
  {
    serverInfo: { name: "agency-collective-closer", version: "1.0.0" },
    instructions: CLOSER_AGENT_INSTRUCTIONS,
  },
  { basePath: "/api/closer-mcp", maxDuration }
);

const verifyToken = async (_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> => {
  if (!bearerToken) return undefined;
  const verified = await verifyCloserAgentToken(bearerToken);
  if (!verified) return undefined;
  return {
    token: bearerToken,
    scopes: ["closer_agent"],
    clientId: verified.token.id,
    extra: { closer: verified.closer, token: verified.token },
  };
};

// 401s point at this endpoint's own resource metadata → the shared OAuth
// server, whose consent screen signs the CLOSER in (resource = this URL).
const authHandler = withMcpAuth(handler, verifyToken, {
  required: true,
  resourceMetadataPath: `/.well-known/oauth-protected-resource${CLOSER_MCP_PATH}`,
});

export { authHandler as GET, authHandler as POST, authHandler as DELETE };
