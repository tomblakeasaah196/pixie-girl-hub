/**
 * Sales → Sale Events — how each site-wide sale (Catalogue → Temporary
 * discount) performed.
 *
 *   list   → every sale (live, scheduled, ended) with its headline numbers:
 *            cash collected, orders, savings, and cash vs the same number of
 *            days just before it.
 *   report → one sale: headline numbers vs before (cash collected, orders,
 *            units, average order, savings given), a day-by-day series with the
 *            before-period alongside, and the top products + bundles.
 *
 * Definitions live in sale-events.repo (house money rules). "Before" is the
 * window of the same length that ended the moment the sale started.
 */

"use strict";

const repo = require("./sale-events.repo");
const { NotFoundError } = require("../../utils/errors");
const { money, toCurrencyString } = require("../../utils/money");

const DAY_MS = 24 * 60 * 60 * 1000;

/** The sale's window: [from, to). A live sale runs "to now"; nothing yet for
 *  a scheduled one. */
function windowOf(run, now = new Date()) {
  if (run.status === "scheduled") return null;
  const from = new Date(run.started_at || run.period_start);
  let to;
  if (run.status === "active") to = now < new Date(run.period_end) ? now : new Date(run.period_end);
  else to = new Date(run.reverted_at || run.period_end);
  if (to > new Date(run.period_end)) to = new Date(run.period_end);
  if (!(to > from)) to = new Date(from.getTime() + 60 * 1000);
  return { from, to, ms: to.getTime() - from.getTime() };
}

/** Repo scopes for a run's sale window and the equal window just before it. */
function scopesOf(run, win) {
  const legacy = Number(run.snapshot_version || 1) < 2;
  return {
    sale: {
      discount_id: run.discount_id,
      window_fallback: legacy,
      from: win.from,
      to: win.to,
    },
    before: {
      from: new Date(win.from.getTime() - win.ms),
      to: win.from,
    },
  };
}

const num = (v) => (v === null || v === undefined ? 0 : Number(v));

/** Percent change sale vs before, or null when there is nothing to compare. */
function delta(now, before) {
  const a = num(now);
  const b = num(before);
  if (!(b > 0)) return null;
  return Math.round(((a - b) / b) * 1000) / 10;
}

/** Normalise one headline row (pg strings → numbers) + average order. */
function shapeHeadline(h) {
  const orders = num(h && h.orders);
  const value = num(h && h.order_value_ngn);
  return {
    orders,
    units: num(h && h.units),
    cash_collected_ngn: num(h && h.cash_collected_ngn),
    order_value_ngn: value,
    average_order_ngn: orders > 0 ? Number(toCurrencyString(money(value).dividedBy(orders))) : 0,
    savings_ngn: num(h && h.savings_ngn),
  };
}

function runDto(run) {
  return {
    discount_id: run.discount_id,
    discount_type: run.discount_type,
    value: num(run.value),
    status: run.status,
    version: Number(run.snapshot_version || 1),
    period_start: run.period_start,
    period_end: run.period_end,
    started_at: run.started_at || null,
    ended_at: run.reverted_at || null,
    end_reason: run.revert_reason || null,
    bundle_mode: run.bundle_mode || "none",
    bundle_discount_type: run.bundle_discount_type || null,
    bundle_value: run.bundle_value === null || run.bundle_value === undefined ? null : num(run.bundle_value),
    items_on_sale: run.rows_changed || 0,
    kept_edits: run.kept_edits || 0,
    below_floor_count: run.below_floor_count || 0,
  };
}

