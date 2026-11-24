/**
 * Parse a comma-separated (or repeated) UUID query param — `?ids=a,b,c` or
 * `?ids=a&ids=b` — into a clean, de-duplicated, order-preserving list.
 *
 * Used by the public products endpoint (the home carousel resolves the
 * Studio-curated "featured products" through it) and by the Studio picker.
 *
 * Returns `undefined` when the param is ABSENT, so callers can tell "no filter
 * asked for" apart from "a filter was asked for but nothing valid survived" —
 * the second must match NOTHING, never silently widen to "everything".
 */

"use strict";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseIdList(raw, { max = 60 } = {}) {
  if (raw === undefined || raw === null) return undefined;
  const seen = new Set();
  const out = [];
  for (const piece of [].concat(raw).flatMap((v) => String(v).split(","))) {
    const id = piece.trim().toLowerCase();
    if (!UUID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

module.exports = { parseIdList, UUID_RE };
