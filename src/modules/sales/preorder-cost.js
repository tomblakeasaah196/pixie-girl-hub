/**
 * The cost of goods a paid order has on the books for PRE-ORDER units that
 * never left the shelf.
 *
 * The order.paid sale journal books COGS + inventory relief for every line at
 * payment, pre-orders included (accounting.subscribers buildSaleJournalLines).
 * A pre-order unit is only physically drawn when its stock arrives (the
 * allocator's `sale` movement is GL-excluded because that journal owns the
 * cost). So while the pre-order is still waiting, its cost is booked but no
 * unit has moved — and when the order is cancelled, stock's `return`
 * movements (which reverse COGS) only cover units that actually left. The
 * undrawn remainder must be reversed by journal, or COGS stays overstated and
 * inventory understated for a sale that no longer exists.
 *
 * Pure: the caller supplies the order lines and what the movement ledger says
 * the order has drawn per variant.
 */

"use strict";

/**
 * @param {object} a
 * @param {Array<{variant_id?:string, quantity:number|string, is_preorder?:boolean,
 *   unit_cost_ngn?:string|null}>} a.lines  the order's lines
 * @param {Map<string, number>} a.soldByVariant  net units drawn (sale − return)
 * @returns {Array<{variant_id:string, quantity:number, unit_cost_ngn:string|null}>}
 *   per variant: undrawn pre-order units and the line's captured cost (null
 *   when the line has none — the caller falls back to the cost basis).
 *
 * Bounded by what is on PRE-ORDER lines, so a legacy order with no movement
 * ledger (its lines never flagged pre-order) is never "reversed" by accident.
 */
function undrawnPreorderUnits({ lines, soldByVariant }) {
  const byVariant = new Map();
  for (const l of lines || []) {
    if (!l || !l.variant_id) continue;
    const v = byVariant.get(l.variant_id) || {
      lineQty: 0,
      preorderQty: 0,
      unit_cost_ngn: null,
    };
    const qty = Number(l.quantity) || 0;
    v.lineQty += qty;
    if (l.is_preorder) {
      v.preorderQty += qty;
      if (
        v.unit_cost_ngn === null &&
        l.unit_cost_ngn !== null &&
        l.unit_cost_ngn !== undefined
      ) {
        v.unit_cost_ngn = String(l.unit_cost_ngn);
      }
    }
    byVariant.set(l.variant_id, v);
  }
  const out = [];
  for (const [variant_id, v] of byVariant) {
    if (v.preorderQty <= 0) continue;
    const sold = Number((soldByVariant && soldByVariant.get(variant_id)) || 0);
    const undrawn = Math.min(v.preorderQty, Math.max(0, v.lineQty - sold));
    if (undrawn > 0) {
      out.push({ variant_id, quantity: undrawn, unit_cost_ngn: v.unit_cost_ngn });
    }
  }
  return out;
}

module.exports = { undrawnPreorderUnits };
