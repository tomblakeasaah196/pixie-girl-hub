/**
 * Temporary discount on USD selling prices — business logic.
 * Transaction + snapshot + revert + audit + event.
 *
 * Owner directive (Nov 2026): "pick a period, then percentage reduction or
 * amount reduction. Every product's amount reduces by that amount, using the
 * exchange rate in config. Store it in the DB and revert at the end of the
 * period." No approval step — gated by catalogue:edit on the route.
 *
 * Lifecycle of one discount:
 *
 *   preview  → counts + a before/after sample, writes nothing
 *   apply    → one transaction: snapshot prior USD, write discounted USD,
 *              insert the run row (period + snapshot)
 *   revert   → restore the snapshot, close the run. Three independent paths,
 *              all idempotent and safe to race on `status = 'active'`:
 *                · the cron sweep, once period_end has passed
 *                · a lazy revert on read, so a closed window can never keep
 *                  showing sale prices while the books say full price
 *                · a manual Undo while the window is still open
 *
 * One live discount per brand — enforced by a partial unique index, so two
 * simultaneous Applies cannot both win.
 */

"use strict";

const repo = require("./temporary-discount.repo");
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
    applied_by_email: row.applied_by_email || null,
  };
}

/**
 * Revert every active discount on this brand whose period has closed.
 *
 * Called by the cron sweep (every 5 minutes, all brands) and lazily from the
 * read path. Returns the discounts it actually reverted; a discount already
 * reverted by a racing caller is skipped without touching prices twice.
 *
 * @param {object} args
 * @param {string} args.brand
 * @param {Date} [args.now]
 * @param {object} [args.user]  the staff member whose read triggered it, if any
 * @returns {Promise<Array<{discount_id:string, rows_restored:number}>>}
 */
async function revertExpired({ brand, now = new Date(), user = null, request_id }) {
  const due = await repo.dueRuns({ brand, now });
  const reverted = [];

  for (const row of due) {
    try {
      const out = await transaction(async (client) => {
        const run = await repo.loadRun({
          client,
          brand,
          discount_id: row.discount_id,
        });
        if (!run || run.status !== "active") return null;

        // Claim the transition FIRST: if a racing caller (cron vs lazy read vs
        // Undo) already closed it, rowCount is 0 and we must not restore again.
        const claimed = await repo.closeRun({
          client,
          brand,
          discount_id: row.discount_id,
          status: "ended",
          reason: "expired",
          user_id: user ? user.user_id : null,
        });
        if (!claimed) return null;

        const restored = await repo.restoreSnapshot({
          client,
          brand,
          snapshot: run.snapshot,
        });
        return { discount_id: run.discount_id, rows_restored: restored, run };
      });

      if (!out) continue;
      reverted.push({
        discount_id: out.discount_id,
        rows_restored: out.rows_restored,
      });

      events.emit("temporary_discount.ended", {
        brand,
        discount_id: out.discount_id,
        rows_restored: out.rows_restored,
        reason: "expired",
      });
      await audit({
        business: brand,
        user_id: user ? user.user_id : null,
        action_key: "catalogue.temporary_discount.reverted",
        target_type: "catalogue_temporary_discount",
        target_id: out.discount_id,
        before: {
          discount_type: out.run.discount_type,
          value: Number(out.run.value),
          period_end: out.run.period_end,
        },
        after: { rows_restored: out.rows_restored, reason: "expired" },
        is_sensitive: true,
        request_id,
      });
    } catch (err) {
      // One bad discount must not stop the sweep for the rest, and must never
      // throw into a customer's page render on the lazy path.
      logger.error(
        { err, brand, discount_id: row.discount_id },
        "temporary-discount revert failed",
      );
    }
  }

  return reverted;
}

/** Revert closed windows across every brand — the cron entry point. */
async function revertExpiredAllBrands({ now = new Date() } = {}) {
  const out = [];
  for (const brand of BRANDS) {
    try {
      const done = await revertExpired({ brand, now });
      if (done.length) out.push({ brand, reverted: done });
    } catch (err) {
      logger.error({ err, brand }, "temporary-discount sweep failed for brand");
    }
  }
  return out;
}

