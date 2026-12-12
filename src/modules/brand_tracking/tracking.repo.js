/**
 * Brand tracking — parameterised SQL over shared.brand_tracking (one row per
 * brand) and shared.order_ad_attribution (one row per tracked storefront
 * order).
 *
 * `capi_token_enc` is ciphertext. PUBLIC_COLUMNS never selects it — only the
 * internal getRaw() does, and that row must never be serialised over HTTP.
 */

"use strict";

const { query } = require("../../config/database");

const PUBLIC_COLUMNS = `
  business_key, meta_pixel_id, website_enabled, landing_enabled, consent_mode,
  capi_enabled, capi_token_first4, test_event_code,
  last_test_at, last_test_ok, last_test_message, updated_by, updated_at,
  (capi_token_enc IS NOT NULL) AS has_capi_token
`;

// Only these columns may ever be written by upsert() — the keys come from the
// service's own field map, never from the request, but the whitelist keeps the
// dynamic SET list injection-proof regardless.
const WRITABLE = new Set([
  "meta_pixel_id",
  "website_enabled",
  "landing_enabled",
  "consent_mode",
  "capi_enabled",
  "capi_token_enc",
  "capi_token_first4",
  "test_event_code",
]);

async function get(business_key) {
  const { rows } = await query(
    `SELECT ${PUBLIC_COLUMNS} FROM shared.brand_tracking WHERE business_key = $1`,
    [business_key],
  );
  return rows[0] || null;
}

// Internal only — carries capi_token_enc.
async function getRaw(business_key) {
  const { rows } = await query(
    `SELECT * FROM shared.brand_tracking WHERE business_key = $1`,
    [business_key],
  );
  return rows[0] || null;
}

/** The brand's public domains, for the ad-link builder. */
async function getDomains(business_key) {
  const { rows } = await query(
    `SELECT storefront_domain, sales_subdomain, display_name
       FROM shared.business_config WHERE business_key = $1`,
    [business_key],
  );
  return rows[0] || null;
}

/** `fields` holds only the keys the caller wants to change. */
async function upsert({ business_key, user_id, fields }) {
  await query(
    `INSERT INTO shared.brand_tracking (business_key) VALUES ($1)
       ON CONFLICT (business_key) DO NOTHING`,
    [business_key],
  );
  const setClauses = ["updated_by = $2"];
  const values = [business_key, user_id];
  let i = 3;
  for (const [col, val] of Object.entries(fields)) {
    if (!WRITABLE.has(col)) continue;
    setClauses.push(`${col} = $${i++}`);
    values.push(val);
  }
  const { rows } = await query(
    `UPDATE shared.brand_tracking SET ${setClauses.join(", ")}
      WHERE business_key = $1
      RETURNING ${PUBLIC_COLUMNS}`,
    values,
  );
  return rows[0];
}

async function recordTest({ business_key, ok, message }) {
  await query(
    `UPDATE shared.brand_tracking
        SET last_test_at = now(), last_test_ok = $2, last_test_message = $3
      WHERE business_key = $1`,
    [business_key, ok, message || null],
  );
}

// ── Per-order ad attribution ─────────────────────────────

async function insertAttribution({
  business,
  order_id,
  fbp,
  fbc,
  client_ip,
  client_user_agent,
  event_source_url,
}) {
  await query(
    `INSERT INTO shared.order_ad_attribution
       (business, order_id, fbp, fbc, client_ip, client_user_agent, event_source_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (business, order_id) DO NOTHING`,
    [
      business,
      order_id,
      fbp || null,
      fbc || null,
      client_ip || null,
      client_user_agent || null,
      event_source_url || null,
    ],
  );
}

async function getAttribution({ business, order_id }) {
  const { rows } = await query(
    `SELECT * FROM shared.order_ad_attribution WHERE business = $1 AND order_id = $2`,
    [business, order_id],
  );
  return rows[0] || null;
}

async function markCapi({ business, order_id, status, message }) {
  await query(
    `UPDATE shared.order_ad_attribution
        SET capi_status = $3,
            capi_sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE capi_sent_at END,
            capi_message = $4
      WHERE business = $1 AND order_id = $2`,
    [business, order_id, status, message ? String(message).slice(0, 500) : null],
  );
}

module.exports = {
  get,
  getRaw,
  getDomains,
  upsert,
  recordTest,
  insertAttribution,
  getAttribution,
  markCapi,
  WRITABLE,
};
