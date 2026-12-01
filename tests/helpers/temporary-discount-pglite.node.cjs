"use strict";

/**
 * Temporary discount — the MIGRATIONS, proved against a real (embedded)
 * PostgreSQL.
 *
 *   1. Templates 000102 + 000103 apply on a fresh brand, re-run cleanly (the
 *      deploy's repair pass re-runs them), and enforce: one OPEN sale per brand
 *      (scheduled and live can never coexist), the bundle block's shape, and
 *      the sale record columns on orders.
 *   2. Migration 000399 upgrades a LIVE legacy (USD-only) sale in place: its
 *      bundles get their pre-sale USD price back now (owner decision), and the
 *      bundles section leaves its snapshot so its own end-of-sale restore can
 *      never write them a second time. Running 000399 again changes nothing.
 *   3. The single-claim race on closing a run.
 *
 * Run directly (Jest's VM can't load PGlite's Wasm):
 *   node --test tests/helpers/temporary-discount-pglite.node.cjs
 * and via tests/unit/catalogue/temporary-discount-db.test.js.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const read = (p) => fs.readFileSync(path.resolve(__dirname, "../..", p), "utf8");
const T102 = read("migrations/template/000102_business_temporary_discount.sql.template");
const T103 = read("migrations/template/000103_business_temporary_discount_v2.sql.template");
const M399 = read("migrations/000399_business_temporary_discount_v2.sql");
const T104 = read("migrations/template/000104_business_temporary_discount_announce.sql.template");
const M400 = read("migrations/000400_temporary_discount_announcement.sql");

const BRAND = "pixiegirl";
const render = (sql) => sql.replaceAll("{{BUSINESS}}", BRAND);

/** The tables the templates reference, with their real column names. */
const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE SCHEMA IF NOT EXISTS ${BRAND};
CREATE TABLE shared.users (user_id uuid PRIMARY KEY, email text);
CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;
CREATE TABLE ${BRAND}.styled_products (styled_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE ${BRAND}.bundle_offers (
  bundle_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pricing_model text, bundle_price_ngn numeric, bundle_price_usd numeric
);
CREATE TABLE ${BRAND}.sales_orders (order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), total_ngn numeric);
CREATE TABLE ${BRAND}.sales_order_lines (line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid);
`;

async function db({ v2 = true } = {}) {
  const pg = new PGlite();
  await pg.exec(FIXTURE);
  await pg.exec(render(T102));
  if (v2) {
    await pg.exec(render(T103));
    await pg.exec(render(read("migrations/template/000106_business_temporary_discount_services.sql.template")));
  }
  return pg;
}

const insertRun = (pg, status, extra = "") =>
  pg.query(
    `INSERT INTO ${BRAND}.catalogue_temporary_discounts
       (status, discount_type, value, rounding, fx_rate, period_start, period_end ${extra ? "," + extra.split("=")[0] : ""})
     VALUES ($1, 'amount', 20000, 'exact', 1650, now(), now() + interval '1 day' ${extra ? "," + extra.split("=")[1] : ""})
     RETURNING discount_id`,
    [status],
  );

test("000102 + 000103 apply, re-run cleanly, and carry the v2 columns", async () => {
  const pg = await db();
  // The repair pass re-runs templates; both must be no-ops the second time.
  await pg.exec(render(T102));
  await pg.exec(render(T103));
  await pg.exec(render(T103));

  const cols = await pg.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = $1
        AND ((table_name = 'catalogue_temporary_discounts' AND column_name IN
               ('snapshot_version','started_at','bundle_mode','bundle_discount_type','bundle_value','kept_edits','below_floor_count'))
          OR (table_name = 'sales_orders' AND column_name IN ('temporary_discount_id','sale_savings_ngn'))
          OR (table_name = 'sales_order_lines' AND column_name IN ('presale_unit_price_ngn','bundle_offer_id')))`,
    [BRAND],
  );
  assert.equal(cols.rows.length, 11);
  const items = await pg.query(`SELECT to_regclass('${BRAND}.catalogue_temporary_discount_items') AS t`);
  assert.ok(items.rows[0].t);

  // A v2 run defaults: bundles keep their price; sale savings default to 0.
  const r = await insertRun(pg, "scheduled");
  const row = await pg.query(
    `SELECT bundle_mode, snapshot_version FROM ${BRAND}.catalogue_temporary_discounts WHERE discount_id = $1`,
    [r.rows[0].discount_id],
  );
  assert.equal(row.rows[0].bundle_mode, "none");
  const o = await pg.query(`INSERT INTO ${BRAND}.sales_orders (total_ngn) VALUES (1) RETURNING sale_savings_ngn`);
  assert.equal(Number(o.rows[0].sale_savings_ngn), 0);
  await pg.close();
});

