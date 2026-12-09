/**
 * Refunds — Payments → Refunds and the order's Refunds card.
 *
 * Owner directive (Nov 2026): "No more credit notes. Someone overpays, we
 * refund and enter details. Someone wants to cancel an order, we refund and
 * cancel the order." A refund is money that has ALREADY gone back to the
 * customer. Staff pick a paid / part-paid invoice (by customer, order # or
 * invoice #), enter how much, why, how it was sent and — optionally — the
 * transaction id, and it is recorded and posted in one transaction. No line
 * items, no draft → issue.
 *
 * Where the money comes out of decides the journal, so the amount is split
 * across four buckets, always in this order (planRefund):
 *
 *   1. deposits      DR Customer Deposits 2400   money held for the customer
 *                    that is not (or no longer) revenue: an overpayment on a
 *                    paid order, or the deposit on an unpaid one.
 *   2. other income  DR Other Income 4900        a deposit that was forfeited
 *                    when the order was cancelled earlier.
 *   3. credit        DR Accounts Receivable 1200 an old credit note that
 *                    reversed the sale but never actually paid anyone.
 *   4. sale          DR Sales Returns 4090 (+ DR VAT Output, pro rata)
 *                    a recognised sale given back.
 *   …all against CR the account the money left from (bank, cash, gateway).
 *
 * Buckets 1–2 are also written onto the order's payment rows
 * (refunded_amount_ngn), and the order's paid amount is net of them
 * (migration 000397) — so an overpayment refund turns "In credit ₦5,000"
 * back into "Settled" by itself, and a returned deposit raises the balance.
 * A sale refund (bucket 4) never lowers the paid amount: the customer did pay
 * the full price; the sale was reversed, not unpaid.
 *
 * "Also cancel this order" runs the shared cancellation (sales.service
 * cancelOrderInTx) in the same transaction: reservations released, EVERY unit
 * the order took put back on the shelf (owner directive: always — the stock
 * must stay faithful), status cancelled, and — for an order that was never
 * fully paid — whatever deposit is left after the refund is kept as a
 * cancellation fee (Other Income).
 */

"use strict";

const Decimal = require("decimal.js");
const repo = require("./refund.repo");
const invoicingRepo = require("./invoicing.repo");
const events = require("./invoicing.events");
const { ACCOUNTS } = require("../accounting/posting-map");
const { audit } = require("../../middleware/audit");
const { transaction } = require("../../config/database");
const { money, toCurrencyString } = require("../../utils/money");
const { NotFoundError, AppError } = require("../../utils/errors");

// How the money went back → the account it left from.
const REFUND_METHODS = Object.freeze({
  bank_transfer: { label: "Bank transfer", account: ACCOUNTS.BANK_MAIN },
  cash: { label: "Cash", account: ACCOUNTS.CASH_ON_HAND },
  paystack: { label: "Paystack", account: ACCOUNTS.SETTLEMENT_PAYSTACK },
  nomba: { label: "Nomba", account: ACCOUNTS.SETTLEMENT_NOMBA },
  opay: { label: "OPay", account: ACCOUNTS.SETTLEMENT_OPAY },
  stripe: { label: "Stripe", account: ACCOUNTS.SETTLEMENT_STRIPE },
  // No money leaves the business: it is paid onto another order in the same
  // step (recordRefund -> sales.addPaymentInTx). The refund's credit side is
  // Customer Deposits 2400 (the money is now held for the other order), and
  // that order's payment posts no capture journal of its own.
  order_transfer: {
    label: "Move to another order",
    account: ACCOUNTS.CUSTOMER_DEPOSITS,
    transfer: true,
  },
});

// Orders that can't take money moved onto them.
const TRANSFER_TARGET_BLOCKED = new Set([
  "draft",
  "cancelled",
  "refunded",
  "failed",
  "cancellation_requested",
]);

const REASON_LABELS = Object.freeze({
  overpayment: "Customer overpaid",
  order_cancelled: "Order cancelled",
  return: "Item returned",
  damage: "Damaged / faulty item",
  duplicate_payment: "Paid twice",
  wrong_amount: "Charged the wrong amount",
  goodwill: "Goodwill gesture",
  other: "Other",
});

