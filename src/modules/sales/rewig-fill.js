/**
 * Rewig fill — the one way to fill an order line from a size-adjacent sibling
 * base OUTSIDE placement and Change Order.
 *
 * Owner rule (Nov 2026): "Rewig should always be tried before confirming any
 * unavailability. ALWAYS." Placement (sales.service createOrderTx), Change Order
 * (amendment.service) and the arrival allocator (preorder-allocation.service)
 * each already try a sibling before writing a line as a pre-order. Every OTHER
 * place that tells a person an item is unavailable now asks this module first:
 *
 *   • the payment-time stock draw          (sales.service drawStockForOrder)
 *   • the pre-order hold's refusals        (preorder-hold.assertNoPreorderHold,
 *                                            and the Studio QC pass)
 *   • the Studio's "this hair isn't in stock" gate
 *                                          (service-jobs.service)
 *   • reinstating a cancelled order        (sales.service restoreOrder)
 *
 * The decision itself is NOT made here: `rewig.service.resolveDonorVariant` is
 * the shared one (brand switch, mode, per-listing override, both bases'
 * eligibility, one size hop only, this location's stock). This module only does
 * what every caller must do once a donor is found — take the unit, point the
 * line and any Studio job at it, and stop calling the line a pre-order — so the
 * four callers cannot drift apart.
 *
 * Rules, the same as the other rewig paths:
 *   • Whole line only. A line that already drew or holds units of its own size
 *     is never split across two bases.
 *   • A resize is never a revaluation: the units go out at the LINE's recorded
 *     cost (order.paid costs the line from that same snapshot).
 *   • Paid (revenue states) → the units are drawn; otherwise held — the
 *     allocator's own split.
 *   • Savepointed: a failed fill leaves nothing behind and returns null.
 *   • Care & Accessories never resize: they have no size family, so the shared
 *     decision never finds a donor for them.
 */

"use strict";

const { withSavepoint } = require("../../config/database");
const { logger } = require("../../config/logger");
const { REVENUE_STATES } = require("./order-status");

/** 'deduct' for a paid order (the units leave now), 'reserve' otherwise. */
function fillModeFor(order) {
  return order && REVENUE_STATES.includes(order.status) ? "deduct" : "reserve";
}

/**
 * Fill ONE line from a size-adjacent sibling base, if the brand's rewig rules
 * allow it and one is in stock at this location.
 *
 * @param {object} a
 * @param {'deduct'|'reserve'} [a.mode]  defaults from the order's status
 * @param {number} [a.quantity]          defaults to the line's quantity
 * @param {string|null} [a.unit_cost_ngn] defaults to the line's recorded cost
 * @param {boolean} [a.skipOwnSizeCheck] the caller has already established the
 *   order holds/drew none of the line's own size (the payment draw has just
 *   released and failed it)
 * @returns {Promise<null|{line_id, from_variant_id, to_variant_id, donor_sku,
 *   quantity, mode}>}
 */
