/**
 * Temporary discount (a real ₦ + $ sale) — the PURE money math.
 *
 * One implementation, used by both the preview and the apply: the repo loads
 * the catalogue rows, `planSection` decides every value the sale will write,
 * and the very same plan is what gets inserted into
 * catalogue_temporary_discount_items and copied onto the shelf. What the owner
 * previews is therefore, to the kobo, what the sale writes.
 *
 * Rules (owner decisions, Nov 2026):
 *   · ₦ — a percentage comes off every website + POS price; a flat ₦ amount
 *     comes off every price ABOVE it (a sale never makes an item free). The
 *     margin floor is NOT enforced (owner: "ignore the floor") — it is only
 *     counted, so the modal can say how many prices go below minimum.
 *   · $ — follows ₦ in proportion: new$ = old$ × new₦ / old₦, then the chosen
 *     rounding, and never above old$. This keeps a hand-set $249.99 consistent
 *     and is the same rule usd-pricing.service applies to any ₦ price change,
 *     so an order switched to dollars is priced right before, during and after.
 *   · compare-at ("was") — set to the pre-sale price for the period (kept if it
 *     was already higher), restored afterwards.
 *   · Bundles — priced by the bundle block, never by their items' sale:
 *     fixed-price bundles have their own price written here (the reduction once
 *     per bundle); item-priced bundles get the reduction at checkout
 *     (applyBundleSaleReduction) on top of their own bundle discount.
 */

"use strict";

const { money, Decimal, charmRound } = require("../../utils/money");

/** @typedef {{type: "percentage"|"amount", value: number|string}} Reduction */
/** @typedef {"exact"|"whole"|"ninety_nine"} Rounding */

const ZERO = money(0);

const isNum = (v) =>
  v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));

/**
 * The sale price for one ₦ price, or null when the sale leaves it alone.
 *
 * @param {number|string|null} ngn
 * @param {Reduction} reduction
 * @returns {Decimal|null}
 */
function reduceNgn(ngn, reduction) {
  if (!isNum(ngn) || !reduction) return null;
  const before = money(ngn);
  if (before.lte(ZERO)) return null;
  const v = money(reduction.value || 0);
  if (v.lte(ZERO)) return null;
  let after;
  if (reduction.type === "percentage") {
    if (v.gte(100)) return null;
    after = before
      .times(money(100).minus(v))
      .dividedBy(100)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  } else if (reduction.type === "amount") {
    // Never free, never negative: a price at or below the cut is left alone.
    if (before.lte(v)) return null;
    after = before.minus(v);
  } else {
    return null;
  }
  return after.lt(before) ? after : null;
}

/**
 * Round a dollar figure under the sale's rounding mode.
 * @param {Decimal} x
 * @param {Rounding} rounding
 * @returns {Decimal}
 */
