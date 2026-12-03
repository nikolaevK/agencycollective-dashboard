/**
 * Which of a call's email addresses belong to the LEAD. A sales-calendar
 * event also carries the agency's own addresses — the shared calendar
 * (team@…), closers, setters, admins, other staff — and a setter claim often
 * holds the shared address too. Searching GHL / Fathom with those finds the
 * agency's internal contacts (an "ambiguous" lead) and matches every
 * recording, so they're dropped: any staff address, and any address on a
 * staff COMPANY domain (a closer on gmail excludes only their own address).
 * Pure + tested.
 */

const FREE_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "ymail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
  "gmx.com",
  "zoho.com",
]);

function normalize(email: string | null | undefined): string | null {
  const e = email?.trim().toLowerCase();
  return e && e.includes("@") ? e : null;
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

/** A predicate: is this address the agency's own (staff or a staff company domain)? */
export function internalEmailMatcher(staffEmails: (string | null | undefined)[]): (email: string) => boolean {
  const exact = new Set<string>();
  const domains = new Set<string>();
  for (const raw of staffEmails) {
    const e = normalize(raw);
    if (!e) continue;
    exact.add(e);
    const d = domainOf(e);
    if (d && !FREE_MAIL_DOMAINS.has(d)) domains.add(d);
  }
  return (email: string) => {
    const e = normalize(email);
    return !e || exact.has(e) || domains.has(domainOf(e));
  };
}

/** The call's lead addresses: external attendees + the setter claim's, de-duplicated, lowercase. */
export function leadEmailsOf(
  attendees: { email: string }[],
  claimEmail: string | null | undefined,
  isInternal: (email: string) => boolean
): string[] {
  const out = new Set<string>();
  for (const raw of [...attendees.map((a) => a.email), claimEmail]) {
    const e = normalize(raw);
    if (e && !isInternal(e)) out.add(e);
  }
  return [...out];
}
