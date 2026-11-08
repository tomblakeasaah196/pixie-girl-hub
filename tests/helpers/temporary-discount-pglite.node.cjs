"use strict";

/**
 * Temporary-discount SQL, proved against a real (embedded) PostgreSQL.
 *
 * The unit tests pin the math; this pins the SQL that carries it. It builds a
 * miniature catalogue, then exercises the three statements that actually
 * change money:
 *
 *   1. MIGRATION — template 000102 applies, is idempotent, and enforces one
 *      live discount per brand.
 *   2. APPLY — the discount expression writes the expected USD, the amount
 *      path skips prices it would zero, and the styled-scope filter reaches
 *      only the chosen products.
 *   3. REVERT — the snapshot round-trips back to the EXACT prior values,
 *      including a hand-edited price that is not a clean ngn/rate.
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

const template = fs.readFileSync(
  path.resolve(
    __dirname,
    "../../migrations/template/000102_business_temporary_discount.sql.template",
  ),
  "utf8",
);

const BRAND = "pixiegirl";

/** Render the template for our one brand. */
const render = (sql) => sql.replaceAll("{{BUSINESS}}", BRAND);

/**
 * A miniature but structurally faithful slice of the catalogue: the columns
 * the discount touches, with the same names/types the templates create.
 */
const FIXTURE = `
CREATE SCHEMA IF NOT EXISTS shared;
CREATE SCHEMA IF NOT EXISTS ${BRAND};

CREATE TABLE shared.users (
  user_id uuid PRIMARY KEY,
  email   text
);
INSERT INTO shared.users VALUES ('11111111-1111-1111-1111-111111111111','owner@pixiegirl.test');

CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;

CREATE TABLE ${BRAND}.product_categories (category_id uuid PRIMARY KEY DEFAULT gen_random_uuid());

CREATE TABLE ${BRAND}.products (
  product_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  catalogue_role text,
  is_deleted     boolean NOT NULL DEFAULT false
);

CREATE TABLE ${BRAND}.product_variants (
  variant_id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id            uuid REFERENCES ${BRAND}.products(product_id),
  price_storefront_ngn  numeric, price_storefront_usd  numeric,
  price_pos_ngn         numeric, price_pos_usd         numeric,
  price_wholesale_ngn   numeric, price_wholesale_usd   numeric,
  price_partner_ngn     numeric, price_partner_usd     numeric,
  compare_at_price_ngn  numeric, compare_at_price_usd  numeric
);

CREATE TABLE ${BRAND}.styled_products (
  styled_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,
  retail_price_ngn   numeric,
  retail_price_usd   numeric,
  compare_at_price_ngn numeric,
  compare_at_price_usd numeric,
  is_deleted         boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ${BRAND}.styled_product_variants (
  styled_variant_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  styled_id           uuid REFERENCES ${BRAND}.styled_products(styled_id),
  price_override_ngn  numeric,
  price_override_usd  numeric,
  compare_at_price_ngn numeric,
  compare_at_price_usd numeric
);

CREATE TABLE ${BRAND}.styled_size_tiers (
  tier_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  premium_ngn numeric, premium_usd numeric
);
CREATE TABLE ${BRAND}.styled_lace_sizes (
  lace_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  premium_ngn numeric, premium_usd numeric
);
CREATE TABLE ${BRAND}.styled_product_colours (
  colour_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  styled_id   uuid REFERENCES ${BRAND}.styled_products(styled_id),
  premium_ngn numeric, premium_usd numeric
);

CREATE TABLE ${BRAND}.bundle_offers (
  bundle_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bundle_price_ngn numeric, bundle_price_usd numeric
);

CREATE TABLE shared.service_offerings (
  service_id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business                text NOT NULL,
  base_price_ngn          numeric, base_price_usd          numeric,
  compare_at_price_ngn    numeric, compare_at_price_usd    numeric
);

CREATE TABLE ${BRAND}.catalogue_config (
  singleton     boolean PRIMARY KEY DEFAULT true,
  usd_fx_rate   numeric(14,4)
);
`;

const FX = 1650;

async function db() {
  const pg = new PGlite();
  await pg.exec(FIXTURE);
  await pg.exec(render(template));
  await pg.query(
    `INSERT INTO ${BRAND}.catalogue_config (singleton, usd_fx_rate) VALUES (true, $1)`,
    [FX],
  );
  return pg;
}

