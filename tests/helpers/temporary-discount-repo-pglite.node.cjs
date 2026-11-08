"use strict";

/**
 * temporary-discount.repo against a real (embedded) PostgreSQL.
 *
 * The sibling fixture (temporary-discount-pglite.node.cjs) proves the TEMPLATE
 * and the shape of the money math. This one drives the repo's OWN SQL — the
 * real `applyAll`, `counts` and `restoreSnapshot` — against a live database,
 * which is the only way to catch a placeholder-numbering bug. That class of
 * bug is invisible to a mocked `ex()` and fatal in production (wrong column
 * bound, or "there is no parameter $3").
 *
 * Run directly:
 *   node --test tests/helpers/temporary-discount-repo-pglite.node.cjs
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { PGlite } = require("@electric-sql/pglite");

const BRAND = "pixiegirl";
const FX = 1650;

/** Point the repo's query runner at PGlite (see repo#setQueryRunner). */
function installDb(repo, pg) {
  repo.setQueryRunner(() => async (sql, params) => {
    if (process.env.DEBUG_DISCOUNT) {
      console.log("\nSQL:", sql.replace(/\s+/g, " ").slice(0, 90));
      console.log("PARAMS:", JSON.stringify(params)?.slice(0, 120));
    }
    const r = await pg.query(sql, params);
    if (process.env.DEBUG_DISCOUNT)
      console.log("-> rowCount:", r.rowCount, "affectedRows:", r.affectedRows);
    return r;
  });
  return { query: (sql, params) => pg.query(sql, params) };
}

const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE SCHEMA IF NOT EXISTS ${BRAND};
CREATE TABLE shared.users (user_id uuid PRIMARY KEY, email text);
CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TABLE ${BRAND}.products (
  product_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  catalogue_role text
);
CREATE TABLE ${BRAND}.product_variants (
  variant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid REFERENCES ${BRAND}.products(product_id),
  price_storefront_ngn numeric, price_storefront_usd numeric,
  price_pos_ngn numeric, price_pos_usd numeric,
  price_wholesale_ngn numeric, price_wholesale_usd numeric,
  price_partner_ngn numeric, price_partner_usd numeric,
  compare_at_price_ngn numeric, compare_at_price_usd numeric
);
CREATE TABLE ${BRAND}.styled_products (
  styled_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  retail_price_ngn numeric, retail_price_usd numeric,
  compare_at_price_ngn numeric, compare_at_price_usd numeric,
  is_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ${BRAND}.styled_product_variants (
  styled_variant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  styled_id uuid REFERENCES ${BRAND}.styled_products(styled_id),
  price_override_ngn numeric, price_override_usd numeric,
  compare_at_price_ngn numeric, compare_at_price_usd numeric
);
CREATE TABLE ${BRAND}.styled_size_tiers (
  tier_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  premium_ngn numeric, premium_usd numeric
);
CREATE TABLE ${BRAND}.styled_lace_sizes (
  lace_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  premium_ngn numeric, premium_usd numeric
);
CREATE TABLE ${BRAND}.styled_product_colours (
  colour_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  styled_id uuid REFERENCES ${BRAND}.styled_products(styled_id),
  premium_ngn numeric, premium_usd numeric
);
CREATE TABLE ${BRAND}.bundle_offers (
  bundle_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bundle_price_ngn numeric, bundle_price_usd numeric
);
CREATE TABLE shared.service_offerings (
  service_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business text NOT NULL,
  base_price_ngn numeric, base_price_usd numeric,
  compare_at_price_ngn numeric, compare_at_price_usd numeric
);
CREATE TABLE ${BRAND}.catalogue_config (
  singleton boolean PRIMARY KEY DEFAULT true, usd_fx_rate numeric(14,4)
);
`;

async function fresh() {
  const pg = new PGlite();
  await pg.exec(FIXTURE);
  await pg.exec(
    fs
      .readFileSync(
        path.resolve(
          __dirname,
          "../../migrations/template/000102_business_temporary_discount.sql.template",
        ),
        "utf8",
      )
      .replaceAll("{{BUSINESS}}", BRAND),
  );
  await pg.query(
    `INSERT INTO ${BRAND}.catalogue_config (singleton, usd_fx_rate) VALUES (true, $1)`,
    [FX],
  );
  return pg;
}

const usdOf = async (pg, id) => {
  const { rows } = await pg.query(
    `SELECT retail_price_usd FROM ${BRAND}.styled_products WHERE styled_id = $1`,
    [id],
  );
  return Number(rows[0].retail_price_usd);
};

test("applyAll writes discounted prices, then restoreSnapshot puts them back", async () => {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const pg = await fresh();
  const client = installDb(repo, pg);

  // Two styled products, one base variant, one bundle, one service.
  const { rows: styled } = await pg.query(
    `INSERT INTO ${BRAND}.styled_products (styled_id, name, retail_price_ngn, retail_price_usd)
     VALUES ('aaaaaaaa-0000-0000-0000-000000000001','Wig A',165000,97.5),
            ('aaaaaaaa-0000-0000-0000-000000000002','Wig B',330000,200)
     RETURNING styled_id`,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.products (product_id, catalogue_role)
     VALUES ('cccccccc-0000-0000-0000-000000000001','base')`,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.product_variants
       (product_id, price_storefront_ngn, price_storefront_usd, price_pos_ngn, price_pos_usd)
     VALUES ('cccccccc-0000-0000-0000-000000000001', 165000, 100, 165000, 100)`,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.bundle_offers (bundle_price_ngn, bundle_price_usd) VALUES (330000, 200)`,
  );
  await pg.query(
    `INSERT INTO shared.service_offerings (business, base_price_ngn, base_price_usd)
     VALUES ($1, 165000, 100), ('faitlynhair', 165000, 100)`,
    [BRAND],
  );

  // ── Percentage: 10% off, whole catalogue ──
  const applied = await repo.applyAll({
    client,
    brand: BRAND,
    type: "percentage",
    value: 10,
    fx: FX,
    rounding: "exact",
    styledIds: null,
  });

  assert.equal(await usdOf(pg, styled[0].styled_id), 90);
  assert.equal(await usdOf(pg, styled[1].styled_id), 180);
  const { rows: v } = await pg.query(
    `SELECT price_storefront_usd, price_pos_usd FROM ${BRAND}.product_variants`,
  );
  assert.equal(Number(v[0].price_storefront_usd), 90);
  assert.equal(Number(v[0].price_pos_usd), 90);
  const { rows: b } = await pg.query(
    `SELECT bundle_price_usd FROM ${BRAND}.bundle_offers`,
  );
  assert.equal(Number(b[0].bundle_price_usd), 180);
  const { rows: s } = await pg.query(
    `SELECT business, base_price_usd FROM shared.service_offerings ORDER BY business`,
  );
  // Brand-scoped: services are SHARED, and only this brand's are repriced.
  assert.equal(Number(s[0].base_price_usd), 100); // faitlynhair — untouched
  assert.equal(Number(s[1].base_price_usd), 90); // pixiegirl — discounted

  // The premium ladders were never in scope.
  assert.equal(repo.TABLES.some((t) => t.key === "size_tiers"), false);
  assert.equal(applied.rows_changed > 0, true);

  // ── Revert: the exact prior values come back, hand-edited price included ──
  const restored = await repo.restoreSnapshot({
    client,
    brand: BRAND,
    snapshot: applied.snapshot,
  });
  assert.equal(restored > 0, true);
  assert.equal(await usdOf(pg, styled[0].styled_id), 97.5); // NOT 100
  assert.equal(await usdOf(pg, styled[1].styled_id), 200);
  const { rows: v2 } = await pg.query(
    `SELECT price_storefront_usd FROM ${BRAND}.product_variants`,
  );
  assert.equal(Number(v2[0].price_storefront_usd), 100);

  await pg.close();
});

