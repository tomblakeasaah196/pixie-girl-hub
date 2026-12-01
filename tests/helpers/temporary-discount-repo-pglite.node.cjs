"use strict";

/**
 * Temporary discount — the ENGINE's own SQL against a real (embedded)
 * PostgreSQL: the repo, the planner and every read-side helper the bundle
 * and order paths rely on. A mocked client cannot catch a wrong column, a
 * placeholder-numbering slip or a NULL-handling mistake; this can.
 *
 * One miniature catalogue, one sale (₦20,000 off), followed end to end:
 *   plan → items → shelf (₦ + $ + was-price; wholesale + premiums untouched)
 *   → pre-sale reads (bundle components, styled variants, order lines)
 *   → a staff edit during the sale → edit-safe restore.
 *
 * Run directly:  node --test tests/helpers/temporary-discount-repo-pglite.node.cjs
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const read = (p) => fs.readFileSync(path.resolve(__dirname, "../..", p), "utf8");
const T102 = read("migrations/template/000102_business_temporary_discount.sql.template");
const T103 = read("migrations/template/000103_business_temporary_discount_v2.sql.template");

const B = "pixiegirl";
const FX = 1300;

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE SCHEMA IF NOT EXISTS ${B};
CREATE TABLE shared.users (user_id uuid PRIMARY KEY, email text);
CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TABLE ${B}.products (product_id uuid PRIMARY KEY, name text, catalogue_role text, product_type text NOT NULL DEFAULT 'physical');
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
  size_code text PRIMARY KEY, premium_ngn numeric(14,2) NOT NULL DEFAULT 0, premium_usd numeric(14,2)
);
CREATE TABLE ${B}.styled_lace_sizes (
  lace_code text PRIMARY KEY, premium_ngn numeric(14,2) NOT NULL DEFAULT 0, premium_usd numeric(14,2)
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
CREATE TABLE ${B}.catalogue_config (singleton boolean PRIMARY KEY DEFAULT true, usd_fx_rate numeric(14,4));
CREATE TABLE ${B}.sales_orders (order_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE ${B}.sales_order_lines (line_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
`;

// ids
const P_BASE = "10000000-0000-0000-0000-000000000001";
const P_RETAIL = "10000000-0000-0000-0000-000000000002";
const V_BASE = "20000000-0000-0000-0000-000000000001";
const V_RETAIL = "20000000-0000-0000-0000-000000000002";
const S_WIG = "30000000-0000-0000-0000-000000000001";
const S_CHEAP = "30000000-0000-0000-0000-000000000002";
const COL = "40000000-0000-0000-0000-000000000001";
const SV_PLAIN = "50000000-0000-0000-0000-000000000001"; // anchor + premiums
const SV_OVER = "50000000-0000-0000-0000-000000000002"; // override
const B_FIXED = "60000000-0000-0000-0000-000000000001";
const B_PCT = "60000000-0000-0000-0000-000000000002";
const SVC = "70000000-0000-0000-0000-000000000001";
const SVC_FLH = "70000000-0000-0000-0000-000000000002";
// A product typed 'service' (installation) — a SERVICE, priced by the services block.
const P_SVC = "10000000-0000-0000-0000-000000000003";
const V_SVC = "20000000-0000-0000-0000-000000000003";

async function fresh() {
  const pg = new PGlite();
  await pg.exec(FIXTURE);
  await pg.exec(T102.replaceAll("{{BUSINESS}}", B));
  await pg.exec(T103.replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000106_business_temporary_discount_services.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(`
    INSERT INTO ${B}.catalogue_config VALUES (true, ${FX});
    INSERT INTO ${B}.products VALUES ('${P_BASE}','Base wig','base'), ('${P_RETAIL}','Edge gel','retail');
    INSERT INTO ${B}.product_variants
      (variant_id, product_id, price_storefront_ngn, price_storefront_usd, price_pos_ngn, price_pos_usd,
       price_wholesale_ngn, price_wholesale_usd, price_partner_ngn, min_price_ngn)
    VALUES
      ('${V_BASE}','${P_BASE}', 300000, 230.77, 290000, 223.08, 200000, 153.85, 210000, 285000),
      ('${V_RETAIL}','${P_RETAIL}', 15000, 11.54, 15000, NULL, 9000, NULL, NULL, NULL);
    INSERT INTO ${B}.styled_products (styled_id, name, base_variant_id, base_product_id, retail_price_ngn, retail_price_usd)
    VALUES ('${S_WIG}','Boss Chick', '${V_BASE}', '${P_BASE}', 388000, 249.99),
           ('${S_CHEAP}','Mini', NULL, NULL, 18000, NULL);
    INSERT INTO ${B}.styled_product_colours VALUES ('${COL}','${S_WIG}', 10000, 7.69);
    INSERT INTO ${B}.styled_size_tiers VALUES ('M', 25000, 19.23);
    INSERT INTO ${B}.styled_lace_sizes VALUES ('13x4', 5000, 3.85);
    INSERT INTO ${B}.styled_product_variants
      (styled_variant_id, styled_id, colour_id, size_code, lace_code, price_override_ngn, price_override_usd)
    VALUES ('${SV_PLAIN}','${S_WIG}','${COL}','M','13x4', NULL, NULL),
           ('${SV_OVER}','${S_WIG}','${COL}','M',NULL, 450000, 300);
    INSERT INTO ${B}.bundle_offers (bundle_id, pricing_model, bundle_price_ngn, bundle_price_usd, discount_value)
    VALUES ('${B_FIXED}','fixed_bundle_price', 700000, 500, NULL),
           ('${B_PCT}','pct_off', 999999, NULL, 0.1);
    INSERT INTO shared.service_offerings VALUES
      ('${SVC}','${B}', 50000, 38.46, NULL, NULL),
      ('${SVC_FLH}','faitlynhair', 50000, 38.46, NULL, NULL);
    INSERT INTO ${B}.products (product_id, name, catalogue_role, product_type)
    VALUES ('${P_SVC}','Installation','base','service');
    INSERT INTO ${B}.product_variants
      (variant_id, product_id, price_storefront_ngn, price_storefront_usd, price_pos_ngn, price_pos_usd)
    VALUES ('${V_SVC}','${P_SVC}', 60000, 46.15, 60000, 46.15);
  `);
  return pg;
}

/** A pg-like client over PGlite (rowCount included), for ex(client) callers. */
const clientOf = (pg) => ({
  query: async (sql, params) => {
    const r = await pg.query(sql, params);
    return { ...r, rowCount: r.affectedRows ?? r.rows.length };
  },
});