// An order can be cancelled with its refund until the goods have left.
const CANCELLABLE_STATUSES = new Set([
  "pending_payment",
  "partially_paid",
  "paid",
  "assigned",
  "order_ready",
  "cancellation_requested",
]);

const ZERO = () => money(0);
const max0 = (d) => (d.lt(0) ? ZERO() : d);
const minD = (a, b) => (a.lt(b) ? a : b);
const str = (d) => toCurrencyString(d);

/**
 * How much can still go back, per bucket. Pure — exported for unit tests.
 *
 * @param {object} c
 * @param {boolean} c.orderBacked
 * @param {boolean} c.recognised        the sale is (or is about to be) in revenue
 * @param {boolean} c.forfeited         the deposit was moved to Other Income on cancel
 * @param {string}  c.net_paid          order.amount_paid_ngn (already net of bucket 1–2 refunds)
 * @param {string}  c.order_total
 * @param {string}  c.invoice_paid      invoice.amount_paid_ngn (standalone invoices)
 * @param {object}  c.totals            refundTotals() row
 */
function refundCapacity(c) {
  const t = c.totals || {};
  const fromSale = money(t.from_sale_ngn || 0);
  const fromCredit = money(t.from_credit_ngn || 0);
  const legacy = money(t.legacy_credit_ngn || 0);
  const legacyOutstanding = max0(legacy.minus(fromCredit));

  if (!c.orderBacked) {
    // A standalone (credit) invoice: its revenue was accrued when it was
    // issued, so anything paid on it comes back out of the sale — except an
    // old credit note's worth, which is money AR already owes them.
    const left = max0(money(c.invoice_paid || 0).minus(money(t.refunded_ngn || 0)));
    const credit = minD(legacyOutstanding, left);
    return {
      deposits: ZERO(),
      other_income: ZERO(),
      credit,
      sale: left.minus(credit),
      total: left,
      overpaid: ZERO(),
    };
  }

  const netPaid = money(c.net_paid || 0);
  const total = money(c.order_total || 0);
  let deposits = ZERO();
  let otherIncome = ZERO();
  let sale = ZERO();
  if (c.recognised) {
    deposits = max0(netPaid.minus(total));
    sale = max0(total.minus(fromSale).minus(legacy));
  } else if (c.forfeited) {
    otherIncome = netPaid;
  } else {
    deposits = netPaid;
  }
  // Never more than the money actually still with us.
  const cap = max0(netPaid.minus(fromSale).minus(fromCredit));
  let remaining = cap;
  const take = (d) => {
    const x = minD(d, remaining);
    remaining = remaining.minus(x);
    return x;
  };
  deposits = take(deposits);
  otherIncome = take(otherIncome);
  const credit = take(legacyOutstanding);
  sale = take(sale);
  return {
    deposits,
    other_income: otherIncome,
    credit,
    sale,
    total: deposits.plus(otherIncome).plus(credit).plus(sale),
    overpaid: c.recognised ? deposits : ZERO(),
  };
}

/**
 * Split a refund amount across the buckets (deposits → other income → credit
 * → sale) and pro-rate VAT off the sale part. Pure — exported for unit tests.
 */
function planRefund({ amount, capacity, tax_ngn = 0, total_ngn = 0 }) {
  let left = money(amount);
  const part = (cap) => {
    const x = minD(cap, left);
    left = left.minus(x);
    return x;
  };
  const deposits = part(capacity.deposits);
  const otherIncome = part(capacity.other_income);
  const credit = part(capacity.credit);
  const sale = part(capacity.sale);
  if (left.gt(0)) return null; // more than can be refunded
  const tot = money(total_ngn);
  const vat = tot.gt(0) && sale.gt(0)
    ? money(tax_ngn).times(sale).dividedBy(tot).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    : ZERO();
  return {
    deposits,
    other_income: otherIncome,
    credit,
    sale,
    sale_vat: vat,
    sale_net: sale.minus(vat),
  };
}