test("applyAll honours the styled scope through the real WHERE builder", async () => {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const pg = await fresh();
  const client = installDb(repo, pg);

  const { rows: styled } = await pg.query(
    `INSERT INTO ${BRAND}.styled_products (styled_id, name, retail_price_ngn, retail_price_usd)
     VALUES ('aaaaaaaa-0000-0000-0000-000000000001','Wig A',165000,100),
            ('aaaaaaaa-0000-0000-0000-000000000002','Wig B',330000,200)
     RETURNING styled_id`,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.products (product_id, catalogue_role)
     VALUES ('cccccccc-0000-0000-0000-000000000001','base')`,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.product_variants
       (product_id, price_storefront_ngn, price_storefront_usd)
     VALUES ('cccccccc-0000-0000-0000-000000000001', 165000, 100)`,
  );

  await repo.applyAll({
    client,
    brand: BRAND,
    type: "percentage",
    value: 10,
    fx: FX,
    rounding: "exact",
    styledIds: [styled[0].styled_id],
  });

  assert.equal(await usdOf(pg, styled[0].styled_id), 90);
  assert.equal(await usdOf(pg, styled[1].styled_id), 200); // untouched

  // A styled-scoped sale must not touch base variants (the repo's `AND false`).
  const { rows: v } = await pg.query(
    `SELECT price_storefront_usd FROM ${BRAND}.product_variants`,
  );
  assert.equal(Number(v[0].price_storefront_usd), 100);

  await pg.close();
});

test("applyAll (amount) leaves prices at or below the ₦ cut alone", async () => {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const pg = await fresh();
  const client = installDb(repo, pg);

  const { rows } = await pg.query(
    `INSERT INTO ${BRAND}.styled_products (styled_id, name, retail_price_ngn, retail_price_usd)
     VALUES ('aaaaaaaa-0000-0000-0000-000000000001','Big',165000,100),
            ('aaaaaaaa-0000-0000-0000-000000000002','Small',25000,15.15)
     RETURNING styled_id`,
  );

  await repo.applyAll({
    client,
    brand: BRAND,
    type: "amount",
    value: 40000,
    fx: FX,
    rounding: "exact",
    styledIds: null,
  });

  assert.equal(await usdOf(pg, rows[0].styled_id), 75.76);
  // Not zero, not negative — untouched, exactly as previewUsd reports it.
  assert.equal(await usdOf(pg, rows[1].styled_id), 15.15);

  await pg.close();
});

test("counts() reflects the same scope the apply will write", async () => {
  const repo = require("../../src/modules/catalogue/temporary-discount.repo");
  const pg = await fresh();
  const client = installDb(repo, pg);

  await pg.query(
    `INSERT INTO ${BRAND}.styled_products (name, retail_price_ngn, retail_price_usd)
     VALUES ('Wig A',165000,100), ('Wig B',330000,200), ('Wig C',25000,15.15)`,
  );

  // All three carry an NGN anchor.
  const all = await repo.counts({ client, brand: BRAND });
  assert.equal(all.styled, 3);

  // An amount larger than one price narrows the run to the two that survive.
  const narrowed = await repo.counts({ client, brand: BRAND, minNgn: 40000 });
  assert.equal(narrowed.styled, 2);

  await pg.close();
});
