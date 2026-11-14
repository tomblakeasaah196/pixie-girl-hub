/**
 * Pre-order hold — an order with an item still on pre-order is not ready.
 *
 * Owner directive (Nov 2026, hard block): "Order Ready", "Dispatched" and
 * "Completed" each tell the customer something about her parcel. While any
 * item on the order is still waiting for its stock, none of them is true, so
 * none of them may happen — no override, no partial shipment.
 *
 * Before this, the only fulfilment gate was the Studio's (order-readiness.js),
 * and it counts Studio jobs only. A plain product line (no styling) never
 * opens a job, so on a mixed order the in-stock wig passing QC released the
 * order to 'order_ready' — "Order Ready" message, Logistics parcel — with the
 * pre-ordered item not even in the building. A manual status move or a courier
 * pick-up could do the same.
 *
 * The hold is the ORDER flag `sales_orders.is_preorder` — the record every
 * pre-order writer keeps in step with the lines (checkout, payment-time
 * shortfall, the arrival allocator, Change Order) — and the Logistics
 * readiness band reads the same column, so every screen agrees.
 *
 * Enforced at:
 *   • Studio QC pass → order_ready     (service-jobs.service)
 *   • manual status move               (sales.service setOrderStatus)
 *   • courier booking + delivery moves (logistics.service)
 * and released by the arrival allocator (preorder-allocation.service): when
 * stock covers the last waiting item on an order whose Studio work is already
 * done, the order moves to 'order_ready' by itself (`releaseAfterPreorder`).
 */

"use strict";

const { ex, transaction } = require("../../config/database");
const { t } = require("../../config/brands");
const { AppError } = require("../../utils/errors");
const { logger } = require("../../config/logger");
const { describeLine, customerDate } = require("./pricing/amendment-diff");
const orderReadiness = require("./order-readiness");

/** The order statuses a waiting pre-order item blocks. */
const HELD_STATUSES = Object.freeze(["order_ready", "dispatched", "completed"]);

const STATUS_LABEL = Object.freeze({
  order_ready: "Order ready",
  dispatched: "Dispatched",
  completed: "Completed",
});

/**
 * Is this order held by a waiting pre-order item?
 *
 * @returns {Promise<null | {items:string[], ready_by:Date|string|null,
 *   min_weeks:number|null, max_weeks:number|null}>} null when nothing waits.
 */
async function preorderHold({
  client = null,
  brand,
  order_id,
  tryRewig = false,
  user_id = null,
}) {
  if (!order_id) return null;
  const hold = await readHold({ client, brand, order_id });
  if (!hold || !tryRewig) return hold;
  // Owner rule: rewig is ALWAYS tried before an item is confirmed
  // unavailable. Before a refusal is given, try to fill each waiting line
  // from a size-adjacent sibling base (rewig-fill → the shared rewig
  // decision); only what still can't be filled holds the order.
  const fills = await require("./rewig-fill").fillWaitingLinesFromRewig({
    client,
    brand,
    user_id,
    order_id,
  });
  return fills.length ? readHold({ client, brand, order_id }) : hold;
}

/** The hold as it stands, without trying anything. */
async function readHold({ client = null, brand, order_id }) {
  const { rows } = await ex(client)(
    `SELECT so.is_preorder, so.preorder_ready_by,
            so.preorder_min_weeks, so.preorder_max_weeks,
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'product_name_snapshot', l.product_name_snapshot,
                        'variant_label_snapshot', l.variant_label_snapshot)
                      ORDER BY l.display_order)
                 FROM ${t(brand, "sales_order_lines")} l
                WHERE l.order_id = so.order_id AND l.is_preorder = true),
              '[]'::json
            ) AS waiting
       FROM ${t(brand, "sales_orders")} so
      WHERE so.order_id = $1`,
    [order_id],
  );
  const r = rows[0];
  if (!r || r.is_preorder !== true) return null;
  const waiting = Array.isArray(r.waiting) ? r.waiting : [];
  return {
    items: waiting.map((l) => describeLine(l)),
    ready_by: r.preorder_ready_by || null,
    min_weeks: r.preorder_min_weeks ?? null,
    max_weeks: r.preorder_max_weeks ?? null,
  };
}

