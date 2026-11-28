/**
 * Sales pricing — the temporary-discount (sale) record on an order line.
 *
 * Pure. While a sale runs, every price it changed is recorded as an item
 * (section, row, column, before → after — catalogue_temporary_discount_items).
 * Two questions are answered here from those items, for one built line:
 *
 *   presaleUnitFor   — was this line sold AT a sale price, and if so what did
 *                      the same item cost before the sale? Only when the line's
 *                      unit equals the value the sale wrote (an edited price, a
 *                      staff override or a bundle component is not a sale
 *                      price). Feeds sales_order_lines.presale_unit_price_ngn
 *                      and the order's sale_savings_ngn.
 *   bundleComponentUnit — a bundle is priced by the bundle block, never by its
 *                      items' sale, so a component line that carries the sale
 *                      price (or no price at all) is put back to its pre-sale
 *                      channel price.
 *
 * `items` is the Map from temporary-discount.repo#liveItemValues, keyed
 * "section:pk:col" → { before, after } (decimal strings).
 */

"use strict";

const { money } = require("../../../utils/money");

/** The ₦ column of a variant that a sales channel prices at (channel-price.js). */
function channelCol(channel) {
  return channel === "pos" ? "price_pos_ngn" : "price_storefront_ngn";
}

/** Item lookup keys a line needs (for liveItemValues). */
function itemKeysFor(b) {
  const keys = [];
  if (b.ctx && b.ctx.service_id) {
    keys.push({ section: "services", pk: b.ctx.service_id, col: "base_price_ngn" });
  } else if (b.li && b.li.variant_id) {
    keys.push({ section: "variants", pk: b.li.variant_id, col: "price_storefront_ngn" });
    keys.push({ section: "variants", pk: b.li.variant_id, col: "price_pos_ngn" });
  }
  if (b.li && b.li.styled_id)
    keys.push({ section: "styled", pk: b.li.styled_id, col: "retail_price_ngn" });
  return keys;
}

const eq = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && money(a).eq(money(b));

/**
 * The line's pre-sale unit price when it was sold at a sale price, else null.
 *
 * @param {object} a
 * @param {object} a.b             a built line ({ li, ctx, unit })
 * @param {Map}    a.items         live sale items ("section:pk:col" → {before, after})
 * @param {Map}    [a.styledPrices] styled_variants.salePricesByIds result
 * @returns {import('decimal.js').Decimal|null}
 */
function presaleUnitFor({ b, items, styledPrices }) {
  if (!items || !b || b.bundleComponent) return null;
  const unit = b.unit;
  const pick = (key) => {
    const it = items.get(key);
    if (!it || !eq(unit, it.after)) return null;
    const before = money(it.before);
    return before.gt(unit) ? before : null;
  };

  // A styled line is priced at its variant's effective price (anchor +
  // premiums, or an override) or, bought unstyled, at the bare anchor.
  if (b.li.styled_id) {
    const sv = b.li.styled_variant_id && styledPrices ? styledPrices.get(b.li.styled_variant_id) : null;
    if (sv && eq(unit, sv.effective) && sv.presale_effective !== null) {
      const pre = money(sv.presale_effective);
      if (pre.gt(unit)) return pre;
    }
    const anchor = pick(`styled:${b.li.styled_id}:retail_price_ngn`);
    if (anchor) return anchor;
    return null;
  }
  if (b.ctx && b.ctx.service_id) return pick(`services:${b.ctx.service_id}:base_price_ngn`);
  if (b.li.variant_id)
    return (
      pick(`variants:${b.li.variant_id}:price_storefront_ngn`) ||
      pick(`variants:${b.li.variant_id}:price_pos_ngn`)
    );
  return null;
}

/**
 * The pre-sale price a bundle component line should carry, or null to keep
 * its unit as it is. A line with no price of its own takes the pre-sale
 * channel price; a line priced at the CURRENT (sale) storefront/POS price is
 * put back to that column's pre-sale value. Anything else (a deliberate staff
 * price) is left alone.
 *
 * @param {object} a
 * @param {object} a.b        built line ({ li, ctx, unit })
 * @param {Map}    a.items    live sale items
 * @param {string} a.channel  the order's sales channel
 * @returns {import('decimal.js').Decimal|null}
 */
function bundleComponentUnit({ b, items, channel }) {
  if (!items || !b.li.variant_id) return null;
  const sale = (col) => items.get(`variants:${b.li.variant_id}:${col}`) || null;
  const priced = b.li.unit_price_ngn !== null && b.li.unit_price_ngn !== undefined;
  if (!priced) {
    // channelPrice() picked this column (or its fallback) — undo the sale on it
    // when the shelf still holds the sale price.
    const col = channelCol(channel);
    const it = sale(col);
    if (it && eq(b.unit, it.after)) return money(it.before);
    return null;
  }
  for (const col of ["price_storefront_ngn", "price_pos_ngn"]) {
    const it = sale(col);
    if (it && eq(b.unit, it.after)) return money(it.before);
  }
  return null;
}

module.exports = { itemKeysFor, presaleUnitFor, bundleComponentUnit, channelCol };