/**
 * Status for the modal: the live discount (if any), recent history, the FX
 * rate the derivation will use, and the per-section counts an apply would hit
 * right now.
 */
async function getStatus({ brand }) {
  // A closed window is reverted before anything is reported, so the modal can
  // never show "active" for a period that has already ended.
  await revertExpired({ brand });

  const [active, recent, fx] = await Promise.all([
    repo.activeRun({ brand }),
    repo.recentRuns({ brand, limit: 5 }),
    repo.configuredFx({ brand }),
  ]);

  // Counts are only meaningful against a concrete reduction, which the modal
  // hasn't picked yet on open — so report the size of the catalogue it can
  // touch, un-narrowed.
  const counts = await repo.counts({ brand });

  return {
    fx_rate: fx,
    active: toDto(active),
    recent: recent.map(toDto),
    counts,
  };
}

/**
 * Read-only preview: per-section counts + a before/after sample of real styled
 * products. Nothing is written.
 */
async function preview({
  brand,
  discount_type,
  value,
  rounding = "exact",
  styled_ids = null,
}) {
  const fx = await repo.configuredFx({ brand });
  if (!fx) {
    fail(
      "FX_RATE_MISSING",
      "No USD exchange rate is configured for this brand",
      409,
      "Set the USD exchange rate in Catalogue → Config first — a temporary discount is derived from it.",
    );
  }

  const [counts, sample] = await Promise.all([
    repo.counts({
      brand,
      styledIds: styled_ids,
      minNgn: discount_type === "amount" ? Number(value) : null,
    }),
    repo.sampleStyled({ brand, limit: 5, styledIds: styled_ids }),
  ]);

  const rows = sample.map((s) => {
    const out = repo.previewUsd(s.retail_price_ngn, fx, {
      type: discount_type,
      value,
      rounding,
    });
    return {
      name: s.name,
      ngn: num(s.retail_price_ngn),
      current_usd: num(s.retail_price_usd),
      new_usd: out.usd,
      excluded: out.excluded,
    };
  });

  return {
    discount_type,
    value: Number(value),
    rounding,
    fx_rate: fx,
    counts,
    sample: rows,
    // Anything excluded is a price the ₦ amount would take to zero or below —
    // surfaced, never silently floored.
    excluded_count: rows.filter((r) => r.excluded).length,
  };
}

/** Post-commit: event + audit for an applied discount. */
async function recordApplied({ brand, user, request_id, run }) {
  events.emit("temporary_discount.applied", {
    brand,
    discount_id: run.discount_id,
    discount_type: run.discount_type,
    value: run.value,
    rows_changed: run.rows_changed,
    period_start: run.period_start,
    period_end: run.period_end,
  });
  await audit({
    business: brand,
    user_id: user ? user.user_id : null,
    action_key: "catalogue.temporary_discount.applied",
    target_type: "catalogue_temporary_discount",
    target_id: run.discount_id,
    after: {
      discount_type: run.discount_type,
      value: run.value,
      fx_rate: run.fx_rate,
      rounding: run.rounding,
      styled_ids: run.styled_ids || null,
      period_start: run.period_start,
      period_end: run.period_end,
      rows_changed: run.rows_changed,
      counts: run.counts,
    },
    is_sensitive: true,
    request_id,
  });
}

/**
 * Apply the discount: snapshot, write, record — one transaction.
 *
 * Refused while another discount is live; it must be ended or undone first,
 * because two overlapping discounts cannot both own the same price columns.
 */
