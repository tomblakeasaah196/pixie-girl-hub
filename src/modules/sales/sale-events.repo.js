/**
 * Sales → Sale Events — repository (parameterised SQL only).
 *
 * One "sale event" is one Temporary discount run (Catalogue → Styled →
 * Temporary discount). Its orders are the ones createOrder stamped with the
 * run (sales_orders.temporary_discount_id — v2 sales); a legacy USD-only run
 * never stamped orders, so it falls back to "placed inside its window".
 *
 * Money follows the house rules (order-status.js, SALES_COLLECTIONS_AND_CASH_KPI):
 *   · cash collected = captured/authorised rows in sales_order_payments on
 *     those orders — never an order total labelled revenue;
 *   · order value    = Σ total_ngn of the orders that are still live (draft /
 *     cancel-requested / cancelled / refunded / failed are left out);
 *   · savings        = Σ sales_orders.sale_savings_ngn, recorded at placement.
 */

"use strict";

const { ex } = require("../../config/database");
const { t } = require("../../config/brands");
const {
  COLLECTION_EXCLUDED_STATES_SQL,
  SETTLED_PAYMENT_STATUSES_SQL,
  notMovedPaymentSql,
} = require("./order-status");

const LAGOS = "Africa/Lagos";

/** Every sale run, newest first (the Sale Events cards). */
async function listRuns({ client, brand, limit = 50 }) {
  const { rows } = await ex(client)(
    `SELECT discount_id, discount_type, value, status, snapshot_version,
            period_start, period_end, started_at, reverted_at, revert_reason,
            bundle_mode, bundle_discount_type, bundle_value, rows_changed,
            kept_edits, below_floor_count, applied_at
       FROM ${t(brand, "catalogue_temporary_discounts")}
      ORDER BY COALESCE(started_at, period_start) DESC, applied_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

async function getRun({ client, brand, discount_id }) {
  const { rows } = await ex(client)(
    `SELECT discount_id, discount_type, value, status, snapshot_version,
            period_start, period_end, started_at, reverted_at, revert_reason,
            bundle_mode, bundle_discount_type, bundle_value, rows_changed,
            kept_edits, below_floor_count, applied_at
       FROM ${t(brand, "catalogue_temporary_discounts")}
      WHERE discount_id = $1`,
    [discount_id],
  );
  return rows[0] || null;
}

/**
 * The WHERE that selects a scope's orders (alias o). A sale scope is the run
 * (stamped orders) — or, for a legacy run, its window; a "before" scope is a
 * plain window. Returns { sql, params } numbered from `start`.
 */
function scopeWhere(scope, start = 1) {
  if (scope.discount_id && !scope.window_fallback)
    return { sql: `o.temporary_discount_id = $${start}`, params: [scope.discount_id] };
  return {
    sql: `o.created_at >= $${start} AND o.created_at < $${start + 1}`,
    params: [scope.from, scope.to],
  };
}

/** Headline numbers for a scope (see the module header for the definitions). */
async function headline({ client, brand, scope }) {
  const w = scopeWhere(scope);
  const { rows } = await ex(client)(
    `WITH so AS (
       SELECT o.order_id, o.total_ngn, o.sale_savings_ngn
         FROM ${t(brand, "sales_orders")} o
        WHERE o.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL} AND ${w.sql}
     ),
     pay AS (
       SELECT p.order_id, SUM(p.amount_ngn) AS cash
         FROM ${t(brand, "sales_order_payments")} p
         JOIN so ON so.order_id = p.order_id
        WHERE p.status IN ${SETTLED_PAYMENT_STATUSES_SQL} AND ${notMovedPaymentSql("p.")}
        GROUP BY p.order_id
     ),
     qty AS (
       SELECT l.order_id, SUM(l.quantity) AS units
         FROM ${t(brand, "sales_order_lines")} l
         JOIN so ON so.order_id = l.order_id
        GROUP BY l.order_id
     )
     SELECT count(*)::int                               AS orders,
            COALESCE(SUM(so.total_ngn), 0)::text        AS order_value_ngn,
            COALESCE(SUM(pay.cash), 0)::text            AS cash_collected_ngn,
            COALESCE(SUM(qty.units), 0)::int            AS units,
            COALESCE(SUM(so.sale_savings_ngn), 0)::text AS savings_ngn
       FROM so
       LEFT JOIN pay ON pay.order_id = so.order_id
       LEFT JOIN qty ON qty.order_id = so.order_id`,
    w.params,
  );
  return rows[0];
}

/** Per Lagos calendar day: orders placed, their value and the cash on them. */
async function daily({ client, brand, scope }) {
  const w = scopeWhere(scope);
  const { rows } = await ex(client)(
    `WITH so AS (
       SELECT o.order_id, o.total_ngn,
              (o.created_at AT TIME ZONE '${LAGOS}')::date AS day
         FROM ${t(brand, "sales_orders")} o
        WHERE o.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL} AND ${w.sql}
     ),
     pay AS (
       SELECT p.order_id, SUM(p.amount_ngn) AS cash
         FROM ${t(brand, "sales_order_payments")} p
         JOIN so ON so.order_id = p.order_id
        WHERE p.status IN ${SETTLED_PAYMENT_STATUSES_SQL} AND ${notMovedPaymentSql("p.")}
        GROUP BY p.order_id
     )
     SELECT so.day::text AS day,
            count(*)::int AS orders,
            COALESCE(SUM(so.total_ngn), 0)::text AS order_value_ngn,
            COALESCE(SUM(pay.cash), 0)::text AS cash_collected_ngn
       FROM so LEFT JOIN pay ON pay.order_id = so.order_id
      GROUP BY so.day
      ORDER BY so.day`,
    w.params,
  );
  return rows;
}

/**
 * Best sellers in the sale (non-bundle lines), with the sale saving each
 * line recorded (presale_unit_price_ngn − unit) × quantity.
 */
async function topProducts({ client, brand, scope, limit = 10 }) {
  const w = scopeWhere(scope);
  const { rows } = await ex(client)(
    `SELECT COALESCE(l.styled_id, l.product_id)::text AS item_id,
            CASE WHEN l.styled_id IS NOT NULL THEN 'styled' ELSE 'product' END AS kind,
            MAX(l.product_name_snapshot) AS name,
            SUM(l.quantity)::int AS units,
            COALESCE(SUM(l.line_total_ngn), 0)::text AS value_ngn,
            COALESCE(SUM(CASE WHEN l.presale_unit_price_ngn > l.unit_price_ngn
                              THEN (l.presale_unit_price_ngn - l.unit_price_ngn) * l.quantity
                              ELSE 0 END), 0)::text AS savings_ngn
       FROM ${t(brand, "sales_order_lines")} l
       JOIN ${t(brand, "sales_orders")} o ON o.order_id = l.order_id
      WHERE o.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL} AND ${w.sql}
        AND l.bundle_offer_id IS NULL
      GROUP BY 1, 2
      ORDER BY SUM(l.line_total_ngn) DESC NULLS LAST
      LIMIT ${Number(limit) || 10}`,
    w.params,
  );
  return rows;
}

/** Bundles sold in the sale: orders carrying them, their items, their value. */
async function topBundles({ client, brand, scope, limit = 10 }) {
  const w = scopeWhere(scope);
  const { rows } = await ex(client)(
    `SELECT l.bundle_offer_id::text AS bundle_id,
            MAX(b.display_name) AS name,
            count(DISTINCT l.order_id)::int AS orders,
            SUM(l.quantity)::int AS units,
            COALESCE(SUM(l.line_total_ngn), 0)::text AS value_ngn
       FROM ${t(brand, "sales_order_lines")} l
       JOIN ${t(brand, "sales_orders")} o ON o.order_id = l.order_id
       LEFT JOIN ${t(brand, "bundle_offers")} b ON b.bundle_id = l.bundle_offer_id
      WHERE o.status NOT IN ${COLLECTION_EXCLUDED_STATES_SQL} AND ${w.sql}
        AND l.bundle_offer_id IS NOT NULL
      GROUP BY l.bundle_offer_id
      ORDER BY SUM(l.line_total_ngn) DESC NULLS LAST
      LIMIT ${Number(limit) || 10}`,
    w.params,
  );
  return rows;
}

module.exports = {
  listRuns,
  getRun,
  scopeWhere,
  headline,
  daily,
  topProducts,
  topBundles,
};
