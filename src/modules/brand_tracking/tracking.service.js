/**
 * Brand tracking — business logic.
 *
 * One Meta Pixel ID per brand, shared by the Storefront Website and the Sales
 * Landing, plus the server-side Conversions API (CAPI) Purchase that backs it
 * up. Edited from Storefront Studio → "Tracking & Ads".
 *
 * Consent model: the pixel (browser) is gated client-side by `consent_mode`.
 * The server mirrors that gate by construction — a storefront order only gets
 * an ad-attribution row when the browser sent tracking signals, and the
 * browser only sends them when the visitor was allowed to be tracked. No row →
 * no server-side event.
 */

"use strict";

const repo = require("./tracking.repo");
const crypto = require("../../services/encryption.service");
const capi = require("../../services/meta-capi.service");
const { audit } = require("../../middleware/audit");
const { AppError } = require("../../utils/errors");
const { logger } = require("../../config/logger");
const { t } = require("../../config/brands");
const { query } = require("../../config/database");

// ── Public config cache (30s; invalidated on save) ───────
const PUBLIC_TTL_MS = 30 * 1000;
const publicCache = new Map(); // brand → { at, row }

function invalidate(brand) {
  if (brand) publicCache.delete(brand);
  else publicCache.clear();
}

async function cachedRow(brand) {
  const hit = publicCache.get(brand);
  if (hit && Date.now() - hit.at < PUBLIC_TTL_MS) return hit.row;
  const row = await repo.get(brand);
  publicCache.set(brand, { at: Date.now(), row });
  return row;
}

const DEFAULTS = {
  meta_pixel_id: null,
  website_enabled: false,
  landing_enabled: false,
  consent_mode: "eu_uk",
  capi_enabled: false,
  capi_token_first4: null,
  has_capi_token: false,
  test_event_code: null,
  last_test_at: null,
  last_test_ok: null,
  last_test_message: null,
};

// ── Admin ────────────────────────────────────────────────

async function getSettings({ brand }) {
  const [row, domains] = await Promise.all([
    repo.get(brand),
    repo.getDomains(brand),
  ]);
  return {
    ...DEFAULTS,
    ...(row || {}),
    business_key: brand,
    // For the ad-link builder: the brand's live public hosts.
    domains: {
      website: domains?.storefront_domain || null,
      sales: domains?.sales_subdomain || null,
      display_name: domains?.display_name || null,
    },
  };
}

async function saveSettings({ brand, user, request_id, input }) {
  const existing = await repo.getRaw(brand);

  const nextPixel =
    input.meta_pixel_id !== undefined
      ? input.meta_pixel_id || null
      : (existing && existing.meta_pixel_id) || null;
  const hasToken = input.clear_capi_token
    ? false
    : Boolean(input.capi_token) || Boolean(existing && existing.capi_token_enc);
  const nextWebsite =
    input.website_enabled ?? Boolean(existing && existing.website_enabled);
  const nextLanding =
    input.landing_enabled ?? Boolean(existing && existing.landing_enabled);
  // Removing the token also turns server-side sending off (it cannot run
  // without one) — unless the caller explicitly asked for it to stay on, which
  // is then rejected below as the contradiction it is.
  const nextCapi = input.clear_capi_token
    ? (input.capi_enabled ?? false)
    : (input.capi_enabled ?? Boolean(existing && existing.capi_enabled));

  if ((nextWebsite || nextLanding) && !nextPixel)
    throw new AppError(
      "PIXEL_ID_REQUIRED",
      "Add the Meta Pixel ID before switching tracking on",
      422,
      { user_message: "Add your Meta Pixel ID before switching tracking on." },
    );
  if (nextCapi && (!nextPixel || !hasToken))
    throw new AppError(
      "CAPI_TOKEN_REQUIRED",
      "Server-side tracking needs both the Pixel ID and a Conversions API token",
      422,
      {
        user_message:
          "Server-side tracking needs the Pixel ID and a Conversions API token.",
      },
    );

  const fields = {};
  if (input.meta_pixel_id !== undefined) fields.meta_pixel_id = nextPixel;
  if (input.website_enabled !== undefined) fields.website_enabled = nextWebsite;
  if (input.landing_enabled !== undefined) fields.landing_enabled = nextLanding;
  if (input.consent_mode !== undefined) fields.consent_mode = input.consent_mode;
  if (input.capi_enabled !== undefined) fields.capi_enabled = nextCapi;
  if (input.test_event_code !== undefined)
    fields.test_event_code = input.test_event_code || null;
  if (input.capi_token) {
    fields.capi_token_enc = crypto.encrypt(input.capi_token);
    fields.capi_token_first4 = input.capi_token.slice(0, 4);
  } else if (input.clear_capi_token) {
    fields.capi_token_enc = null;
    fields.capi_token_first4 = null;
    // No token → server-side sends cannot run; keep the switch honest.
    fields.capi_enabled = false;
  }

  const saved = await repo.upsert({
    business_key: brand,
    user_id: user.user_id,
    fields,
  });
  invalidate(brand);

  // Never log the token. target_id is a UUID column and the PK here is the
  // brand key, so the brand rides in `after`.
  await audit({
    business: brand,
    user_id: user.user_id,
    action_key: "brand_tracking.update",
    target_type: "brand_tracking",
    target_id: null,
    before: existing
      ? {
          meta_pixel_id: existing.meta_pixel_id,
          website_enabled: existing.website_enabled,
          landing_enabled: existing.landing_enabled,
          consent_mode: existing.consent_mode,
          capi_enabled: existing.capi_enabled,
        }
      : null,
    after: {
      business_key: brand,
      meta_pixel_id: saved.meta_pixel_id,
      website_enabled: saved.website_enabled,
      landing_enabled: saved.landing_enabled,
      consent_mode: saved.consent_mode,
      capi_enabled: saved.capi_enabled,
      capi_token_rotated: Boolean(input.capi_token),
      capi_token_cleared: Boolean(input.clear_capi_token),
    },
    request_id,
  });
  return getSettings({ brand });
}

