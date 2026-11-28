/**
 * Home template content layer.
 *
 * The ported maison sections are the TEMPLATE. Their content is resolved at SSR:
 *   1. Marketing copy/images come from the Studio home page `slots` (/site).
 *   2. Catalogue items (products/bundles/shades + their images) come from the
 *      Hub catalogue endpoints.
 *   3. When Studio hasn't published a home page (or the catalogue is empty), we
 *      fall back to the ported defaults so the page looks identical either way.
 *
 * This keeps every pixel Studio-editable and every product/image backend-driven,
 * exactly as ported.
 */
import { SITE_IMAGES as I } from "./site-assets";
import {
  SHADES as DEMO_SHADES,
  WHY_CHOOSE_PILLARS,
  PRODUCTS as DEMO_PRODUCTS,
  BUNDLES as DEMO_BUNDLES,
  getBundleProducts,
  bundleCompareAtNgn,
  bundleSavingsPct,
  type Pillar,
} from "./site-data";
import type { Availability, ProductCard } from "./storefront";

/* ── resolved item shapes the components consume ─────────────── */

export interface SignatureItem {
  slug: string;
  name: string;
  category?: string;
  priceUsd?: number | null;
  priceNgn?: number | null;
  /** Pre-sale price during a Temporary discount (equal to the price otherwise). */
  wasUsd?: number | null;
  wasNgn?: number | null;
  image?: string | null;
  /** In-stock / pre-order / sold-out state from the catalogue (000086). */
  availability?: Availability | null;
}
export interface BundleItem {
  slug: string;
  name: string;
  priceNgn: number;
  compareAtNgn: number;
  savingsPct: number;
  members: number;
  cover?: string | null;
}
export interface ShadeItem {
  slug: string;
  name: string;
  image?: string | null;
  swatch?: string;
}

/* ── marketing section content (from Studio slots) ───────────── */

/**
 * The Studio-produced looping hero clip ("living image"). `url` is the HD
 * MP4 loop, `sd_url` the small poor-network rendition, `poster_url` the
 * matching first frame that paints before (or instead of) the video.
 */
export interface HeroVideo {
  url: string;
  sd_url?: string;
  poster_url?: string;
  width?: number;
  height?: number;
  duration_sec?: number;
}

export interface HeroContent {
  eyebrow: string;
  eyebrowAccent?: string;
  heading: string;
  headingAccent?: string;
  headingAfter?: string;
  body: string;
  bodyAccent?: string;
  bodyAfter?: string;
  cta1Label: string;
  cta1Href: string;
  cta2Label: string;
  cta2Href: string;
  imageUrl: string;
  /** Raw `video` slot from Studio — normalize with heroVideo() before use. */
  video?: unknown;
}

/**
 * Normalize the hero `video` slot into a playable HeroVideo, or null when
 * the slot is missing/cleared/garbage — the hero then stays a still image.
 */
export function heroVideo(raw: unknown): HeroVideo | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const url = typeof o.url === "string" ? o.url : "";
  if (!url) return null;
  const s = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : undefined);
  return {
    url,
    sd_url: s(o.sd_url),
    poster_url: s(o.poster_url),
    width: n(o.width),
    height: n(o.height),
    duration_sec: n(o.duration_sec),
  };
}
export interface HeadContent {
  eyebrow?: string;
  heading?: string;
  headingAccent?: string;
  headingAfter?: string;
  body?: string;
  linkLabel?: string;
  linkHref?: string;
  /**
   * Signature carousel only — the Studio "Select featured products" picks:
   * styled-product ids, in display order. Absent/empty → the carousel shows
   * the newest published products. Resolved server-side (see ssrHome).
   */
  product_ids?: string[];
}

/** Hard cap on hand-picked carousel products — mirrors the Studio picker and
 *  the API's page-draft validator. */
export const FEATURED_PRODUCTS_MAX = 8;

/**
 * The Studio-curated "featured products" for the home Signature carousel: the
 * saved `signature.product_ids`, de-duplicated, order preserved, capped. Only
 * strings survive, so a malformed slot degrades to "no curation" (the newest
 * products) instead of breaking the home page.
 */
