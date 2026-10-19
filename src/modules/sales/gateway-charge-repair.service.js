"use strict";

/**
 * Repair: orders carrying a phantom credit because a Nomba fee the customer
 * paid was credited as their payment.
 *
 * Until the fix in webhooks.service (splitGatewayCharge), a Nomba online
 * checkout with the fee passed to the customer was credited with Nomba's
 * gross: FLH-SO-0267, a ₦414,000 order, was credited 415,800 (Nomba's
 * order.amount) with transaction.fee 1,800 — a ₦1,800 "credit" in Customer
 * Deposits that the customer never had. New payments are credited correctly;
 * this corrects the ones already on the books.
 *
 * What a repair does, per payment, in one transaction with the order locked:
 *   - payment amount_ngn −= the fee (it becomes exactly what we charged), and
 *     fee_ngn = 0 — the customer paid the fee, none of it is our expense. The
 *     amount-paid trigger then recomputes the order to exactly its total.
 *   - one journal, idempotent per payment:
 *       DR 2400 Customer Deposits   fee   (it was never a deposit)
 *       CR 1140 Nomba settlement    fee   (Nomba kept it; never settled to us)
 *     plus, when a schedule fee was booked as ours at capture:
 *       DR 1140 Nomba settlement    old fee
 *       CR 5513 Nomba fees          old fee
 *   - an audit row. Nothing customer-facing: no email, no event, no outbox.
 *
 * A foreign card is the one twist (FLH-SO-0238): Nomba's own fee was 4%
 * (₦18,600 on ₦465,000) but the customer paid only the usual capped share on
 * top (₦1,800), so the order's credit is that share and Nomba took the rest
 * from us. Then only the customer's share comes out of the payment, the rest
 * of the fee is booked as ours (DR 5513 / CR 1140 for whatever the capture
 * didn't already book), and settlement lands on what Nomba actually paid out.
 *
 * Deliberately narrow — an order is repaired only when its WHOLE credit is
 * explained, to the kobo: either it is the fees on the Nomba payments that were
 * credited at Nomba's gross, or (one such payment) it is exactly the customer's
 * share of that payment's fee by Nomba's rule (nombaCustomerFee). Anything else
 * (a real overpayment, a downgrade credit, a credit already refunded or used, a
 * payment matched to a bank line or applied to an invoice beyond its corrected
 * amount) is reported for a person to decide, and left exactly as it is.
 */

const { transaction } = require("../../config/database");
const { money, toCurrencyString } = require("../../utils/money");
const {
  ACCOUNTS,
  settlementAccountForProvider,
  gatewayFeeAccount,
} = require("../accounting/posting-map");
const { audit } = require("../../middleware/audit");
const { logger } = require("../../config/logger");
const repo = require("./gateway-charge-repair.repo");

const KOBO = money("0.01");

// What Nomba passes to the customer when its fee is set to the customer: 1.4%
// of the amount charged, capped at ₦1,800 — the fee on every one of the 39
// orders repaired on 2026-10-19 (₦1,750 on ₦125,000, ₦210 on ₦15,000, ₦1,800
// on anything over ₦128,571). On a foreign card Nomba's own fee is larger, but
// the customer still paid only this share.
const NOMBA_CUSTOMER_FEE_RATE = money("0.014");
const NOMBA_CUSTOMER_FEE_CAP_NGN = money("1800");

/** The customer's share of a Nomba fee on `chargedNgn` (what we charged). */
function nombaCustomerFee(chargedNgn) {
  const fee = chargedNgn.times(NOMBA_CUSTOMER_FEE_RATE).toDecimalPlaces(2);
  return fee.gt(NOMBA_CUSTOMER_FEE_CAP_NGN) ? NOMBA_CUSTOMER_FEE_CAP_NGN : fee;
}

/** Decimal from a stored/webhook figure, or null when absent or malformed. */
function parse(v) {
  if (v === null || v === undefined || v === "") return null;
  try {
    return money(v);
  } catch {
    return null;
  }
}

const sameMoney = (a, b) => a.minus(b).abs().lte(KOBO);
const ngn = (d) => `₦${toCurrencyString(d)}`;

/**
 * Pure: what to do for one order in credit, given its Nomba payments with the
 * webhook figures beside them. Returns the per-payment fixes and, when the
 * order must not be touched, the reasons why.
 */
