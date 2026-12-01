/**
 * Temporary discount — a REAL sale on the catalogue (₦ + $), business logic.
 *
 * Owner (Nov 2026): "I reduce 20000 off every item and it reduces the price in
 * catalogue both Naira and dollar and it does so everywhere. Paylink, website,
 * everywhere. If it is for 10 days it does so for 10 days. From start day to
 * end day and after that everything becomes normal again."
 *
 * Lifecycle of one sale:
 *
 *   preview  → per-section counts, a before → after sample, how many prices
 *              go below their minimum, how bundles will be priced. Writes
 *              nothing. Built by the SAME planner the apply uses.
 *   apply    → start date today or earlier: the sale goes live in one
 *              transaction (plan → items → shelf). Start date in the future:
 *              the sale is SCHEDULED and the sweep starts it on the day.
 *   extend   → move the end of an open sale (longer or shorter).
 *   end      → the sweep (every minute) restores the shelf once period_end has
 *              passed; a lazy check on the status read does the same; Undo ends
 *              it early (or cancels a scheduled one). All three race safely on
 *              the run's status, so prices are restored exactly once — and only
 *              where staff haven't changed them during the sale.
 *
 * Website + POS price lists only (wholesale/partner untouched); the margin
 * floor is deliberately not enforced, only counted (owner decisions). Bundles
 * follow the bundle block — see temporary-discount.math. Services (the Service
 * Catalogue and products typed 'service') follow the SERVICES block and keep
 * their price by default (owner, Dec 2026) — see serviceReductionFor.
 *
 * One open sale per brand — enforced by a partial unique index, so two
 * simultaneous Applies cannot both win.
 */

"use strict";

const repo = require("./temporary-discount.repo");
const math = require("./temporary-discount.math");
const events = require("./catalogue.events");
const { audit } = require("../../middleware/audit");
const { transaction } = require("../../config/database");
const { logger } = require("../../config/logger");
const { AppError } = require("../../utils/errors");
const { BRANDS } = require("../../config/brands");

/** Error with a staff-readable message, in the house shape. */
const fail = (code, message, status, user_message, details) => {
  throw new AppError(code, message, status, { user_message, ...details });
};

const num = (v) => (v === null || v === undefined ? null : Number(v));

/** Serialise a run row for the API (numbers as numbers, not pg strings). */
function toDto(row) {
  if (!row) return null;
  return {
    discount_id: row.discount_id,
    discount_type: row.discount_type,
    value: num(row.value),
    rounding: row.rounding,
    fx_rate: num(row.fx_rate),
    styled_ids: row.styled_ids || null,
    period_start: row.period_start,
    period_end: row.period_end,
    rows_changed: row.rows_changed,
    counts: row.counts || {},
    status: row.status || "active",
    revert_reason: row.revert_reason || null,
    reverted_at: row.reverted_at || null,
    applied_at: row.applied_at,
    started_at: row.started_at || null,
    applied_by_email: row.applied_by_email || null,
    // v2: ₦ + $ (legacy runs were USD only).
    version: Number(row.snapshot_version || 1),
    bundle_mode: row.bundle_mode || "none",
    bundle_discount_type: row.bundle_discount_type || null,
    bundle_value: num(row.bundle_value),
    service_mode: row.service_mode || "none",
    service_discount_type: row.service_discount_type || null,
    service_value: num(row.service_value),
    kept_edits: Number(row.kept_edits || 0),
    below_floor_count: Number(row.below_floor_count || 0),
  };
}

/**
 * The reduction every section gets under a run: products the sale's own,
 * bundles the bundle block, services the services block.
 */
function reductionsFor(run) {
  const main = { type: run.discount_type, value: Number(run.value) };
  return {
    main,
    bundle: math.bundleReductionFor(run),
    service: math.serviceReductionFor(run),
  };
}

const EMPTY_PLAN = { items: [], rows_changed: 0, excluded: 0, below_floor: 0 };

/** One section's plan, from its rows split into products and services. */
function planRows(def, rows, { main, bundle, service }, rounding) {
  if (def.bundle) {
    const plan = math.planSection(def, rows, bundle, rounding);
    return { plan, products: plan.rows_changed, services: 0 };
  }
  if (def.service) {
    const plan = math.planSection(def, rows, service, rounding);
    return { plan, products: 0, services: plan.rows_changed };
  }
  const goods = rows.filter((r) => !r.is_service);
  const svc = rows.filter((r) => r.is_service);
  const a = main ? math.planSection(def, goods, main, rounding) : EMPTY_PLAN;
  const b = svc.length && service ? math.planSection(def, svc, service, rounding) : EMPTY_PLAN;
  return {
    plan: {
      items: a.items.concat(b.items),
      rows_changed: a.rows_changed + b.rows_changed,
      excluded: a.excluded + b.excluded,
      below_floor: a.below_floor + b.below_floor,
    },
    products: a.rows_changed,
    services: b.rows_changed,
  };
}

