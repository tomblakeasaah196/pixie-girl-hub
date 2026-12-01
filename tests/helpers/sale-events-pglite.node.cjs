"use strict";

/**
 * Sales → Sale Events — the report's money SQL against a real (embedded)
 * PostgreSQL, through the REAL service.
 *
 * One sale, a before-window of the same length, and orders in each:
 *   · cash collected counts only captured/authorised payments;
 *   · cancelled / draft orders never count;
 *   · the sale's orders are the ones stamped with it (not "anything in the
 *     window"), the before-period is the plain window;
 *   · savings, top products (with their savings) and bundles are summed right;
 *   · the day-by-day series lines day 1 of the sale up with day 1 before.
 *
 * Run directly:  node --test tests/helpers/sale-events-pglite.node.cjs
 */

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
  process.env.ENCRYPTION_KEY || "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const read = (p) => fs.readFileSync(path.resolve(__dirname, "../..", p), "utf8");
const B = "pixiegirl";

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE SCHEMA IF NOT EXISTS ${B};
CREATE TABLE shared.users (user_id uuid PRIMARY KEY, email text);
CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;
CREATE TABLE ${B}.styled_products (styled_id uuid PRIMARY KEY);
CREATE TABLE ${B}.bundle_offers (bundle_id uuid PRIMARY KEY, display_name text);
CREATE TABLE ${B}.sales_orders (
  order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status text NOT NULL, total_ngn numeric(14,2) NOT NULL, created_at timestamptz NOT NULL
);
CREATE TABLE ${B}.sales_order_lines (
  line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid,
  styled_id uuid, product_id uuid, product_name_snapshot text, quantity int,
  unit_price_ngn numeric(14,2), line_total_ngn numeric(14,2)
);
CREATE TABLE ${B}.sales_order_payments (
  payment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid,
  amount_ngn numeric(14,2), status text
);
`;

const S1 = "30000000-0000-0000-0000-000000000001";
const S2 = "30000000-0000-0000-0000-000000000002";
const BUNDLE = "60000000-0000-0000-0000-000000000001";
const DAY = 864e5;
let pg;
let saleId;
const start = new Date("2026-11-20T00:00:00+01:00"); // 3-day sale, Lagos days 20–22
const end = new Date("2026-11-23T00:00:00+01:00");

before(async () => {
  pg = new PGlite();
  await pg.exec(FIXTURE);
  await pg.exec(read("migrations/template/000102_business_temporary_discount.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000103_business_temporary_discount_v2.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000106_business_temporary_discount_services.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000104_business_temporary_discount_announce.sql.template").replaceAll("{{BUSINESS}}", B));
  const { rows } = await pg.query(
    `INSERT INTO ${B}.catalogue_temporary_discounts
       (status, snapshot_version, discount_type, value, period_start, period_end, started_at, reverted_at, revert_reason)
     VALUES ('ended', 2, 'amount', 20000, $1, $2, $1, $2, 'expired') RETURNING discount_id`,
    [start, end],
  );
  saleId = rows[0].discount_id;
  await pg.query(`INSERT INTO ${B}.bundle_offers VALUES ($1, 'Duo')`, [BUNDLE]);

  const order = async ({ at, status = "paid", total, sale = false, savings = 0, pays = [], lines = [] }) => {
    const { rows: o } = await pg.query(
      `INSERT INTO ${B}.sales_orders (status, total_ngn, created_at, temporary_discount_id, sale_savings_ngn)
       VALUES ($1, $2, $3, $4, $5) RETURNING order_id`,
      [status, total, at, sale ? saleId : null, savings],
    );
    for (const p of pays)
      await pg.query(`INSERT INTO ${B}.sales_order_payments (order_id, amount_ngn, status) VALUES ($1,$2,$3)`, [
        o[0].order_id,
        p.amount,
        p.status,
      ]);
    for (const l of lines)
      await pg.query(
        `INSERT INTO ${B}.sales_order_lines
           (order_id, styled_id, product_name_snapshot, quantity, unit_price_ngn, line_total_ngn,
            presale_unit_price_ngn, bundle_offer_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [o[0].order_id, l.styled_id || null, l.name, l.qty, l.unit, l.unit * l.qty, l.presale || null, l.bundle || null],
      );
  };

  // ── Sale orders (stamped) ──
  await order({
    at: new Date(start.getTime() + 2 * 3600e3), // day 1
    total: 736000,
    sale: true,
    savings: 40000,
    pays: [{ amount: 736000, status: "captured" }],
    lines: [{ styled_id: S1, name: "Boss Chick", qty: 2, unit: 368000, presale: 388000 }],
  });
  await order({
    at: new Date(start.getTime() + DAY + 3600e3), // day 2, part-paid
    status: "partially_paid",
    total: 600000,
    sale: true,
    savings: 0,
    pays: [
      { amount: 200000, status: "captured" },
      { amount: 999999, status: "failed" }, // never cash
    ],
    lines: [
      { styled_id: S2, name: "Mini", qty: 1, unit: 300000, bundle: BUNDLE },
      { styled_id: S1, name: "Boss Chick", qty: 1, unit: 300000, bundle: BUNDLE },
    ],
  });
  await order({
    at: new Date(start.getTime() + DAY + 7200e3), // cancelled — never counts
    status: "cancelled",
    total: 368000,
    sale: true,
    savings: 20000,
    pays: [{ amount: 368000, status: "captured" }],
    lines: [{ styled_id: S1, name: "Boss Chick", qty: 1, unit: 368000, presale: 388000 }],
  });
  // An order inside the window but NOT stamped (e.g. a legacy path) — not the sale's.
  await order({ at: new Date(start.getTime() + 3600e3), total: 50000, pays: [{ amount: 50000, status: "captured" }] });

  // ── Before window (3 days before the start) ──
  await order({
    at: new Date(start.getTime() - 3 * DAY + 3600e3), // before-day 1
    total: 388000,
    pays: [{ amount: 388000, status: "authorised" }],
    lines: [{ styled_id: S1, name: "Boss Chick", qty: 1, unit: 388000 }],
  });

  // The notifications table the 24-hour nudge dedupes against.
  await pg.exec(`CREATE TABLE shared.notifications (
    notification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, business text,
    type text NOT NULL, title text, reference_type text, reference_id uuid,
    created_at timestamptz NOT NULL DEFAULT now())`);

  // Swap the pool for PGlite before the service loads.
  const dbmod = require("../../src/config/database");
  dbmod.query = (sql, params) => pg.query(sql, params);
  dbmod.ex = (client) => (client ? client.query.bind(client) : dbmod.query);
  // Notifications land in the table (so the dedupe is real); executives stubbed.
  const stub = (rel, exports) => {
    const p = require.resolve(rel);
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub("../../src/services/notifications.service", {
    notify: async (n) => {
      await pg.query(
        `INSERT INTO shared.notifications (user_id, business, type, title, reference_type, reference_id)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [n.user_id, n.business, n.type, n.title, n.reference_type, n.reference_id],
      );
      return n;
    },
  });
  stub("../../src/shared/access/grants.repo", {
    listExecutives: async () => [{ user_id: "aaaaaaaa-0000-0000-0000-00000000000c" }],
  });
}, 120_000);

after(async () => {
  if (pg) await pg.close();
});

test("headline: cash = captured/authorised on the sale's live orders; vs the window before", async () => {
  const service = require("../../src/modules/sales/sale-events.service");
  const { report } = await service.getReport({ brand: B, discount_id: saleId, now: new Date("2026-11-28T12:00:00Z") });
  assert.equal(report.headline.orders, 2); // the cancelled + unstamped ones are out
  assert.equal(report.headline.cash_collected_ngn, 936000); // 736k + 200k (failed ₦999,999 is not cash)
  assert.equal(report.headline.order_value_ngn, 1336000);
  assert.equal(report.headline.units, 4);
  assert.equal(report.headline.savings_ngn, 40000);
  assert.equal(report.headline.average_order_ngn, 668000);
  assert.equal(report.before.orders, 1);
  assert.equal(report.before.cash_collected_ngn, 388000);
  // (936,000 − 388,000) / 388,000 = +141.2%
  assert.equal(report.deltas.cash_collected_pct, 141.2);
  assert.equal(report.window.days, 3);
});

test("day by day: sale days lined up with the days before", async () => {
  const service = require("../../src/modules/sales/sale-events.service");
  const { report } = await service.getReport({ brand: B, discount_id: saleId, now: new Date("2026-11-28T12:00:00Z") });
  assert.deepEqual(
    report.series.map((d) => [d.date, d.orders, d.cash_collected_ngn, d.before_date, d.before_orders, d.before_cash_collected_ngn]),
    [
      ["2026-11-20", 1, 736000, "2026-11-17", 1, 388000],
      ["2026-11-21", 1, 200000, "2026-11-18", 0, 0],
      ["2026-11-22", 0, 0, "2026-11-19", 0, 0],
    ],
  );
});

test("top products carry their sale savings; bundles are listed apart", async () => {
  const service = require("../../src/modules/sales/sale-events.service");
  const { report } = await service.getReport({ brand: B, discount_id: saleId, now: new Date("2026-11-28T12:00:00Z") });
  assert.deepEqual(report.top_products, [
    { item_id: S1, kind: "styled", name: "Boss Chick", units: 2, value_ngn: 736000, savings_ngn: 40000 },
  ]);
  assert.deepEqual(report.top_bundles, [
    { bundle_id: BUNDLE, name: "Duo", orders: 1, units: 2, value_ngn: 600000 },
  ]);
});

test("the cards list every sale with its headline", async () => {
  const service = require("../../src/modules/sales/sale-events.service");
  const list = await service.listEvents({ brand: B, now: new Date("2026-11-28T12:00:00Z") });
  assert.equal(list.length, 1);
  assert.equal(list[0].headline.cash_collected_ngn, 936000);
  assert.equal(list[0].cash_vs_before_pct, 141.2);
  assert.equal(list[0].status, "ended");
});

test("the 24-hour nudge fires once per end date — and again after the sale is extended", async () => {
  const alerts = require("../../src/modules/catalogue/temporary-discount.alerts");
  const now = new Date("2026-12-01T12:00:00Z");
  const { rows } = await pg.query(
    `INSERT INTO ${B}.catalogue_temporary_discounts
       (status, snapshot_version, discount_type, value, period_start, period_end, started_at)
     VALUES ('active', 2, 'percentage', 10, $1, $2, $1) RETURNING discount_id`,
    [new Date("2026-11-30T00:00:00Z"), new Date("2026-12-02T06:00:00Z")],
  );
  const id = rows[0].discount_id;
  assert.equal(await alerts.notifyEndingSoon({ brand: B, now }), 1);
  assert.equal(await alerts.notifyEndingSoon({ brand: B, now }), 0, "deduped");
  // Extended by three days: no nudge yet (not within 24h of the new end)…
  await pg.query(`UPDATE ${B}.catalogue_temporary_discounts SET period_end = $2 WHERE discount_id = $1`, [
    id,
    new Date("2026-12-05T06:00:00Z"),
  ]);
  assert.equal(await alerts.notifyEndingSoon({ brand: B, now }), 0);
  // …and one fresh nudge when the NEW end is a day away.
  const later = new Date("2026-12-04T12:00:00Z");
  assert.equal(await alerts.notifyEndingSoon({ brand: B, now: later }), 1);
  assert.equal(await alerts.notifyEndingSoon({ brand: B, now: later }), 0);
});