const one = async (pg, sql, params) => (await pg.query(sql, params)).rows[0];

/** Start a sale through the service's own planner + the repo's writes. */
async function startSale(pg, client, run) {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const service = require("../../src/modules/catalogue/temporary-discount.service");
  const ins = await repo.insertRun({
    client,
    brand: B,
    status: "active",
    type: run.discount_type,
    value: run.value,
    rounding: run.rounding,
    fx: FX,
    period_start: new Date(Date.now() - 60e3).toISOString(),
    period_end: new Date(Date.now() + 864e5).toISOString(),
    bundle_mode: run.bundle_mode,
    bundle_discount_type: run.bundle_discount_type,
    bundle_value: run.bundle_value,
    service_mode: run.service_mode,
    service_discount_type: run.service_discount_type,
    service_value: run.service_value,
  });
  const full = { ...run, discount_id: ins.discount_id };
  const planned = await service.planCatalogue({ client, brand: B, run: full, lock: true });
  for (const { def, plan } of planned.sections) {
    if (!plan.items.length) continue;
    await repo.insertItems({ client, brand: B, discount_id: ins.discount_id, section: def.key, items: plan.items });
    await repo.writeSection({ client, brand: B, discount_id: ins.discount_id, def });
  }
  await repo.markStarted({
    client,
    brand: B,
    discount_id: ins.discount_id,
    rows_changed: planned.rows_changed,
    counts: planned.counts,
    below_floor: planned.below_floor,
    fx: FX,
  });
  return { discount_id: ins.discount_id, planned };
}

