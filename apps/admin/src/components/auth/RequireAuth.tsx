import { useEffect, useLayoutEffect, useState } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth";
import { useBusinessStore, useBusinesses } from "@/stores/business";
import { BootSplash } from "@/components/auth/BootSplash";
import { canUseBusiness } from "@/hooks/useBusinessLink";
import { brandOf, searchWithoutBrand } from "@/lib/brand-link";
import { rememberReturnTo } from "@/lib/return-to";
import { StrayLinkPage } from "@/pages/StrayLinkPage";
import { bareUuidPath } from "@/lib/stray-link";

/**
 * Layout guard for the authenticated shell. On first paint the session is
 * "unknown": we run `bootstrap()` (which silently exchanges the httpOnly
 * refresh cookie for an access token) behind a branded splash, then either
 * render the shell or bounce to /login — remembering the WHOLE attempted
 * link (path, query, hash) so the user lands exactly where they meant to
 * after signing in (lib/return-to). The splash holds for its own minimum
 * duration even if `bootstrap()` resolves instantly.
 *
 * It also honours a link's business: `?brand=<key>` (a push notification, a
 * sign-in return, a shared link) switches to that business BEFORE the page
 * renders — so its first fetch goes out under the right business instead of
 * flashing an error — and then drops the tag from the URL.
 */
export function RequireAuth() {
  const status = useAuthStore((s) => s.status);
  const bootstrap = useAuthStore((s) => s.bootstrap);
  const user = useAuthStore((s) => s.user);
  const activeKey = useBusinessStore((s) => s.activeKey);
  const setActive = useBusinessStore((s) => s.setActive);
  const businesses = useBusinesses();
  const qc = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [splashDone, setSplashDone] = useState(false);

  useEffect(() => {
    if (status === "unknown") void bootstrap();
  }, [status, bootstrap]);

  const wanted = status === "authed" ? brandOf(location.search) : null;
  const mustSwitch =
    !!wanted &&
    wanted !== activeKey &&
    canUseBusiness(wanted, user, businesses);

  useLayoutEffect(() => {
    if (!wanted) return;
    if (mustSwitch) {
      setActive(wanted);
      qc.invalidateQueries();
      return; // re-renders with the business switched; the tag drops next pass
    }
    navigate(
      {
        pathname: location.pathname,
        search: searchWithoutBrand(location.search),
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  }, [wanted, mustSwitch, setActive, qc, navigate, location]);

  if (!splashDone) {
    return (
      <BootSplash
        ready={status !== "unknown"}
        onDone={() => setSplashDone(true)}
      />
    );
  }
  if (status === "anon") {
    // A bare /<uuid> is never a staff page. It's a customer holding either a
    // document id or a copied `blob:` viewer address (see StrayLinkPage).
    // Either way the sign-in page is the wrong answer: it read as "the app
    // is telling people to login to make payment".
    const strayId = bareUuidPath(location.pathname);
    if (strayId) return <StrayLinkPage id={strayId} />;
    const from = `${location.pathname}${location.search}${location.hash}`;
    rememberReturnTo(from);
    return <Navigate to="/login" replace state={{ from }} />;
  }
  // One frame while the business switches — never render the page under the
  // wrong one.
  if (mustSwitch) return null;
  return <Outlet />;
}