function planOrder({ order, payments }) {
  const credit = money(order.amount_paid_ngn).minus(money(order.total_ngn));
  const reasons = [];

  // Nomba payments credited at Nomba's gross: our amount plus its fee.
  const grossCaptures = [];
  for (const p of payments || []) {
    const fee = parse(p.tx_fee);
    const nombaAmount = parse(p.order_amount);
    const paidInNgn =
      !p.paid_currency || String(p.paid_currency).toUpperCase() === "NGN";
    const creditedGross =
      p.tx_type === "online_checkout" &&
      String(p.currency || "NGN").toUpperCase() === "NGN" &&
      paidInNgn &&
      fee &&
      fee.gt(0) &&
      nombaAmount &&
      sameMoney(money(p.amount_ngn), nombaAmount);
    if (creditedGross) grossCaptures.push({ p, fee });
  }
  const feeTotal = grossCaptures.reduce((sum, c) => sum.plus(c.fee), money(0));

  // How much of each fee the customer paid — that, and only that, comes out.
  let charges = null;
  if (!grossCaptures.length) {
    reasons.push("no Nomba payment on it was credited with Nomba's fee");
  } else if (sameMoney(feeTotal, credit)) {
    charges = grossCaptures.map((c) => c.fee); // the customer paid every fee
  } else if (
    grossCaptures.length === 1 &&
    credit.gt(0) &&
    credit.lt(grossCaptures[0].fee) &&
    sameMoney(
      credit,
      nombaCustomerFee(money(grossCaptures[0].p.amount_ngn).minus(credit)),
    )
  ) {
    charges = [credit]; // the customer's share of a larger (foreign-card) fee
  } else {
    reasons.push(
      `credit ${ngn(credit)} is neither the Nomba fees credited (${ngn(feeTotal)}) nor the customer's share of one`,
    );
  }

  const fixes = [];
  grossCaptures.forEach(({ p, fee }, i) => {
    if (!charges) return;
    const charge = charges[i];
    const newAmount = money(p.amount_ngn).minus(charge);
    if (!newAmount.gt(0)) {
      reasons.push(`${p.payment_number}: Nomba's fee is the whole payment`);
      return;
    }
    if (money(p.applied_ngn || 0).gt(newAmount.plus(KOBO))) {
      reasons.push(
        `${p.payment_number}: an invoice applied ${ngn(money(p.applied_ngn))} of it, more than the corrected ${ngn(newAmount)}`,
      );
    }
    if (p.bank_matched) {
      reasons.push(
        `${p.payment_number}: already matched to a bank statement line`,
      );
    }
    fixes.push({
      payment_id: p.payment_id,
      payment_number: p.payment_number,
      amount_ngn: toCurrencyString(money(p.amount_ngn)),
      gateway_fee_ngn: toCurrencyString(fee),
      customer_charge_ngn: toCurrencyString(charge),
      new_amount_ngn: toCurrencyString(newAmount),
      booked_fee_ngn: toCurrencyString(money(p.fee_ngn || 0)),
      // The part of Nomba's fee the business really bore.
      new_fee_ngn: toCurrencyString(fee.minus(charge)),
    });
  });

  return {
    order_id: order.order_id,
    order_number: order.order_number,
    status: order.status,
    contact_id: order.contact_id || null,
    total_ngn: toCurrencyString(money(order.total_ngn)),
    credit_ngn: toCurrencyString(credit),
    fee_total_ngn: toCurrencyString(feeTotal),
    fixes,
    fixable: reasons.length === 0,
    reasons,
  };
}

/** Every live order in credit for a brand, each with its plan. Read-only. */
async function scan({ brand }) {
  const orders = await repo.ordersInCredit({ brand });
  const plans = [];
  for (const order of orders) {
    const payments = await repo.nombaPaymentsWithWebhook({
      brand,
      order_id: order.order_id,
    });
    plans.push(planOrder({ order, payments }));
  }
  return plans;
}

/**
 * The journal for one payment: the customer's share of Nomba's fee comes out
 * of deposits and settlement, and the fee booked as ours moves to the part of
 * the fee the business really bore.
 */