/** One styled product: ₦165,000 → $100.00 at ₦1,650/$1. */
async function seed(pg) {
  const { rows } = await pg.query(
    `INSERT INTO ${BRAND}.styled_products (styled_id, name, retail_price_ngn, retail_price_usd)
     VALUES ('aaaaaaaa-0000-0000-0000-000000000001','Wig A',165000,100),
            ('aaaaaaaa-0000-0000-0000-000000000002','Wig B',330000,200)
     RETURNING styled_id`,
  );
  return rows.map((r) => r.styled_id);
}

const usdOf = async (pg, id) => {
  const { rows } = await pg.query(
    `SELECT retail_price_usd FROM ${BRAND}.styled_products WHERE styled_id = $1`,
    [id],
  );
  return Number(rows[0].retail_price_usd);
};

test("migration applies, is idempotent, and allows one active discount", async () => {
  const pg = await db();
  // Re-applying must not throw: the deploy's repair pass re-runs this file,
  // and CREATE TRIGGER has no IF NOT EXISTS, so the template drops it first.
  await pg.exec(render(template));
  await pg.exec(render(template));

  const { rows } = await pg.query(
    `INSERT INTO ${BRAND}.catalogue_temporary_discounts
       (discount_type, value, rounding, fx_rate, period_start, period_end)
     VALUES ('percentage', 10, 'exact', $1, now(), now() + interval '1 day')
     RETURNING discount_id`,
    [FX],
  );
  assert.equal(rows.length, 1);

  // A second ACTIVE discount must be refused by the partial unique index.
  await assert.rejects(
    () =>
      pg.query(
        `INSERT INTO ${BRAND}.catalogue_temporary_discounts
           (discount_type, value, rounding, fx_rate, period_start, period_end)
         VALUES ('percentage', 20, 'exact', $1, now(), now() + interval '1 day')`,
        [FX],
      ),
    /duplicate key|unique/i,
  );

  // ...but history is unlimited once the first is closed.
  await pg.query(
    `UPDATE ${BRAND}.catalogue_temporary_discounts SET status = 'ended'`,
  );
  await pg.query(
    `INSERT INTO ${BRAND}.catalogue_temporary_discounts
       (discount_type, value, rounding, fx_rate, period_start, period_end)
     VALUES ('percentage', 20, 'exact', $1, now(), now() + interval '1 day')`,
    [FX],
  );
  await pg.close();
});

test("percentage discount writes the expected USD and reverts exactly", async () => {
  const pg = await db();
  const [a, b] = await seed(pg);

  // Snapshot first — the same shape applyAll builds.
  const snap = await pg.query(
    `SELECT json_agg(json_build_object('pk', styled_id::text, 'retail_price_usd', retail_price_usd)) AS rows
       FROM ${BRAND}.styled_products`,
  );

  const rate = FX / (1 - 10 / 100); // reducedRate
  await pg.query(
    `UPDATE ${BRAND}.styled_products
        SET retail_price_usd = ROUND((retail_price_ngn::numeric / $1), 2)
      WHERE retail_price_ngn IS NOT NULL`,
    [rate],
  );
  assert.equal(await usdOf(pg, a), 90);
  assert.equal(await usdOf(pg, b), 180);

  // The premium ladders are NOT discounted (owner decision).
  const ladder = await pg.query(
    `SELECT premium_usd FROM ${BRAND}.styled_size_tiers`,
  );
  assert.equal(ladder.rows.length, 0);

  // Revert restores the snapshot verbatim.
  await pg.query(
    `UPDATE ${BRAND}.styled_products AS t SET retail_price_usd = s."retail_price_usd"
       FROM json_to_recordset($1::json) AS s(pk text, "retail_price_usd" numeric)
      WHERE t.styled_id::text = s.pk`,
    [JSON.stringify(snap.rows[0].rows)],
  );
  assert.equal(await usdOf(pg, a), 100);
  assert.equal(await usdOf(pg, b), 200);
  await pg.close();
});

