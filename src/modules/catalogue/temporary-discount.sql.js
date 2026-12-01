/**
 * Temporary discount (a real ₦ + $ sale) — the shared SQL vocabulary.
 *
 * Two jobs:
 *
 *  1. SECTIONS — the catalogue selling prices a sale changes (website + POS
 *     only, owner decision; wholesale/partner lists and the size/lace/colour
 *     premium ladders are never touched). The repo reads and writes exactly
 *     these columns, and the math (temporary-discount.math#planSection) plans
 *     against the same definitions.
 *
 *  2. Read-side helpers every BUNDLE pricing path uses so a bundle is priced
 *     by the bundle block and never by its items' sale a second time:
 *       · presaleExpr     — a component's price as it was BEFORE the live sale
 *       · bundleSaleCols  — the reduction an item-priced bundle gets from the
 *                           bundle block (fixed-price bundles have their own
 *                           price written by the sale instead)
 *
 * Every identifier interpolated here is a code constant or a brand that has
 * passed assertBrand; nothing user-supplied reaches the SQL text.
 */

"use strict";

const { assertBrand } = require("../../config/brands");

/**
 * The sections a v2 sale writes. `prices` are [₦, $] pairs (the first pair is
 * the "was" price source); `compareAt` the compare-at pair; `floor` the column
 * holding the minimum price, when the section has one.
 */
const SECTIONS = [
  {
    key: "variants",
    table: "product_variants",
    pk: "variant_id",
    prices: [
      { ngn: "price_storefront_ngn", usd: "price_storefront_usd" },
      { ngn: "price_pos_ngn", usd: "price_pos_usd" },
    ],
    compareAt: { ngn: "compare_at_price_ngn", usd: "compare_at_price_usd" },
    floor: "min_price_ngn",
    // Variants of a product typed 'service' (Faitlyn installation /
    // maintenance) are SERVICES: the services block prices them, not the
    // sale's main reduction. They stay in this section (same table, same
    // "variants:" item keys every pre-sale read already uses).
    hasServiceRows: true,
  },
  {
    key: "styled",
    table: "styled_products",
    pk: "styled_id",
    prices: [{ ngn: "retail_price_ngn", usd: "retail_price_usd" }],
    compareAt: { ngn: "compare_at_price_ngn", usd: "compare_at_price_usd" },
  },
  {
    key: "styled_variants",
    table: "styled_product_variants",
    pk: "styled_variant_id",
    prices: [{ ngn: "price_override_ngn", usd: "price_override_usd" }],
    compareAt: { ngn: "compare_at_price_ngn", usd: "compare_at_price_usd" },
  },
  {
    // Fixed-price bundles only — the bundle block's reduction, once per
    // bundle. Item-priced bundles are reduced at checkout instead.
    key: "bundles",
    table: "bundle_offers",
    pk: "bundle_id",
    prices: [{ ngn: "bundle_price_ngn", usd: "bundle_price_usd" }],
    compareAt: null,
    where: "pricing_model = 'fixed_bundle_price'",
    bundle: true,
  },
  {
    // The Service Catalogue (revamp, bleach knots, custom style…) — priced by
    // the services block, like the service-typed product variants above.
    key: "services",
    service: true,
    table: "service_offerings",
    schema: "shared",
    brandScoped: true,
    pk: "service_id",
    prices: [{ ngn: "base_price_ngn", usd: "base_price_usd" }],
    compareAt: { ngn: "compare_at_price_ngn", usd: "compare_at_price_usd" },
  },
];

const SECTION_BY_KEY = new Map(SECTIONS.map((s) => [s.key, s]));

/** Every column a section writes (prices + compare-at), de-duplicated. */
function sectionCols(def) {
  const cols = [];
  for (const p of def.prices) {
    cols.push(p.ngn);
    if (p.usd) cols.push(p.usd);
  }
  if (def.compareAt) {
    cols.push(def.compareAt.ngn);
    if (def.compareAt.usd) cols.push(def.compareAt.usd);
  }
  return [...new Set(cols)];
}

