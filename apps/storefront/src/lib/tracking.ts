/**
 * Ad tracking for the Storefront Website (faitlynhair.com / pixiegirlglobal.com).
 *
 * ONE Meta Pixel ID per brand, managed in Hub → Storefront Studio →
 * "Tracking & Ads" and shared with the Sales Landing. The website only reads it
 * (GET /api/public/tracking-config?surface=website at SSR) — there is no pixel
 * id in this codebase.
 *
 * Everything here is a safe no-op unless the brand switched the website pixel
 * on AND the visitor is allowed to be tracked (consent mode — EU/EEA/UK are
 * asked by default). The same gate decides whether checkout carries ad signals
 * to the server for the server-side Conversions API Purchase.
 *
 * Mirrors apps/landing (fbpixel.ts / MetaPixel.tsx) — keep event names and the
 * Purchase event_id in step with it and with src/services/meta-capi.service.js.
 */

import { useSyncExternalStore } from "react";
import { api } from "./api";

// ── Config (from the Hub) ────────────────────────────────

export type ConsentMode = "eu_uk" | "all" | "off";

export interface TrackingConfig {
  enabled: boolean;
  pixel_id: string | null;
  consent_mode: ConsentMode;
  /** Server-side Purchase is on: checkout should send fbp/fbc/url. */
  capture_checkout_signals: boolean;
}

/** EU-27 + EEA + UK (UK GDPR) + Switzerland — identical to apps/landing/lib/eu-countries.ts. */
export const EU_EEA_UK = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR",
  "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL",
  "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB",
  "CH",
]);

/** Must this visitor opt in before the pixel loads? */
export function requiresConsent(
  cfg: Pick<TrackingConfig, "consent_mode"> | null | undefined,
  country?: string | null,
): boolean {
  const mode = cfg?.consent_mode ?? "eu_uk";
  if (mode === "all") return true;
  if (mode === "off") return false;
  return EU_EEA_UK.has(String(country || "").toUpperCase());
}

// ── Runtime (set once by <TrackingBoot/>) ────────────────

let runtime: { config: TrackingConfig | null; consentRequired: boolean } = {
  config: null,
  consentRequired: false,
};

export function setTrackingRuntime(
  config: TrackingConfig | null | undefined,
  consentRequired: boolean,
): void {
  runtime = { config: config ?? null, consentRequired };
}

// ── Consent store ────────────────────────────────────────

export type ConsentStatus = "undecided" | "accepted" | "rejected";
const CONSENT_KEY = "sf_consent";
const listeners = new Set<() => void>();

function readConsent(): ConsentStatus {
  if (typeof window === "undefined") return "undecided";
  try {
    const v = window.localStorage.getItem(CONSENT_KEY);
    if (v === "accepted" || v === "rejected") return v;
  } catch {
    /* storage unavailable */
  }
  return "undecided";
}

export function setConsent(status: "accepted" | "rejected"): void {
  try {
    window.localStorage.setItem(CONSENT_KEY, status);
  } catch {
    /* storage unavailable — the choice still applies for this page view */
  }
  listeners.forEach((l) => l());
}

export function useConsent(): ConsentStatus {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    readConsent,
    () => "undecided",
  );
}

/** Pixel on for the brand AND this visitor is allowed to be tracked. */
export function trackingAllowed(): boolean {
  if (!runtime.config?.enabled) return false;
  return !runtime.consentRequired || readConsent() === "accepted";
}

// ── Pixel loader + events ────────────────────────────────

interface FbqFn {
  (...args: unknown[]): void;
  callMethod?: (...args: unknown[]) => void;
  queue: unknown[][];
  push: unknown;
  loaded: boolean;
  version: string;
}

declare global {
  interface Window {
    fbq?: FbqFn;
    _fbq?: FbqFn;
  }
}

/** Standard Meta Pixel bootstrap — idempotent. */
export function loadPixel(pixelId: string): void {
  if (typeof window === "undefined" || window.fbq) return;
  if (!/^[0-9]{8,20}$/.test(pixelId)) return;
  const fbq = function (...args: unknown[]) {
    if (fbq.callMethod) fbq.callMethod(...args);
    else fbq.queue.push(args);
  } as FbqFn;
  fbq.queue = [];
  fbq.push = fbq;
  fbq.loaded = true;
  fbq.version = "2.0";
  window.fbq = fbq;
  if (!window._fbq) window._fbq = fbq;
  const s = document.createElement("script");
  s.async = true;
  s.src = "https://connect.facebook.net/en_US/fbevents.js";
  document.head.appendChild(s);
  fbq("init", pixelId);
  fbq("track", "PageView");
}

/**
 * Fire a standard event. `surface: "website"` rides on every event so website
 * and sales-landing traffic can be told apart inside the one shared pixel.
 * Optional `eventId` is Meta's de-duplication key (browser ↔ server).
 */
