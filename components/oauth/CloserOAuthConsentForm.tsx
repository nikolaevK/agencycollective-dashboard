"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CardContent, CardFooter } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface CloserOAuthConsentFormProps {
  clientName: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
}

/**
 * Closer consent (client island): name the connection, Approve → a closer
 * agent token bound to a one-time code, Deny → the standard access_denied.
 * No scope picker — the closer tools have one fixed, closer-scoped access.
 */
export function CloserOAuthConsentForm({ clientName, clientId, redirectUri, codeChallenge, state }: CloserOAuthConsentFormProps) {
  const [tokenName, setTokenName] = useState(clientName.slice(0, 100));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const deny = () => {
    const url = new URL(redirectUri);
    url.searchParams.set("error", "access_denied");
    if (state) url.searchParams.set("state", state);
    window.location.href = url.toString();
  };

  const approve = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/oauth/authorize/closer-decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, redirectUri, codeChallenge, state, tokenName: tokenName.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.redirectTo) {
        setError(data.error ?? "Authorization failed");
        setSubmitting(false);
        return;
      }
      window.location.href = data.redirectTo;
    } catch {
      setError("Authorization failed — try again");
      setSubmitting(false);
    }
  };

  return (
    <>
      <CardContent className="space-y-4">
        <div className="grid gap-2">
          <label htmlFor="closer-oauth-name" className="text-sm font-medium leading-none">
            Connection name
          </label>
          <Input
            id="closer-oauth-name"
            value={tokenName}
            onChange={(e) => setTokenName(e.target.value)}
            maxLength={100}
          />
        </div>
        {error && (
          <div role="alert" className="rounded-2xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}
      </CardContent>
      <CardFooter className="flex-col-reverse gap-2 p-4 pt-0 sm:flex-row sm:justify-end md:p-6 md:pt-0">
        <Button type="button" variant="outline" onClick={deny} disabled={submitting} className="w-full sm:w-auto">
          Deny
        </Button>
        <Button type="button" onClick={approve} disabled={submitting || !tokenName.trim()} className="w-full sm:w-auto">
          {submitting && <Loader2 className="animate-spin" />}
          {submitting ? "Connecting…" : "Approve"}
        </Button>
      </CardFooter>
    </>
  );
}
