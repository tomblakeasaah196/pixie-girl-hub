/**
 * Invoicing & Billing (V2.2 §6.5) — repository.
 * invoices.amount_paid_ngn is recomputed by a TRIGGER from invoice_payments;
 * this layer only inserts rows + flips status.
 */

"use strict";

const { query } = require("../../config/database");

const { t, BRANDS } = require("../../config/brands");
const ex = (client) => (client ? client.query.bind(client) : query);

const INV_COLS = [
  "invoice_number",
  "order_id",
  "contact_id",
  "status",
  "subtotal_ngn",
  "discount_amount_ngn",
  "tax_amount_ngn",
  "wht_rate",
  "wht_amount_ngn",
  "shipping_fee_ngn",
  "total_ngn",
  "display_currency",
  "display_subtotal",
  "display_total",
  "fx_rate_used",
  "issue_date",
  "due_date",
  "payment_terms",
  "issued_by",
];
const LINE_COLS = [
  "invoice_id",
  "sales_order_line_id",
  "product_id",
  "variant_id",
  "description",
  "sku_snapshot",
  "quantity",
  "unit_price_ngn",
  "line_discount_ngn",
  "tax_rate",
  "tax_amount_ngn",
  "line_total_ngn",
  "revenue_account_code",
  "display_order",
];

function buildInsert(cols, src, extra = {}) {
  const f = [],
    ph = [],
    p = [];
  let i = 1;
  for (const col of cols) {
    if (src[col] === undefined) continue;
    f.push(col);
    ph.push(`$${i++}`);
    p.push(src[col]);
  }
  for (const [col, val] of Object.entries(extra)) {
    f.push(col);
    ph.push(`$${i++}`);
    p.push(val);
  }
  return { f, ph, p };
}

