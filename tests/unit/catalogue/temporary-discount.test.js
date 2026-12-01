"use strict";

/**
 * Temporary discount (a real ₦ + $ sale) — the pure money math, the SQL
 * helpers' guards, and the input validation.
 *
 * The planner here is the ONLY place the sale's numbers are decided; the
 * preview and the apply both run it, so these tests pin exactly what lands on
 * the shelf.
 */

const math = require("../../../src/modules/catalogue/temporary-discount.math");
const sql = require("../../../src/modules/catalogue/temporary-discount.sql");
const {
  previewSchema,
  applySchema,
  extendSchema,
} = require("../../../src/modules/catalogue/temporary-discount.validator");

const n = (d) => (d === null ? null : Number(d.toFixed(2)));
const pct = (v) => ({ type: "percentage", value: v });
const amt = (v) => ({ type: "amount", value: v });
const SECTION = (key) => sql.SECTION_BY_KEY.get(key);

describe("reduceNgn — the ₦ sale price", () => {
  test("percentage off, rounded to the kobo", () => {
    expect(n(math.reduceNgn(388000, pct(10)))).toBe(349200);
    expect(n(math.reduceNgn("355555", pct(15)))).toBe(302221.75);
  });

  test("a flat ₦ amount comes off every price above it", () => {
    expect(n(math.reduceNgn(388000, amt(20000)))).toBe(368000);
  });

  test("a sale never makes an item free or negative", () => {
    expect(math.reduceNgn(20000, amt(20000))).toBeNull();
    expect(math.reduceNgn(15000, amt(20000))).toBeNull();
    expect(math.reduceNgn(1000, pct(100))).toBeNull();
  });

  test("nothing to reduce → null", () => {
    expect(math.reduceNgn(null, pct(10))).toBeNull();
    expect(math.reduceNgn(0, pct(10))).toBeNull();
    expect(math.reduceNgn(1000, null)).toBeNull();
    expect(math.reduceNgn(1000, pct(0))).toBeNull();
  });
});

describe("followUsd — $ follows ₦ in proportion", () => {
  test("a hand-set $ price keeps its own ratio, not the FX rate", () => {
    // ₦388,000 ↔ $249.99 (hand-set). ₦20k off → × 368/388.
    expect(n(math.followUsd("249.99", "388000", math.reduceNgn(388000, amt(20000)), "exact"))).toBe(237.1);
  });

  test("rounding modes", () => {
    const after = math.reduceNgn(165000, pct(10)); // 148,500
    expect(n(math.followUsd(100, 165000, after, "exact"))).toBe(90);
    expect(n(math.followUsd(97.5, 165000, after, "whole"))).toBe(88);
    expect(n(math.followUsd(97.5, 165000, after, "ninety_nine"))).toBe(87.99);
  });

  test("never raises a dollar price (a .99 charm on a tiny cut)", () => {
    // $99.50, 0.1% off → 99.40 → charm 99.99 > 99.50 → kept at old → no change.
    const after = math.reduceNgn(100000, pct(0.1));
    expect(math.followUsd(99.5, 100000, after, "ninety_nine")).toBeNull();
  });

  test("no $ price, or no ₦ anchor → the $ stays as it is", () => {
    const after = math.reduceNgn(100000, pct(10));
    expect(math.followUsd(null, 100000, after)).toBeNull();
    expect(math.followUsd(60, null, after)).toBeNull();
    expect(math.followUsd(60, 0, after)).toBeNull();
  });
});

describe("compareAtFor — the 'was' price", () => {
  test("set to the pre-sale price", () => {
    expect(n(math.compareAtFor(null, 388000))).toBe(388000);
    expect(n(math.compareAtFor(350000, 388000))).toBe(388000);
  });
  test("an existing higher compare-at is kept", () => {
    expect(math.compareAtFor(450000, 388000)).toBeNull();
    expect(math.compareAtFor(388000, 388000)).toBeNull();
  });
});

