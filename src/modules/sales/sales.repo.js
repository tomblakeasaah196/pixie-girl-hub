/**
 * Sales (V2.2 §6.2) — repository.
 * sales_orders.amount_paid_ngn is recomputed by a TRIGGER from
 * sales_order_payments; status history is appended by a TRIGGER. We only
 * insert rows + flip status.
 */

"use strict";

const { query, ex } = require("../../config/database");
const { t } = require("../../config/brands");
const {
  nextDocumentNumber,
} = require("../../shared/numbering/document-number");
const {
  REVENUE_STATES_SQL,
  COLLECTION_EXCLUDED_STATES_SQL,
  SETTLED_PAYMENT_STATUSES_SQL,
  notMovedPaymentSql,
} = require("./order-status");

// Orders that are dead (or in limbo) never receive an auto-allocation of
// arriving stock — never draw a unit for an order that is cancelled, failed,
// still a draft, or has a cancellation pending.
const PREORDER_DEAD_STATES_SQL = `('draft','cancelled','refunded','failed','cancellation_requested')`;
const ORDER = [
  "order_number",
  "contact_id",
  "sales_channel",
  "order_type",
  "is_custom_order",
  "sales_campaign_id",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "status",
  "subtotal_ngn",
  "discount_amount_ngn",
  "tax_amount_ngn",
  "shipping_fee_ngn",
  "total_ngn",
  "coupon_code",
  // The quote this order was converted from (000090 pay-link rail, and the
  // manual Convert button). quotations.converted_sales_order_id points forward;
  // this is the back-pointer, which had never been written despite the column
  // existing since 000019 — so "which quote produced this order?" was
  // unanswerable from the order side.
  "quotation_id",
  "client_idempotency_key",
  // Flexi Pay (D1): the buyer's explicit plan choice — distinct from
  // payment_model, which is the policy snapshot derived from it.
  "payment_plan",
  "payment_model",
  "required_deposit_pct",
  "required_deposit_ngn",
  // Stylist Programme (§6.26 Q17): validated partner referral code captured at
  // checkout; the stylist_programme outbox consumer accrues the commission on
  // order.paid. Distinct from the customer rail's referral_code_used.
  "stylist_referral_code",
  // Staff attribution (Performance → Insights): who closed this sale. Set from
  // the acting staff (Quick Sale) or the catalogue-share link's sharer; NULL
  // for customer self-service checkouts (storefront / public form).
  "closed_by_user_id",
  // Customer referral rail (P0-3). Stamped by sales.service when a friend's
  // ?ref= resolves to an active customer referral code; the retention
  // subscriber then bumps the referrer's counters + credits their reward on
  // order.paid. Distinct from stylist_referral_code above.
  "referral_code_used",
  // Specific Instructions (Q1=A order-level, Q3=A checkbox, Q5=A internal only)
  "specific_instructions",
  // Temporary discount (sale) record — 000103: the sale the order was placed
  // under and what it saved the customer (Sales → Sale Events).
  "temporary_discount_id",
  "sale_savings_ngn",
];
const LINE = [
  "order_id",
  "product_id",
  "variant_id",
  "product_name_snapshot",
  "variant_label_snapshot",
  "sku_snapshot",
  "quantity",
  "unit_price_ngn",
  "unit_cost_ngn",
  "line_discount_ngn",
  "tax_rate",
  "tax_amount_ngn",
  "line_total_ngn",
  "display_order",
  "notes",
  // Stylist Studio (PR3): what the line sells + its provenance, so the
  // deposit-met auto-open can tell styled/service work from a plain wig.
  "line_kind",
  "service_offering_id",
  "styled_id",
  // Temporary discount (sale) record — 000103.
  "presale_unit_price_ngn",
  "bundle_offer_id",
];
const DISC = [
  "order_id",
  "source",
  "source_reference",
  "sales_campaign_id",
  "applied_to_line_id",
  "amount_ngn",
  "discount_type",
  // A coupon applied AFTER placement (order-coupon.service) records the hard
  // FK back to shared.coupons, who authorised the waiver, and why — checkout
  // leaves all three NULL because the code arrived with the order itself.
  "coupon_id",
  "approved_by",
  "notes",
];
const PAY = [
  "payment_number",
  "order_id",
  "method",
  "provider",
  "provider_reference",
  "amount_ngn",
  "paid_currency",
  "paid_amount",
  "fx_rate_used",
  "fee_ngn",
  "payment_path",
  // Staff-recorded bank transfers (Flexi Pay D13): mandatory bank reference +
  // who recorded it, reconciled against the bank-statement import (§6.6).
  "manual_bank_transaction_id",
  "manual_bank_name",
  "manual_recorded_by",
  "recorded_by",
  "notes",
  "client_idempotency_key",
  "status",
  "captured_at",
];

function ins(cols, src, extra = {}) {
  const f = [],
    ph = [],
    p = [];
  let i = 1;
  for (const c of cols) {
    if (src[c] === undefined) continue;
    f.push(c);
    ph.push(`$${i++}`);
    p.push(src[c]);
  }
  for (const [c, v] of Object.entries(extra)) {
    f.push(c);
    ph.push(`$${i++}`);
    p.push(v);
  }
  return { f, ph, p };
}

// Document numbering lives in one guarded helper — see
// shared/numbering/document-number.js for why the raw SQL function must never
// be called directly from inside a transaction.
async function nextNumber({ client, brand, type }) {
  return nextDocumentNumber({ client, brand, type });
}

// Batch variant pricing/snapshot contexts for an order's lines — one query
// instead of one per line (the old per-line lookup cost an N-line order N
// sequential round-trips inside the write transaction). Same SELECT as
// variantContext below; returns a Map keyed by variant_id (missing ids are
// simply absent, the caller decides how to fail).
async function variantContexts({ client, brand, variant_ids }) {
  const ids = (variant_ids || []).filter(Boolean);
  if (ids.length === 0) return new Map();
  const { rows } = await ex(client)(
    `SELECT pv.variant_id, pv.sku, pv.variant_name, pv.price_storefront_ngn, pv.price_pos_ngn,
            pv.price_wholesale_ngn, pv.price_partner_ngn, pv.cost_price_ngn, pv.min_price_ngn,
            p.product_id, p.name AS product_name, p.taxable, p.vat_rate AS product_vat,
            p.category_id
       , p.catalogue_role, p.retail_status, p.is_deleted AS product_deleted,
            pv.is_active AS variant_active
       FROM ${t(brand, "product_variants")} pv
       JOIN ${t(brand, "products")} p ON p.product_id = pv.product_id
      WHERE pv.variant_id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.variant_id, r]));
}

// Variant pricing/snapshot context for a line
async function variantContext({ client, brand, variant_id }) {
  const { rows } = await ex(client)(
    `SELECT pv.variant_id, pv.sku, pv.variant_name, pv.price_storefront_ngn, pv.price_pos_ngn,
            pv.price_wholesale_ngn, pv.price_partner_ngn, pv.cost_price_ngn, pv.min_price_ngn,
            p.product_id, p.name AS product_name, p.taxable, p.vat_rate AS product_vat,
            p.category_id
       , p.catalogue_role, p.retail_status, p.is_deleted AS product_deleted,
            pv.is_active AS variant_active
       FROM ${t(brand, "product_variants")} pv
       JOIN ${t(brand, "products")} p ON p.product_id = pv.product_id
      WHERE pv.variant_id = $1`,
    [variant_id],
  );
  return rows[0] || null;
}

// Pricing/snapshot context for a SERVICE line (Stylist Studio PR3). Services
// live in the shared catalogue, brand-scoped by `business`. Shaped like a
// variant context so the line-builder treats it uniformly; product_id /
// min_price / cost are null so campaign, floor, stock and COGS all skip it.
async function serviceOfferingContext({ client, brand, service_id }) {
  const { rows } = await ex(client)(
    `SELECT service_id, name, base_price_ngn
       FROM shared.service_offerings
      WHERE service_id = $1 AND business = $2 AND is_active = true`,
    [service_id, brand],
  );
  if (!rows[0]) return null;
  const o = rows[0];
  return {
    product_id: null,
    variant_id: null,
    product_name: o.name,
    variant_name: null,
    sku: null,
    price_storefront_ngn: o.base_price_ngn,
    price_pos_ngn: o.base_price_ngn,
    price_wholesale_ngn: o.base_price_ngn,
    price_partner_ngn: o.base_price_ngn,
    cost_price_ngn: null,
    min_price_ngn: null,
    category_id: null,
    taxable: false,
    product_vat: null,
    service_id: o.service_id,
  };
}

async function createOrder({ client, brand, order }) {
  const { f, ph, p } = ins(ORDER, order);
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "sales_orders")} (${f.join(",")}) VALUES (${ph.join(",")}) RETURNING *`,
    p,
  );
  return rows[0];
}
async function insertLine({ client, brand, line }) {
  const { f, ph, p } = ins(LINE, line);
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "sales_order_lines")} (${f.join(",")}) VALUES (${ph.join(",")}) RETURNING *`,
    p,
  );
  return rows[0];
}
/**
 * Repoint a line at the base variant a rewig substitution actually reserved
 * (000088). The line keeps its styled snapshot — the customer still bought
 * "Nala Sleek Bangs Black — Medium" — but product_id/variant_id must follow the
 * physical unit so payment-time deductForSale, reservation release on cancel,
 * and COGS all hit the SKU that was really taken off the shelf. `note` is
 * appended to the line's existing notes so the picklist tells the stylist the
 * unit needs resizing.
 */
async function repointLineVariant({
  client,
  brand,
  line_id,
  product_id,
  variant_id,
  note,
}) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_order_lines")}
        SET product_id = $2,
            variant_id = $3,
            notes = CASE
                      WHEN notes IS NULL OR notes = '' THEN $4::text
                      ELSE notes || E'\n' || $4::text
                    END
      WHERE line_id = $1
      RETURNING *`,
    [line_id, product_id, variant_id, note],
  );
  return rows[0] || null;
}