test("a ₦20,000 sale: ₦ + $ + was-price on website/POS; wholesale, premiums, bundles untouched", async () => {
  const pg = await fresh();
  const client = clientOf(pg);
  const { planned } = await startSale(pg, client, {
    discount_type: "amount",
    value: 20000,
    rounding: "exact",
    bundle_mode: "none",
  });

  const v = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_BASE]);
  assert.equal(Number(v.price_storefront_ngn), 280000);
  assert.equal(Number(v.price_pos_ngn), 270000);
  assert.equal(Number(v.price_storefront_usd), 215.39); // 230.77 × 280/300
  assert.equal(Number(v.price_pos_usd), 207.7); // 223.08 × 270/290 = 207.695
  assert.equal(Number(v.price_wholesale_ngn), 200000); // never touched
  assert.equal(Number(v.price_partner_ngn), 210000);
  assert.equal(Number(v.compare_at_price_ngn), 300000); // was-price
  assert.equal(Number(v.compare_at_price_usd), 230.77);

  // A retail (Care) SKU at ₦15,000 is below the ₦20,000 cut → left alone.
  const r = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_RETAIL]);
  assert.equal(Number(r.price_storefront_ngn), 15000);

  const s = await one(pg, `SELECT * FROM ${B}.styled_products WHERE styled_id = $1`, [S_WIG]);
  assert.equal(Number(s.retail_price_ngn), 368000);
  assert.equal(Number(s.retail_price_usd), 237.1);
  assert.equal(Number(s.compare_at_price_ngn), 388000);

  const over = await one(pg, `SELECT * FROM ${B}.styled_product_variants WHERE styled_variant_id = $1`, [SV_OVER]);
  assert.equal(Number(over.price_override_ngn), 430000);

  // Premium ladders untouched.
  const tier = await one(pg, `SELECT premium_ngn FROM ${B}.styled_size_tiers WHERE size_code = 'M'`);
  assert.equal(Number(tier.premium_ngn), 25000);

  // Bundle block "none": the fixed bundle keeps its price.
  const fixed = await one(pg, `SELECT bundle_price_ngn FROM ${B}.bundle_offers WHERE bundle_id = $1`, [B_FIXED]);
  assert.equal(Number(fixed.bundle_price_ngn), 700000);

  // Services keep their price by default (owner, Dec 2026): the Service
  // Catalogue AND a product typed 'service'.
  const svc = await pg.query(`SELECT business, base_price_ngn FROM shared.service_offerings ORDER BY business`);
  assert.equal(Number(svc.rows[0].base_price_ngn), 50000); // faitlynhair
  assert.equal(Number(svc.rows[1].base_price_ngn), 50000); // pixiegirl — untouched
  const install = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
  assert.equal(Number(install.price_storefront_ngn), 60000);
  assert.equal(Number(install.price_pos_ngn), 60000);
  assert.equal(Number(install.price_storefront_usd), 46.15);
  assert.equal(install.compare_at_price_ngn, null);
  assert.equal(planned.counts.services, 0);
  assert.equal(planned.counts.service_products, 0);

  assert.equal(planned.counts.bundles, 0);
  assert.ok(planned.below_floor >= 1); // the base wig went under its ₦285k floor
  await pg.close();
});

