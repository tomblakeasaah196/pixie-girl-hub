/**
 * Links that name the business they belong to — `?brand=<key>`.
 *
 * A notification is about ONE business's record, but every API call goes out
 * under the ACTIVE business (X-Brand-Context). A Faitlyn order opened while
 * the app sat on Pixie Girl therefore loaded under the wrong business and
 * showed "Something went wrong". The server now tags push links with their
 * business (deep-links.js `withBrand`); in-app notifications carry it in
 * `business`. These helpers read and strip that tag so the app can switch to
 * the business first and then open a clean URL.
 */

export const BRAND_PARAM = "brand";
const BRAND_KEY = /^[a-z][a-z0-9_]{1,40}$/;

/** Split an app-relative link into its parts (null for anything else). */
function parts(url: string): { path: string; params: URLSearchParams; hash: string } | null {
  if (!url || !url.startsWith("/") || url.startsWith("//")) return null;
  const hashAt = url.indexOf("#");
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : url.slice(hashAt);
  const qAt = beforeHash.indexOf("?");
  const path = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  const params = new URLSearchParams(qAt === -1 ? "" : beforeHash.slice(qAt + 1));
  return { path, params, hash };
}

/** The business a link or a `?query` names, or null. */
export function brandOf(urlOrSearch: string | null | undefined): string | null {
  if (!urlOrSearch) return null;
  const params = urlOrSearch.startsWith("?")
    ? new URLSearchParams(urlOrSearch)
    : parts(urlOrSearch)?.params;
  const key = params?.get(BRAND_PARAM) ?? null;
  return key && BRAND_KEY.test(key) ? key : null;
}

/** The same link without its `brand` tag (other params and the hash kept). */
export function withoutBrand(url: string): string {
  const p = parts(url);
  if (!p || !p.params.has(BRAND_PARAM)) return url;
  p.params.delete(BRAND_PARAM);
  const qs = p.params.toString();
  return `${p.path}${qs ? `?${qs}` : ""}${p.hash}`;
}

/** The same `?query` string without its `brand` tag. */
export function searchWithoutBrand(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(BRAND_PARAM);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

/** True when the link stays inside this app (never an external redirect). */
export function isAppLink(url: string | null | undefined): url is string {
  return !!url && parts(url) !== null;
}
