"use strict";

/**
 * Temporary discount × bundles, END TO END against a real (embedded)
 * PostgreSQL: the REAL service.apply() starts a ₦20,000 sale, then the REAL
 * bundle reads every channel uses are run against the shelf:
 *
 *   · retention bundle.repo (Catalogue, website cart + checkout, order links)
 *   · campaigns.bundles.repo (campaign landing + checkout)
 *   · storefront.repo listBundles / getBundleByCode (website bundle cards)
 *
 * They must all price components at their PRE-SALE price and give an
 * item-priced bundle the bundle block's reduction ONCE — never the items'
 * sale a second time. Then the REAL service.undo() restores the shelf.
 *
 * Only the pg pool (→ PGlite), audit and module events are swapped.
 *
 * Run directly:  node --test tests/helpers/temporary-sale-bundles-pglite.node.cjs
 */

// The service modules read config at load; give them inert test values.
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

CREATE TABLE ${B}.products (
  product_id uuid PRIMARY KEY, name text, product_code text, catalogue_role text DEFAULT 'base',
  product_type text NOT NULL DEFAULT 'physical'
);
CREATE TABLE ${B}.product_variants (
  variant_id uuid PRIMARY KEY, product_id uuid, sku text,
  price_storefront_ngn numeric(14,2), price_storefront_usd numeric(14,2),
  price_pos_ngn numeric(14,2), price_pos_usd numeric(14,2),
  price_wholesale_ngn numeric(14,2), price_partner_ngn numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2),
  min_price_ngn numeric(14,2), is_default boolean DEFAULT true, display_order int DEFAULT 0,
  is_active boolean DEFAULT true
);
CREATE TABLE ${B}.styled_products (
  styled_id uuid PRIMARY KEY, name text, styled_code text, slug text, status text DEFAULT 'live',
  primary_image_id uuid, base_product_id uuid, base_variant_id uuid, rewig_override text,
  retail_price_ngn numeric(14,2), retail_price_usd numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2),
  is_deleted boolean NOT NULL DEFAULT false, is_visible_storefront boolean DEFAULT true,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE ${B}.styled_product_colours (
  colour_id uuid PRIMARY KEY, styled_id uuid, is_default boolean DEFAULT true, display_order int DEFAULT 0,
  premium_ngn numeric(14,2) NOT NULL DEFAULT 0, premium_usd numeric(14,2)
);
CREATE TABLE ${B}.styled_product_variants (
  styled_variant_id uuid PRIMARY KEY, styled_id uuid,
  price_override_ngn numeric(14,2), price_override_usd numeric(14,2),
  compare_at_price_ngn numeric(14,2), compare_at_price_usd numeric(14,2)
);
CREATE TABLE ${B}.product_images (
  image_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), cdn_url text, file_path text,
  styled_colour_id uuid, styled_id uuid, product_id uuid, variant_id uuid,
  is_primary boolean DEFAULT false, display_order int DEFAULT 0
);
CREATE TABLE ${B}.bundle_offers (
  bundle_id uuid PRIMARY KEY, bundle_code text, display_name text, description text,
  pricing_model text, bundle_price_ngn numeric(14,2), bundle_price_usd numeric(14,2),
  discount_value numeric(14,4), buy_quantity int, get_quantity int, get_discount_pct numeric,
  qty_tiers jsonb, hero_image_url text, display_order int DEFAULT 0,
  is_active boolean DEFAULT true, is_visible_storefront boolean DEFAULT true,
  valid_from date, valid_to date, created_at timestamptz DEFAULT now()
);
CREATE TABLE ${B}.bundle_offer_products (
  bundle_product_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bundle_id uuid,
  product_id uuid, variant_id uuid, styled_id uuid, quantity int DEFAULT 1,
  role text DEFAULT 'core', display_order int DEFAULT 0
);
CREATE TABLE ${B}.sales_campaign_bundles (
  campaign_bundle_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), campaign_id uuid, bundle_id uuid,
  per_item_discount_ngn numeric, campaign_bundle_price_ngn numeric, display_order int DEFAULT 0,
  created_at timestamptz DEFAULT now()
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

const P = "10000000-0000-0000-0000-000000000001";
const V = "20000000-0000-0000-0000-000000000001"; // base wig ₦300,000
const S = "30000000-0000-0000-0000-000000000001"; // styled ₦388,000
const B_PCT = "60000000-0000-0000-0000-000000000001"; // 10% off, styled + base
const B_FIXED = "60000000-0000-0000-0000-000000000002"; // ₦650,000 fixed
const CAMPAIGN = "80000000-0000-0000-0000-000000000001";