test("pre-sale reads: bundle components, styled variants and order lines see the price BEFORE the sale", async () => {
  const pg = await fresh();
  const client = clientOf(pg);
  const sql = require("../../src/modules/catalogue/temporary-discount.sql");
  const styledVariantsRepo = require("../../src/modules/catalogue/styled_variants.repo");
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const { discount_id } = await startSale(pg, client, {
    discount_type: "amount",
    value: 20000,
    rounding: "exact",
    bundle_mode: "same",
  });

  // presaleExpr — the expression every bundle component lookup uses.
  const pre = await one(
    pg,
    `SELECT ${sql.presaleExpr(B, "styled", "sp.styled_id", "retail_price_ngn", "sp.retail_price_ngn")} AS p,
            sp.retail_price_ngn AS now
       FROM ${B}.styled_products sp WHERE sp.styled_id = $1`,
    [S_WIG],
  );
  assert.equal(Number(pre.p), 388000);
  assert.equal(Number(pre.now), 368000);
  // A row the sale never touched reads its own value.
  const untouched = await one(
    pg,
    `SELECT ${sql.presaleExpr(B, "styled", "sp.styled_id", "retail_price_ngn", "sp.retail_price_ngn")} AS p
       FROM ${B}.styled_products sp WHERE sp.styled_id = $1`,
    [S_CHEAP],
  );
  assert.equal(Number(untouched.p), 18000);

  // bundleSaleCols — item-priced bundles carry the block's reduction; the
  // fixed bundle's own price was written instead (₦20,000 off once).
  const bundles = await pg.query(
    `SELECT b.bundle_id, b.bundle_price_ngn, ${sql.bundleSaleCols(B, "b.pricing_model")}
       FROM ${B}.bundle_offers b ORDER BY b.bundle_id`,
  );
  const fixed = bundles.rows.find((r) => r.bundle_id === B_FIXED);
  const pct = bundles.rows.find((r) => r.bundle_id === B_PCT);
  assert.equal(Number(fixed.bundle_price_ngn), 680000);
  assert.equal(fixed.sale_reduction_type, null);
  assert.equal(pct.sale_reduction_type, "amount");
  assert.equal(Number(pct.sale_reduction_value), 20000);

  // Styled variant effective prices now and before the sale.
  const sp = await styledVariantsRepo.salePricesByIds({ client, brand: B, ids: [SV_PLAIN, SV_OVER] });
  assert.equal(Number(sp.get(SV_PLAIN).effective), 368000 + 10000 + 25000 + 5000);
  assert.equal(Number(sp.get(SV_PLAIN).presale_effective), 388000 + 10000 + 25000 + 5000);
  assert.equal(Number(sp.get(SV_OVER).effective), 430000);
  assert.equal(Number(sp.get(SV_OVER).presale_effective), 450000);

  // liveItemValues — what createOrder reads to record a line's pre-sale price.
  const live = await repo.liveItemValues({
    client,
    brand: B,
    keys: [
      { section: "variants", pk: V_BASE, col: "price_storefront_ngn" },
      { section: "variants", pk: V_RETAIL, col: "price_storefront_ngn" },
    ],
  });
  assert.equal(live.discount_id, discount_id);
  assert.deepEqual(live.values.get(`variants:${V_BASE}:price_storefront_ngn`), {
    before: "300000.00",
    after: "280000.00",
  });
  assert.equal(live.values.has(`variants:${V_RETAIL}:price_storefront_ngn`), false);
  assert.equal(await repo.liveRunId({ client, brand: B }), discount_id);
  await pg.close();
});

test("edit-safe restore: everything back to the exact pre-sale value, except what staff changed", async () => {
  const pg = await fresh();
  const client = clientOf(pg);
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const { discount_id } = await startSale(pg, client, {
    discount_type: "percentage",
    value: 10,
    rounding: "ninety_nine",
    bundle_mode: "own",
    bundle_discount_type: "amount",
    bundle_value: 50000,
  });
  // During the sale someone re-prices the styled wig on purpose.
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 395000 WHERE styled_id = $1`, [S_WIG]);

  const r = await repo.restoreRun({ client, brand: B, discount_id });
  assert.equal(r.kept_edits, 1);
  assert.ok(r.restored > 5);

  const s = await one(pg, `SELECT * FROM ${B}.styled_products WHERE styled_id = $1`, [S_WIG]);
  assert.equal(Number(s.retail_price_ngn), 395000); // their edit stands
  assert.equal(Number(s.retail_price_usd), 249.99); // the $ the sale wrote is restored
  assert.equal(s.compare_at_price_ngn, null); // was-price cleared again

  const v = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_BASE]);
  assert.equal(Number(v.price_storefront_ngn), 300000);
  assert.equal(Number(v.price_storefront_usd), 230.77);
  assert.equal(Number(v.price_pos_ngn), 290000);
  assert.equal(v.compare_at_price_ngn, null);

  const fixed = await one(pg, `SELECT * FROM ${B}.bundle_offers WHERE bundle_id = $1`, [B_FIXED]);
  assert.equal(Number(fixed.bundle_price_ngn), 700000);
  assert.equal(Number(fixed.bundle_price_usd), 500);

  // After the run is closed nothing reads as "pre-sale" any more.
  await repo.closeRun({ client, brand: B, discount_id, from: ["active"], status: "ended", reason: "expired" });
  const live = await repo.liveItemValues({
    client,
    brand: B,
    keys: [{ section: "variants", pk: V_BASE, col: "price_storefront_ngn" }],
  });
  assert.equal(live.discount_id, null);
  await pg.close();
});

test("a legacy (v1) run still restores from its JSON snapshot", async () => {
  const pg = await fresh();
  const client = clientOf(pg);
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_usd = 200 WHERE styled_id = $1`, [S_WIG]);
  const restored = await repo.restoreSnapshot({
    client,
    brand: B,
    snapshot: [
      {
        key: "styled",
        table: "styled_products",
        schema: B,
        pk: "styled_id",
        usd_cols: ["retail_price_usd"],
        rows: [{ pk: S_WIG, retail_price_usd: 249.99 }],
      },
    ],
  });
  assert.equal(restored, 1);
  const s = await one(pg, `SELECT retail_price_usd FROM ${B}.styled_products WHERE styled_id = $1`, [S_WIG]);
  assert.equal(Number(s.retail_price_usd), 249.99);
  await pg.close();
});

