/**
 * Storefront Studio - admin data layer (queries + mutations).
 *
 * Controls the customer-facing Storefront Website's appearance: theme tokens,
 * navigation, pages/templates, SEO/OG, branding (logo/favicon/OG as theme
 * tokens), and popups. The website renders the PUBLISHED config at SSR via
 * GET /api/public/storefront/site. This is separate from Landing Studio
 * (sales campaign landing) and from the admin/ERP appearance.
 *
 * Brand is injected by the api client from the active business store, so the
 * backend resolves it from req.brand - we don't pass it per call.
 */

import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useBusinessStore } from "@/stores/business";

export function useActiveBrand() {
  return useBusinessStore((s) => s.activeKey);
}

export type StudioStatus = "draft" | "published" | "archived";

export interface ThemeRow {
  theme_id: string;
  business: string;
  status: StudioStatus;
  tokens: Record<string, string>;
}

export interface NavRow {
  nav_id?: string;
  status?: StudioStatus;
  header_items: unknown[];
  footer_columns: unknown[];
  socials: Record<string, string>;
}

export interface PageRow {
  page_id?: string;
  page_key: string;
  template_key: string;
  status?: StudioStatus;
  url_path: string;
  meta_title?: string | null;
  meta_description?: string | null;
  og_image_url?: string | null;
  slots: Record<string, unknown>;
}

export interface PopupRow {
  popup_id?: string;
  popup_key: string;
  status?: StudioStatus;
  trigger_type:
    | "time_delay"
    | "scroll_depth"
    | "exit_intent"
    | "page_load"
    | "add_to_cart";
  trigger_value?: number | null;
  audience: "all" | "new" | "returning" | "guest" | "member";
  content: Record<string, unknown>;
  display_rules: Record<string, unknown>;
  display_order: number;
  is_active: boolean;
}

export interface SectionTemplate {
  template_key: string;
  category: string;
  display_name: string;
  description?: string;
  preview_image_url?: string;
  default_slots: Record<string, unknown>;
  display_order: number;
}

const key = (k: string, brand: string | null) => ["storefront-studio", k, brand];

// -- Theme --------------------------------------------------
export function useThemes() {
  const brand = useActiveBrand();
  return useQuery<ThemeRow[]>({
    queryKey: key("theme", brand),
    queryFn: () => api.get<ThemeRow[]>("/storefront-studio/theme"),
  });
}
export function useSaveThemeDraft() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (tokens: Record<string, string>) =>
      api.put("/storefront-studio/theme/draft", { tokens }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("theme", brand) }),
  });
}
export function usePublishTheme() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: () => api.post("/storefront-studio/theme/publish"),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("theme", brand) }),
  });
}

// -- Navigation ---------------------------------------------
export function useNavigation() {
  const brand = useActiveBrand();
  return useQuery<NavRow[]>({
    queryKey: key("nav", brand),
    queryFn: () => api.get<NavRow[]>("/storefront-studio/navigation"),
  });
}
export function useSaveNavDraft() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (nav: NavRow) =>
      api.put("/storefront-studio/navigation/draft", nav),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("nav", brand) }),
  });
}
export function usePublishNav() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: () => api.post("/storefront-studio/navigation/publish"),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("nav", brand) }),
  });
}

// -- Pages --------------------------------------------------
export function usePages() {
  const brand = useActiveBrand();
  return useQuery<PageRow[]>({
    queryKey: key("pages", brand),
    queryFn: () => api.get<PageRow[]>("/storefront-studio/pages"),
  });
}
export function useSavePageDraft() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (page: PageRow) =>
      api.put("/storefront-studio/pages/draft", page),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("pages", brand) }),
  });
}
export function usePublishPage() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (pageKey: string) =>
      api.post(`/storefront-studio/pages/${pageKey}/publish`),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("pages", brand) }),
  });
}

// -- Popups -------------------------------------------------
export function usePopups() {
  const brand = useActiveBrand();
  return useQuery<PopupRow[]>({
    queryKey: key("popups", brand),
    queryFn: () => api.get<PopupRow[]>("/storefront-studio/popups"),
  });
}
export function useSavePopupDraft() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (popup: PopupRow) =>
      api.put("/storefront-studio/popups/draft", popup),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("popups", brand) }),
  });
}
export function usePublishPopup() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (popupKey: string) =>
      api.post(`/storefront-studio/popups/${popupKey}/publish`),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("popups", brand) }),
  });
}
/**
 * Take a popup OFF the live website without deleting it or publishing the
 * draft. The `is_active` toggle lives on the draft row, so switching it off
 * and saving never changed what the site serves — this archives the published
 * row, which does.
 */
