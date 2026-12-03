import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const ADMIN_COOKIE  = "a_sess";
const PORTAL_COOKIE = "u_sess";
const CLOSER_COOKIE = "c_sess";

/**
 * Verify an HMAC-SHA256 signed session token using the Web Crypto API.
 * This is Edge-runtime compatible (no Node.js `crypto` module needed).
 * Token format: base64url(payload).hexsig
 */
async function verifyToken(token: string, secret: string): Promise<boolean> {
  const dot = token.lastIndexOf(".");
  if (dot === -1) return false;

  const payload = token.slice(0, dot);
  const sigHex  = token.slice(dot + 1);

  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const sigBuffer = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
    const expected  = Array.from(new Uint8Array(sigBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Constant-time string comparison
    if (expected.length !== sigHex.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) {
      diff |= expected.charCodeAt(i) ^ sigHex.charCodeAt(i);
    }
    return diff === 0;
  } catch {
    return false;
  }
}

/**
 * Decode the base64url payload without signature verification (caller must verify first).
 * Returns null if the token is expired.
 */
function decodePayload(token: string): Record<string, unknown> | null {
  const dot = token.lastIndexOf(".");
  if (dot === -1) return null;
  try {
    const payload = token.slice(0, dot);
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const data = JSON.parse(json);
    // Enforce token expiration at the middleware level
    if (data.exp && Math.floor(Date.now() / 1000) > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

/** Map route patterns to required permission keys. */
type PermKey = "dashboard" | "analyst" | "studio" | "jsoneditor" | "adcopy" | "invoice" | "users" | "closers" | "media" | "media_manage" | "admin" | "apitokens" | "meta_accounts";

/** A route needs `perm`, or ANY of the listed keys (Creative Studio holds four tools). */
const ROUTE_PERMISSIONS: { match: (p: string) => boolean; perm: PermKey | PermKey[] }[] = [
  // Creative Studio: reachable with any of its tools; the page lists only the
  // tabs an admin holds and each tool's /api route keeps its own key below.
  { match: (p) => p === "/dashboard/creative" || p.startsWith("/dashboard/creative/"), perm: ["analyst", "studio", "jsoneditor", "adcopy"] },
  { match: (p) => p.startsWith("/dashboard/invoice"), perm: "invoice" },
  { match: (p) => p.startsWith("/dashboard/users"), perm: "users" },
  { match: (p) => p.startsWith("/dashboard/meta-accounts"), perm: "meta_accounts" },
  { match: (p) => p.startsWith("/dashboard/closers"), perm: "closers" },
  { match: (p) => p.startsWith("/dashboard/media-buyers"), perm: "media" },
  { match: (p) => p.startsWith("/dashboard/admins"), perm: "admin" },
  { match: (p) => p.startsWith("/dashboard/api-tokens"), perm: "apitokens" },
  { match: (p) => p.startsWith("/dashboard/api-docs"), perm: "apitokens" },
  { match: (p) => p.startsWith("/dashboard/projection"), perm: "dashboard" },
  // Dashboard overview, accounts, alerts, settings need 'dashboard'
  { match: (p) => p === "/dashboard" || p.startsWith("/dashboard/accounts") || p === "/dashboard/alerts" || p === "/dashboard/settings", perm: "dashboard" },
];

/** Map API routes to required permissions (defense in depth). */
const API_PERMISSIONS: { match: (p: string) => boolean; perm: PermKey | PermKey[] }[] = [
  { match: (p) => p.startsWith("/api/chat"), perm: "analyst" },
  { match: (p) => p.startsWith("/api/generate"), perm: "studio" },
  { match: (p) => p.startsWith("/api/json-editor"), perm: "jsoneditor" },
  { match: (p) => p.startsWith("/api/ad-copy"), perm: "adcopy" },
  { match: (p) => p.startsWith("/api/invoice"), perm: "invoice" },
  { match: (p) => p.startsWith("/api/admin/users"), perm: "users" },
  { match: (p) => p.startsWith("/api/admin/clients"), perm: "users" },
  { match: (p) => p.startsWith("/api/admin/ad-accounts"), perm: "users" },
  { match: (p) => p.startsWith("/api/admin/meta-accounts"), perm: "meta_accounts" },
  { match: (p) => p.startsWith("/api/admin/support"), perm: "users" },
  { match: (p) => p.startsWith("/api/admin/closers"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/deals"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/deal-invoices"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/deal-contracts"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/contract-templates"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/docuseal-templates"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/invoice-services"), perm: "invoice" },
  { match: (p) => p.startsWith("/api/admin/payouts"), perm: "closers" },
  { match: (p) => p.startsWith("/api/admin/media-buyers"), perm: "media" },
  { match: (p) => p.startsWith("/api/media-chat"), perm: "media" },
  { match: (p) => p.startsWith("/api/admin/audit-log"), perm: "admin" },
  { match: (p) => p.startsWith("/api/admin/admins"), perm: "admin" },
  { match: (p) => p.startsWith("/api/admin/api-tokens"), perm: "apitokens" },
  { match: (p) => p.startsWith("/api/admin/projection"), perm: "dashboard" },
  // Read-only (GET) Meta lists — the AI Analyst + Ad Copy pickers need them too.
  { match: (p) => p.startsWith("/api/accounts"), perm: ["dashboard", "analyst", "adcopy"] },
  { match: (p) => p === "/api/ads" || p.startsWith("/api/ads/"), perm: "dashboard" },
  { match: (p) => p.startsWith("/api/adsets"), perm: ["dashboard", "analyst", "adcopy"] },
  { match: (p) => p.startsWith("/api/campaigns"), perm: ["dashboard", "analyst", "adcopy"] },
  { match: (p) => p.startsWith("/api/insights"), perm: "dashboard" },
  { match: (p) => p.startsWith("/api/alerts"), perm: "dashboard" },
  { match: (p) => p.startsWith("/api/settings"), perm: "dashboard" },
  { match: (p) => p.startsWith("/api/push"), perm: "dashboard" },
];

/**
 * Resolve an effective permission. A Head of Paid Media (`media_manage`)
 * implies media-buyer access (`media`) — the route handlers/actions already
 * accept either, so the middleware gate must match or a manager-only admin
 * gets locked out of the whole Media Buyers surface.
 */
function hasPerm(perms: Record<string, boolean>, key: PermKey): boolean {
  if (perms[key]) return true;
  if (key === "media" && perms["media_manage"]) return true;
  return false;
}

function hasRoutePerm(perms: Record<string, boolean>, need: PermKey | PermKey[]): boolean {
  return Array.isArray(need) ? need.some((key) => hasPerm(perms, key)) : hasPerm(perms, need);
}

/**
 * Best landing page for an admin WITHOUT the `dashboard` permission (e.g. an
 * external partner admin holding only `users`). Login always sends to
 * /dashboard; bouncing such an admin to "Access Denied" as their FIRST screen
 * is technically correct but reads like a broken account — forward them to
 * the first page they can actually use instead. /dashboard/team is the final
 * fallback (visible to every admin).
 */
const LANDING_FALLBACKS: { perm: PermKey; path: string }[] = [
  { perm: "users", path: "/dashboard/users" },
  { perm: "closers", path: "/dashboard/closers" },
  { perm: "media", path: "/dashboard/media-buyers" },
  { perm: "analyst", path: "/dashboard/creative?tab=analyst" },
  { perm: "invoice", path: "/dashboard/invoice" },
  { perm: "meta_accounts", path: "/dashboard/meta-accounts" },
  { perm: "studio", path: "/dashboard/creative?tab=image" },
  { perm: "adcopy", path: "/dashboard/creative?tab=ad-copy" },
  { perm: "jsoneditor", path: "/dashboard/creative?tab=json" },
  { perm: "admin", path: "/dashboard/admins" },
  { perm: "apitokens", path: "/dashboard/api-tokens" },
];

function fallbackLanding(perms: Record<string, boolean>): string {
  for (const { perm, path } of LANDING_FALLBACKS) {
    if (hasPerm(perms, perm)) return path;
  }
  return "/dashboard/team";
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const secret = process.env.SESSION_SECRET ?? "";

  // ── Admin dashboard (/dashboard and /dashboard/*) ────────────────────────
  if (pathname === "/dashboard" || pathname.startsWith("/dashboard/")) {
    // Allow the unauthorized page without further permission checks
    if (pathname === "/dashboard/unauthorized") {
      const token = request.cookies.get(ADMIN_COOKIE)?.value;
      if (!token) return NextResponse.redirect(new URL("/?portal=admin", request.url));
      const valid = secret ? await verifyToken(token, secret) : false;
      if (!valid) {
        const res = NextResponse.redirect(new URL("/?portal=admin", request.url));
        res.cookies.delete(ADMIN_COOKIE);
        return res;
      }
      return NextResponse.next();
    }

    const token = request.cookies.get(ADMIN_COOKIE)?.value;
    if (!token) {
      return NextResponse.redirect(new URL("/?portal=admin", request.url));
    }
    const valid = secret ? await verifyToken(token, secret) : false;
    if (!valid) {
      const res = NextResponse.redirect(new URL("/?portal=admin", request.url));
      res.cookies.delete(ADMIN_COOKIE);
      return res;
    }

    // ── Per-route permission enforcement ──────────────────────────────────
    const data = decodePayload(token);
    if (data) {
      const isSuper = Boolean(data.isSuper);
      if (!isSuper) {
        const perms = (data.permissions ?? {}) as Record<string, boolean>;
        for (const route of ROUTE_PERMISSIONS) {
          if (route.match(pathname) && !hasRoutePerm(perms, route.perm)) {
            // The bare /dashboard is where login (and the sidebar logo) always
            // lands — an admin without the `dashboard` perm gets forwarded to
            // their first permitted page instead of an Access Denied screen.
            // Deep links to other denied pages still get the explicit denial.
            if (pathname === "/dashboard") {
              return NextResponse.redirect(new URL(fallbackLanding(perms), request.url));
            }
            return NextResponse.redirect(new URL("/dashboard/unauthorized", request.url));
          }
        }
      }
    }
  }

  // ── Admin API routes — permission enforcement ────────────────────────────
  if (pathname.startsWith("/api/")) {
    const token = request.cookies.get(ADMIN_COOKIE)?.value;
    if (token && secret) {
      const valid = await verifyToken(token, secret);
      if (valid) {
        const data = decodePayload(token);
        if (data && !Boolean(data.isSuper)) {
          const perms = (data.permissions ?? {}) as Record<string, boolean>;
          for (const route of API_PERMISSIONS) {
            if (route.match(pathname) && !hasRoutePerm(perms, route.perm)) {
              return NextResponse.json({ error: "Forbidden" }, { status: 403 });
            }
          }
        }
      }
    }
  }

  // ── Closer portal (/closer/*) ────────────────────────────────────────────
  // Middleware only enforces session validity. Role-based routing (setter vs
  // closer) is handled authoritatively in the layout's DB check. Mixing the
  // two produced redirect loops when an admin changed a user's role and
  // middleware's stale-token role fought the layout's fresh-DB role.
  if (pathname.startsWith("/closer/") && pathname !== "/closer/login") {
    const token = request.cookies.get(CLOSER_COOKIE)?.value;
    if (!token) {
      return NextResponse.redirect(new URL("/?portal=closer", request.url));
    }
    const valid = secret ? await verifyToken(token, secret) : false;
    if (!valid) {
      const res = NextResponse.redirect(new URL("/?portal=closer", request.url));
      res.cookies.delete(CLOSER_COOKIE);
      return res;
    }
  }

  // ── Closer portal API routes — session enforcement ────────────────────
  // A few endpoints under /api/closer are intentionally dual-auth (admin OR
  // closer) because the admin team-calendar reuses them — e.g. the GHL
  // attendance resync. For those, a valid admin session is sufficient; the
  // route handler still enforces fine-grained attribution rules (asAdmin
  // requires an admin session). Without this exception an admin-only user
  // (a_sess but no c_sess) is rejected here before the handler ever runs.
  if (pathname.startsWith("/api/closer/")) {
    const DUAL_AUTH_CLOSER_APIS = ["/api/closer/attendance/resync"];
    const allowsAdmin = DUAL_AUTH_CLOSER_APIS.some((p) => pathname === p);

    const closerToken = request.cookies.get(CLOSER_COOKIE)?.value;
    const closerValid = closerToken && secret ? await verifyToken(closerToken, secret) : false;

    if (!closerValid) {
      let adminValid = false;
      if (allowsAdmin) {
        const adminToken = request.cookies.get(ADMIN_COOKIE)?.value;
        adminValid = adminToken && secret ? await verifyToken(adminToken, secret) : false;
      }
      if (!adminValid) {
        // Fathom connect + its OAuth return are browser navigations, not
        // fetches: send an expired session to the login page, not raw JSON.
        if (pathname === "/api/closer/fathom/connect" || pathname === "/api/closer/fathom/callback") {
          return NextResponse.redirect(new URL("/?portal=closer", request.url));
        }
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }
  }

  // ── Client portal (/{slug}/portal/*) ────────────────────────────────────
  // Excludes /api/* — without the guard, "/api/portal/..." would match here
  // (because [^/]+ greedily matches "api") and bounce as if it were a page.
  if (!pathname.startsWith("/api/") && /^\/[^/]+\/portal(\/|$)/.test(pathname)) {
    const token = request.cookies.get(PORTAL_COOKIE)?.value;
    if (!token) {
      return NextResponse.redirect(new URL("/?portal=client", request.url));
    }
    // Portal token uses the same signing scheme
    const valid = secret ? await verifyToken(token, secret) : false;
    if (!valid) {
      const res = NextResponse.redirect(new URL("/?portal=client", request.url));
      res.cookies.delete(PORTAL_COOKIE);
      return res;
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/:slug/portal/:path*",
    "/dashboard",
    "/dashboard/:path*",
    "/closer/:path*",
    "/api/chat/:path*",
    "/api/generate/:path*",
    "/api/json-editor/:path*",
    "/api/ad-copy/:path*",
    "/api/invoice/:path*",
    "/api/admin/users/:path*",
    "/api/admin/clients/:path*",
    "/api/admin/ad-accounts/:path*",
    "/api/admin/meta-accounts/:path*",
    "/api/admin/support/:path*",
    "/api/admin/closers/:path*",
    "/api/admin/deals/:path*",
    "/api/admin/deal-invoices/:path*",
    "/api/admin/deal-contracts/:path*",
    "/api/admin/contract-templates/:path*",
    "/api/admin/docuseal-templates/:path*",
    "/api/admin/invoice-services/:path*",
    "/api/admin/payouts/:path*",
    "/api/admin/media-buyers/:path*",
    "/api/media-chat/:path*",
    "/api/admin/agency-config/:path*",
    "/api/admin/audit-log/:path*",
    "/api/admin/admins/:path*",
    // Session-gated only (no API_PERMISSIONS entry) — the Team hub's
    // self-vs-privileged checks live in-route (lib/teamAuth.ts).
    "/api/admin/team/:path*",
    // Cookie-gated token management. NOTE: /api/v1/* and /api/mcp are
    // deliberately NOT matched — they are bearer-token authed in-route
    // (Node runtime; DB token lookups can't run in Edge middleware).
    "/api/admin/api-tokens/:path*",
    "/api/admin/projection/:path*",
    "/api/closer/:path*",
    "/api/calendar/:path*",
    "/api/accounts/:path*",
    "/api/ads/:path*",
    "/api/adsets/:path*",
    "/api/campaigns/:path*",
    "/api/insights/:path*",
    "/api/alerts/:path*",
    "/api/settings/:path*",
    "/api/push/:path*",
  ],
};