/** The Sale Events cards: every sale with its headline numbers. */
async function listEvents({ brand, now = new Date() }) {
  const runs = await repo.listRuns({ brand });
  return Promise.all(
    runs.map(async (run) => {
      const win = windowOf(run, now);
      // A sale cancelled before it ever started has nothing to report.
      if (!win || (run.status === "undone" && !run.started_at && Number(run.snapshot_version) >= 2))
        return { ...runDto(run), headline: null, cash_vs_before_pct: null };
      const scopes = scopesOf(run, win);
      const [sale, before] = await Promise.all([
        repo.headline({ brand, scope: scopes.sale }),
        repo.headline({ brand, scope: scopes.before }),
      ]);
      const h = shapeHeadline(sale);
      return {
        ...runDto(run),
        headline: h,
        cash_vs_before_pct: delta(h.cash_collected_ngn, shapeHeadline(before).cash_collected_ngn),
      };
    }),
  );
}

/** Lagos calendar dates from `from` up to (not including) `to`, as YYYY-MM-DD. */
function lagosDays(from, to) {
  const fmt = (d) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Lagos",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  const days = [];
  const last = fmt(new Date(to.getTime() - 1));
  for (let d = new Date(from); days.length < 400; d = new Date(d.getTime() + DAY_MS)) {
    const s = fmt(d);
    if (!days.includes(s)) days.push(s);
    if (s === last) break;
  }
  return days;
}

/** One sale's full report. */
async function getReport({ brand, discount_id, now = new Date() }) {
  const run = await repo.getRun({ brand, discount_id });
  if (!run) throw new NotFoundError("Sale");
  const win = windowOf(run, now);
  if (!win) return { sale: runDto(run), report: null };

  const scopes = scopesOf(run, win);
  const [sale, before, saleDays, beforeDays, products, bundles] = await Promise.all([
    repo.headline({ brand, scope: scopes.sale }),
    repo.headline({ brand, scope: scopes.before }),
    repo.daily({ brand, scope: scopes.sale }),
    repo.daily({ brand, scope: scopes.before }),
    repo.topProducts({ brand, scope: scopes.sale }),
    repo.topBundles({ brand, scope: scopes.sale }),
  ]);
  const h = shapeHeadline(sale);
  const b = shapeHeadline(before);

  // Day-by-day, the before-period aligned by day number (day 1 of the sale
  // beside day 1 of the window before it).
  const saleDates = lagosDays(scopes.sale.from, scopes.sale.to);
  const beforeDates = lagosDays(scopes.before.from, scopes.before.to);
  const byDay = (rows) => new Map(rows.map((r) => [r.day, r]));
  const sMap = byDay(saleDays);
  const bMap = byDay(beforeDays);
  const series = saleDates.map((date, i) => {
    const s = sMap.get(date);
    const p = bMap.get(beforeDates[i]);
    return {
      day: i + 1,
      date,
      before_date: beforeDates[i] || null,
      orders: num(s && s.orders),
      cash_collected_ngn: num(s && s.cash_collected_ngn),
      order_value_ngn: num(s && s.order_value_ngn),
      before_orders: num(p && p.orders),
      before_cash_collected_ngn: num(p && p.cash_collected_ngn),
    };
  });

  return {
    sale: runDto(run),
    report: {
      window: { from: win.from, to: win.to, days: saleDates.length },
      before_window: { from: scopes.before.from, to: scopes.before.to },
      headline: h,
      before: b,
      deltas: {
        cash_collected_pct: delta(h.cash_collected_ngn, b.cash_collected_ngn),
        orders_pct: delta(h.orders, b.orders),
        units_pct: delta(h.units, b.units),
        average_order_pct: delta(h.average_order_ngn, b.average_order_ngn),
      },
      series,
      top_products: products.map((r) => ({
        item_id: r.item_id,
        kind: r.kind,
        name: r.name,
        units: num(r.units),
        value_ngn: num(r.value_ngn),
        savings_ngn: num(r.savings_ngn),
      })),
      top_bundles: bundles.map((r) => ({
        bundle_id: r.bundle_id,
        name: r.name,
        orders: num(r.orders),
        units: num(r.units),
        value_ngn: num(r.value_ngn),
      })),
    },
  };
}

module.exports = { listEvents, getReport, windowOf, lagosDays, delta };