/**
 * Plan the whole catalogue under a run. `lock` takes row locks (apply only).
 * @returns {Promise<{sections: Array<{def, plan}>, counts: object,
 *                    rows_changed: number, excluded: number, below_floor: number}>}
 */
async function planCatalogue({ client, brand, run, lock = false }) {
  const reductions = reductionsFor(run);
  const sections = [];
  const counts = {};
  let rowsChanged = 0;
  let excluded = 0;
  let belowFloor = 0;
  for (const def of repo.SECTIONS) {
    const reduction = def.bundle
      ? reductions.bundle
      : def.service
        ? reductions.service
        : reductions.main || reductions.service;
    if (!reduction) {
      counts[def.key] = 0;
      continue;
    }
    const rows = await repo.loadSection({ client, brand, def, lock });
    const { plan, products, services } = planRows(def, rows, reductions, run.rounding);
    sections.push({ def, plan });
    // Service-typed product variants are reported apart from the products.
    counts[def.key] = def.hasServiceRows ? products : plan.rows_changed;
    if (def.hasServiceRows) counts.service_products = services;
    rowsChanged += plan.rows_changed;
    excluded += plan.excluded;
    belowFloor += plan.below_floor;
  }
  counts.total = rowsChanged;
  return { sections, counts, rows_changed: rowsChanged, excluded, below_floor: belowFloor };
}

/**
 * Write a planned run onto the shelf (inside the caller's transaction) and
 * mark it live. Returns what changed.
 */
async function startRunTx({ client, brand, run }) {
  await repo.markExplicitUsd({ client });
  const fx = await repo.configuredFx({ client, brand });
  const planned = await planCatalogue({ client, brand, run, lock: true });
  for (const { def, plan } of planned.sections) {
    if (!plan.items.length) continue;
    await repo.insertItems({
      client,
      brand,
      discount_id: run.discount_id,
      section: def.key,
      items: plan.items,
    });
    await repo.writeSection({ client, brand, discount_id: run.discount_id, def });
  }
  await repo.markStarted({
    client,
    brand,
    discount_id: run.discount_id,
    rows_changed: planned.rows_changed,
    counts: planned.counts,
    below_floor: planned.below_floor,
    fx,
  });
  return planned;
}

/** Restore a run's prices (v2 edit-safe; legacy v1 from its JSON snapshot). */
async function restoreTx({ client, brand, run }) {
  await repo.markExplicitUsd({ client });
  if (Number(run.snapshot_version || 1) >= 2) {
    return repo.restoreRun({ client, brand, discount_id: run.discount_id });
  }
  const restored = await repo.restoreSnapshot({ client, brand, snapshot: run.snapshot });
  return { restored, kept_edits: 0 };
}

/**
 * End every live sale on this brand whose period has closed. Called by the
 * sweep (every minute, all brands) and lazily from the status read. Returns
 * the sales it actually ended; one ended by a racing caller is skipped without
 * touching prices twice.
 */
async function revertExpired({ brand, now = new Date(), user = null, request_id }) {
  const due = await repo.dueToEnd({ brand, now });
  const ended = [];
  for (const row of due) {
    try {
      const out = await transaction(async (client) => {
        const run = await repo.loadRun({ client, brand, discount_id: row.discount_id, lock: true });
        if (!run || run.status !== "active") return null;
        const r = await restoreTx({ client, brand, run });
        // Claim AFTER the restore inside the same transaction: the row lock
        // taken by loadRun already serialises racers, and a failure anywhere
        // rolls the whole thing back with the run still active (retried next
        // sweep) — prices can never be stranded half-restored.
        const claimed = await repo.closeRun({
          client,
          brand,
          discount_id: run.discount_id,
          from: ["active"],
          status: "ended",
          reason: "expired",
          user_id: user ? user.user_id : null,
          kept_edits: r.kept_edits,
        });
        if (!claimed) throw new Error("temporary discount changed state mid-revert");
        return { run, ...r };
      });
      if (!out) continue;
      ended.push({
        discount_id: out.run.discount_id,
        rows_restored: out.restored,
        kept_edits: out.kept_edits,
      });
      events.emit("temporary_discount.ended", {
        brand,
        discount_id: out.run.discount_id,
        rows_restored: out.restored,
        kept_edits: out.kept_edits,
        reason: "expired",
      });
      await audit({
        business: brand,
        user_id: user ? user.user_id : null,
        action_key: "catalogue.temporary_discount.reverted",
        target_type: "catalogue_temporary_discount",
        target_id: out.run.discount_id,
        before: {
          discount_type: out.run.discount_type,
          value: Number(out.run.value),
          period_end: out.run.period_end,
        },
        after: {
          rows_restored: out.restored,
          kept_edits: out.kept_edits,
          reason: "expired",
        },
        is_sensitive: true,
        request_id,
      });
    } catch (err) {
      // One bad sale must not stop the sweep for the rest, and must never
      // throw into a page render on the lazy path.
      logger.error({ err, brand, discount_id: row.discount_id }, "temporary-discount revert failed");
    }
  }
  return ended;
}