test("one OPEN sale per brand: scheduled and live never coexist; history is free", async () => {
  const pg = await db();
  await insertRun(pg, "scheduled");
  await assert.rejects(() => insertRun(pg, "active"), /duplicate key|unique/i);
  await assert.rejects(() => insertRun(pg, "scheduled"), /duplicate key|unique/i);
  await pg.query(`UPDATE ${BRAND}.catalogue_temporary_discounts SET status = 'undone'`);
  await insertRun(pg, "active");
  await pg.query(`UPDATE ${BRAND}.catalogue_temporary_discounts SET status = 'ended' WHERE status = 'active'`);
  await insertRun(pg, "active");
  const n = await pg.query(`SELECT count(*)::int AS n FROM ${BRAND}.catalogue_temporary_discounts`);
  assert.equal(n.rows[0].n, 3);
  await pg.close();
});

test("the bundle block's shape is enforced by the database", async () => {
  const pg = await db();
  // 'own' without its own reduction is refused.
  await assert.rejects(
    () => insertRun(pg, "scheduled", "bundle_mode='own'"),
    /check constraint|violates/i,
  );
  // An unknown mode is refused.
  await assert.rejects(
    () => insertRun(pg, "scheduled", "bundle_mode='half'"),
    /check constraint|violates/i,
  );
  // A bundle percentage of 100+ is refused; a ₦ amount of any size is fine.
  await assert.rejects(
    () =>
      pg.query(
        `INSERT INTO ${BRAND}.catalogue_temporary_discounts
           (status, discount_type, value, period_start, period_end, bundle_mode, bundle_discount_type, bundle_value)
         VALUES ('scheduled','amount',20000, now(), now() + interval '1 day', 'own','percentage',100)`,
      ),
    /check constraint|violates/i,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.catalogue_temporary_discounts
       (status, discount_type, value, period_start, period_end, bundle_mode, bundle_discount_type, bundle_value)
     VALUES ('scheduled','amount',20000, now(), now() + interval '1 day', 'own','amount',150000)`,
  );
  // fx_rate is optional in v2 (the ₦ sale doesn't need a $ rate).
  const r = await pg.query(`SELECT fx_rate FROM ${BRAND}.catalogue_temporary_discounts`);
  assert.equal(r.rows[0].fx_rate, null);
  await pg.close();
});

test("000399 upgrades a LIVE legacy sale: bundles get their price back, once", async () => {
  const pg = await db({ v2: false });
  // Legacy live run: it discounted a bundle's USD (600 → 540) and a styled price.
  const { rows: b } = await pg.query(
    `INSERT INTO ${BRAND}.bundle_offers (pricing_model, bundle_price_ngn, bundle_price_usd)
     VALUES ('fixed_bundle_price', 990000, 540) RETURNING bundle_id`,
  );
  const bundleId = b[0].bundle_id;
  const snapshot = [
    { key: "styled", table: "styled_products", pk: "styled_id", usd_cols: ["retail_price_usd"], rows: [{ pk: "x", retail_price_usd: 100 }] },
    { key: "bundles", table: "bundle_offers", pk: "bundle_id", usd_cols: ["bundle_price_usd"], rows: [{ pk: bundleId, bundle_price_usd: 600 }] },
  ];
  await pg.query(
    `INSERT INTO ${BRAND}.catalogue_temporary_discounts
       (status, discount_type, value, rounding, fx_rate, period_start, period_end, rows_changed, snapshot, counts)
     VALUES ('active','percentage',10,'exact',1650, now() - interval '1 day', now() + interval '5 days', 2, $1::jsonb, $2::jsonb)`,
    [JSON.stringify(snapshot), JSON.stringify({ styled: 1, bundles: 1, total: 2 })],
  );

  await pg.exec(M399);

  const after = await pg.query(`SELECT bundle_price_usd FROM ${BRAND}.bundle_offers WHERE bundle_id = $1`, [bundleId]);
  assert.equal(Number(after.rows[0].bundle_price_usd), 600);
  const run = await pg.query(
    `SELECT snapshot, counts, rows_changed, snapshot_version, status FROM ${BRAND}.catalogue_temporary_discounts`,
  );
  assert.equal(run.rows[0].status, "active"); // the rest of the sale runs on
  assert.equal(run.rows[0].snapshot_version, 1);
  assert.deepEqual(run.rows[0].snapshot.map((e) => e.key), ["styled"]);
  assert.equal(run.rows[0].counts.bundles, 0);
  assert.equal(run.rows[0].counts.total, 1);
  assert.equal(run.rows[0].rows_changed, 1);

  // Someone edits the bundle afterwards; re-running 000399 must not touch it.
  await pg.query(`UPDATE ${BRAND}.bundle_offers SET bundle_price_usd = 555`);
  await pg.exec(M399);
  const again = await pg.query(`SELECT bundle_price_usd FROM ${BRAND}.bundle_offers`);
  assert.equal(Number(again.rows[0].bundle_price_usd), 555);
  // And the v2 tables landed on the legacy brand.
  const items = await pg.query(`SELECT to_regclass('${BRAND}.catalogue_temporary_discount_items') AS t`);
  assert.ok(items.rows[0].t);
  await pg.close();
});

test("closing a run exactly once (sweep / undo / lazy read race)", async () => {
  const pg = await db();
  const { rows } = await insertRun(pg, "active");
  const id = rows[0].discount_id;
  const claim = () =>
    pg.query(
      `UPDATE ${BRAND}.catalogue_temporary_discounts
          SET status = 'ended', revert_reason = 'expired', reverted_at = now()
        WHERE discount_id = $1 AND status = ANY($2::text[])`,
      [id, ["active"]],
    );
  const results = await Promise.all([claim(), claim(), claim()]);
  assert.equal(results.filter((r) => r.affectedRows === 1).length, 1);
  await pg.close();
});

test("000104 / 000400: announcement columns (re-runnable), status CHECK, AI feature registered once", async () => {
  const pg = await db();
  await pg.exec(`CREATE TABLE shared.ai_feature_flags (
    feature_key text NOT NULL UNIQUE, display_name text NOT NULL, description text,
    is_enabled boolean NOT NULL DEFAULT true, default_provider text NOT NULL DEFAULT 'deepseek',
    default_model text NOT NULL DEFAULT 'deepseek-chat', est_cost_per_call_ngn numeric)`);
  await pg.exec(render(T104));
  await pg.exec(render(T104)); // the repair pass re-runs it
  await pg.exec(M400);
  await pg.exec(M400);
  const flags = await pg.query(`SELECT feature_key, default_provider FROM shared.ai_feature_flags`);
  assert.deepEqual(flags.rows, [{ feature_key: "sale_announcement_ai", default_provider: "gemini" }]);
  const { rows } = await insertRun(pg, "active");
  await pg.query(
    `UPDATE ${BRAND}.catalogue_temporary_discounts SET announcement_status = 'sending', announcement_recipients = 120
      WHERE discount_id = $1`,
    [rows[0].discount_id],
  );
  await assert.rejects(
    () => pg.query(`UPDATE ${BRAND}.catalogue_temporary_discounts SET announcement_status = 'maybe'`),
    /check constraint|violates/i,
  );
  await pg.close();
});
