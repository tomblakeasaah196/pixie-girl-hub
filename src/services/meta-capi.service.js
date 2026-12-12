/**
 * Meta Conversions API (CAPI) client — server-side events for the Meta Pixel.
 *
 * Why: the browser pixel is blocked by ad-blockers / iOS privacy features, so a
 * share of real purchases never reaches Meta. Sending the same Purchase from
 * the server (on `order.paid`) recovers them. The browser event and the server
 * event carry the SAME `event_id` (see purchaseEventId) so Meta counts the sale
 * once, not twice.
 *
 * This file is transport + payload shaping only (pure functions + one HTTP
 * call). Settings, consent and idempotency live in
 * src/modules/brand_tracking/.
 *
 * Meta rules honoured here:
 *   • em / ph / fn / ln / ct / country are SHA-256 hashed after normalising.
 *   • fbp, fbc, client_ip_address, client_user_agent are sent UNHASHED.
 *   • `access_token` travels in the JSON body, never in the URL (URLs get
 *     logged by proxies).
 */

"use strict";

const crypto = require("crypto");
const { AppError } = require("../utils/errors");
const { config } = require("../config/env");

// Graph API versions are retired on a rolling schedule — override
// META_CAPI_GRAPH_VERSION in the environment rather than redeploying when Meta
// moves the floor. Deliberately NOT the global META_GRAPH_VERSION pin (older).
function graphVersion() {
  return (config && config.META_CAPI_GRAPH_VERSION) || "v25.0";
}

const sha256 = (value) =>
  crypto.createHash("sha256").update(String(value)).digest("hex");

const clean = (v) => String(v ?? "").trim();

/** Lowercase + trim, then hash. Returns undefined for an empty value. */
function hashEmail(email) {
  const v = clean(email).toLowerCase();
  return v ? sha256(v) : undefined;
}

/**
 * Digits only, with the country code. A Nigerian local number (0803…) gets
 * 234 prepended; anything already carrying a country code is left as digits.
 */
function hashPhone(phone) {
  let d = clean(phone).replace(/\D/g, "");
  if (!d) return undefined;
  if (d.length === 11 && d.startsWith("0")) d = `234${d.slice(1)}`;
  return sha256(d);
}

/** Lowercase, letters only (Meta strips spaces / punctuation for names/cities). */
function hashText(v) {
  const s = clean(v)
    .toLowerCase()
    .replace(/[^\p{L}]/gu, "");
  return s ? sha256(s) : undefined;
}

function hashCountry(code) {
  const s = clean(code).toLowerCase();
  return /^[a-z]{2}$/.test(s) ? sha256(s) : undefined;
}

/** Shape Meta's `user_data` from what we know about the buyer + the visit. */
function buildUserData({
  email,
  phone,
  first_name,
  last_name,
  city,
  country_code,
  fbp,
  fbc,
  client_ip,
  client_user_agent,
  external_id,
} = {}) {
  const ud = {};
  const em = hashEmail(email);
  const ph = hashPhone(phone);
  const fn = hashText(first_name);
  const ln = hashText(last_name);
  const ct = hashText(city);
  const country = hashCountry(country_code);
  if (em) ud.em = [em];
  if (ph) ud.ph = [ph];
  if (fn) ud.fn = [fn];
  if (ln) ud.ln = [ln];
  if (ct) ud.ct = [ct];
  if (country) ud.country = [country];
  if (external_id) ud.external_id = [sha256(clean(external_id))];
  if (clean(fbp)) ud.fbp = clean(fbp);
  if (clean(fbc)) ud.fbc = clean(fbc);
  if (clean(client_ip)) ud.client_ip_address = clean(client_ip);
  if (clean(client_user_agent)) ud.client_user_agent = clean(client_user_agent);
  return ud;
}

/**
 * The id the browser pixel MUST also pass as `eventID` for the same Purchase,
 * so Meta de-duplicates the pair. Built from the public order number — the one
 * identifier both the browser (pay-link preview) and the server know.
 */
function purchaseEventId(orderNumber) {
  return `purchase_${clean(orderNumber)}`;
}

/** A website Purchase (NGN, the order's native currency). */
function buildPurchaseEvent({
  order_number,
  value_ngn,
  event_time,
  event_source_url,
  user,
}) {
  const ev = {
    event_name: "Purchase",
    event_time: Math.floor(event_time || Date.now() / 1000),
    event_id: purchaseEventId(order_number),
    action_source: "website",
    user_data: buildUserData(user),
    custom_data: {
      value: Number(value_ngn) || 0,
      currency: "NGN",
      order_id: clean(order_number),
      content_type: "product",
      // Same marker the browser events carry, so website and sales-landing
      // traffic can be told apart inside one shared pixel.
      surface: "website",
    },
  };
  if (clean(event_source_url)) ev.event_source_url = clean(event_source_url);
  return ev;
}

/** A harmless PageView used by the "Send test event" button. */
function buildTestEvent({ event_source_url, user } = {}) {
  const ev = {
    event_name: "PageView",
    event_time: Math.floor(Date.now() / 1000),
    event_id: `test_${crypto.randomBytes(6).toString("hex")}`,
    action_source: "website",
    user_data: buildUserData(user),
    custom_data: { surface: "website" },
  };
  if (clean(event_source_url)) ev.event_source_url = clean(event_source_url);
  return ev;
}

/**
 * POST events to /{pixel_id}/events. Resolves with
 * { events_received, fbtrace_id, messages }; throws AppError with Meta's own
 * message when Meta rejects (bad token, wrong pixel, bad test code…).
 */
async function sendEvents({
  pixelId,
  accessToken,
  events,
  testEventCode,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
}) {
  if (!pixelId || !accessToken)
    throw new AppError(
      "CAPI_NOT_CONFIGURED",
      "Pixel ID and Conversions API token are both required",
      422,
    );
  const url = `https://graph.facebook.com/${graphVersion()}/${encodeURIComponent(
    pixelId,
  )}/events`;
  const body = { data: events, access_token: accessToken };
  if (clean(testEventCode)) body.test_event_code = clean(testEventCode);

  let res;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    throw new AppError(
      "CAPI_UNREACHABLE",
      `Could not reach Meta: ${err.message}`,
      502,
      { user_message: "Couldn't reach Meta just now. Try again in a moment." },
    );
  } finally {
    clearTimeout(timer);
  }

  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok || (json && json.error)) {
    const e = (json && json.error) || {};
    const msg = e.error_user_msg || e.message || `Meta returned HTTP ${res.status}`;
    throw new AppError("CAPI_REJECTED", msg, res.status >= 500 ? 502 : 422, {
      user_message: msg,
      metadata: { fbtrace_id: e.fbtrace_id, code: e.code, subcode: e.error_subcode },
    });
  }
  return {
    events_received: Number(json?.events_received ?? 0),
    fbtrace_id: json?.fbtrace_id || null,
    messages: Array.isArray(json?.messages) ? json.messages : [],
  };
}

module.exports = {
  sendEvents,
  buildUserData,
  buildPurchaseEvent,
  buildTestEvent,
  purchaseEventId,
  hashEmail,
  hashPhone,
  hashText,
  hashCountry,
  sha256,
  graphVersion,
};