/** Balanced journal lines for a refund plan. Pure — exported for unit tests. */
function buildRefundLines({
  plan,
  paid_from_account,
  contact_id,
  reference,
  transfer = null,
}) {
  const lines = [];
  const dr = (account_code, amt, description, withContact = true) => {
    if (amt.gt(0))
      lines.push({
        account_code,
        debit_ngn: str(amt),
        description,
        ...(withContact ? { contact_id: contact_id || null } : {}),
      });
  };
  dr(ACCOUNTS.CUSTOMER_DEPOSITS, plan.deposits, `Customer money returned — ${reference}`);
  dr(ACCOUNTS.OTHER_INCOME, plan.other_income, `Forfeited deposit returned — ${reference}`);
  dr(ACCOUNTS.AR_CUSTOMERS, plan.credit, `Credit paid out — ${reference}`);
  dr(ACCOUNTS.SALES_RETURNS, plan.sale_net, `Sale refunded — ${reference}`);
  dr(ACCOUNTS.VAT_OUTPUT, plan.sale_vat, `VAT reversal — ${reference}`, false);
  const total = plan.deposits
    .plus(plan.other_income)
    .plus(plan.credit)
    .plus(plan.sale);
  if (!transfer) {
    lines.push({
      account_code: paid_from_account,
      credit_ngn: str(total),
      description: `Refund paid — ${reference}`,
    });
    return lines;
  }
  // Moved to another order: the money is now that order's deposit (2400, on
  // its customer). For the same customer the deposit part would be DR 2400 /
  // CR 2400 on one person (no movement at all), so it is netted away; only
  // the reversed sale / forfeit / credit parts remain to post.
  let credit = total;
  let out = lines;
  if ((transfer.contact_id || null) === (contact_id || null)) {
    out = lines.filter((l) => l.account_code !== ACCOUNTS.CUSTOMER_DEPOSITS);
    credit = total.minus(plan.deposits);
  }
  if (credit.gt(0))
    out.push({
      account_code: ACCOUNTS.CUSTOMER_DEPOSITS,
      credit_ngn: str(credit),
      description: `Moved to ${transfer.order_number} — from ${reference}`,
      contact_id: transfer.contact_id || null,
    });
  return out;
}

/** Spread an amount over payment rows, newest first. Pure — exported for tests. */
function allocateToPayments(payments, amount) {
  let left = money(amount);
  const out = [];
  for (const p of payments) {
    if (left.lte(0)) break;
    const avail = max0(money(p.amount_ngn).minus(money(p.refunded_amount_ngn || 0)));
    if (avail.lte(0)) continue;
    const x = minD(avail, left);
    out.push({ payment_id: p.payment_id, payment_number: p.payment_number, amount_ngn: str(x) });
    left = left.minus(x);
  }
  return left.gt(0) ? null : out;
}

// ── Context ────────────────────────────────────────────────

async function isRecognised({ client, brand, order }) {
  if (order.fully_paid_at) return true;
  const accountingRepo = require("../accounting/accounting.repo");
  const entry = await accountingRepo.findEntryBySource({
    client,
    brand,
    source_type: "sales",
    source_id: order.order_id,
  });
  return Boolean(entry);
}

/**
 * Everything the drawer shows and the write needs, read in one place so the
 * quote the operator saw and the figure the write enforces can never differ.
 */
