/**
 * Invoicing & Billing (V2.2 §6.5) — business logic.
 * Invoices are generated automatically from a paid sales order (subscriber)
 * or created manually. Payments applied here recompute amount_paid via the
 * invoice trigger; this service flips status (sent/partially_paid/paid/void).
 */

"use strict";

const repo = require("./invoicing.repo");
const paymentProofs = require("../../shared/documents/payment-proof.service");
const events = require("./invoicing.events");
const accounting = require("../accounting/accounting.service");
const { audit } = require("../../middleware/audit");
const { transaction } = require("../../config/database");
const { money, toCurrencyString } = require("../../utils/money");
const { formatDate } = require("../../utils/dates");
const { NotFoundError, AppError } = require("../../utils/errors");
const { logger } = require("../../config/logger");
const pdf = require("../../services/pdf.service");
const brandDocs = require("../../services/pdf.brand-docs");
const docCopy = require("../../services/document-copy");
const emailRender = require("../email_campaigns/email-render");
const delivery = require("./invoice-delivery.service");
const receiptDelivery = require("./receipt-delivery.service");
const paidCurrency = require("../sales/paid-currency");
const commsLog = require("../../services/comms-log.service");

const A = (
  brand,
  user_id,
  action_key,
  target_type,
  target_id,
  after,
  request_id,
) =>
  audit({
    business: brand,
    user_id,
    action_key,
    target_type,
    target_id,
    after,
    request_id,
  });

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// ── GL accrual for standalone (credit) invoices — policy Q1 ──
// Order-backed invoices are EXCLUDED from the whole invoice GL lifecycle:
// the order.paid sale journal owns their books (cash + revenue + VAT + COGS),
// so accruing or settling them here would double-post revenue and cash.
const { ACCOUNTS } = require("../accounting/posting-map");

const isOrderBacked = (inv) => Boolean(inv.order_id);

/**
 * Journal lines for issuing a credit invoice (exported for unit tests):
 *   DR AR (total) / CR revenue per line's revenue_account_code, CR VAT
 *   output, CR shipping revenue. WHT is NOT recognised here — it becomes a
 *   WHT Receivable when the customer actually withholds, i.e. at payment.
 * Uses the STORED line figures (line_total − tax) so the journal always ties
 * to the invoice row, and postEntry's balance assert catches any drift.
 */
function buildInvoiceAccrualLines(inv) {
  const lines = [
    {
      account_code: ACCOUNTS.AR_CUSTOMERS,
      debit_ngn: toCurrencyString(money(inv.total_ngn)),
      description: `Invoice ${inv.invoice_number}`,
      contact_id: inv.contact_id,
    },
  ];
  const byAccount = new Map();
  for (const l of inv.lines || []) {
    const net = money(l.line_total_ngn).minus(money(l.tax_amount_ngn || 0));
    const code = l.revenue_account_code || ACCOUNTS.SALES_STOREFRONT;
    byAccount.set(code, (byAccount.get(code) || money(0)).plus(net));
  }
  if (byAccount.size === 0) {
    // Line-less invoice: fall back to the header net.
    byAccount.set(
      ACCOUNTS.SALES_STOREFRONT,
      money(inv.subtotal_ngn).minus(money(inv.discount_amount_ngn || 0)),
    );
  }
  for (const [code, amount] of byAccount) {
    if (amount.lte(0)) continue;
    lines.push({
      account_code: code,
      credit_ngn: toCurrencyString(amount),
      description: "Sales revenue (credit invoice)",
    });
  }
  const tax = money(inv.tax_amount_ngn || 0);
  if (tax.gt(0))
    lines.push({
      account_code: ACCOUNTS.VAT_OUTPUT,
      credit_ngn: toCurrencyString(tax),
      description: "VAT output",
    });
  const shipping = money(inv.shipping_fee_ngn || 0);
  if (shipping.gt(0))
    lines.push({
      account_code: ACCOUNTS.SHIPPING_REVENUE,
      credit_ngn: toCurrencyString(shipping),
      description: "Shipping revenue",
    });
  return lines;
}

/**
 * Post the AR accrual for a standalone invoice. Idempotent (opt-in key), so
 * both `send` and `recordPayment` may call it — a draft that takes payment
 * without ever being sent still accrues exactly once. No-op for order-backed
 * or zero-total invoices.
 */
async function postInvoiceAccrual({ client, brand, inv, user_id }) {
  if (isOrderBacked(inv)) return null;
  if (!money(inv.total_ngn).gt(0)) return null;
  return accounting.postEntry({
    client,
    brand,
    user_id,
    entry: {
      source_type: "invoice",
      source_table: "invoices",
      source_id: inv.invoice_id,
      reference: inv.invoice_number,
      description: `Invoice ${inv.invoice_number} issued`,
      idempotency_key: `invoice_issue:${inv.invoice_id}`,
    },
    lines: buildInvoiceAccrualLines(inv),
  });
}

// Statuses that mean an invoice is already at (or past) its final state —
// nothing here should be auto-finalized a second time. Everything else
// (draft, sent, partially_paid, overdue) is a proforma still waiting on the
// order's own payment to land, and order.paid finalizing it is exactly the
// point.
const ALREADY_FINAL_STATUSES = [
  "paid",
  "void",
  "refunded",
  "partially_refunded",
  "disputed",
];

/**
 * Create a fully-paid invoice from a settled sales order. Idempotent: if an
 * invoice already exists for the order — most commonly the proforma draft
 * createDraftFromOrder raised at order placement — and it's still awaiting
 * payment, this FINALIZES that same invoice (applies the payment, issues the
 * receipt) instead of creating a duplicate or leaving it stuck in draft.
 * Only a genuinely already-final invoice (paid/void/refunded/…) short-
 * circuits to a plain return, so a re-delivered order.paid event is a no-op.
 * Pass a client to run inside the order transaction.
 */
async function createFromOrder({ client, brand, order, user_id }) {
  const existing = await repo.findByOrderId({
    client,
    brand,
    order_id: order.order_id,
  });
  if (existing) {
    if (ALREADY_FINAL_STATUSES.includes(existing.status)) {
      // A 'paid' invoice with no receipt yet is NOT finished: the order's own
      // payment mirror (sales.addPayment) applies the balance inside the order
      // transaction, so the invoice is already 'paid' by the time this
      // post-commit handler runs — short-circuiting here would swallow the
      // receipt. finalizeDraftInvoice is idempotent (nothing outstanding → no
      // second payment; a receipt already on file → no second receipt), so
      // letting it run is safe.
      if (existing.status !== "paid") return existing;
      const receipts = await repo.listReceipts({
        client,
        brand,
        invoice_id: existing.invoice_id,
      });
      if (receipts.length) return existing;
    }
    return finalizeDraftInvoice({ client, brand, existing, order, user_id });
  }
  const run = async (c) => {
    const invoice_number = await repo.nextNumber({
      client: c,
      brand,
      type: "invoice",
    });
    // Multi-currency display (V2.2 §6.5): carry the currency the customer saw
    // from the source order. NGN orders fall back to a 1:1 NGN display.
    const displayCurrency = order.display_currency || "NGN";
    const fxRate = order.fx_rate_used || 1;
    const totalNgn = money(order.total_ngn);
    const displayTotal =
      order.display_total !== null && order.display_total !== undefined
        ? money(order.display_total)
        : totalNgn;
    const displaySubtotal = totalNgn.gt(0)
      ? displayTotal.times(money(order.subtotal_ngn)).dividedBy(totalNgn)
      : money(order.subtotal_ngn);
    const inv = await repo.createInvoice({
      client: c,
      brand,
      invoice: {
        invoice_number,
        order_id: order.order_id,
        contact_id: order.contact_id,
        status: "paid",
        subtotal_ngn: order.subtotal_ngn,
        discount_amount_ngn: order.discount_amount_ngn,
        tax_amount_ngn: order.tax_amount_ngn,
        wht_rate: 0,
        wht_amount_ngn: 0,
        shipping_fee_ngn: order.shipping_fee_ngn,
        total_ngn: order.total_ngn,
        display_currency: displayCurrency,
        display_subtotal: toCurrencyString(displaySubtotal),
        display_total: toCurrencyString(displayTotal),
        fx_rate_used: fxRate,
        issue_date: todayISO(),
        due_date: todayISO(),
        payment_terms: "Due on receipt",
      },
    });
    for (const l of order.lines || []) {
      await repo.insertLine({
        client: c,
        brand,
        line: {
          invoice_id: inv.invoice_id,
          sales_order_line_id: l.line_id,
          product_id: l.product_id,
          variant_id: l.variant_id,
          description:
            [l.product_name_snapshot, l.variant_label_snapshot]
              .filter(Boolean)
              .join(" — ") || l.product_name_snapshot,
          sku_snapshot: l.sku_snapshot,
          quantity: l.quantity,
          unit_price_ngn: l.unit_price_ngn,
          line_discount_ngn: l.line_discount_ngn,
          tax_rate: l.tax_rate,
          tax_amount_ngn: l.tax_amount_ngn,
          line_total_ngn: l.line_total_ngn,
          display_order: l.display_order,
        },
      });
    }
    await repo.applyPayment({
      client: c,
      brand,
      payment: {
        invoice_id: inv.invoice_id,
        amount_applied_ngn: order.total_ngn,
        applied_by: user_id,
        notes: "Auto-applied from paid order",
      },
    });
    // The invoice is born fully paid → issue its receipt automatically so the
    // Receipts section is populated without a manual step.
    await issueReceiptInternal({
      client: c,
      brand,
      invoice: inv,
      amount_ngn: order.total_ngn,
      payment_method: "gateway",
      user_id,
    });
    await A(
      brand,
      user_id,
      "invoicing.invoice.auto_create",
      "invoice",
      inv.invoice_id,
      { invoice_number, order_id: order.order_id },
      null,
    );
    events.emit("invoice.issued", {
      brand,
      invoice_id: inv.invoice_id,
      order_id: order.order_id,
    });
    return repo.findById({ client: c, brand, id: inv.invoice_id });
  };
  return client ? run(client) : transaction(run);
}