async function insertDiscount({ client, brand, disc }) {
  const { f, ph, p } = ins(DISC, disc);
  await ex(client)(
    `INSERT INTO ${t(brand, "sales_order_discounts")} (${f.join(",")}) VALUES (${ph.join(",")})`,
    p,
  );
}
async function findByIdempotencyKey({ client, brand, key }) {
  if (!key) return null;
  const { rows } = await ex(client)(
    `SELECT order_id FROM ${t(brand, "sales_orders")}
      WHERE client_idempotency_key = $1 LIMIT 1`,
    [key],
  );
  return rows[0] ? rows[0].order_id : null;
}
async function findByPublicToken({ client, brand, token }) {
  if (!token) return null;
  const { rows } = await ex(client)(
    `SELECT order_id, order_number, status, total_ngn, amount_paid_ngn,
            balance_due_ngn, contact_id, payment_plan, required_deposit_ngn,
            display_currency, fx_rate_used
       FROM ${t(brand, "sales_orders")}
      WHERE public_tracking_token = $1 LIMIT 1`,
    [token],
  );
  return rows[0] || null;
}
// The customer pay page (/pay/:token) resolves an order by this token, but the
// column has no default and is NULL at creation — so every emailed/WhatsApp
// "pay / complete my order" link was pointing at an empty token. Mint one on
// first need and persist it. Idempotent: COALESCE only fills a NULL, and the
// row lock serialises concurrent callers, so an order keeps its first token.
async function ensurePublicTrackingToken({ client, brand, id }) {
  if (!id) return null;
  const token = require("crypto").randomBytes(18).toString("base64url");
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET public_tracking_token = COALESCE(public_tracking_token, $2)
      WHERE order_id = $1
      RETURNING public_tracking_token`,
    [id, token],
  );
  return rows[0] ? rows[0].public_tracking_token : null;
}
async function findByOrderNumber({ client, brand, order_number }) {
  if (!order_number) return null;
  const { rows } = await ex(client)(
    `SELECT order_id, order_number, status, total_ngn, amount_paid_ngn
       FROM ${t(brand, "sales_orders")}
      WHERE order_number = $1 LIMIT 1`,
    [order_number],
  );
  return rows[0] || null;
}
async function findById({ client, brand, id }) {
  // Enrich the order header with the customer's contact details so the order
  // detail view can show name / phone / email instead of a bare contact_id.
  const { rows } = await ex(client)(
    `SELECT so.*,
            c.display_name    AS contact_name,
            c.primary_phone   AS contact_phone,
            c.whatsapp_number AS contact_whatsapp,
            c.email           AS contact_email
       FROM ${t(brand, "sales_orders")} so
       LEFT JOIN shared.contacts c ON c.contact_id = so.contact_id
      WHERE so.order_id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const { rows: lines } = await ex(client)(
    `SELECT * FROM ${t(brand, "sales_order_lines")} WHERE order_id = $1 ORDER BY display_order`,
    [id],
  );
  return { ...rows[0], lines };
}
async function listOrders({
  client,
  brand,
  filters = {},
  page = 1,
  page_size = 25,
  offset = 0,
}) {
  const where = [];
  const params = [];
  let i = 1;
  if (filters.status) {
    where.push(`so.status = $${i++}`);
    params.push(filters.status);
  }
  // Cancelled orders are archive material, not working list rows — the Orders
  // table hides them by default and the Archive drawer asks for them
  // explicitly. An explicit `status` filter always wins, so choosing
  // "Cancelled" in the status dropdown still works.
  if (filters.exclude_status && !filters.status) {
    where.push(`so.status <> $${i++}`);
    params.push(filters.exclude_status);
  }
  if (filters.contact_id) {
    where.push(`so.contact_id = $${i++}`);
    params.push(filters.contact_id);
  }
  if (filters.sales_channel) {
    where.push(`so.sales_channel = $${i++}`);
    params.push(filters.sales_channel);
  }
  if (filters.sales_campaign_id) {
    where.push(`so.sales_campaign_id = $${i++}`);
    params.push(filters.sales_campaign_id);
  }
  if (filters.q) {
    // Match the order number OR the customer's name / phone / email so staff
    // can find an order by who placed it, not just by document number — plus
    // the product / style / service names on the order's lines, so a search
    // like "frontal" or a styled-product name surfaces every order carrying it.
    const ph = `$${i++}`;
    where.push(
      `(so.order_number ILIKE ${ph} OR c.display_name ILIKE ${ph} OR c.primary_phone ILIKE ${ph} OR c.email ILIKE ${ph}
        OR EXISTS (
          SELECT 1 FROM ${t(brand, "sales_order_lines")} sol_q
           WHERE sol_q.order_id = so.order_id
             AND sol_q.product_name_snapshot ILIKE ${ph}
        ))`,
    );
    params.push(`%${filters.q}%`);
  }
  if (filters.part_paid) {
    // Collections: money received AND money still due. This is deliberately
    // derived from the monetary columns, not the single lifecycle `status`:
    // an order can move to assigned/order_ready/dispatched while its balance is
    // still open. Do not limit this to Flexi Pay either — legacy and full-plan
    // orders can legitimately have a recorded part payment.
    //
    // A customer who has paid nothing remains in Pending Payment. Drafts and
    // orders in a cancellation/refund/failure flow are not live collection
    // work.
    where.push(
      `so.amount_paid_ngn > 0 AND so.balance_due_ngn > 0 AND so.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL}`,
    );
  }
  if (filters.outstanding_balance) {
    // Collections — "which ACTIVE customers owe us money?". Every live order
    // with a balance still due, whether the customer has paid part of it or
    // nothing at all: the WhatsApp/staff-negotiated ₦0-paid orders stay on the
    // slow lane (their cancellation timing is a policy question, not a
    // collections one) but they must be visible here so nobody has to guess
    // which pending orders are actually receivables.
    //
    // Money columns again, never the lifecycle status — a part-paid order can
    // legitimately sit at assigned/order_ready/dispatched/completed.
    //
    // Cancelled history is excluded from the LIVE queue but never rewritten:
    // a cancelled order keeps its totals and its balance on the row (that is
    // the audit trail), it just is not money anyone can still collect. In the
    // production snapshot this is the difference between 46 positive-balance
    // rows / ₦25,512,175 raw and 3 live orders / ₦1,738,000 actually owed —
    // 43 cancelled ₦0-paid orders (₦23,774,175) are not receivables.
    where.push(
      `so.balance_due_ngn > 0 AND so.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL}`,
    );
  }
  if (filters.is_preorder) {
    // Sales → Pre-orders tab (000086): orders carrying a made-to-order line.
    where.push(`so.is_preorder = true`);
  }
  if (filters.fee_pending) {
    // internal_notes is a TEXT column that stores a JSON-stringified object
    // (written by the public checkout in campaigns.public.service), so jsonb
    // operators cannot be applied to it directly: `text @> jsonb` raises
    // "operator does not exist: text @> jsonb" and 500s the entire list. The
    // delivery flag is emitted by JSON.stringify as the compact, deterministic
    // token `"fee_pending":true`, so a substring match selects exactly the
    // unconfirmed-fee orders and never casts — NULL / non-JSON / missing-key
    // rows simply don't match, with no error.
    where.push(`so.internal_notes LIKE $${i++}`);
    params.push('%"fee_pending":true%');
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const run = ex(client);
  const { rows: c } = await run(
    `SELECT COUNT(*)::int AS total
       FROM ${t(brand, "sales_orders")} so
       LEFT JOIN shared.contacts c ON c.contact_id = so.contact_id
       ${w}`,
    params,
  );
  const { rows } = await run(
    `SELECT so.*, c.display_name AS contact_name,
            lk.line_kinds,
            li.line_items,
            inv.invoice_id, inv.invoice_number, inv.status AS invoice_status
       FROM ${t(brand, "sales_orders")} so
       LEFT JOIN shared.contacts c ON c.contact_id = so.contact_id
       -- The order's invoice, for the list's deep-link column. An order carries
       -- at most one live invoice; take the newest if history left more.
       LEFT JOIN LATERAL (
         SELECT i2.invoice_id, i2.invoice_number, i2.status
           FROM ${t(brand, "invoices")} i2
          WHERE i2.order_id = so.order_id
          ORDER BY i2.created_at DESC
          LIMIT 1
       ) inv ON true
       LEFT JOIN LATERAL (
         SELECT array_agg(DISTINCT sol.line_kind) AS line_kinds
           FROM ${t(brand, "sales_order_lines")} sol
          WHERE sol.order_id = so.order_id
       ) lk ON true
       LEFT JOIN LATERAL (
         SELECT json_agg(
                  json_build_object(
                    'name', sol.product_name_snapshot,
                    'variant', sol.variant_label_snapshot,
                    'quantity', sol.quantity,
                    'kind', sol.line_kind
                  ) ORDER BY sol.display_order
                ) AS line_items
           FROM ${t(brand, "sales_order_lines")} sol
          WHERE sol.order_id = so.order_id
       ) li ON true
       ${w} ORDER BY ${filters.is_preorder ? "so.preorder_ready_by ASC NULLS LAST, " : ""}so.created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, page_size, offset],
  );
  return {
    data: rows,
    meta: {
      page,
      page_size,
      total: c[0].total,
      has_more: offset + rows.length < c[0].total,
    },
  };
}
/**
 * Collections headline (Sales → Orders): how much live money is outstanding,
 * split the way the collection queue is split — part-paid debtors, ₦0-paid
 * orders that are still receivables (the WhatsApp/staff-negotiated slow lane),
 * and the balances that are NOT collectable because their order is dead.
 *
 * The last pair is the reconciliation the production audit needed: the raw
 * `balance_due_ngn > 0` total over the whole table (46 rows / ₦25,512,175 in
 * the audited snapshot) is dominated by cancelled ₦0-paid history
 * (43 rows / ₦23,774,175), which is not a receivable. Those rows keep their
 * totals — nothing here writes — they are simply reported separately so the
 * live queue (3 orders / ₦1,738,000) can never be confused with them.
 *
 * Money columns only, never the lifecycle status: a part-paid order can be
 * assigned / order_ready / dispatched / completed and still owe us.
 *
 * @returns {Promise<{
 *   outstanding_orders: number, outstanding_balance_ngn: string,
 *   partially_paid_orders: number, partially_paid_balance_ngn: string,
 *   unpaid_orders: number, unpaid_balance_ngn: string,
 *   excluded_orders: number, excluded_balance_ngn: string,
 *   raw_balance_orders: number, raw_balance_ngn: string }>}
 */
async function collectionsSummary({ client, brand }) {
  const { rows } = await ex(client)(
    `WITH s AS (
       SELECT so.balance_due_ngn,
              so.amount_paid_ngn,
              -- Live = still collectable. Dead/limbo orders (draft, cancel
              -- requested, cancelled, refunded, failed) keep their balances on
              -- the row but leave the collection queue.
              (so.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL}) AS is_live
         FROM ${t(brand, "sales_orders")} so
     )
     SELECT
       count(*) FILTER (WHERE is_live AND balance_due_ngn > 0)::int
         AS outstanding_orders,
       COALESCE(SUM(balance_due_ngn) FILTER (WHERE is_live AND balance_due_ngn > 0),0)::text
         AS outstanding_balance_ngn,
       count(*) FILTER (WHERE is_live AND balance_due_ngn > 0 AND amount_paid_ngn > 0)::int
         AS partially_paid_orders,
       COALESCE(SUM(balance_due_ngn) FILTER (WHERE is_live AND balance_due_ngn > 0 AND amount_paid_ngn > 0),0)::text
         AS partially_paid_balance_ngn,
       count(*) FILTER (WHERE is_live AND balance_due_ngn > 0 AND COALESCE(amount_paid_ngn,0) = 0)::int
         AS unpaid_orders,
       COALESCE(SUM(balance_due_ngn) FILTER (WHERE is_live AND balance_due_ngn > 0 AND COALESCE(amount_paid_ngn,0) = 0),0)::text
         AS unpaid_balance_ngn,
       count(*) FILTER (WHERE NOT is_live AND balance_due_ngn > 0)::int
         AS excluded_orders,
       COALESCE(SUM(balance_due_ngn) FILTER (WHERE NOT is_live AND balance_due_ngn > 0),0)::text
         AS excluded_balance_ngn,
       count(*) FILTER (WHERE balance_due_ngn > 0)::int
         AS raw_balance_orders,
       COALESCE(SUM(balance_due_ngn) FILTER (WHERE balance_due_ngn > 0),0)::text
         AS raw_balance_ngn
       FROM s`,
  );
  return rows[0];
}

async function setStatus({ client, brand, id, status }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")} SET status = $2 WHERE order_id = $1 RETURNING *`,
    [id, status],
  );
  return rows[0] || null;
}

