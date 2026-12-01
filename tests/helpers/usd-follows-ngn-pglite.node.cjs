"use strict";

/**
 * "$ follows ₦" (migration 000401 + template 000105) against a real embedded
 * PostgreSQL — the trigger, the one-off deploy sync, a sale that is LIVE
 * across the deploy, and a sale started/ended by the real engine afterwards.
 *
 * Money rule under test: outside a sale, every followed $ price is exactly
 * ₦ ÷ the approved rate under its rounding (the rate tool's maths), the
 * moment the ₦ price is written. Care SKUs, a brand with no rate, and the two
 * bulk writers that set $ themselves (sale, rate tool) are left alone.
 *
 * Run directly:  node --test tests/helpers/usd-follows-ngn-pglite.node.cjs
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const read = (p) => fs.readFileSync(path.resolve(__dirname, "../..", p), "utf8");
const T102 = read("migrations/template/000102_business_temporary_discount.sql.template");
const T103 = read("migrations/template/000103_business_temporary_discount_v2.sql.template");
const T105 = read("migrations/template/000105_business_usd_follows_ngn.sql.template");
const M401 = read("migrations/000401_usd_follows_ngn.sql");

const B = "pixiegirl";
const FX = 1300;

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE SCHEMA IF NOT EXISTS ${B};
CREATE TABLE shared.users (user_id uuid PRIMARY KEY, email text);
CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TABLE ${B}.products (product_id uuid PRIMARY KEY, name text, catalogue_role text NOT NULL DEFAULT 'base', product_type text NOT NULL DEFAULT 'physical');
CREATE TABLE ${B}.product_variants (
  variant_id uuid PRIMARY KEY, product_id uuid REFERENCES ${B}.products(product_id),
  price_storefront_ngn numeric(14,2), price_storefront_usd numeric(14,2),
  price_pos_ngn numeric(14,2), price_pos_usd numeric(14,2),
  price_wholesale_ngn numeric(14,2), price_wholesale_usd numeric(14,2),
  price_partner_ngn numeric(14,2), price_partner_usd numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2),
  min_price_ngn numeric(14,2), is_default boolean DEFAULT true, display_order int DEFAULT 0
);
CREATE TABLE ${B}.styled_products (
  styled_id uuid PRIMARY KEY, name text, base_variant_id uuid, base_product_id uuid,
  retail_price_ngn numeric(14,2), retail_price_usd numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2),
  is_deleted boolean NOT NULL DEFAULT false, created_at timestamptz DEFAULT now()
);
CREATE TABLE ${B}.styled_product_colours (
  colour_id uuid PRIMARY KEY, styled_id uuid, premium_ngn numeric(14,2) NOT NULL DEFAULT 0, premium_usd numeric(14,2)
);
CREATE TABLE ${B}.styled_size_tiers (
  size_code text PRIMARY KEY, premium_ngn numeric(14,2) NOT NULL DEFAULT 0, premium_usd numeric(14,2),
  tier_id uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE TABLE ${B}.styled_lace_sizes (
  lace_code text PRIMARY KEY, premium_ngn numeric(14,2) NOT NULL DEFAULT 0, premium_usd numeric(14,2),
  lace_id uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE TABLE ${B}.styled_product_variants (
  styled_variant_id uuid PRIMARY KEY, styled_id uuid, colour_id uuid, size_code text, lace_code text,
  price_override_ngn numeric(14,2), price_override_usd numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2)
);
CREATE TABLE ${B}.bundle_offers (
  bundle_id uuid PRIMARY KEY, pricing_model text, bundle_price_ngn numeric(14,2),
  bundle_price_usd numeric(14,2), discount_value numeric(14,4), is_active boolean DEFAULT true
);
CREATE TABLE shared.service_offerings (
  service_id uuid PRIMARY KEY, business text NOT NULL,
  base_price_ngn numeric(14,2), base_price_usd numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2)
);
CREATE TABLE ${B}.catalogue_config (
  singleton boolean PRIMARY KEY DEFAULT true, usd_fx_rate numeric(14,4),
  usd_fx_rate_applied_at timestamptz, usd_fx_rate_applied_by uuid
);
CREATE TABLE ${B}.catalogue_usd_reprice_runs (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), rate numeric(14,4) NOT NULL,
  rounding text NOT NULL DEFAULT 'exact', scope jsonb, rows_changed int, snapshot jsonb,
  applied_by uuid, applied_at timestamptz NOT NULL DEFAULT now(),
  is_undone boolean NOT NULL DEFAULT false, undone_at timestamptz, undone_by uuid
);
CREATE TABLE ${B}.sales_orders (order_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE ${B}.sales_order_lines (line_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
`;

// ids
const P_BASE = "10000000-0000-0000-0000-000000000001";
const P_CARE = "10000000-0000-0000-0000-000000000002";
const V_BASE = "20000000-0000-0000-0000-000000000001";
const V_CARE = "20000000-0000-0000-0000-000000000002";
const V_PARTNER = "20000000-0000-0000-0000-000000000003";
const S_WIG = "30000000-0000-0000-0000-000000000001";
const S_TYPO = "30000000-0000-0000-0000-000000000002"; // the ₦388 typo
const S_CHEAP = "30000000-0000-0000-0000-000000000003";
const COL = "40000000-0000-0000-0000-000000000001";
const SV_OVER = "50000000-0000-0000-0000-000000000001";
const B_FIXED = "60000000-0000-0000-0000-000000000001";
const SVC = "70000000-0000-0000-0000-000000000001";
const SVC_FLH = "70000000-0000-0000-0000-000000000002";

/** A catalogue whose $ prices are stale or blank (as on the live box today). */
async function seed(pg) {
  await pg.exec(FIXTURE);
  await pg.exec(T102.replaceAll("{{BUSINESS}}", B));
  await pg.exec(T103.replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000106_business_temporary_discount_services.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(`
    INSERT INTO ${B}.catalogue_config (singleton, usd_fx_rate) VALUES (true, ${FX});
    INSERT INTO ${B}.catalogue_usd_reprice_runs (rate, rounding, applied_at) VALUES
      (1500, 'whole', now() - interval '20 days'),
      (${FX}, 'exact', now() - interval '10 days');
    INSERT INTO ${B}.products VALUES ('${P_BASE}','Base wig','base'), ('${P_CARE}','Edge gel','retail');
    INSERT INTO ${B}.product_variants
      (variant_id, product_id, price_storefront_ngn, price_storefront_usd, price_pos_ngn, price_pos_usd,
       price_wholesale_ngn, price_wholesale_usd, price_partner_ngn, price_partner_usd)
    VALUES
      ('${V_BASE}','${P_BASE}', 300000, 200.00, 290000, NULL, 200000, 153.85, 210000, NULL),
      ('${V_CARE}','${P_CARE}', 30000, 12.00, 30000, 12.00, NULL, NULL, NULL, NULL),
      ('${V_PARTNER}','${P_BASE}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 99.00);
    INSERT INTO ${B}.styled_products (styled_id, name, base_variant_id, base_product_id, retail_price_ngn, retail_price_usd)
    VALUES ('${S_WIG}','Boss Chick', '${V_BASE}', '${P_BASE}', 388000, 249.99),
           ('${S_TYPO}','Classic pixie black', NULL, NULL, 388, NULL),
           ('${S_CHEAP}','Mini', NULL, NULL, 18000, NULL);
    INSERT INTO ${B}.styled_product_colours VALUES ('${COL}','${S_WIG}', 10000, 7.69);
    INSERT INTO ${B}.styled_size_tiers VALUES ('M', 25000, 19.23);
    INSERT INTO ${B}.styled_lace_sizes VALUES ('13x4', 5000, 5.00);
    INSERT INTO ${B}.styled_product_variants
      (styled_variant_id, styled_id, colour_id, size_code, lace_code, price_override_ngn, price_override_usd)
    VALUES ('${SV_OVER}','${S_WIG}','${COL}','M',NULL, 450000, 300);
    INSERT INTO ${B}.bundle_offers (bundle_id, pricing_model, bundle_price_ngn, bundle_price_usd, discount_value)
    VALUES ('${B_FIXED}','fixed_bundle_price', 700000, 500, NULL);
    INSERT INTO shared.service_offerings VALUES
      ('${SVC}','${B}', 50000, 40.00, NULL, NULL),
      ('${SVC_FLH}','faitlynhair', 50000, 40.00, NULL, NULL);
  `);
}

const deploy = async (pg) => {
  await pg.exec(M401); // migrate-shared (once)
  await pg.exec(T105.replaceAll("{{BUSINESS}}", B)); // repair pass (every deploy)
};

const num = (v) => (v === null || v === undefined ? null : Number(v));
const one = async (pg, sql, params) => (await pg.query(sql, params)).rows[0];
const styled = async (pg, id) =>
  one(pg, `SELECT * FROM ${B}.styled_products WHERE styled_id = $1`, [id]);

// ── The real engine over PGlite (same harness as temporary-sale-bundles) ──
let pg = null;
let activeTx = null;
const withRowCount = (r) => ({ ...r, rowCount: r.affectedRows ?? r.rows.length });

before(() => {
  const dbmod = require("../../src/config/database");
  dbmod.query = async (sql, params) => withRowCount(await (activeTx || pg).query(sql, params));
  dbmod.ex = (client) => (client ? client.query.bind(client) : dbmod.query);
  dbmod.transaction = async (fn) =>
    pg.transaction(async (tx) => {
      activeTx = tx;
      try {
        return await fn({ query: async (sql, params) => withRowCount(await tx.query(sql, params)) });
      } finally {
        activeTx = null;
      }
    });
  const stub = (rel, exports) => {
    const p = require.resolve(rel);
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub("../../src/middleware/audit", { audit: async () => {} });
  stub("../../src/modules/catalogue/catalogue.events", { emit: () => {} });
});

after(async () => {
  if (pg) await pg.close();
});

async function fresh() {
  if (pg) await pg.close();
  pg = new PGlite();
  await seed(pg);
  return pg;
}

const saleInput = (over = {}) => ({
  brand: B,
  user: null,
  discount_type: "percentage",
  value: 10,
  rounding: "exact",
  bundle_mode: "none",
  period_start: new Date(Date.now() - 60e3).toISOString(),
  period_end: new Date(Date.now() + 864e5).toISOString(),
  confirm: true,
  ...over,
});

// ─────────────────────────────────────────────────────────────

test("deploy: every followed $ becomes ₦ ÷ ₦1,300 (exact); Care, $-only and other brands untouched", async () => {
  await fresh();
  await deploy(pg);

  const cfg = await one(pg, `SELECT usd_rounding FROM ${B}.catalogue_config`);
  assert.equal(cfg.usd_rounding, "exact", "rounding of the LAST applied run, not an older one");

  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 298.46); // 388000/1300 (stale 249.99)
  assert.equal(num((await styled(pg, S_TYPO)).retail_price_usd), 0.3); // ₦388 typo → $0.30 (blank before)
  assert.equal(num((await styled(pg, S_CHEAP)).retail_price_usd), 13.85);

  const v = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_BASE]);
  assert.equal(num(v.price_storefront_usd), 230.77);
  assert.equal(num(v.price_pos_usd), 223.08); // was blank
  assert.equal(num(v.price_wholesale_usd), 153.85);
  assert.equal(num(v.price_partner_usd), 161.54); // was blank
  assert.equal(num(v.compare_at_price_usd), null, "no ₦ compare-at → no $ compare-at");

  const care = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_CARE]);
  assert.equal(num(care.price_storefront_usd), 12, "Care SKU keeps its hand-set $");
  const partnerOnly = await one(pg, `SELECT price_partner_usd FROM ${B}.product_variants WHERE variant_id = $1`, [V_PARTNER]);
  assert.equal(num(partnerOnly.price_partner_usd), 99, "a $-only price has no ₦ to follow — kept");

  assert.equal(num((await one(pg, `SELECT premium_usd FROM ${B}.styled_lace_sizes`)).premium_usd), 3.85);
  assert.equal(num((await one(pg, `SELECT premium_usd FROM ${B}.styled_size_tiers`)).premium_usd), 19.23);
  assert.equal(num((await one(pg, `SELECT price_override_usd FROM ${B}.styled_product_variants`)).price_override_usd), 346.15);
  assert.equal(num((await one(pg, `SELECT bundle_price_usd FROM ${B}.bundle_offers`)).bundle_price_usd), 538.46);
  assert.equal(num((await one(pg, `SELECT base_price_usd FROM shared.service_offerings WHERE service_id = $1`, [SVC])).base_price_usd), 38.46);
  assert.equal(num((await one(pg, `SELECT base_price_usd FROM shared.service_offerings WHERE service_id = $1`, [SVC_FLH])).base_price_usd), 40, "a brand not on this box is left alone");

  // Re-running both (repair runs the template every deploy) changes nothing.
  await deploy(pg);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 298.46);
});