/**
 * Finalize a proforma (draft/sent) invoice once its order is genuinely fully
 * paid: apply the outstanding balance as a payment (the invoice_payments
 * trigger flips status to 'paid' on its own), issue the receipt, audit, and
 * emit invoice.issued — the same shape createFromOrder always produced, just
 * reached via "upgrade the existing draft" instead of "insert paid from
 * scratch". Capped to whatever the invoice actually still shows outstanding,
 * so a draft that already took a manual partial payment is topped up rather
 * than double-applied.
 */
async function finalizeDraftInvoice({ client, brand, existing, order, user_id }) {
  // Name the method the money actually arrived by. A staff-recorded bank
  // transfer that settled the order must not print "gateway" on its receipt.
  const lastPayment = (order.payments || [])[(order.payments || []).length - 1];
  const receiptMethod = lastPayment
    ? lastPayment.payment_path === "staff_recorded"
      ? "bank_transfer"
      : lastPayment.method || "gateway"
    : "gateway";
  const run = async (c) => {
    const outstanding = money(existing.balance_due_ngn || 0);
    if (outstanding.gt(0)) {
      await repo.applyPayment({
        client: c,
        brand,
        payment: {
          invoice_id: existing.invoice_id,
          amount_applied_ngn: toCurrencyString(outstanding),
          applied_by: user_id,
          notes: "Auto-applied from paid order",
        },
      });
    }
    const updated = await repo.findById({ client: c, brand, id: existing.invoice_id });
    if (updated.status === "paid") {
      // Fully paid → stop chasing it (a no-op for the common case: a
      // system-raised draft never had reminders scheduled in the first
      // place, since those only ever get set up from send()).
      await repo.cancelScheduledReminders({
        client: c,
        brand,
        invoice_id: existing.invoice_id,
      });
      const existingReceipts = await repo.listReceipts({
        client: c,
        brand,
        invoice_id: existing.invoice_id,
      });
      if (!existingReceipts.length) {
        await issueReceiptInternal({
          client: c,
          brand,
          invoice: updated,
          amount_ngn: updated.total_ngn,
          payment_method: receiptMethod,
          user_id,
        });
      }
    }
    await A(
      brand,
      user_id,
      "invoicing.invoice.auto_finalize",
      "invoice",
      existing.invoice_id,
      { invoice_number: existing.invoice_number, order_id: order.order_id },
      null,
    );
    events.emit("invoice.issued", {
      brand,
      invoice_id: existing.invoice_id,
      order_id: order.order_id,
    });
    return repo.findById({ client: c, brand, id: existing.invoice_id });
  };
  return client ? run(client) : transaction(run);
}

/**
 * Create a DRAFT (proforma) invoice from a freshly-PLACED sales order —
 * before any payment has landed. Idempotent (mirrors createFromOrder's own
 * guard): returns the existing invoice if one already exists for the order.
 * Never applies a payment or issues a receipt — createFromOrder (via the
 * order.paid subscriber) later finds THIS row and finalizes it instead of
 * creating a duplicate. See ALREADY_FINAL_STATUSES / finalizeDraftInvoice.
 */
async function createDraftFromOrder({ client, brand, order, user_id = null }) {
  const existing = await repo.findByOrderId({
    client,
    brand,
    order_id: order.order_id,
  });
  if (existing) return existing;
  const run = async (c) => {
    const invoice_number = await repo.nextNumber({
      client: c,
      brand,
      type: "invoice",
    });
    const displayCurrency = order.display_currency || "NGN";
    const fxRate = order.fx_rate_used || 1;
    const totalNgn = money(order.total_ngn);
    const displayTotal =
      order.display_total !== null && order.display_total !== undefined
        ? money(order.display_total)
        : totalNgn;
    const displaySubtotal = totalNgn.gt(0)
      ? displayTotal.times(money(order.subtotal_ngn)).dividedBy(totalNgn)
      : money(order.subtotal_ngn);
    const inv = await repo.createInvoice({
      client: c,
      brand,
      invoice: {
        invoice_number,
        order_id: order.order_id,
        contact_id: order.contact_id,
        status: "draft",
        subtotal_ngn: order.subtotal_ngn,
        discount_amount_ngn: order.discount_amount_ngn,
        tax_amount_ngn: order.tax_amount_ngn,
        wht_rate: 0,
        wht_amount_ngn: 0,
        shipping_fee_ngn: order.shipping_fee_ngn,
        total_ngn: order.total_ngn,
        display_currency: displayCurrency,
        display_subtotal: toCurrencyString(displaySubtotal),
        display_total: toCurrencyString(displayTotal),
        fx_rate_used: fxRate,
        issue_date: todayISO(),
        // A proforma's due date is really "whenever the order's own payment
        // is due" — it never triggers reminders on its own (those only ever
        // get scheduled from send(), which a system-raised draft never
        // calls), so this is a display date on the PDF, not a chase clock.
        due_date: addDays(todayISO(), 7).slice(0, 10),
        payment_terms: "Payable via the secure link on this invoice",
      },
    });
    for (const l of order.lines || []) {
      await repo.insertLine({
        client: c,
        brand,
        line: {
          invoice_id: inv.invoice_id,
          sales_order_line_id: l.line_id,
          product_id: l.product_id,
          variant_id: l.variant_id,
          description:
            [l.product_name_snapshot, l.variant_label_snapshot]
              .filter(Boolean)
              .join(" — ") || l.product_name_snapshot,
          sku_snapshot: l.sku_snapshot,
          quantity: l.quantity,
          unit_price_ngn: l.unit_price_ngn,
          line_discount_ngn: l.line_discount_ngn,
          tax_rate: l.tax_rate,
          tax_amount_ngn: l.tax_amount_ngn,
          line_total_ngn: l.line_total_ngn,
          display_order: l.display_order,
        },
      });
    }
    await A(
      brand,
      user_id,
      "invoicing.invoice.auto_create_draft",
      "invoice",
      inv.invoice_id,
      { invoice_number, order_id: order.order_id },
      null,
    );
    events.emit("invoice.created", {
      brand,
      invoice_id: inv.invoice_id,
      order_id: order.order_id,
    });
    return repo.findById({ client: c, brand, id: inv.invoice_id });
  };
  return client ? run(client) : transaction(run);
}

/**
 * Re-derive an order-backed invoice from its (just-amended) order — the
 * Invoicing half of Sales → Change Order.
 *
 * Runs INSIDE the amendment's transaction, so Sales and Invoicing can never be
 * seen disagreeing about what the customer bought. Wholesale re-derivation
 * rather than a patch: an amendment can add, drop, re-price and re-quantify in
 * one move, and the invoice is only ever a projection of the order's lines.
 *
 * Status is set explicitly because the invoice status trigger only fires on
 * invoice_payments writes. An amendment moves the TOTAL without any payment,
 * so a 'paid' invoice whose order just got more expensive has to be walked
 * back to 'partially_paid' by hand — otherwise it would keep reading "Paid"
 * while carrying a real outstanding balance, and the reminder sweep would
 * never chase it.
 *
 * A void/refunded invoice is left strictly alone: it is a closed document, and
 * re-deriving it would rewrite history that Accounting has already reversed.
 * Returns null when there is nothing to resync.
 */
async function resyncFromOrder({ client, brand, order, user_id }) {
  const existing = await repo.findByOrderId({
    client,
    brand,
    order_id: order.order_id,
  });
  if (!existing) return null;
  if (["void", "refunded"].includes(existing.status)) return null;

  await repo.deleteLines({ client, brand, invoice_id: existing.invoice_id });
  for (const l of order.lines || []) {
    await repo.insertLine({
      client,
      brand,
      line: {
        invoice_id: existing.invoice_id,
        sales_order_line_id: l.line_id,
        product_id: l.product_id,
        variant_id: l.variant_id,
        description:
          [l.product_name_snapshot, l.variant_label_snapshot]
            .filter(Boolean)
            .join(" — ") || l.product_name_snapshot,
        sku_snapshot: l.sku_snapshot,
        quantity: l.quantity,
        unit_price_ngn: l.unit_price_ngn,
        line_discount_ngn: l.line_discount_ngn,
        tax_rate: l.tax_rate,
        tax_amount_ngn: l.tax_amount_ngn,
        line_total_ngn: l.line_total_ngn,
        display_order: l.display_order,
      },
    });
  }

  // net_due = total − WHT; the invoice's own paid figure is authoritative (the
  // trigger maintains it from invoice_payments, which the amendment doesn't
  // touch).
  const paid = money(existing.amount_paid_ngn || 0);
  const netDue = money(order.total_ngn).minus(money(existing.wht_amount_ngn || 0));
  let status = existing.status;
  if (paid.gte(netDue) && netDue.gt(0)) status = "paid";
  else if (paid.gt(0)) status = "partially_paid";
  else if (["paid", "partially_paid", "overdue"].includes(existing.status))
    status = "sent";

  const updated = await repo.setInvoiceTotals({
    client,
    brand,
    id: existing.invoice_id,
    totals: {
      subtotal_ngn: order.subtotal_ngn,
      discount_amount_ngn: order.discount_amount_ngn,
      tax_amount_ngn: order.tax_amount_ngn,
      shipping_fee_ngn: order.shipping_fee_ngn,
      total_ngn: order.total_ngn,
    },
    status,
  });

  // Over-applied payment (the amendment made the order CHEAPER than what has
  // already been received) is left as an invoice credit rather than silently
  // clawed back: the money is real, it sits in Customer Deposits 2400 on the
  // GL side, and whether it becomes a refund or a credit toward her next
  // order is a finance decision, not an Orders-screen one.
  await A(
    brand,
    user_id,
    "invoicing.invoice.resync_from_amendment",
    "invoice",
    existing.invoice_id,
    {
      invoice_number: existing.invoice_number,
      order_id: order.order_id,
      total_before_ngn: existing.total_ngn,
      total_after_ngn: order.total_ngn,
      status,
    },
    null,
  );
  return updated;
}