/**
 * Stamp the coupon a code was applied under. Written at checkout by
 * createOrder; written again by order-coupon.service when a code is applied to
 * an order that was already placed. The column is denormalised — the amount and
 * the redemption live in sales_order_discounts and shared.coupon_redemptions —
 * but retention's settlement subscriber reads it, so it has to be set either
 * way the coupon arrived.
 */
async function setCouponCode({ client, brand, id, coupon_code }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET coupon_code = $2, updated_at = now()
      WHERE order_id = $1
      RETURNING *`,
    [id, coupon_code],
  );
  return rows[0] || null;
}

/**
 * Guarded lifecycle advance: set the order to `to` ONLY when it is currently in
 * one of `from`. Used by the fulfilment triggers (stylist assign → assigned, QC
 * pass → order_ready, delivery dispatch → dispatched, delivered → completed) so
 * an out-of-order or duplicate event can never rewind an order that a human (or
 * a later stage) has already moved on. Returns the updated row, or null when the
 * guard didn't match (already past that state / cancelled) — callers treat null
 * as "nothing to do".
 */
async function advanceStatus({ client, brand, id, to, from }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET status = $2
      WHERE order_id = $1 AND status = ANY($3::text[])
      RETURNING *`,
    [id, to, from],
  );
  return rows[0] || null;
}

/**
 * Deposit-triggered (V2.2 §6.2): stamp the moment accumulated payments first
 * crossed the required deposit. The status stays 'partially_paid' (the balance
 * is still outstanding) — production is unlocked via the order.deposit_met
 * event, not a status change. (The payment DB trigger also stamps
 * deposit_met_at; this is the idempotent app-side backstop.)
 */
async function markDepositMet({ client, brand, id }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET deposit_met_at = now()
      WHERE order_id = $1 AND deposit_met_at IS NULL
      RETURNING *`,
    [id],
  );
  return rows[0] || null;
}

/**
 * Instalment orders eligible for auto-cancel (Flexi Pay D9/D11): the buyer
 * explicitly chose the plan AND committed money, but no payment has arrived
 * within the abandonment window. ₦0-paid orders are NOT layaways — they are
 * abandoned checkouts, handled by the (much faster) abandoned-checkout sweep.
 * `days` comes from business_config.installment_settings.
 */
async function listAbandonableLayaway({ brand, days }) {
  // "No payment for the window": measure from the latest payment if any,
  // otherwise from order creation.
  const { rows } = await query(
    `SELECT so.order_id, so.order_number, so.contact_id,
            so.total_ngn, so.amount_paid_ngn
       FROM ${t(brand, "sales_orders")} so
      WHERE so.payment_plan = 'instalment'
        AND so.status = 'pending_payment'
        AND so.amount_paid_ngn > 0
        AND COALESCE(
              (SELECT max(p.captured_at)
                 FROM ${t(brand, "sales_order_payments")} p
                WHERE p.order_id = so.order_id),
              so.created_at
            ) < now() - ($1 || ' days')::interval`,
    [String(days)],
  );
  return rows;
}

/**
 * Instalment orders due a balance reminder (Flexi Pay D11): the buyer chose
 * the plan AND has paid something. Commitment = choice + money — an abandoned
 * checkout (₦0 paid) can never receive a "You've paid ₦0.00" message again.
 */
async function listLayawayDueForReminder({ brand, cadenceDays }) {
  const { rows } = await query(
    `SELECT order_id, order_number, contact_id, total_ngn, amount_paid_ngn,
            balance_due_ngn, public_tracking_token
       FROM ${t(brand, "sales_orders")}
      WHERE payment_plan = 'instalment'
        AND status = 'pending_payment'
        AND amount_paid_ngn > 0
        AND amount_paid_ngn < total_ngn
        AND (
          last_reminder_sent_at IS NULL
          OR last_reminder_sent_at < now() - ($1 || ' days')::interval
        )`,
    [String(cadenceDays)],
  );
  return rows;
}

async function markReminderSent({ brand, id }) {
  await query(
    `UPDATE ${t(brand, "sales_orders")}
        SET last_reminder_sent_at = now()
      WHERE order_id = $1`,
    [id],
  );
}
/**
 * Atomically CLAIM a layaway reminder send (H-6). Stamps last_reminder_sent_at
 * only if the order is still due (re-checking the cadence inside the UPDATE),
 * and RETURNs the row only to the winner. Concurrent sweep runs therefore send
 * at most one reminder per cadence window — closing the SELECT-then-UPDATE race.
 */
async function claimReminderSend({ brand, id, cadenceDays }) {
  const { rows } = await query(
    `UPDATE ${t(brand, "sales_orders")}
        SET last_reminder_sent_at = now()
      WHERE order_id = $1
        AND payment_plan = 'instalment'
        AND status = 'pending_payment'
        AND amount_paid_ngn > 0
        AND amount_paid_ngn < total_ngn
        AND (
          last_reminder_sent_at IS NULL
          OR last_reminder_sent_at < now() - ($2 || ' days')::interval
        )
      RETURNING order_id`,
    [id, String(cadenceDays)],
  );
  return rows.length > 0;
}

// ── Abandoned checkouts (Flexi Pay D10) ──────────────────
// A pending order with ₦0 paid is an abandoned checkout, whatever plan the
// buyer clicked: one friendly nudge, then expiry. Windows come from
// business_config.installment_settings. The fast (hours) lane applies only
// to buyer-self-serve channels — a staff-negotiated order (WhatsApp DM,
// walk-in pay-link) may legitimately take days, so those expire on the slow
// (days) lane instead.
const SELF_SERVE_CHANNELS = ["storefront", "sales_campaign", "public_form"];

/**
 * Self-serve abandoned checkouts due their one-time "complete your order"
 * nudge: ₦0 paid, older than the nudge window, younger than expiry, never
 * nudged (last_reminder_sent_at doubles as the nudge stamp — these orders
 * are excluded from instalment reminders by the amount_paid_ngn > 0
 * predicate, so the column cannot double-fire).
 */
async function listAbandonedCheckoutsForNudge({
  brand,
  nudgeHours,
  expiryHours,
}) {
  const { rows } = await query(
    `SELECT order_id, order_number, contact_id, total_ngn,
            public_tracking_token
       FROM ${t(brand, "sales_orders")}
      WHERE status = 'pending_payment'
        AND amount_paid_ngn = 0
        AND sales_channel = ANY($3)
        AND last_reminder_sent_at IS NULL
        AND created_at < now() - ($1 || ' hours')::interval
        AND created_at > now() - ($2 || ' hours')::interval`,
    [String(nudgeHours), String(expiryHours), SELF_SERVE_CHANNELS],
  );
  return rows;
}

/** Atomically claim the nudge (same race-closing pattern as reminders). */
async function claimAbandonedNudge({ brand, id }) {
  const { rows } = await query(
    `UPDATE ${t(brand, "sales_orders")}
        SET last_reminder_sent_at = now()
      WHERE order_id = $1
        AND status = 'pending_payment'
        AND amount_paid_ngn = 0
        AND last_reminder_sent_at IS NULL
      RETURNING order_id`,
    [id],
  );
  return rows.length > 0;
}

/**
 * ₦0-paid pending orders past their expiry window → auto-cancel + release
 * stock. Self-serve channels expire after `expiryHours`; every other channel
 * (staff-negotiated) expires on the slow lane after `staleDays`.
 */
async function listExpiredAbandonedCheckouts({
  brand,
  expiryHours,
  staleDays,
}) {
  const { rows } = await query(
    `SELECT order_id, order_number
       FROM ${t(brand, "sales_orders")}
      WHERE status = 'pending_payment'
        AND amount_paid_ngn = 0
        AND (
          (sales_channel = ANY($3) AND created_at < now() - ($1 || ' hours')::interval)
          OR
          (NOT (sales_channel = ANY($3)) AND created_at < now() - ($2 || ' days')::interval)
        )`,
    [String(expiryHours), String(staleDays), SELF_SERVE_CHANNELS],
  );
  return rows;
}

/**
 * Merge a JSON patch into sales_orders.internal_notes (TEXT holding JSON —
 * the same convention the public checkout writes). Non-JSON legacy content is
 * preserved under `_text`.
 */
async function mergeInternalNotes({ client, brand, id, patch }) {
  const { rows } = await ex(client)(
    `SELECT internal_notes FROM ${t(brand, "sales_orders")} WHERE order_id = $1`,
    [id],
  );
  if (!rows[0]) return;
  let obj = {};
  const raw = rows[0].internal_notes;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        obj = parsed;
      else obj = { _text: raw };
    } catch {
      obj = { _text: raw };
    }
  }
  Object.assign(obj, patch);
  await ex(client)(
    `UPDATE ${t(brand, "sales_orders")} SET internal_notes = $2 WHERE order_id = $1`,
    [id, JSON.stringify(obj)],
  );
}
const HEADER_COLS = [
  "order_type",
  "shipping_fee_ngn",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "specific_instructions",
];
async function updateOrderHeader({ client, brand, id, patch }) {
  const f = [],
    p = [];
  let i = 1;
  for (const c of HEADER_COLS) {
    if (patch[c] === undefined) continue;
    f.push(`${c} = $${i++}`);
    p.push(patch[c]);
  }
  if (!f.length) {
    const { rows } = await ex(client)(
      `SELECT * FROM ${t(brand, "sales_orders")} WHERE order_id = $1`,
      [id],
    );
    return rows[0] || null;
  }
  p.push(id);
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")} SET ${f.join(",")} WHERE order_id = $${i} RETURNING *`,
    p,
  );
  return rows[0] || null;
}
async function listDiscounts({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "sales_order_discounts")} WHERE order_id = $1 ORDER BY applied_at`,
    [order_id],
  );
  return rows;
}
/**
 * Insert a payment row. Idempotent (P1-2): a re-delivered webhook (same
 * provider+provider_reference) or a retried client request (same
 * order_id+client_idempotency_key) resolves to the existing row — via
 * ON CONFLICT DO NOTHING against the unique indexes — instead of inserting a
 * duplicate. Returned row carries `_alreadyExisted` so the caller can skip
 * side effects (fee/FX journals, paid-state transition) that already ran.
 */
async function addPayment({ client, brand, payment }) {
  const { f, ph, p } = ins(PAY, payment);
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "sales_order_payments")} (${f.join(",")}) VALUES (${ph.join(",")})
     ON CONFLICT DO NOTHING RETURNING *`,
    p,
  );
  if (rows[0]) return { ...rows[0], _alreadyExisted: false };
  const existing = await findExistingPayment({ client, brand, payment });
  if (existing) return { ...existing, _alreadyExisted: true };
  throw new Error(
    "addPayment: insert conflicted but no existing row was found",
  );
}
async function findExistingPayment({ client, brand, payment }) {
  if (payment.provider && payment.provider_reference) {
    const { rows } = await ex(client)(
      `SELECT * FROM ${t(brand, "sales_order_payments")}
        WHERE provider = $1 AND provider_reference = $2 LIMIT 1`,
      [payment.provider, payment.provider_reference],
    );
    if (rows[0]) return rows[0];
  }
  if (payment.order_id && payment.client_idempotency_key) {
    const { rows } = await ex(client)(
      `SELECT * FROM ${t(brand, "sales_order_payments")}
        WHERE order_id = $1 AND client_idempotency_key = $2 LIMIT 1`,
      [payment.order_id, payment.client_idempotency_key],
    );
    if (rows[0]) return rows[0];
  }
  return null;
}
/**
 * Payments ledger for one order, each row naming the staff member who took the
 * money. `recorded_by` is only a UUID on the row; a staff member's display name
 * lives on the contact behind their staff profile, so resolve it here (email is
 * the fallback for users without a profile, NULL for gateway-captured payments
 * that no human recorded).
 *
 * `proof_count` is how many proof-of-payment files (bank slip, transfer
 * screenshot, PDF receipt) are filed against the payment, so the ledger can
 * show the evidence badge without a request per row.
 */
