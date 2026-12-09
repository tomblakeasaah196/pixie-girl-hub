/**
 * File unmatched Nomba payments under the business whose Nomba account they
 * landed in.
 *
 * WHY: until Dec 2026 a bank transfer INTO a Nomba account (POS-BY_TRANS-…)
 * carried no order number, so the webhook parked it in
 * shared.pos_terminal_reconciliation with resolved_brand = NULL. Each
 * business's Sales → POS Reconciliation tab only lists its own rows, so these
 * sat in the CEO cross-business queue where the sales team never saw them.
 * The webhook now resolves the business from Nomba's signed `data.merchant`
 * block (webhooks.service.brandForNombaMerchant); this applies the same rule to
 * the rows parked before that.
 *
 * SAFE TO RE-RUN: touches only status='pending' Nomba rows that still have no
 * business, and only sets one when exactly one business's Nomba account id
 * matches. Never matches, ignores or moves money — it only decides which queue
 * a row is listed in.
 *
 * RUN (project root, same .env as the app):
 *   node scripts/backfill-nomba-recon-brand.js            # dry run: report only
 *   node scripts/backfill-nomba-recon-brand.js --apply    # write resolved_brand
 *   npm run backfill:nomba-recon-brand -- --apply
 */

"use strict";

const {
  initDatabase,
  closeDatabase,
  query,
} = require("../src/config/database");
const { refreshBrands } = require("../src/config/brands");

(async () => {
  const apply = process.argv.includes("--apply");
  let exitCode = 0;
  try {
    await initDatabase();
    await refreshBrands();
    const { brandForNombaMerchant } = require(
      "../src/modules/business_setup/webhooks.service",
    );

    const { rows } = await query(
      `SELECT recon_id, amount_ngn, transaction_time,
              raw_payload->'data'->'merchant' AS merchant
         FROM shared.pos_terminal_reconciliation
        WHERE provider = 'nomba'
          AND status = 'pending'
          AND resolved_brand IS NULL
        ORDER BY transaction_time NULLS LAST`,
    );
    console.log(
      `${rows.length} pending Nomba row(s) with no business — ${apply ? "APPLYING" : "dry run (pass --apply to write)"}`,
    );

    const tally = {};
    for (const r of rows) {
      const brand = await brandForNombaMerchant(r.merchant || {});
      tally[brand || "(unresolved)"] = (tally[brand || "(unresolved)"] || 0) + 1;
      if (!brand || !apply) continue;
      await query(
        `UPDATE shared.pos_terminal_reconciliation
            SET resolved_brand = $2
          WHERE recon_id = $1
            AND status = 'pending'
            AND resolved_brand IS NULL`,
        [r.recon_id, brand],
      );
    }
    for (const [k, n] of Object.entries(tally)) console.log(`  ${k}: ${n}`);
  } catch (err) {
    console.error("backfill-nomba-recon-brand failed:", err.message);
    exitCode = 1;
  } finally {
    await closeDatabase().catch(() => {});
    process.exit(exitCode);
  }
})();