describe("planSection — exactly what a sale writes", () => {
  test("base variants: website + POS in ₦ and $, compare-at from the website price, wholesale untouched", () => {
    const rows = [
      {
        pk: "v1",
        price_storefront_ngn: "388000.00",
        price_storefront_usd: "249.99",
        price_pos_ngn: "380000.00",
        price_pos_usd: null,
        compare_at_price_ngn: null,
        compare_at_price_usd: null,
        min_price_ngn: "370000.00",
      },
    ];
    const plan = math.planSection(SECTION("variants"), rows, amt(20000), "exact");
    const byCol = Object.fromEntries(plan.items.map((i) => [i.col, i]));
    expect(byCol.price_storefront_ngn).toEqual({ pk: "v1", col: "price_storefront_ngn", before: "388000.00", after: "368000.00" });
    expect(byCol.price_storefront_usd.after).toBe("237.10");
    expect(byCol.price_pos_ngn.after).toBe("360000.00");
    expect(byCol.price_pos_usd).toBeUndefined(); // no $ twin to follow
    expect(byCol.compare_at_price_ngn).toEqual({ pk: "v1", col: "compare_at_price_ngn", before: null, after: "388000.00" });
    expect(byCol.compare_at_price_usd.after).toBe("249.99");
    // Wholesale / partner are never part of the section.
    expect(plan.items.some((i) => /wholesale|partner/.test(i.col))).toBe(false);
    expect(plan.rows_changed).toBe(1);
    // ₦360,000 POS and ₦368,000 website are both under the ₦370k floor.
    expect(plan.below_floor).toBe(1);
  });

  test("a ₦ amount above one column only cuts the column it can (never takes POS negative)", () => {
    const rows = [
      {
        pk: "v2",
        price_storefront_ngn: "50000.00",
        price_storefront_usd: "30.00",
        price_pos_ngn: "15000.00",
        price_pos_usd: "9.00",
        compare_at_price_ngn: null,
        compare_at_price_usd: null,
      },
    ];
    const plan = math.planSection(SECTION("variants"), rows, amt(20000), "exact");
    const cols = plan.items.map((i) => i.col).sort();
    expect(cols).toEqual(
      ["compare_at_price_ngn", "compare_at_price_usd", "price_storefront_ngn", "price_storefront_usd"].sort(),
    );
    expect(plan.items.find((i) => i.col === "price_storefront_ngn").after).toBe("30000.00");
  });

  test("items at or below the ₦ amount are left alone and counted", () => {
    const rows = [
      { pk: "s1", retail_price_ngn: "15000", retail_price_usd: "10", compare_at_price_ngn: null, compare_at_price_usd: null },
      { pk: "s2", retail_price_ngn: "165000", retail_price_usd: "100", compare_at_price_ngn: null, compare_at_price_usd: null },
    ];
    const plan = math.planSection(SECTION("styled"), rows, amt(20000), "exact");
    expect(plan.rows_changed).toBe(1);
    expect(plan.excluded).toBe(1);
    expect(plan.items.every((i) => i.pk === "s2")).toBe(true);
  });

  test("bundles: only the fixed price, no compare-at; null reduction → untouched", () => {
    const rows = [{ pk: "b1", bundle_price_ngn: "900000", bundle_price_usd: "580" }];
    const none = math.planSection(SECTION("bundles"), rows, null, "exact");
    expect(none.items).toEqual([]);
    const once = math.planSection(SECTION("bundles"), rows, amt(20000), "exact");
    expect(once.items.map((i) => [i.col, i.after])).toEqual([
      ["bundle_price_ngn", "880000.00"],
      ["bundle_price_usd", "567.11"],
    ]);
  });
});

describe("services block", () => {
  test("serviceReductionFor: none (default) / same / own", () => {
    expect(math.serviceReductionFor({ discount_type: "amount", value: 20000 })).toBeNull();
    expect(math.serviceReductionFor({ service_mode: "none", discount_type: "amount", value: 20000 })).toBeNull();
    expect(math.serviceReductionFor({ service_mode: "same", discount_type: "amount", value: 20000 })).toEqual(
      amt(20000),
    );
    expect(
      math.serviceReductionFor({
        service_mode: "own",
        discount_type: "amount",
        value: 20000,
        service_discount_type: "percentage",
        service_value: "10",
      }),
    ).toEqual({ type: "percentage", value: 10 });
    // 'own' without its value falls back to keeping the price.
    expect(
      math.serviceReductionFor({ service_mode: "own", discount_type: "amount", value: 20000, service_discount_type: "amount" }),
    ).toBeNull();
  });
});

describe("bundle block", () => {
  test("bundleReductionFor: none / same / own", () => {
    expect(math.bundleReductionFor({ bundle_mode: "none", discount_type: "amount", value: 20000 })).toBeNull();
    expect(math.bundleReductionFor({ bundle_mode: "same", discount_type: "amount", value: 20000 })).toEqual(amt(20000));
    expect(
      math.bundleReductionFor({
        bundle_mode: "own",
        discount_type: "amount",
        value: 20000,
        bundle_discount_type: "percentage",
        bundle_value: "5",
      }),
    ).toEqual(pct(5));
  });

  test("applyBundleSaleReduction: a flat ₦ amount once per bundle, never free", () => {
    const r = math.applyBundleSaleReduction(600000, { sale_reduction_type: "amount", sale_reduction_value: "20000" });
    expect(n(r.price)).toBe(580000);
    expect(n(r.reduction)).toBe(20000);
    const free = math.applyBundleSaleReduction(15000, { sale_reduction_type: "amount", sale_reduction_value: "20000" });
    expect(n(free.price)).toBe(15000);
    expect(n(free.reduction)).toBe(0);
    const p = math.applyBundleSaleReduction(600000, { sale_reduction_type: "percentage", sale_reduction_value: 10 });
    expect(n(p.price)).toBe(540000);
    const off = math.applyBundleSaleReduction(600000, null);
    expect(n(off.reduction)).toBe(0);
  });
});

