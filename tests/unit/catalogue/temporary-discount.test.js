"use strict";

/**
 * Temporary discount — the derivation math.
 *
 * The discount reuses the FX reprice tool's derivation (usd = ngn / rate), so
 * these pin the ONE thing that makes that reuse correct: for a percentage, the
 * reduced rate fx/(1-p/100) must produce exactly `plain USD × (1 - p/100)`, and
 * for a flat amount the ₦ cut must land on the NGN value BEFORE conversion.
 *
 * Mirrors usd-reprice.test.js: the SQL builder and the JS mirror are asserted
 * side by side so the two can't drift.
 */

const {
  reducedRate,
  amountRateFactor,
  discountExpr,
  previewUsd,
  TABLES,
} = require("../../../src/modules/catalogue/temporary-discount.repo");

const FX = 1650; // ₦ per $1 — the fixture rate the reprice tests use

describe("temporary discount — percentage off", () => {
  test("reducedRate divides out the percentage", () => {
    // 10% off at ₦1,650/$1 → a rate of ₦1,833.33…/$1, which is $90 on ₦165,000.
    expect(reducedRate(FX, 10)).toBeCloseTo(1833.3333, 4);
  });

  test("a 10% discount is exactly 10% off the plain conversion", () => {
    const ngn = 165000;
    const plain = previewUsd(ngn, FX, { type: "percentage", value: 0 });
    // value 0 is rejected by the validator; this only pins the baseline math.
    expect(plain.usd).toBe(100);
    const ten = previewUsd(ngn, FX, { type: "percentage", value: 10 });
    expect(ten.usd).toBe(90);
    expect(ten.excluded).toBe(false);
  });

  test("respects every rounding mode", () => {
    const at = (rounding, pct) =>
      previewUsd(165050, FX, { type: "percentage", value: pct, rounding }).usd;
    expect(at("exact", 10)).toBe(90.03); // 100.03 × 0.9
    expect(at("whole", 10)).toBe(90);
    expect(at("ninety_nine", 10)).toBe(90.99); // floor(90.03) + .99
  });

  test("a price with no NGN anchor yields null, never an invented price", () => {
    expect(previewUsd(null, FX, { type: "percentage", value: 10 }).usd).toBeNull();
  });
});

describe("temporary discount — flat ₦ amount off", () => {
  test("the ₦ amount comes off the NGN price before conversion", () => {
    // ₦165,000 − ₦40,000 = ₦125,000 → $75.76 at ₦1,650/$1.
    const out = previewUsd(165000, FX, { type: "amount", value: 40000 });
    expect(out.usd).toBe(75.76);
    expect(out.plain_usd).toBe(100);
    expect(out.excluded).toBe(false);
  });

  test("the same ₦ amount is a bigger cut off a cheaper product", () => {
    const cheap = previewUsd(100000, FX, { type: "amount", value: 40000 });
    const dear = previewUsd(400000, FX, { type: "amount", value: 40000 });
    expect(cheap.usd).toBe(36.36); // ₦60,000 → $36.36
    expect(dear.usd).toBe(218.18); // ₦360,000 → $218.18
    // Relative reduction shrinks as the price rises.
    const rel = (o, plain) => 1 - o.usd / plain;
    expect(rel(cheap, cheap.plain_usd)).toBeGreaterThan(rel(dear, dear.plain_usd));
  });

  test("a price at or below the amount is EXCLUDED, never made free or negative", () => {
    const atZero = previewUsd(40000, FX, { type: "amount", value: 40000 });
    const below = previewUsd(25000, FX, { type: "amount", value: 40000 });
    for (const out of [atZero, below]) {
      expect(out.usd).toBeNull();
      expect(out.excluded).toBe(true);
      expect(out.reason).toBe("price_not_above_amount");
    }
  });

  test("amountRateFactor scales the NGN price by (ngn − amount) / ngn", () => {
    expect(amountRateFactor(165000, 40000)).toBeCloseTo(0.757575, 5);
  });
});

describe("temporary discount — discountExpr mirrors previewUsd", () => {
  // Structural guard, same role as the reprice roundExpr test: if the SQL and
  // the JS drift, this fails.
  test("percentage → ROUND((ngn / rate), 2)", () => {
    expect(discountExpr("price_ngn", "$1", "exact", "percentage", null)).toBe(
      "ROUND((price_ngn::numeric / $1), 2)",
    );
  });

  test("amount → ROUND(((ngn - amount) / fx), 2)", () => {
    expect(discountExpr("price_ngn", "$1", "exact", "amount", "$2")).toBe(
      "ROUND(((price_ngn::numeric - $2) / $1), 2)",
    );
  });

  test("charm rounding matches the money util's floor + .99", () => {
    expect(discountExpr("x", "$1", "ninety_nine", "percentage", null)).toBe(
      "(FLOOR((x::numeric / $1)) + 0.99)",
    );
    expect(discountExpr("x", "$1", "whole", "amount", "$2")).toBe(
      "ROUND(((x::numeric - $2) / $1), 0)",
    );
  });
});

describe("temporary discount — scope", () => {
  test("only the catalogue's SELLING prices are discounted", () => {
    const keys = TABLES.map((t) => t.key).sort();
    expect(keys).toEqual([
      "bundles",
      "services",
      "styled",
      "styled_variants",
      "variants",
    ]);
  });

  test("the premium ladders are left alone", () => {
    const keys = new Set(TABLES.map((t) => t.key));
    // Owner decision: a sale moves what a customer pays, not the price ladder's
    // composition. These are also brand-global, so they can't be scoped to a
    // set of styled products.
    for (const k of ["size_tiers", "lace_sizes", "colours"]) {
      expect(keys.has(k)).toBe(false);
    }
  });

  test("every in-scope table keeps a NGN source for every USD column", () => {
    for (const t of TABLES) {
      for (const [usd, ngn] of Object.entries(t.cols)) {
        expect(usd).toMatch(/_usd$/);
        expect(ngn).toMatch(/_ngn$/);
      }
    }
  });
});