async function listPayments({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT p.*, COALESCE(rc.display_name, ru.email) AS recorded_by_name,
            (SELECT count(*) FROM shared.documents d
              WHERE d.reference_type = 'sales_order_payment'
                AND d.reference_id = p.payment_id
                AND d.business = $2
                AND d.is_deleted = false)::int AS proof_count
       FROM ${t(brand, "sales_order_payments")} p
       LEFT JOIN shared.users ru ON ru.user_id = p.recorded_by
       LEFT JOIN shared.staff_profiles rsp ON rsp.profile_id = ru.staff_profile_id
       LEFT JOIN shared.contacts rc ON rc.contact_id = rsp.contact_id
      WHERE p.order_id = $1
      ORDER BY p.recorded_at`,
    [order_id, brand],
  );
  return rows;
}
/**
 * Idempotency check (H-4): has a gateway payment with this provider_reference
 * already been recorded on this order? Used by the webhook confirm handler so a
 * re-delivered charge.success never double-records the payment.
 */
/**
 * Candidate orders for matching an unattributed POS/terminal payment
 * (Fallback 1): open orders whose outstanding balance equals the paid
 * amount, optionally within a time window around the payment. Newest
 * first; capped. Suggests matches to staff — never auto-applies.
 *
 * Not filtered by sales_channel: Quick Sale (which replaced the old POS
 * module) never tags an order with the legacy 'pos' channel value, and a
 * terminal payment can just as well settle the balance on an order placed
 * through any channel (e.g. a WhatsApp order picked up and paid in person).
 */
async function findReconcilablePosOrders({
  client,
  brand,
  amount_ngn,
  paid_currency = null,
  paid_amount = null,
  since = null,
  until = null,
  limit = 20,
}) {
  if (paid_currency && paid_amount !== null && paid_amount !== undefined) {
    // A foreign (USD) payment: orders locked to that currency whose balance,
    // at their own locked rate, is within one unit of what was paid (older
    // orders carry a whole-dollar ceil total).
    const { rows } = await ex(client)(
      `SELECT order_id, order_number, status, total_ngn, amount_paid_ngn,
              balance_due_ngn, display_currency, display_total, fx_rate_used,
              created_at
         FROM ${t(brand, "sales_orders")}
        WHERE display_currency = $1
          AND fx_rate_used > 0 AND fx_rate_used <> 1
          AND balance_due_ngn > 0
          AND ABS(balance_due_ngn - $2::numeric * fx_rate_used) < fx_rate_used
          AND status NOT IN ('cancelled','refunded','voided')
          AND ($3::timestamptz IS NULL OR created_at >= $3)
          AND ($4::timestamptz IS NULL OR created_at <= $4)
        ORDER BY created_at DESC
        LIMIT $5`,
      [String(paid_currency).toUpperCase(), paid_amount, since, until, limit],
    );
    return rows;
  }
  const { rows } = await ex(client)(
    `SELECT order_id, order_number, status, total_ngn, amount_paid_ngn,
            balance_due_ngn, created_at
       FROM ${t(brand, "sales_orders")}
      WHERE balance_due_ngn = $1
        AND balance_due_ngn > 0
        AND status NOT IN ('cancelled','refunded','voided')
        AND ($2::timestamptz IS NULL OR created_at >= $2)
        AND ($3::timestamptz IS NULL OR created_at <= $3)
      ORDER BY created_at DESC
      LIMIT $4`,
    [amount_ngn, since, until, limit],
  );
  return rows;
}
/**
 * Payments that may be the SAME money a staff member is about to record by
 * hand — so the Record Payment form can warn ("already on FLH-SO-0437 —
 * ₦1,400,000, 8 Dec") instead of silently skipping or double-counting.
 *
 *   • reference      — any payment, any order, any provider, whose bank
 *                      reference or gateway reference is this text (case and
 *                      surrounding spaces ignored). Catches both a reused bank
 *                      reference and a Nomba transfer already matched to an
 *                      order being recorded again by hand.
 *   • payment_ids    — payments whose proof screenshot is the identical file.
 *   • same-day check — only when there is NO reference: another manual payment
 *                      of the same amount from the same bank, today (Lagos).
 *
 * Read-only. Returns at most `limit` rows, newest first, each naming its order.
 */
async function findPossibleDuplicatePayments({
  client,
  brand,
  reference = null,
  payment_ids = [],
  amount_ngn = null,
  bank_name = null,
  limit = 5,
}) {
  const ref = reference ? String(reference).trim() : "";
  const bank = bank_name ? String(bank_name).trim() : "";
  const conds = [];
  const params = [];
  if (ref) {
    params.push(ref);
    const n = params.length;
    conds.push(
      `(lower(btrim(p.manual_bank_transaction_id)) = lower($${n})
        OR lower(btrim(p.provider_reference)) = lower($${n}))`,
    );
  }
  if (payment_ids.length) {
    params.push(payment_ids);
    conds.push(`p.payment_id = ANY($${params.length}::uuid[])`);
  }
  if (!ref && amount_ngn !== null && bank) {
    params.push(String(amount_ngn), bank);
    const a = params.length - 1;
    const b = params.length;
    conds.push(
      `(p.provider = 'manual'
        AND p.amount_ngn = $${a}::numeric
        AND lower(btrim(p.manual_bank_name)) = lower($${b})
        AND (p.recorded_at AT TIME ZONE 'Africa/Lagos')::date
            = (now() AT TIME ZONE 'Africa/Lagos')::date)`,
    );
  }
  if (!conds.length) return [];
  params.push(limit);
  const { rows } = await ex(client)(
    `SELECT p.payment_id, p.payment_number, p.provider, p.provider_reference,
            p.amount_ngn, p.recorded_at, p.manual_bank_transaction_id,
            p.manual_bank_name,
            o.order_id, o.order_number
       FROM ${t(brand, "sales_order_payments")} p
       JOIN ${t(brand, "sales_orders")} o ON o.order_id = p.order_id
      WHERE ${conds.join(" OR ")}
      ORDER BY p.recorded_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

async function paymentExistsByProviderRef({
  client,
  brand,
  order_id,
  provider_reference,
}) {
  if (!provider_reference) return false;
  const { rows } = await ex(client)(
    `SELECT 1 FROM ${t(brand, "sales_order_payments")}
      WHERE order_id = $1 AND provider_reference = $2 LIMIT 1`,
    [order_id, provider_reference],
  );
  return rows.length > 0;
}

/**
 * Remember what a gateway checkout asked for (shared.gateway_checkouts, 000395)
 * so the payment webhook can credit exactly that — never a gateway charge the
 * customer paid on top. Idempotent on the reference.
 */
async function recordGatewayCheckout({
  client,
  reference,
  provider,
  brand,
  order_id = null,
  quotation_id = null,
  amount_ngn,
  currency = "NGN",
  charge_amount = null,
}) {
  await ex(client)(
    `INSERT INTO shared.gateway_checkouts
       (reference, provider, business, order_id, quotation_id,
        amount_ngn, currency, charge_amount)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (reference) DO NOTHING`,
    [
      reference,
      provider,
      brand,
      order_id,
      quotation_id,
      amount_ngn,
      currency,
      charge_amount,
    ],
  );
}

/** The checkout a gateway reference was opened for, or null. */
async function findGatewayCheckout({ client, reference }) {
  if (!reference) return null;
  const { rows } = await ex(client)(
    `SELECT reference, provider, business, order_id, quotation_id,
            amount_ngn, currency, charge_amount
       FROM shared.gateway_checkouts
      WHERE reference = $1`,
    [reference],
  );
  return rows[0] || null;
}

/**
 * Nomba ledger sweep: has any of this ledger row's references already been
 * recorded as a payment? Two routes to a match:
 *   • directly — the payment's provider_reference is one of the refs (terminal
 *     taps and transfers carry transactionId / merchantTxRef / rrn);
 *   • through the webhook log — an online checkout is stored under OUR
 *     orderReference ('nomba-PXG-SO-…'), while the ledger names Nomba's own
 *     transactionId. The Nomba webhook we received carries both, so a recent
 *     delivery bridges the two. Without this every settled online checkout
 *     looked "unmatched" to the sweep.
 * The webhook window is bounded (the sweep looks back minutes, not days) so
 * the bridge rides the (source, received_at) index.
 */
async function paymentExistsForNombaLedgerRefs({ client, brand, refs }) {
  const list = [...new Set((refs || []).filter(Boolean).map(String))];
  if (!list.length) return false;
  const { rows } = await ex(client)(
    `SELECT 1 FROM ${t(brand, "sales_order_payments")} p
      WHERE p.provider_reference = ANY($1::text[])
         OR p.provider_reference IN (
              SELECT w.payload->'data'->'order'->>'orderReference'
                FROM shared.webhook_log w
               WHERE w.source = 'nomba'
                 AND w.received_at > now() - interval '3 days'
                 AND (w.payload->'data'->'transaction'->>'transactionId' = ANY($1::text[])
                      OR w.payload->'data'->'transaction'->>'sessionId' = ANY($1::text[]))
            )
      LIMIT 1`,
    [list],
  );
  return rows.length > 0;
}

// ── Quotations (+ lines) ─────────────────────────────────
const QUOTE_COLS = [
  "quotation_number",
  "deal_id",
  "contact_id",
  "status",
  "subtotal_ngn",
  "discount_amount_ngn",
  "tax_amount_ngn",
  "shipping_fee_ngn",
  "total_ngn",
  "valid_until",
  "payment_terms",
  "notes",
  "internal_notes",
  "delivery_type",
  "coupon_code",
];
const QLINE_COLS = [
  "quotation_id",
  "product_id",
  "variant_id",
  "product_name_snapshot",
  "variant_label_snapshot",
  "sku_snapshot",
  "quantity",
  "unit_price_ngn",
  "line_discount_ngn",
  "tax_rate",
  "line_total_ngn",
  "display_order",
  "notes",
];
async function createQuotation({ client, brand, quote, user_id }) {
  const { f, ph, p } = ins(QUOTE_COLS, quote, { created_by: user_id });
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "quotations")} (${f.join(",")}) VALUES (${ph.join(",")}) RETURNING *`,
    p,
  );
  return rows[0];
}
async function insertQuotationLine({ client, brand, line }) {
  const { f, ph, p } = ins(QLINE_COLS, line);
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "quotation_lines")} (${f.join(",")}) VALUES (${ph.join(",")}) RETURNING *`,
    p,
  );
  return rows[0];
}
async function findQuotationById({ client, brand, id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "quotations")} WHERE quotation_id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const { rows: lines } = await ex(client)(
    `SELECT * FROM ${t(brand, "quotation_lines")} WHERE quotation_id = $1 ORDER BY display_order`,
    [id],
  );
  return { ...rows[0], lines };
}
/**
 * Mint (or return) the quotation's public pay token — the `/quote/:token` link
 * a customer opens to pay a quote without logging in. Mirrors
 * ensurePublicTrackingToken on the order side: the column has no default, so
 * the token is created on first need and then fixed forever. Idempotent —
 * COALESCE only fills a NULL, and the row lock serialises concurrent callers,
 * so re-sending a quote never invalidates the link already in the customer's
 * inbox.
 */
