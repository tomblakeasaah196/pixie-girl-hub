/**
 * Temporary discount on USD selling prices — repository.
 * Parameterised SQL only.
 *
 * A "sale window": the owner picks a period and a reduction (a percentage, or
 * a flat ₦ amount per unit), and every USD SELLING price in the catalogue is
 * recomputed from a reduced rate using the same derivation the FX reprice tool
 * uses (usd = ngn / rate — see template 000061 and usd-reprice.repo):
 *
 *     percentage p%     → rate = fx / (1 - p/100)
 *     flat ₦ amount a   → usd  = (ngn - a) / fx
 *
 * The prior USD values are snapshotted per row BEFORE the write, in the same
 * shape catalogue_usd_reprice_runs uses, so ending the period (or Undo) puts
 * back the exact numbers that were there. Reverting is deliberately NOT
 * "reprice at the old rate": that would resurrect whatever the FX tool would
 * produce today, not what the shelf actually said yesterday — including any
 * price that had been hand-edited to something that isn't a clean ngn/rate.
 *
 * Scope is the catalogue's SELLING prices only:
 *   product_variants · styled_products · styled_product_variants ·
 *   bundle_offers · service_offerings
 * The three premium ladders (styled_size_tiers, styled_lace_sizes,
 * styled_product_colours) are deliberately NOT discounted — owner decision,
 * Nov 2026: a sale moves what a customer pays, not the price ladder's
 * composition. Those ladders are also brand-global rather than per-product
 * (size tiers and lace sizes carry no styled_id at all), so they cannot be
 * scoped to "these styled products" anyway.
 *
 * The table-ref/row-scoping helpers are imported from usd-reprice.repo so the
 * two tools can never disagree about which rows make up the catalogue — in
 * particular the base-products-only rule that keeps separately-authored Care
 * SKUs out of a catalogue-wide action.
 */

"use strict";

const { ex } = require("../../config/database");
const { assertBrand: brandSchema } = require("../../config/brands");
const repriceRepo = require("./usd-reprice.repo");
const { charmRound, Decimal } = require("../../utils/money");

/** The SQL runner every query goes through (see setQueryRunner). Defaults to
 *  config/database#ex, which joins the caller's transaction when given a
 *  client and the pool otherwise. */
let runner = ex;

/** The catalogue's selling-price sections (premium ladders excluded). */
const SELLING_KEYS = new Set([
  "variants",
  "styled",
  "styled_variants",
  "bundles",
  "services",
]);

const TABLES = repriceRepo.TABLES.filter((t) => SELLING_KEYS.has(t.key));

// ── Derivation math (mirrored in SQL below — keep the two in sync) ──

/**
 * Convert an NGN amount to USD at `rate` under `rounding`.
 *
 * Byte-for-byte the same result as usd-reprice.service#roundUsd — deliberately
 * duplicated rather than required from there, because that module pulls in the
 * workflow engine, the audit writer and the DB pool, and a repository module
 * must stay loadable on its own. temporary-discount.test.js asserts the two
 * agree, so the duplication cannot silently drift.
 *
 * @param {number|string|null} ngn
 * @param {number|string} rate  NGN per 1 USD
 * @param {"exact"|"whole"|"ninety_nine"} rounding
 * @returns {number|null}
 */