/**
 * "Send test event" — fires a PageView at Meta tagged with the saved Test Event
 * code, so it shows up in Events Manager → Test Events and proves the Pixel ID
 * + token pair works end to end.
 */
async function sendTestEvent({ brand, user, request_id, source_ip, user_agent }) {
  const row = await repo.getRaw(brand);
  if (!row || !row.meta_pixel_id)
    throw new AppError("PIXEL_ID_REQUIRED", "No Pixel ID saved", 422, {
      user_message: "Save your Meta Pixel ID first.",
    });
  if (!row.capi_token_enc)
    throw new AppError("CAPI_TOKEN_REQUIRED", "No CAPI token saved", 422, {
      user_message: "Save a Conversions API token first.",
    });
  if (!row.test_event_code)
    throw new AppError("TEST_CODE_REQUIRED", "No test event code saved", 422, {
      user_message:
        "Paste the Test Event code from Events Manager → Test Events, save, then try again.",
    });

  let result;
  try {
    result = await capi.sendEvents({
      pixelId: row.meta_pixel_id,
      accessToken: crypto.decrypt(row.capi_token_enc),
      testEventCode: row.test_event_code,
      events: [
        capi.buildTestEvent({
          user: { client_ip: source_ip, client_user_agent: user_agent },
        }),
      ],
    });
  } catch (err) {
    await repo.recordTest({
      business_key: brand,
      ok: false,
      message: err.user_message || err.message,
    });
    throw err;
  }
  await repo.recordTest({
    business_key: brand,
    ok: true,
    message: `Meta received ${result.events_received} test event(s)`,
  });
  await audit({
    business: brand,
    user_id: user.user_id,
    action_key: "brand_tracking.test_event",
    target_type: "brand_tracking",
    target_id: null,
    after: { business_key: brand, events_received: result.events_received },
    request_id,
  });
  return { ok: true, ...result };
}

// ── Public (no secrets) ──────────────────────────────────

/**
 * What a public surface needs to boot the pixel. `pixel_id` is null whenever
 * that surface's switch is off, so a client can treat "no id" as "do nothing".
 * Safe to expose: the Pixel ID is visible in any page's source anyway.
 */
async function getPublicConfig({ brand, surface = "website" }) {
  const row = await cachedRow(brand);
  const enabled =
    Boolean(row && row.meta_pixel_id) &&
    Boolean(surface === "landing" ? row.landing_enabled : row.website_enabled);
  return {
    surface,
    enabled,
    // True once a shared Pixel ID exists — lets the Sales Landing tell "owner
    // switched this surface off" (honour it) from "nothing configured here yet"
    // (fall back to the Landing Studio id).
    configured: Boolean(row && row.meta_pixel_id),
    pixel_id: enabled ? row.meta_pixel_id : null,
    consent_mode: (row && row.consent_mode) || "eu_uk",
    // Tells the website whether it should bother sending checkout signals.
    capture_checkout_signals:
      surface === "website" &&
      enabled &&
      Boolean(row.capi_enabled) &&
      Boolean(row.has_capi_token),
  };
}

// ── Checkout capture (storefront → server) ───────────────