async function ensureQuotationPayToken({ client, brand, id }) {
  if (!id) return null;
  const token = require("crypto").randomBytes(18).toString("base64url");
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "quotations")}
        SET public_pay_token = COALESCE(public_pay_token, $2)
      WHERE quotation_id = $1
      RETURNING public_pay_token`,
    [id, token],
  );
  return rows[0] ? rows[0].public_pay_token : null;
}
/**
 * Resolve a quotation by its public pay token. Header only — the pay page's
 * preview needs totals and status, not the full line set.
 */
async function findQuotationByPayToken({ client, brand, token }) {
  if (!token) return null;
  const { rows } = await ex(client)(
    `SELECT quotation_id, quotation_number, status, contact_id, total_ngn,
            valid_until, display_currency, fx_rate_used, payment_terms,
            converted_sales_order_id
       FROM ${t(brand, "quotations")}
      WHERE public_pay_token = $1 LIMIT 1`,
    [token],
  );
  return rows[0] || null;
}
/**
 * Resolve a quotation by its human number ('PXG-QUO-0001').
 *
 * Nomba's checkout API accepts no metadata — only an `orderReference` — so a
 * quote paid through Nomba comes back as `nomba-PXG-QUO-0001-<ts>` and the
 * webhook has nothing but that string to identify the document. This is the
 * quote-side twin of findByOrderNumber, which serves the same purpose for
 * orders.
 */
async function findQuotationByNumber({ client, brand, quotation_number }) {
  if (!quotation_number) return null;
  const { rows } = await ex(client)(
    `SELECT quotation_id, quotation_number, status, total_ngn,
            converted_sales_order_id
       FROM ${t(brand, "quotations")}
      WHERE quotation_number = $1 LIMIT 1`,
    [quotation_number],
  );
  return rows[0] || null;
}
async function listQuotations({
  client,
  brand,
  filters = {},
  page = 1,
  page_size = 25,
  offset = 0,
}) {
  const where = [];
  const params = [];
  let i = 1;
  if (filters.status) {
    where.push(`status = $${i++}`);
    params.push(filters.status);
  }
  if (filters.contact_id) {
    where.push(`contact_id = $${i++}`);
    params.push(filters.contact_id);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const run = ex(client);
  const { rows: c } = await run(
    `SELECT COUNT(*)::int AS total FROM ${t(brand, "quotations")} ${w}`,
    params,
  );
  const { rows } = await run(
    `SELECT * FROM ${t(brand, "quotations")} ${w} ORDER BY created_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, page_size, offset],
  );
  return {
    data: rows,
    meta: {
      page,
      page_size,
      total: c[0].total,
      has_more: offset + rows.length < c[0].total,
    },
  };
}
async function setQuotationStatus({ client, brand, id, status, extra = {} }) {
  const sets = ["status = $2"];
  const params = [id, status];
  let i = 3;
  for (const [col, val] of Object.entries(extra)) {
    sets.push(`${col} = $${i++}`);
    params.push(val);
  }
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "quotations")} SET ${sets.join(", ")} WHERE quotation_id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}

// ── Cancellation requests ────────────────────────────────
async function createCancellation({ client, brand, row }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "cancellation_requests")}
       (request_number, order_id, requested_by_contact_id, requested_by_user_id, reason, reason_category,
        within_free_window, order_total_ngn, is_custom_order, applicable_fee_pct, fee_amount_ngn, refund_amount_ngn)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [
      row.request_number,
      row.order_id,
      row.requested_by_contact_id || null,
      row.requested_by_user_id || null,
      row.reason,
      row.reason_category || null,
      row.within_free_window,
      row.order_total_ngn,
      row.is_custom_order,
      row.applicable_fee_pct,
      row.fee_amount_ngn,
      row.refund_amount_ngn,
    ],
  );
  return rows[0];
}
async function findCancellationById({ client, brand, id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "cancellation_requests")} WHERE request_id = $1`,
    [id],
  );
  return rows[0] || null;
}
async function listCancellations({
  client,
  brand,
  filters = {},
  page = 1,
  page_size = 25,
  offset = 0,
}) {
  const where = [];
  const params = [];
  let i = 1;
  if (filters.status) {
    where.push(`status = $${i++}`);
    params.push(filters.status);
  }
  if (filters.order_id) {
    where.push(`order_id = $${i++}`);
    params.push(filters.order_id);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const run = ex(client);
  const { rows: c } = await run(
    `SELECT COUNT(*)::int AS total FROM ${t(brand, "cancellation_requests")} ${w}`,
    params,
  );
  const { rows } = await run(
    `SELECT * FROM ${t(brand, "cancellation_requests")} ${w} ORDER BY requested_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, page_size, offset],
  );
  return {
    data: rows,
    meta: {
      page,
      page_size,
      total: c[0].total,
      has_more: offset + rows.length < c[0].total,
    },
  };
}
async function setCancellationStatus({
  client,
  brand,
  id,
  status,
  reviewer,
  notes,
}) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "cancellation_requests")}
        SET status = $2, reviewed_by = $3, reviewed_at = now(), review_notes = $4,
            refund_executed_at = CASE WHEN $2 = 'refunded' THEN now() ELSE refund_executed_at END
      WHERE request_id = $1 RETURNING *`,
    [id, status, reviewer || null, notes || null],
  );
  return rows[0] || null;
}

/**
 * Sum the discount rows whose source is attributable to the campaign itself
 * ('campaign' = resolveDiscount share, 'quantity_rule' = deal ladder).
 * Used by markPaid's recordUsage call so coupon/points/bundle discounts are
 * not counted as campaign savings in analytics.
 */
async function sumCampaignDiscount({ client, brand, order_id, campaign_id }) {
  const { rows } = await ex(client)(
    `SELECT COALESCE(SUM(amount_ngn::numeric), 0) AS total
       FROM ${t(brand, "sales_order_discounts")}
      WHERE order_id            = $1
        AND sales_campaign_id   = $2
        AND source IN ('campaign', 'quantity_rule')`,
    [order_id, campaign_id],
  );
  return rows[0].total;
}

/** True when the contact has at least one paid order for this brand. */
async function hasPaidOrder({ client, brand, contact_id }) {
  if (!contact_id) return false;
  const { rows } = await ex(client)(
    `SELECT 1 FROM ${t(brand, "sales_orders")}
      WHERE contact_id = $1 AND status = 'paid'
      LIMIT 1`,
    [contact_id],
  );
  return rows.length > 0;
}

/**
 * Near-duplicate check: existing pending_payment orders for this
 * contact + campaign created in the last `minutes` minutes.
 * Used by public checkout to surface a warning instead of silently
 * creating another order for what might be the same intent.
 */
async function findNearDuplicates({ brand, contact_id, campaign_id, minutes }) {
  const { rows } = await query(
    `SELECT order_id, order_number, total_ngn, created_at
       FROM ${t(brand, "sales_orders")}
      WHERE contact_id        = $1
        AND sales_campaign_id = $2
        AND status            = 'pending_payment'
        AND created_at       >= now() - ($3 || ' minutes')::interval
      ORDER BY created_at DESC`,
    [contact_id, campaign_id, String(Number(minutes) || 15)],
  );
  return rows;
}

/**
 * Pending-payment "twins" of an order that was just paid: same contact, same
 * total, an identical line signature (variant × quantity), created within
 * `hours`. The near-duplicate guard above blocks an accidental second checkout,
 * but when a buyer's first payment genuinely fails and they retry as a fresh
 * order (new session → new idempotency key, possibly past the 15-min window),
 * the abandoned first order is left in pending_payment and keeps drawing dunning
 * reminders. The order.paid duplicate-resolver uses this to find and cancel that
 * orphan. Matching exact total + line signature on the same contact makes a
 * false match against a genuinely different pending order effectively
 * impossible.
 */
async function findPendingTwins({
  client,
  brand,
  paid_order_id,
  contact_id,
  total_ngn,
  hours,
}) {
  const { rows } = await ex(client)(
    `WITH target AS (
       SELECT string_agg(
                COALESCE(variant_id::text, '_') || 'x' || quantity, ','
                ORDER BY variant_id, quantity) AS sig
         FROM ${t(brand, "sales_order_lines")}
        WHERE order_id = $1
     )
     SELECT so.order_id, so.order_number
       FROM ${t(brand, "sales_orders")} so
       JOIN LATERAL (
         SELECT string_agg(
                  COALESCE(l.variant_id::text, '_') || 'x' || l.quantity, ','
                  ORDER BY l.variant_id, l.quantity) AS sig
           FROM ${t(brand, "sales_order_lines")} l
          WHERE l.order_id = so.order_id
       ) cand ON true
      WHERE so.contact_id  = $2
        AND so.status      = 'pending_payment'
        AND so.total_ngn   = $3
        AND so.order_id   <> $1
        AND so.created_at >= now() - make_interval(hours => $4)
        AND cand.sig IS NOT DISTINCT FROM (SELECT sig FROM target)
      ORDER BY so.created_at ASC`,
    [paid_order_id, contact_id, total_ngn, Number(hours) || 24],
  );
  return rows;
}

/**
 * The status an order sat in immediately before it was cancelled, read from the
 * state-history trail so a restore returns it exactly where it was rather than
 * guessing. NULL when the order has no recorded cancellation transition (legacy
 * rows) — callers fall back to their own default.
 */
async function statusBeforeCancellation({ client, brand, id }) {
  const { rows } = await ex(client)(
    `SELECT from_status
       FROM ${t(brand, "sales_order_state_history")}
      WHERE order_id = $1 AND to_status = 'cancelled' AND from_status IS NOT NULL
      ORDER BY changed_at DESC
      LIMIT 1`,
    [id],
  );
  return rows[0] ? rows[0].from_status : null;
}

/** Undo the cancellation stamp when an order is restored from the archive. */
async function clearCancellation({ client, brand, id }) {
  await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET cancelled_at = NULL, cancellation_reason = NULL, abandonment_reason = NULL
      WHERE order_id = $1`,
    [id],
  );
}

