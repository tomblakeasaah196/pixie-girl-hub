/**
 * Refunds (Payments → Refunds) — parameterised SQL only.
 *
 * A refund is a credit_notes row with kind = 'refund' (template 000101). The
 * reads here gather what refund.service needs to decide how much can go back
 * and which ledger account it comes out of; the writes record the refund and
 * net its deposit part off the order's payment rows.
 */

"use strict";

const { query } = require("../../config/database");
const { t } = require("../../config/brands");

const ex = (client) => (client ? client.query.bind(client) : query);

/** Lock the invoice row (serialises two refunds on the same invoice). */
async function lockInvoice({ client, brand, invoice_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "invoices")} WHERE invoice_id = $1 FOR UPDATE`,
    [invoice_id],
  );
  return rows[0] || null;
}

/** Lock the order row (a refund and a payment must not interleave). */
async function lockOrder({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT order_id FROM ${t(brand, "sales_orders")} WHERE order_id = $1 FOR UPDATE`,
    [order_id],
  );
  return rows[0] || null;
}

/** The order's money-bearing payment rows, newest first. */
async function listOrderPayments({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT payment_id, payment_number, method, provider, amount_ngn,
            refunded_amount_ngn, status, recorded_at
       FROM ${t(brand, "sales_order_payments")}
      WHERE order_id = $1 AND status IN ('captured','authorised')
      ORDER BY recorded_at DESC, payment_number DESC`,
    [order_id],
  );
  return rows;
}

/**
 * Everything already given back against an invoice (or, for an order-backed
 * invoice, against ANY invoice of that order — an order can be re-invoiced),
 * split by the bucket it came from. Legacy issued credit notes are summed
 * separately: they reversed revenue onto Accounts Receivable but sent no
 * money, so they are both a sale reversal and money still owed.
 */
async function refundTotals({ client, brand, invoice_id, order_id }) {
  const scope = order_id
    ? `(cn.order_id = $1 OR cn.invoice_id IN (SELECT invoice_id FROM ${t(
        brand,
        "invoices",
      )} WHERE order_id = $1))`
    : `cn.invoice_id = $1`;
  const { rows } = await ex(client)(
    `SELECT
       COALESCE(SUM(cn.total_ngn) FILTER (WHERE cn.kind = 'refund' AND cn.status = 'refunded'), 0)::text AS refunded_ngn,
       COALESCE(SUM(cn.from_deposits_ngn) FILTER (WHERE cn.kind = 'refund' AND cn.status = 'refunded'), 0)::text AS from_deposits_ngn,
       COALESCE(SUM(cn.from_other_income_ngn) FILTER (WHERE cn.kind = 'refund' AND cn.status = 'refunded'), 0)::text AS from_other_income_ngn,
       COALESCE(SUM(cn.from_credit_ngn) FILTER (WHERE cn.kind = 'refund' AND cn.status = 'refunded'), 0)::text AS from_credit_ngn,
       COALESCE(SUM(cn.from_sale_ngn) FILTER (WHERE cn.kind = 'refund' AND cn.status = 'refunded'), 0)::text AS from_sale_ngn,
       COALESCE(SUM(cn.total_ngn) FILTER (WHERE cn.kind = 'credit_note' AND cn.status IN ('issued','applied','refunded')), 0)::text AS legacy_credit_ngn,
       COUNT(*) FILTER (WHERE cn.kind = 'refund' AND cn.status = 'refunded')::int AS refund_count
       FROM ${t(brand, "credit_notes")} cn
      WHERE ${scope}`,
    [order_id || invoice_id],
  );
  return rows[0];
}

/** Has this order's deposit been forfeited to Other Income on cancellation? */
async function findForfeitEntry({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT entry_id FROM ${t(brand, "journal_entries")}
      WHERE idempotency_key = $1 LIMIT 1`,
    [`deposit_forfeit:${order_id}`],
  );
  return rows[0] || null;
}

/** A cancellation request on this order in the given states. */
async function findCancellationRequest({ client, brand, order_id, statuses }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "cancellation_requests")}
      WHERE order_id = $1 AND status = ANY($2::text[])
      ORDER BY created_at DESC LIMIT 1`,
    [order_id, statuses],
  );
  return rows[0] || null;
}

async function findByIdempotencyKey({ client, brand, key }) {
  const { rows } = await ex(client)(
    `SELECT credit_note_id FROM ${t(brand, "credit_notes")}
      WHERE client_idempotency_key = $1 LIMIT 1`,
    [key],
  );
  return rows[0] || null;
}

async function insertRefund({ client, brand, row }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "credit_notes")}
       (credit_note_number, kind, invoice_id, order_id, reason, reason_category,
        cancellation_request_id, subtotal_ngn, tax_amount_ngn, total_ngn,
        status, issue_date, refund_method, refund_reference, refunded_at,
        from_deposits_ngn, from_other_income_ngn, from_credit_ngn, from_sale_ngn,
        paid_from_account_code, cancelled_order, payment_allocations,
        issued_by, approved_by, approved_at, refunded_by, client_idempotency_key)
     VALUES ($1,'refund',$2,$3,$4,$5,$6,$7,$8,$9,'refunded',CURRENT_DATE,$10,$11,now(),
             $12,$13,$14,$15,$16,$17,$18::jsonb,$19,$19,now(),$19,$20)
     RETURNING *`,
    [
      row.credit_note_number,
      row.invoice_id,
      row.order_id || null,
      row.reason,
      row.reason_category || null,
      row.cancellation_request_id || null,
      row.subtotal_ngn,
      row.tax_amount_ngn,
      row.total_ngn,
      row.refund_method,
      row.refund_reference || null,
      row.from_deposits_ngn,
      row.from_other_income_ngn,
      row.from_credit_ngn,
      row.from_sale_ngn,
      row.paid_from_account_code,
      row.cancelled_order === true,
      JSON.stringify(row.payment_allocations || []),
      row.user_id || null,
      row.client_idempotency_key || null,
    ],
  );
  return rows[0];
}