/**
 * Start every scheduled sale whose start has arrived. A scheduled sale whose
 * whole window passed while nothing was running (worker down) is closed
 * without ever touching prices — a sale is never applied after its end.
 */
async function startDue({ brand, now = new Date() }) {
  const due = await repo.dueToStart({ brand, now });
  const started = [];
  for (const row of due) {
    try {
      const out = await transaction(async (client) => {
        const run = await repo.loadRun({ client, brand, discount_id: row.discount_id, lock: true });
        if (!run || run.status !== "scheduled") return null;
        if (new Date(run.period_end) <= now) {
          await repo.closeRun({
            client,
            brand,
            discount_id: run.discount_id,
            from: ["scheduled"],
            status: "ended",
            reason: "expired",
          });
          return { run, skipped: true };
        }
        const planned = await startRunTx({ client, brand, run });
        return { run, planned };
      });
      if (!out) continue;
      if (out.skipped) {
        logger.warn({ brand, discount_id: out.run.discount_id }, "scheduled temporary discount expired before it could start");
        continue;
      }
      started.push({ discount_id: out.run.discount_id, rows_changed: out.planned.rows_changed });
      events.emit("temporary_discount.started", {
        brand,
        discount_id: out.run.discount_id,
        discount_type: out.run.discount_type,
        value: Number(out.run.value),
        rows_changed: out.planned.rows_changed,
        period_start: out.run.period_start,
        period_end: out.run.period_end,
      });
      await audit({
        business: brand,
        user_id: null,
        action_key: "catalogue.temporary_discount.started",
        target_type: "catalogue_temporary_discount",
        target_id: out.run.discount_id,
        after: {
          rows_changed: out.planned.rows_changed,
          counts: out.planned.counts,
          below_floor: out.planned.below_floor,
        },
        is_sensitive: true,
      });
    } catch (err) {
      logger.error({ err, brand, discount_id: row.discount_id }, "temporary-discount start failed");
    }
  }
  return started;
}

/** The sweep: start what is due, end what is over — every brand. */
async function sweepAllBrands({ now = new Date() } = {}) {
  const out = [];
  for (const brand of BRANDS) {
    try {
      // End first: a sale ending and the next one starting in the same minute
      // must restore before the new one plans against the shelf.
      const ended = await revertExpired({ brand, now });
      const started = await startDue({ brand, now });
      if (ended.length || started.length) out.push({ brand, ended, started });
      // Side work that must never hold up prices: the 24-hour "ends soon"
      // nudge to the owner, and the customer announcement's next batch.
      await require("./temporary-discount.alerts")
        .notifyEndingSoon({ brand, now })
        .catch((err) => logger.error({ err, brand }, "temporary-discount ending-soon alert failed"));
      await require("./temporary-discount.announce")
        .processAnnouncements({ brand })
        .catch((err) => logger.error({ err, brand }, "temporary-discount announcement batch failed"));
    } catch (err) {
      logger.error({ err, brand }, "temporary-discount sweep failed for brand");
    }
  }
  return out;
}

/** Back-compat name for the expiry half of the sweep. */
async function revertExpiredAllBrands({ now = new Date() } = {}) {
  return sweepAllBrands({ now });
}

/**
 * Status for the modal: the open sale (scheduled or live), recent history, the
 * stored ₦/$ rate, catalogue sizes and how bundles split.
 */