async function createManual({ brand, user, request_id, input }) {
  return transaction(async (client) => {
    let subtotal = money(0),
      discountTotal = money(0),
      taxTotal = money(0);
    const lineRows = input.lines.map((l, idx) => {
      const unit = money(l.unit_price_ngn);
      const disc = money(l.line_discount_ngn || 0);
      const rate = money(l.tax_rate || 0);
      const base = unit.times(l.quantity).minus(disc);
      const tax = base.times(rate);
      subtotal = subtotal.plus(unit.times(l.quantity));
      discountTotal = discountTotal.plus(disc);
      taxTotal = taxTotal.plus(tax);
      return {
        product_id: l.product_id,
        variant_id: l.variant_id,
        description: l.description,
        sku_snapshot: l.sku_snapshot,
        quantity: l.quantity,
        unit_price_ngn: toCurrencyString(unit),
        line_discount_ngn: toCurrencyString(disc),
        tax_rate: rate.toFixed(4),
        tax_amount_ngn: toCurrencyString(tax),
        line_total_ngn: toCurrencyString(base.plus(tax)),
        revenue_account_code: l.revenue_account_code,
        display_order: idx,
      };
    });
    const shipping = money(input.shipping_fee_ngn || 0);
    const whtRate = money(input.wht_rate || 0);
    const total = subtotal.minus(discountTotal).plus(taxTotal).plus(shipping);
    const wht = total.times(whtRate);
    const invoice_number = await repo.nextNumber({
      client,
      brand,
      type: "invoice",
    });
    const inv = await repo.createInvoice({
      client,
      brand,
      invoice: {
        invoice_number,
        order_id: input.order_id,
        contact_id: input.contact_id,
        status: "draft",
        subtotal_ngn: toCurrencyString(subtotal),
        discount_amount_ngn: toCurrencyString(discountTotal),
        tax_amount_ngn: toCurrencyString(taxTotal),
        wht_rate: whtRate.toFixed(4),
        wht_amount_ngn: toCurrencyString(wht),
        shipping_fee_ngn: toCurrencyString(shipping),
        total_ngn: toCurrencyString(total),
        issue_date: input.issue_date || todayISO(),
        due_date: input.due_date,
        payment_terms: input.payment_terms,
        issued_by: user.user_id,
      },
    });
    for (const lr of lineRows)
      await repo.insertLine({
        client,
        brand,
        line: { ...lr, invoice_id: inv.invoice_id },
      });
    await A(
      brand,
      user.user_id,
      "invoicing.invoice.create",
      "invoice",
      inv.invoice_id,
      { invoice_number },
      request_id,
    );
    events.emit("invoice.created", { brand, invoice_id: inv.invoice_id });
    return repo.findById({ client, brand, id: inv.invoice_id });
  });
}

function listInvoices({ brand, filters, page, page_size }) {
  const offset = (page - 1) * page_size;
  return repo.listInvoices({ brand, filters, page, page_size, offset });
}
async function getById({ brand, id }) {
  const inv = await repo.findById({ brand, id });
  if (!inv) throw new NotFoundError("Invoice");
  return inv;
}
/** The invoice raised for a sales order, if any — null for an order that has
 *  none (pre-feature legacy order, or the draft-creation step never ran). */
function findByOrderId({ brand, order_id }) {
  return repo.findByOrderId({ brand, order_id });
}
async function send({ brand, user, request_id, id, input = {} }) {
  const inv = await repo.findById({ brand, id });
  if (!inv) throw new NotFoundError("Invoice");
  if (["void", "refunded"].includes(inv.status))
    throw new AppError(
      "INVALID_STATE",
      `Cannot send a ${inv.status} invoice`,
      409,
    );
  const status = inv.status === "draft" ? "sent" : inv.status;
  // Issuing a credit invoice IS the revenue-recognition event (policy Q1):
  // accrue DR AR / CR revenue+VAT atomically with the status flip.
  const updated = await transaction(async (client) => {
    await postInvoiceAccrual({ client, brand, inv, user_id: user.user_id });
    return repo.setStatus({
      client,
      brand,
      id,
      status,
      extra: {
        sent_at: new Date().toISOString(),
        sent_via: input.sent_via || "email",
      },
    });
  });
  await A(
    brand,
    user.user_id,
    "invoicing.invoice.send",
    "invoice",
    id,
    { sent_via: input.sent_via },
    request_id,
  );
  events.emit("invoice.sent", { brand, invoice_id: id });
  // Actually put the invoice in front of the customer (email / WhatsApp) and
  // log the attempt on the comms ledger. Best-effort: a delivery hiccup must
  // not fail the send — it surfaces on the invoice's Delivery panel instead.
  delivery
    .dispatchInvoice({
      brand,
      invoice: {
        ...updated,
        contact_name: inv.contact_name,
        contact_email: inv.contact_email,
        contact_phone: inv.contact_phone,
      },
      channel: input.sent_via || "email",
    })
    .catch((err) =>
      logger.warn(
        { err: err.message, invoice_id: id, brand },
        "invoice dispatch failed",
      ),
    );
  // Schedule payment reminders now that the invoice is live.
  scheduleRemindersForInvoice({
    brand,
    invoice: { ...inv, sent_via: input.sent_via || inv.sent_via },
  }).catch(() => {});
  // Best-effort: archive the sent invoice PDF in Documents. Non-blocking, but
  // we LOG failures (previously swallowed silently) — a PDF_UNAVAILABLE here is
  // why system-generated docs never reach the Documents vault, and it must be
  // visible in the logs instead of disappearing.
  archiveInvoicePdf({ brand, user, id }).catch((err) =>
    logger.warn(
      { err: err.message, invoice_id: id, brand },
      "invoice PDF archive failed — check PDF rendering (PDF_ENABLED / Chromium)",
    ),
  );
  return updated;
}

/** First word of a display name, for personalised copy tokens. */
function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "";
}
// Human-facing day label on PDF meta rows → canonical DD/MM/YYYY.
const dayISO = (v) => formatDate(v);

const INVOICE_STATUS_LABEL = {
  draft: "Draft",
  sent: "Sent",
  partially_paid: "Part-paid",
  paid: "Paid",
  overdue: "Overdue",
  void: "Void",
  refunded: "Refunded",
};

/**
 * Map an invoice (header + lines + contact_name) → the normalised document the
 * brand-doc renderer expects, with personalised, Settings-driven copy. A paid
 * invoice carries the PAID stamp; every money line (discount/delivery/VAT) is
 * passed through with the real column names so none are dropped.
 */