async function nextNumber({ client, brand, type }) {
  const { rows } = await ex(client)(
    `SELECT ${t(brand, "fn_next_document_number")}($1) AS n`,
    [type],
  );
  return rows[0].n;
}
async function createInvoice({ client, brand, invoice }) {
  const { f, ph, p } = buildInsert(INV_COLS, invoice);
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "invoices")} (${f.join(",")}) VALUES (${ph.join(",")}) RETURNING *`,
    p,
  );
  return rows[0];
}
async function insertLine({ client, brand, line }) {
  const { f, ph, p } = buildInsert(LINE_COLS, line);
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "invoice_lines")} (${f.join(",")}) VALUES (${ph.join(",")}) RETURNING *`,
    p,
  );
  return rows[0];
}
async function findById({ client, brand, id }) {
  // Pull the customer's contact details + their best billing address so the
  // invoice "Bill to" block is fully populated (name was all we had before).
  // The LATERAL picks one address, preferring a billing address, then the
  // default, then the oldest; contacts without an address simply yield NULLs.
  const { rows } = await ex(client)(
    `SELECT i.*, c.display_name AS contact_name, c.email AS contact_email,
            c.primary_phone AS contact_phone,
            addr.line1 AS cust_line1, addr.line2 AS cust_line2,
            addr.area AS cust_area, addr.city AS cust_city, addr.state AS cust_state,
            so.is_preorder, so.preorder_ready_by,
            so.preorder_min_weeks, so.preorder_max_weeks,
            so.public_tracking_token,
            -- The order this invoice bills for, so the drawer can name it and
            -- link straight through instead of stranding staff on an invoice
            -- number with no way back to the order.
            so.order_number, so.status AS order_status
       FROM ${t(brand, "invoices")} i
       LEFT JOIN shared.contacts c ON c.contact_id = i.contact_id
       LEFT JOIN ${t(brand, "sales_orders")} so ON so.order_id = i.order_id
       LEFT JOIN LATERAL (
         SELECT line1, line2, area, city, state
           FROM shared.contact_addresses a
          WHERE a.contact_id = i.contact_id
          ORDER BY (a.address_type = 'billing') DESC, a.is_default DESC, a.created_at
          LIMIT 1
       ) addr ON true
      WHERE i.invoice_id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const { rows: lines } = await ex(client)(
    `SELECT * FROM ${t(brand, "invoice_lines")} WHERE invoice_id = $1 ORDER BY display_order`,
    [id],
  );
  // Name whoever applied each payment (same resolution as the sales ledger:
  // staff display name via their profile's contact, email as the fallback).
  // A NULL applied_by means it landed through the gateway, not a person.
  const { rows: payments } = await ex(client)(
    `SELECT ip.*, COALESCE(ac.display_name, au.email) AS applied_by_name,
            sop.payment_number, sop.method AS payment_method,
            sop.payment_path, sop.manual_bank_name,
            sop.manual_bank_transaction_id,
            -- Proof of payment hangs off the MONEY row: the sales order
            -- payment when there is one (so the slip uploaded here is the
            -- same slip the order screen shows), else this application row
            -- (standalone invoices, which have no order behind them).
            (SELECT count(*) FROM shared.documents d
              WHERE d.is_deleted = false
                AND d.business = $2
                AND ((d.reference_type = 'sales_order_payment'
                      AND d.reference_id = ip.sales_order_payment_id)
                  OR (ip.sales_order_payment_id IS NULL
                      AND d.reference_type = 'invoice_payment'
                      AND d.reference_id = ip.application_id)))::int AS proof_count
       FROM ${t(brand, "invoice_payments")} ip
       LEFT JOIN shared.users au ON au.user_id = ip.applied_by
       LEFT JOIN shared.staff_profiles asp ON asp.profile_id = au.staff_profile_id
       LEFT JOIN shared.contacts ac ON ac.contact_id = asp.contact_id
       LEFT JOIN ${t(brand, "sales_order_payments")} sop
              ON sop.payment_id = ip.sales_order_payment_id
      WHERE ip.invoice_id = $1
      ORDER BY ip.applied_at`,
    [id, brand],
  );
  return { ...rows[0], lines, payments };
}
async function findByOrderId({ client, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "invoices")} WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [order_id],
  );
  return rows[0] || null;
}
async function listInvoices({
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
    where.push(`i.status = $${i++}`);
    params.push(filters.status);
  }
  if (filters.contact_id) {
    where.push(`i.contact_id = $${i++}`);
    params.push(filters.contact_id);
  }
  if (filters.order_id) {
    where.push(`i.order_id = $${i++}`);
    params.push(filters.order_id);
  }
  if (filters.overdue) {
    where.push(
      `i.status NOT IN ('paid','void','refunded') AND i.due_date < CURRENT_DATE`,
    );
  }
  // Refund picker: paid or part-paid invoices only — never a draft, a void,
  // an invoice still awaiting its first payment, or one already fully
  // refunded. The order's paid figure wins for an order-backed invoice
  // (it carries any overpayment, which the invoice caps at its total).
  if (filters.refundable) {
    where.push(
      `i.status NOT IN ('draft','void','refunded')
       AND COALESCE(o.amount_paid_ngn, i.amount_paid_ngn) > 0`,
    );
  }
  // Free-text search across the four things a picker actually greps for:
  // invoice number, customer name, order number, and the order's line
  // descriptions ("order details"). ILIKE so "flh-inv-0159" matches
  // "FLH-INV-0159" without the operator uppercasing it.
  if (filters.search) {
    const like = `%${String(filters.search).trim()}%`;
    where.push(
      `(i.invoice_number ILIKE $${i}
        OR c.display_name ILIKE $${i}
        OR o.order_number ILIKE $${i}
        OR EXISTS (
          SELECT 1 FROM ${t(brand, "invoice_lines")} l
           WHERE l.invoice_id = i.invoice_id AND l.description ILIKE $${i}
        ))`,
    );
    params.push(like);
    i += 1;
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const run = ex(client);
  // The count needs the same joins as the read: the search and refundable
  // filters reference the customer (c) and the order (o). Without them every
  // search failed with "missing FROM-clause entry for table c".
  const { rows: c } = await run(
    `SELECT COUNT(*)::int AS total
       FROM ${t(brand, "invoices")} i
       LEFT JOIN shared.contacts c ON c.contact_id = i.contact_id
       LEFT JOIN ${t(brand, "sales_orders")} o ON o.order_id = i.order_id
       ${w}`,
    params,
  );
  const { rows } = await run(
    `SELECT i.*, c.display_name AS contact_name,
            o.order_number, o.status AS order_status,
            o.amount_paid_ngn AS order_amount_paid_ngn,
            o.total_ngn AS order_total_ngn,
            ls.line_summary, ls.line_count
       FROM ${t(brand, "invoices")} i
       LEFT JOIN shared.contacts c ON c.contact_id = i.contact_id
       LEFT JOIN ${t(brand, "sales_orders")} o ON o.order_id = i.order_id
       LEFT JOIN LATERAL (
         SELECT left(string_agg(l.description, ' · ' ORDER BY l.display_order), 160) AS line_summary,
                count(*)::int AS line_count
           FROM ${t(brand, "invoice_lines")} l
          WHERE l.invoice_id = i.invoice_id
       ) ls ON true
       ${w}
      ORDER BY i.issue_date DESC, i.created_at DESC LIMIT $${i++} OFFSET $${i++}`,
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
async function setStatus({ client, brand, id, status, extra = {} }) {
  const sets = ["status = $2"];
  const params = [id, status];
  let i = 3;
  for (const [col, val] of Object.entries(extra)) {
    sets.push(`${col} = $${i++}`);
    params.push(val);
  }
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "invoices")} SET ${sets.join(", ")} WHERE invoice_id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}
/**
 * Stamp first_viewed_at the first time the customer opens the public invoice
 * link. The `IS NULL` guard makes it idempotent — only the genuine first view
 * returns a row (so the caller logs the "opened" event exactly once).
 */
async function markFirstViewed({ client, brand, id }) {
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "invoices")}
        SET first_viewed_at = now()
      WHERE invoice_id = $1 AND first_viewed_at IS NULL
      RETURNING first_viewed_at`,
    [id],
  );
  return rows[0] || null;
}
/**
 * Replace an invoice's lines wholesale — the Sales "Change Order" path.
 *
 * An order-backed invoice is a projection of its order's lines, so when the
 * order's lines change the invoice must be re-derived rather than patched
 * line-by-line (an amendment can add, drop and re-price in one move). Only
 * ever called for a non-void invoice inside the amendment transaction.
 */
