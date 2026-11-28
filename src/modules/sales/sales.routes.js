/**
 * Sales (V2.2 §6.2) — routes. Mounted at /api/v1/sales. Permission key: sales.
 */

"use strict";

const express = require("express");
const multer = require("multer");
const c = require("./sales.controller");
const v = require("./sales.validator");
const dr = require("./delivery-review.controller");
const vSettings = require("./payment-settings.validator");
const timelineController = require("./timeline.controller");
const saleEvents = require("./sale-events.controller");
const { requirePermission } = require("../../middleware/rbac");
const paymentProofs = require("../../shared/documents/payment-proof.service");
// `order.stock_shortfall` is an in-process event and markPaid runs HERE (API
// payments + gateway webhooks), so the subscriber has to be registered in the
// web process, not only in the worker. register() is idempotent.
require("./stock-shortfall.subscribers");

const router = express.Router();
const can = (a) => requirePermission("sales", a);
// Proof-of-payment uploads (bank slip / transfer screenshot / PDF receipt).
// Memory storage — the bytes go straight to the Documents gateway, which
// hashes and archives them; nothing is ever written to a temp path.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: paymentProofs.MAX_UPLOAD_BYTES },
});

// Flexi Pay settings (D2/D16) — the Sales → Payments tab. Gated at the
// manager tier (sales.approve): the RBAC action vocabulary is a fixed
// 6-action set (schema CHECK), so a bespoke action was consciously avoided.
router.get("/payment-settings", can("view"), c.getPaymentSettings);
router.put(
  "/payment-settings",
  can("approve"),
  vSettings.validateSettingsPatch,
  c.updatePaymentSettings,
);

// Sales Report export (§6.2) — styled .xlsx for a chosen period.
// Declared before "/orders/:id" so the literal path isn't shadowed.
router.get(
  "/reports/export",
  can("export"),
  v.validateReportExport,
  c.exportReport,
);

// Pre-order history modal + on-demand backfill (Sales → Pre-orders → Fulfilled).
router.get("/preorders/history", can("view"), c.getPreorderHistory);
router.post("/preorders/backfill", can("edit"), c.runPreorderBackfill);

router.get("/orders", can("view"), c.listOrders);
router.post("/orders", can("create"), v.validateOrderCreate, c.createOrder);
// Impact-modal live state: on/off of the messages a manual move fires.
// Declared before "/orders/:id" so the literal path isn't shadowed by :id.
router.get("/orders/status-automations", can("view"), c.getStatusAutomations);
// Collections headline for the Orders list ("which active customers owe us
// money?"): live outstanding balance, its part-paid / ₦0-paid split, and the
// dead-order balances that are deliberately NOT receivables. Also declared
// before "/orders/:id".
router.get("/orders/collections-summary", can("view"), c.getCollectionsSummary);
// Sale Events: how each site-wide sale (Catalogue → Temporary discount) did —
// cards for every sale, and one sale's report (headline vs before, day by day,
// top products + bundles). Read-only, sales:view.
router.get("/sale-events", can("view"), saleEvents.list);
router.get(
  "/sale-events/:id",
  can("view"),
  (req, res, next) =>
    /^[0-9a-f-]{36}$/i.test(req.params.id)
      ? next()
      : res.status(404).json({ error: { code: "NOT_FOUND", message: "Sale not found" } }),
  saleEvents.report,
);
router.get("/orders/:id", can("view"), c.getById);
// The order's Stylist Studio job — order-scoped, gated by sales.view (NOT the
// service_jobs module's stylist own-scope), so seeing the order is enough to
// see its studio progress.
router.get("/orders/:id/service-job", can("view"), c.getOrderServiceJob);
router.post("/orders/:id/receipt", can("view"), c.receiptPdf);
// Email-only "your pre-order has arrived" notice to the customer (manual button).
router.post(
  "/orders/:id/preorder-arrival-email",
  can("edit"),
  c.notifyPreorderArrival,
);
router.patch("/orders/:id", can("edit"), v.validateOrderUpdate, c.updateOrder);