/**
 * Stamp why/when an order was cancelled. Used by the auto-cancel paths so the
 * order list/detail can show that the system retired the order (rather than it
 * silently vanishing).
 *
 * The reason goes to sales_orders.cancellation_reason — the §6.4 cancellation
 * column that sits beside cancelled_at and is the one the Orders archive and
 * the order detail read. It was previously written to abandonment_reason (the
 * layaway-abandonment column, which nothing reads), so every system cancel
 * looked reasonless in the UI; migration 000383 backfills the historical rows.
 *
 * Called on every cancellation, reason or not, because cancelled_at has no
 * trigger behind it — a manual cancel used to leave it NULL and the archive
 * then showed the order's creation date as its cancellation date. A null
 * reason only stamps the date; it never clears a reason already recorded.
 */
async function setCancellationReason({ client, brand, id, reason = null }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET cancellation_reason = COALESCE($2, cancellation_reason),
            cancelled_at        = COALESCE(cancelled_at, now())
      WHERE order_id = $1
      RETURNING *`,
    [id, reason],
  );
  return rows[0] || null;
}

// ── Reporting / export ───────────────────────────────────
// Period-scoped reads for the Sales Report export. The period filter uses
// COALESCE(placed_at, created_at) — the same business-date basis the dashboard
// KPIs use — so the export reconciles with the on-screen tiles. All three
// queries share the same predicate so Orders / Items / Payments stay in lockstep.
function reportWhere(filters, startIndex = 1) {
  const where = [];
  const params = [];
  let i = startIndex;
  if (filters.from) {
    where.push(`COALESCE(so.placed_at, so.created_at) >= $${i++}`);
    params.push(filters.from);
  }
  if (filters.to) {
    where.push(`COALESCE(so.placed_at, so.created_at) <= $${i++}`);
    params.push(filters.to);
  }
  if (filters.status) {
    where.push(`so.status = $${i++}`);
    params.push(filters.status);
  }
  if (filters.sales_channel) {
    where.push(`so.sales_channel = $${i++}`);
    params.push(filters.sales_channel);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return { clause, params };
}

async function reportOrders({ brand, filters = {} }) {
  const { clause, params } = reportWhere(filters);
  const { rows } = await query(
    `SELECT so.order_number, so.status, so.sales_channel, so.order_type,
            so.is_custom_order, so.subtotal_ngn, so.discount_amount_ngn,
            so.tax_amount_ngn, so.shipping_fee_ngn, so.total_ngn,
            so.amount_paid_ngn, so.balance_due_ngn, so.display_currency,
            so.display_total, so.fx_rate_used, so.coupon_code, so.payment_model,
            so.placed_at, so.paid_at, so.created_at,
            c.display_name  AS contact_name,
            u.display_name  AS closed_by_name,
            cmp.name        AS campaign_name
       FROM ${t(brand, "sales_orders")} so
       LEFT JOIN shared.contacts c        ON c.contact_id  = so.contact_id
       LEFT JOIN shared.users u           ON u.user_id     = so.closed_by_user_id
       LEFT JOIN ${t(brand, "sales_campaigns")} cmp ON cmp.campaign_id = so.sales_campaign_id
       ${clause}
      ORDER BY COALESCE(so.placed_at, so.created_at) ASC, so.order_number ASC`,
    params,
  );
  return rows;
}

async function reportLines({ brand, filters = {} }) {
  const { clause, params } = reportWhere(filters);
  const { rows } = await query(
    `SELECT so.order_number, so.status,
            l.product_name_snapshot, l.variant_label_snapshot, l.sku_snapshot,
            l.quantity, l.unit_price_ngn, l.line_discount_ngn,
            l.tax_amount_ngn, l.line_total_ngn, l.display_order
       FROM ${t(brand, "sales_order_lines")} l
       JOIN ${t(brand, "sales_orders")} so ON so.order_id = l.order_id
       ${clause}
      ORDER BY COALESCE(so.placed_at, so.created_at) ASC, so.order_number ASC, l.display_order ASC`,
    params,
  );
  return rows;
}

async function reportPayments({ brand, filters = {} }) {
  const { clause, params } = reportWhere(filters);
  const { rows } = await query(
    `SELECT so.order_number,
            p.payment_number, p.method, p.provider, p.provider_reference,
            p.amount_ngn, p.fee_ngn, p.net_received_ngn, p.status,
            p.paid_currency, p.paid_amount, p.captured_at, p.recorded_at
       FROM ${t(brand, "sales_order_payments")} p
       JOIN ${t(brand, "sales_orders")} so ON so.order_id = p.order_id
       ${clause}
      ORDER BY COALESCE(so.placed_at, so.created_at) ASC, so.order_number ASC, p.recorded_at ASC`,
    params,
  );
  return rows;
}

/**
 * Cash actually collected in the report window — the payment ledger, scoped by
 * WHEN THE MONEY LANDED (`captured_at`, falling back to `recorded_at`), not by
 * when the order was placed. `reportPayments` above is order-scoped (it lists
 * the payments belonging to the period's orders), so summing that sheet is NOT
 * period cash: it misses a deposit taken today on an order placed last month
 * and includes money taken months ago on an order placed today. This is the
 * figure the Sales "Cash Collected MTD" tile reports, so the export reconciles
 * with it.
 *
 * Deliberately no order-status filter: cash captured on an order that was later
 * cancelled still moved (and if it was given back, the payment row's own status
 * is refunded and drops out of the settled set). `sales_channel` is honoured so
 * a channel-filtered report stays internally consistent.
 *
 * @returns {Promise<{ cash_collected_ngn: string, payments: number }>}
 */
async function reportCashCollected({ brand, filters = {} }) {
  const where = [
    `p.status IN ${SETTLED_PAYMENT_STATUSES_SQL}`,
    notMovedPaymentSql("p."),
  ];
  const params = [];
  let i = 1;
  if (filters.from) {
    where.push(`COALESCE(p.captured_at, p.recorded_at) >= $${i++}`);
    params.push(filters.from);
  }
  if (filters.to) {
    where.push(`COALESCE(p.captured_at, p.recorded_at) <= $${i++}`);
    params.push(filters.to);
  }
  if (filters.sales_channel) {
    where.push(`so.sales_channel = $${i++}`);
    params.push(filters.sales_channel);
  }
  const { rows } = await query(
    `SELECT COALESCE(SUM(p.amount_ngn),0)::text AS cash_collected_ngn,
            count(*)::int AS payments
       FROM ${t(brand, "sales_order_payments")} p
       JOIN ${t(brand, "sales_orders")} so ON so.order_id = p.order_id
      WHERE ${where.join(" AND ")}`,
    params,
  );
  return rows[0];
}

async function setDeliveryFee({ client, brand, id, fee_ngn }) {
  // internal_notes is TEXT holding a JSON-stringified object — the same column
  // the fee_pending filter reads. Now that the rate is confirmed we clear the
  // delivery.fee_pending flag. The jsonb cast is guarded: a NULL or non-JSON
  // note is left untouched (so `text -> 'key'` / jsonb_set never run against a
  // bare string and raise); orders that reach this path were written by the
  // checkout JSON writer, so the cast is safe for them. The result is cast back
  // to text to match the column type.
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET shipping_fee_ngn = $2,
            total_ngn        = subtotal_ngn - discount_amount_ngn + tax_amount_ngn + $2,
            -- A USD order's dollar total follows its Naira total at the rate it
            -- was booked at (same rule as amendment.repo.setOrderTotals), so
            -- the delivery-fee pay link doesn't quote a stale dollar figure.
            display_total    = CASE
              WHEN display_currency IS NULL OR display_currency = 'NGN' THEN display_total
              WHEN COALESCE(fx_rate_used, 0) > 0 AND fx_rate_used <> 1
                THEN round((subtotal_ngn - discount_amount_ngn + tax_amount_ngn + $2) / fx_rate_used, 2)
              ELSE display_total
            END,
            internal_notes   = CASE
              WHEN internal_notes IS NULL OR left(btrim(internal_notes), 1) <> '{' THEN internal_notes
              WHEN (internal_notes::jsonb) -> 'delivery' IS NULL THEN internal_notes
              ELSE jsonb_set(
                internal_notes::jsonb,
                '{delivery}',
                ((internal_notes::jsonb) -> 'delivery') - 'fee_pending'
              )::text
            END,
            updated_at = now()
      WHERE order_id = $1
      RETURNING *`,
    [id, fee_ngn],
  );
  return rows[0] || null;
}