function buildInvoiceDoc({ invoice, brandObj, copy }) {
  const subtotal = Number(invoice.subtotal_ngn || 0);
  const discount = Number(invoice.discount_amount_ngn || 0);
  const tax = Number(invoice.tax_amount_ngn || 0);
  const base = subtotal - discount;
  const taxRate = tax > 0 && base > 0 ? tax / base : null;
  const total = Number(invoice.total_ngn || 0);
  const paid =
    invoice.status === "paid" ||
    (total > 0 && Number(invoice.amount_paid_ngn || 0) >= total);

  const tokens = {
    first_name: firstName(invoice.contact_name),
    brand_name: brandObj.brand_name,
    invoice_number: invoice.invoice_number || "",
    order_number: "",
    total: invoice.total_ngn,
  };
  const c = (copy.invoice && copy.invoice.pdf) || {};

  // A paid invoice must never nag for payment. Swap the "please settle within
  // terms" note for a settled-in-full acknowledgement (both operator-editable
  // via the Invoicing → Settings tab; defaults live in services/document-copy).
  const noteLabel = paid
    ? c.note_label_paid || "Payment received"
    : c.note_label;
  const noteText = paid ? c.note_paid : c.note;

  // The logo carries the brand name in the header, so the "From" block is where
  // the name lives on the page: lead with the brand name, then the legal entity
  // (only when it differs), then the contact lines.
  const brandName = brandObj.brand_name;
  const legalName = brandObj.brand_legal_name;

  // Pre-order banner (000086): when the linked order has a made-to-order line
  // the invoice must say so clearly, with the production window + ship-by date.
  const preorderMeta = [];
  let preorderNote = "";
  if (invoice.is_preorder) {
    const min = invoice.preorder_min_weeks;
    const max = invoice.preorder_max_weeks;
    const win =
      min && max && min !== max
        ? `${min}–${max} weeks`
        : max || min
          ? `${max || min} weeks`
          : null;
    const by = invoice.preorder_ready_by
      ? dayISO(invoice.preorder_ready_by)
      : null;
    preorderMeta.push([
      "Pre-order",
      by ? `Made to order · ships by ${by}` : "Made to order",
    ]);
    preorderNote = `This is a PRE-ORDER — your item is made to order${
      win ? ` and ships in about ${win}` : ""
    }${by ? ` (by ${by})` : ""}. `;
  }

  return {
    status_label: INVOICE_STATUS_LABEL[invoice.status] || invoice.status,
    status_tone: paid ? "paid" : "due",
    watermark: paid ? "Paid" : null,
    watermark_tone: "paid",
    from: {
      name: brandName || legalName,
      company: legalName && legalName !== brandName ? legalName : null,
      address: brandObj.brand_address,
      phone: brandObj.brand_phone,
      email: brandObj.support_email,
    },
    bill_to: {
      name: invoice.contact_name,
      address:
        [invoice.cust_line1, invoice.cust_line2].filter(Boolean).join(", ") ||
        null,
      cityline:
        [invoice.cust_area, invoice.cust_city, invoice.cust_state]
          .filter(Boolean)
          .join(", ") || null,
      phone: invoice.contact_phone,
      email: invoice.contact_email,
    },
    meta: [
      ...preorderMeta,
      ["Invoice #", invoice.invoice_number],
      ["Issue date", dayISO(invoice.issue_date || invoice.created_at)],
      [
        "Due date",
        invoice.due_date
          ? dayISO(invoice.due_date)
          : invoice.payment_terms || "Due on receipt",
      ],
    ],
    lines: (invoice.lines || []).map((l) => ({
      description:
        l.description ||
        [l.product_name_snapshot, l.variant_label_snapshot]
          .filter(Boolean)
          .join(" — "),
      quantity: l.quantity,
      unit_price_ngn: l.unit_price_ngn,
      line_total_ngn: l.line_total_ngn,
    })),
    subtotal_ngn: invoice.subtotal_ngn,
    discount_amount_ngn: invoice.discount_amount_ngn,
    shipping_fee_ngn: invoice.shipping_fee_ngn,
    tax_amount_ngn: invoice.tax_amount_ngn,
    tax_rate: taxRate,
    total_ngn: invoice.total_ngn,
    amount_paid_ngn: invoice.amount_paid_ngn,
    balance_due_ngn: invoice.balance_due_ngn,
    notes_label: invoice.is_preorder ? "Pre-order" : noteLabel,
    notes: docCopy.fillTokens(preorderNote + (noteText || ""), tokens),
    thanks: docCopy.fillTokens(c.message, tokens),
    // A proforma (or any invoice still owing) carries its order's own
    // permanent "pay any amount, anytime" link right on the document — the
    // same link every other checkout confirmation already uses. Never shown
    // once paid: nothing left to pay.
    pay_url: !paid ? invoice.pay_url || null : null,
  };
}

/** Resolve brand identity + copy and render the invoice PDF into Documents. */
async function _renderInvoicePdf({ brand, user, id }) {
  const full = await getById({ brand, id });
  if (!full) return null;
  const [tokens, copy] = await Promise.all([
    emailRender.resolveBrandTokens(brand),
    docCopy.resolveCopy(brand),
  ]);
  if (full.public_tracking_token) {
    const brandUrls = require("../../utils/brand-urls");
    full.pay_url = await brandUrls.payLinkUrl(brand, full.public_tracking_token);
  }
  const brandObj = brandDocs.brandFromTokens(tokens);
  const html = brandDocs.invoiceHtml(
    brandObj,
    buildInvoiceDoc({ invoice: full, brandObj, copy }),
  );
  return pdf.renderAndStore({
    brand,
    user_id: user ? user.user_id : null,
    html,
    title: `Invoice ${full.invoice_number || id}`,
    document_type: "invoice",
    reference_type: "invoice",
    reference_id: id,
    pdfOptions: brandDocs.PDF_OPTIONS,
  });
}

/** Render the invoice to PDF and register it in shared.documents. */
async function archiveInvoicePdf({ brand, user, id }) {
  await _renderInvoicePdf({ brand, user, id });
}
/**
 * Record a payment against an invoice.
 *
 * An ORDER-BACKED invoice is only a view of the order's money: the order owns
 * the payment ledger, the capture journal, stock deduction, the paid fan-out
 * and the receipt. Applying money here alone left the invoice reading "Paid"
 * while its order sat on "Pending payment" — the two screens disagreed and
 * nothing downstream (accounting, fulfilment, comms) ever ran.
 *
 * So the invoice screen no longer records anything of its own for those: it
 * hands the payment to sales.addPayment on the order, inside that service's
 * single transaction. The order's own mirror-back (part payments) and
 * order.paid → createFromOrder → finalizeDraftInvoice (full settlement) then
 * update this invoice in that SAME commit — both screens flip together, or
 * neither does. The result is re-read here and returned so the caller still
 * gets the invoice it asked about.
 *
 * The mirror rows sales.addPayment writes carry `sales_order_payment_id`;
 * those come back through here with that id set and apply directly (below),
 * which is what stops the delegation from looping.
 */
async function recordPayment({ brand, user, request_id, id, input }) {
  const existing = await repo.findById({ brand, id });
  if (!existing) throw new NotFoundError("Invoice");
  if (isOrderBacked(existing) && !input.sales_order_payment_id) {
    if (["void", "refunded"].includes(existing.status))
      throw new AppError(
        "INVALID_STATE",
        `Cannot pay a ${existing.status} invoice`,
        409,
      );
    if (existing.status === "paid")
      throw new AppError(
        "INVALID_STATE",
        "This invoice is already settled in full.",
        409,
      );
    // Bank name always; the reference OR a proof screenshot — sales.addPayment
    // enforces that pair (and the possible-duplicate warning) for both screens.
    if (!input.manual_bank_name)
      throw new AppError(
        "MANUAL_BANK_REQUIRED",
        "The bank name is required to record a manual payment",
        422,
        {
          user_message:
            "Enter the bank the money went into (e.g. Access Bank).",
        },
      );
    // Never let the invoice screen push the order past its own balance — the
    // order carries charges (delivery fee, styling) the proforma may not.
    const salesService = require("../sales/sales.service");
    const order = await salesService.getById({ brand, id: existing.order_id });
    if (!order)
      throw new NotFoundError("Sales order for this invoice");
    const amount = money(input.amount_applied_ngn);
    if (amount.gt(money(order.balance_due_ngn || 0)))
      throw new AppError(
        "OVERPAYMENT",
        `Payment exceeds the order's outstanding balance of ${toCurrencyString(money(order.balance_due_ngn || 0))}.`,
        422,
      );
    const ref = String(input.manual_bank_transaction_id || "").trim();
    await salesService.addPayment({
      brand,
      user,
      request_id,
      id: existing.order_id,
      input: {
        method: "bank_transfer",
        provider: "manual",
        amount_ngn: toCurrencyString(amount),
        payment_path: "staff_recorded",
        manual_bank_transaction_id: ref || undefined,
        manual_bank_name: String(input.manual_bank_name).trim(),
        notes:
          input.notes ||
          `Recorded from invoice ${existing.invoice_number}`,
        // One key per submission from the form; never derived from the bank
        // reference (two different transfers can share a typed reference).
        client_idempotency_key: input.client_idempotency_key || undefined,
        confirm_duplicate: input.confirm_duplicate === true,
        // Optional bank slip, recorded in the same commit as the money. An
        // order-backed invoice applies its payment THROUGH the order, so the
        // proof hangs off the sales order payment — upload it here and the
        // order screen shows the very same file.
        proof: input.proof,
      },
    });
    return repo.findById({ brand, id });
  }
  return transaction(async (client) => {
    const inv = await repo.findById({ client, brand, id });
    if (!inv) throw new NotFoundError("Invoice");
    if (["void", "refunded"].includes(inv.status))
      throw new AppError(
        "INVALID_STATE",
        `Cannot pay a ${inv.status} invoice`,
        409,
      );
    // Guard overpayment: an invoice carries no customer-credit concept, so a
    // payment beyond the outstanding balance would drive balance_due_ngn (a
    // generated column) negative. Reject anything over the current balance.
    const outstanding = money(inv.balance_due_ngn || 0);
    if (money(input.amount_applied_ngn).gt(outstanding))
      throw new AppError(
        "OVERPAYMENT",
        `Payment exceeds the outstanding balance of ${toCurrencyString(outstanding)}.`,
        422,
      );
    const application = await repo.applyPayment({
      client,
      brand,
      payment: {
        invoice_id: id,
        sales_order_payment_id: input.sales_order_payment_id,
        amount_applied_ngn: input.amount_applied_ngn,
        applied_by: user.user_id,
        notes: input.notes,
      },
    });

    // Optional proof of payment, filed in the same commit that books the
    // money. Where it hangs depends on what the money actually is: a payment
    // mirrored from a sales order keeps its evidence on that order payment
    // (one file, visible from both screens); a standalone invoice has no
    // order behind it, so the application row IS the money row.
    if (input.proof) {
      await paymentProofs.attach({
        client,
        brand,
        user,
        request_id,
        reference_type: input.sales_order_payment_id
          ? paymentProofs.REF_ORDER_PAYMENT
          : paymentProofs.REF_INVOICE_PAYMENT,
        reference_id:
          input.sales_order_payment_id || application.application_id,
        file: input.proof,
        title: `Proof — ${inv.invoice_number}`,
      });
    }

    // GL (policy Q1): a standalone invoice settles DR cash (+ DR WHT
    // receivable for the customer-withheld share, pro-rated like the
    // supplier-side mirror in purchasing) / CR AR. Order-backed invoices are
    // settled by the sales pipeline — posting here would double-count cash.
    if (!isOrderBacked(inv)) {
      // Draft paid without ever being sent still accrues first (idempotent).
      await postInvoiceAccrual({ client, brand, inv, user_id: user.user_id });
      const applied = money(input.amount_applied_ngn);
      const total = money(inv.total_ngn);
      const whtShare = total.gt(0)
        ? money(inv.wht_amount_ngn || 0).times(applied).div(total)
        : money(0);
      const whtStr = toCurrencyString(whtShare);
      const cash = applied.minus(money(whtStr));
      const lines = [
        {
          account_code: ACCOUNTS.BANK_MAIN,
          debit_ngn: toCurrencyString(cash),
          description: `Invoice ${inv.invoice_number} payment`,
        },
      ];
      if (money(whtStr).gt(0))
        lines.push({
          account_code: ACCOUNTS.WHT_RECEIVABLE,
          debit_ngn: whtStr,
          description: "WHT withheld by customer",
        });
      lines.push({
        account_code: ACCOUNTS.AR_CUSTOMERS,
        credit_ngn: toCurrencyString(applied),
        description: `AR settled — ${inv.invoice_number}`,
        contact_id: inv.contact_id,
      });
      await accounting.postEntry({
        client,
        brand,
        user_id: user.user_id,
        entry: {
          source_type: "payment",
          source_table: "invoice_payments",
          source_id: application.application_id,
          reference: inv.invoice_number,
          description: `Payment on invoice ${inv.invoice_number}`,
          idempotency_key: `invoice_payment:${application.application_id}`,
        },
        lines,
      });
    }
    const updated = await repo.findById({ client, brand, id });
    const balance = money(updated.balance_due_ngn);
    const status = balance.lte(money("0.00")) ? "paid" : "partially_paid";
    await repo.setStatus({ client, brand, id, status });

    // Fully paid → stop chasing it and give the customer a receipt.
    if (status === "paid") {
      await repo.cancelScheduledReminders({ client, brand, invoice_id: id });
      const existingReceipts = await repo.listReceipts({
        client,
        brand,
        invoice_id: id,
      });
      if (!existingReceipts.length) {
        await issueReceiptInternal({
          client,
          brand,
          invoice: updated,
          amount_ngn: updated.total_ngn,
          payment_method: input.payment_method || "manual",
          payment_id: input.sales_order_payment_id || null,
          user_id: user.user_id,
        });
      }
    }

    await A(
      brand,
      user.user_id,
      "invoicing.invoice.payment",
      "invoice",
      id,
      { amount: input.amount_applied_ngn, status },
      request_id,
    );
    events.emit("invoice.payment", { brand, invoice_id: id, status });
    return repo.findById({ client, brand, id });
  });
}
// ── Payment proofs (§6.13 Documents gateway) ─────────────────
// The bank slip / transfer screenshot behind a payment on this invoice.
// Addressed by the APPLICATION id the payments ledger already renders, which
// is then resolved to wherever the evidence really lives — see
// shared/documents/payment-proof.service for why that is the order payment
// whenever there is one.