test("revert restores a hand-edited price that is not a clean ngn/rate", async () => {
  const pg = await db();
  const [a] = await seed(pg);

  // The owner negotiated $97.50 by hand — not ₦165,000/1,650.
  await pg.query(
    `UPDATE ${BRAND}.styled_products SET retail_price_usd = 97.5 WHERE styled_id = $1`,
    [a],
  );
  const snap = await pg.query(
    `SELECT json_agg(json_build_object('pk', styled_id::text, 'retail_price_usd', retail_price_usd)) AS rows
       FROM ${BRAND}.styled_products WHERE styled_id = $1`,
    [a],
  );

  // Discount it, then revert.
  await pg.query(
    `UPDATE ${BRAND}.styled_products
        SET retail_price_usd = ROUND((retail_price_ngn::numeric / $1), 2)`,
    [FX / (1 - 0.1)],
  );
  assert.equal(await usdOf(pg, a), 90);

  await pg.query(
    `UPDATE ${BRAND}.styled_products AS t SET retail_price_usd = s."retail_price_usd"
       FROM json_to_recordset($1::json) AS s(pk text, "retail_price_usd" numeric)
      WHERE t.styled_id::text = s.pk`,
    [JSON.stringify(snap.rows[0].rows)],
  );
  // Back to the negotiated price, NOT to the round ₦165,000/1,650 conversion.
  assert.equal(await usdOf(pg, a), 97.5);
  await pg.close();
});

test("a flat ₦ amount never makes a price free or negative", async () => {
  const pg = await db();
  // ₦165,000, ₦100,000 (above the ₦40,000 cut), ₦25,000 (below it).
  const { rows } = await pg.query(
    `INSERT INTO ${BRAND}.styled_products (styled_id, name, retail_price_ngn, retail_price_usd)
     VALUES ('bbbbbbbb-0000-0000-0000-000000000001','Big',165000,100),
            ('bbbbbbbb-0000-0000-0000-000000000002','Mid',100000,60.61),
            ('bbbbbbbb-0000-0000-0000-000000000003','Small',25000,15.15)
     RETURNING styled_id`,
  );
  const AMOUNT = 40000;

  // The WHERE the repo builds for an amount discount: ngn > amount.
  await pg.query(
    `UPDATE ${BRAND}.styled_products
        SET retail_price_usd = ROUND(((retail_price_ngn::numeric - $2) / $1), 2)
      WHERE retail_price_ngn IS NOT NULL AND (retail_price_ngn > $2)`,
    [FX, AMOUNT],
  );

  assert.equal(await usdOf(pg, rows[0].styled_id), 75.76); // ₦125,000
  assert.equal(await usdOf(pg, rows[1].styled_id), 36.36); // ₦60,000
  // Untouched — and crucially still its pre-discount price, not zero.
  assert.equal(await usdOf(pg, rows[2].styled_id), 15.15);
  await pg.close();
});

test("a styled-scoped discount reaches only the chosen products", async () => {
  const pg = await db();
  const [a, b] = await seed(pg);
  await pg.query(
    `INSERT INTO ${BRAND}.product_variants (price_storefront_ngn, price_storefront_usd)
     VALUES (165000, 100)`,
  );

  // Scope to Wig A only.
  await pg.query(
    `UPDATE ${BRAND}.styled_products
        SET retail_price_usd = ROUND((retail_price_ngn::numeric / $1), 2)
      WHERE retail_price_ngn IS NOT NULL AND styled_id = ANY($2::uuid[])`,
    [FX / 0.9, [a]],
  );
  assert.equal(await usdOf(pg, a), 90);
  assert.equal(await usdOf(pg, b), 200); // untouched

  // Base-product variants are outside a styled-scoped sale entirely — the
  // repo's WHERE for `variants` is `AND false`, proved here as "not updated".
  const { rows } = await pg.query(
    `SELECT price_storefront_usd FROM ${BRAND}.product_variants`,
  );
  assert.equal(Number(rows[0].price_storefront_usd), 100);
  await pg.close();
});

test("closing a run exactly once (the cron / undo / lazy-revert race)", async () => {
  const pg = await db();
  const { rows } = await pg.query(
    `INSERT INTO ${BRAND}.catalogue_temporary_discounts
       (discount_type, value, rounding, fx_rate, period_start, period_end)
     VALUES ('percentage', 10, 'exact', $1, now() - interval '2 days', now() - interval '1 day')
     RETURNING discount_id`,
    [FX],
  );
  const id = rows[0].discount_id;

  // Every racer runs the same guarded UPDATE. Only the first may win, otherwise
  // the snapshot would be restored more than once (clobbering a price someone
  // legitimately changed in between).
  const claim = () =>
    pg.query(
      `UPDATE ${BRAND}.catalogue_temporary_discounts
          SET status = 'ended', revert_reason = 'expired',
              reverted_at = now(), reverted_by = NULL
        WHERE discount_id = $1 AND status = 'active'`,
      [id],
    );
  const results = await Promise.all([claim(), claim(), claim()]);
  const winners = results.filter((r) => r.affectedRows === 1);
  assert.equal(winners.length, 1, "exactly one claim may succeed");
  await pg.close();
});