export function featuredProductIds(slots: unknown): string[] {
  const sig = (slots as { signature?: { product_ids?: unknown } } | null | undefined)
    ?.signature;
  const raw = sig && Array.isArray(sig.product_ids) ? sig.product_ids : [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const id = v.trim();
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= FEATURED_PRODUCTS_MAX) break;
  }
  return out;
}
export interface EditorialContent {
  eyebrow: string;
  heading: string;
  headingAccent?: string;
  headingAfter?: string;
  body: string;
  ctaLabel: string;
  ctaHref: string;
  imageUrl: string;
}
export interface Testimonial { q: string; a: string; r: string }
export interface FounderContent { eyebrow: string; body: string; attribution: string }

/** One tile in the "Tagged on Instagram" gallery. */
export interface GalleryItem {
  /** Photo shown in the tile. */
  image: string;
  /** Instagram post/profile URL the tile links to. Empty → tile isn't clickable. */
  href?: string;
  /** Handle credited on hover, e.g. "@ada.styles". */
  handle?: string;
}

/**
 * The brand's Instagram identity shown beneath the rotating showcase — the
 * Studio-editable "Profile" group under Pages → Home → Gallery.
 */
export interface GalleryProfile {
  /** Brand handle, e.g. "@faitlynhair". Rendered as an Instagram-gradient link. */
  handle: string;
  /** Follower-count copy, verbatim — e.g. "84.9K". */
  followers: string;
  /** One-line tagline shown under the handle. */
  bio: string;
  /** Show the blue Instagram verification seal after the handle. */
  verified: boolean;
  /** Explicit profile URL; when empty it's derived from `handle`. */
  href?: string;
}

export interface HomeContent {
  hero: HeroContent;
  marquee: string[];
  /**
   * Optional Studio-uploaded mark shown BETWEEN each scrolling phrase in the
   * value-prop ribbon (Home → "Divider image"). Empty string → a subtle dot is
   * used instead, so the ribbon looks right whether or not a logo is uploaded.
   */
  marqueeImage: string;
  bundlesHead: HeadContent;
  shadesHead: HeadContent;
  signatureHead: HeadContent;
  whyChoose: HeadContent & { pillars: Pillar[]; bodyAccent?: string };
  editorial: EditorialContent;
  press: { eyebrow: string; items: string[] };
  testimonials: { eyebrow: string; items: Testimonial[] };
  gallery: {
    eyebrow: string;
    heading: string;
    items: GalleryItem[];
    profile: GalleryProfile;
  };
  founder: FounderContent;
}

/* ── ported defaults (the exact reference content) ───────────── */

