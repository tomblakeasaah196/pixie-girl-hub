"use strict";

/**
 * Temporary discount (a catalogue-wide sale) × bundles and order records.
 *
 * Owner rule: a bundle is priced by the sale's BUNDLE BLOCK, never by its
 * items' sale a second time. Every bundle engine (website/catalogue economics,
 * the order engine, campaign pricing) must agree on that, and an order must
 * record what the sale saved — exactly, never a guess.
 */

const { money } = require("../../../src/utils/money");
const saleRecord = require("../../../src/modules/sales/pricing/sale-record");
const {
  bundleDiscountParts,
  computeBundleDiscount,
} = require("../../../src/modules/sales/pricing/bundle");
const {
  computeBundleEconomics,
  quantityBundleDiscount,
} = require("../../../src/modules/retention/bundle.service");
const {
  withBundleSaleReduction,
  liveBundlePriceFromSource,
} = require("../../../src/modules/sales_campaigns/campaigns.bundles.service");

const n = (d) => Number(money(d).toFixed(2));
const items = (entries) => new Map(entries);

describe("sale-record — what an order line cost before the sale", () => {
  const live = items([
    ["variants:v1:price_storefront_ngn", { before: "300000.00", after: "280000.00" }],
    ["variants:v1:price_pos_ngn", { before: "290000.00", after: "270000.00" }],
    ["styled:s1:retail_price_ngn", { before: "388000.00", after: "368000.00" }],
    ["services:svc:base_price_ngn", { before: "50000.00", after: "30000.00" }],
  ]);
  const line = (li, unit, ctx = {}) => ({ li, unit: money(unit), ctx });

  test("a variant sold at the sale price records its pre-sale price (website or POS column)", () => {
    expect(n(saleRecord.presaleUnitFor({ b: line({ variant_id: "v1" }, 280000), items: live }))).toBe(300000);
    expect(n(saleRecord.presaleUnitFor({ b: line({ variant_id: "v1" }, 270000), items: live }))).toBe(290000);
  });

  test("a staff override or an untouched item records nothing", () => {
    expect(saleRecord.presaleUnitFor({ b: line({ variant_id: "v1" }, 250000), items: live })).toBeNull();
    expect(saleRecord.presaleUnitFor({ b: line({ variant_id: "v9" }, 1000), items: live })).toBeNull();
  });

  test("a bundle component never records line savings (the bundle block owns it)", () => {
    const b = line({ variant_id: "v1" }, 280000);
    b.bundleComponent = true;
    expect(saleRecord.presaleUnitFor({ b, items: live })).toBeNull();
  });

  test("styled lines: the exact variant (premiums + overrides), else the bare anchor", () => {
    const styledPrices = new Map([["sv1", { effective: "408000.00", presale_effective: "428000.00" }]]);
    const b = line({ variant_id: "base", styled_id: "s1", styled_variant_id: "sv1" }, 408000);
    expect(n(saleRecord.presaleUnitFor({ b, items: live, styledPrices }))).toBe(428000);
    const unstyled = line({ variant_id: "base", styled_id: "s1" }, 368000);
    expect(n(saleRecord.presaleUnitFor({ b: unstyled, items: live }))).toBe(388000);
    // A styled line priced off neither (a negotiated price) records nothing.
    const negotiated = line({ variant_id: "base", styled_id: "s1" }, 400000);
    expect(saleRecord.presaleUnitFor({ b: negotiated, items: live })).toBeNull();
  });

  test("services", () => {
    expect(
      n(saleRecord.presaleUnitFor({ b: line({}, 30000, { service_id: "svc" }), items: live })),
    ).toBe(50000);
  });

  test("bundleComponentUnit puts a component back to its pre-sale price", () => {
    // Order form: no price of its own → the channel's pre-sale price.
    const noPrice = line({ variant_id: "v1" }, 280000);
    expect(n(saleRecord.bundleComponentUnit({ b: noPrice, items: live, channel: "public_form" }))).toBe(300000);
    const pos = line({ variant_id: "v1" }, 270000);
    expect(n(saleRecord.bundleComponentUnit({ b: pos, items: live, channel: "pos" }))).toBe(290000);
    // Quick Sale: browser-priced at today's (sale) storefront price.
    const priced = line({ variant_id: "v1", unit_price_ngn: "280000" }, 280000);
    expect(n(saleRecord.bundleComponentUnit({ b: priced, items: live, channel: "walk_in" }))).toBe(300000);
    // A deliberate staff price is left alone.
    const staff = line({ variant_id: "v1", unit_price_ngn: "260000" }, 260000);
    expect(saleRecord.bundleComponentUnit({ b: staff, items: live, channel: "walk_in" })).toBeNull();
  });

  test("itemKeysFor asks only for the columns a line can be priced from", () => {
    expect(saleRecord.itemKeysFor({ li: { variant_id: "v1", styled_id: "s1" }, ctx: {} })).toEqual([
      { section: "variants", pk: "v1", col: "price_storefront_ngn" },
      { section: "variants", pk: "v1", col: "price_pos_ngn" },
      { section: "styled", pk: "s1", col: "retail_price_ngn" },
    ]);
    expect(saleRecord.itemKeysFor({ li: {}, ctx: { service_id: "x" } })).toEqual([
      { section: "services", pk: "x", col: "base_price_ngn" },
    ]);
  });
});