async function deleteLines({ client, brand, invoice_id }) {
  const { rowCount } = await ex(client)(
    `DELETE FROM ${t(brand, "invoice_lines")} WHERE invoice_id = $1`,
    [invoice_id],
  );
  return rowCount;
}

/**
 * Rewrite an invoice's money after its order was amended.
 *
 * `status` is passed explicitly by the caller because the invoice status
 * trigger only fires on invoice_payments writes — a total that MOVES without a
 * payment (which is exactly what an amendment does) would otherwise leave a
 * 'paid' invoice reading paid while carrying a real outstanding balance.
 * display_total is re-derived from the invoice's OWN booked fx_rate, never a
 * live one.
 */
async function setInvoiceTotals({ client, brand, id, totals, status }) {
  const sets = [
    "subtotal_ngn = $2",
    "discount_amount_ngn = $3",
    "tax_amount_ngn = $4",
    "shipping_fee_ngn = $5",
    "total_ngn = $6",
    `display_total = CASE
       WHEN display_currency IS NULL OR display_currency = 'NGN' THEN display_total
       WHEN COALESCE(fx_rate_used, 0) > 0 THEN ceil($6::numeric / fx_rate_used)
       ELSE display_total END`,
    "updated_at = now()",
  ];
  const params = [
    id,
    totals.subtotal_ngn,
    totals.discount_amount_ngn,
    totals.tax_amount_ngn,
    totals.shipping_fee_ngn,
    totals.total_ngn,
  ];
  if (status) {
    sets.push(`status = $${params.length + 1}`);
    params.push(status);
  }
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "invoices")} SET ${sets.join(", ")}
      WHERE invoice_id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}

