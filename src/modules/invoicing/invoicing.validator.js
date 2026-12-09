/**
 * Invoicing & Billing (V2.2 §6.5) — Zod validators.
 */

"use strict";

const { z } = require("zod");
const money = z.coerce.number().nonnegative();

const invoiceLine = z
  .object({
    description: z.string().min(1).max(500),
    product_id: z.string().uuid().optional(),
    variant_id: z.string().uuid().optional(),
    sku_snapshot: z.string().max(80).optional(),
    quantity: z.coerce.number().positive(),
    unit_price_ngn: money,
    line_discount_ngn: money.optional(),
    tax_rate: z.coerce.number().min(0).max(1).optional(),
    revenue_account_code: z.string().max(20).optional(),
  })
  .strict();

const invoiceCreate = z
  .object({
    contact_id: z.string().uuid(),
    order_id: z.string().uuid().optional(),
    lines: z.array(invoiceLine).min(1),
    due_date: z.string().date(),
    issue_date: z.string().date().optional(),
    payment_terms: z.string().max(120).optional(),
    shipping_fee_ngn: money.optional(),
    wht_rate: z.coerce.number().min(0).max(1).optional(),
  })
  .strict();

const invoiceSend = z
  .object({
    sent_via: z
      .enum(["whatsapp", "email", "instagram_dm", "print", "sms"])
      .optional(),
  })
  .strict();

const receiptSend = z
  .object({
    sent_via: z
      .enum(["whatsapp", "email", "instagram_dm", "print", "sms"])
      .optional(),
  })
  .strict();

// Recording a payment from the invoice screen. An order-backed invoice routes
// the money through the sales order instead of applying it here (see
// invoicing.service.recordPayment), so it carries the same staff-recorded
// fields the order drawer collects: the bank's transaction reference and bank
// name, mandatory because Accounting reconciles them against the statement
// import (§6.6). Standalone invoices ignore them and apply directly.
const paymentApply = z
  .object({
    amount_applied_ngn: z.coerce.number().positive(),
    sales_order_payment_id: z.string().uuid().optional(),
    notes: z.string().max(500).optional(),
    manual_bank_transaction_id: z.string().trim().min(3).max(200).optional(),
    manual_bank_name: z.string().min(2).max(120).optional(),
    // Order-backed invoices route through sales.addPayment: one key per form
    // submission (a retry of the same submission is a no-op), and the
    // possible-duplicate confirmation. Multipart sends booleans as strings.
    client_idempotency_key: z.string().max(120).optional(),
    confirm_duplicate: z
      .preprocess((x) => x === true || x === "true", z.boolean())
      .optional(),
  })
  .strict();

const creditNoteLine = z
  .object({
    description: z.string().min(1).max(500),
    source_invoice_line_id: z.string().uuid().optional(),
    quantity: z.coerce.number().positive(),
    unit_price_ngn: money,
    tax_rate: z.coerce.number().min(0).max(1).optional(),
  })
  .strict();
const creditNoteCreate = z
  .object({
    invoice_id: z.string().uuid(),
    reason: z.string().min(1).max(500),
    reason_category: z
      .enum([
        "return",
        "damage",
        "price_correction",
        "customer_dispute",
        "duplicate_invoice",
        "goodwill",
        "other",
      ])
      .optional(),
    cancellation_request_id: z.string().uuid().optional(),
    lines: z.array(creditNoteLine).min(1),
  })
  .strict();

// Payments → Refund. Money that has ALREADY gone back to the customer — one
// amount, no line items (refund.service splits it across the ledger).
const refundRecord = z
  .object({
    invoice_id: z.string().uuid(),
    amount_ngn: z.coerce.number().positive().max(1e12),
    reason_category: z
      .enum([
        "overpayment",
        "order_cancelled",
        "return",
        "damage",
        "duplicate_payment",
        "wrong_amount",
        "goodwill",
        "other",
      ])
      .optional(),
    reason: z.string().max(500).optional(),
    method: z.enum([
      "bank_transfer",
      "cash",
      "paystack",
      "nomba",
      "opay",
      "stripe",
      // Pay it onto another order instead of sending it back (refund.service).
      "order_transfer",
    ]),
    reference: z.string().max(200).optional(),
    cancel_order: z.boolean().optional(),
    target_order_id: z.string().uuid().optional(),
    // Required (by the service) when the receiving order is another customer's.
    transfer_reason: z.string().trim().max(500).optional(),
    idempotency_key: z.string().min(8).max(100).optional(),
  })
  .strict();

const receiptIssue = z
  .object({
    invoice_id: z.string().uuid().optional(),
    payment_id: z.string().uuid().optional(),
    contact_id: z.string().uuid().optional(),
    amount_ngn: z.coerce.number().positive(),
    payment_method: z.string().min(1).max(40),
    notes: z.string().max(500).optional(),
  })
  .strict();

// ── Document settings (Invoicing → Settings tab) ─────────────
// Editable copy for invoice/receipt PDFs + their mail. Every field is an
// optional string so the editor can PATCH a single line; unknown keys are
// rejected (.strict) so a typo can't silently write dead config.
const copyText = z.string().max(2000);
const pdfCopy = z
  .object({
    note_label: z.string().max(60).optional(),
    note: copyText.optional(),
    // Invoice-only: the note shown once the invoice is fully paid (so a paid
    // document never asks for payment). Ignored on other document types.
    note_label_paid: z.string().max(60).optional(),
    note_paid: copyText.optional(),
    message: copyText.optional(),
  })
  .strict();
const invoiceEmailCopy = z
  .object({
    subject: z.string().max(200).optional(),
    heading: z.string().max(200).optional(),
    body: copyText.optional(),
    signoff: copyText.optional(),
  })
  .strict();
const receiptEmailCopy = z
  .object({
    intro: copyText.optional(),
    signoff: copyText.optional(),
  })
  .strict();
const documentSettings = z
  .object({
    invoice: z
      .object({ pdf: pdfCopy.optional(), email: invoiceEmailCopy.optional() })
      .strict()
      .optional(),
    receipt: z
      .object({ pdf: pdfCopy.optional(), email: receiptEmailCopy.optional() })
      .strict()
      .optional(),
    quotation: z
      .object({ pdf: pdfCopy.optional(), email: invoiceEmailCopy.optional() })
      .strict()
      .optional(),
    delivery_note: z
      .object({ pdf: pdfCopy.optional() })
      .strict()
      .optional(),
  })
  .strict();

const mw = (s) => (req, _res, next) => {
  req.body = s.parse(req.body ?? {});
  next();
};

module.exports = {
  validateInvoiceCreate: mw(invoiceCreate),
  validateInvoiceSend: mw(invoiceSend),
  validatePaymentApply: mw(paymentApply),
  validateCreditNoteCreate: mw(creditNoteCreate),
  validateRefundRecord: mw(refundRecord),
  validateReceiptIssue: mw(receiptIssue),
  validateReceiptSend: mw(receiptSend),
  validateDocumentSettings: mw(documentSettings),
  invoiceCreate,
  paymentApply,
  refundRecord,
};
