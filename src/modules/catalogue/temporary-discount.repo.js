/**
 * Temporary discount (a real ₦ + $ sale) — repository.
 * Parameterised SQL only.
 *
 * A v2 run works in three set-based steps, all inside the caller's
 * transaction:
 *
 *   1. loadSection  — read (and, when applying, lock) every row of a section
 *                     the sale may change. The math (temporary-discount.math)
 *                     turns those rows into a plan: every (row, column)
 *                     with its before → after value.
 *   2. insertItems  — record the plan in catalogue_temporary_discount_items.
 *      writeSection — copy each `after_value` onto the shelf.
 *   3. restoreRun   — at the end, put each `before_value` back ONLY where the
 *                     shelf still says `after_value`. A value staff changed
 *                     during the sale is theirs; it is left alone and counted.
 *
 * Nothing is recomputed on the way back, so the shelf returns to the exact
 * stored numbers — including hand-set prices that are not a clean conversion.
 *
 * Legacy (v1, USD-only) runs kept their prior values as one JSON snapshot on
 * the run row; restoreSnapshot still reverts those exactly as before.
 */

"use strict";

const { ex } = require("../../config/database");
const { assertBrand: brandSchema } = require("../../config/brands");
const {
  SECTIONS,
  SECTION_BY_KEY,
  sectionCols,
  tableRef,
  serviceVariantExpr,
} = require("./temporary-discount.sql");

/** The SQL runner every query goes through (see setQueryRunner). Defaults to
 *  config/database#ex, which joins the caller's transaction when given a
 *  client and the pool otherwise. */
let runner = ex;

const runsTable = (brand) => `${brandSchema(brand)}.catalogue_temporary_discounts`;
const itemsTable = (brand) => `${brandSchema(brand)}.catalogue_temporary_discount_items`;

// ── Reading the catalogue ────────────────────────────────────

/**
 * Every row of one section the sale may change: pk + all written columns
 * (+ the minimum price, where the section has one, for the below-floor count).
 * `lock` takes row locks for the apply, so nobody edits a price between the
 * plan and the write.
 *
 * @returns {Promise<Array<object>>}
 */
async function loadSection({ client, brand, def, lock = false }) {
  const cols = sectionCols(def)
    .map((c) => `t.${c}`)
    .join(", ");
  const params = [];
  const where = [`(${def.prices.map((p) => `t.${p.ngn} IS NOT NULL`).join(" OR ")})`];
  if (def.where) where.push(`t.${def.where}`);
  if (def.brandScoped) {
    params.push(brand);
    where.push(`t.business = $${params.length}`);
  }
  let floorSel = "NULL::numeric AS min_price_ngn";
  let join = "";
  // Service-typed variants are priced by the services block (the service
  // plans them apart from the products); every other section says false.
  const serviceSel = def.hasServiceRows
    ? `${serviceVariantExpr(brand, "t")} AS is_service`
    : `${def.service ? "true" : "false"} AS is_service`;
  if (def.floor) {
    floorSel = `t.${def.floor} AS min_price_ngn`;
  } else if (def.key === "styled") {
    // A styled item sells as its base variant — that variant's floor applies.
    floorSel = "bv.min_price_ngn AS min_price_ngn";
    join = `LEFT JOIN ${brandSchema(brand)}.product_variants bv ON bv.variant_id = t.base_variant_id`;
  }
  const { rows } = await runner(client)(
    `SELECT t.${def.pk}::text AS pk, ${cols}, ${floorSel}, ${serviceSel}
       FROM ${tableRef(brand, def)} t
       ${join}
      WHERE ${where.join(" AND ")}
      ${lock ? "FOR UPDATE OF t" : ""}`,
    params,
  );
  return rows;
}

/**
 * Row counts per section (what a sale could touch at most). Service-typed
 * product variants are counted apart, as `service_products` — the services
 * block prices them, not the main reduction.
 */