async function loadContext({ client, brand, invoice_id, lock = false }) {
  const salesRepo = require("../sales/sales.repo");
  const inv = lock
    ? await repo.lockInvoice({ client, brand, invoice_id })
    : await invoicingRepo.findById({ client, brand, id: invoice_id });
  if (!inv) throw new NotFoundError("Invoice");
  let order = null;
  if (inv.order_id) {
    if (lock) await repo.lockOrder({ client, brand, order_id: inv.order_id });
    order = await salesRepo.findById({ client, brand, id: inv.order_id });
  }
  const totals = await repo.refundTotals({
    client,
    brand,
    invoice_id: inv.invoice_id,
    order_id: order ? order.order_id : null,
  });
  let recognised = false;
  let forfeited = false;
  let approvedCancellation = null;
  let pendingCancellation = null;
  let payments = [];
  if (order) {
    payments = await repo.listOrderPayments({
      client,
      brand,
      order_id: order.order_id,
    });
    recognised = await isRecognised({ client, brand, order });
    if (!recognised && order.status === "cancelled") {
      forfeited = Boolean(
        await repo.findForfeitEntry({ client, brand, order_id: order.order_id }),
      );
      if (!forfeited)
        approvedCancellation = await repo.findCancellationRequest({
          client,
          brand,
          order_id: order.order_id,
          statuses: ["approved", "refunded"],
        });
    }
    pendingCancellation = await repo.findCancellationRequest({
      client,
      brand,
      order_id: order.order_id,
      statuses: ["pending_review"],
    });
  }
  const capacity = refundCapacity({
    orderBacked: Boolean(order),
    recognised,
    forfeited,
    net_paid: order ? order.amount_paid_ngn : null,
    order_total: order ? order.total_ngn : null,
    invoice_paid: inv.amount_paid_ngn,
    totals,
  });
  // A cancellation approved through Sales already posted its own refund (the
  // fee split) — that money has gone; nothing more comes out of this order.
  if (approvedCancellation) {
    for (const k of ["deposits", "other_income", "credit", "sale", "total", "overpaid"])
      capacity[k] = ZERO();
  }
  return {
    inv,
    order,
    totals,
    recognised,
    forfeited,
    capacity,
    approvedCancellation,
    pendingCancellation,
    payments,
  };
}

function blockReason(ctx) {
  const { inv, capacity, approvedCancellation } = ctx;
  if (inv.status === "draft" || inv.status === "void")
    return inv.status === "void"
      ? "This invoice was voided, so there is nothing to refund on it."
      : "This invoice is still a draft — nothing has been paid on it yet.";
  if (approvedCancellation)
    return `This order's cancellation (${approvedCancellation.request_number}) already refunded the customer.`;
  if (capacity.total.lte(0))
    return money(inv.amount_paid_ngn || 0).gt(0)
      ? "Everything paid on this invoice has already been refunded."
      : "Nothing has been paid on this invoice yet, so there is nothing to refund.";
  return null;
}

function presentQuote(ctx) {
  const { inv, order, totals, capacity, recognised, pendingCancellation } = ctx;
  const orderStatus = order ? order.status : null;
  const canCancel = Boolean(order) && CANCELLABLE_STATUSES.has(orderStatus);
  return {
    invoice_id: inv.invoice_id,
    invoice_number: inv.invoice_number,
    invoice_status: inv.status,
    contact_id: inv.contact_id,
    contact_name: inv.contact_name || null,
    order_id: order ? order.order_id : null,
    order_number: order ? order.order_number : null,
    order_status: orderStatus,
    total_ngn: str(money(order ? order.total_ngn : inv.total_ngn)),
    // What the customer has paid (net of money already returned from it).
    paid_ngn: str(money(order ? order.amount_paid_ngn : inv.amount_paid_ngn)),
    refunded_ngn: str(money(totals.refunded_ngn || 0)),
    refund_count: Number(totals.refund_count || 0),
    refundable_ngn: str(capacity.total),
    overpaid_ngn: str(capacity.overpaid),
    revenue_recognised: recognised,
    can_cancel_order: canCancel,
    // A customer's pending cancellation request is settled BY this refund.
    must_cancel_order: canCancel && Boolean(pendingCancellation),
    pending_cancellation_number: pendingCancellation
      ? pendingCancellation.request_number
      : null,
    blocked_reason: blockReason(ctx),
    methods: Object.entries(REFUND_METHODS)
      // Only an order's money can move to another order.
      .filter(([, m]) => !m.transfer || Boolean(order))
      .map(([value, m]) => ({ value, label: m.label })),
    default_method: defaultMethod(ctx.payments),
    default_reason: capacity.overpaid.gt(0) ? "overpayment" : null,
  };
}

