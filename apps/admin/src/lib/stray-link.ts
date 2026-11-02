const BARE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The uuid when the whole path is a bare uuid (`/<uuid>` or `/<uuid>/`):
 * the shape of a pasted document id, or of a `blob:https://hub…/<uuid>`
 * address with the `blob:` dropped (see pages/StrayLinkPage).
 */
export function bareUuidPath(pathname: string): string | null {
  const seg = pathname.replace(/^\/+|\/+$/g, "");
  return BARE_UUID_RE.test(seg) ? seg : null;
}