// Order timeline (F-5 / §6.23.6) — staff record + view
router.get("/orders/:id/timeline", can("view"), timelineController.list);
router.post("/orders/:id/timeline", can("edit"), timelineController.record);
// Recording a payment optionally carries its proof in the same request, so
// one tap books the money AND files the evidence (both commit together).
// multer is a no-op on a JSON body, so the existing callers are untouched.
router.post(
  "/orders/:id/payments",
  can("edit"),
  upload.single("file"),
  v.validatePaymentCreate,
  c.addPayment,
);

// Proof of payment — viewable by anyone who can view the order, attachable
// and removable with the write grants.
router.get(
  "/orders/:id/payments/:paymentId/proofs",
  can("view"),
  c.listPaymentProofs,
);
router.post(
  "/orders/:id/payments/:paymentId/proofs",
  can("edit"),
  upload.single("file"),
  c.attachPaymentProof,
);
router.get(
  "/orders/:id/payments/:paymentId/proofs/:docId/download",
  can("view"),
  c.downloadPaymentProof,
);
router.delete(
  "/orders/:id/payments/:paymentId/proofs/:docId",
  can("delete"),
  c.removePaymentProof,
);
router.post(
  "/orders/:id/payment-link",
  can("edit"),
  v.validatePaymentLink,
  c.createPaymentLink,
);
// Quick Sale "≈ $ total" before the order exists (read-only pricing).
router.post("/usd-quote", can("create"), v.validateUsdQuote, c.usdQuote);
router.post(
  "/orders/:id/cancel",
  can("edit"),
  v.validateOrderCancel,
  c.cancelOrder,
);
// Un-cancel from the Orders archive. Body { confirm: true } commits when the
// dry run reported lines that can no longer be re-held.
router.post(
  "/orders/:id/restore",
  can("edit"),
  v.validateOrderRestore,
  c.restoreOrder,
);
// Change Order (§6.2 amendments) — swap the products on an order that was
// already placed (and possibly paid), correct its quantities, its prices or
// its delivery details, and reconcile stock, the GL, the invoice, Stylist
// Studio and Logistics in one transaction. See docs/ORDER_AMENDMENTS.md.
//
// Gated at sales.edit, the same tier as Cancel: cancelling an order is the
// strictly more destructive act, so a repair must not be harder to reach than
// a write-off. The service refuses outright once the order is completed,
// cancelled, refunded or has a cancellation pending review.
router.get("/orders/:id/amendments", can("view"), c.listAmendments);
router.post(
  "/orders/:id/amendment/preview",
  can("edit"),
  v.validateOrderAmendPreview,
  c.previewAmendment,
);
router.post(
  "/orders/:id/amendment",
  can("edit"),
  v.validateOrderAmend,
  c.amendOrder,
);

// Post-hoc coupon (§6.23.2) — apply a code to an order that was already
// placed, and often already part-paid: the discount she was eligible for but
// nobody entered at checkout. The waiver is capped at the outstanding balance,
// so it can settle an order but never drive it into credit.
//
// Gated at sales.edit, the same tier as Record Payment and Change Order: the
// people who take the money at the counter are the people who discover the
// missed discount, and Change Order (which can rewrite the whole basket) is
// strictly the more powerful act. Every application is stamped with the
// operator, the code, the uncapped value and the amount actually waived.
router.post(
  "/orders/:id/coupon/preview",
  can("edit"),
  v.validateOrderCouponPreview,
  c.previewOrderCoupon,
);
router.post(
  "/orders/:id/coupon",
  can("edit"),
  v.validateOrderCouponApply,
  c.applyOrderCoupon,
);

router.post(
  "/orders/:id/status",
  can("edit"),
  v.validateOrderStatusSet,
  c.setOrderStatus,
);
router.patch(
  "/orders/:id/delivery-fee",
  can("edit"),
  v.validateSetDeliveryFee,
  c.setDeliveryFee,
);