test("the owner's example: fixing ₦388 → ₦388,000 gives $298.46 at once; new products, typed $, cleared ₦", async () => {
  await fresh();
  await deploy(pg);

  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 388000 WHERE styled_id = $1`, [S_TYPO]);
  assert.equal(num((await styled(pg, S_TYPO)).retail_price_usd), 298.46);

  // A form that sends the old $ alongside the new ₦ still gets the new $.
  await pg.query(
    `UPDATE ${B}.styled_products SET retail_price_ngn = 400000, retail_price_usd = 298.46 WHERE styled_id = $1`,
    [S_TYPO],
  );
  assert.equal(num((await styled(pg, S_TYPO)).retail_price_usd), 307.69);

  // A $ typed by hand is replaced by ₦ ÷ rate.
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_usd = 1 WHERE styled_id = $1`, [S_TYPO]);
  assert.equal(num((await styled(pg, S_TYPO)).retail_price_usd), 307.69);

  // An unrelated write leaves $ alone.
  await pg.query(`UPDATE ${B}.styled_products SET name = 'Renamed' WHERE styled_id = $1`, [S_TYPO]);
  assert.equal(num((await styled(pg, S_TYPO)).retail_price_usd), 307.69);

  // A new product: ₦ only → $ filled in.
  const NEW = "30000000-0000-0000-0000-0000000000aa";
  await pg.query(
    `INSERT INTO ${B}.styled_products (styled_id, name, retail_price_ngn, compare_at_price_ngn, compare_at_price_usd)
     VALUES ($1, 'New wig', 520000, 600000, 999)`,
    [NEW],
  );
  const n = await styled(pg, NEW);
  assert.equal(num(n.retail_price_usd), 400);
  assert.equal(num(n.compare_at_price_usd), 461.54);

  // Clearing the ₦ compare-at clears its $ (it was derived from it).
  await pg.query(`UPDATE ${B}.styled_products SET compare_at_price_ngn = NULL WHERE styled_id = $1`, [NEW]);
  assert.equal(num((await styled(pg, NEW)).compare_at_price_usd), null);

  // Premiums, overrides, bundles, services all follow.
  await pg.query(`UPDATE ${B}.styled_lace_sizes SET premium_ngn = 55000`);
  assert.equal(num((await one(pg, `SELECT premium_usd FROM ${B}.styled_lace_sizes`)).premium_usd), 42.31);
  await pg.query(`UPDATE ${B}.bundle_offers SET bundle_price_ngn = 650000`);
  assert.equal(num((await one(pg, `SELECT bundle_price_usd FROM ${B}.bundle_offers`)).bundle_price_usd), 500);
  await pg.query(`UPDATE shared.service_offerings SET base_price_ngn = 65000 WHERE service_id = $1`, [SVC]);
  assert.equal(num((await one(pg, `SELECT base_price_usd FROM shared.service_offerings WHERE service_id = $1`, [SVC])).base_price_usd), 50);

  // Care SKU: its own $ stays, whatever happens to its ₦.
  await pg.query(`UPDATE ${B}.product_variants SET price_storefront_ngn = 45000 WHERE variant_id = $1`, [V_CARE]);
  assert.equal(num((await one(pg, `SELECT price_storefront_usd FROM ${B}.product_variants WHERE variant_id = $1`, [V_CARE])).price_storefront_usd), 12);
});