export function useUnpublishPopup() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (popupKey: string) =>
      api.post(`/storefront-studio/popups/${popupKey}/unpublish`),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("popups", brand) }),
  });
}
export function useDeletePopup() {
  const qc = useQueryClient();
  const brand = useActiveBrand();
  return useMutation({
    mutationFn: (popupKey: string) =>
      api.delete(`/storefront-studio/popups/${popupKey}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: key("popups", brand) }),
  });
}

// -- Section template library -------------------------------
export function useSectionTemplates() {
  const brand = useActiveBrand();
  return useQuery<SectionTemplate[]>({
    queryKey: key("section-templates", brand),
    queryFn: () => api.get<SectionTemplate[]>("/storefront-studio/section-templates"),
  });
}

// -- Branding upload (logo / favicon / OG) ------------------
export async function uploadStorefrontImage(file: File): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  const res = await api.postForm<{ url: string }>(
    "/storefront-studio/upload-image",
    form,
  );
  return res.url;
}

// -- OG share-banner composer -------------------------------
// Server-side (sharp) composition of a 1200×630 Open Graph card from a single
// uploaded photo + layout params. Same maths runs in the Branding preview so
// what the operator sees matches the hosted result.
export interface OgBannerParams {
  /** Crop-zoom of the photo within its centred panel (1 = no crop). */
  zoom: number;
  /** Focus point of the crop, 0..1 on each axis (0.5 = centre). */
  focusX: number;
  focusY: number;
  /** How wide the centred photo panel is, as a fraction of the 1200px width. */
  photoWidthPct: number;
  /** What fills the space around the photo: a blurred, enlarged copy of the
   *  photo itself ("blur", default) or the flat brand gradient ("gradient"). */
  bgMode: "blur" | "gradient";
  /** Blur strength of the photo background (sigma; only used in "blur" mode). */
  bgBlur: number;
  /** How much the blurred background is darkened, 0..1 (only in "blur" mode). */
  bgDim: number;
  /** Enlargement of the blurred background copy (only in "blur" mode). */
  bgZoom: number;
  /** Gradient that fills the space around the photo (only in "gradient" mode). */
  gradFrom: string;
  gradTo: string;
  /** Overlay the brand logo + a headline over a bottom scrim. */
  showBranding: boolean;
  headline: string;
}

export interface OgBannerResult {
  banner_url: string;
  source_url: string | null;
  source_key: string | null;
  params: OgBannerParams;
}

/**
 * Build (or rebuild) the OG banner. Pass `file` for a fresh upload, or
 * `source_key` to recompose a previously-stored source with new params.
 */
export async function buildOgBanner(input: {
  file?: File | null;
  source_key?: string | null;
  logo_url?: string | null;
  params: OgBannerParams;
}): Promise<OgBannerResult> {
  const { params: p } = input;
  const form = new FormData();
  form.append("zoom", String(p.zoom));
  form.append("focusX", String(p.focusX));
  form.append("focusY", String(p.focusY));
  form.append("photoWidthPct", String(p.photoWidthPct));
  form.append("bgMode", p.bgMode);
  form.append("bgBlur", String(p.bgBlur));
  form.append("bgDim", String(p.bgDim));
  form.append("bgZoom", String(p.bgZoom));
  form.append("gradFrom", p.gradFrom);
  form.append("gradTo", p.gradTo);
  form.append("showBranding", String(p.showBranding));
  form.append("headline", p.headline || "");
  if (input.source_key) form.append("source_key", input.source_key);
  if (input.logo_url) form.append("logo_url", input.logo_url);
  if (input.file) form.append("file", input.file);
  return api.postForm<OgBannerResult>("/storefront-studio/og-banner", form);
}

// -- Looping-video upload (hero "living image") -------------
/** What the backend clip pipeline returns and the page slot stores. */
export interface StorefrontVideo {
  /** HD MP4 loop (long edge ≤1280). */
  url: string;
  /** Small poor-network rendition (long edge ≤720). */
  sd_url?: string;
  /** First frame of the clip — instant paint + reduced-motion fallback. */
  poster_url?: string;
  width?: number;
  height?: number;
  duration_sec?: number;
  bytes?: { hd?: number; sd?: number; poster?: number };
}

export interface VideoClipOptions {
  /** Trim window in seconds (server clamps the clip to ≤10s). */
  trim_start: number;
  trim_end: number;
  /** original | 16:9 | 4:3 | 1:1 | 4:5 | 9:16 */
  aspect: string;
  /** 0..1 along the cropped axis (0.5 = centre). */
  focus: number;
}

/**
 * Upload a raw video and let the backend trim/crop/compress it into the
 * storefront loop set. `onProgress` reports upload percent; after 100% the
 * server is still transcoding, so keep showing an "optimizing" state until
 * the promise resolves.
 */
export async function uploadStorefrontVideo(
  file: File,
  opts: VideoClipOptions,
  onProgress?: (pct: number) => void,
): Promise<StorefrontVideo> {
  const form = new FormData();
  form.append("trim_start", String(opts.trim_start));
  form.append("trim_end", String(opts.trim_end));
  form.append("aspect", opts.aspect);
  form.append("focus", String(opts.focus));
  form.append("file", file);
  return api.postForm<StorefrontVideo>("/storefront-studio/upload-video", form, {
    onProgress,
  });
}

// -- Preview (draft preview token + storefront URL) ---------
export interface PreviewInfo {
  token: string;
  base_url: string | null;
}
export function usePreviewInfo() {
  const brand = useActiveBrand();
  return useQuery<PreviewInfo>({
    queryKey: key("preview", brand),
    queryFn: () => api.get<PreviewInfo>("/storefront-studio/preview"),
    staleTime: 10 * 60 * 1000, // token lives 30m; refresh well before expiry
  });
}

// -- Revisions (history + rollback) -------------------------
export interface RevisionRow {
  revision_id: string;
  entity_type: "theme" | "page" | "navigation";
  entity_id: string;
  published_by?: string | null;
  published_at: string;
  change_summary?: string | null;
}
export function useRevisions() {
  const brand = useActiveBrand();
  return useQuery<RevisionRow[]>({
    queryKey: key("revisions", brand),
    queryFn: () => api.get<RevisionRow[]>("/storefront-studio/revisions"),
  });
}
export function useRollbackRevision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (revisionId: string) =>
      api.post(`/storefront-studio/revisions/${revisionId}/rollback`),
    // Rollback restores a draft for whichever entity -> refresh all studio data.
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["storefront-studio"] }),
  });
}

// -- Featured products (Home → Signature carousel picker) ---
/** Hard cap on hand-picked carousel products. Mirrors the API's validator and
 *  the storefront loader — change all three together. */
export const FEATURED_PRODUCTS_MAX = 8;

/** A live, storefront-visible styled product, as the picker needs it. */
export interface FeaturedProduct {
  styled_id: string;
  styled_code?: string | null;
  name: string;
  slug: string;
  cover_image_url: string | null;
  effective_price_ngn?: string | number | null;
  effective_price_usd?: string | number | null;
  availability?: { state: "in_stock" | "preorder" | "out_of_stock" } | null;
}
interface FeaturedProductsPage {
  data: FeaturedProduct[];
  meta: { page: number; page_size: number; total: number; has_more: boolean };
}

const FEATURED_PAGE_SIZE = 24;

/** Type-ahead over the live catalogue, newest published first, paged. Picked
 *  products are hidden by the picker itself (client-side), so the query key is
 *  just the search text — ticking a product never refetches or resets scroll. */
export function useFeaturedProductSearch(q: string, enabled: boolean) {
  const brand = useActiveBrand();
  return useInfiniteQuery({
    queryKey: [...key("featured-search", brand), q],
    enabled,
    initialPageParam: 1,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams({
        page: String(pageParam),
        page_size: String(FEATURED_PAGE_SIZE),
      });
      if (q) p.set("q", q);
      return api.get<FeaturedProductsPage>(
        `/storefront-studio/featured-products?${p.toString()}`,
      );
    },
    getNextPageParam: (last) =>
      last.meta.has_more ? last.meta.page + 1 : undefined,
  });
}

/** Query key for the saved picks — also used to seed the cache after a save so
 *  the summary strip renders instantly instead of flashing a skeleton. */
export function featuredResolveKey(brand: string | null, ids: string[]) {
  return [...key("featured-resolve", brand), ids.join(",")];
}

/** The saved picks resolved to cards, in saved order. Picks that are no longer
 *  live/visible are simply absent — the caller compares lengths to flag them. */
export function useResolvedFeaturedProducts(ids: string[]) {
  const brand = useActiveBrand();
  return useQuery<FeaturedProduct[]>({
    queryKey: featuredResolveKey(brand, ids),
    enabled: ids.length > 0,
    staleTime: 30_000,
    queryFn: async () => {
      const res = await api.get<FeaturedProductsPage>(
        `/storefront-studio/featured-products?ids=${ids.join(",")}&page_size=${FEATURED_PRODUCTS_MAX}`,
      );
      return res.data;
    },
  });
}

/**
 * Pick the row an EDITOR should bind to from a [draft, published] list.
 * Prefer the DRAFT: a freshly saved draft must stay on screen. Preferring the
 * published row instead made saved edits "disappear" — the form reloaded the
 * still-published tokens on the next refetch. Falls back to published, then any.
 */
export function pickActive<T extends { status?: StudioStatus }>(
  rows?: T[],
): T | undefined {
  if (!rows || !rows.length) return undefined;
  return (
    rows.find((r) => r.status === "draft") ||
    rows.find((r) => r.status === "published") ||
    rows[0]
  );
}
