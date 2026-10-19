/**
 * Repair phantom credits left by Nomba fees the customer paid.
 *
 * WHY: until the webhook fix (splitGatewayCharge, #760), a Nomba online
 * checkout with the fee passed to the customer was credited with Nomba's gross
 * — FLH-SO-0267: a ₦414,000 order credited 415,800 (order.amount) with
 * transaction.fee 1,800, i.e. a ₦1,800 "credit" the customer never had.
 *
 * WHAT: lists every live order holding more than its total. An order whose
 * whole credit is exactly the Nomba fees credited on it is FIXABLE: each such
 * payment is reduced to what we charged, its fee zeroed (the customer paid it),
 * and one correcting journal posted (DR 2400 / CR 1140, plus reversing any fee
 * booked as ours). Everything else is listed for review and never touched.
 * Silent: no customer email, event or notification. Idempotent: a repaired
 * order is no longer in credit, so a second run finds nothing to do.
 *
 * See src/modules/sales/gateway-charge-repair.service.js for the rules.
 *
 * RUN (project root, same .env as the app):
 *   npm run repair:gateway-charge-credits                # dry run: report only
 *   npm run repair:gateway-charge-credits -- --apply     # repair the fixable ones
 *   REPAIR_BRAND=faitlynhair npm run repair:gateway-charge-credits
 */

"use strict";

const { initDatabase, closeDatabase } = require("../src/config/database");
const { refreshBrands, VALID } = require("../src/config/brands");
const repair = require("../src/modules/sales/gateway-charge-repair.service");

const apply = process.argv.includes("--apply");

function line(plan) {
  return (
    `  ${plan.order_number.padEnd(14)} ` +
    `credit ₦${plan.credit_ngn.padStart(12)}  ` +
    `Nomba fees ₦${plan.fee_total_ngn.padStart(10)}  ` +
    plan.fixes
      .map(
        (f) =>
          `${f.payment_number} ₦${f.amount_ngn} → ₦${f.new_amount_ngn}` +
          (f.customer_charge_ngn !== f.gateway_fee_ngn
            ? ` (customer paid ₦${f.customer_charge_ngn} of Nomba's ₦${f.gateway_fee_ngn} fee; ₦${f.new_fee_ngn} is ours)`
            : ""),
      )
      .join(", ")
  );
}

(async () => {
  let exitCode = 0;
  try {
    await initDatabase();
    await refreshBrands();

    const only = process.env.REPAIR_BRAND || null;
    const brands = [...VALID].filter((b) => !only || b === only);
    if (!brands.length) {
      console.warn("No brands to process.");
      return;
    }
    console.log(
      apply
        ? "APPLY — fixable orders will be repaired."
        : "DRY RUN — nothing will change. Re-run with --apply to repair.",
    );

    for (const brand of brands) {
      const plans = await repair.scan({ brand });
      const fixable = plans.filter((p) => p.fixable);
      const review = plans.filter((p) => !p.fixable);
      console.log(
        `\n═══ ${brand} — ${plans.length} order(s) in credit: ` +
          `${fixable.length} Nomba-fee credit(s), ${review.length} to review`,
      );

      if (fixable.length) console.log("\n  Nomba fee credited as the customer's payment:");
      let repaired = 0;
      for (const plan of fixable) {
        console.log(line(plan));
        if (!apply) continue;
        try {
          const r = await repair.repairOrder({ brand, order_id: plan.order_id });
          if (r.repaired) {
            repaired += 1;
            console.log(`    ✓ repaired — ${plan.order_number} now holds exactly its total`);
          } else {
            console.log(`    – skipped: ${r.reasons.join("; ")}`);
          }
        } catch (err) {
          exitCode = 1;
          console.log(`    ✗ failed, nothing written: ${err.message}`);
        }
      }

      if (review.length) {
        console.log(
          "\n  Not a Nomba-fee credit — left untouched (refund or keep as credit is a CEO/COO decision):",
        );
        for (const plan of review) {
          console.log(
            `  ${plan.order_number.padEnd(14)} credit ₦${plan.credit_ngn.padStart(12)}  ` +
              plan.reasons.join("; "),
          );
        }
      }
      if (apply) console.log(`\n  ${repaired}/${fixable.length} repaired.`);
    }
  } catch (err) {
    console.error("gateway-charge credit repair failed:", err.message);
    exitCode = 1;
  } finally {
    await closeDatabase();
    process.exit(exitCode);
  }
})();