export function fbTrack(
  event: string,
  params?: Record<string, unknown>,
  eventId?: string,
): void {
  if (typeof window === "undefined" || !window.fbq || !trackingAllowed()) return;
  try {
    const data = { surface: "website", ...params };
    if (eventId) window.fbq("track", event, data, { eventID: eventId });
    else window.fbq("track", event, data);
  } catch {
    /* analytics must never throw into the UI */
  }
}

/**
 * At most once per dedup key, persisted — Purchase on a refreshed thank-you
 * page. Returns true when the event was reported (or already had been), false
 * when it could not be sent yet (pixel not loaded / visitor hasn't consented)
 * so the caller can retry.
 */
export function fbTrackOnce(
  key: string,
  event: string,
  params?: Record<string, unknown>,
  eventId?: string,
): boolean {
  if (typeof window === "undefined" || !key) return false;
  const storageKey = `sf-fb-evt:${event}:${key}`;
  try {
    if (window.localStorage.getItem(storageKey)) return true;
  } catch {
    /* storage blocked: fall through and fire (a rare duplicate beats never reporting) */
  }
  if (!window.fbq || !trackingAllowed()) return false;
  try {
    window.localStorage.setItem(storageKey, "1");
  } catch {
    /* ignore */
  }
  fbTrack(event, params, eventId);
  return true;
}

/** The id the server's Conversions API Purchase uses — must match exactly. */
export const purchaseEventId = (orderNumber: string): string =>
  `purchase_${orderNumber}`;

// ── Ad params (UTM + Meta click id) ──────────────────────

export interface AdUtm {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
}

const UTM_KEY = "sf_utm";
const UTM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Server-side limits (storefront.validator.js): source/medium 80, campaign 120.
const UTM_MAX: Record<keyof AdUtm, number> = {
  utm_source: 80,
  utm_medium: 80,
  utm_campaign: 120,
};

const cleanUtm = (v: string, max: number) =>
  v.trim().toLowerCase().replace(/[^a-z0-9_.\-+ ]/g, "").slice(0, max);

function cookie(name: string): string | undefined {
  if (typeof document === "undefined") return undefined;
  const m = document.cookie.match(
    new RegExp(`(?:^|; )${name.replace(/[.$?*|{}()[\]\\/+^]/g, "\\$&")}=([^;]*)`),
  );
  return m ? decodeURIComponent(m[1]) : undefined;
}

/**
 * On landing: remember the visit's UTMs (last-touch, 30 days) and, when the
 * visitor may be tracked, turn a Meta `fbclid` into the `_fbc` cookie so the
 * server-side event can credit the right ad even if the pixel is blocked.
 * UTMs are first-party attribution (always kept); the click id is consent-gated.
 */
export function captureAdParams(allowed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    const q = new URLSearchParams(window.location.search);
    const found: AdUtm = {};
    for (const k of Object.keys(UTM_MAX) as (keyof AdUtm)[]) {
      const v = q.get(k);
      if (v) {
        const c = cleanUtm(v, UTM_MAX[k]);
        if (c) found[k] = c;
      }
    }
    if (Object.keys(found).length) {
      window.localStorage.setItem(UTM_KEY, JSON.stringify({ ...found, ts: Date.now() }));
    }
    const fbclid = q.get("fbclid");
    if (allowed && fbclid && /^[A-Za-z0-9_\-]{8,200}$/.test(fbclid) && !cookie("_fbc")) {
      const maxAge = 90 * 24 * 60 * 60;
      document.cookie = `_fbc=fb.1.${Date.now()}.${fbclid}; path=/; max-age=${maxAge}; SameSite=Lax`;
    }
  } catch {
    /* storage/cookies blocked */
  }
}

/** UTMs to forward with checkout (undefined when none / expired). */
export function readAdUtm(): AdUtm | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(UTM_KEY);
    if (!raw) return undefined;
    const { ts, ...utm } = JSON.parse(raw) as AdUtm & { ts?: number };
    if (!ts || Date.now() - ts > UTM_TTL_MS) {
      window.localStorage.removeItem(UTM_KEY);
      return undefined;
    }
    const out: AdUtm = {};
    for (const k of Object.keys(UTM_MAX) as (keyof AdUtm)[]) {
      if (typeof utm[k] === "string" && utm[k]) out[k] = utm[k];
    }
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

export interface CheckoutSignals {
  fbp?: string;
  fbc?: string;
  event_source_url?: string;
}

/**
 * Ad signals to send WITH the checkout so the server can report the paid order
 * to Meta. Present only when server-side tracking is on and the visitor may be
 * tracked — absence means "no server-side event", which is how consent carries
 * through to the server.
 */