async function apply({
  brand,
  user,
  request_id,
  discount_type,
  value,
  rounding = "exact",
  styled_ids = null,
  period_start,
  period_end,
  confirm,
}) {
  if (confirm !== true) {
    fail(
      "CONFIRMATION_REQUIRED",
      "Temporary discount attempted without confirmation",
      400,
      "Tick the confirmation box before applying the discount.",
    );
  }

  // Reverting closed windows first means an expired discount that the cron
  // hasn't reached yet can't block a fresh one.
  await revertExpired({ brand });

  const out = await transaction(async (client) => {
    const live = await repo.activeRun({ client, brand });
    if (live) {
      fail(
        "DISCOUNT_ALREADY_ACTIVE",
        "A temporary discount is already active for this brand",
        409,
        "A temporary discount is already running. Undo it, or let its period end, before starting another.",
        { details: { discount_id: live.discount_id } },
      );
    }

    const fx = await repo.configuredFx({ client, brand });
    if (!fx) {
      fail(
        "FX_RATE_MISSING",
        "No USD exchange rate is configured for this brand",
        409,
        "Set the USD exchange rate in Catalogue → Config first — a temporary discount is derived from it.",
      );
    }

    const { snapshot, counts, rows_changed } = await repo.applyAll({
      client,
      brand,
      type: discount_type,
      value,
      fx,
      rounding,
      styledIds: styled_ids,
    });

    const run = await repo.insertRun({
      client,
      brand,
      type: discount_type,
      value,
      rounding,
      fx,
      styledIds: styled_ids,
      period_start,
      period_end,
      rows_changed,
      snapshot,
      counts,
      applied_by: user ? user.user_id : null,
    });

    return {
      ...run,
      discount_type,
      value: Number(value),
      rounding,
      fx_rate: fx,
      styled_ids: styled_ids && styled_ids.length ? styled_ids : null,
      period_start,
      period_end,
      rows_changed,
      counts,
      counts_snapshot: counts,
    };
  });

  await recordApplied({ brand, user, request_id, run: out });

  // The run IS live now, so its status is 'active' — the caller learns the
  // action succeeded from this being a 200 plus a run they can act on.
  return toDto({ ...out, counts: out.counts_snapshot });
}

/**
 * End the live discount early and put the prices back. Same restore as the
 * cron, but the owner asked for it — so the reason is recorded as 'manual'.
 */
async function undo({ brand, user, request_id, discount_id = null }) {
  const out = await transaction(async (client) => {
    const live = await repo.activeRun({ client, brand });
    if (!live) {
      fail(
        "NO_ACTIVE_DISCOUNT",
        "There is no active temporary discount to undo",
        409,
        "There is no temporary discount running right now.",
      );
    }
    // A caller that named a different discount is looking at stale state.
    if (discount_id && live.discount_id !== discount_id) {
      fail(
        "DISCOUNT_CHANGED",
        "That discount is no longer the active one",
        409,
        "That discount has already ended. Reopen the window to see the current state.",
      );
    }

    // Read the snapshot FIRST: once the row is closed it can never be
    // closed again (closeRun only matches status = 'active'), so a failure
    // between the two steps would strand the sale prices permanently.
    const run = await repo.loadRun({
      client,
      brand,
      discount_id: live.discount_id,
    });

    const claimed = await repo.closeRun({
      client,
      brand,
      discount_id: live.discount_id,
      status: "undone",
      reason: "manual",
      user_id: user ? user.user_id : null,
    });
    if (!claimed) {
      fail(
        "NO_ACTIVE_DISCOUNT",
        "The discount ended before it could be undone",
        409,
        "That discount just ended. Reopen the window to see the current state.",
      );
    }

    const restored = await repo.restoreSnapshot({
      client,
      brand,
      snapshot: run.snapshot,
    });
    return { run, restored };
  });

  events.emit("temporary_discount.undone", {
    brand,
    discount_id: out.run.discount_id,
    rows_restored: out.restored,
  });
  await audit({
    business: brand,
    user_id: user ? user.user_id : null,
    action_key: "catalogue.temporary_discount.undone",
    target_type: "catalogue_temporary_discount",
    target_id: out.run.discount_id,
    before: {
      discount_type: out.run.discount_type,
      value: Number(out.run.value),
      period_start: out.run.period_start,
      period_end: out.run.period_end,
    },
    after: { rows_restored: out.restored, reason: "manual" },
    is_sensitive: true,
    request_id,
  });

  return {
    status: "undone",
    discount_id: out.run.discount_id,
    rows_restored: out.restored,
  };
}

module.exports = {
  getStatus,
  preview,
  apply,
  undo,
  revertExpired,
  revertExpiredAllBrands,
};
