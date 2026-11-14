/**
 * Pre-order + rewig safety-net sweep — hourly.
 *
 * Owner rule (Nov 2026): rewig is ALWAYS tried before an item is confirmed
 * unavailable. The live path offers stock to waiting pre-orders (and, through
 * the allocator's rewig overflow, to pre-orders one size away) on every
 * movement that frees units — receipt, production, upward adjustment, return,
 * a released hold. Some things that make a sibling able to fill a pre-order
 * move no stock at all: switching Rewig adjacency on, changing its mode or a
 * listing's override, marking a base rewig-eligible, linking a size family.
 * Without a sweep, a pre-order would keep saying "made to order" until the
 * next deploy, with a resizable unit on the shelf.
 *
 * Runs the same reconcile the deploy runs (allocateForBrand: the primary pass
 * plus the rewig overflow from every variant holding stock a sibling is waiting
 * on). Idempotent — coverage is re-derived from the movement ledger, so a run
 * with nothing to do moves nothing. Ops + sales are notified of any fill, as on
 * a live receipt.
 */

"use strict";

const { logger } = require("../../config/logger");
const { BRANDS } = require("../../config/brands");
const allocation = require("../../modules/sales/preorder-allocation.service");

async function runPreorderRewigSweep() {
  const out = {};
  for (const brand of BRANDS) {
    try {
      const r = await allocation.allocateForBrand({
        brand,
        mode: "event",
        actor_user_id: null,
        notify: true,
      });
      out[brand] = r;
      if (r.orders_fulfilled || r.units_deducted || r.units_reserved) {
        logger.info({ brand, ...r }, "pre-order rewig sweep filled waiting orders");
      }
    } catch (err) {
      logger.error({ err: err.message, brand }, "pre-order rewig sweep failed");
    }
  }
  return out;
}

module.exports = { runPreorderRewigSweep };