function roundUsd(ngn, rate, rounding = "exact") {
  if (ngn === null || ngn === undefined) return null;
  const amount = new Decimal(ngn);
  const x = amount.dividedBy(new Decimal(rate));
  if (rounding === "whole")
    return Number(x.toDecimalPlaces(0, Decimal.ROUND_HALF_UP));
  if (rounding === "ninety_nine") return Number(charmRound(x, "USD"));
  return Number(x.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
}

/**
 * The reduced rate for a PERCENTAGE discount: fx / (1 - p/100).
 *
 * Dividing by this rate is multiplying the plain conversion by (1 - p/100),
 * to the last decimal place — which is what lets the percentage path reuse the
 * exact rounding shape the FX tool already uses.
 *
 * @param {number|string} fx       NGN per 1 USD
 * @param {number|string} percent  percent OFF, 0 < p < 100
 * @returns {number}
 */
function reducedRate(fx, percent) {
  return Number(fx) / (1 - Number(percent) / 100);
}

/**
 * The ₦ scale factor for a FLAT-AMOUNT discount on a given NGN price:
 * (ngn - amount) / ngn. Per-row, because the same ₦ cut is a bigger reduction
 * off a cheap product than an expensive one.
 *
 * @param {number|string} ngn
 * @param {number|string} amount
 * @returns {number} 0 < factor < 1 (the caller has already excluded ngn <= amount)
 */
function amountRateFactor(ngn, amount) {
  const n = Number(ngn);
  return (n - Number(amount)) / n;
}

/**
 * SQL that converts an NGN column to its DISCOUNTED USD value.
 *
 * `rateParam` is bound to the reduced rate (percentage) or the plain FX rate
 * (amount); `amountParam` is bound to the ₦ reduction and only used by the
 * amount path, exactly mirroring previewUsd below.
 *
 * @param {string} ngnCol
 * @param {string} rateParam    e.g. "$1"
 * @param {string} rounding     "exact" | "whole" | "ninety_nine"
 * @param {"percentage"|"amount"} type
 * @param {string|null} amountParam  e.g. "$2" (amount only)
 * @returns {string}
 */
function discountExpr(ngnCol, rateParam, rounding, type, amountParam) {
  const numerator =
    type === "amount"
      ? `(${ngnCol}::numeric - ${amountParam})`
      : `${ngnCol}::numeric`;
  const x = `(${numerator} / ${rateParam})`;
  if (rounding === "whole") return `ROUND(${x}, 0)`;
  if (rounding === "ninety_nine") return `(FLOOR(${x}) + 0.99)`;
  return `ROUND(${x}, 2)`;
}

/**
 * JS mirror of the apply math, for the preview and unit tests: what ONE NGN
 * price becomes under this discount. Mirrors discountExpr exactly — the same
 * pairing usd-reprice.test.js guards for the FX tool.
 *
 * @param {number|string|null} ngn
 * @param {number|string} fx  NGN per 1 USD
 * @param {{type:"percentage"|"amount", value:number|string,
 *          rounding?:"exact"|"whole"|"ninety_nine"}} discount
 * @returns {{usd:number|null, plain_usd:number|null, excluded:boolean,
 *            reason:string|null}}
 */
function previewUsd(ngn, fx, { type, value, rounding = "exact" }) {
  if (ngn === null || ngn === undefined) {
    return { usd: null, plain_usd: null, excluded: false, reason: null };
  }
  const n = Number(ngn);
  const plain = roundUsd(n, fx, rounding);
  if (!Number.isFinite(n) || n <= 0) {
    // No NGN anchor to discount — nothing to compute.
    return { usd: null, plain_usd: plain, excluded: false, reason: null };
  }
  if (type === "amount") {
    if (n <= Number(value)) {
      // The ₦ cut would take this price to zero or below. Never silently
      // floored to free — surfaced in the preview as excluded.
      return {
        usd: null,
        plain_usd: plain,
        excluded: true,
        reason: "price_not_above_amount",
      };
    }
    return {
      usd: roundUsd(n * amountRateFactor(n, value), fx, rounding),
      plain_usd: plain,
      excluded: false,
      reason: null,
    };
  }
  return {
    usd: roundUsd(n, reducedRate(fx, value), rounding),
    plain_usd: plain,
    excluded: false,
    reason: null,
  };
}

// ── Row scoping ───────────────────────────────────────────────
//
// Placeholders are numbered by the caller as it binds, because the SET clause
// and the WHERE clause share one numbering space. `whereFor` therefore takes
// `brandParamIdx` (the index `brand` was bound at, or 0 when the table is not
// brand-scoped) plus the indices for the two optional filters.

/** Tables that a styled-scoped discount can reach, and through which column.
 *  `null` = the section has no per-styled identity, so a scoped discount
 *  leaves it alone entirely (bundles and services span the whole catalogue;
 *  base product variants belong to products, not styled products). */
const STYLED_COLUMN = {
  styled: "styled_id",
  styled_variants: "styled_id",
};

/**
 * WHERE clause for one table under this discount.
 *
 * @param {object} def              entry from TABLES
 * @param {object} args
 * @param {string} args.brand
 * @param {number} args.brandParamIdx   placeholder index of `brand` (0 = none)
 * @param {number} [args.minNgnIdx]     placeholder index of the ₦ amount
 * @param {number} [args.styledIdsIdx]  placeholder index of the uuid[] ids
 * @returns {string}
 */
function whereFor(def, { brand, brandParamIdx, minNgnIdx, styledIdsIdx }) {
  // The base scope (non-null NGN source, brand, base-products-only) is the
  // FX tool's, so the two can't drift.
  let w = repriceRepo.affectedWhere(def, brandParamIdx, brand);

  if (minNgnIdx) {
    const ngnCols = [...new Set(Object.values(def.cols))];
    // Amount discounts only touch rows the amount actually reduces.
    const above = ngnCols.map(
      (c) => `(${c} IS NOT NULL AND ${c} > $${minNgnIdx})`,
    );
    w += ` AND (${above.join(" OR ")})`;
  }

  if (styledIdsIdx) {
    const col = STYLED_COLUMN[def.key];
    // `= ANY(array)` — IN (...) takes a list, not a bound array parameter.
    w += col ? ` AND ${col} = ANY($${styledIdsIdx}::uuid[])` : ` AND false`;
  }

  return w;
}

/**
 * True when a styled-scoped discount cannot reach this section at all — it has
 * no per-styled identity (bundles and services span the whole catalogue, base
 * variants belong to a product). Skipped outright rather than queried with an
 * always-false predicate.
 */
function outOfScope(def, styledIds) {
  return (
    Array.isArray(styledIds) &&
    styledIds.length > 0 &&
    !STYLED_COLUMN[def.key]
  );
}

/** Bind the WHERE's optional filters, returning their placeholder indices. */
function bindWhereFilters(params, { minNgn, styledIds }) {
  const out = {};
  if (minNgn !== null && minNgn !== undefined) {
    params.push(minNgn);
    out.minNgnIdx = params.length;
  }
  if (Array.isArray(styledIds) && styledIds.length) {
    params.push(styledIds);
    out.styledIdsIdx = params.length;
  }
  return out;
}

/** Per-section count of rows a run would change, plus the total. Same shape
 *  as usd-reprice.repo#counts so the modal can render one table. */
async function counts({ client, brand, styledIds = null, minNgn = null }) {
  const run = runner(client);
  const out = {};
  let total = 0;
  for (const def of TABLES) {
    if (outOfScope(def, styledIds)) {
      out[def.key] = 0;
      continue;
    }
    const params = [];
    let brandParamIdx = 0;
    if (def.brandScoped) {
      params.push(brand);
      brandParamIdx = 1;
    }
    const idx = bindWhereFilters(params, { minNgn, styledIds });
    const { rows } = await run(
      `SELECT count(*)::int AS n FROM ${repriceRepo.tableRef(brand, def)}
        WHERE ${whereFor(def, { brand, brandParamIdx, ...idx })}`,
      params,
    );
    out[def.key] = rows[0].n;
    total += rows[0].n;
  }
  out.total = total;
  return out;
}

/** A small representative sample for the preview: name + current vs
 *  discounted USD, so the owner sees real products before → after. */
async function sampleStyled({ client, brand, limit = 5, styledIds = null }) {
  const params = [limit];
  let scope = "";
  if (Array.isArray(styledIds) && styledIds.length) {
    params.push(styledIds);
    scope = ` AND styled_id = ANY($2::uuid[])`;
  }
  const { rows } = await runner(client)(
    `SELECT name, retail_price_ngn, retail_price_usd
       FROM ${brandSchema(brand)}.styled_products
      WHERE retail_price_ngn IS NOT NULL AND is_deleted = false${scope}
      ORDER BY created_at DESC
      LIMIT $1`,
    params,
  );
  return rows;
}

/**
 * Apply the discount across every in-scope table in one pass. For each table:
 * snapshot the prior USD values of exactly the rows about to change, then
 * UPDATE those rows from the discounted expression. Runs inside the caller's
 * transaction (client required).
 *
 * @param {object} args
 * @param {object} args.client
 * @param {string} args.brand
 * @param {"percentage"|"amount"} args.type
 * @param {number} args.value      percent off, or ₦ off per unit
 * @param {number} args.fx         NGN per 1 USD (from catalogue_config)
 * @param {"exact"|"whole"|"ninety_nine"} args.rounding
 * @param {string[]|null} args.styledIds
 * @returns {Promise<{snapshot:object[], counts:object, rows_changed:number}>}
 */
async function applyAll({
  client,
  brand,
  type,
  value,
  fx,
  rounding,
  styledIds = null,
}) {
  const run = runner(client);
  const snapshot = [];
  const changed = {};
  let total = 0;

  // Percentage: one reduced rate for every row. Amount: the ₦ cut is applied
  // per row, so the plain FX rate is what gets bound.
  const rate = type === "percentage" ? reducedRate(fx, value) : Number(fx);
  const minNgn = type === "amount" ? Number(value) : null;

  for (const def of TABLES) {
    if (outOfScope(def, styledIds)) {
      changed[def.key] = 0;
      continue;
    }
    const ref = repriceRepo.tableRef(brand, def);
    const usdCols = Object.keys(def.cols);
    const filter = { minNgn, styledIds };

    // 1. Snapshot the prior USD values of exactly the rows this run changes.
    const snapParams = [];
    let snapBrandIdx = 0;
    if (def.brandScoped) {
      snapParams.push(brand);
      snapBrandIdx = 1;
    }
    const snapIdx = bindWhereFilters(snapParams, filter);
    const snapSelect = usdCols.map((c) => `'${c}', ${c}`).join(", ");
    const { rows: snapRows } = await run(
      `SELECT COALESCE(json_agg(json_build_object(
                'pk', ${def.pk}::text, ${snapSelect})), '[]'::json) AS rows
         FROM ${ref}
        WHERE ${whereFor(def, {
          brand,
          brandParamIdx: snapBrandIdx,
          ...snapIdx,
        })}`,
      snapParams,
    );
    const rowsSnap = snapRows[0].rows;

    // Nothing matched the scope — don't issue an UPDATE that would rewrite
    // zero rows and record a phantom section in the snapshot.
    if (!rowsSnap.length) {
      changed[def.key] = 0;
      continue;
    }

    // 2. Recompute each USD column from its NGN source under the discount.
    //    $1 = rate, $2 = ₦ amount (amount path only).
    const params = [rate];
    let amountParam = null;
    if (type === "amount") {
      params.push(Number(value));
      amountParam = `$${params.length}`;
    }
    const sets = Object.entries(def.cols)
      .map(([usd, ngn]) => {
        const next = discountExpr(ngn, "$1", rounding, type, amountParam);
        // Leave the USD value alone where there is no NGN anchor to convert.
        return `${usd} = CASE WHEN ${ngn} IS NULL THEN ${usd} ELSE ${next} END`;
      })
      .join(", ");

    let brandParamIdx = 0;
    if (def.brandScoped) {
      params.push(brand);
      brandParamIdx = params.length;
    }
    const idx = bindWhereFilters(params, filter);

    const res = await run(
      `UPDATE ${ref} SET ${sets}
        WHERE ${whereFor(def, { brand, brandParamIdx, ...idx })}`,
      params,
    );

    changed[def.key] = res.rowCount;
    total += res.rowCount;
    if (res.rowCount > 0) {
      snapshot.push({
        key: def.key,
        table: def.table,
        schema: def.schema || brand,
        pk: def.pk,
        usd_cols: usdCols,
        rows: rowsSnap,
      });
    }
  }

  changed.total = total;
  return { snapshot, counts: changed, rows_changed: total };
}

/** Insert the run row (discount parameters + snapshot for the revert). */
async function insertRun({
  client,
  brand,
  type,
  value,
  rounding,
  fx,
  styledIds,
  period_start,
  period_end,
  rows_changed,
  snapshot,
  counts: sectionCounts,
  applied_by,
}) {
  const { rows } = await runner(client)(
    `INSERT INTO ${brandSchema(brand)}.catalogue_temporary_discounts
       (discount_type, value, rounding, fx_rate, scope, styled_ids,
        period_start, period_end, rows_changed, snapshot, counts, applied_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::uuid[], $7, $8, $9, $10::jsonb,
             $11::jsonb, $12)
     RETURNING discount_id, applied_at`,
    [
      type,
      Number(value),
      rounding,
      Number(fx),
      JSON.stringify({ type, value: Number(value), fx: Number(fx), rounding }),
      styledIds && styledIds.length ? styledIds : null,
      period_start,
      period_end,
      rows_changed,
      JSON.stringify(snapshot || []),
      JSON.stringify(sectionCounts || {}),
      applied_by || null,
    ],
  );
  return rows[0];
}

/** The live (active) discount for this brand, or null. */
async function activeRun({ client, brand }) {
  const { rows } = await runner(client)(
    `SELECT d.discount_id, d.discount_type, d.value, d.rounding, d.fx_rate,
            d.styled_ids, d.period_start, d.period_end, d.rows_changed,
            d.counts, d.applied_at, u.email AS applied_by_email
       FROM ${brandSchema(brand)}.catalogue_temporary_discounts d
       LEFT JOIN shared.users u ON u.user_id = d.applied_by
      WHERE d.status = 'active'
      LIMIT 1`,
  );
  return rows[0] || null;
}

/** Active discounts whose window has closed — the cron sweep's work list. */
async function dueRuns({ client, brand, now = new Date() }) {
  const { rows } = await runner(client)(
    `SELECT discount_id, period_end
       FROM ${brandSchema(brand)}.catalogue_temporary_discounts
      WHERE status = 'active' AND period_end <= $1
      ORDER BY period_end ASC`,
    [now],
  );
  return rows;
}

/** One run with its snapshot (the revert needs the full row). */
async function loadRun({ client, brand, discount_id }) {
  const { rows } = await runner(client)(
    `SELECT discount_id, discount_type, value, rounding, fx_rate, styled_ids,
            period_start, period_end, rows_changed, snapshot, counts, status
       FROM ${brandSchema(brand)}.catalogue_temporary_discounts
      WHERE discount_id = $1`,
    [discount_id],
  );
  return rows[0] || null;
}

/** Recent runs, for the modal's history list. */
async function recentRuns({ client, brand, limit = 5 }) {
  const { rows } = await runner(client)(
    `SELECT d.discount_id, d.discount_type, d.value, d.rounding,
            d.period_start, d.period_end, d.rows_changed, d.status,
            d.revert_reason, d.reverted_at, d.applied_at,
            u.email AS applied_by_email
       FROM ${brandSchema(brand)}.catalogue_temporary_discounts d
       LEFT JOIN shared.users u ON u.user_id = d.applied_by
      ORDER BY d.applied_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/**
 * Restore every snapshotted USD value for a run (set-based per table via
 * json_to_recordset). Same shape and implementation as the FX tool's restore,
 * because the snapshot is the same shape by design.
 */
async function restoreSnapshot({ client, brand, snapshot }) {
  const run = runner(client);
  let restored = 0;
  for (const entry of snapshot || []) {
    const ref = entry.schema
      ? `${entry.schema}.${entry.table}`
      : `${brandSchema(brand)}.${entry.table}`;
    const cols = entry.usd_cols || [];
    if (!cols.length) continue;
    const sets = cols.map((c) => `${c} = s."${c}"`).join(", ");
    const recordCols = ["pk text", ...cols.map((c) => `"${c}" numeric`)].join(
      ", ",
    );
    const res = await run(
      `UPDATE ${ref} AS t SET ${sets}
         FROM json_to_recordset($1::json) AS s(${recordCols})
        WHERE t.${entry.pk}::text = s.pk`,
      [JSON.stringify(entry.rows || [])],
    );
    restored += res.rowCount;
  }
  return restored;
}

/**
 * Mark a run no longer live. Guarded on `status = 'active'`, so the cron, a
 * lazy revert and a manual Undo racing each other can only ever revert ONCE —
 * losers get no row back and skip the restore.
 *
 * @returns {Promise<boolean>} true when THIS call made the transition.
 */
async function closeRun({
  client,
  brand,
  discount_id,
  status,
  reason,
  user_id,
}) {
  const { rowCount } = await runner(client)(
    `UPDATE ${brandSchema(brand)}.catalogue_temporary_discounts
        SET status = $2, revert_reason = $3, reverted_at = now(), reverted_by = $4
      WHERE discount_id = $1 AND status = 'active'`,
    [discount_id, status, reason, user_id || null],
  );
  return rowCount > 0;
}

/** The stored FX rate (NGN per USD) the discount derives from, or null. */
async function configuredFx({ client, brand }) {
  const { rows } = await runner(client)(
    `SELECT usd_fx_rate FROM ${brandSchema(brand)}.catalogue_config
      WHERE singleton = true`,
  );
  const rate = rows[0] ? Number(rows[0].usd_fx_rate) : NaN;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/**
 * Swap the SQL runner. Production never calls this: the repository resolves
 * queries through config/database#ex so it joins the caller's transaction.
 * It exists so tests/helpers/temporary-discount-repo-pglite.node.cjs can drive
 * the REAL SQL against an embedded PostgreSQL and catch placeholder-numbering
 * bugs that a mocked client cannot see.
 *
 * @param {(client?: object) => (sql: string, params?: any[]) => Promise<any>} fn
 */
function setQueryRunner(fn) {
  runner = fn;
}

module.exports = {
  setQueryRunner,
  TABLES,
  SELLING_KEYS,
  reducedRate,
  amountRateFactor,
  discountExpr,
  previewUsd,
  whereFor,
  counts,
  sampleStyled,
  applyAll,
  insertRun,
  activeRun,
  dueRuns,
  loadRun,
  recentRuns,
  restoreSnapshot,
  closeRun,
  configuredFx,
};