async function applyPayment({ client, brand, payment }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "invoice_payments")} (invoice_id, sales_order_payment_id, amount_applied_ngn, applied_by, notes)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [
      payment.invoice_id,
      payment.sales_order_payment_id || null,
      payment.amount_applied_ngn,
      payment.applied_by || null,
      payment.notes || null,
    ],
  );
  return rows[0];
}

/**
 * One payment application on one invoice. Scoped to the invoice on purpose:
 * the proof routes take both ids, and resolving the application THROUGH its
 * invoice is what stops an application id from another invoice (or another
 * customer) being reached by guessing.
 */
async function findPaymentApplication({
  client,
  brand,
  invoice_id,
  application_id,
}) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "invoice_payments")}
      WHERE application_id = $1 AND invoice_id = $2`,
    [application_id, invoice_id],
  );
  return rows[0] || null;
}

// ── Credit notes (+ lines) ───────────────────────────────
async function createCreditNote({ client, brand, note }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "credit_notes")}
       (credit_note_number, invoice_id, reason, reason_category, cancellation_request_id,
        subtotal_ngn, tax_amount_ngn, total_ngn, status, issue_date, issued_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',CURRENT_DATE,$9) RETURNING *`,
    [
      note.credit_note_number,
      note.invoice_id,
      note.reason,
      note.reason_category || null,
      note.cancellation_request_id || null,
      note.subtotal_ngn,
      note.tax_amount_ngn,
      note.total_ngn,
      note.issued_by || null,
    ],
  );
  return rows[0];
}
async function insertCreditNoteLine({ client, brand, line }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "credit_note_lines")}
       (credit_note_id, source_invoice_line_id, description, quantity, unit_price_ngn, tax_rate, tax_amount_ngn, line_total_ngn, display_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [
      line.credit_note_id,
      line.source_invoice_line_id || null,
      line.description,
      line.quantity,
      line.unit_price_ngn,
      line.tax_rate,
      line.tax_amount_ngn,
      line.line_total_ngn,
      line.display_order,
    ],
  );
  return rows[0];
}
async function findCreditNoteById({ client, brand, id }) {
  const { rows } = await ex(client)(
    `SELECT cn.*, i.invoice_number, c.display_name AS contact_name,
            o.order_number, o.order_id AS linked_order_id,
            COALESCE(rc.display_name, ru.email) AS refunded_by_name
       FROM ${t(brand, "credit_notes")} cn
       LEFT JOIN ${t(brand, "invoices")} i ON i.invoice_id = cn.invoice_id
       LEFT JOIN shared.contacts c ON c.contact_id = i.contact_id
       LEFT JOIN ${t(brand, "sales_orders")} o ON o.order_id = COALESCE(cn.order_id, i.order_id)
       LEFT JOIN shared.users ru ON ru.user_id = COALESCE(cn.refunded_by, cn.issued_by)
       LEFT JOIN shared.staff_profiles rsp ON rsp.profile_id = ru.staff_profile_id
       LEFT JOIN shared.contacts rc ON rc.contact_id = rsp.contact_id
      WHERE cn.credit_note_id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const { rows: lines } = await ex(client)(
    `SELECT * FROM ${t(brand, "credit_note_lines")} WHERE credit_note_id = $1 ORDER BY display_order`,
    [id],
  );
  return { ...rows[0], lines };
}
async function listCreditNotes({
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
    where.push(`cn.status = $${i++}`);
    params.push(filters.status);
  }
  if (filters.invoice_id) {
    where.push(`cn.invoice_id = $${i++}`);
    params.push(filters.invoice_id);
  }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const run = ex(client);
  const { rows: c } = await run(
    `SELECT COUNT(*)::int AS total FROM ${t(brand, "credit_notes")} cn ${w}`,
    params,
  );
  const { rows } = await run(
    `SELECT cn.*, i.invoice_number, c.display_name AS contact_name
       FROM ${t(brand, "credit_notes")} cn
       LEFT JOIN ${t(brand, "invoices")} i ON i.invoice_id = cn.invoice_id
       LEFT JOIN shared.contacts c ON c.contact_id = i.contact_id
       ${w}
      ORDER BY cn.issue_date DESC, cn.created_at DESC LIMIT $${i++} OFFSET $${i++}`,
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
async function setCreditNoteStatus({ client, brand, id, status, extra = {} }) {
  const sets = ["status = $2"];
  const params = [id, status];
  let i = 3;
  for (const [col, val] of Object.entries(extra)) {
    sets.push(`${col} = $${i++}`);
    params.push(val);
  }
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "credit_notes")} SET ${sets.join(", ")} WHERE credit_note_id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}

// ── Receipts ─────────────────────────────────────────────
async function createReceipt({ client, brand, receipt }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "receipts")} (receipt_number, invoice_id, payment_id, contact_id, amount_ngn, payment_method, issued_by, notes,
       display_amount, display_currency, fx_rate_used)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [
      receipt.receipt_number,
      receipt.invoice_id || null,
      receipt.payment_id || null,
      receipt.contact_id || null,
      receipt.amount_ngn,
      receipt.payment_method,
      receipt.issued_by || null,
      receipt.notes || null,
      // The currency the customer actually paid in (USD order paid in
      // dollars) — NULL for a Naira receipt.
      receipt.display_amount ?? null,
      receipt.display_currency || null,
      receipt.fx_rate_used ?? null,
    ],
  );
  return rows[0];
}
async function listReceipts({ client, brand, invoice_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "receipts")} WHERE invoice_id = $1 ORDER BY issued_at`,
    [invoice_id],
  );
  return rows;
}
/** One receipt + its customer's contact details (for addressing a send). */
async function findReceiptById({ client, brand, id }) {
  const { rows } = await ex(client)(
    `SELECT r.*, c.display_name AS contact_name, c.email AS contact_email,
            c.primary_phone AS contact_phone, i.invoice_number
       FROM ${t(brand, "receipts")} r
       LEFT JOIN shared.contacts c ON c.contact_id = r.contact_id
       LEFT JOIN ${t(brand, "invoices")} i ON i.invoice_id = r.invoice_id
      WHERE r.receipt_id = $1`,
    [id],
  );
  return rows[0] || null;
}
/** Stamp the send columns when a receipt is delivered (or re-delivered). */
async function markReceiptSent({ client, brand, id, channel, recipient }) {
  const col = channel === "whatsapp" ? "sent_to_whatsapp" : "sent_to_email";
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "receipts")}
        SET sent_at = now(), ${col} = $2
      WHERE receipt_id = $1
      RETURNING *`,
    [id, recipient || null],
  );
  return rows[0] || null;
}

// ── Invoice Reminders (F-10) ─────────────────────────────
async function insertReminder({ client, brand, reminder }) {
  const { rows } = await ex(client)(
    `INSERT INTO ${t(brand, "invoice_reminders")}
       (invoice_id, reminder_type, channel, recipient_address, template_key, rendered_body, status, scheduled_for)
     VALUES ($1,$2,$3,$4,$5,$6,'scheduled',$7) RETURNING *`,
    [
      reminder.invoice_id,
      reminder.reminder_type,
      reminder.channel,
      reminder.recipient_address,
      reminder.template_key || null,
      reminder.rendered_body || null,
      reminder.scheduled_for,
    ],
  );
  return rows[0];
}

async function listReminders({ client, brand, invoice_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM ${t(brand, "invoice_reminders")} WHERE invoice_id = $1 ORDER BY scheduled_for`,
    [invoice_id],
  );
  return rows;
}