export const DEFAULT_HOME: HomeContent = {
  hero: {
    eyebrow: "The Autumn Edit · 2026 · ",
    eyebrowAccent: "nouveauté",
    heading: "Hair, ",
    headingAccent: "sculptée",
    headingAfter: " like couture.",
    body: "A Lagos studio crafting the world's most coveted pixies, bobs and curls. Hand-finished. Lace-perfect. ",
    bodyAccent: "Fait avec amour",
    bodyAfter: " — worn by the women who set the standard.",
    cta1Label: "Shop the Catalogue",
    cta1Href: "/shop",
    cta2Label: "Our Story",
    cta2Href: "/about",
    imageUrl: I.heroModel,
  },
  marquee: [
    "Hand-finished in Lagos",
    "Single-donor virgin hair",
    "HD melt lace",
    "Complimentary worldwide shipping",
    "1-year atelier guarantee",
    "Reusable for 18 months+",
  ],
  marqueeImage: "",
  bundlesHead: {
    eyebrow: "Shop the edit · ensembles",
    heading: "Curated ",
    headingAccent: "bundles",
    headingAfter: ". Better together.",
    linkLabel: "All bundles →",
    linkHref: "/bundles",
  },
  shadesHead: {
    eyebrow: "Shop by shade",
    heading: "Find the tone that ",
    headingAccent: "speaks",
    headingAfter: " to you",
    body: "Explore our shade catalogue. Every tone is hand-mixed in the studio and colour-matched to your skin.",
  },
  signatureHead: {
    eyebrow: "Signature collection",
    heading: "The house edit",
  },
  whyChoose: {
    eyebrow: "Why choose",
    heading: "Faitlyn ",
    headingAccent: "Hair",
    body: "Each wig is handcrafted by artisans in our Lagos studio — made with precision, passion, and with women of colour in mind. ",
    bodyAccent: "Fait à la main.",
    pillars: WHY_CHOOSE_PILLARS,
  },
  editorial: {
    eyebrow: "The Atelier",
    heading: "Every piece passes through ",
    headingAccent: "eleven pairs",
    headingAfter: " of hands before it reaches yours.",
    body: "From the sourcing of single-donor cuticle-aligned hair, to the hand-tying of every HD lace knot, to the final steam-set on the head of a Lagos master stylist — we refuse a single shortcut. The result is hair that wears like the dress code of the women who set the standard.",
    ctaLabel: "Read the story",
    ctaHref: "/about",
    imageUrl: I.editorialAtelier,
  },
  press: {
    eyebrow: "As seen in",
    items: ["VOGUE", "ELLE", "HARPER'S BAZAAR", "ESSENCE", "BAZAAR ARABIA", "GQ"],
  },
  testimonials: {
    eyebrow: "From the women who wear it",
    items: [
      { q: "I've worn every house. Faitlyn is the only one that makes me feel like I'm not wearing anything at all.", a: "Adaeze O.", r: "Lagos · Stylist" },
      { q: "The lace melts. The cut frames. I get stopped in every room I walk into.", a: "Imani T.", r: "New York · Editor" },
      { q: "Three units in. Each one outlasts the last. This is what luxury hair should have always been.", a: "Sophie L.", r: "London · Founder" },
    ],
  },
  gallery: {
    eyebrow: "We love to see it — how do you wear your pixie?",
    heading: "Tag @faitlynhair on IG to be featured",
    items: [
      { image: I.productPixie },
      { image: I.productBob },
      { image: I.productCurls },
      { image: I.productStraight },
      { image: I.models },
      { image: I.model2 },
      { image: I.heroModel },
      { image: I.productPixie },
    ],
    profile: {
      handle: "@faitlynhair",
      followers: "84.9K",
      bio: "Most Realistic Pixie Wigs · Luxury Hair + Premium HD Lace",
      verified: true,
    },
  },
  founder: {
    eyebrow: "A note from Faitlyn",
    body: "I started Faitlyn because the hair I wanted didn't exist. So I built it — slowly, by hand, with women who care about the craft as much as I do. Everything you see here is the version of luxury I always wished I could buy.",
    attribution: "— Faitlyn, Founder",
  },
};

/* ── catalogue mappers (backend → item shapes) ───────────────── */

const num = (x: unknown) => (x == null ? 0 : Number(x) || 0);

export function mapProducts(cards: ProductCard[]): SignatureItem[] {
  return cards.map((p) => ({
    slug: p.slug,
    name: p.name,
    priceUsd: num(p.effective_price_usd),
    priceNgn: num(p.effective_price_ngn),
    // Live sale (Temporary discount): the pre-sale price, equal to the price
    // when nothing is on sale.
    wasUsd: num(p.was_price_usd ?? p.effective_price_usd),
    wasNgn: num(p.was_price_ngn ?? p.effective_price_ngn),
    image: p.cover_image_url ?? null,
    availability: p.availability ?? null,
  }));
}

interface RawShade { slug: string; name: string; cover_image_url?: string | null }
export function mapShades(rows: RawShade[]): ShadeItem[] {
  return rows.map((s) => ({
    slug: s.slug,
    name: s.name,
    image: s.cover_image_url ?? null,
    swatch: DEMO_SHADES.find((d) => d.slug === s.slug)?.swatch,
  }));
}

interface RawBundleComponent { price_ngn?: string | number | null; quantity?: number; image_url?: string | null }
export interface RawBundle {
  bundle_code: string;
  display_name: string;
  pricing_model?: string;
  discount_value?: string | number | null;
  bundle_price_ngn?: string | number | null;
  hero_image_url?: string | null;
  components?: RawBundleComponent[];
  /** While a sale (temporary discount) runs: the bundle block's reduction for
   *  an ITEM-PRICED bundle — "percentage" or a flat ₦ "amount" off once per
   *  bundle. Null otherwise (a fixed-price bundle's own price already carries
   *  the sale). Component prices are always pre-sale. */
  sale_reduction_type?: "percentage" | "amount" | null;
  sale_reduction_value?: string | number | null;
}