describe("SQL helpers", () => {
  test("presaleExpr reads the live run's before_value only while the shelf holds the sale price", () => {
    const s = sql.presaleExpr("pixiegirl", "styled", "sp.styled_id", "retail_price_ngn", "sp.retail_price_ngn");
    expect(s).toContain("pixiegirl.catalogue_temporary_discount_items");
    expect(s).toContain("tdr.status = 'active'");
    expect(s).toContain("tdi.after_value IS NOT DISTINCT FROM sp.retail_price_ngn");
  });

  test("presaleExpr refuses a column a sale never writes", () => {
    expect(() =>
      sql.presaleExpr("pixiegirl", "variants", "v.variant_id", "price_wholesale_ngn"),
    ).toThrow(/not a sale price column/);
    expect(() => sql.presaleExpr("pixiegirl", "styled", "x", "compare_at_price_ngn")).toThrow();
  });

  test("presaleExpr / bundleSaleCols refuse an unknown brand (identifier guard)", () => {
    expect(() => sql.presaleExpr("x; drop", "styled", "sp.styled_id", "retail_price_ngn")).toThrow();
    expect(() => sql.bundleSaleCols("nope", "b.pricing_model")).toThrow();
  });

  test("bundleSaleCols leaves fixed-price bundles to their written price", () => {
    const s = sql.bundleSaleCols("faitlynhair", "b.pricing_model");
    expect(s).toContain("b.pricing_model IS DISTINCT FROM 'fixed_bundle_price'");
    expect(s).toContain("AS sale_reduction_type");
    expect(s).toContain("AS sale_reduction_value");
    expect(s).toContain("snapshot_version >= 2");
  });

  test("wholesale/partner lists and premium ladders are not sale sections", () => {
    const cols = sql.SECTIONS.flatMap((d) => sql.sectionCols(d));
    expect(cols.some((c) => /wholesale|partner|premium/.test(c))).toBe(false);
    expect(sql.SECTIONS.map((d) => d.key)).toEqual(["variants", "styled", "styled_variants", "bundles", "services"]);
  });
});

describe("validation", () => {
  const future = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  const base = {
    discount_type: "amount",
    value: 20000,
    period_start: future(0),
    period_end: future(10),
  };

  test("defaults the bundle block to 'none' (bundles keep their normal price)", () => {
    const v = previewSchema.parse(base);
    expect(v.bundle_mode).toBe("none");
  });

  test("defaults the services block to 'none' (services keep their normal price)", () => {
    const v = previewSchema.parse(base);
    expect(v.service_mode).toBe("none");
  });

  test("services 'own' needs a type and a value; a services percentage must be below 100", () => {
    expect(() => previewSchema.parse({ ...base, service_mode: "own" })).toThrow();
    expect(() =>
      previewSchema.parse({ ...base, service_mode: "own", service_discount_type: "percentage", service_value: 100 }),
    ).toThrow();
    expect(() => previewSchema.parse({ ...base, service_mode: "sometimes" })).toThrow();
    expect(
      previewSchema.parse({ ...base, service_mode: "own", service_discount_type: "percentage", service_value: 10 })
        .service_value,
    ).toBe(10);
  });

  test("'own' needs a type and a value; a bundle percentage must be below 100", () => {
    expect(() => previewSchema.parse({ ...base, bundle_mode: "own" })).toThrow();
    expect(() =>
      previewSchema.parse({ ...base, bundle_mode: "own", bundle_discount_type: "percentage", bundle_value: 100 }),
    ).toThrow();
    expect(
      previewSchema.parse({ ...base, bundle_mode: "own", bundle_discount_type: "amount", bundle_value: 50000 }).bundle_value,
    ).toBe(50000);
  });

  test("percentage below 100, period in the future and after the start", () => {
    expect(() => previewSchema.parse({ ...base, discount_type: "percentage", value: 100 })).toThrow();
    // A same-day sale is valid (start of day → end of day); an end before the
    // start is not.
    expect(previewSchema.parse({ ...base, period_end: base.period_start }).period_end).toBeTruthy();
    expect(() => previewSchema.parse({ ...base, period_start: future(5), period_end: future(3) })).toThrow();
  });

  test("apply requires the confirmation; the old styled scope is refused", () => {
    expect(() => applySchema.parse(base)).toThrow();
    expect(applySchema.parse({ ...base, confirm: true }).confirm).toBe(true);
    expect(() => applySchema.parse({ ...base, confirm: true, styled_ids: [] })).toThrow();
  });

  test("extend takes a bare end date as the END of that day", () => {
    const v = extendSchema.parse({ period_end: "2030-01-31" });
    expect(new Date(v.period_end).getTime()).toBeGreaterThan(new Date("2030-01-31T12:00:00Z").getTime());
  });
});
