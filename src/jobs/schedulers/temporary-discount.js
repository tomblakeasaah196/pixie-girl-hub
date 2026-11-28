/**
 * Temporary-discount sweep (Catalogue → Styled tab → Temporary discount).
 *
 * A sale has a start date and an end date. This sweep is what keeps both
 * promises without anyone opening the Hub:
 *
 *   · a SCHEDULED sale whose start has arrived goes live (₦ + $ prices drop);
 *   · a LIVE sale whose end has passed is ended and the pre-sale prices put
 *     back (edit-safe: a price staff changed during the sale is kept).
 *
 * Every minute, for every brand, under the standard cron advisory lock
 * (jobs/worker.js), so two worker processes can't both run it. Each start/end
 * runs in its own transaction holding the run's row lock and claims the run's
 * status, so a race with a manual Undo or the lazy status read changes prices
 * exactly once.
 */

"use strict";

const { logger } = require("../../config/logger");
const service = require("../../modules/catalogue/temporary-discount.service");

async function runTemporaryDiscountSweep() {
  const results = await service.sweepAllBrands({ now: new Date() });
  for (const { brand, ended, started } of results) {
    if (started.length)
      logger.info(
        {
          brand,
          started: started.map((r) => r.discount_id),
          rows_changed: started.reduce((n, r) => n + r.rows_changed, 0),
        },
        "temporary discount started — sale prices live",
      );
    if (ended.length)
      logger.info(
        {
          brand,
          ended: ended.map((r) => r.discount_id),
          rows_restored: ended.reduce((n, r) => n + r.rows_restored, 0),
          kept_edits: ended.reduce((n, r) => n + (r.kept_edits || 0), 0),
        },
        "temporary discount ended — prices restored",
      );
  }
  return results;
}

module.exports = { runTemporaryDiscountSweep };