/**
 * Resolve an invoice payment application to the reference its proofs hang
 * off. Throws if the application doesn't belong to this invoice.
 */
async function resolveInvoicePaymentRef({ brand, id, application_id }) {
  const inv = await repo.findById({ brand, id });
  if (!inv) throw new NotFoundError("Invoice");
  const application = await repo.findPaymentApplication({
    brand,
    invoice_id: id,
    application_id,
  });
  if (!application) throw new NotFoundError("Payment");
  return {
    invoice: inv,
    application,
    reference_type: application.sales_order_payment_id
      ? paymentProofs.REF_ORDER_PAYMENT
      : paymentProofs.REF_INVOICE_PAYMENT,
    reference_id:
      application.sales_order_payment_id || application.application_id,
  };
}

async function listPaymentProofs({ brand, id, application_id }) {
  const ref = await resolveInvoicePaymentRef({ brand, id, application_id });
  return paymentProofs.list({
    brand,
    reference_type: ref.reference_type,
    reference_id: ref.reference_id,
  });
}

/**
 * Attach a slip to a payment already recorded on this invoice — the "I'll add
 * it later" path, and the only way to evidence payments taken before this
 * feature existed.
 */
async function attachPaymentProof({
  brand,
  user,
  request_id,
  id,
  application_id,
  file,
}) {
  const ref = await resolveInvoicePaymentRef({ brand, id, application_id });
  return paymentProofs.attach({
    brand,
    user,
    request_id,
    reference_type: ref.reference_type,
    reference_id: ref.reference_id,
    file,
    title: `Proof — ${ref.invoice.invoice_number}`,
  });
}

async function downloadPaymentProof({
  brand,
  id,
  application_id,
  document_id,
}) {
  const ref = await resolveInvoicePaymentRef({ brand, id, application_id });
  return paymentProofs.download({
    brand,
    reference_type: ref.reference_type,
    reference_id: ref.reference_id,
    document_id,
  });
}

async function removePaymentProof({
  brand,
  user,
  request_id,
  id,
  application_id,
  document_id,
}) {
  const ref = await resolveInvoicePaymentRef({ brand, id, application_id });
  return paymentProofs.remove({
    brand,
    user,
    request_id,
    reference_type: ref.reference_type,
    reference_id: ref.reference_id,
    document_id,
  });
}

async function voidInvoice({ brand, user, request_id, id }) {
  const inv = await repo.findById({ brand, id });
  if (!inv) throw new NotFoundError("Invoice");
  // Any recorded payment means money changed hands; voiding would orphan
  // those payment rows. Block fully- AND partially-paid invoices alike and
  // direct to a credit note / refund instead.
  if (inv.status === "paid" || money(inv.amount_paid_ngn || 0).gt(0))
    throw new AppError(
      "INVALID_STATE",
      "Invoices with recorded payments cannot be voided — issue a credit note or refund instead.",
      409,
    );
  // A sent standalone invoice already accrued AR/revenue — voiding must put
  // the GL back where it was (reversal, never deletion — audit trail stays).
  if (!isOrderBacked(inv)) {
    const journal = await accounting.findEntryBySource({
      brand,
      source_type: "invoice",
      source_id: id,
    });
    if (journal && journal.status === "posted") {
      await accounting.reverseEntry({
        brand,
        user,
        request_id,
        id: journal.entry_id,
        reason: `Invoice ${inv.invoice_number} voided`,
      });
    }
  }
  const updated = await repo.setStatus({ brand, id, status: "void" });
  await A(
    brand,
    user.user_id,
    "invoicing.invoice.void",
    "invoice",
    id,
    null,
    request_id,
  );
  events.emit("invoice.void", { brand, invoice_id: id });
  return updated;
}

// ── Credit notes (V2.2 §6.5) ─────────────────────────────
function listCreditNotes({ brand, filters, page, page_size }) {
  const offset = (page - 1) * page_size;
  return repo.listCreditNotes({ brand, filters, page, page_size, offset });
}
async function getCreditNote({ brand, id }) {
  const cn = await repo.findCreditNoteById({ brand, id });
  if (!cn) throw new NotFoundError("Credit note");
  return cn;
}
async function createCreditNote({ brand, user, request_id, input }) {
  return transaction(async (client) => {
    const inv = await repo.findById({ client, brand, id: input.invoice_id });
    if (!inv) throw new NotFoundError("Invoice");
    let subtotal = money(0),
      taxTotal = money(0);
    const lineRows = input.lines.map((l, idx) => {
      const unit = money(l.unit_price_ngn);
      const rate = money(l.tax_rate || 0);
      const base = unit.times(l.quantity);
      const tax = base.times(rate);
      subtotal = subtotal.plus(base);
      taxTotal = taxTotal.plus(tax);
      return {
        source_invoice_line_id: l.source_invoice_line_id,
        description: l.description,
        quantity: l.quantity,
        unit_price_ngn: toCurrencyString(unit),
        tax_rate: rate.toFixed(4),
        tax_amount_ngn: toCurrencyString(tax),
        line_total_ngn: toCurrencyString(base.plus(tax)),
        display_order: idx,
      };
    });
    const total = subtotal.plus(taxTotal);
    const credit_note_number = await repo.nextNumber({
      client,
      brand,
      type: "credit_note",
    });
    const cn = await repo.createCreditNote({
      client,
      brand,
      note: {
        credit_note_number,
        invoice_id: input.invoice_id,
        reason: input.reason,
        reason_category: input.reason_category,
        cancellation_request_id: input.cancellation_request_id,
        subtotal_ngn: toCurrencyString(subtotal),
        tax_amount_ngn: toCurrencyString(taxTotal),
        total_ngn: toCurrencyString(total),
        issued_by: user.user_id,
      },
    });
    for (const lr of lineRows)
      await repo.insertCreditNoteLine({
        client,
        brand,
        line: { ...lr, credit_note_id: cn.credit_note_id },
      });
    await A(
      brand,
      user.user_id,
      "invoicing.credit_note.create",
      "credit_note",
      cn.credit_note_id,
      { credit_note_number },
      request_id,
    );
    events.emit("credit_note.created", {
      brand,
      credit_note_id: cn.credit_note_id,
    });
    return repo.findCreditNoteById({ client, brand, id: cn.credit_note_id });
  });
}
async function issueCreditNote({ brand, user, request_id, id }) {
  return transaction(async (client) => {
    const cn = await repo.findCreditNoteById({ client, brand, id });
    if (!cn) throw new NotFoundError("Credit note");
    if (cn.status !== "draft")
      throw new AppError(
        "INVALID_STATE",
        `Cannot issue a '${cn.status}' credit note`,
        409,
      );
    const inv = await repo.findById({ client, brand, id: cn.invoice_id });
    // Reverse the sale on the GL (policy Q8): DR Sales Returns (contra
    // revenue, keeps gross vs net visible) + DR VAT, CR Accounts Receivable.
    const lines = [
      {
        account_code: ACCOUNTS.SALES_RETURNS,
        debit_ngn: cn.subtotal_ngn,
        description: "Sales returns / credit",
        contact_id: inv ? inv.contact_id : null,
      },
    ];
    if (money(cn.tax_amount_ngn).gt(0))
      lines.push({
        account_code: ACCOUNTS.VAT_OUTPUT,
        debit_ngn: cn.tax_amount_ngn,
        description: "VAT output reversal",
      });
    lines.push({
      account_code: ACCOUNTS.AR_CUSTOMERS,
      credit_ngn: cn.total_ngn,
      description: `Credit note ${cn.credit_note_number}`,
      contact_id: inv ? inv.contact_id : null,
    });
    const journal = await accounting.postEntry({
      client,
      brand,
      user_id: user.user_id,
      entry: {
        source_type: "refund",
        source_table: "credit_notes",
        source_id: id,
        reference: cn.credit_note_number,
        description: `Credit note ${cn.credit_note_number}`,
      },
      lines,
    });
    const updated = await repo.setCreditNoteStatus({
      client,
      brand,
      id,
      status: "issued",
    });
    // Reflect on the invoice.
    if (inv) {
      const fullyCredited = money(cn.total_ngn).gte(money(inv.total_ngn));
      await repo.setStatus({
        client,
        brand,
        id: inv.invoice_id,
        status: fullyCredited ? "refunded" : "partially_refunded",
      });
    }
    await A(
      brand,
      user.user_id,
      "invoicing.credit_note.issue",
      "credit_note",
      id,
      { journal_entry_id: journal.entry_id },
      request_id,
    );
    events.emit("credit_note.issued", { brand, credit_note_id: id });
    return updated;
  });
}