async function getStatus({ brand }) {
  // Settle the clock first, so the modal never shows a stale state.
  await revertExpired({ brand });
  await startDue({ brand });

  const [open, recent, fx, counts, bundles] = await Promise.all([
    repo.openRun({ brand }),
    repo.recentRuns({ brand, limit: 5 }),
    repo.configuredFx({ brand }),
    repo.sectionCounts({ brand }),
    repo.bundleCounts({ brand }),
  ]);

  return {
    fx_rate: fx,
    // `active` keeps its v1 meaning for older clients: the open sale, live or
    // scheduled (its `status` says which).
    active: toDto(open),
    recent: recent.map(toDto),
    counts,
    bundles,
  };
}

/**
 * The live sale in one line, for the Hub-wide staff banner (every signed-in
 * staff member sees it, so they quote the sale price). Null when none is live.
 */
async function liveSummary({ brand }) {
  const row = await repo.publicLiveSale({ brand }).catch(() => null);
  if (!row) return null;
  return {
    discount_type: row.discount_type,
    value: Number(row.value),
    ends_at: row.period_end,
    bundle_mode: row.bundle_mode,
    bundle_discount_type: row.bundle_discount_type || null,
    bundle_value: row.bundle_value === null ? null : Number(row.bundle_value),
    service_mode: row.service_mode || "none",
    service_discount_type: row.service_discount_type || null,
    service_value:
      row.service_value === null || row.service_value === undefined
        ? null
        : Number(row.service_value),
  };
}

/** Normalise the bundle block input into run columns. */
function bundleInput({ bundle_mode = "none", bundle_discount_type = null, bundle_value = null }) {
  if (bundle_mode === "own") {
    return {
      bundle_mode,
      bundle_discount_type,
      bundle_value: Number(bundle_value),
    };
  }
  return { bundle_mode: bundle_mode === "same" ? "same" : "none", bundle_discount_type: null, bundle_value: null };
}

/**
 * Normalise the services block input into run columns. Services keep their
 * price unless the owner says otherwise (default 'none').
 */
function serviceInput({ service_mode = "none", service_discount_type = null, service_value = null }) {
  if (service_mode === "own") {
    return {
      service_mode,
      service_discount_type,
      service_value: Number(service_value),
    };
  }
  return {
    service_mode: service_mode === "same" ? "same" : "none",
    service_discount_type: null,
    service_value: null,
  };
}

/**
 * Read-only preview, built by the same planner the apply uses: per-section
 * counts, a before → after sample, items the ₦ amount leaves alone, prices
 * that go below their minimum, and how bundles are priced.
 */
async function preview({
  brand,
  discount_type,
  value,
  rounding = "exact",
  bundle_mode,
  bundle_discount_type,
  bundle_value,
  service_mode,
  service_discount_type,
  service_value,
}) {
  const run = {
    discount_type,
    value,
    rounding,
    ...bundleInput({ bundle_mode, bundle_discount_type, bundle_value }),
    ...serviceInput({ service_mode, service_discount_type, service_value }),
  };
  const [planned, sample, fx, bundles] = await Promise.all([
    planCatalogue({ brand, run }),
    repo.sampleStyled({ brand, limit: 5 }),
    repo.configuredFx({ brand }),
    repo.bundleCounts({ brand }),
  ]);
  const main = { type: discount_type, value: Number(value) };
  const rows = sample.map((s) => {
    const ngnAfter = math.reduceNgn(s.retail_price_ngn, main);
    const usdAfter = ngnAfter
      ? math.followUsd(s.retail_price_usd, s.retail_price_ngn, ngnAfter, rounding)
      : null;
    return {
      name: s.name,
      ngn: num(s.retail_price_ngn),
      new_ngn: ngnAfter ? Number(ngnAfter.toFixed(2)) : null,
      current_usd: num(s.retail_price_usd),
      new_usd: usdAfter ? Number(usdAfter.toFixed(2)) : num(s.retail_price_usd),
      // Kept for older clients: true when the ₦ amount leaves the price alone.
      excluded: !ngnAfter,
    };
  });
  return {
    discount_type,
    value: Number(value),
    rounding,
    fx_rate: fx,
    bundle_mode: run.bundle_mode,
    bundle_discount_type: run.bundle_discount_type,
    bundle_value: run.bundle_value,
    service_mode: run.service_mode,
    service_discount_type: run.service_discount_type,
    service_value: run.service_value,
    counts: planned.counts,
    sample: rows,
    excluded_count: planned.excluded,
    below_floor_count: planned.below_floor,
    bundles,
  };
}

