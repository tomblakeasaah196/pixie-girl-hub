/**
 * Temporary discount — owner alerts.
 *
 * The owner hears about a sale at the three moments that matter:
 *   · it STARTS (straight away, or on the morning a scheduled one begins);
 *   · it ENDS in 24 hours (a nudge to extend it or tell customers);
 *   · it ENDED (on time or early) — with the results: cash collected, orders,
 *     what customers saved, and cash vs the same number of days before.
 *
 * Recipients: the executives (CEO, owner, COO — grants.repo listExecutives)
 * plus whoever set the sale up. In-app + push, linking to its Sale Events
 * report.
 *
 * Start/end ride the catalogue module events (emitted by whichever process
 * moved the sale — the web request or the minute sweep — so this module is
 * required in both, and registers once). The 24-hour nudge is a sweep step
 * (notifyEndingSoon), claimed on the run for the sale's CURRENT end date
 * (ending_soon_notified_for), so it is sent once and extending re-arms it.
 */

"use strict";

const events = require("./catalogue.events");
const { query } = require("../../config/database");
const { assertBrand } = require("../../config/brands");
const { logger } = require("../../config/logger");

let registered = false;

const fmtNgn = (n) =>
  `₦${Number(n || 0).toLocaleString("en-NG", { maximumFractionDigits: 0 })}`;

function offer(run) {
  return run.discount_type === "percentage"
    ? `${Number(run.value)}% off`
    : `${fmtNgn(run.value)} off`;
}

function endLabel(iso) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}

const reportUrl = (id) => `/sales?tab=sale-events&sale=${id}`;

async function loadRun(brand, discount_id) {
  const { rows } = await query(
    `SELECT discount_id, discount_type, value, status, period_start, period_end,
            started_at, applied_by, bundle_mode
       FROM ${assertBrand(brand)}.catalogue_temporary_discounts
      WHERE discount_id = $1`,
    [discount_id],
  );
  return rows[0] || null;
}

/** Executives + the person who set the sale up, de-duplicated. */
async function recipients(brand, run) {
  const grants = require("../../shared/access/grants.repo");
  const execs = await grants.listExecutives({ business: brand }).catch(() => []);
  const ids = new Set(execs.map((u) => u.user_id));
  if (run && run.applied_by) ids.add(run.applied_by);
  return [...ids];
}

async function notifyAll(brand, run, { type, title, body, priority = "normal" }) {
  const notifications = require("../../services/notifications.service");
  const users = await recipients(brand, run);
  await Promise.all(
    users.map((user_id) =>
      notifications
        .notify({
          user_id,
          business: brand,
          type,
          title,
          body,
          priority,
          reference_type: "temporary_discount",
          reference_id: run.discount_id,
          action_url: reportUrl(run.discount_id),
        })
        .catch((err) => logger.warn({ err: err.message, user_id }, "sale alert notify failed")),
    ),
  );
  return users.length;
}

async function onStarted({ brand, discount_id }) {
  try {
    const run = await loadRun(brand, discount_id);
    if (!run) return;
    await notifyAll(brand, run, {
      type: "temporary_discount_started",
      title: `Sale is live: ${offer(run)} everything`,
      body: `Website and POS prices are down until ${endLabel(run.period_end)}. They go back to normal by themselves. Follow the results in Sales → Sale Events.`,
    });
  } catch (err) {
    logger.error({ err, brand, discount_id }, "sale start alert failed");
  }
}

async function onEnded({ brand, discount_id, reason, kept_edits }) {
  try {
    const run = await loadRun(brand, discount_id);
    if (!run) return;
    const saleEvents = require("../sales/sale-events.service");
    const rep = await saleEvents.getReport({ brand, discount_id }).catch(() => null);
    const h = rep && rep.report ? rep.report.headline : null;
    const pct = rep && rep.report ? rep.report.deltas.cash_collected_pct : null;
    const results = h
      ? `${fmtNgn(h.cash_collected_ngn)} collected from ${h.orders} order${h.orders === 1 ? "" : "s"}; customers saved ${fmtNgn(h.savings_ngn)}${pct === null || pct === undefined ? "" : ` (${pct > 0 ? "+" : ""}${pct}% cash vs the days before)`}.`
      : "";
    const kept = kept_edits > 0 ? ` ${kept_edits} price edit${kept_edits === 1 ? "" : "s"} made during the sale were kept.` : "";
    await notifyAll(brand, run, {
      type: "temporary_discount_ended",
      title: `Sale ended${reason === "manual" ? " early" : ""}: ${offer(run)}`,
      body: `Prices are back to normal. ${results}${kept}`.trim(),
    });
  } catch (err) {
    logger.error({ err, brand, discount_id }, "sale end alert failed");
  }
}

/**
 * Sweep step: a live sale ending within 24 hours gets one nudge per end date
 * (extending it re-arms the nudge for the new end).
 */
async function notifyEndingSoon({ brand, now = new Date() }) {
  // Claim first (one statement, guarded on the end date it is for), so two
  // sweeps can never both nudge, and moving the end re-arms it.
  const { rows } = await query(
    `UPDATE ${assertBrand(brand)}.catalogue_temporary_discounts d
        SET ending_soon_notified_for = d.period_end
      WHERE d.status = 'active' AND d.snapshot_version >= 2
        AND d.period_end > $1 AND d.period_end <= $1::timestamptz + interval '24 hours'
        AND d.ending_soon_notified_for IS DISTINCT FROM d.period_end
      RETURNING d.discount_id`,
    [now],
  );
  let sent = 0;
  for (const r of rows) {
    try {
      const run = await loadRun(brand, r.discount_id);
      if (!run) continue;
      sent += await notifyAll(brand, run, {
        type: "temporary_discount_ending_soon",
        title: `Sale ends in 24 hours: ${offer(run)}`,
        body: `It ends ${endLabel(run.period_end)}. Want more time? Change the end date in Catalogue → Styled → Temporary discount.`,
        priority: "high",
      });
    } catch (err) {
      logger.error({ err, brand, discount_id: r.discount_id }, "sale ending-soon alert failed");
    }
  }
  return sent;
}

function register() {
  if (registered) return;
  registered = true;
  events.on("temporary_discount.applied", onStarted); // set up with a start of today
  events.on("temporary_discount.started", onStarted); // a scheduled sale went live
  events.on("temporary_discount.ended", (p) => onEnded({ ...p, reason: "expired" }));
  events.on("temporary_discount.undone", (p) => {
    // A scheduled sale cancelled before it began changed nothing — no alert.
    if (p && p.was === "active") onEnded({ ...p, reason: "manual" });
  });
  logger.info("temporary discount alerts registered (start / 24h / end → executives)");
}

register();

module.exports = { register, onStarted, onEnded, notifyEndingSoon };