// ── Invoice Reminders (F-10) ─────────────────────────────

const REMINDER_SCHEDULE = [
  { type: "pre_due", dayOffset: -3 },
  { type: "overdue_first", dayOffset: 1 },
  { type: "overdue_second", dayOffset: 7 },
  { type: "overdue_final", dayOffset: 14 },
];

function addDays(dateStr, days) {
  const d = new Date(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString();
}

async function scheduleRemindersForInvoice({ client, brand, invoice }) {
  if (!invoice.due_date || !invoice.contact_id) return;
  // Never schedule reminders for a non-collectible invoice — a paid/void/
  // refunded invoice owes nothing, so chasing it would be a wrong reminder.
  if (["paid", "void", "refunded"].includes(invoice.status)) return;
  // Resolve recipient contact address
  const { query } = require("../../config/database");
  const { rows: contacts } = await (client ? client.query.bind(client) : query)(
    `SELECT email, primary_phone, display_name FROM shared.contacts WHERE contact_id = $1`,
    [invoice.contact_id],
  );
  const contact = contacts[0];
  if (!contact) return;
  const channel = invoice.sent_via === "whatsapp" ? "whatsapp" : "email";
  const recipientAddress =
    channel === "whatsapp" ? contact.primary_phone : contact.email;
  if (!recipientAddress) return;

  for (const sched of REMINDER_SCHEDULE) {
    const scheduledFor = addDays(invoice.due_date, sched.dayOffset);
    // Only schedule future reminders
    if (new Date(scheduledFor) <= new Date()) continue;
    await repo.insertReminder({
      client,
      brand,
      reminder: {
        invoice_id: invoice.invoice_id,
        reminder_type: sched.type,
        channel,
        recipient_address: recipientAddress,
        template_key: `invoice_reminder.${sched.type}`,
        rendered_body: null,
        scheduled_for: scheduledFor,
      },
    });
  }
}

function listReminders({ brand, invoice_id }) {
  return repo.listReminders({ brand, invoice_id });
}

async function cancelReminder({
  brand,
  user,
  request_id,
  invoice_id,
  reminder_id,
}) {
  await getById({ brand, id: invoice_id });
  const updated = await repo.updateReminderStatus({
    brand,
    id: reminder_id,
    status: "cancelled",
  });
  if (!updated) throw new NotFoundError("Reminder");
  await A(
    brand,
    user.user_id,
    "invoicing.reminder.cancel",
    "invoice_reminder",
    reminder_id,
    null,
    request_id,
  );
  return updated;
}

async function sendDueReminders({ brand }) {
  const reminders = await repo.findDueReminders({ brand, limit: 50 });
  const commsStudio = require("../comms_studio/comms-studio.service");
  const Decimal = require("decimal.js");
  const ngn = (v) =>
    "₦" +
    new Decimal(v || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let sent = 0;
  let failed = 0;
  for (const r of reminders) {
    try {
      // Route through the Communications Studio. Channel, subject, body all
      // come from the payment_reminder automation row — the CEO edits copy
      // from the Studio; this cron only supplies the variables.
      const dueLabel = formatDate(r.due_date);
      const result = await commsStudio.dispatch({
        brand,
        event_key: "payment_reminder",
        contact_id: r.contact_id,
        reference_type: "invoice",
        reference_id: r.invoice_id,
        dedup_key: `payment_reminder:${r.reminder_id}`,
        variables: {
          invoice_number: r.invoice_number,
          balance_due_ngn: ngn(r.balance_due_ngn),
          balance_due_ngn_display: ngn(r.balance_due_ngn),
          due_date_html: dueLabel ? ` by <strong>${dueLabel}</strong>` : "",
          due_date_text: dueLabel ? ` by ${dueLabel}` : "",
          reminder_type: r.reminder_type,
        },
      });
      if (result.dispatched || result.reason === "already_sent") {
        await repo.updateReminderStatus({
          brand,
          id: r.reminder_id,
          status: "sent",
        });
        await repo.bumpReminderCount({ brand, invoice_id: r.invoice_id });
        sent += 1;
      } else {
        await repo.updateReminderStatus({
          brand,
          id: r.reminder_id,
          status: "failed",
          extra: { reason: result.reason || "not_dispatched" },
        });
        failed += 1;
      }
    } catch (err) {
      await repo.updateReminderStatus({
        brand,
        id: r.reminder_id,
        status: "failed",
        extra: { reason: err.message?.slice(0, 255) },
      });
      failed += 1;
    }
  }
  return { sent, failed };
}

// ── Receipts ─────────────────────────────────────────────
function listReceipts({ brand, invoice_id }) {
  return repo.listReceipts({ brand, invoice_id });
}
/**
 * The currency the customer paid the invoice's order in (USD order paid in
 * dollars → the dollars received), so the receipt says what they parted with.
 * Null for Naira, mixed-currency or order-less invoices — and never throws: a
 * receipt without the dollar figure beats no receipt.
 */
async function paidCurrencyForOrder({ client, brand, order_id }) {
  if (!order_id) return null;
  try {
    const salesRepo = require("../sales/sales.repo");
    const payments = await salesRepo.listPayments({ client, brand, order_id });
    return paidCurrency.paidCurrencyDisplay(payments);
  } catch (err) {
    logger.warn(
      { err: err.message, brand, order_id },
      "receipt: could not read the paid currency — issuing a Naira receipt",
    );
    return null;
  }
}

/**
 * Issue a receipt record for a fully-paid invoice. Used by the automatic paths
 * (auto-invoice on order.paid + manual full payment) so the Receipts section is
 * never empty for a paid invoice and no one has to issue it by hand. Runs inside
 * the caller's transaction; idempotent guarding is the caller's responsibility.
 */
async function issueReceiptInternal({
  client,
  brand,
  invoice,
  amount_ngn,
  payment_method = "gateway",
  payment_id = null,
  user_id = null,
}) {
  const receipt_number = await repo.nextNumber({
    client,
    brand,
    type: "receipt",
  });
  const paid = await paidCurrencyForOrder({
    client,
    brand,
    order_id: invoice.order_id,
  });
  const receipt = await repo.createReceipt({
    client,
    brand,
    receipt: {
      receipt_number,
      invoice_id: invoice.invoice_id,
      payment_id,
      contact_id: invoice.contact_id,
      amount_ngn,
      payment_method,
      issued_by: user_id,
      notes: "Auto-issued on payment",
      ...(paid || {}),
    },
  });
  await A(
    brand,
    user_id,
    "invoicing.receipt.auto_issue",
    "receipt",
    receipt.receipt_id,
    { receipt_number, invoice_id: invoice.invoice_id },
    null,
  );
  events.emit("receipt.issued", {
    brand,
    receipt_id: receipt.receipt_id,
    invoice_id: invoice.invoice_id,
  });
  return receipt;
}

/**
 * Send (or resend) a receipt to the customer over email / WhatsApp. Stamps the
 * receipt's send columns and dispatches via receipt-delivery (best-effort).
 */
async function sendReceipt({ brand, user, request_id, id, input = {} }) {
  const receipt = await repo.findReceiptById({ brand, id });
  if (!receipt) throw new NotFoundError("Receipt");
  const channel = input.sent_via || "email";
  const recipient =
    channel === "whatsapp" ? receipt.contact_phone : receipt.contact_email;
  const updated = await repo.markReceiptSent({
    brand,
    id,
    channel,
    recipient,
  });
  await A(
    brand,
    user.user_id,
    "invoicing.receipt.send",
    "receipt",
    id,
    { sent_via: channel },
    request_id,
  );
  events.emit("receipt.sent", { brand, receipt_id: id });
  receiptDelivery
    .dispatchReceipt({ brand, receipt, channel })
    .catch((err) =>
      logger.warn(
        { err: err.message, receipt_id: id, brand },
        "receipt dispatch failed",
      ),
    );
  return updated;
}

/** Per-receipt send history + sent stamps (the receipt's Delivery panel). */
async function getReceiptDelivery({ brand, id }) {
  const receipt = await repo.findReceiptById({ brand, id });
  if (!receipt) throw new NotFoundError("Receipt");
  const history = await commsLog.listForReference({
    reference_type: receiptDelivery.REFERENCE_TYPE,
    reference_id: id,
  });
  return {
    receipt_id: id,
    receipt_number: receipt.receipt_number,
    sent_at: receipt.sent_at,
    // No "viewed" column on receipts — surface it from the comms log instead.
    first_viewed_at:
      history.find((h) => h.status === "opened")?.created_at || null,
    history,
  };
}

/**
 * Public, no-auth view of a receipt via its (unguessable UUID) link. The first
 * open records an `opened` comms-log row (guarded once, since receipts carry no
 * viewed column). Returns a minimal, customer-safe projection.
 *
 * Not on the HTTP surface any more (the legacy view path 301s to the receipt
 * PDF — see publicReceiptPdf); kept as the JSON projection sharing the exact
 * same open-recording.
 */
async function getReceiptPublicView({ brand, id }) {
  const receipt = await repo.findReceiptById({ brand, id });
  if (!receipt) throw new NotFoundError("Receipt");

  await recordReceiptOpened(brand, receipt);

  return {
    receipt_number: receipt.receipt_number,
    invoice_number: receipt.invoice_number,
    issued_at: receipt.issued_at,
    currency: "NGN",
    contact_name: receipt.contact_name,
    amount_ngn: receipt.amount_ngn,
    // The currency the customer paid in, when it wasn't Naira.
    paid_currency: receipt.display_currency || null,
    paid_amount: receipt.display_amount ?? null,
    payment_method: receipt.payment_method,
  };
}

/** PDF "Paid in USD  $249.99" row for a receipt settled in another currency. */
function receiptPaidIn(receipt) {
  const ccy = String(receipt.display_currency || "NGN").toUpperCase();
  if (ccy === "NGN" || receipt.display_amount === null || receipt.display_amount === undefined)
    return null;
  return {
    label: `Paid in ${ccy}`,
    value: paidCurrency.formatMoney(receipt.display_amount, ccy),
  };
}

async function issueReceipt({ brand, user, request_id, input }) {
  const receipt_number = await repo.nextNumber({ brand, type: "receipt" });
  const receipt = await repo.createReceipt({
    brand,
    receipt: { ...input, receipt_number, issued_by: user.user_id },
  });
  await A(
    brand,
    user.user_id,
    "invoicing.receipt.issue",
    "receipt",
    receipt.receipt_id,
    { receipt_number },
    request_id,
  );
  return receipt;
}

/**
 * Render an invoice to PDF and persist it via the Documents gateway (§6.5 /
 * 4.2). Returns the stored document (document_id + url). Read-permission gated
 * by the route; degrades to a 503 if PDF rendering is disabled.
 */
async function invoicePdf({ brand, user, id }) {
  const stored = await _renderInvoicePdf({ brand, user, id });
  if (!stored) throw new NotFoundError("Invoice");
  return stored;
}

// ── Delivery tracking ────────────────────────────────────────
/**
 * "Was it sent, did it land, did she open it?" for one invoice: the send stamps
 * (sent_at / sent_via / first_viewed_at) plus the per-document comms history.
 */
async function getDelivery({ brand, id }) {
  const inv = await repo.findById({ brand, id });
  if (!inv) throw new NotFoundError("Invoice");
  const history = await commsLog.listForReference({
    reference_type: delivery.REFERENCE_TYPE,
    reference_id: id,
  });
  return {
    invoice_id: id,
    invoice_number: inv.invoice_number,
    status: inv.status,
    sent_at: inv.sent_at,
    sent_via: inv.sent_via,
    first_viewed_at: inv.first_viewed_at,
    history,
  };
}

/**
 * Stamp "she opened it" exactly once: first_viewed_at on the invoice plus a
 * single `opened` comms-log row. Shared by BOTH public surfaces (the JSON view
 * and the PDF document route) so whichever link the customer taps produces the
 * same honest signal. The stamp is idempotent (IS NULL guard); the log write
 * is fire-and-forget so a comms hiccup never blocks the document.
 */
async function recordInvoiceFirstView(brand, inv) {
  const firstView = await repo.markFirstViewed({ brand, id: inv.invoice_id });
  if (!firstView) return;
  commsLog
    .record({
      business: brand,
      contact_id: inv.contact_id,
      channel: inv.sent_via === "whatsapp" ? "whatsapp" : "email",
      event_key: "invoice.opened",
      recipient: inv.contact_email || inv.contact_phone || null,
      subject: `Invoice ${inv.invoice_number || ""} opened`,
      status: "opened",
      reference_type: delivery.REFERENCE_TYPE,
      reference_id: inv.invoice_id,
    })
    .catch(() => {});
}

/** Receipt twin — receipts carry no viewed column, so the once-guard is the
 *  comms log itself (an existing `opened` row means already recorded). */
async function recordReceiptOpened(brand, receipt) {
  const alreadyOpened = await commsLog.hasStatus({
    reference_type: receiptDelivery.REFERENCE_TYPE,
    reference_id: receipt.receipt_id,
    status: "opened",
  });
  if (alreadyOpened) return;
  commsLog
    .record({
      business: brand,
      contact_id: receipt.contact_id,
      channel: receipt.sent_to_whatsapp ? "whatsapp" : "email",
      event_key: "receipt.opened",
      recipient: receipt.sent_to_email || receipt.sent_to_whatsapp || null,
      subject: `Receipt ${receipt.receipt_number || ""} opened`,
      status: "opened",
      reference_type: receiptDelivery.REFERENCE_TYPE,
      reference_id: receipt.receipt_id,
    })
    .catch(() => {});
}

/**
 * Public, no-auth view of an invoice via its (unguessable UUID) link. The first
 * open stamps `first_viewed_at` — the honest "customer received it" signal —
 * and records an `opened` row on the comms log exactly once. Returns a minimal,
 * customer-safe projection (no internal columns, no cost/margin fields).
 *
 * Not on the HTTP surface any more: /api/public/invoices/:brand/:id/view now
 * 301s to the PDF document route, so what a customer opens is the document
 * itself (see publicInvoicePdf below). Kept as the JSON projection of the same
 * customer-safe fields — same first-view bookkeeping, so a caller can never
 * disagree with the PDF route about what "opened" means.
 */
async function getPublicView({ brand, id }) {
  const inv = await repo.findById({ brand, id });
  if (!inv) throw new NotFoundError("Invoice");

  await recordInvoiceFirstView(brand, inv);

  return {
    invoice_number: inv.invoice_number,
    status: inv.status,
    issue_date: inv.issue_date,
    due_date: inv.due_date,
    currency: "NGN",
    contact_name: inv.contact_name,
    subtotal_ngn: inv.subtotal_ngn,
    discount_amount_ngn: inv.discount_amount_ngn,
    shipping_fee_ngn: inv.shipping_fee_ngn,
    tax_amount_ngn: inv.tax_amount_ngn,
    total_ngn: inv.total_ngn,
    amount_paid_ngn: inv.amount_paid_ngn,
    balance_due_ngn: inv.balance_due_ngn,
    lines: (inv.lines || []).map((l) => ({
      description: l.description,
      quantity: l.quantity,
      unit_price_ngn: l.unit_price_ngn,
      line_total_ngn: l.line_total_ngn,
    })),
  };
}

/**
 * The bytes the customer-facing document link serves (canonical
 * /api/public/documents/invoice/<uuid>, short alias /i/<uuid>): the invoice's
 * branded PDF. Resolution order:
 *   1. an already-archived copy in Documents (the send flow archives on
 *      dispatch) — instant, zero re-render, and the SAME file the customer
 *      would get re-opened tomorrow;
 *   2. a first-open render (the rare path — only when the archive step
 *      never ran, e.g. an invoice issued without a send).
 *
 * The first-view stamp happens BEFORE the bytes go out: a customer who
 * opened the link and got a network error on the download must NOT lose
 * their "opened" signal. Brand is resolved from the row — the link carries
 * no brand segment (unguessable UUID is the credential).
 */
async function publicInvoicePdf({ id }) {
  const hit = await repo.findInvoiceByIdAnyBrand(id);
  if (!hit) throw new NotFoundError("Invoice");
  const { brand, invoice } = hit;

  await recordInvoiceFirstView(brand, invoice);

  const doc = await ensureInvoiceDocument({ brand, id });
  const storage = require("../../services/storage.service");
  return {
    buffer: await storage.get(doc.file_path),
    filename: `Invoice ${invoice.invoice_number || id}.pdf`,
  };
}

const ANY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "What is this bare /<uuid> link?" — the SPA's stray-link page asks before
 * it shows anything (GET /api/public/documents/resolve/:id).
 *
 * A bare `https://hub…/<uuid>` reaches a customer two ways:
 *   - an invoice/receipt id pasted onto the hub root (legit — send them to
 *     the canonical document), or
 *   - the tail of a `blob:https://hub…/<uuid>` address copied out of a
 *     staff phone's PDF viewer. That uuid is minted by the staff member's
 *     browser and means nothing anywhere else — there is no document to
 *     find, and the honest answer is "ask them to resend it", never the
 *     staff sign-in page.
 *
 * Returns { kind: "invoice" | "receipt", url } or { kind: null }. Never
 * stamps a view (the document route does that when the customer actually
 * opens it) and discloses nothing the document routes don't already: an
 * unknown or malformed id is simply { kind: null }. Malformed ids never
 * reach the database (a non-uuid would be a pg cast error).
 */
async function resolvePublicLink({ id }) {
  const safe = String(id || "");
  if (!ANY_UUID_RE.test(safe)) return { kind: null };
  if (await repo.findInvoiceByIdAnyBrand(safe))
    return { kind: "invoice", url: `/api/public/documents/invoice/${safe}` };
  if (await repo.findReceiptByIdAnyBrand(safe))
    return { kind: "receipt", url: `/api/public/documents/receipt/${safe}` };
  return { kind: null };
}

/**
 * The archived PDF document row for an invoice, rendering + archiving it on
 * first use. ONE resolver, used by the public document route and by the
 * messaging "share as PDF" action, so both always attach the same document.
 *
 * Never stamps first_view — this runs when STAFF touch the document (share,
 * download); only a customer open counts as a view.
 */
async function ensureInvoiceDocument({ brand, id }) {
  // Lazy requires: documents.service requires pdf.service and the repo layer
  // in ways that would cycle at module-load time if imported up top.
  const documents = require("../../shared/documents/documents.service");
  const archived =
    (await documents.listForReference({
      brand,
      reference_type: "invoice",
      reference_id: id,
    })) || [];
  const doc =
    archived.find((d) => d.document_type === "invoice") || archived[0];
  if (doc && doc.file_path) return doc;

  const rendered = await _renderInvoicePdf({ brand, user: null, id });
  if (!rendered) throw new NotFoundError("Invoice");
  return rendered;
}

/**
 * The bytes `/r/<uuid>` serves: the branded receipt PDF. Receipts are
 * usually born from a paid ORDER, whose receipt PDF the order.paid
 * subscriber archives under the order reference — serve that when present
 * so the customer sees the exact archived document. Receipts with no order
 * (manual invoices) render from the invoice + receipt rows on first open and
 * are archived under the receipt reference for subsequent opens.
 */
async function publicReceiptPdf({ id }) {
  const hit = await repo.findReceiptByIdAnyBrand(id);
  if (!hit) throw new NotFoundError("Receipt");
  const { brand, receipt } = hit;

  await recordReceiptOpened(brand, receipt);

  const documents = require("../../shared/documents/documents.service");
  const storage = require("../../services/storage.service");

  const pick = (rows) =>
    (rows || []).find((d) => d.document_type === "receipt") || (rows || [])[0];

  // 1. Archived under the receipt itself (manual-invoice receipts, or a
  //    re-rendered public copy).
  let doc = pick(
    await documents.listForReference({
      brand,
      reference_type: "receipt",
      reference_id: id,
    }),
  );

  // 2. Otherwise, the order's archived receipt (order.paid subscriber) — but
  //    ONLY when this receipt settles the whole invoice in one go. The order
  //    receipt is the order's FINAL "paid in full" document; a partial or
  //    manual receipt must not masquerade as it. (receipts carry no
  //    order_id column — the order is reached via the invoice.)
  const invoice = receipt.invoice_id
    ? await repo.findById({ brand, id: receipt.invoice_id })
    : null;
  const settlesInFull =
    invoice &&
    invoice.order_id &&
    Math.abs(Number(receipt.amount_ngn) - Number(invoice.total_ngn)) < 0.005;
  if (!doc && settlesInFull) {
    doc = pick(
      await documents.listForReference({
        brand,
        reference_type: "sales_order",
        reference_id: invoice.order_id,
      }),
    );
  }

  let buffer;
  if (doc && doc.file_path) {
    buffer = await storage.get(doc.file_path);
  } else {
    // First open: render. A full-settlement order receipt reuses the sales
    // module's canonical order receipt (documents.store is idempotent by
    // content hash, so this returns the archived file when it exists — no
    // duplicate document). Everything else builds from the receipt row.
    if (settlesInFull) {
      // Lazy: sales.service imports half the app — a top-level require from
      // here would cycle.
      const sales = require("../sales/sales.service");
      const rendered = await sales.receiptPdf({
        brand,
        user: null,
        id: invoice.order_id,
      });
      buffer = await storage.get(rendered.file_path);
    } else {
      const [tokens, copy] = await Promise.all([
        emailRender.resolveBrandTokens(brand),
        docCopy.resolveCopy(brand),
      ]);
      const brandObj = brandDocs.brandFromTokens(tokens);
      const docForRender = {
        kind: "RECEIPT",
        watermark: "Paid",
        watermark_tone: "paid",
        from: {
          name: brandObj.brand_legal_name || brandObj.brand_name,
          address: brandObj.brand_address,
          phone: brandObj.brand_phone,
          email: brandObj.support_email,
        },
        bill_to: {
          name: receipt.contact_name || (invoice && invoice.contact_name) || "",
          phone: receipt.contact_phone || null,
          email: receipt.contact_email || null,
        },
        meta: [
          [
            invoice && invoice.order_number ? "Order #" : "Invoice #",
            (invoice && (invoice.order_number || invoice.invoice_number)) ||
              "—",
          ],
          ["Receipt #", receipt.receipt_number || "—"],
          ["Paid on", formatDate(receipt.issued_at)],
          ["Method", String(receipt.payment_method || "—").replace(/_/g, " ")],
        ],
        lines: ((invoice && invoice.lines) || []).map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unit_price_ngn: l.unit_price_ngn,
          line_total_ngn: l.line_total_ngn,
        })),
        subtotal_ngn: invoice ? invoice.subtotal_ngn : receipt.amount_ngn,
        discount_amount_ngn: invoice ? invoice.discount_amount_ngn : "0",
        shipping_fee_ngn: invoice ? invoice.shipping_fee_ngn : "0",
        tax_amount_ngn: invoice ? invoice.tax_amount_ngn : "0",
        total_ngn: receipt.amount_ngn,
        paid_in: receiptPaidIn(receipt),
        notes_label: copy ? copy.note_label : "Note",
        notes: copy ? docCopy.fillTokens(copy.note || "", {}) : "",
        thanks: copy ? docCopy.fillTokens(copy.message || "", {}) : "",
      };
      const html = brandDocs.receiptHtml(brandObj, docForRender);
      const rendered = await pdf.renderAndStore({
        brand,
        user_id: null,
        html,
        title: `Receipt ${receipt.receipt_number || id}`,
        document_type: "receipt",
        reference_type: "receipt",
        reference_id: id,
        pdfOptions: brandDocs.PDF_OPTIONS,
      });
      buffer = await storage.get(rendered.file_path);
    }
  }
  return {
    buffer,
    filename: `Receipt ${receipt.receipt_number || id}.pdf`,
  };
}