function correctionLines({ fix, order_number, contact_id }) {
  const settlement = settlementAccountForProvider("nomba", null);
  const lines = [
    {
      account_code: ACCOUNTS.CUSTOMER_DEPOSITS,
      debit_ngn: fix.customer_charge_ngn,
      description: `Nomba fee paid by the customer, not a deposit — ${order_number}`,
      contact_id: contact_id || null,
    },
    {
      account_code: settlement,
      credit_ngn: fix.customer_charge_ngn,
      description: `Nomba kept its fee, never settled — ${order_number}`,
    },
  ];
  const feeAccount = gatewayFeeAccount("nomba", null);
  const delta = money(fix.new_fee_ngn || 0).minus(money(fix.booked_fee_ngn || 0));
  if (feeAccount && delta.gt(0)) {
    lines.push(
      {
        account_code: feeAccount,
        debit_ngn: toCurrencyString(delta),
        description: `Rest of Nomba's fee, borne by us — ${order_number}`,
      },
      {
        account_code: settlement,
        credit_ngn: toCurrencyString(delta),
        description: `Nomba deducted the rest of its fee — ${order_number}`,
      },
    );
  } else if (feeAccount && delta.lt(0)) {
    const back = toCurrencyString(delta.abs());
    lines.push(
      {
        account_code: settlement,
        debit_ngn: back,
        description: `Reverse Nomba fee booked as ours, the customer paid it — ${order_number}`,
      },
      {
        account_code: feeAccount,
        credit_ngn: back,
        description: `Reverse Nomba fee booked as ours — ${order_number}`,
      },
    );
  }
  return lines;
}

/**
 * Apply one order's plan. Re-plans under the order lock, so an order that
 * changed since the scan is skipped, not rewritten. All or nothing.
 * Returns { repaired: true } or { repaired: false, reasons }.
 */
async function repairOrder({ brand, order_id, user_id = null }) {
  const accounting = require("../accounting/accounting.service");
  const result = await transaction(async (client) => {
    const order = await repo.lockOrder({ client, brand, order_id });
    if (!order) return { repaired: false, reasons: ["order not found"] };
    const payments = await repo.nombaPaymentsWithWebhook({
      client,
      brand,
      order_id,
    });
    const plan = planOrder({ order, payments });
    if (!plan.fixable) return { repaired: false, reasons: plan.reasons, plan };

    for (const fix of plan.fixes) {
      const updated = await repo.reducePayment({
        client,
        brand,
        payment_id: fix.payment_id,
        expected_amount_ngn: fix.amount_ngn,
        new_amount_ngn: fix.new_amount_ngn,
        new_fee_ngn: fix.new_fee_ngn,
      });
      if (!updated) {
        throw new Error(
          `${fix.payment_number} changed while being repaired — nothing written`,
        );
      }
      await accounting.postEntry({
        client,
        brand,
        user_id,
        entry: {
          source_type: "payment",
          source_table: "sales_order_payments",
          source_id: fix.payment_id,
          reference: plan.order_number,
          description: `Nomba fee corrected: the customer's share out of deposits — ${plan.order_number}`,
          idempotency_key: `payment_gateway_charge_repair:${fix.payment_id}`,
        },
        lines: correctionLines({
          fix,
          order_number: plan.order_number,
          contact_id: plan.contact_id,
        }),
      });
    }

    // The trigger has recomputed the order: it must now hold exactly its total.
    const after = await repo.lockOrder({ client, brand, order_id });
    if (!sameMoney(money(after.amount_paid_ngn), money(after.total_ngn))) {
      throw new Error(
        `${plan.order_number} would hold ${ngn(money(after.amount_paid_ngn))} against ${ngn(money(after.total_ngn))} — nothing written`,
      );
    }
    return { repaired: true, plan };
  });

  if (result.repaired) {
    await audit({
      business: brand,
      user_id,
      action_key: "sales.payment.gateway_charge_repair",
      target_type: "sales_order",
      target_id: order_id,
      before: {
        payments: result.plan.fixes.map((f) => ({
          payment_number: f.payment_number,
          amount_ngn: f.amount_ngn,
          fee_ngn: f.booked_fee_ngn,
        })),
        credit_ngn: result.plan.credit_ngn,
      },
      after: {
        payments: result.plan.fixes.map((f) => ({
          payment_number: f.payment_number,
          amount_ngn: f.new_amount_ngn,
          fee_ngn: f.new_fee_ngn,
        })),
        credit_ngn: "0.00",
      },
    }).catch((err) =>
      logger.warn(
        { err: err.message, brand, order_id },
        "gateway-charge repair: audit row failed (repair stands)",
      ),
    );
  }
  return result;
}

module.exports = {
  nombaCustomerFee,
  planOrder,
  scan,
  correctionLines,
  repairOrder,
};
