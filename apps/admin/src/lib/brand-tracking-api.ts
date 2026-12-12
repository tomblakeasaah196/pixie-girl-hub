/**
 * Brand tracking (Storefront Studio → "Tracking & Ads") — typed client.
 * Mirrors `src/modules/brand_tracking/tracking.routes.js` (/brand-tracking).
 *
 * The brand is injected by the api client from the active business store.
 * The Conversions API token is WRITE-ONLY: the server never returns it, only
 * `has_capi_token` + `capi_token_first4`.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useBusinessStore } from "@/stores/business";

export type ConsentMode = "eu_uk" | "all" | "off";

export interface BrandTrackingSettings {
  business_key: string;
  meta_pixel_id: string | null;
  website_enabled: boolean;
  landing_enabled: boolean;
  consent_mode: ConsentMode;
  capi_enabled: boolean;
  has_capi_token: boolean;
  capi_token_first4: string | null;
  test_event_code: string | null;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  updated_at?: string;
  /** The brand's live public hosts — the ad-link builder's destinations. */
  domains: {
    website: string | null;
    sales: string | null;
    display_name: string | null;
  };
}

export interface BrandTrackingSaveInput {
  meta_pixel_id?: string;
  website_enabled?: boolean;
  landing_enabled?: boolean;
  consent_mode?: ConsentMode;
  capi_enabled?: boolean;
  /** Write-only. Sending it rotates the stored token. */
  capi_token?: string;
  clear_capi_token?: boolean;
  test_event_code?: string;
}

export interface TestEventResult {
  ok: boolean;
  events_received: number;
  fbtrace_id: string | null;
}

const key = (brand: string | null) => ["brand-tracking", brand];

export function useBrandTracking(enabled = true) {
  const brand = useBusinessStore((s) => s.activeKey);
  return useQuery<BrandTrackingSettings>({
    queryKey: key(brand),
    queryFn: () => api.get<BrandTrackingSettings>("/brand-tracking"),
    enabled,
    staleTime: 15_000,
  });
}

export function useSaveBrandTracking() {
  const qc = useQueryClient();
  const brand = useBusinessStore((s) => s.activeKey);
  return useMutation({
    mutationFn: (input: BrandTrackingSaveInput) =>
      api.put<BrandTrackingSettings>("/brand-tracking", input),
    onSuccess: (data) => qc.setQueryData(key(brand), data),
  });
}

export function useSendTrackingTestEvent() {
  const qc = useQueryClient();
  const brand = useBusinessStore((s) => s.activeKey);
  return useMutation({
    mutationFn: () => api.post<TestEventResult>("/brand-tracking/test-event"),
    // The outcome is persisted (last_test_*) — refresh to show it.
    onSettled: () => qc.invalidateQueries({ queryKey: key(brand) }),
  });
}

// ── Ad-link builder (pure) ───────────────────────────────

export interface AdLinkInput {
  /** Bare host, e.g. "faitlynhair.com" (a leading scheme is tolerated). */
  host: string;
  /** Path on that host, e.g. "/" or "/shop". */
  path: string;
  source: string;
  medium: string;
  campaign: string;
  content?: string;
  term?: string;
}

/** lowercase, spaces → "_", strip anything URL-awkward — UTM hygiene. */
export function utmSlug(v: string): string {
  return v
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z0-9_.]/g, "");
}

/**
 * Build the final tracked URL. Returns "" until the three required UTMs exist,
 * so a half-filled form never produces a link that would be copied by mistake.
 */
export function buildAdLink(i: AdLinkInput): string {
  const host = i.host
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const source = utmSlug(i.source);
  const medium = utmSlug(i.medium);
  const campaign = utmSlug(i.campaign);
  if (!host || !source || !medium || !campaign) return "";
  const path = i.path && i.path !== "/" ? `/${i.path.replace(/^\/+/, "")}` : "/";
  const q = new URLSearchParams();
  q.set("utm_source", source);
  q.set("utm_medium", medium);
  q.set("utm_campaign", campaign);
  const content = utmSlug(i.content ?? "");
  const term = utmSlug(i.term ?? "");
  if (content) q.set("utm_content", content);
  if (term) q.set("utm_term", term);
  return `https://${host}${path}?${q.toString()}`;
}