/**
 * Record the ad signals that arrived with a storefront checkout. Best-effort:
 * a failure here must never fail the order. Only stored when server-side
 * tracking is actually on, so we never keep ad identifiers we won't use.
 */
async function recordCheckoutAttribution({ brand, order_id, tracking, ip, user_agent }) {
  try {
    if (!tracking || !order_id) return false;
    const cfg = await getPublicConfig({ brand, surface: "website" });
    if (!cfg.capture_checkout_signals) return false;
    await repo.insertAttribution({
      business: brand,
      order_id,
      fbp: tracking.fbp,
      fbc: tracking.fbc,
      client_ip: ip,
      client_user_agent: user_agent,
      event_source_url: tracking.event_source_url,
    });
    return true;
  } catch (err) {
    logger.warn(
      { err: err.message, brand, order_id },
      "brand_tracking: checkout attribution skipped",
    );
    return false;
  }
}

// ── order.paid → server-side Purchase ────────────────────

/**
 * Outbox handler (at-least-once, so idempotent): send ONE Purchase to Meta for
 * a paid storefront order that carried ad signals.
 *
 * Skips (recorded, not retried): non-storefront orders, instalment orders (the
 * browser reports those at the deposit, so a later full-settlement event would
 * double-count), and orders with no attribution row (visitor wasn't trackable).
 * Meta failures are recorded as 'failed' and logged — never thrown, because a
 * tracking hiccup must not make the outbox retry-loop an accounting event.
 */
async function onOrderPaid({ brand, order_id }) {
  const row = await repo.getRaw(brand);
  if (!row || !row.capi_enabled || !row.capi_token_enc || !row.meta_pixel_id)
    return { sent: false, reason: "capi_off" };

  const attribution = await repo.getAttribution({ business: brand, order_id });
  if (!attribution) return { sent: false, reason: "no_attribution" };
  if (attribution.capi_status === "sent") return { sent: false, reason: "already_sent" };

  const { rows } = await query(
    `SELECT o.order_number, o.total_ngn, o.payment_plan, o.sales_channel,
            o.paid_at, o.delivery_address_snapshot,
            c.email, c.primary_phone, c.first_name, c.last_name, c.contact_id
       FROM ${t(brand, "sales_orders")} o
       LEFT JOIN shared.contacts c ON c.contact_id = o.contact_id
      WHERE o.order_id = $1`,
    [order_id],
  );
  const o = rows[0];
  if (!o) return { sent: false, reason: "order_missing" };

  if (o.sales_channel !== "storefront") {
    await repo.markCapi({
      business: brand,
      order_id,
      status: "skipped",
      message: `channel ${o.sales_channel}`,
    });
    return { sent: false, reason: "not_storefront" };
  }
  if (o.payment_plan === "instalment") {
    await repo.markCapi({
      business: brand,
      order_id,
      status: "skipped",
      message: "instalment order — browser reports the deposit",
    });
    return { sent: false, reason: "instalment" };
  }

  const addr = o.delivery_address_snapshot || {};
  const event = capi.buildPurchaseEvent({
    order_number: o.order_number,
    value_ngn: o.total_ngn,
    event_time: o.paid_at ? new Date(o.paid_at).getTime() / 1000 : undefined,
    event_source_url: attribution.event_source_url,
    user: {
      email: o.email,
      phone: o.primary_phone,
      first_name: o.first_name,
      last_name: o.last_name,
      city: addr.city,
      country_code: addr.country_code,
      external_id: o.contact_id,
      fbp: attribution.fbp,
      fbc: attribution.fbc,
      client_ip: attribution.client_ip,
      client_user_agent: attribution.client_user_agent,
    },
  });

  try {
    const result = await capi.sendEvents({
      pixelId: row.meta_pixel_id,
      accessToken: crypto.decrypt(row.capi_token_enc),
      events: [event],
    });
    await repo.markCapi({
      business: brand,
      order_id,
      status: "sent",
      message: `events_received=${result.events_received} fbtrace=${result.fbtrace_id}`,
    });
    return { sent: true };
  } catch (err) {
    logger.error(
      { err: err.message, brand, order_id },
      "brand_tracking: CAPI Purchase failed",
    );
    await repo.markCapi({
      business: brand,
      order_id,
      status: "failed",
      message: err.user_message || err.message,
    });
    return { sent: false, reason: "meta_error" };
  }
}

module.exports = {
  getSettings,
  saveSettings,
  sendTestEvent,
  getPublicConfig,
  recordCheckoutAttribution,
  onOrderPaid,
  invalidate,
};