async function sectionCounts({ client, brand }) {
  const out = {};
  let total = 0;
  for (const def of SECTIONS) {
    const params = [];
    const where = [`(${def.prices.map((p) => `t.${p.ngn} IS NOT NULL`).join(" OR ")})`];
    if (def.where) where.push(`t.${def.where}`);
    if (def.brandScoped) {
      params.push(brand);
      where.push(`t.business = $${params.length}`);
    }
    const svc = def.hasServiceRows
      ? `count(*) FILTER (WHERE ${serviceVariantExpr(brand, "t")})::int`
      : "0";
    const { rows } = await runner(client)(
      `SELECT count(*)::int AS n, ${svc} AS svc
         FROM ${tableRef(brand, def)} t WHERE ${where.join(" AND ")}`,
      params,
    );
    out[def.key] = rows[0].n - (rows[0].svc || 0);
    if (def.hasServiceRows) out.service_products = rows[0].svc || 0;
    total += rows[0].n;
  }
  out.total = total;
  return out;
}

/** Styled products for the preview's before → after table (newest first). */
async function sampleStyled({ client, brand, limit = 5 }) {
  const { rows } = await runner(client)(
    `SELECT styled_id::text AS pk, name, retail_price_ngn, retail_price_usd,
            compare_at_price_ngn, compare_at_price_usd
       FROM ${brandSchema(brand)}.styled_products
      WHERE retail_price_ngn IS NOT NULL AND is_deleted = false
      ORDER BY created_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/** Bundles split by how the sale prices them (for the preview + modal copy). */
async function bundleCounts({ client, brand }) {
  const { rows } = await runner(client)(
    `SELECT count(*) FILTER (WHERE pricing_model = 'fixed_bundle_price')::int AS fixed,
            count(*) FILTER (WHERE pricing_model <> 'fixed_bundle_price')::int AS item_priced
       FROM ${brandSchema(brand)}.bundle_offers
      WHERE is_active = true`,
  );
  return rows[0] || { fixed: 0, item_priced: 0 };
}

// ── Writing the sale ─────────────────────────────────────────

const ITEM_CHUNK = 1000;

/** Record a section's plan (before → after per column) for this run. */
async function insertItems({ client, brand, discount_id, section, items }) {
  let inserted = 0;
  for (let i = 0; i < items.length; i += ITEM_CHUNK) {
    const chunk = items.slice(i, i + ITEM_CHUNK);
    const res = await runner(client)(
      `INSERT INTO ${itemsTable(brand)}
         (discount_id, section, pk, col, before_value, after_value)
       SELECT $1, $2, s.pk::uuid, s.col, s.before::numeric, s.after::numeric
         FROM json_to_recordset($3::json) AS s(pk text, col text, before text, after text)`,
      [discount_id, section, JSON.stringify(chunk)],
    );
    inserted += res.rowCount || 0;
  }
  return inserted;
}

/** Copy every planned `after_value` of a section onto the shelf. */
async function writeSection({ client, brand, discount_id, def }) {
  let written = 0;
  for (const col of sectionCols(def)) {
    const res = await runner(client)(
      `UPDATE ${tableRef(brand, def)} AS t
          SET ${col} = i.after_value
         FROM ${itemsTable(brand)} i
        WHERE i.discount_id = $1 AND i.section = $2 AND i.col = $3
          AND t.${def.pk} = i.pk`,
      [discount_id, def.key, col],
    );
    written += res.rowCount || 0;
  }
  return written;
}

/**
 * Put a v2 run's prices back. Each value returns to `before_value` only while
 * the shelf still holds the sale's `after_value`; anything else is a change
 * someone made during the sale and is kept.
 *
 * @returns {Promise<{restored:number, kept_edits:number}>}
 *   restored   — values put back
 *   kept_edits — rows (products/variants/…) holding at least one value staff
 *                changed during the sale, which the restore therefore kept
 */
async function restoreRun({ client, brand, discount_id }) {
  let restored = 0;
  for (const def of SECTIONS) {
    for (const col of sectionCols(def)) {
      const res = await runner(client)(
        `UPDATE ${tableRef(brand, def)} AS t
            SET ${col} = i.before_value
           FROM ${itemsTable(brand)} i
          WHERE i.discount_id = $1 AND i.section = $2 AND i.col = $3
            AND t.${def.pk} = i.pk
            AND t.${col} IS NOT DISTINCT FROM i.after_value`,
        [discount_id, def.key, col],
      );
      restored += res.rowCount || 0;
    }
  }
  // Anything still not at its pre-sale value was changed by someone during
  // the sale (the restore above left it alone on purpose).
  let kept = 0;
  for (const def of SECTIONS) {
    const checks = sectionCols(def)
      .map((col) => `(i.col = '${col}' AND t.${col} IS DISTINCT FROM i.before_value)`)
      .join(" OR ");
    const { rows } = await runner(client)(
      `SELECT count(DISTINCT i.pk)::int AS n
         FROM ${itemsTable(brand)} i
         JOIN ${tableRef(brand, def)} t ON t.${def.pk} = i.pk
        WHERE i.discount_id = $1 AND i.section = $2 AND (${checks})`,
      [discount_id, def.key],
    );
    kept += rows[0].n;
  }
  return { restored, kept_edits: kept };
}

/**
 * Restore a LEGACY (v1, USD-only) run's JSON snapshot — set-based per table.
 * Unchanged from v1 so a sale that was live across the upgrade ends exactly as
 * it would have.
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
    const recordCols = ["pk text", ...cols.map((c) => `"${c}" numeric`)].join(", ");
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

// ── The run rows ─────────────────────────────────────────────

const RUN_COLS = `d.discount_id, d.discount_type, d.value, d.rounding, d.fx_rate,
  d.styled_ids, d.period_start, d.period_end, d.rows_changed, d.counts,
  d.status, d.revert_reason, d.reverted_at, d.applied_at, d.started_at,
  d.snapshot_version, d.bundle_mode, d.bundle_discount_type, d.bundle_value,
  d.service_mode, d.service_discount_type, d.service_value,
  d.kept_edits, d.below_floor_count`;

/** Insert a v2 run — 'scheduled' (future start) or 'active' (starts now). */
async function insertRun({
  client,
  brand,
  status,
  type,
  value,
  rounding,
  fx,
  period_start,
  period_end,
  bundle_mode,
  bundle_discount_type,
  bundle_value,
  service_mode,
  service_discount_type,
  service_value,
  applied_by,
}) {
  const { rows } = await runner(client)(
    `INSERT INTO ${runsTable(brand)}
       (status, snapshot_version, discount_type, value, rounding, fx_rate, scope,
        period_start, period_end, bundle_mode, bundle_discount_type, bundle_value,
        applied_by, snapshot, counts,
        service_mode, service_discount_type, service_value)
     VALUES ($1, 2, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12,
             '[]'::jsonb, '{}'::jsonb, $13, $14, $15)
     RETURNING discount_id, applied_at`,
    [
      status,
      type,
      Number(value),
      rounding,
      fx === null || fx === undefined ? null : Number(fx),
      JSON.stringify({ type, value: Number(value), rounding, price_lists: ["storefront", "pos"] }),
      period_start,
      period_end,
      bundle_mode || "none",
      bundle_mode === "own" ? bundle_discount_type : null,
      bundle_mode === "own" ? Number(bundle_value) : null,
      applied_by || null,
      service_mode || "none",
      service_mode === "own" ? service_discount_type : null,
      service_mode === "own" ? Number(service_value) : null,
    ],
  );
  return rows[0];
}

/** Mark a run live with what it changed. */
async function markStarted({ client, brand, discount_id, rows_changed, counts, below_floor, fx }) {
  const { rowCount } = await runner(client)(
    `UPDATE ${runsTable(brand)}
        SET status = 'active', started_at = now(), rows_changed = $2,
            counts = $3::jsonb, below_floor_count = $4,
            fx_rate = COALESCE($5, fx_rate)
      WHERE discount_id = $1 AND status IN ('scheduled','active')`,
    [
      discount_id,
      rows_changed,
      JSON.stringify(counts || {}),
      below_floor || 0,
      fx === null || fx === undefined ? null : Number(fx),
    ],
  );
  return rowCount > 0;
}

/** The open (scheduled or live) run for this brand, or null. */
async function openRun({ client, brand, lock = false }) {
  const { rows } = await runner(client)(
    `SELECT ${RUN_COLS}, u.email AS applied_by_email
       FROM ${runsTable(brand)} d
       LEFT JOIN shared.users u ON u.user_id = d.applied_by
      WHERE d.status IN ('scheduled','active')
      ORDER BY d.applied_at DESC
      LIMIT 1
      ${lock ? "FOR UPDATE OF d" : ""}`,
  );
  return rows[0] || null;
}

/** Live runs whose window has closed — the sweep's revert list. */
async function dueToEnd({ client, brand, now = new Date() }) {
  const { rows } = await runner(client)(
    `SELECT discount_id FROM ${runsTable(brand)}
      WHERE status = 'active' AND period_end <= $1
      ORDER BY period_end ASC`,
    [now],
  );
  return rows;
}

/** Scheduled runs whose start has arrived — the sweep's start list. */
async function dueToStart({ client, brand, now = new Date() }) {
  const { rows } = await runner(client)(
    `SELECT discount_id FROM ${runsTable(brand)}
      WHERE status = 'scheduled' AND period_start <= $1
      ORDER BY period_start ASC`,
    [now],
  );
  return rows;
}

/** One run (snapshot included — a legacy revert needs it), optionally locked. */
async function loadRun({ client, brand, discount_id, lock = false }) {
  const { rows } = await runner(client)(
    `SELECT ${RUN_COLS}, d.snapshot
       FROM ${runsTable(brand)} d
      WHERE d.discount_id = $1
      ${lock ? "FOR UPDATE" : ""}`,
    [discount_id],
  );
  return rows[0] || null;
}

/** Recent runs for the modal's history. */
async function recentRuns({ client, brand, limit = 5 }) {
  const { rows } = await runner(client)(
    `SELECT ${RUN_COLS}, u.email AS applied_by_email
       FROM ${runsTable(brand)} d
       LEFT JOIN shared.users u ON u.user_id = d.applied_by
      ORDER BY d.applied_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/**
 * Close an open run. Guarded on its CURRENT status, so the sweep, a lazy
 * revert and a manual Undo racing each other can only close it ONCE — the
 * losers get false and must not restore anything.
 *
 * @returns {Promise<boolean>} true when THIS call made the transition.
 */
async function closeRun({
  client,
  brand,
  discount_id,
  from = ["active"],
  status,
  reason,
  user_id,
  kept_edits = null,
}) {
  const { rowCount } = await runner(client)(
    `UPDATE ${runsTable(brand)}
        SET status = $2, revert_reason = $3, reverted_at = now(), reverted_by = $4,
            kept_edits = COALESCE($6, kept_edits)
      WHERE discount_id = $1 AND status = ANY($5::text[])`,
    [discount_id, status, reason, user_id || null, from, kept_edits],
  );
  return rowCount > 0;
}

/** Move an open run's end (extend or shorten). */
async function setPeriodEnd({ client, brand, discount_id, period_end }) {
  const { rows } = await runner(client)(
    `UPDATE ${runsTable(brand)}
        SET period_end = $2
      WHERE discount_id = $1 AND status IN ('scheduled','active')
      RETURNING discount_id, period_end`,
    [discount_id, period_end],
  );
  return rows[0] || null;
}

/** The stored ₦/$ rate (NGN per USD), or null — informational in v2. */
async function configuredFx({ client, brand }) {
  const { rows } = await runner(client)(
    `SELECT usd_fx_rate FROM ${brandSchema(brand)}.catalogue_config
      WHERE singleton = true`,
  );
  const rate = rows[0] ? Number(rows[0].usd_fx_rate) : NaN;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/**
 * Pre-sale values for specific rows under the LIVE run — what a line would
 * have cost before the sale. Only values the shelf still holds at the sale
 * price count (an edited price is the new truth). Keyed "section:pk:col".
 *
 * @param {object} a
 * @param {Array<{section:string, pk:string, col:string}>} a.keys
 * @returns {Promise<{discount_id:string|null, values:Map<string,{before:string, after:string}>}>}
 */
async function liveItemValues({ client, brand, keys }) {
  const out = new Map();
  const run = await runner(client)(
    `SELECT discount_id FROM ${runsTable(brand)}
      WHERE status = 'active' AND snapshot_version >= 2 LIMIT 1`,
  );
  const discountId = run.rows[0] ? run.rows[0].discount_id : null;
  if (!discountId || !keys || !keys.length) return { discount_id: discountId, values: out };
  const { rows } = await runner(client)(
    `SELECT i.section, i.pk::text AS pk, i.col,
            i.before_value::text AS before, i.after_value::text AS after
       FROM ${itemsTable(brand)} i
       JOIN json_to_recordset($2::json) AS k(section text, pk text, col text)
         ON k.section = i.section AND k.pk::uuid = i.pk AND k.col = i.col
      WHERE i.discount_id = $1`,
    [discountId, JSON.stringify(keys)],
  );
  for (const r of rows) out.set(`${r.section}:${r.pk}:${r.col}`, { before: r.before, after: r.after });
  return { discount_id: discountId, values: out };
}

/**
 * The live sale, as the PUBLIC website may see it (no ids of people, no
 * counts): what is off, and until when. Legacy (USD-only) runs are not a
 * customer-facing sale and are left out.
 */
async function publicLiveSale({ client, brand }) {
  const { rows } = await runner(client)(
    `SELECT discount_type, value, period_start, period_end, started_at,
            bundle_mode, bundle_discount_type, bundle_value,
            service_mode, service_discount_type, service_value
       FROM ${runsTable(brand)}
      WHERE status = 'active' AND snapshot_version >= 2 AND period_end > now()
      LIMIT 1`,
  );
  return rows[0] || null;
}

/** The live v2 run's id, or null — stamped on every order placed during it. */
async function liveRunId({ client, brand }) {
  const { rows } = await runner(client)(
    `SELECT discount_id FROM ${runsTable(brand)}
      WHERE status = 'active' AND snapshot_version >= 2 LIMIT 1`,
  );
  return rows[0] ? rows[0].discount_id : null;
}

/**
 * Swap the SQL runner. Production never calls this: the repository resolves
 * queries through config/database#ex so it joins the caller's transaction.
 * It exists so the PGlite fixtures can drive the REAL SQL against an embedded
 * PostgreSQL and catch placeholder/column bugs a mocked client cannot see.
 *
 * @param {(client?: object) => (sql: string, params?: any[]) => Promise<any>} fn
 */
/**
 * The sale writes its own $ prices (the planned ₦-proportional sale price, and
 * the exact pre-sale value on restore), so the "$ follows ₦" trigger
 * (migration 000401) stands aside for the rest of this transaction. That keeps
 * what the shelf holds identical to the run's recorded after_value — which the
 * edit-safe restore and every presaleExpr lookup (website was-price, bundles
 * never discounted twice) compare against. Transaction-local, so it needs the
 * transaction client.
 */
async function markExplicitUsd({ client }) {
  if (!client) throw new Error("markExplicitUsd needs the transaction client");
  await runner(client)("SELECT set_config('pgh.usd_explicit', 'on', true)");
}

function setQueryRunner(fn) {
  runner = fn;
}

module.exports = {
  setQueryRunner,
  markExplicitUsd,
  SECTIONS,
  SECTION_BY_KEY,
  loadSection,
  sectionCounts,
  sampleStyled,
  bundleCounts,
  insertItems,
  writeSection,
  restoreRun,
  restoreSnapshot,
  insertRun,
  markStarted,
  openRun,
  dueToEnd,
  dueToStart,
  loadRun,
  recentRuns,
  closeRun,
  setPeriodEnd,
  configuredFx,
  liveItemValues,
  liveRunId,
  publicLiveSale,
};
