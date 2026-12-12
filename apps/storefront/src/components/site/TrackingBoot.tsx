import { useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import {
  captureAdParams,
  fbTrack,
  loadPixel,
  requiresConsent,
  setConsent,
  setTrackingRuntime,
  useConsent,
  type TrackingConfig,
} from "@/lib/tracking";

/**
 * Boots ad tracking for the website: loads the Meta Pixel (id comes from the
 * Hub — Studio → Tracking & Ads), asks for cookie consent where required, keeps
 * the pixel's page views in step with SPA navigation, and remembers the visit's
 * UTMs. Renders only the consent banner; everything else is effects.
 */
export function TrackingBoot({
  tracking,
  country,
}: {
  tracking?: TrackingConfig | null;
  country?: string | null;
}) {
  const consentRequired = requiresConsent(tracking, country);
  // Idempotent module state read by the event helpers (checkout, cart, …).
  setTrackingRuntime(tracking, consentRequired);

  const consent = useConsent();
  const allowed =
    Boolean(tracking?.enabled && tracking.pixel_id) &&
    (!consentRequired || consent === "accepted");

  const pathname = useRouterState({ select: (s) => s.location.pathname });

  // Always remember UTMs; the Meta click id only when the visitor may be tracked.
  useEffect(() => {
    captureAdParams(allowed);
  }, [allowed]);

  useEffect(() => {
    if (allowed && tracking?.pixel_id) loadPixel(tracking.pixel_id);
  }, [allowed, tracking?.pixel_id]);

  // The bootstrap already fires the first PageView; report route changes only.
  const first = useRef(true);
  useEffect(() => {
    if (!allowed) return;
    if (first.current) {
      first.current = false;
      return;
    }
    fbTrack("PageView");
  }, [pathname, allowed]);

  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const showBanner =
    mounted &&
    Boolean(tracking?.enabled && tracking.pixel_id) &&
    consentRequired &&
    consent === "undecided";
  if (!showBanner) return null;

  return (
    <div
      role="dialog"
      aria-label="Cookie consent"
      className="fixed inset-x-0 bottom-0 z-[90] p-3 sm:p-5"
    >
      <div className="mx-auto flex max-w-2xl flex-col gap-4 rounded-lg border border-taupe/30 bg-ink/95 px-5 py-4 text-cream shadow-2xl backdrop-blur-md sm:flex-row sm:items-center">
        <p className="flex-1 text-body-sm leading-relaxed text-cream/85">
          We use cookies to measure our adverts and improve your experience. You can accept or
          decline — the site works the same either way.
        </p>
        <div className="flex w-full shrink-0 gap-3 sm:w-auto">
          <button
            type="button"
            onClick={() => setConsent("rejected")}
            className="flex-1 rounded-full border border-taupe/40 px-5 py-2 text-body-sm text-cream/85 transition-colors hover:bg-cream/10 sm:flex-none"
          >
            Decline
          </button>
          <button
            type="button"
            onClick={() => setConsent("accepted")}
            className="flex-1 rounded-full bg-cream px-5 py-2 text-body-sm font-medium text-ink transition-opacity hover:opacity-90 sm:flex-none"
          >
            Accept
          </button>
        </div>
      </div>
    </div>
  );
}