/** Post-commit: event + audit for a sale that was scheduled or went live. */
async function recordApplied({ brand, user, request_id, run, planned }) {
  events.emit(planned ? "temporary_discount.applied" : "temporary_discount.scheduled", {
    brand,
    discount_id: run.discount_id,
    discount_type: run.discount_type,
    value: Number(run.value),
    rows_changed: planned ? planned.rows_changed : 0,
    period_start: run.period_start,
    period_end: run.period_end,
  });
  await audit({
    business: brand,
    user_id: user ? user.user_id : null,
    action_key: planned
      ? "catalogue.temporary_discount.applied"
      : "catalogue.temporary_discount.scheduled",
    target_type: "catalogue_temporary_discount",
    target_id: run.discount_id,
    after: {
      discount_type: run.discount_type,
      value: Number(run.value),
      rounding: run.rounding,
      bundle_mode: run.bundle_mode,
      bundle_discount_type: run.bundle_discount_type,
      bundle_value: run.bundle_value,
      service_mode: run.service_mode,
      service_discount_type: run.service_discount_type,
      service_value: run.service_value,
      period_start: run.period_start,
      period_end: run.period_end,
      rows_changed: planned ? planned.rows_changed : 0,
      counts: planned ? planned.counts : {},
      below_floor: planned ? planned.below_floor : 0,
    },
    is_sensitive: true,
    request_id,
  });
}

/**
 * Apply a sale: live now when its start has arrived, otherwise scheduled.
 * Refused while another sale is open — two sales cannot own the same prices.
 */
async function apply({
  brand,
  user,
  request_id,
  discount_type,
  value,
  rounding = "exact",
  period_start,
  period_end,
  bundle_mode,
  bundle_discount_type,
  bundle_value,
  service_mode,
  service_discount_type,
  service_value,
  confirm,
  now = new Date(),
}) {
  if (confirm !== true) {
    fail(
      "CONFIRMATION_REQUIRED",
      "Temporary discount attempted without confirmation",
      400,
      "Tick the confirmation box before applying the discount.",
    );
  }

  // Settle the clock: an expired sale the sweep hasn't reached can't block a
  // new one.
  await revertExpired({ brand, now });

  const bundle = bundleInput({ bundle_mode, bundle_discount_type, bundle_value });
  const services = serviceInput({ service_mode, service_discount_type, service_value });
  const startsNow = new Date(period_start) <= now;

  let out;
  try {
    out = await transaction(async (client) => {
      const open = await repo.openRun({ client, brand, lock: true });
      if (open) {
        fail(
          "DISCOUNT_ALREADY_ACTIVE",
          "A temporary discount is already open for this brand",
          409,
          open.status === "scheduled"
            ? "A sale is already scheduled. Cancel it, or wait for it to finish, before setting up another."
            : "A sale is already running. End it, or let it finish, before starting another.",
          { details: { discount_id: open.discount_id, status: open.status } },
        );
      }
      const fx = await repo.configuredFx({ client, brand });
      const inserted = await repo.insertRun({
        client,
        brand,
        status: startsNow ? "active" : "scheduled",
        type: discount_type,
        value,
        rounding,
        fx,
        period_start,
        period_end,
        ...bundle,
        ...services,
        applied_by: user ? user.user_id : null,
      });
      const run = {
        discount_id: inserted.discount_id,
        discount_type,
        value: Number(value),
        rounding,
        period_start,
        period_end,
        ...bundle,
        ...services,
      };
      const planned = startsNow ? await startRunTx({ client, brand, run }) : null;
      return { run, planned, applied_at: inserted.applied_at };
    });
  } catch (err) {
    // Two Applies at the same instant: the open-sale unique index lets one win.
    if (err && err.code === "23505")
      fail(
        "DISCOUNT_ALREADY_ACTIVE",
        "A temporary discount is already open for this brand",
        409,
        "Another sale was just set up. Reopen the window to see it.",
      );
    throw err;
  }

  await recordApplied({ brand, user, request_id, run: out.run, planned: out.planned });

  const fresh = await repo.openRun({ brand });
  return toDto(
    fresh && fresh.discount_id === out.run.discount_id
      ? fresh
      : { ...out.run, status: out.planned ? "active" : "scheduled", applied_at: out.applied_at, snapshot_version: 2 },
  );
}

/**
 * End the open sale now: a live one has its prices restored (edit-safe); a
 * scheduled one is simply cancelled (nothing was ever changed).
 */