test("website cards: the from-price and its pre-sale twin (fromPriceLateral) during a sale", async () => {
  const pg = await fresh();
  const client = clientOf(pg);
  // The card lateral also filters on these flags.
  await pg.exec(`
    ALTER TABLE ${B}.styled_product_variants
      ADD COLUMN is_deleted boolean NOT NULL DEFAULT false,
      ADD COLUMN is_active boolean NOT NULL DEFAULT true;
    ALTER TABLE ${B}.styled_product_colours ADD COLUMN is_active boolean NOT NULL DEFAULT true;
  `);
  const { fromPriceLateral } = require("../../src/modules/storefront/storefront.repo");
  const card = async () =>
    one(
      pg,
      `SELECT fp.from_price_ngn, fp.presale_from_price_ngn, fp.from_price_usd, fp.presale_from_price_usd
         FROM ${B}.styled_products s ${fromPriceLateral(B)}
        WHERE s.styled_id = $1`,
      [S_WIG],
    );
  // No sale: the twin equals the price.
  const before = await card();
  assert.equal(Number(before.presale_from_price_ngn), Number(before.from_price_ngn));

  await startSale(pg, client, { discount_type: "amount", value: 20000, rounding: "exact", bundle_mode: "none" });
  const during = await card();
  // Cheapest variant: anchor 368k + 10k + 25k + 5k = 408k (the override 430k is dearer).
  assert.equal(Number(during.from_price_ngn), 408000);
  assert.equal(Number(during.presale_from_price_ngn), 428000);
  assert.ok(Number(during.presale_from_price_usd) > Number(during.from_price_usd));
  await pg.close();
});

test("services block: 'same' / 'own' put services on sale (this brand only) and the restore gives them back", async () => {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");

  // 'same' — the sale's ₦20,000 comes off services too.
  {
    const pg = await fresh();
    const client = clientOf(pg);
    const { discount_id, planned } = await startSale(pg, client, {
      discount_type: "amount",
      value: 20000,
      rounding: "exact",
      bundle_mode: "none",
      service_mode: "same",
    });
    const svc = await pg.query(`SELECT business, base_price_ngn, compare_at_price_ngn FROM shared.service_offerings ORDER BY business`);
    assert.equal(Number(svc.rows[0].base_price_ngn), 50000); // faitlynhair — another brand
    assert.equal(Number(svc.rows[1].base_price_ngn), 30000);
    assert.equal(Number(svc.rows[1].compare_at_price_ngn), 50000);
    const install = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
    assert.equal(Number(install.price_storefront_ngn), 40000);
    assert.equal(Number(install.price_pos_ngn), 40000);
    assert.equal(Number(install.compare_at_price_ngn), 60000);
    assert.equal(planned.counts.services, 1);
    assert.equal(planned.counts.service_products, 1);
    // The wig is still counted as a product, not a service.
    assert.equal(planned.counts.variants, 1);

    const run = await one(pg, `SELECT service_mode FROM ${B}.catalogue_temporary_discounts WHERE discount_id = $1`, [discount_id]);
    assert.equal(run.service_mode, "same");

    await repo.markExplicitUsd({ client });
    await repo.restoreRun({ client, brand: B, discount_id });
    const back = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
    assert.equal(Number(back.price_storefront_ngn), 60000);
    assert.equal(back.compare_at_price_ngn, null);
    const svcBack = await one(pg, `SELECT base_price_ngn FROM shared.service_offerings WHERE service_id = $1`, [SVC]);
    assert.equal(Number(svcBack.base_price_ngn), 50000);
    await pg.close();
  }

  // 'own' — services get their own 10%, products the ₦20,000.
  {
    const pg = await fresh();
    const client = clientOf(pg);
    await startSale(pg, client, {
      discount_type: "amount",
      value: 20000,
      rounding: "exact",
      bundle_mode: "none",
      service_mode: "own",
      service_discount_type: "percentage",
      service_value: 10,
    });
    const install = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
    assert.equal(Number(install.price_storefront_ngn), 54000);
    const svc = await one(pg, `SELECT base_price_ngn FROM shared.service_offerings WHERE service_id = $1`, [SVC]);
    assert.equal(Number(svc.base_price_ngn), 45000);
    const wig = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_BASE]);
    assert.equal(Number(wig.price_storefront_ngn), 280000);
    await pg.close();
  }
});