/**
 * Lock an order to a foreign settlement currency at a fixed ₦ rate (currency
 * lock, Sept 2026). Written the first time a USD pay link is minted for an
 * order that has no rate of its own (a Quick Sale, a staff switch from NGN), so
 * the deposit, every top-up and the webhook credit all convert at this one
 * figure rather than whatever the live rate says that day. Never overwrites a
 * rate an earlier checkout already locked for the same currency — the WHERE
 * guard makes a concurrent second mint a no-op. Returns the row, or null when
 * the order was already locked.
 */
async function lockSettlementCurrency({
  client,
  brand,
  id,
  currency,
  fx_rate,
  display_total,
}) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET display_currency = $2,
            fx_rate_used     = $3,
            display_total    = $4,
            updated_at       = now()
      WHERE order_id = $1
        AND NOT (
          display_currency = $2
          AND COALESCE(fx_rate_used, 0) > 0
          AND fx_rate_used <> 1
        )
      RETURNING *`,
    [id, currency, fx_rate, display_total],
  );
  return rows[0] || null;
}

// ── Pre-orders (migration 000086) ────────────────────────
/** Brand pre-order policy from catalogue_config, with safe defaults when the
 *  singleton row predates the feature (master switch on, 4–8 week window). */
async function getPreorderPolicy({ client, brand }) {
  const { rows } = await ex(client)(
    `SELECT preorder_enabled, preorder_min_weeks, preorder_max_weeks
       FROM ${t(brand, "catalogue_config")} WHERE singleton = true`,
  );
  const r = rows[0] || {};
  return {
    enabled: r.preorder_enabled ?? true,
    min_weeks: r.preorder_min_weeks ?? 4,
    max_weeks: r.preorder_max_weeks ?? 8,
  };
}

/** Which of these product_ids are explicitly opted OUT of pre-orders (so going
 *  out of stock is a true "sold out" rather than a pre-order). */
async function excludedPreorderProductIds({ client, brand, product_ids }) {
  const ids = (product_ids || []).filter(Boolean);
  if (!ids.length) return new Set();
  const { rows } = await ex(client)(
    `SELECT product_id FROM ${t(brand, "products")}
      WHERE product_id = ANY($1::uuid[]) AND preorder_excluded = true`,
    [ids],
  );
  return new Set(rows.map((r) => r.product_id));
}

async function markOrderPreorder({
  client,
  brand,
  order_id,
  ready_by,
  min_weeks,
  max_weeks,
}) {
  // An order that was NOT waiting and now is starts a fresh pre-order cycle, so
  // the previous cycle's fulfilment trace goes: leaving preorder_fulfilled_at /
  // preorder_arrival_notified_at behind would have the order read "Customer
  // notified on <old date>" while a new item is still being made, and would
  // keep it in the Fulfilled pre-orders history while it is waiting again.
  // (The right-hand `is_preorder` is the row's value BEFORE this update.)
  await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET is_preorder = true, preorder_ready_by = $2,
            preorder_min_weeks = $3, preorder_max_weeks = $4,
            preorder_fulfilled_at = CASE WHEN is_preorder
              THEN preorder_fulfilled_at ELSE NULL END,
            preorder_arrival_notified_at = CASE WHEN is_preorder
              THEN preorder_arrival_notified_at ELSE NULL END
      WHERE order_id = $1`,
    [order_id, ready_by, min_weeks, max_weeks],
  );
}


async function setSpecificInstructions({ client, brand, id, specific_instructions }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET specific_instructions = $2, updated_at = now()
      WHERE order_id = $1
      RETURNING *`,
    [id, specific_instructions],
  );
  return rows[0] || null;
}

async function markLinesPreorder({ client, brand, line_ids }) {
  const ids = (line_ids || []).filter(Boolean);
  if (!ids.length) return;
  await ex(client)(
    `UPDATE ${t(brand, "sales_order_lines")}
        SET is_preorder = true WHERE line_id = ANY($1::uuid[])`,
    [ids],
  );
}

// ── Pre-order auto-allocation (fulfil waiting pre-orders when stock arrives) ──
/**
 * Every open pre-order line waiting on a variant, with the order context the
 * allocator needs, in fulfilment priority order: PAID orders first (money has
 * landed — fulfil them before anyone), then oldest-first within each group so
 * the earliest pre-order placed is served first. Dead/limbo orders (cancelled,
 * failed, draft, cancellation pending) are excluded — never draw a unit for an
 * order that may never complete.
 */
async function openPreorderLinesForVariant({ client, brand, variant_id }) {
  // NB: no sol.styled_product_id here — that column exists only in some brand
  // schemas (not the base template), so selecting it fails at parse time for a
  // brand that lacks it. The allocator costs a draw from unit_cost_ngn alone
  // (informational on a GL-excluded 'sale'), so the styled add-on isn't needed.
  const { rows } = await ex(client)(
    `SELECT sol.line_id, sol.order_id, sol.variant_id, sol.quantity,
            sol.product_name_snapshot, sol.unit_cost_ngn,
            so.order_number, so.status, so.sales_channel, so.contact_id,
            COALESCE(so.placed_at, so.created_at) AS ordered_at,
            (so.status IN ${REVENUE_STATES_SQL}) AS is_paid
       FROM ${t(brand, "sales_order_lines")} sol
       JOIN ${t(brand, "sales_orders")} so ON so.order_id = sol.order_id
      WHERE sol.variant_id = $1
        AND sol.is_preorder = true
        AND so.status NOT IN ${PREORDER_DEAD_STATES_SQL}
      ORDER BY is_paid DESC,
               COALESCE(so.placed_at, so.created_at) ASC,
               so.order_number ASC,
               sol.line_id ASC`,
    [variant_id],
  );
  return rows;
}

/**
 * Every open pre-order line waiting on ANY of these PRODUCTS (not a single
 * variant) — the rewig-adjacency counterpart to `openPreorderLinesForVariant`
 * (000393): when stock arrives for one size, its size-adjacent siblings may
 * carry a pre-order that arrival can now cover. Same shape, same priority
 * ordering (paid-first, oldest-first) and same dead-state exclusion; adds
 * `product_id` and `styled_id` so the caller can re-run the rewig eligibility
 * decision (rewig.service) before treating this arrival as that line's donor.
 */
async function openPreorderLinesForProducts({ client, brand, product_ids }) {
  const ids = (product_ids || []).filter(Boolean);
  if (!ids.length) return [];
  const { rows } = await ex(client)(
    `SELECT sol.line_id, sol.order_id, sol.variant_id, sol.product_id,
            sol.styled_id, sol.quantity,
            sol.product_name_snapshot, sol.unit_cost_ngn,
            so.order_number, so.status, so.sales_channel, so.contact_id,
            COALESCE(so.placed_at, so.created_at) AS ordered_at,
            (so.status IN ${REVENUE_STATES_SQL}) AS is_paid
       FROM ${t(brand, "sales_order_lines")} sol
       JOIN ${t(brand, "sales_orders")} so ON so.order_id = sol.order_id
      WHERE sol.product_id = ANY($1::uuid[])
        AND sol.is_preorder = true
        AND so.status NOT IN ${PREORDER_DEAD_STATES_SQL}
      ORDER BY is_paid DESC,
               COALESCE(so.placed_at, so.created_at) ASC,
               so.order_number ASC,
               sol.line_id ASC`,
    [ids],
  );
  return rows;
}

/**
 * What a person needs to read a rewig substitution off the line: each
 * variant's SKU, its product's name and its size label ('Large', 'Extra
 * Large'). Keyed by variant_id; a variant that is gone is simply absent.
 */
async function variantSizeIdentities({ client, brand, variant_ids }) {
  const ids = (variant_ids || []).filter(Boolean);
  if (!ids.length) return new Map();
  const { rows } = await ex(client)(
    `SELECT v.variant_id, v.sku, p.name AS product_name,
            COALESCE(st.label, p.size_code) AS size_label
       FROM ${t(brand, "product_variants")} v
       JOIN ${t(brand, "products")} p ON p.product_id = v.product_id
       LEFT JOIN ${t(brand, "styled_size_tiers")} st ON st.size_code = p.size_code
      WHERE v.variant_id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.variant_id, r]));
}

/** Distinct variants that still have at least one open pre-order line on a live
 *  order — the work list for the deploy/backfill reconcile sweep. */
async function variantsWithOpenPreorders({ client, brand }) {
  const { rows } = await ex(client)(
    `SELECT DISTINCT sol.variant_id
       FROM ${t(brand, "sales_order_lines")} sol
       JOIN ${t(brand, "sales_orders")} so ON so.order_id = sol.order_id
      WHERE sol.is_preorder = true
        AND sol.variant_id IS NOT NULL
        AND so.status NOT IN ${PREORDER_DEAD_STATES_SQL}`,
  );
  return rows.map((r) => r.variant_id);
}

