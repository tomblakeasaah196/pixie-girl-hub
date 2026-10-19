"use strict";

/**
 * SQL for the gateway-charge credit repair (gateway-charge-repair.service.js).
 * Parameterised queries only; the service decides what to change.
 */

const { ex } = require("../../config/database");
const { t } = require("../../config/brands");

// Orders whose money is settled or being unwound are never touched.
const DEAD_STATES_SQL = `('draft','cancelled','refunded','failed','cancellation_requested')`;

const ORDER_COLS = `order_id, order_number, status, contact_id,
                    total_ngn, amount_paid_ngn`;

/** Live orders that hold more money than their total: every credit. */
async function ordersInCredit({ client, brand }) {
  const { rows } = await ex(client)(
    `SELECT ${ORDER_COLS}
       FROM ${t(brand, "sales_orders")}
      WHERE amount_paid_ngn > total_ngn
        AND status NOT IN ${DEAD_STATES_SQL}
      ORDER BY order_number`,
  );
  return rows;
}

/** The order row, locked for the rest of the transaction. */
async function lockOrder({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT ${ORDER_COLS}
       FROM ${t(brand, "sales_orders")}
      WHERE order_id = $1
        FOR UPDATE`,
    [order_id],
  );
  return rows[0] || null;
}

/**
 * The order's counted Nomba payments, each beside what Nomba's latest webhook
 * for its reference reported (amount, fee, type, currency), how much of it an
 * invoice applied, and whether a bank statement match already points at it.
 * Webhook figures come back as text; the service parses them.
 */
async function nombaPaymentsWithWebhook({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT p.payment_id, p.payment_number, p.method, p.amount_ngn,
            p.fee_ngn, p.paid_currency, p.provider_reference,
            w.order_amount, w.tx_fee, w.tx_type, w.currency,
            COALESCE((
              SELECT SUM(ip.amount_applied_ngn)
                FROM ${t(brand, "invoice_payments")} ip
               WHERE ip.sales_order_payment_id = p.payment_id
            ), 0) AS applied_ngn,
            EXISTS (
              SELECT 1
                FROM ${t(brand, "bank_reconciliation_matches")} m
               WHERE m.sales_order_payment_id = p.payment_id
            ) AS bank_matched
       FROM ${t(brand, "sales_order_payments")} p
       LEFT JOIN LATERAL (
         SELECT payload->'data'->'order'->>'amount'                AS order_amount,
                payload->'data'->'transaction'->>'fee'             AS tx_fee,
                lower(payload->'data'->'transaction'->>'type')     AS tx_type,
                upper(COALESCE(payload->'data'->'order'->>'currency', 'NGN')) AS currency
           FROM shared.webhook_log
          WHERE source = 'nomba'
            AND payload->'data'->'order'->>'orderReference' = p.provider_reference
          ORDER BY received_at DESC
          LIMIT 1
       ) w ON true
      WHERE p.order_id = $1
        AND p.provider = 'nomba'
        AND p.status IN ('captured','authorised')
      ORDER BY p.recorded_at, p.payment_id`,
    [order_id],
  );
  return rows;
}

/**
 * Take the gateway's fee back out of one payment. Optimistic on the amount
 * the scan saw, so a payment that changed in between is never rewritten.
 * The amount-paid trigger (template 000034) recomputes the order.
 */
async function reducePayment({
  client,
  brand,
  payment_id,
  expected_amount_ngn,
  new_amount_ngn,
  new_fee_ngn,
}) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_order_payments")}
        SET amount_ngn = $3,
            fee_ngn    = $4
      WHERE payment_id = $1
        AND amount_ngn = $2
        AND status IN ('captured','authorised')
      RETURNING payment_id, payment_number, amount_ngn, fee_ngn`,
    [payment_id, expected_amount_ngn, new_amount_ngn, new_fee_ngn],
  );
  return rows[0] || null;
}

module.exports = {
  ordersInCredit,
  lockOrder,
  nombaPaymentsWithWebhook,
  reducePayment,
};