function roundUsd(x, rounding = "exact") {
  if (rounding === "whole") return x.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  if (rounding === "ninety_nine") return money(charmRound(x, "USD"));
  return x.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * The sale's $ price for a $ twin whose ₦ price moved from oldNgn → newNgn,
 * or null when the $ price stays as it is.
 *
 * @param {number|string|null} oldUsd
 * @param {number|string} oldNgn
 * @param {Decimal} newNgn
 * @param {Rounding} rounding
 * @returns {Decimal|null}
 */
function followUsd(oldUsd, oldNgn, newNgn, rounding = "exact") {
  if (!isNum(oldUsd) || !isNum(oldNgn) || !newNgn) return null;
  const usd = money(oldUsd);
  const ngn = money(oldNgn);
  if (usd.lte(ZERO) || ngn.lte(ZERO)) return null;
  const exact = usd.times(newNgn).dividedBy(ngn);
  let next = roundUsd(exact, rounding);
  // A rounding that lands at/below zero (a tiny price, whole-dollar mode)
  // falls back to the exact cents rather than giving the item away.
  if (next.lte(ZERO)) next = exact.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (next.lte(ZERO)) return null;
  // A sale never raises a price (charm .99 rounding could, on a small cut).
  if (next.gt(usd)) next = usd;
  return next.lt(usd) ? next : null;
}

/**
 * The "was" (compare-at) value for the sale period: the pre-sale price, unless
 * the existing compare-at is already higher. Null = leave it as it is.
 *
 * @param {number|string|null} oldCompareAt
 * @param {number|string} oldPrice
 * @returns {Decimal|null}
 */
function compareAtFor(oldCompareAt, oldPrice) {
  if (!isNum(oldPrice)) return null;
  const price = money(oldPrice);
  if (isNum(oldCompareAt) && money(oldCompareAt).gte(price)) return null;
  return price;
}

/**
 * Plan every value one catalogue section changes under the sale.
 *
 * @param {object} def   section definition (temporary-discount.sql SECTIONS)
 * @param {Array<object>} rows  the section's rows: pk + every column in def
 * @param {Reduction|null} reduction  null → the section is left alone
 * @param {Rounding} rounding
 * @returns {{
 *   items: Array<{pk:string, col:string, before:string|null, after:string}>,
 *   rows_changed: number,
 *   excluded: number,
 *   below_floor: number,
 * }}
 */
function planSection(def, rows, reduction, rounding = "exact") {
  const items = [];
  let rowsChanged = 0;
  let excluded = 0;
  let belowFloor = 0;
  if (!reduction) return { items, rows_changed: 0, excluded: 0, below_floor: 0 };

  const str = (d) => (d === null || d === undefined ? null : d.toFixed(2));
  const raw = (v) => (v === null || v === undefined ? null : String(v));

  for (const r of rows) {
    let touched = false;
    let rowBelowFloor = false;
    let rowExcluded = false;
    for (let i = 0; i < def.prices.length; i++) {
      const { ngn, usd } = def.prices[i];
      const before = r[ngn];
      const after = reduceNgn(before, reduction);
      if (!after) {
        if (isNum(before) && money(before).gt(ZERO)) rowExcluded = true;
        continue;
      }
      touched = true;
      items.push({ pk: r.pk, col: ngn, before: raw(before), after: str(after) });
      if (isNum(r.min_price_ngn) && after.lt(money(r.min_price_ngn)))
        rowBelowFloor = true;

      if (usd) {
        const nextUsd = followUsd(r[usd], before, after, rounding);
        if (nextUsd)
          items.push({ pk: r.pk, col: usd, before: raw(r[usd]), after: str(nextUsd) });
      }

      // The "was" price comes from the FIRST price pair only (the website /
      // anchor price) — that is the price a customer is comparing against.
      if (i === 0 && def.compareAt) {
        const cmpNgn = compareAtFor(r[def.compareAt.ngn], before);
        if (cmpNgn)
          items.push({
            pk: r.pk,
            col: def.compareAt.ngn,
            before: raw(r[def.compareAt.ngn]),
            after: str(cmpNgn),
          });
        if (def.compareAt.usd && usd && isNum(r[usd])) {
          const cmpUsd = compareAtFor(r[def.compareAt.usd], r[usd]);
          if (cmpUsd)
            items.push({
              pk: r.pk,
              col: def.compareAt.usd,
              before: raw(r[def.compareAt.usd]),
              after: str(cmpUsd),
            });
        }
      }
    }
    if (touched) {
      rowsChanged += 1;
      if (rowBelowFloor) belowFloor += 1;
    } else if (rowExcluded) {
      excluded += 1;
    }
  }
  return { items, rows_changed: rowsChanged, excluded, below_floor: belowFloor };
}

/**
 * The bundle block's reduction for a run: what a bundle gets on top of its own
 * bundle discount. 'none' → null (bundles keep their normal price).
 *
 * @param {{bundle_mode?:string, discount_type:string, value:number|string,
 *          bundle_discount_type?:string|null, bundle_value?:number|string|null}} run
 * @returns {Reduction|null}
 */
function bundleReductionFor(run) {
  if (!run) return null;
  if (run.bundle_mode === "same")
    return { type: run.discount_type, value: Number(run.value) };
  if (run.bundle_mode === "own" && run.bundle_discount_type && isNum(run.bundle_value))
    return { type: run.bundle_discount_type, value: Number(run.bundle_value) };
  return null;
}

/**
 * The services block's reduction for a run: what services get during the sale.
 * Services are NOT discounted unless the owner says so (owner, Dec 2026:
 * "the services are being considered when it is not supposed to be").
 * 'none' (the default) → null, 'same' → the sale's own reduction, 'own' →
 * the block's own percentage or ₦ amount. Covers the Service Catalogue AND
 * product variants of a product typed 'service' (installation/maintenance).
 *
 * @param {{service_mode?:string, discount_type:string, value:number|string,
 *          service_discount_type?:string|null, service_value?:number|string|null}} run
 * @returns {Reduction|null}
 */
function serviceReductionFor(run) {
  if (!run) return null;
  if (run.service_mode === "same")
    return { type: run.discount_type, value: Number(run.value) };
  if (run.service_mode === "own" && run.service_discount_type && isNum(run.service_value))
    return { type: run.service_discount_type, value: Number(run.service_value) };
  return null;
}

/**
 * Apply the live sale's bundle reduction to an item-priced bundle's price
 * (after the bundle's own discount). A flat ₦ amount comes off ONCE per bundle
 * (owner decision) and never takes it to zero. Rows carry the reduction as
 * `sale_reduction_type` / `sale_reduction_value` (temporary-discount.sql
 * bundleSaleCols) — null on fixed-price bundles, whose own price the sale
 * already wrote.
 *
 * @param {number|string|Decimal} price  the bundle price before the sale
 * @param {{sale_reduction_type?:string|null, sale_reduction_value?:number|string|null}|null} bundle
 * @returns {{ price: Decimal, reduction: Decimal }}
 */
function applyBundleSaleReduction(price, bundle) {
  const before = money(price || 0);
  const type = bundle && bundle.sale_reduction_type;
  const value = bundle && bundle.sale_reduction_value;
  if (!type || !isNum(value)) return { price: before, reduction: ZERO };
  const after = reduceNgn(before, { type, value });
  if (!after) return { price: before, reduction: ZERO };
  return { price: after, reduction: before.minus(after) };
}

module.exports = {
  reduceNgn,
  roundUsd,
  followUsd,
  compareAtFor,
  planSection,
  bundleReductionFor,
  serviceReductionFor,
  applyBundleSaleReduction,
};