/**
 * Variants that HOLD stock a size-adjacent sibling's pre-orders could be
 * filled from — the other half of the reconcile sweep's work list.
 *
 * The rewig overflow pass (000393) is keyed on the variant whose stock has
 * ARRIVED: give it the arriving pool and it spends what is left on adjacent
 * sizes' pre-orders. The live receipt path hands it exactly that variant. The
 * deploy/backfill sweep did not: it walked `variantsWithOpenPreorders`, so the
 * only variants it ever passed in were ones with pre-orders OF THEIR OWN —
 * which by definition have no spare pool — and `allocateForVariant` returned at
 * `pool <= 0` before the overflow could run. A Large sitting in stock while the
 * Extra Large beside it was on back-order was therefore unreachable by any
 * sweep: only a fresh receipt of that Large could have fired the substitution.
 *
 * This finds the donor side: a variant with units available whose product is
 * rewig-eligible and exactly one size away from a product that has an open
 * pre-order line on a live order. It is a CANDIDATE list, nothing more —
 * `allocateForVariant` re-runs the whole rewig decision (master switch, mode,
 * per-listing override, direction, whole-line-only) inside its own transaction,
 * so a candidate the brand's config would not substitute is simply a no-op.
 */
async function variantsStockedForSiblingPreorders({ client, brand }) {
  const { rows } = await ex(client)(
    `SELECT DISTINCT sl.variant_id
       FROM ${t(brand, "stock_levels")} sl
       JOIN ${t(brand, "product_variants")} pv
         ON pv.variant_id = sl.variant_id AND pv.is_active = true
       JOIN ${t(brand, "stock_locations")} loc
         ON loc.location_id = sl.location_id AND loc.is_active = true
       JOIN ${t(brand, "products")} donor
         ON donor.product_id = pv.product_id
        AND donor.is_deleted = false
        AND donor.rewig_eligible = true
        AND donor.base_family_id IS NOT NULL
       JOIN ${t(brand, "styled_size_tiers")} dt ON dt.size_code = donor.size_code
       JOIN ${t(brand, "products")} waiting
         ON waiting.base_family_id = donor.base_family_id
        AND waiting.product_id <> donor.product_id
        AND waiting.is_deleted = false
        AND waiting.rewig_eligible = true
       JOIN ${t(brand, "styled_size_tiers")} wt ON wt.size_code = waiting.size_code
      WHERE sl.available > 0
        AND ABS(dt.display_order - wt.display_order) = 1
        AND EXISTS (
              SELECT 1
                FROM ${t(brand, "sales_order_lines")} sol
                JOIN ${t(brand, "sales_orders")} so ON so.order_id = sol.order_id
               WHERE sol.product_id = waiting.product_id
                 AND sol.is_preorder = true
                 AND so.status NOT IN ${PREORDER_DEAD_STATES_SQL}
            )`,
  );
  return rows.map((r) => r.variant_id);
}

/** Clear the pre-order flag on lines that are now fully stock-backed (drawn for
 *  a paid order, reserved for an unpaid one). */
async function resolvePreorderLines({ client, brand, line_ids }) {
  const ids = (line_ids || []).filter(Boolean);
  if (!ids.length) return;
  await ex(client)(
    `UPDATE ${t(brand, "sales_order_lines")}
        SET is_preorder = false WHERE line_id = ANY($1::uuid[])`,
    [ids],
  );
}

/**
 * Recompute the order header's pre-order state from its lines: is_preorder is
 * true iff any line is still waiting, and the FIRST time no line is left waiting
 * we stamp preorder_fulfilled_at (kept forever after, so the order detail can
 * still offer "notify customer of arrival"). Returns whether the order still has
 * open pre-order lines and whether THIS call is the one that just fulfilled it.
 */
async function recomputeOrderPreorderState({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `WITH before AS (
       SELECT preorder_fulfilled_at AS old_fulfilled
         FROM ${t(brand, "sales_orders")} WHERE order_id = $1
     ),
     has_open AS (
       SELECT EXISTS (
         SELECT 1 FROM ${t(brand, "sales_order_lines")}
          WHERE order_id = $1 AND is_preorder = true
       ) AS open
     )
     UPDATE ${t(brand, "sales_orders")} so
        SET is_preorder = (SELECT open FROM has_open),
            preorder_fulfilled_at = CASE
              WHEN NOT (SELECT open FROM has_open) AND so.preorder_fulfilled_at IS NULL
                THEN now() ELSE so.preorder_fulfilled_at END,
            updated_at = now()
      WHERE so.order_id = $1
      RETURNING so.is_preorder,
                so.preorder_fulfilled_at,
                (SELECT old_fulfilled FROM before) AS old_fulfilled`,
    [order_id],
  );
  const r = rows[0];
  if (!r) return { is_preorder: false, just_fulfilled: false };
  return {
    is_preorder: r.is_preorder,
    just_fulfilled: !r.old_fulfilled && !!r.preorder_fulfilled_at,
  };
}

/**
 * Prune a resolved variant from the order's `stock_shortfall` internal note —
 * markPaid recorded "paid but nothing to draw" there, and once the allocator has
 * drawn it, that entry is stale and must not keep ops chasing a fulfilled line.
 * Best-effort: leaves free-text notes untouched, only edits the JSON shape it
 * itself wrote.
 */
async function clearShortfallForVariant({ client, brand, order_id, variant_id }) {
  const { rows } = await ex(client)(
    `SELECT internal_notes FROM ${t(brand, "sales_orders")} WHERE order_id = $1`,
    [order_id],
  );
  const raw = rows[0] && rows[0].internal_notes;
  if (!raw) return;
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return; // free text, nothing structured to prune
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  const sf = obj.stock_shortfall;
  if (!sf || !Array.isArray(sf.lines)) return;
  const remaining = sf.lines.filter((l) => l && l.variant_id !== variant_id);
  if (remaining.length === sf.lines.length) return; // nothing matched
  if (remaining.length) obj.stock_shortfall = { ...sf, lines: remaining };
  else delete obj.stock_shortfall;
  await ex(client)(
    `UPDATE ${t(brand, "sales_orders")} SET internal_notes = $2 WHERE order_id = $1`,
    [order_id, JSON.stringify(obj)],
  );
}

/** Stamp when the customer was last emailed that their pre-order arrived. */
async function markArrivalNotified({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_orders")}
        SET preorder_arrival_notified_at = now(), updated_at = now()
      WHERE order_id = $1
      RETURNING preorder_arrival_notified_at`,
    [order_id],
  );
  return rows[0] ? rows[0].preorder_arrival_notified_at : null;
}

// ── Pre-order history (the "Fulfilled pre-orders" modal) ─────
/** Pre-orders that stock has been applied to, newest fulfilment first. The
 *  current status shows how far each has since travelled (paid → dispatched). */
async function listFulfilledPreorders({ client, brand, limit = 100 }) {
  const { rows } = await ex(client)(
    `SELECT so.order_id, so.order_number, so.status, so.total_ngn,
            so.preorder_ready_by, so.preorder_fulfilled_at,
            so.preorder_arrival_notified_at,
            c.display_name AS contact_name
       FROM ${t(brand, "sales_orders")} so
       LEFT JOIN shared.contacts c ON c.contact_id = so.contact_id
      WHERE so.preorder_fulfilled_at IS NOT NULL
      ORDER BY so.preorder_fulfilled_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/** Pre-orders STILL waiting on stock, soonest ship-by first (overdue at the
 *  top) — the "is anything stuck?" half of the modal. Dead/limbo orders are
 *  excluded, exactly as the allocator excludes them. */
async function listWaitingPreorders({ client, brand, limit = 100 }) {
  const { rows } = await ex(client)(
    `SELECT so.order_id, so.order_number, so.status, so.total_ngn,
            so.preorder_ready_by, so.preorder_min_weeks, so.preorder_max_weeks,
            c.display_name AS contact_name
       FROM ${t(brand, "sales_orders")} so
       LEFT JOIN shared.contacts c ON c.contact_id = so.contact_id
      WHERE so.is_preorder = true
        AND so.status NOT IN ${PREORDER_DEAD_STATES_SQL}
      ORDER BY so.preorder_ready_by ASC NULLS LAST, so.order_number ASC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/** The most recent allocation reconcile run for this brand (deploy sweep or a
 *  manual "Run backfill"), for the modal's last-run status line. */
async function lastAllocationRun({ client, brand }) {
  const { rows } = await ex(client)(
    `SELECT mode, variants_scanned, orders_fulfilled, units_deducted,
            units_reserved, ok, started_at, finished_at
       FROM shared.preorder_allocation_runs
      WHERE business = $1
      ORDER BY started_at DESC
      LIMIT 1`,
    [brand],
  );
  return rows[0] || null;
}

module.exports = {
  lockSettlementCurrency,
  getPreorderPolicy,
  excludedPreorderProductIds,
  markOrderPreorder,
  markLinesPreorder,
  openPreorderLinesForVariant,
  openPreorderLinesForProducts,
  variantsWithOpenPreorders,
  variantSizeIdentities,
  variantsStockedForSiblingPreorders,
  resolvePreorderLines,
  recomputeOrderPreorderState,
  clearShortfallForVariant,
  markArrivalNotified,
  listFulfilledPreorders,
  listWaitingPreorders,
  lastAllocationRun,
  setSpecificInstructions,
  updateOrderHeader,
  listDiscounts,
  nextNumber,
  variantContext,
  variantContexts,
  serviceOfferingContext,
  createOrder,
  findByIdempotencyKey,
  findByPublicToken,
  findByOrderNumber,
  insertLine,
  repointLineVariant,
  insertDiscount,
  findById,
  listOrders,
  collectionsSummary,
  setStatus,
  setCouponCode,
  advanceStatus,
  markDepositMet,
  listAbandonableLayaway,
  listLayawayDueForReminder,
  listAbandonedCheckoutsForNudge,
  ensurePublicTrackingToken,
  claimAbandonedNudge,
  listExpiredAbandonedCheckouts,
  mergeInternalNotes,
  markReminderSent,
  addPayment,
  listPayments,
  findReconcilablePosOrders,
  paymentExistsByProviderRef,
  findPossibleDuplicatePayments,
  recordGatewayCheckout,
  findGatewayCheckout,
  paymentExistsForNombaLedgerRefs,
  claimReminderSend,
  createQuotation,
  insertQuotationLine,
  findQuotationById,
  ensureQuotationPayToken,
  findQuotationByPayToken,
  findQuotationByNumber,
  listQuotations,
  setQuotationStatus,
  createCancellation,
  findCancellationById,
  listCancellations,
  setCancellationStatus,
  hasPaidOrder,
  sumCampaignDiscount,
  findNearDuplicates,
  findPendingTwins,
  setCancellationReason,
  statusBeforeCancellation,
  clearCancellation,
  setDeliveryFee,
  reportOrders,
  reportLines,
  reportPayments,
  reportCashCollected,
};