/** The way the customer paid is usually the way the money goes back. */
function defaultMethod(payments) {
  const last = Array.isArray(payments) ? payments[0] : null;
  const m = String((last && (last.provider || last.method)) || "").toLowerCase();
  if (m.startsWith("paystack")) return "paystack";
  if (m.startsWith("nomba")) return "nomba";
  if (m.startsWith("opay")) return "opay";
  if (m.startsWith("stripe")) return "stripe";
  if (m === "cash") return "cash";
  return "bank_transfer";
}

// ── Reads ──────────────────────────────────────────────────

async function getQuote({ brand, invoice_id }) {
  const ctx = await loadContext({ brand, invoice_id });
  return presentQuote(ctx);
}

function listRefunds({ brand, filters, page, page_size }) {
  const offset = (page - 1) * page_size;
  return repo.listRefunds({ brand, filters, page, page_size, offset });
}

// ── Write ──────────────────────────────────────────────────

async function recordRefund({ brand, user, request_id, input }) {
  const method = REFUND_METHODS[input.method];
  if (!method)
    throw new AppError("INVALID_METHOD", `Unknown refund method '${input.method}'`, 422);
  const amount = money(input.amount_ngn).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (amount.lte(0))
    throw new AppError("INVALID_AMOUNT", "Refund amount must be more than zero", 422, {
      user_message: "Enter how much was refunded.",
    });

  const result = await transaction(async (client) => {
    // Idempotency: a double-tap / retried request returns the first refund.
    if (input.idempotency_key) {
      const prior = await repo.findByIdempotencyKey({
        client,
        brand,
        key: input.idempotency_key,
      });
      if (prior)
        return {
          replay: true,
          refund: await invoicingRepo.findCreditNoteById({
            client,
            brand,
            id: prior.credit_note_id,
          }),
        };
    }

    // Lock the invoice and its order, THEN read the figures, so two people
    // refunding the same customer at once cannot both spend the same money.
    const ctx = await loadContext({
      client,
      brand,
      invoice_id: input.invoice_id,
      lock: true,
    });
    const blocked = blockReason(ctx);
    if (blocked)
      throw new AppError("NOT_REFUNDABLE", blocked, 409, { user_message: blocked });
    const { inv, order, capacity, recognised, pendingCancellation } = ctx;

    // ── Move to another order: the order that receives it ──
    let target = null;
    if (method.transfer) {
      if (!order) {
        const msg = "Only an order's payment can be moved to another order.";
        throw new AppError("TRANSFER_NEEDS_ORDER", msg, 422, { user_message: msg });
      }
      if (!input.target_order_id) {
        const msg = "Pick the order the money should go to.";
        throw new AppError("TRANSFER_TARGET_REQUIRED", msg, 422, { user_message: msg });
      }
      if (input.target_order_id === order.order_id) {
        const msg = "Pick a different order — the money is already on this one.";
        throw new AppError("TRANSFER_SAME_ORDER", msg, 422, { user_message: msg });
      }
      const salesRepo = require("../sales/sales.repo");
      await repo.lockOrder({ client, brand, order_id: input.target_order_id });
      target = await salesRepo.findById({ client, brand, id: input.target_order_id });
      if (!target) throw new NotFoundError("Order");
      if (TRANSFER_TARGET_BLOCKED.has(target.status)) {
        const msg = `${target.order_number} is ${target.status.replace(/_/g, " ")} — it can't take a payment.`;
        throw new AppError("TRANSFER_TARGET_CLOSED", msg, 409, { user_message: msg });
      }
      const owed = money(target.balance_due_ngn || 0);
      if (amount.gt(owed)) {
        const msg = owed.gt(0)
          ? `${target.order_number} only owes ₦${str(owed)}. Move that much, or refund the rest.`
          : `${target.order_number} is already fully paid.`;
        throw new AppError("TRANSFER_TOO_LARGE", msg, 422, { user_message: msg });
      }
      if (target.contact_id !== inv.contact_id) {
        const why = String(input.transfer_reason || "").trim();
        if (why.length < 3) {
          const msg = `${target.order_number} belongs to another customer. Say why their order is being paid with this money.`;
          throw new AppError("TRANSFER_REASON_REQUIRED", msg, 422, { user_message: msg });
        }
      }
    }

    if (amount.gt(capacity.total)) {
      const msg = `You can refund up to ₦${str(capacity.total)} on this invoice.`;
      throw new AppError("REFUND_TOO_LARGE", msg, 422, { user_message: msg });
    }
    const canCancel = Boolean(order) && CANCELLABLE_STATUSES.has(order.status);
    const cancel = input.cancel_order === true;
    if (cancel && !canCancel) {
      const msg = order
        ? `A '${order.status.replace(/_/g, " ")}' order can't be cancelled — record the refund without cancelling.`
        : "This invoice has no order to cancel.";
      throw new AppError("CANNOT_CANCEL", msg, 409, { user_message: msg });
    }
    if (pendingCancellation && !cancel) {
      const msg = `${order.order_number} has a cancellation request waiting (${pendingCancellation.request_number}). Tick "Cancel the order" so this refund settles it.`;
      throw new AppError("CANCEL_REQUIRED", msg, 409, { user_message: msg });
    }

    const plan = planRefund({
      amount,
      capacity,
      tax_ngn: order ? order.tax_amount_ngn : inv.tax_amount_ngn,
      total_ngn: order ? order.total_ngn : inv.total_ngn,
    });
    if (!plan) {
      const msg = `You can refund up to ₦${str(capacity.total)} on this invoice.`;
      throw new AppError("REFUND_TOO_LARGE", msg, 422, { user_message: msg });
    }

    // Net the deposit / forfeited part off the payments it came from.
    const fromPayments = plan.deposits.plus(plan.other_income);
    let allocations = [];
    if (order && fromPayments.gt(0)) {
      const payments = await repo.listOrderPayments({
        client,
        brand,
        order_id: order.order_id,
      });
      allocations = allocateToPayments(payments, fromPayments);
      if (!allocations)
        throw new AppError(
          "REFUND_ALLOCATION_FAILED",
          "The order's payments do not cover this refund",
          409,
          {
            user_message:
              "The payments on this order don't add up to that refund. Refresh and try again.",
          },
        );
      for (const a of allocations) {
        const ok = await repo.addRefundToPayment({
          client,
          brand,
          payment_id: a.payment_id,
          amount_ngn: a.amount_ngn,
        });
        if (!ok)
          throw new AppError(
            "REFUND_ALLOCATION_FAILED",
            `Payment ${a.payment_number} cannot take a ₦${a.amount_ngn} refund`,
            409,
          );
      }
    }

    const reasonCategory = input.reason_category || (cancel ? "order_cancelled" : "other");
    const baseReason =
      (input.reason && input.reason.trim()) || REASON_LABELS[reasonCategory] || "Refund";
    const crossCustomer = Boolean(target) && target.contact_id !== inv.contact_id;
    const reasonText = target
      ? `${baseReason} — moved to ${target.order_number}` +
        (crossCustomer
          ? ` (${target.contact_name || "another customer"}: ${String(input.transfer_reason).trim()})`
          : "")
      : baseReason;
    const number = await invoicingRepo.nextNumber({ client, brand, type: "refund" });
    const reference = order ? order.order_number : inv.invoice_number;
    const row = await repo.insertRefund({
      client,
      brand,
      row: {
        credit_note_number: number,
        invoice_id: inv.invoice_id,
        order_id: order ? order.order_id : null,
        reason: reasonText,
        reason_category: reasonCategory,
        cancellation_request_id: cancel && pendingCancellation ? pendingCancellation.request_id : null,
        subtotal_ngn: str(amount.minus(plan.sale_vat)),
        tax_amount_ngn: str(plan.sale_vat),
        total_ngn: str(amount),
        refund_method: input.method,
        // For a move, the reference IS the order it went to.
        refund_reference: target
          ? target.order_number
          : input.reference
            ? input.reference.trim()
            : null,
        from_deposits_ngn: str(plan.deposits),
        from_other_income_ngn: str(plan.other_income),
        from_credit_ngn: str(plan.credit),
        from_sale_ngn: str(plan.sale),
        paid_from_account_code: method.account,
        cancelled_order: cancel,
        payment_allocations: allocations,
        user_id: user.user_id,
        client_idempotency_key: input.idempotency_key || null,
      },
    });
    await repo.insertRefundLine({
      client,
      brand,
      line: {
        credit_note_id: row.credit_note_id,
        description: `Refund — ${reasonText}`,
        unit_price_ngn: str(amount.minus(plan.sale_vat)),
        tax_rate: "0",
        tax_amount_ngn: str(plan.sale_vat),
        line_total_ngn: str(amount),
      },
    });

    const accounting = require("../accounting/accounting.service");
    const journalLines = buildRefundLines({
      plan,
      paid_from_account: method.account,
      contact_id: inv.contact_id,
      reference,
      transfer: target
        ? { order_number: target.order_number, contact_id: target.contact_id || null }
        : null,
    });
    // A same-customer move of plain deposit money changes nothing on the
    // books (the deposit stays with the same person), so there is no journal.
    const journal = journalLines.length
      ? await accounting.postEntry({
          client,
          brand,
          user_id: user.user_id,
          entry: {
            source_type: "refund",
            source_table: "credit_notes",
            source_id: row.credit_note_id,
            reference: number,
            description: target
              ? `Refund ${number} — ${reference} moved to ${target.order_number}`
              : `Refund ${number} — ${reference}`,
            idempotency_key: `refund:${row.credit_note_id}`,
          },
          lines: journalLines,
        })
      : null;
    if (journal && journal.entry_id)
      await repo.setJournal({
        client,
        brand,
        id: row.credit_note_id,
        journal_entry_id: journal.entry_id,
      });

    // ── The order ──
    let orderAfter = null;
    if (order && cancel) {
      if (pendingCancellation) {
        const salesRepo = require("../sales/sales.repo");
        await salesRepo.setCancellationStatus({
          client,
          brand,
          id: pendingCancellation.request_id,
          status: "superseded",
          reviewer: user.user_id,
          notes: `Settled by refund ${number}`,
        });
      }
      const salesRepo = require("../sales/sales.repo");
      const fresh = await salesRepo.findById({ client, brand, id: order.order_id });
      const salesService = require("../sales/sales.service");
      orderAfter = await salesService.cancelOrderInTx({
        client,
        brand,
        user,
        request_id,
        order: fresh,
        reason: `Refunded (${number}) — ${reasonText}`,
        // An unpaid order's leftover deposit is the cancellation fee kept.
        // A recognised sale's money is already revenue, not a deposit.
        forfeitDeposits: !recognised,
        // Every unit the order took goes back on the shelf; on a recognised
        // sale the return also reverses its COGS (same test as `recognised`).
        cogsBooked: recognised,
      });
    } else if (order && recognised && plan.sale.gt(0)) {
      // The whole sale given back (goods returned, nothing kept) → refunded.
      const after = refundCapacity({
        orderBacked: true,
        recognised: true,
        forfeited: false,
        net_paid: money(order.amount_paid_ngn).minus(fromPayments),
        order_total: order.total_ngn,
        totals: {
          ...ctx.totals,
          from_sale_ngn: str(money(ctx.totals.from_sale_ngn || 0).plus(plan.sale)),
        },
      });
      if (after.sale.lte(0) && !["cancelled", "refunded"].includes(order.status)) {
        const salesRepo = require("../sales/sales.repo");
        orderAfter = await salesRepo.setStatus({
          client,
          brand,
          id: order.order_id,
          status: "refunded",
        });
      }
    }

    // ── The invoice ──
    const reversed = plan.sale.plus(plan.credit);
    if (cancel) {
      await invoicingRepo.setStatus({ client, brand, id: inv.invoice_id, status: "refunded" });
      await invoicingRepo.cancelScheduledReminders({ client, brand, invoice_id: inv.invoice_id });
    } else if (reversed.gt(0)) {
      const reversedTotal = money(ctx.totals.from_sale_ngn || 0)
        .plus(money(ctx.totals.from_credit_ngn || 0))
        .plus(reversed);
      const full = reversedTotal.gte(money(inv.total_ngn));
      await invoicingRepo.setStatus({
        client,
        brand,
        id: inv.invoice_id,
        status: full ? "refunded" : "partially_refunded",
      });
      if (full)
        await invoicingRepo.cancelScheduledReminders({
          client,
          brand,
          invoice_id: inv.invoice_id,
        });
    } else if (order && !recognised && plan.deposits.gt(0)) {
      // A part-paid order handed some of its deposit back and stays open:
      // the invoice must show the lower paid figure too, or it would claim
      // money the customer no longer has with us.
      for (const a of allocations) {
        let left = money(a.amount_ngn);
        const apps = await repo.listApplicationsForPayment({
          client,
          brand,
          invoice_id: inv.invoice_id,
          payment_id: a.payment_id,
        });
        for (const ap of apps) {
          if (left.lte(0)) break;
          const x = minD(money(ap.amount_applied_ngn), left);
          await repo.reduceApplication({
            client,
            brand,
            application_id: ap.application_id,
            amount_ngn: str(x),
          });
          left = left.minus(x);
        }
      }
      const fresh = await invoicingRepo.findById({ client, brand, id: inv.invoice_id });
      if (fresh && money(fresh.amount_paid_ngn || 0).lte(0)) {
        await invoicingRepo.setStatus({
          client,
          brand,
          id: inv.invoice_id,
          status: fresh.first_viewed_at ? "viewed" : fresh.sent_at ? "sent" : "draft",
        });
      }
    }

    // ── The order that receives the money ──
    let targetAfter = null;
    if (target) {
      const salesService = require("../sales/sales.service");
      targetAfter = await salesService.addPaymentInTx({
        client,
        brand,
        user,
        request_id,
        id: target.order_id,
        input: {
          method: "wallet",
          provider: "order_transfer",
          // Unique per (provider, reference): one refund -> one payment.
          provider_reference: number,
          amount_ngn: str(amount),
          notes: `Moved from ${reference} (${number})`,
          client_idempotency_key: `transfer:${row.credit_note_id}`,
          _internal_order_transfer: true,
        },
      });
    }

    await audit({
      business: brand,
      user_id: user.user_id,
      action_key: "invoicing.refund.record",
      target_type: "credit_note",
      target_id: row.credit_note_id,
      after: {
        refund_number: number,
        invoice_id: inv.invoice_id,
        order_id: order ? order.order_id : null,
        amount_ngn: str(amount),
        method: input.method,
        reference: input.reference || null,
        cancelled_order: cancel,
        moved_to_order_id: target ? target.order_id : null,
        moved_to_order_number: target ? target.order_number : null,
        transfer_reason: crossCustomer ? String(input.transfer_reason).trim() : null,
        from_deposits_ngn: str(plan.deposits),
        from_other_income_ngn: str(plan.other_income),
        from_credit_ngn: str(plan.credit),
        from_sale_ngn: str(plan.sale),
        journal_entry_id: journal ? journal.entry_id : null,
      },
      request_id,
    });

    const refund = await invoicingRepo.findCreditNoteById({
      client,
      brand,
      id: row.credit_note_id,
    });
    return {
      replay: false,
      refund,
      order_id: order ? order.order_id : null,
      order_status: orderAfter ? orderAfter.status : order ? order.status : null,
      target_order_id: target ? target.order_id : null,
    };
  });

  if (!result.replay) {
    events.emit("refund.recorded", {
      brand,
      credit_note_id: result.refund.credit_note_id,
      invoice_id: result.refund.invoice_id,
      order_id: result.order_id,
      amount_ngn: result.refund.total_ngn,
    });
    if (result.target_order_id)
      events.emit("refund.moved_to_order", {
        brand,
        credit_note_id: result.refund.credit_note_id,
        from_order_id: result.order_id,
        to_order_id: result.target_order_id,
        amount_ngn: result.refund.total_ngn,
      });
  }
  return result.refund;
}

module.exports = {
  REFUND_METHODS,
  REASON_LABELS,
  refundCapacity,
  planRefund,
  buildRefundLines,
  allocateToPayments,
  getQuote,
  listRefunds,
  recordRefund,
};