export function checkoutTrackingSignals(): CheckoutSignals | undefined {
  if (typeof window === "undefined") return undefined;
  if (!runtime.config?.capture_checkout_signals || !trackingAllowed()) return undefined;
  const fb = /^fb\.[0-9]\.[0-9]{10,13}\.[A-Za-z0-9_.\-]{1,200}$/;
  const fbp = cookie("_fbp");
  const fbc = cookie("_fbc");
  const out: CheckoutSignals = {
    // Origin + path only: the query string can carry codes we don't want to forward.
    event_source_url: `${window.location.origin}${window.location.pathname}`,
  };
  if (fbp && fb.test(fbp)) out.fbp = fbp;
  if (fbc && fb.test(fbc)) out.fbc = fbc;
  return out;
}

// ── Shop events ──────────────────────────────────────────

interface AddToCartBody {
  product_id?: string;
  styled_variant_id?: string;
  bundle_id?: string;
  variant_id?: string;
  quantity?: number;
}
interface AddedItem {
  product_name_snapshot?: string;
  unit_price_ngn?: string | number;
  quantity?: number;
}

export function trackAddToCart(body: AddToCartBody, item?: AddedItem): void {
  const id =
    body.styled_variant_id || body.variant_id || body.product_id || body.bundle_id;
  const qty = Number(item?.quantity ?? body.quantity ?? 1) || 1;
  const price = Number(item?.unit_price_ngn);
  fbTrack("AddToCart", {
    ...(id ? { content_ids: [id] } : {}),
    ...(item?.product_name_snapshot ? { content_name: item.product_name_snapshot } : {}),
    content_type: "product",
    num_items: qty,
    ...(Number.isFinite(price) && price > 0 ? { value: price * qty, currency: "NGN" } : {}),
  });
}

// ── Purchase (thank-you page) ────────────────────────────

/** Stashed by checkout just before the redirect to the payment gateway. */
export const PURCHASE_STASH_KEY = "pgh_purchase";

interface PayPreview {
  order_number?: string;
  status?: string;
  payment_plan?: string;
  total_ngn?: string | number;
  amount_paid_ngn?: string | number;
}

// sales_orders.status values that mean the money is in (migration 000019).
const PAID_STATES = new Set([
  "paid",
  "assigned",
  "order_ready",
  "dispatched",
  "completed",
]);

/**
 * Poll the order (public pay-link preview, by tracking token) until the gateway
 * confirms payment, then report ONE Purchase — never on an unconfirmed return.
 * Deduped on the order number (persisted) and carrying the same `eventID` the
 * server's Conversions API Purchase uses, so Meta counts the sale once.
 * Returns a cancel function.
 */
export function startPurchaseTracking(fallbackToken?: string): () => void {
  if (typeof window === "undefined") return () => {};
  let token = fallbackToken;
  try {
    const raw = window.sessionStorage.getItem(PURCHASE_STASH_KEY);
    if (raw) token = (JSON.parse(raw) as { token?: string }).token || token;
  } catch {
    /* ignore */
  }
  if (!token) return () => {};

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = (fn: () => void, ms: number) => {
    if (!stopped) timer = setTimeout(fn, ms);
  };

  // Phase 2: payment confirmed — report once the pixel is ready and the visitor
  // has consented (the banner may still be open). Local checks only, no network.
  const fire = (o: PayPreview, depositLanded: boolean, attempt = 0) => {
    if (stopped) return;
    const done = fbTrackOnce(
      o.order_number as string,
      "Purchase",
      {
        content_type: "product",
        value: depositLanded ? Number(o.amount_paid_ngn) || 0 : Number(o.total_ngn) || 0,
        currency: "NGN",
        order_id: o.order_number,
      },
      purchaseEventId(o.order_number as string),
    );
    if (done) {
      try {
        window.sessionStorage.removeItem(PURCHASE_STASH_KEY);
      } catch {
        /* ignore */
      }
      return;
    }
    if (attempt < 60) later(() => fire(o, depositLanded, attempt + 1), 2000);
  };

  // Phase 1: poll the order until the gateway webhook has marked it paid.
  let tries = 0;
  const poll = async () => {
    if (stopped) return;
    tries += 1;
    try {
      const o = await api.get<PayPreview>(`/api/public/pay/${encodeURIComponent(token!)}`);
      // An instalment order is only ever "partially_paid" once the deposit lands;
      // the server-side event skips those, so the browser reports the deposit.
      const depositLanded =
        o.payment_plan === "instalment" &&
        o.status === "partially_paid" &&
        Number(o.amount_paid_ngn ?? 0) > 0;
      if (o.order_number && (PAID_STATES.has(String(o.status)) || depositLanded)) {
        fire(o, depositLanded);
        return;
      }
    } catch {
      /* keep trying until the budget runs out */
    }
    // ~2 minutes: the gateway webhook usually lands within seconds.
    if (tries < 30) later(poll, 4000);
  };
  void poll();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