/** Cancel every still-scheduled reminder for an invoice (e.g. once it's paid),
 *  so none linger in the UI or ever fire. Returns the number cancelled. */
async function cancelScheduledReminders({ client, brand, invoice_id }) {
  const { rowCount } = await ex(client)(
    `UPDATE ${t(brand, "invoice_reminders")}
        SET status = 'cancelled'
      WHERE invoice_id = $1 AND status = 'scheduled'`,
    [invoice_id],
  );
  return rowCount;
}

async function findDueReminders({ client, brand, limit = 50 }) {
  const { rows } = await ex(client)(
    `SELECT ir.*, i.contact_id, i.invoice_number, i.due_date, i.balance_due_ngn
       FROM ${t(brand, "invoice_reminders")} ir
       JOIN ${t(brand, "invoices")} i ON i.invoice_id = ir.invoice_id
      WHERE ir.status = 'scheduled'
        AND ir.scheduled_for <= now()
        AND i.status NOT IN ('paid','void','refunded')
      ORDER BY ir.scheduled_for
      LIMIT $1
      FOR UPDATE OF ir SKIP LOCKED`,
    [limit],
  );
  return rows;
}

async function updateReminderStatus({ client, brand, id, status, extra = {} }) {
  const sets = ["status = $2"];
  const params = [id, status];
  let i = 3;
  if (status === "sent") {
    sets.push(`sent_at = $${i++}`);
    params.push(new Date().toISOString());
  }
  if (status === "failed") {
    sets.push(`failure_reason = $${i++}`);
    params.push(extra.reason || null);
  }
  if (extra.provider_reference) {
    sets.push(`provider_reference = $${i++}`);
    params.push(extra.provider_reference);
  }
  if (extra.provider) {
    sets.push(`provider = $${i++}`);
    params.push(extra.provider);
  }
  const { rows } = await ex(client)(
    `UPDATE ${t(brand, "invoice_reminders")} SET ${sets.join(",")} WHERE reminder_id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}

async function bumpReminderCount({ client, brand, invoice_id }) {
  await ex(client)(
    `UPDATE ${t(brand, "invoices")}
       SET reminders_sent = reminders_sent + 1, last_reminder_sent_at = now()
      WHERE invoice_id = $1`,
    [invoice_id],
  );
}

/**
 * Find an invoice by UUID WITHOUT knowing its brand — the public
 * `/i/<uuid>` document link carries no brand in the path. Ids are UUIDv4,
 * so a cross-brand scan (at most one row per brand table, usually a
 * single probe) is both safe and cheap. Returns `{ brand, invoice }` or
 * null; callers answer null with the same 404 as a brand-scoped miss so
 * probing an id discloses nothing.
 */
async function findInvoiceByIdAnyBrand(id) {
  for (const brand of BRANDS) {
    const invoice = await findById({ brand, id });
    if (invoice) return { brand, invoice };
  }
  return null;
}

/** Receipt twin of findInvoiceByIdAnyBrand — public `/r/<uuid>`. */
async function findReceiptByIdAnyBrand(id) {
  for (const brand of BRANDS) {
    const receipt = await findReceiptById({ brand, id });
    if (receipt) return { brand, receipt };
  }
  return null;
}

module.exports = {
  nextNumber,
  createInvoice,
  insertLine,
  deleteLines,
  setInvoiceTotals,
  findById,
  findByOrderId,
  findInvoiceByIdAnyBrand,
  findReceiptByIdAnyBrand,
  listInvoices,
  setStatus,
  markFirstViewed,
  applyPayment,
  findPaymentApplication,
  createCreditNote,
  insertCreditNoteLine,
  findCreditNoteById,
  listCreditNotes,
  setCreditNoteStatus,
  createReceipt,
  listReceipts,
  findReceiptById,
  markReceiptSent,
  insertReminder,
  listReminders,
  cancelScheduledReminders,
  findDueReminders,
  updateReminderStatus,
  bumpReminderCount,
};