test("no approved rate → $ stays as typed; the bulk writers' flag stands the trigger aside for their transaction only", async () => {
  await fresh();
  await deploy(pg);

  await pg.query(`UPDATE ${B}.catalogue_config SET usd_fx_rate = NULL`);
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 1000, retail_price_usd = 5 WHERE styled_id = $1`, [S_CHEAP]);
  assert.equal(num((await styled(pg, S_CHEAP)).retail_price_usd), 5);
  await pg.query(`UPDATE ${B}.catalogue_config SET usd_fx_rate = ${FX}`);

  await pg.transaction(async (tx) => {
    await tx.query(`SELECT set_config('pgh.usd_explicit', 'on', true)`);
    await tx.query(`UPDATE ${B}.styled_products SET retail_price_usd = 1.23 WHERE styled_id = $1`, [S_WIG]);
  });
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 1.23, "explicit write kept");
  // …and the next transaction follows ₦ again.
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 388000 WHERE styled_id = $1`, [S_WIG]);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 1.23, "₦ unchanged → no recompute");
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 390000 WHERE styled_id = $1`, [S_WIG]);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 300);
});

test("rounding parity: shared.usd_round = the rate tool's SQL (roundExpr) = its JS mirror (roundUsd)", async () => {
  await fresh();
  await deploy(pg);
  const { roundExpr } = require("../../src/modules/catalogue/usd-reprice.repo");
  const { roundUsd } = require("../../src/modules/catalogue/usd-reprice.service");
  const values = [0, 1, 388, 649.99, 1950, 18000, 388000, 1234567.89, 999999.99, 650.5, 1949.99];
  for (const rate of [1300, 1550, 1487.25]) {
    for (const rounding of ["exact", "whole", "ninety_nine"]) {
      for (const ngn of values) {
        const sql = await one(
          pg,
          `SELECT shared.usd_round($1::numeric, $2::numeric, $3) AS a, ${roundExpr("$1::numeric", "$2::numeric", rounding)} AS b`,
          [ngn, rate, rounding],
        );
        const js = roundUsd(ngn, rate, rounding);
        assert.equal(num(sql.a), num(sql.b), `SQL vs roundExpr ₦${ngn} @${rate} ${rounding}`);
        assert.equal(num(sql.a), js, `SQL vs JS ₦${ngn} @${rate} ${rounding}`);
      }
    }
  }
});

test("a sale LIVE across the deploy: its $ records are rewritten so the restore lands on ₦ ÷ rate", async () => {
  await fresh();
  const service = require("../../src/modules/catalogue/temporary-discount.service");
  const sql = require("../../src/modules/catalogue/temporary-discount.sql");

  // Before the deploy: a 10% sale over stale/blank $ prices.
  const run = await service.apply(saleInput());
  assert.equal(run.status, "active");
  assert.equal(num((await styled(pg, S_WIG)).retail_price_ngn), 349200);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 224.99); // stale 249.99 × 0.9

  await deploy(pg);

  // Shelf: $ = sale ₦ ÷ rate; the records agree with it.
  const wig = await styled(pg, S_WIG);
  assert.equal(num(wig.retail_price_usd), 268.62); // 349,200 ÷ 1,300
  const items = async (pk, col) =>
    one(
      pg,
      `SELECT before_value, after_value FROM ${B}.catalogue_temporary_discount_items
        WHERE discount_id = $1 AND pk = $2 AND col = $3`,
      [run.discount_id, pk, col],
    );
  assert.deepEqual(
    [num((await items(S_WIG, "retail_price_usd")).before_value), num((await items(S_WIG, "retail_price_usd")).after_value)],
    [298.46, 268.62],
  );
  // The item that had NO $ before the sale gets its $ record too.
  const cheap = await items(S_CHEAP, "retail_price_usd");
  assert.deepEqual([num(cheap.before_value), num(cheap.after_value)], [13.85, 12.46]);
  assert.equal(num((await styled(pg, S_CHEAP)).retail_price_usd), 12.46);

  // "Price before the sale" in $ (website was-price, bundle components).
  const pre = await one(
    pg,
    `SELECT ${sql.presaleExpr(B, "styled", "sp.styled_id", "retail_price_usd")} AS usd
       FROM ${B}.styled_products sp WHERE sp.styled_id = $1`,
    [S_WIG],
  );
  assert.equal(num(pre.usd), 298.46);

  // The sale ends: ₦ and $ back to exactly ₦ ÷ rate, nothing counted as an edit.
  const out = await service.undo({ brand: B, user: null, request_id: "t", discount_id: run.discount_id });
  assert.equal(out.kept_edits ?? 0, 0);
  const w = await styled(pg, S_WIG);
  assert.deepEqual([num(w.retail_price_ngn), num(w.retail_price_usd)], [388000, 298.46]);
  const c = await styled(pg, S_CHEAP);
  assert.deepEqual([num(c.retail_price_ngn), num(c.retail_price_usd)], [18000, 13.85]);
  assert.equal(num(w.compare_at_price_usd), null);
  const care = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_CARE]);
  assert.deepEqual([num(care.price_storefront_ngn), num(care.price_storefront_usd)], [30000, 12], "Care SKU back to its own $");
});

test("after the deploy: the engine's sale writes its own $; a staff ₦ edit mid-sale follows ₦ and is kept", async () => {
  await fresh();
  await deploy(pg);
  const service = require("../../src/modules/catalogue/temporary-discount.service");

  const run = await service.apply(saleInput());
  // The sale's $ is the planned one (₦-proportional, the sale's rounding) —
  // what the run recorded, so its restore and pre-sale reads stay exact.
  const wig = await styled(pg, S_WIG);
  const rec = await one(
    pg,
    `SELECT after_value FROM ${B}.catalogue_temporary_discount_items
      WHERE discount_id = $1 AND pk = $2 AND col = 'retail_price_usd'`,
    [run.discount_id, S_WIG],
  );
  assert.equal(num(wig.retail_price_ngn), 349200);
  assert.equal(num(wig.retail_price_usd), num(rec.after_value));
  assert.equal(num(wig.retail_price_usd), 268.61); // 298.46 × 0.9

  // Staff fix a price DURING the sale (no flag): its $ follows at once.
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 15000 WHERE styled_id = $1`, [S_CHEAP]);
  assert.equal(num((await styled(pg, S_CHEAP)).retail_price_usd), 11.54);

  const out = await service.undo({ brand: B, user: null, request_id: "t", discount_id: run.discount_id });
  assert.equal(out.kept_edits, 1, "one product edited during the sale");
  const w = await styled(pg, S_WIG);
  assert.deepEqual([num(w.retail_price_ngn), num(w.retail_price_usd)], [388000, 298.46]);
  const c = await styled(pg, S_CHEAP);
  assert.deepEqual([num(c.retail_price_ngn), num(c.retail_price_usd)], [15000, 11.54], "the edit stands, ₦ and $");
});