// ── Delivery-fee review (PR 3, Care & Accessories) ─────────────────────
// The staff queue + lifecycle for a retail-containing online order whose
// delivery fee a human must calculate, agree with the customer and reconcile
// before dispatch. The plain `/delivery-fee` endpoint above is left exactly as
// it was for wig-only orders; it does NOT reconcile paid documents, so it is
// not a substitute for this flow on a retail delivery.
//
// Literals are declared before "/orders/:id" is reached, and the review
// sub-paths are under /orders/:id so they cannot be shadowed.
router.get(
  "/delivery-reviews",
  can("view"),
  v.validateDeliveryReviewQueue,
  dr.listQueue,
);
router.get("/orders/:id/delivery-review", can("view"), dr.getReview);
router.post(
  "/orders/:id/delivery-review",
  can("edit"),
  v.validateDeliveryReviewOpen,
  dr.openReview,
);
router.post(
  "/orders/:id/delivery-review/fee",
  can("edit"),
  v.validateDeliveryReviewFee,
  dr.proposeFee,
);
router.post(
  "/orders/:id/delivery-review/consent",
  can("approve"),
  v.validateDeliveryReviewConsent,
  dr.recordConsent,
);
router.post(
  "/orders/:id/delivery-review/top-up",
  can("approve"),
  v.validateDeliveryReviewTopUp,
  dr.verifyTopUp,
);
router.post(
  "/orders/:id/delivery-review/refund",
  can("approve"),
  v.validateDeliveryReviewRefund,
  dr.verifyRefund,
);
router.post(
  "/orders/:id/delivery-review/confirm",
  can("approve"),
  v.validateDeliveryReviewConfirm,
  dr.confirmFee,
);
router.post(
  "/orders/:id/delivery-review/decline-route",
  can("approve"),
  v.validateDeliveryReviewDeclineRoute,
  dr.routeDecline,
);
router.patch(
  "/orders/:id/specific-instructions",
  can("edit"),
  v.validateSpecificInstructions,
  c.setSpecificInstructions,
);

// Quotations
router.get("/quotations", can("view"), c.listQuotations);
router.post(
  "/quotations",
  can("create"),
  v.validateQuotationCreate,
  c.createQuotation,
);
router.get("/quotations/:quoId", can("view"), c.getQuotation);
router.post("/quotations/:quoId/pdf", can("view"), c.quotationPdf);
router.post(
  "/quotations/:quoId/send",
  can("edit"),
  v.validateQuotationSend,
  c.sendQuotation,
);
router.post(
  "/quotations/:quoId/accept",
  can("edit"),
  v.validateQuotationAccept,
  c.acceptQuotation,
);
// Customer-facing pay link for a quote (000090): mints the public token and
// returns the /quote/:token URL to paste into WhatsApp/email. Paying it
// converts the quote to an order at confirmation.
router.get("/quotations/:quoId/pay-link", can("view"), c.getQuotationPayLink);
router.post(
  "/quotations/:quoId/reject",
  can("edit"),
  v.validateQuotationReject,
  c.rejectQuotation,
);
router.post(
  "/quotations/:quoId/convert",
  can("create"),
  v.validateQuotationConvert,
  c.convertQuotation,
);

// Cancellation requests (§6.4 cancellation timer)
router.post(
  "/orders/:id/cancellation",
  can("edit"),
  v.validateCancellationRequest,
  c.requestCancellation,
);
router.get("/cancellations", can("view"), c.listCancellations);
router.get("/cancellations/:reqId", can("view"), c.getCancellation);
router.post(
  "/cancellations/:reqId/approve",
  can("approve"),
  v.validateCancellationReview,
  c.approveCancellation,
);
router.post(
  "/cancellations/:reqId/reject",
  can("approve"),
  v.validateCancellationReview,
  c.rejectCancellation,
);

module.exports = router;