/**
 * SQL boolean: is the product_variants row `alias` a variant of a product
 * typed 'service'? (Faitlyn installation / maintenance.)
 *
 * @param {string} brand
 * @param {string} alias  the product_variants alias, e.g. "t"
 * @returns {string}
 */
function serviceVariantExpr(brand, alias) {
  return `EXISTS (SELECT 1 FROM ${assertBrand(brand)}.products sp_svc
                   WHERE sp_svc.product_id = ${alias}.product_id
                     AND sp_svc.product_type = 'service')`;
}

/** Fully-qualified table for a section. */
function tableRef(brand, def) {
  return def.schema
    ? `${def.schema}.${def.table}`
    : `${assertBrand(brand)}.${def.table}`;
}

// The ₦ price columns a pre-sale lookup may read (before_value is never NULL
// for these — a sale only ever writes a price that existed).
const PRESALE_COLS = new Set(
  SECTIONS.flatMap((s) => s.prices.flatMap((p) => [`${s.key}:${p.ngn}`, `${s.key}:${p.usd}`])),
);

/**
 * SQL expression: the value of `col` on the `section` row `pkExpr` as it was
 * BEFORE the live sale — or `currentExpr` itself when no live sale changed it,
 * or when someone has edited it since the sale wrote it (their edit stands).
 *
 * @param {string} brand
 * @param {string} section     a SECTIONS key
 * @param {string} pkExpr      SQL for the row's uuid, e.g. "sp.styled_id"
 * @param {string} col         a price column of that section
 * @param {string} [currentExpr] SQL for the live value (default: same column)
 * @returns {string}
 */
function presaleExpr(brand, section, pkExpr, col, currentExpr) {
  if (!PRESALE_COLS.has(`${section}:${col}`))
    throw new Error(`presaleExpr: ${section}.${col} is not a sale price column`);
  const s = assertBrand(brand);
  const cur = currentExpr || col;
  return `COALESCE((
      SELECT tdi.before_value
        FROM ${s}.catalogue_temporary_discount_items tdi
        JOIN ${s}.catalogue_temporary_discounts tdr
          ON tdr.discount_id = tdi.discount_id AND tdr.status = 'active'
       WHERE tdi.section = '${section}'
         AND tdi.pk = ${pkExpr}
         AND tdi.col = '${col}'
         AND tdi.after_value IS NOT DISTINCT FROM ${cur}
       LIMIT 1), ${cur})`;
}

/**
 * Two select-list columns carrying the live sale's bundle-block reduction for
 * an ITEM-PRICED bundle row (NULL for fixed-price bundles — the sale wrote
 * their price — and when no v2 sale is live or the block says "don't").
 *
 * @param {string} brand
 * @param {string} pricingModelExpr  SQL for the bundle's pricing_model
 * @returns {string} "<type expr> AS sale_reduction_type, <value expr> AS sale_reduction_value"
 */
function bundleSaleCols(brand, pricingModelExpr) {
  const s = assertBrand(brand);
  const pick = (typeOrValue) => `(
      SELECT ${
        typeOrValue === "type"
          ? `CASE tdr.bundle_mode WHEN 'same' THEN tdr.discount_type
                                  WHEN 'own'  THEN tdr.bundle_discount_type END`
          : `CASE tdr.bundle_mode WHEN 'same' THEN tdr.value
                                  WHEN 'own'  THEN tdr.bundle_value END`
      }
        FROM ${s}.catalogue_temporary_discounts tdr
       WHERE tdr.status = 'active'
         AND tdr.snapshot_version >= 2
         AND ${pricingModelExpr} IS DISTINCT FROM 'fixed_bundle_price'
       LIMIT 1)`;
  return `${pick("type")} AS sale_reduction_type, ${pick("value")} AS sale_reduction_value`;
}

module.exports = {
  SECTIONS,
  SECTION_BY_KEY,
  sectionCols,
  tableRef,
  serviceVariantExpr,
  presaleExpr,
  bundleSaleCols,
};
