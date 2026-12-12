"use strict";

/**
 * Embedded-PostgreSQL smoke for migration 000403 (shared.brand_tracking +
 * shared.order_ad_attribution). Applies the REAL migration file to a minimal
 * fixture of the tables it depends on, then checks the seed, the constraints
 * and idempotency. Run with: node --test tests/helpers/brand-tracking-migration-pglite.node.cjs
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { PGlite } = require("@electric-sql/pglite");

const migration = fs.readFileSync(
  path.resolve(__dirname, "../../migrations/000403_shared_brand_tracking.sql"),
  "utf8",
);

async function fixture() {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA shared;
    CREATE FUNCTION shared.fn_set_updated_at() RETURNS trigger AS $$
      BEGIN NEW.updated_at = now(); RETURN NEW; END; $$ LANGUAGE plpgsql;
    CREATE TABLE shared.users (user_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE shared.business_config (business_key text PRIMARY KEY);
    CREATE TABLE shared.landing_pages (
      business_key text PRIMARY KEY REFERENCES shared.business_config (business_key),
      published_config jsonb
    );
    INSERT INTO shared.business_config VALUES ('faitlynhair'), ('pixiegirl'), ('newbrand');
    -- faitlynhair: nothing published (must fall back to its seeded pixel)
    -- pixiegirl: published landing carries a pasted id with noise
    INSERT INTO shared.landing_pages VALUES
      ('pixiegirl', '{"seo":{"metaPixelId":"ID: 1234567890123456"}}');
  `);
  return db;
}

test("seeds each brand from its landing pixel; website starts OFF", async () => {
  const db = await fixture();
  await db.exec(migration);
  const { rows } = await db.query(
    `SELECT business_key, meta_pixel_id, website_enabled, landing_enabled,
            consent_mode, capi_enabled
       FROM shared.brand_tracking ORDER BY business_key`,
  );
  const by = Object.fromEntries(rows.map((r) => [r.business_key, r]));

  assert.equal(by.faitlynhair.meta_pixel_id, "2190655678008533");
  assert.equal(by.faitlynhair.landing_enabled, true);
  assert.equal(by.pixiegirl.meta_pixel_id, "1234567890123456");
  assert.equal(by.pixiegirl.landing_enabled, true);
  assert.equal(by.newbrand.meta_pixel_id, null);
  assert.equal(by.newbrand.landing_enabled, false);

  for (const r of rows) {
    assert.equal(r.website_enabled, false, "website pixel must not start firing on deploy");
    assert.equal(r.consent_mode, "eu_uk");
    assert.equal(r.capi_enabled, false);
  }
});

test("is idempotent and never overwrites an owner's later edit", async () => {
  const db = await fixture();
  await db.exec(migration);
  await db.exec(`UPDATE shared.brand_tracking
                    SET meta_pixel_id = '9999999999', website_enabled = true
                  WHERE business_key = 'faitlynhair'`);
  await db.exec(migration); // re-run
  const { rows } = await db.query(
    `SELECT meta_pixel_id, website_enabled FROM shared.brand_tracking
      WHERE business_key = 'faitlynhair'`,
  );
  assert.equal(rows[0].meta_pixel_id, "9999999999");
  assert.equal(rows[0].website_enabled, true);
});

test("constraints reject a bad pixel id, consent mode and CAPI status", async () => {
  const db = await fixture();
  await db.exec(migration);
  await assert.rejects(
    db.exec(`UPDATE shared.brand_tracking SET meta_pixel_id = 'abc' WHERE business_key = 'pixiegirl'`),
  );
  await assert.rejects(
    db.exec(`UPDATE shared.brand_tracking SET meta_pixel_id = '123' WHERE business_key = 'pixiegirl'`),
  );
  await assert.rejects(
    db.exec(`UPDATE shared.brand_tracking SET consent_mode = 'sometimes' WHERE business_key = 'pixiegirl'`),
  );
  await assert.rejects(
    db.exec(`INSERT INTO shared.order_ad_attribution (business, order_id, capi_status)
             VALUES ('pixiegirl', gen_random_uuid(), 'maybe')`),
  );
});

test("attribution is one row per order and updated_at moves on edit", async () => {
  const db = await fixture();
  await db.exec(migration);
  await db.exec(`INSERT INTO shared.order_ad_attribution (business, order_id, fbp)
                 VALUES ('faitlynhair', '11111111-1111-4111-8111-111111111111', 'fb.1.1700000000000.123')`);
  await assert.rejects(
    db.exec(`INSERT INTO shared.order_ad_attribution (business, order_id)
             VALUES ('faitlynhair', '11111111-1111-4111-8111-111111111111')`),
  );

  const before = (
    await db.query(`SELECT updated_at FROM shared.brand_tracking WHERE business_key = 'pixiegirl'`)
  ).rows[0].updated_at;
  await new Promise((r) => setTimeout(r, 15));
  await db.exec(`UPDATE shared.brand_tracking SET capi_enabled = true WHERE business_key = 'pixiegirl'`);
  const after = (
    await db.query(`SELECT updated_at FROM shared.brand_tracking WHERE business_key = 'pixiegirl'`)
  ).rows[0].updated_at;
  assert.ok(new Date(after) > new Date(before));
});
