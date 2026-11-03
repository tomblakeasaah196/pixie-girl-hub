"use strict";

/**
 * Embedded-PostgreSQL (PGlite) coverage for Refunds — REAL migration, REAL SQL.
 *
 *   • migrations/000393 then migrations/000397 executed as written: the
 *     credit_notes refund columns + reason list, the '<PREFIX>-RF' sequence,
 *     and the paid-amount trigger netting refunded_amount_ngn. 000397 is run
 *     twice to prove it is idempotent.
 *   • refund.repo's SQL (addRefundToPayment, refundTotals, listRefunds) and
 *     invoicing.repo.listInvoices' search + refundable filter run against it
 *     — the invoice search used to fail in PostgreSQL ("missing FROM-clause
 *     entry for table c") because its COUNT had no joins; mocks never saw it.
 *
 * Fixture DDL is limited to the tables touched. Embedded-PG evidence, not
 * staging validation.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.LOG_LEVEL = process.env.LOG_LEVEL || "fatal";
process.env.DB_HOST = process.env.DB_HOST || "localhost";
process.env.DB_NAME = process.env.DB_NAME || "pglite";
process.env.DB_USER = process.env.DB_USER || "pglite";
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "pglite";
process.env.REDIS_HOST = process.env.REDIS_HOST || "localhost";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-".repeat(4);
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-".repeat(4);
process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY ||
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const B = "faitlynhair";
const BRANDS = ["pixiegirl", "faitlynhair"];
const mig = (f) =>
  fs.readFileSync(path.resolve(__dirname, "../../migrations", f), "utf8");

const SHARED_DDL = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE TABLE shared.contacts (
  contact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text, email text, primary_phone text
);
CREATE TABLE shared.users (
  user_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text, staff_profile_id uuid
);
CREATE TABLE shared.staff_profiles (
  profile_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contact_id uuid
);
CREATE TABLE shared.business_config (
  business_key text PRIMARY KEY, document_prefix text
);
INSERT INTO shared.business_config VALUES ('pixiegirl','PXG'), ('faitlynhair','FLH');
CREATE TABLE shared.document_numbering (
  seq_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business text NOT NULL, document_type text NOT NULL,
  prefix text NOT NULL, padding int NOT NULL DEFAULT 4, next_number int NOT NULL DEFAULT 1,
  UNIQUE (business, document_type)
);
`;

const BRAND_DDL = (S) => `
CREATE SCHEMA IF NOT EXISTS ${S};
CREATE TABLE ${S}.sales_orders (
  order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number text NOT NULL UNIQUE,
  contact_id uuid,
  status text NOT NULL DEFAULT 'pending_payment',
  total_ngn numeric(14,2) NOT NULL DEFAULT 0,
  amount_paid_ngn numeric(14,2) NOT NULL DEFAULT 0,
  balance_due_ngn numeric(14,2) GENERATED ALWAYS AS (total_ngn - amount_paid_ngn) STORED,
  deposit_met_at timestamptz, fully_paid_at timestamptz,
  last_payment_at timestamptz, paid_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ${S}.sales_order_payments (
  payment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_number text NOT NULL UNIQUE,
  order_id uuid NOT NULL REFERENCES ${S}.sales_orders(order_id),
  method text NOT NULL DEFAULT 'bank_transfer', provider text,
  amount_ngn numeric(14,2) NOT NULL CHECK (amount_ngn > 0),
  status text NOT NULL DEFAULT 'captured',
  refunded_amount_ngn numeric(14,2) NOT NULL DEFAULT 0, refunded_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ${S}.invoices (
  invoice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number text NOT NULL UNIQUE,
  order_id uuid REFERENCES ${S}.sales_orders(order_id),
  contact_id uuid,
  status text NOT NULL DEFAULT 'draft',
  total_ngn numeric(14,2) NOT NULL,
  amount_paid_ngn numeric(14,2) NOT NULL DEFAULT 0,
  issue_date date NOT NULL DEFAULT CURRENT_DATE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ${S}.invoice_lines (
  line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES ${S}.invoices(invoice_id),
  description text NOT NULL, display_order smallint NOT NULL DEFAULT 0
);
CREATE TABLE ${S}.cancellation_requests (
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid()
);
-- credit_notes as created by template 000021 (before 000397).
CREATE TABLE ${S}.credit_notes (
  credit_note_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_note_number text NOT NULL UNIQUE,
  invoice_id uuid NOT NULL REFERENCES ${S}.invoices(invoice_id),
  reason text NOT NULL,
  reason_category text CHECK (reason_category IN ('return','damage','price_correction','customer_dispute',
                                                  'duplicate_invoice','goodwill','other',NULL)),
  cancellation_request_id uuid REFERENCES ${S}.cancellation_requests(request_id),
  subtotal_ngn numeric(14,2) NOT NULL DEFAULT 0,
  tax_amount_ngn numeric(14,2) NOT NULL DEFAULT 0,
  total_ngn numeric(14,2) NOT NULL,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','issued','applied','refunded','void')),
  issue_date date NOT NULL DEFAULT CURRENT_DATE,
  refund_method text, refund_reference text, refunded_at timestamptz,
  issued_by uuid, approved_by uuid, approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;
const LINES_DDL = (S) => `
CREATE TABLE ${S}.credit_note_lines (
  line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_note_id uuid NOT NULL REFERENCES ${S}.credit_notes(credit_note_id) ON DELETE CASCADE,
  description text NOT NULL, quantity numeric(12,3) NOT NULL,
  unit_price_ngn numeric(14,2) NOT NULL, tax_rate numeric(5,4) NOT NULL DEFAULT 0,
  tax_amount_ngn numeric(14,2) NOT NULL DEFAULT 0, line_total_ngn numeric(14,2) NOT NULL,
  display_order smallint NOT NULL DEFAULT 0
);
`;
const STOCK_DDL = (S) => `
CREATE TABLE ${S}.stock_movements (
  movement_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  variant_id uuid, location_id uuid NOT NULL,
  movement_type text NOT NULL, quantity integer NOT NULL CHECK (quantity <> 0),
  reference_type text, reference_id uuid, unit_cost_ngn numeric(14,2)
);
`;
const TRIGGER_DDL = (S) => `
CREATE TRIGGER trg_${S}_sales_order_payment_recompute
  AFTER INSERT OR UPDATE OR DELETE ON ${S}.sales_order_payments
  FOR EACH ROW EXECUTE FUNCTION ${S}.fn_sales_order_recompute_paid();
`;

let db;
const q = (sql, params) => db.query(sql, params);
let refundRepo;
let invoicingRepo;
const ids = {};

before(async () => {
  db = new PGlite();
  await db.exec(SHARED_DDL);
  for (const S of BRANDS) await db.exec(BRAND_DDL(S) + LINES_DDL(S) + STOCK_DDL(S));
  await db.exec(mig("000393_business_partial_paid_unlocks_production.sql"));
  for (const S of BRANDS) await db.exec(TRIGGER_DDL(S));
  await db.exec(mig("000397_business_refunds.sql"));
  // Idempotent: a second run must be a clean no-op.
  await db.exec(mig("000397_business_refunds.sql"));

  const dbmod = require("../../src/config/database");
  dbmod.query = (sql, params) => db.query(sql, params);
  dbmod.ex = (client) =>
    client ? client.query.bind(client) : (sql, params) => db.query(sql, params);
  refundRepo = require("../../src/modules/invoicing/refund.repo");
  invoicingRepo = require("../../src/modules/invoicing/invoicing.repo");

  const { rows: c } = await q(
    `INSERT INTO shared.contacts (display_name) VALUES ('Yinka Adeyemi') RETURNING contact_id`,
  );
  ids.contact = c[0].contact_id;
  const { rows: o } = await q(
    `INSERT INTO ${B}.sales_orders (order_number, contact_id, status, total_ngn)
     VALUES ('FLH-SO-0231', $1, 'paid', 100000) RETURNING order_id`,
    [ids.contact],
  );
  ids.order = o[0].order_id;
  const { rows: p1 } = await q(
    `INSERT INTO ${B}.sales_order_payments (payment_number, order_id, amount_ngn, recorded_at)
     VALUES ('FLH-PAY-0001', $1, 100000, now() - interval '1 day') RETURNING payment_id`,
    [ids.order],
  );
  ids.p1 = p1[0].payment_id;
  const { rows: p2 } = await q(
    `INSERT INTO ${B}.sales_order_payments (payment_number, order_id, amount_ngn)
     VALUES ('FLH-PAY-0002', $1, 5000) RETURNING payment_id`,
    [ids.order],
  );
  ids.p2 = p2[0].payment_id;
  const { rows: i } = await q(
    `INSERT INTO ${B}.invoices (invoice_number, order_id, contact_id, status, total_ngn, amount_paid_ngn)
     VALUES ('FLH-INV-0159', $1, $2, 'paid', 100000, 100000) RETURNING invoice_id`,
    [ids.order, ids.contact],
  );
  ids.invoice = i[0].invoice_id;
  // An unpaid one and a draft — never refundable.
  const { rows: o2 } = await q(
    `INSERT INTO ${B}.sales_orders (order_number, contact_id, status, total_ngn)
     VALUES ('FLH-SO-0232', $1, 'pending_payment', 50000) RETURNING order_id`,
    [ids.contact],
  );
  await q(
    `INSERT INTO ${B}.invoices (invoice_number, order_id, contact_id, status, total_ngn)
     VALUES ('FLH-INV-0160', $1, $2, 'sent', 50000), ('FLH-INV-0161', NULL, $2, 'draft', 1000)`,
    [o2[0].order_id, ids.contact],
  );
}, 120_000);

after(async () => {
  if (db) await db.close();
});

test("000397 adds the refund columns, the wider reason list and the RF sequence", async () => {
  const { rows } = await q(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = 'credit_notes'
        AND column_name IN ('kind','order_id','from_deposits_ngn','from_other_income_ngn',
                            'from_credit_ngn','from_sale_ngn','paid_from_account_code',
                            'cancelled_order','journal_entry_id','payment_allocations',
                            'refunded_by','client_idempotency_key')`,
    [B],
  );
  assert.equal(rows.length, 12);
  const { rows: seq } = await q(
    `SELECT business, prefix FROM shared.document_numbering
      WHERE document_type = 'refund' ORDER BY business`,
  );
  assert.deepEqual(seq, [
    { business: "faitlynhair", prefix: "FLH-RF" },
    { business: "pixiegirl", prefix: "PXG-RF" },
  ]);
  // 'overpayment' is now an accepted reason; 'nonsense' is not.
  await q(
    `INSERT INTO ${B}.credit_notes (credit_note_number, invoice_id, reason, reason_category, total_ngn)
     VALUES ('CHK-1', $1, 'x', 'overpayment', 1)`,
    [ids.invoice],
  );
  await assert.rejects(() =>
    q(
      `INSERT INTO ${B}.credit_notes (credit_note_number, invoice_id, reason, reason_category, total_ngn)
       VALUES ('CHK-2', $1, 'x', 'nonsense', 1)`,
      [ids.invoice],
    ),
  );
  await q(`DELETE FROM ${B}.credit_notes WHERE credit_note_number = 'CHK-1'`);
});

test("overpaid order shows in credit until the excess is refunded off a payment", async () => {
  const before = await q(
    `SELECT amount_paid_ngn, balance_due_ngn FROM ${B}.sales_orders WHERE order_id = $1`,
    [ids.order],
  );
  assert.equal(before.rows[0].amount_paid_ngn, "105000.00");
  assert.equal(before.rows[0].balance_due_ngn, "-5000.00");

  const ok = await refundRepo.addRefundToPayment({
    brand: B,
    payment_id: ids.p2,
    amount_ngn: "5000.00",
  });
  assert.ok(ok);
  const after = await q(
    `SELECT amount_paid_ngn, balance_due_ngn, fully_paid_at FROM ${B}.sales_orders WHERE order_id = $1`,
    [ids.order],
  );
  assert.equal(after.rows[0].amount_paid_ngn, "100000.00");
  assert.equal(after.rows[0].balance_due_ngn, "0.00");
  assert.ok(after.rows[0].fully_paid_at, "fully_paid_at stays sticky");
});

test("a payment can never be refunded beyond what it carried", async () => {
  const over = await refundRepo.addRefundToPayment({
    brand: B,
    payment_id: ids.p2,
    amount_ngn: "0.01",
  });
  assert.equal(over, null);
});

test("refundTotals splits recorded refunds from legacy credit notes; listRefunds finds them by customer", async () => {
  await refundRepo.insertRefund({
    brand: B,
    row: {
      credit_note_number: "FLH-RF-0001",
      invoice_id: ids.invoice,
      order_id: ids.order,
      reason: "Customer overpaid",
      reason_category: "overpayment",
      subtotal_ngn: "5000.00",
      tax_amount_ngn: "0.00",
      total_ngn: "5000.00",
      refund_method: "bank_transfer",
      refund_reference: "GTB-778",
      from_deposits_ngn: "5000.00",
      from_other_income_ngn: "0.00",
      from_credit_ngn: "0.00",
      from_sale_ngn: "0.00",
      paid_from_account_code: "1100",
      cancelled_order: false,
      payment_allocations: [{ payment_id: ids.p2, amount_ngn: "5000.00" }],
      client_idempotency_key: "idem-000001",
    },
  });
  // A legacy credit note that was issued (no money sent).
  await q(
    `INSERT INTO ${B}.credit_notes (credit_note_number, invoice_id, reason, total_ngn, status)
     VALUES ('FLH-CN-0001', $1, 'old', 2000, 'issued')`,
    [ids.invoice],
  );
  const t = await refundRepo.refundTotals({ brand: B, invoice_id: ids.invoice, order_id: ids.order });
  assert.equal(t.refunded_ngn, "5000.00");
  assert.equal(t.from_deposits_ngn, "5000.00");
  assert.equal(t.legacy_credit_ngn, "2000.00");
  assert.equal(t.refund_count, 1);

  // The idempotency index refuses a second refund with the same key.
  await assert.rejects(() =>
    refundRepo.insertRefund({
      brand: B,
      row: {
        credit_note_number: "FLH-RF-0002",
        invoice_id: ids.invoice,
        reason: "dup",
        subtotal_ngn: "1.00",
        tax_amount_ngn: "0.00",
        total_ngn: "1.00",
        refund_method: "cash",
        from_deposits_ngn: "0",
        from_other_income_ngn: "0",
        from_credit_ngn: "0",
        from_sale_ngn: "1",
        paid_from_account_code: "1000",
        client_idempotency_key: "idem-000001",
      },
    }),
  );

  const byOrder = await refundRepo.listRefunds({ brand: B, filters: { order_id: ids.order } });
  assert.equal(byOrder.meta.total, 2);
  const bySearch = await refundRepo.listRefunds({ brand: B, filters: { search: "yinka" } });
  assert.equal(bySearch.meta.total, 2);
  const byRef = await refundRepo.listRefunds({ brand: B, filters: { search: "GTB-778" } });
  assert.equal(byRef.data[0].credit_note_number, "FLH-RF-0001");
  assert.equal(byRef.data[0].order_number, "FLH-SO-0231");

  // The single-refund read (RefundDetail) names the order.
  const one = await invoicingRepo.findCreditNoteById({
    brand: B,
    id: byRef.data[0].credit_note_id,
  });
  assert.equal(one.order_number, "FLH-SO-0231");
  assert.equal(one.contact_name, "Yinka Adeyemi");
  assert.equal(one.kind, "refund");
});

test("invoice search works by customer name and order number (the COUNT has its joins)", async () => {
  const byName = await invoicingRepo.listInvoices({ brand: B, filters: { search: "yinka" } });
  assert.equal(byName.meta.total, 3);
  const byOrder = await invoicingRepo.listInvoices({ brand: B, filters: { search: "SO-0231" } });
  assert.equal(byOrder.meta.total, 1);
  assert.equal(byOrder.data[0].invoice_number, "FLH-INV-0159");
});

test("refundable filter: only paid / part-paid invoices, never drafts or ones awaiting payment", async () => {
  const r = await invoicingRepo.listInvoices({
    brand: B,
    filters: { search: "yinka", refundable: true },
  });
  assert.deepEqual(
    r.data.map((i) => i.invoice_number),
    ["FLH-INV-0159"],
  );
  assert.equal(r.meta.total, 1);
});

test("netSoldByOrder: what a cancelled order must give back, straight from the ledger", async () => {
  const stockRepo = require("../../src/modules/stock/stock.repo");
  const V1 = "11111111-1111-4111-8111-111111111111";
  const V2 = "22222222-2222-4222-8222-222222222222";
  const V3 = "33333333-3333-4333-8333-333333333333";
  const L1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const L2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const OTHER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  await q(
    `INSERT INTO ${B}.stock_movements (variant_id, location_id, movement_type, quantity, reference_type, reference_id, unit_cost_ngn) VALUES
       ($1, $4, 'sale',    -2, 'sales_order', $6, 50000),   -- two wigs drawn
       ($1, $4, 'sale',    -1, 'sales_order', $6, 56000),   -- a third, dearer
       ($1, $4, 'return',   1, 'sales_order', $6, 50000),   -- one already returned (Change Order)
       ($2, $5, 'sale',    -1, 'sales_order', $6, NULL),    -- sibling at another location, uncosted
       ($3, $4, 'sale',    -1, 'sales_order', $6, 9000),    -- fully returned already →
       ($3, $4, 'return',   1, 'sales_order', $6, 9000),    --   nothing left to give
       ($1, $4, 'reserve',  1, 'sales_order', $6, NULL),    -- holds are not sales
       ($1, $4, 'sale',    -5, 'sales_order', $7, 50000)    -- another order's sale`,
    [V1, V2, V3, L1, L2, ids.order, OTHER],
  );
  const rows = await stockRepo.netSoldByOrder({ brand: B, reference_id: ids.order });
  assert.deepEqual(
    rows.map((r) => [r.variant_id, r.location_id, r.sold, r.unit_cost_ngn]),
    [
      // 3 drawn − 1 returned = 2, at the sale-weighted cost (2×50k + 56k)/3
      [V1, L1, 2, "52000.00"],
      [V2, L2, 1, null],
    ],
  );
});