test("migration 000402: a sale LIVE at deploy gives its services back now (edit-safe, once); products stay on sale", async () => {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const M402 = read("migrations/000402_temporary_discount_services_block.sql");
  const pg = await fresh();
  const client = clientOf(pg);
  // The sale as the old engine ran it: services cut along with everything.
  const { discount_id, planned } = await startSale(pg, client, {
    discount_type: "amount",
    value: 20000,
    rounding: "exact",
    bundle_mode: "none",
    service_mode: "same",
  });
  const before = planned.rows_changed;
  // A second service the old engine also cut — then staff re-priced it by hand.
  await pg.query(`UPDATE shared.service_offerings SET base_price_ngn = 35000 WHERE service_id = $1`, [SVC]);

  await pg.exec(M402);

  // The installation variant: ₦ + $ + was-price back to pre-sale, exactly.
  const install = await one(pg, `SELECT * FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
  assert.equal(Number(install.price_storefront_ngn), 60000);
  assert.equal(Number(install.price_pos_ngn), 60000);
  assert.equal(Number(install.price_storefront_usd), 46.15);
  assert.equal(install.compare_at_price_ngn, null);
  // The Service Catalogue row staff changed mid-sale keeps their price…
  const svc = await one(pg, `SELECT base_price_ngn, compare_at_price_ngn FROM shared.service_offerings WHERE service_id = $1`, [SVC]);
  assert.equal(Number(svc.base_price_ngn), 35000);
  // …but its sale-written was-price is restored.
  assert.equal(svc.compare_at_price_ngn, null);

  // Products are still on sale.
  const wig = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_BASE]);
  assert.equal(Number(wig.price_storefront_ngn), 280000);

  // The run no longer holds any service item, and its counts follow.
  const left = await one(
    pg,
    `SELECT count(*)::int AS n FROM ${B}.catalogue_temporary_discount_items
      WHERE discount_id = $1 AND (section = 'services' OR pk = $2)`,
    [discount_id, V_SVC],
  );
  assert.equal(left.n, 0);
  const run = await one(pg, `SELECT rows_changed, counts FROM ${B}.catalogue_temporary_discounts WHERE discount_id = $1`, [discount_id]);
  assert.equal(run.rows_changed, before - 2);
  assert.equal(run.counts.services, 0);
  assert.equal(run.counts.service_products, 0);
  assert.equal(run.counts.variants, 1);

  // The pre-sale read for the installation no longer sees a sale.
  const live = await repo.liveItemValues({
    client,
    brand: B,
    keys: [{ section: "variants", pk: V_SVC, col: "price_storefront_ngn" }],
  });
  assert.equal(live.values.size, 0);

  // Re-running changes nothing (a staff edit after the deploy stands).
  await pg.query(`UPDATE ${B}.product_variants SET price_storefront_ngn = 65000 WHERE variant_id = $1`, [V_SVC]);
  await pg.exec(M402);
  const again = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
  assert.equal(Number(again.price_storefront_ngn), 65000);

  // The sale's own end restores the products and never touches the services.
  await repo.markExplicitUsd({ client });
  await repo.restoreRun({ client, brand: B, discount_id });
  const wigBack = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_BASE]);
  assert.equal(Number(wigBack.price_storefront_ngn), 300000);
  const end = await one(pg, `SELECT price_storefront_ngn FROM ${B}.product_variants WHERE variant_id = $1`, [V_SVC]);
  assert.equal(Number(end.price_storefront_ngn), 65000);
  await pg.close();
});
