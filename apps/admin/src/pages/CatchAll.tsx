import { useLocation } from "react-router-dom";
import { ModulePlaceholder } from "./ModulePlaceholder";
import { StrayLinkPage } from "./StrayLinkPage";
import { bareUuidPath } from "@/lib/stray-link";

/**
 * SPA catch-all (replaces the bare ModulePlaceholder at `path: "*"`).
 *
 * A BARE UUID as the whole path (e.g. `/50d9a628-…`) is one of two things:
 * an invoice/receipt id pasted onto the hub (StrayLinkPage looks it up and
 * opens the invoice drawer), or the tail of a `blob:` address copied out of
 * a phone's PDF viewer, which can't be looked up anywhere. StrayLinkPage
 * tells staff which one it was and the right way to send a customer a
 * document. It used to assume "invoice" and open an empty drawer. Every
 * other unmatched path is still an unbuilt module, so it keeps the scaffold.
 *
 * Signed-out visitors never reach here: RequireAuth answers a bare uuid with
 * the customer version of StrayLinkPage instead of the sign-in page.
 */
export function CatchAll() {
  const { pathname } = useLocation();
  const id = bareUuidPath(pathname);
  if (id) return <StrayLinkPage id={id} staff />;
  return <ModulePlaceholder />;
}
