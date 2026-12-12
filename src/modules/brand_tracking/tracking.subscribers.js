/**
 * Brand tracking subscribers.
 *
 *  • order.paid (transactional outbox, post-commit, at-least-once) → send the
 *    server-side Meta Purchase for a paid storefront order that carried ad
 *    signals. Idempotent (a row already marked 'sent' is a no-op) and
 *    best-effort (Meta errors are recorded, never thrown — see
 *    tracking.service.onOrderPaid).
 *
 * Registered in the worker process alongside every other order.paid consumer
 * (src/jobs/worker.js).
 */

"use strict";

const outbox = require("../../shared/outbox/outbox");
const service = require("./tracking.service");
const { logger } = require("../../config/logger");

async function onOrderPaid(payload) {
  const { brand, order_id } = payload || {};
  if (!brand || !order_id) return;
  await service.onOrderPaid({ brand, order_id });
}

let registered = false;

function register() {
  if (registered) return;
  registered = true;
  outbox.register("order.paid", "meta-capi-purchase", onOrderPaid);
  logger.info("brand_tracking subscribers registered (order.paid → Meta CAPI Purchase)");
}

register();

module.exports = { register, onOrderPaid };