test("the rate tool with the trigger on: a new rate re-prices every $ and becomes the rule; undo goes back", async () => {
  await fresh();
  await deploy(pg);
  const usd = require("../../src/modules/catalogue/usd-reprice.service");
  const CEO = { user_id: null, is_ceo: true };

  await usd.apply({ brand: B, user: CEO, request_id: "t", rate: 1550, rounding: "whole", confirm: true });
  const cfg = await one(pg, `SELECT usd_fx_rate, usd_rounding FROM ${B}.catalogue_config`);
  assert.deepEqual([num(cfg.usd_fx_rate), cfg.usd_rounding], [1550, "whole"]);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 250); // 388000/1550 = 250.32 → 250
  // …and the next ₦ change follows the NEW rate + rounding.
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 400000 WHERE styled_id = $1`, [S_WIG]);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 258); // 258.06 → 258

  await usd.undo({ brand: B, user: CEO, request_id: "t" });
  const back = await one(pg, `SELECT usd_fx_rate, usd_rounding FROM ${B}.catalogue_config`);
  assert.deepEqual([num(back.usd_fx_rate), back.usd_rounding], [FX, "exact"], "the previous rate is in force again");
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 307.69, "re-derived from TODAY's ₦ at ₦1,300");
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 388000 WHERE styled_id = $1`, [S_WIG]);
  assert.equal(num((await styled(pg, S_WIG)).retail_price_usd), 298.46);
});