async function undo({ brand, user, request_id, discount_id = null }) {
  const out = await transaction(async (client) => {
    const open = await repo.openRun({ client, brand, lock: true });
    if (!open) {
      fail(
        "NO_ACTIVE_DISCOUNT",
        "There is no open temporary discount to undo",
        409,
        "There is no sale running or scheduled right now.",
      );
    }
    if (discount_id && open.discount_id !== discount_id) {
      fail(
        "DISCOUNT_CHANGED",
        "That discount is no longer the open one",
        409,
        "That sale has already ended. Reopen the window to see the current state.",
      );
    }
    const run = await repo.loadRun({ client, brand, discount_id: open.discount_id, lock: true });
    const was = run.status;
    let r = { restored: 0, kept_edits: 0 };
    if (was === "active") r = await restoreTx({ client, brand, run });
    const claimed = await repo.closeRun({
      client,
      brand,
      discount_id: run.discount_id,
      from: [was],
      status: "undone",
      reason: "manual",
      user_id: user ? user.user_id : null,
      kept_edits: r.kept_edits,
    });
    if (!claimed) {
      fail(
        "NO_ACTIVE_DISCOUNT",
        "The discount ended before it could be undone",
        409,
        "That sale just ended. Reopen the window to see the current state.",
      );
    }
    return { run, ...r, was };
  });

  events.emit("temporary_discount.undone", {
    brand,
    discount_id: out.run.discount_id,
    rows_restored: out.restored,
    kept_edits: out.kept_edits,
    was: out.was,
  });
  await audit({
    business: brand,
    user_id: user ? user.user_id : null,
    action_key:
      out.was === "scheduled"
        ? "catalogue.temporary_discount.cancelled"
        : "catalogue.temporary_discount.undone",
    target_type: "catalogue_temporary_discount",
    target_id: out.run.discount_id,
    before: {
      status: out.was,
      discount_type: out.run.discount_type,
      value: Number(out.run.value),
      period_start: out.run.period_start,
      period_end: out.run.period_end,
    },
    after: { rows_restored: out.restored, kept_edits: out.kept_edits, reason: "manual" },
    is_sensitive: true,
    request_id,
  });

  return {
    status: "undone",
    was: out.was,
    discount_id: out.run.discount_id,
    rows_restored: out.restored,
    kept_edits: out.kept_edits,
  };
}

/**
 * Move the end of the open sale — extend it, or bring it forward. The new end
 * must be in the future and after the start; to stop right now, use undo.
 */
async function extend({ brand, user, request_id, discount_id = null, period_end, now = new Date() }) {
  const out = await transaction(async (client) => {
    const open = await repo.openRun({ client, brand, lock: true });
    if (!open) {
      fail(
        "NO_ACTIVE_DISCOUNT",
        "There is no open temporary discount to change",
        409,
        "There is no sale running or scheduled right now.",
      );
    }
    if (discount_id && open.discount_id !== discount_id) {
      fail(
        "DISCOUNT_CHANGED",
        "That discount is no longer the open one",
        409,
        "That sale has already ended. Reopen the window to see the current state.",
      );
    }
    const end = new Date(period_end);
    if (end <= now)
      fail(
        "PERIOD_IN_PAST",
        "The new end is not in the future",
        422,
        "Pick an end date in the future — to stop the sale now, use “End now”.",
      );
    if (end <= new Date(open.period_start))
      fail(
        "PERIOD_INVALID",
        "The new end is before the start",
        422,
        "The sale must end after it starts.",
      );
    const row = await repo.setPeriodEnd({ client, brand, discount_id: open.discount_id, period_end });
    return { open, row };
  });

  events.emit("temporary_discount.extended", {
    brand,
    discount_id: out.open.discount_id,
    period_end: out.row.period_end,
    previous_period_end: out.open.period_end,
  });
  await audit({
    business: brand,
    user_id: user ? user.user_id : null,
    action_key: "catalogue.temporary_discount.period_changed",
    target_type: "catalogue_temporary_discount",
    target_id: out.open.discount_id,
    before: { period_end: out.open.period_end },
    after: { period_end: out.row.period_end },
    request_id,
  });
  const fresh = await repo.openRun({ brand });
  return toDto(fresh);
}

module.exports = {
  getStatus,
  liveSummary,
  preview,
  apply,
  undo,
  extend,
  revertExpired,
  startDue,
  sweepAllBrands,
  revertExpiredAllBrands,
  // exported for tests
  planCatalogue,
  toDto,
};
