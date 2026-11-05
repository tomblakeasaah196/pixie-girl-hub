/**
 * Invoicing & Billing (V2.2 §6.5) — routes. Mounted at /api/v1/invoicing.
 * Permission key: invoicing.
 */

"use strict";

const express = require("express");
const multer = require("multer");
const controller = require("./invoicing.controller");
const validator = require("./invoicing.validator");
const { requirePermission } = require("../../middleware/rbac");
const paymentProofs = require("../../shared/documents/payment-proof.service");

// Side-effect: register the sales.order.paid → auto-invoice subscriber.
require("./invoicing.subscribers");

const router = express.Router();
const can = (action) => requirePermission("invoicing", action);
// Proof-of-payment uploads (bank slip / transfer screenshot / PDF receipt).
// Memory storage — the bytes go straight to the Documents gateway.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: paymentProofs.MAX_UPLOAD_BYTES },
});

// Settings tab — editable copy for invoice/receipt PDFs + their mail (per brand).
router.get("/settings", can("view"), controller.getDocumentSettings);
router.put(
  "/settings",
  can("edit"),
  validator.validateDocumentSettings,
  controller.updateDocumentSettings,
);

router.get("/invoices", can("view"), controller.listInvoices);
router.post(
  "/invoices",
  can("create"),
  validator.validateInvoiceCreate,
  controller.createInvoice,
);
router.get("/invoices/:id", can("view"), controller.getById);
router.post("/invoices/:id/pdf", can("view"), controller.invoicePdf);
router.post(
  "/invoices/:id/send",
  can("edit"),
  validator.validateInvoiceSend,
  controller.sendInvoice,
);
// Recording a payment optionally carries its proof in the same request, so
// one tap books the money AND files the evidence (both commit together).
// multer is a no-op on a JSON body, so existing callers are untouched.
router.post(
  "/invoices/:id/payments",
  can("edit"),
  upload.single("file"),
  validator.validatePaymentApply,
  controller.recordPayment,
);

// Proof of payment — viewable by anyone who can view the invoice, attachable
// and removable with the write grants.
router.get(
  "/invoices/:id/payments/:applicationId/proofs",
  can("view"),
  controller.listPaymentProofs,
);
router.post(
  "/invoices/:id/payments/:applicationId/proofs",
  can("edit"),
  upload.single("file"),
  controller.attachPaymentProof,
);
router.get(
  "/invoices/:id/payments/:applicationId/proofs/:docId/download",
  can("view"),
  controller.downloadPaymentProof,
);
router.delete(
  "/invoices/:id/payments/:applicationId/proofs/:docId",
  can("delete"),
  controller.removePaymentProof,
);
router.post("/invoices/:id/void", can("delete"), controller.voidInvoice);
router.get("/invoices/:id/receipts", can("view"), controller.listReceipts);
router.get("/invoices/:id/delivery", can("view"), controller.getDelivery);

// Refunds — money already sent back to the customer, recorded in one step.
// Recording one moves money on the books, so it takes the approve action.
router.get("/refunds", can("view"), controller.listRefunds);
router.get("/refunds/:cnId", can("view"), controller.getCreditNote);
router.get("/invoices/:id/refund-quote", can("view"), controller.getRefundQuote);
router.post(
  "/refunds",
  can("approve"),
  validator.validateRefundRecord,
  controller.recordRefund,
);

// Credit notes (legacy — kept so old documents and integrations still read;
// the admin UI records refunds instead)
router.get("/credit-notes", can("view"), controller.listCreditNotes);
router.post(
  "/credit-notes",
  can("create"),
  validator.validateCreditNoteCreate,
  controller.createCreditNote,
);
router.get("/credit-notes/:cnId", can("view"), controller.getCreditNote);
router.post(
  "/credit-notes/:cnId/issue",
  can("approve"),
  controller.issueCreditNote,
);

// Receipts
router.post(
  "/receipts",
  can("create"),
  validator.validateReceiptIssue,
  controller.issueReceipt,
);
router.post(
  "/receipts/:id/send",
  can("edit"),
  validator.validateReceiptSend,
  controller.sendReceipt,
);
router.get("/receipts/:id/delivery", can("view"), controller.getReceiptDelivery);

// Reminders (F-10)
router.get("/invoices/:id/reminders", can("view"), controller.listReminders);
router.delete(
  "/invoices/:id/reminders/:reminderId",
  can("edit"),
  controller.cancelReminder,
);

module.exports = router;