/** "Nala Sleek — Small is still on pre-order (ships by 7 Jan 2027)." */
function describeHold(hold) {
  const names = hold.items.length ? hold.items : ["An item on this order"];
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const by = customerDate(hold.ready_by);
  return `${list} ${names.length === 1 ? "is" : "are"} still on pre-order${
    by ? ` (ships by ${by})` : ""
  }.`;
}

/**
 * Refuse a move the hold forbids.
 *
 * @param {object} a
 * @param {string} a.action  what the caller is trying to do, for the message:
 *   an order status ('order_ready' | 'dispatched' | 'completed') or free text
 *   ("book a courier", "mark it picked up")
 */
async function assertNoPreorderHold({
  client = null,
  brand,
  order_id,
  action,
  user_id = null,
}) {
  const hold = await preorderHold({
    client,
    brand,
    order_id,
    tryRewig: true,
    user_id,
  });
  if (!hold) return;
  const what = STATUS_LABEL[action]
    ? `marked ${STATUS_LABEL[action]}`
    : action || "moved on";
  throw new AppError(
    "PREORDER_WAITING",
    `Order has items still on pre-order; it cannot be ${what}`,
    409,
    {
      user_message: `${describeHold(hold)} The order can't be ${what} until it arrives — it is released automatically when the stock is received.`,
      metadata: { waiting_items: hold.items, ready_by: hold.ready_by },
    },
  );
}

/**
 * The other half of the hold: stock has just covered the last waiting item.
 *
 * If the order's Studio work is already finished (QC passed on every job
 * while the order sat held), nothing else would ever move it — the QC pass
 * that would have released it is behind us. So release it here, exactly as
 * that QC pass would have: 'order_ready', the "Order Ready" message, and the
 * Logistics hand-off. An order with no Studio jobs (a plain product sale)
 * keeps its normal path — staff mark it ready — which the hold now allows.
 *
 * Best-effort and post-commit: never throws (the stock has already moved).
 * @returns {Promise<boolean>} whether the order was released
 */
async function releaseAfterPreorder({ brand, order_id }) {
  try {
    const moved = await transaction(async (client) => {
      if (await preorderHold({ client, brand, order_id })) return null;
      const progress = await orderReadiness.studioProgress({
        client,
        brand,
        order_id,
      });
      if (!progress.ready) return null;
      const salesRepo = require("./sales.repo");
      return salesRepo.advanceStatus({
        client,
        brand,
        id: order_id,
        to: "order_ready",
        from: ["paid", "partially_paid", "assigned"],
      });
    });
    if (!moved) return false;

    const salesRepo = require("./sales.repo");
    const orderComms = require("./order-comms");
    const logistics = require("../logistics/logistics.service");
    const serviceJobsRepo = require("../service_jobs/service-jobs.repo");
    const order = await salesRepo.findById({ brand, id: order_id });
    if (order) {
      await orderComms.orderReady({ brand, order });
      const delivery = await logistics.createForOrder({ brand, order });
      if (delivery && delivery.delivery_id) {
        await serviceJobsRepo.setShipmentForOrderJobs({
          brand,
          order_id,
          shipment_id: delivery.delivery_id,
        });
      }
    }
    logger.info(
      { brand, order_id },
      "pre-order hold released: last waiting item covered, Studio already done → order_ready",
    );
    return true;
  } catch (err) {
    logger.warn(
      { err: err.message, brand, order_id },
      "pre-order hold release skipped",
    );
    return false;
  }
}

/** A pg DATE (Date at local midnight) or string → "YYYY-MM-DD". */
function isoDay(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const p = (n) => String(n).padStart(2, "0");
    return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
  }
  return String(value).slice(0, 10);
}

/**
 * Customer-safe pre-order block for the public pay / tracking page, or null
 * when nothing on the order is waiting. Item names and the window only.
 */
async function publicPreorder({ client = null, brand, order_id }) {
  const hold = await preorderHold({ client, brand, order_id });
  if (!hold) return null;
  return {
    items: hold.items,
    min_weeks: hold.min_weeks,
    max_weeks: hold.max_weeks,
    ready_by: isoDay(hold.ready_by),
  };
}

module.exports = {
  HELD_STATUSES,
  preorderHold,
  describeHold,
  assertNoPreorderHold,
  releaseAfterPreorder,
  publicPreorder,
};