// ── Document settings (Invoicing → Settings tab) ─────────────
// Editable copy for invoice/receipt PDFs + their mail, per brand. Reads return
// the curated defaults merged with the brand's overrides so the editor always
// shows the effective wording; writes persist only the overridden fields.
async function getDocumentSettings({ brand }) {
  const [effective, overrides] = await Promise.all([
    docCopy.resolveCopy(brand),
    docCopy.getStored(brand),
  ]);
  return { effective, overrides, defaults: docCopy.DEFAULTS };
}

async function updateDocumentSettings({ brand, user, request_id, input }) {
  const overrides = await docCopy.saveCopy({
    brand,
    patch: input,
    user_id: user ? user.user_id : null,
  });
  await A(
    brand,
    user ? user.user_id : null,
    "invoicing.document_settings.update",
    "document_settings",
    brand,
    { fields: Object.keys(input || {}) },
    request_id,
  );
  events.emit("document_settings.updated", { brand });
  return { effective: docCopy.deepMerge(docCopy.DEFAULTS, overrides), overrides };
}

module.exports = {
  buildInvoiceAccrualLines,
  createFromOrder,
  createDraftFromOrder,
  resyncFromOrder,
  createManual,
  listInvoices,
  getById,
  findByOrderId,
  send,
  recordPayment,
  listPaymentProofs,
  attachPaymentProof,
  downloadPaymentProof,
  removePaymentProof,
  voidInvoice,
  listCreditNotes,
  getCreditNote,
  createCreditNote,
  issueCreditNote,
  listReceipts,
  issueReceipt,
  sendReceipt,
  getReceiptDelivery,
  getReceiptPublicView,
  scheduleRemindersForInvoice,
  listReminders,
  cancelReminder,
  sendDueReminders,
  invoicePdf,
  ensureInvoiceDocument,
  publicInvoicePdf,
  publicReceiptPdf,
  resolvePublicLink,
  getDelivery,
  getPublicView,
  getDocumentSettings,
  updateDocumentSettings,
};
