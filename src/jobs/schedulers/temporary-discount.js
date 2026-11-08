/**
 * Temporary-discount expiry sweep (Catalogue → Styled tab, Nov 2026).
 *
 * A temporary discount is a sale window with an end date. This sweep is what
 * makes the "and then put the prices back" half of the promise actually
 * happen — without it, a forgotten window would quietly sell the catalogue at
 * 10% off forever.
 *
 * Every 5 minutes, for every brand: any discount whose period_end has passed
 * is reverted from its snapshot and marked 'ended'. Runs under the standard
 * cron advisory lock (jobs/worker.js), so two worker processes can't both run
 * it, and the revert itself claims `status = 'active'` inside a transaction —
 * so even a race with a manual Undo or a lazy read-path revert restores the
 * prices exactly once.
 *
 * Timing note: the sweep is the backstop, not the guarantee. The read path
 * reverts lazily too (temporary-discount.service#getStatus), so a customer can
 * never be shown sale prices the books don't have. Five minutes is simply how
 * quickly the DATABASE stops carrying the discount when nobody is looking.
 */

"use strict";

const { logger } = require("../../config/logger");
const service = require("../../modules/catalogue/temporary-discount.service");

async function runTemporaryDiscountSweep() {
  const results = await service.revertExpiredAllBrands({ now: new Date() });
  for (const { brand, reverted } of results) {
    logger.info(
      {
        brand,
        reverted: reverted.map((r) => r.discount_id),
        rows_restored: reverted.reduce((n, r) => n + r.rows_restored, 0),
      },
      "temporary discount expired — prices restored",
    );
  }
  return results;
}

module.exports = { runTemporaryDiscountSweep };