describe("order engine bundle discount (Quick Sale / order links)", () => {
  // Two components, priced pre-sale.
  const bundle = (over = {}) => ({
    pricing_model: "amount_off",
    discount_value: "10000",
    components: [
      { variant_id: "a", role: "core", quantity: 1 },
      { variant_id: "b", role: "core", quantity: 1 },
    ],
    ...over,
  });
  const built = [
    { li: { variant_id: "a", quantity: 1 }, ctx: { product_id: "pa" } },
    { li: { variant_id: "b", quantity: 1 }, ctx: { product_id: "pb" } },
    { li: { variant_id: "c", quantity: 1 }, ctx: { product_id: "pc" } },
  ];
  const preNetByIdx = [money(300000), money(200000), money(50000)];

  test("amount_off is ₦ off EACH unit (owner directive) — same as the website", () => {
    const d = computeBundleDiscount({ bundle: bundle(), built, preNetByIdx, quantityBundleDiscount });
    expect(n(d)).toBe(20000);
  });

  test("no sale → the sale part is zero", () => {
    const p = bundleDiscountParts({ bundle: bundle(), built, preNetByIdx, quantityBundleDiscount });
    expect(n(p.own)).toBe(20000);
    expect(n(p.sale)).toBe(0);
  });

  test("bundle block on an item-priced bundle: the reduction comes off AFTER its own discount, once", () => {
    const p = bundleDiscountParts({
      bundle: bundle({ sale_reduction_type: "amount", sale_reduction_value: "15000" }),
      built,
      preNetByIdx,
      quantityBundleDiscount,
    });
    expect(n(p.own)).toBe(20000);
    expect(n(p.sale)).toBe(15000);
    expect(n(p.total)).toBe(35000);
    const pct = bundleDiscountParts({
      bundle: bundle({ pricing_model: "pct_off", discount_value: "0.1", sale_reduction_type: "percentage", sale_reduction_value: 10 }),
      built,
      preNetByIdx,
      quantityBundleDiscount,
    });
    // 500,000 − 10% = 450,000; then 10% of that = 45,000.
    expect(n(pct.own)).toBe(50000);
    expect(n(pct.sale)).toBe(45000);
  });
});

describe("website / catalogue bundle economics", () => {
  test("an item-priced bundle takes the bundle block's reduction after its own discount", () => {
    const e = computeBundleEconomics({
      pricing_model: "pct_off",
      discount_value: "0.1",
      subtotal_ngn: 500000,
      units: 2,
      sale_reduction_type: "amount",
      sale_reduction_value: "20000",
    });
    expect(n(e.effective)).toBe(430000);
    expect(n(e.discount)).toBe(70000);
    expect(n(e.sale_reduction)).toBe(20000);
  });

  test("no sale → unchanged from before", () => {
    const e = computeBundleEconomics({ pricing_model: "amount_off", discount_value: "10000", subtotal_ngn: 500000, units: 2 });
    expect(n(e.effective)).toBe(480000);
    expect(n(e.sale_reduction)).toBe(0);
  });

  test("a fixed-price bundle carries no reduction (its own price was written by the sale)", () => {
    const e = computeBundleEconomics({ pricing_model: "fixed_bundle_price", bundle_price_ngn: 680000, subtotal_ngn: 776000, units: 2 });
    expect(n(e.effective)).toBe(680000);
    expect(n(e.sale_reduction)).toBe(0);
  });
});

describe("campaign bundle pricing", () => {
  test("withBundleSaleReduction mirrors the other engines", () => {
    const src = { src_pricing_model: "pct_off", src_discount_value: 0.1, sale_reduction_type: "amount", sale_reduction_value: 20000 };
    const base = liveBundlePriceFromSource(src, 500000, 2);
    expect(base).toBe(450000);
    expect(withBundleSaleReduction(base, src)).toBe(430000);
    expect(withBundleSaleReduction(base, { ...src, sale_reduction_type: null })).toBe(450000);
    expect(withBundleSaleReduction(null, src)).toBeNull();
  });
});