let pg;
let activeTx = null;
const withRowCount = (r) => ({ ...r, rowCount: r.affectedRows ?? r.rows.length });

before(async () => {
  pg = new PGlite();
  await pg.exec(FIXTURE);
  await pg.exec(read("migrations/template/000102_business_temporary_discount.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000103_business_temporary_discount_v2.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(read("migrations/template/000106_business_temporary_discount_services.sql.template").replaceAll("{{BUSINESS}}", B));
  await pg.exec(`
    INSERT INTO ${B}.catalogue_config VALUES (true, 1300);
    INSERT INTO ${B}.products VALUES ('${P}','Base wig','BASE-1','base');
    INSERT INTO ${B}.product_variants (variant_id, product_id, price_storefront_ngn, price_storefront_usd, price_pos_ngn)
      VALUES ('${V}','${P}', 300000, 230.77, 300000);
    INSERT INTO ${B}.styled_products (styled_id, name, styled_code, slug, base_product_id, base_variant_id, retail_price_ngn, retail_price_usd)
      VALUES ('${S}','Boss Chick','STY-1','boss-chick','${P}','${V}', 388000, 249.99);
    INSERT INTO ${B}.bundle_offers (bundle_id, bundle_code, display_name, pricing_model, bundle_price_ngn, bundle_price_usd, discount_value)
      VALUES ('${B_PCT}','DUO','Duo','pct_off', NULL, NULL, 0.1),
             ('${B_FIXED}','PAIR','Pair','fixed_bundle_price', 650000, 500, NULL);
    INSERT INTO ${B}.bundle_offer_products (bundle_id, styled_id, quantity, display_order) VALUES
      ('${B_PCT}','${S}',1,0), ('${B_FIXED}','${S}',1,0);
    INSERT INTO ${B}.bundle_offer_products (bundle_id, variant_id, product_id, quantity, display_order) VALUES
      ('${B_PCT}','${V}','${P}',1,1), ('${B_FIXED}','${V}','${P}',1,1);
    INSERT INTO ${B}.sales_campaign_bundles (campaign_id, bundle_id) VALUES ('${CAMPAIGN}','${B_PCT}');
  `);

  // Swap the pool for PGlite before any module loads (see care-pglite-fixture).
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
}, 120_000);

after(async () => {
  if (pg) await pg.close();
});

test("a live sale with the bundle block on 'same' prices every bundle path the same way", async () => {
  const service = require("../../src/modules/catalogue/temporary-discount.service");
  const run = await service.apply({
    brand: B,
    user: null,
    discount_type: "amount",
    value: 20000,
    rounding: "exact",
    bundle_mode: "same",
    period_start: new Date(Date.now() - 60e3).toISOString(),
    period_end: new Date(Date.now() + 864e5).toISOString(),
    confirm: true,
  });
  assert.equal(run.status, "active");

  // The shelf: items are on sale…
  const s = (await pg.query(`SELECT retail_price_ngn FROM ${B}.styled_products`)).rows[0];
  assert.equal(Number(s.retail_price_ngn), 368000);
  // …and the fixed bundle's OWN price took the reduction once (650k → 630k).
  const fixed = (await pg.query(`SELECT bundle_price_ngn FROM ${B}.bundle_offers WHERE bundle_id = $1`, [B_FIXED])).rows[0];
  assert.equal(Number(fixed.bundle_price_ngn), 630000);

  // ── Retention engine (Catalogue, website cart/checkout, order links) ──
  const bundleRepo = require("../../src/modules/retention/bundle.repo");
  const bundleService = require("../../src/modules/retention/bundle.service");
  const comps = await bundleRepo.listComponents({ brand: B, bundle_id: B_PCT });
  assert.deepEqual(comps.map((c) => Number(c.unit_price_ngn)).sort(), [300000, 388000], "components at PRE-SALE prices");
  const duo = await bundleService.getBundle({ brand: B, id: B_PCT });
  // 688,000 − 10% = 619,200, then the block's ₦20,000 once → 599,200.
  assert.equal(duo.component_subtotal_ngn, 688000);
  assert.equal(duo.effective_price_ngn, 599200);
  assert.equal(duo.sale_reduction_ngn, 20000);
  assert.equal(duo.discount_ngn, 88800);
  const list = await bundleService.listBundles({ brand: B });
  const duoCard = list.find((b) => b.bundle_id === B_PCT);
  const pairCard = list.find((b) => b.bundle_id === B_FIXED);
  assert.equal(duoCard.effective_price_ngn, 599200, "list cards = detail = checkout");
  assert.equal(pairCard.effective_price_ngn, 630000);
  assert.equal(pairCard.sale_reduction_ngn, 0, "fixed bundle: its written price carries the sale");

  // ── Campaign engine ──
  const campaignRepo = require("../../src/modules/sales_campaigns/campaigns.bundles.repo");
  const items = await campaignRepo.listBundleItems({ brand: B, bundle_id: B_PCT });
  assert.deepEqual(items.map((c) => Number(c.unit_price_ngn)).sort(), [300000, 388000]);
  const link = await campaignRepo.getCampaignBundle({ brand: B, campaign_id: CAMPAIGN, bundle_id: B_PCT });
  assert.equal(link.sale_reduction_type, "amount");
  assert.equal(Number(link.sale_reduction_value), 20000);
  const campaignBundles = require("../../src/modules/sales_campaigns/campaigns.bundles.service");
  const live = campaignBundles.liveBundlePriceFromSource(link, 688000, 2);
  assert.equal(campaignBundles.withBundleSaleReduction(live, link), 599200, "campaign = website");

  // ── Website bundle cards (priced in the browser from these rows) ──
  const storefrontRepo = require("../../src/modules/storefront/storefront.repo");
  const cards = await storefrontRepo.listBundles({ brand: B });
  const duoRow = cards.find((b) => b.bundle_id === B_PCT);
  assert.deepEqual(duoRow.components.map((c) => Number(c.price_ngn)).sort(), [300000, 388000]);
  assert.equal(duoRow.sale_reduction_type, "amount");
  const detail = await storefrontRepo.getBundleByCode({ brand: B, code: "PAIR" });
  assert.equal(Number(detail.bundle_price_ngn), 630000);
  assert.equal(detail.sale_reduction_type, null);
});

test("a price staff change during the sale is the new truth for bundles too", async () => {
  await pg.query(`UPDATE ${B}.styled_products SET retail_price_ngn = 360000 WHERE styled_id = $1`, [S]);
  const bundleRepo = require("../../src/modules/retention/bundle.repo");
  const comps = await bundleRepo.listComponents({ brand: B, bundle_id: B_PCT });
  assert.ok(comps.some((c) => Number(c.unit_price_ngn) === 360000));
});

test("undo restores the shelf (edit-safe) and bundles are back to normal", async () => {
  const service = require("../../src/modules/catalogue/temporary-discount.service");
  const out = await service.undo({ brand: B, user: null });
  assert.equal(out.was, "active");
  assert.equal(out.kept_edits, 1); // the styled wig staff re-priced
  const v = (await pg.query(`SELECT price_storefront_ngn, compare_at_price_ngn FROM ${B}.product_variants`)).rows[0];
  assert.equal(Number(v.price_storefront_ngn), 300000);
  assert.equal(v.compare_at_price_ngn, null);
  const fixed = (await pg.query(`SELECT bundle_price_ngn, bundle_price_usd FROM ${B}.bundle_offers WHERE bundle_id = $1`, [B_FIXED])).rows[0];
  assert.equal(Number(fixed.bundle_price_ngn), 650000);
  assert.equal(Number(fixed.bundle_price_usd), 500);

  const bundleService = require("../../src/modules/retention/bundle.service");
  const duo = await bundleService.getBundle({ brand: B, id: B_PCT });
  assert.equal(duo.sale_reduction_ngn, 0);
  assert.equal(duo.effective_price_ngn, Math.round((300000 + 360000) * 0.9 * 100) / 100);

  // A scheduled sale changes nothing until its day, and cancels cleanly.
  const sched = await service.apply({
    brand: B,
    user: null,
    discount_type: "percentage",
    value: 10,
    rounding: "exact",
    bundle_mode: "none",
    period_start: new Date(Date.now() + 2 * 864e5).toISOString(),
    period_end: new Date(Date.now() + 5 * 864e5).toISOString(),
    confirm: true,
  });
  assert.equal(sched.status, "scheduled");
  const still = (await pg.query(`SELECT price_storefront_ngn FROM ${B}.product_variants`)).rows[0];
  assert.equal(Number(still.price_storefront_ngn), 300000);
  const status = await service.getStatus({ brand: B });
  assert.equal(status.active.status, "scheduled");
  const cancelled = await service.undo({ brand: B, user: null });
  assert.equal(cancelled.was, "scheduled");
  assert.equal(cancelled.rows_restored, 0);
});