async function insertRefundLine({ client, brand, line }) {
  await ex(client)(
    `INSERT INTO ${t(brand, "credit_note_lines")}
       (credit_note_id, description, quantity, unit_price_ngn, tax_rate,
        tax_amount_ngn, line_total_ngn, display_order)
     VALUES ($1,$2,1,$3,$4,$5,$6,0)`,
    [
      line.credit_note_id,
      line.description,
      line.unit_price_ngn,
      line.tax_rate,
      line.tax_amount_ngn,
      line.line_total_ngn,
    ],
  );
}

async function setJournal({ client, brand, id, journal_entry_id }) {
  await ex(client)(
    `UPDATE ${t(brand, "credit_notes")} SET journal_entry_id = $2 WHERE credit_note_id = $1`,
    [id, journal_entry_id],
  );
}

/**
 * Write a refund back onto one payment row. The order's amount_paid_ngn
 * trigger (000397) sums amount − refunded, so the order's balance / credit
 * updates in the same statement. The guard refuses to refund more than the
 * payment carried.
 */
async function addRefundToPayment({ client, brand, payment_id, amount_ngn }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "sales_order_payments")}
        SET refunded_amount_ngn = refunded_amount_ngn + $2::numeric,
            refunded_at = now()
      WHERE payment_id = $1
        AND refunded_amount_ngn + $2::numeric <= amount_ngn
      RETURNING payment_id, refunded_amount_ngn`,
    [payment_id, amount_ngn],
  );
  return rows[0] || null;
}

/** The invoice applications made from one payment (to mirror a deposit refund). */
async function listApplicationsForPayment({ client, brand, invoice_id, payment_id }) {
  const { rows } = await ex(client)(
    `SELECT application_id, amount_applied_ngn
       FROM ${t(brand, "invoice_payments")}
      WHERE invoice_id = $1 AND sales_order_payment_id = $2
      ORDER BY applied_at DESC`,
    [invoice_id, payment_id],
  );
  return rows;
}

async function reduceApplication({ client, brand, application_id, amount_ngn }) {
  // amount_applied_ngn has CHECK (> 0): a fully returned application is
  // removed rather than zeroed. The invoice trigger recomputes amount_paid.
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "invoice_payments")}
        SET amount_applied_ngn = amount_applied_ngn - $2::numeric
      WHERE application_id = $1 AND amount_applied_ngn > $2::numeric
      RETURNING application_id`,
    [application_id, amount_ngn],
  );
  if (rows[0]) return;
  await ex(client)(
    `DELETE FROM ${t(brand, "invoice_payments")} WHERE application_id = $1`,
    [application_id],
  );
}

/** Refunds for the order card / list, newest first. */
async function listRefunds({ client, brand, filters = {}, page = 1, page_size = 25, offset = 0 }) {
  const where = [];
  const params = [];
  let i = 1;
  if (filters.order_id) {
    where.push(
      `(cn.order_id = $${i} OR i.order_id = $${i})`,
    );
    params.push(filters.order_id);
    i += 1;
  }
  if (filters.invoice_id) {
    where.push(`cn.invoice_id = $${i++}`);
    params.push(filters.invoice_id);
  }
  if (filters.search) {
    where.push(
      `(cn.credit_note_number ILIKE $${i} OR i.invoice_number ILIKE $${i}
        OR c.display_name ILIKE $${i} OR o.order_number ILIKE $${i}
        OR cn.refund_reference ILIKE $${i})`,
    );
    params.push(`%${String(filters.search).trim()}%`);
    i += 1;
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const from = `FROM ${t(brand, "credit_notes")} cn
       LEFT JOIN ${t(brand, "invoices")} i ON i.invoice_id = cn.invoice_id
       LEFT JOIN ${t(brand, "sales_orders")} o ON o.order_id = COALESCE(cn.order_id, i.order_id)
       LEFT JOIN shared.contacts c ON c.contact_id = i.contact_id`;
  const run = ex(client);
  const { rows: c } = await run(`SELECT COUNT(*)::int AS total ${from} ${w}`, params);
  const { rows } = await run(
    `SELECT cn.*, i.invoice_number, c.display_name AS contact_name,
            o.order_number, o.order_id AS linked_order_id,
            COALESCE(rc.display_name, ru.email) AS refunded_by_name
       ${from}
       LEFT JOIN shared.users ru ON ru.user_id = COALESCE(cn.refunded_by, cn.issued_by)
       LEFT JOIN shared.staff_profiles rsp ON rsp.profile_id = ru.staff_profile_id
       LEFT JOIN shared.contacts rc ON rc.contact_id = rsp.contact_id
       ${w}
      ORDER BY cn.created_at DESC LIMIT $${i++} OFFSET $${i++}`,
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

module.exports = {
  lockInvoice,
  lockOrder,
  listOrderPayments,
  refundTotals,
  findForfeitEntry,
  findCancellationRequest,
  findByIdempotencyKey,
  insertRefund,
  insertRefundLine,
  setJournal,
  addRefundToPayment,
  listApplicationsForPayment,
  reduceApplication,
  listRefunds,
};
