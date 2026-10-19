/**
 * Where to go after signing in.
 *
 * A notification opened while signed out (a push on a locked phone, a link
 * from yesterday) used to land on the Command Center after sign-in: the guard
 * kept only the path in router state and nothing read it. The guard now
 * remembers the WHOLE link — path, query (record + business) and hash — in
 * sessionStorage, which survives the full page loads a sign-in can involve,
 * and every post-sign-in step takes it once.
 *
 * Per tab, single-use, and short-lived (30 min), so a stale target can never
 * hijack a later, unrelated sign-in.
 */

import { isAppLink } from "@/lib/brand-link";

const KEY = "pgh-return-to";
const TTL_MS = 30 * 60 * 1000;
// Pages that are themselves part of signing in — never a destination.
const NOT_A_DESTINATION = /^\/(login|select-entity|reset-password)(\/|\?|#|$)/;

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Remember the link a signed-out visitor was trying to open. */
export function rememberReturnTo(url: string): void {
  if (!isAppLink(url) || NOT_A_DESTINATION.test(url) || url === "/") return;
  try {
    storage()?.setItem(KEY, JSON.stringify({ url, at: Date.now() }));
  } catch {
    /* storage full / disabled — sign-in still works, just lands home */
  }
}

/** The remembered link, if any — consumed: a second call returns null. */
export function takeReturnTo(): string | null {
  const s = storage();
  if (!s) return null;
  try {
    const raw = s.getItem(KEY);
    s.removeItem(KEY);
    if (!raw) return null;
    const { url, at } = JSON.parse(raw) as { url?: string; at?: number };
    if (!isAppLink(url) || NOT_A_DESTINATION.test(url)) return null;
    if (typeof at !== "number" || Date.now() - at > TTL_MS) return null;
    return url;
  } catch {
    return null;
  }
}

// One sign-in fires more than one redirect in the same burst (the sign-in
// form AND the login page's "already signed in" effect). Both must agree, so
// the first to ask claims the remembered link and the others get the same
// answer for a minute instead of a now-empty store.
let claimed: { url: string | null; at: number } | null = null;

/** Where this sign-in should land: the remembered link, or null for home. */
export function postSignInTarget(): string | null {
  if (claimed && Date.now() - claimed.at < 60_000) return claimed.url;
  claimed = { url: takeReturnTo(), at: Date.now() };
  return claimed.url;
}