/**
 * The live sale's bundle-block reduction (mirrors the backend's
 * temporary-discount.math applyBundleSaleReduction): a percentage, or a flat
 * ₦ amount once per bundle that never takes it to zero.
 */
export function applyBundleSaleReduction(
  price: number,
  b: Pick<RawBundle, "sale_reduction_type" | "sale_reduction_value">,
): number {
  const v = num(b.sale_reduction_value);
  if (!b.sale_reduction_type || !(v > 0) || !(price > 0)) return price;
  if (b.sale_reduction_type === "percentage")
    return v < 100 ? Math.round(price * (100 - v)) / 100 : price;
  if (b.sale_reduction_type === "amount") return price > v ? price - v : price;
  return price;
}

/**
 * Effective bundle price in NGN — mirrors the backend's computeBundleEconomics so
 * discount-based bundles (pct_off / amount_off) don't show ₦0. `discount_value`
 * is a fraction for pct_off (0.15 = 15%) and ₦/unit for amount_off. While a sale
 * runs, an item-priced bundle also takes the bundle block's reduction.
 */
export function bundleEffectiveNgn(
  b: Pick<
    RawBundle,
    | "pricing_model"
    | "discount_value"
    | "bundle_price_ngn"
    | "sale_reduction_type"
    | "sale_reduction_value"
  >,
  subtotalNgn: number,
  units: number,
): number {
  const dv = num(b.discount_value);
  const bp = num(b.bundle_price_ngn);
  let price: number;
  switch (b.pricing_model) {
    case "fixed_bundle_price":
      return bp;
    case "pct_off":
      price = Math.max(0, subtotalNgn - Math.min(subtotalNgn * dv, subtotalNgn));
      break;
    case "amount_off":
      price = Math.max(0, subtotalNgn - Math.min(dv * Math.max(1, units), subtotalNgn));
      break;
    default:
      // buy_x_get_y / tiered_qty: the website cart and checkout charge the
      // component subtotal (computeBundleEconomics has no flat-subtotal discount
      // for them), so the card shows exactly that.
      price = subtotalNgn;
  }
  return applyBundleSaleReduction(price, b);
}

export function mapBundles(rows: RawBundle[]): BundleItem[] {
  return rows.map((b) => {
    const comps = b.components ?? [];
    const compareAtNgn = comps.reduce(
      (sum, c) => sum + num(c.price_ngn) * (Number(c.quantity) || 1),
      0,
    );
    const units = comps.reduce((s, c) => s + (Number(c.quantity) || 1), 0);
    const priceNgn = bundleEffectiveNgn(b, compareAtNgn, units);
    const savingsPct =
      compareAtNgn > priceNgn && compareAtNgn > 0
        ? Math.round(((compareAtNgn - priceNgn) / compareAtNgn) * 100)
        : 0;
    return {
      slug: b.bundle_code,
      name: b.display_name,
      priceNgn,
      compareAtNgn,
      savingsPct,
      members: comps.length,
      cover: b.hero_image_url ?? comps[0]?.image_url ?? null,
    };
  });
}

/* ── demo fallbacks (identical to the ported look) ───────────── */

export const DEMO_SIGNATURE: SignatureItem[] = DEMO_PRODUCTS.map((p) => ({
  slug: p.slug,
  name: p.name,
  category: p.category,
  priceUsd: p.price,
  priceNgn: p.priceNgn,
  image: p.images[0],
}));

export const DEMO_SHADE_ITEMS: ShadeItem[] = DEMO_SHADES.map((s) => ({
  slug: s.slug,
  name: s.name,
  swatch: s.swatch,
}));

export const DEMO_BUNDLE_ITEMS: BundleItem[] = DEMO_BUNDLES.map((b) => {
  const members = getBundleProducts(b);
  const compareAtNgn = bundleCompareAtNgn(b);
  return {
    slug: b.slug,
    name: b.name,
    priceNgn: b.priceNgn,
    compareAtNgn,
    savingsPct: bundleSavingsPct(b),
    members: members.length,
    cover: b.image ?? members[0]?.images[0] ?? null,
  };
});

/* ── resolve Studio slots over the defaults ──────────────────── */