async function fillLineFromRewig({
  client,
  brand,
  user_id = null,
  order,
  line,
  location_id,
  mode = fillModeFor(order),
  quantity = Number(line && line.quantity),
  unit_cost_ngn = line ? line.unit_cost_ngn ?? null : null,
  skipOwnSizeCheck = false,
}) {
  if (!line || !line.variant_id || !line.product_id || !location_id) return null;
  if (!(quantity > 0)) return null;

  const stockRepo = require("../stock/stock.repo");
  const stockService = require("../stock/stock.service");
  const salesRepo = require("./sales.repo");
  const serviceJobsRepo = require("../service_jobs/service-jobs.repo");
  const rewigService = require("../catalogue/rewig.service");

  // Whole-line rule: never split a line across two bases.
  if (!skipOwnSizeCheck) {
    const [drawn, held] = await Promise.all([
      stockRepo.netSoldForOrder({
        client,
        brand,
        variant_id: line.variant_id,
        location_id,
        reference_id: order.order_id,
      }),
      stockRepo.outstandingReservationForOrder({
        client,
        brand,
        variant_id: line.variant_id,
        location_id,
        reference_id: order.order_id,
      }),
    ]);
    if (Number(drawn) + Number(held) > 0) return null;
  }

  let donor = null;
  try {
    donor = await rewigService.resolveDonorVariant({
      client,
      brand,
      line: { ...line, quantity },
      quantity,
      location_id,
    });
  } catch (err) {
    logger.warn(
      { err: err.message, order_id: order.order_id, line_id: line.line_id },
      "rewig fill: donor lookup failed",
    );
    return null;
  }
  if (!donor || donor.variant_id === line.variant_id) return null;

  try {
    await withSavepoint(client, async () => {
      if (mode === "deduct") {
        await stockService.deductForSale({
          client,
          brand,
          variant_id: donor.variant_id,
          location_id,
          quantity,
          reference_id: order.order_id,
          sales_channel: order.sales_channel,
          unit_cost_ngn,
          user_id,
        });
      } else {
        await stockService.reserveForOrder({
          client,
          brand,
          variant_id: donor.variant_id,
          location_id,
          quantity,
          reference_id: order.order_id,
          user_id,
        });
      }
      await salesRepo.repointLineVariant({
        client,
        brand,
        line_id: line.line_id,
        product_id: donor.product_id,
        variant_id: donor.variant_id,
        note: `Rewig substitution: fulfil from ${donor.product_name} (${donor.sku}) — resize to ${line.variant_label_snapshot || "the ordered size"}.`,
      });
      // A Studio job already open for this line names the ORDERED size; its
      // assignment gate would refuse the stylist while the donor unit sits
      // drawn/held for this order.
      await serviceJobsRepo.repointJobsForLine({
        client,
        brand,
        line_id: line.line_id,
        variant_id: donor.variant_id,
      });
      if (line.is_preorder) {
        await salesRepo.resolvePreorderLines({
          client,
          brand,
          line_ids: [line.line_id],
        });
        await salesRepo.recomputeOrderPreorderState({
          client,
          brand,
          order_id: order.order_id,
        });
        await salesRepo.clearShortfallForVariant({
          client,
          brand,
          order_id: order.order_id,
          variant_id: line.variant_id,
        });
      }
    });
  } catch (err) {
    logger.info(
      { err: err.message, order_id: order.order_id, donor_sku: donor.sku },
      "rewig fill: donor draw/hold failed — line unchanged",
    );
    return null;
  }

  const from_variant_id = line.variant_id;
  // Keep the caller's in-memory row in step with what was written.
  line.product_id = donor.product_id;
  line.variant_id = donor.variant_id;
  line.is_preorder = false;
  logger.info(
    {
      order_id: order.order_id,
      line_id: line.line_id,
      from_variant_id,
      donor_sku: donor.sku,
      quantity,
      mode,
    },
    "rewig fill: line filled from size-adjacent sibling base",
  );
  return {
    line_id: line.line_id,
    from_variant_id,
    to_variant_id: donor.variant_id,
    donor_sku: donor.sku,
    quantity,
    mode,
  };
}

/**
 * Try to fill every line on an order that is still waiting as a pre-order.
 * Returns the fills made (empty when none could be).
 */
async function fillWaitingLinesFromRewig({ client, brand, user_id = null, order_id }) {
  const salesRepo = require("./sales.repo");
  const stockRepo = require("../stock/stock.repo");
  const order = await salesRepo.findById({ client, brand, id: order_id });
  if (!order) return [];
  const waiting = (order.lines || []).filter((l) => l && l.is_preorder && l.variant_id);
  if (!waiting.length) return [];
  const loc = await stockRepo.getDefaultLocation({ client, brand });
  if (!loc) return [];
  const fills = [];
  for (const line of waiting) {
    const f = await fillLineFromRewig({
      client,
      brand,
      user_id,
      order,
      line,
      location_id: loc.location_id,
    });
    if (f) fills.push(f);
  }
  return fills;
}

module.exports = { fillModeFor, fillLineFromRewig, fillWaitingLinesFromRewig };