type Slots = Record<string, unknown> | null | undefined;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Normalize a Studio gallery slot into GalleryItem[]. Accepts the new object
 * shape (`items: [{ image, instagram_link/link/href, handle }]`) and the legacy
 * string shape (`images: [url, ...]` or `items: [url, ...]`). Link and image
 * keys are read leniently so Studio field naming can vary. Returns null when
 * there's nothing usable so the caller keeps the baked default.
 */
function toGalleryItems(raw: unknown): GalleryItem[] | null {
  if (!Array.isArray(raw)) return null;
  const items = raw
    .map((x): GalleryItem | null => {
      if (typeof x === "string") return x ? { image: x } : null;
      if (x && typeof x === "object") {
        const o = x as Record<string, unknown>;
        const image = str(o.image) || str(o.url) || str(o.photo);
        if (!image) return null;
        const href =
          str(o.instagram_link) || str(o.link) || str(o.href) || undefined;
        const handle = str(o.handle) || str(o.username) || undefined;
        return { image, href: href || undefined, handle: handle || undefined };
      }
      return null;
    })
    .filter((x): x is GalleryItem => x !== null);
  return items.length ? items : null;
}

/**
 * Coerce a slot value to boolean. Studio may persist the toggle as a real
 * boolean or (on older records) the string "true"/"false" — accept both, plus
 * the usual truthy words; anything unrecognised falls back to the default.
 */
function toBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (["true", "yes", "on", "1"].includes(t)) return true;
    if (["false", "no", "off", "0", ""].includes(t)) return false;
  }
  return fallback;
}

/** Resolve the Instagram profile group over the default. */
function resolveGalleryProfile(raw: unknown, def: GalleryProfile): GalleryProfile {
  if (!raw || typeof raw !== "object") return def;
  const o = raw as Record<string, unknown>;
  return {
    handle: str(o.handle) || def.handle,
    followers: str(o.followers) || def.followers,
    bio: str(o.bio) || def.bio,
    verified: toBool(o.verified, def.verified),
    href: str(o.href) || str(o.profileUrl) || def.href,
  };
}

/** Resolve the gallery slot (new items / legacy images) over the default. */
function resolveGallery(slot: unknown): HomeContent["gallery"] {
  const def = DEFAULT_HOME.gallery;
  if (!slot || typeof slot !== "object") return def;
  const s = slot as Record<string, unknown>;
  return {
    eyebrow: str(s.eyebrow) || def.eyebrow,
    heading: str(s.heading) || def.heading,
    items: toGalleryItems(s.items) ?? toGalleryItems(s.images) ?? def.items,
    profile: resolveGalleryProfile(s.profile, def.profile),
  };
}

/** Shallow-merge each section's slot object over the ported default. */
export function resolveHomeContent(slots: Slots): HomeContent {
  if (!slots || typeof slots !== "object") return DEFAULT_HOME;
  const s = slots as Record<string, Record<string, unknown>>;
  const merge = <T,>(def: T, key: string): T =>
    s[key] && typeof s[key] === "object" ? { ...def, ...(s[key] as object) } : def;
  return {
    hero: merge(DEFAULT_HOME.hero, "hero"),
    // An EMPTY published array must fall back to the defaults — otherwise a
    // Studio publish that cleared the phrases renders the ribbon as a blank dark
    // strip. Only a non-empty array overrides the maison defaults.
    marquee:
      Array.isArray(s.marquee) && s.marquee.length
        ? (s.marquee as string[])
        : DEFAULT_HOME.marquee,
    marqueeImage:
      typeof s.marqueeImage === "string" ? s.marqueeImage : DEFAULT_HOME.marqueeImage,
    bundlesHead: merge(DEFAULT_HOME.bundlesHead, "bundles"),
    shadesHead: merge(DEFAULT_HOME.shadesHead, "shades"),
    signatureHead: merge(DEFAULT_HOME.signatureHead, "signature"),
    whyChoose: merge(DEFAULT_HOME.whyChoose, "why_choose"),
    editorial: merge(DEFAULT_HOME.editorial, "editorial"),
    press: merge(DEFAULT_HOME.press, "press"),
    testimonials: merge(DEFAULT_HOME.testimonials, "testimonials"),
    gallery: resolveGallery(s.gallery),
    founder: merge(DEFAULT_HOME.founder, "founder"),
  };
}
