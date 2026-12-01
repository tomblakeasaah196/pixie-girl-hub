/**
 * Temporary discount — Zod validators.
 *
 * The period accepts every ISO shape the rest of the API accepts (see
 * utils/validation.flexDatetime): a zoned instant, a Lagos wall-clock time, or
 * a bare YYYY-MM-DD. A bare date means the START of that day for period_start
 * and the END of that day for period_end — so "1–30 November" includes all of
 * the 30th, which is what anyone typing those two dates means.
 */

"use strict";

const { z } = require("zod");
const { flexDatetime } = require("../../utils/validation");

const discountType = z.enum(["percentage", "amount"]);
const rounding = z.enum(["exact", "whole", "ninety_nine"]).default("exact");

/** A percentage must leave something to pay; an amount is a ₦ figure. */
function checkValue(type, value) {
  if (type === "percentage" && value >= 100) {
    return "A percentage reduction must be below 100% — use an amount reduction to zero a price.";
  }
  if (type === "amount" && value > 100_000_000) {
    return "That amount reduction is larger than any catalogue price.";
  }
  return null;
}

const baseShape = {
  discount_type: discountType,
  // ₦ amounts and percentages are both plain positive numbers; the upper bound
  // is per-type (see the refine) so 0 < value < 100 for a percentage.
  value: z.coerce.number().positive().max(100_000_000),
  rounding,
  // The bundle block (owner decision): bundles keep their normal price unless
  // told otherwise — 'same' gives each bundle the same reduction ONCE, 'own'
  // gives them their own percentage or flat ₦ amount (once per bundle).
  bundle_mode: z.enum(["none", "same", "own"]).default("none"),
  bundle_discount_type: discountType.nullish(),
  bundle_value: z.coerce.number().positive().max(100_000_000).nullish(),
  // The services block (owner, Dec 2026): services — the Service Catalogue and
  // products typed 'service' — keep their price unless told otherwise. 'same'
  // gives them the sale's reduction, 'own' their own percentage or ₦ amount.
  service_mode: z.enum(["none", "same", "own"]).default("none"),
  service_discount_type: discountType.nullish(),
  service_value: z.coerce.number().positive().max(100_000_000).nullish(),
  period_start: flexDatetime({ dateOnlyTime: "00:00:00" }),
  period_end: flexDatetime({ dateOnlyTime: "23:59:59" }),
};

/** period_end must be after period_start, and in the future. */
function checkPeriod(startIso, endIso) {
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (end <= start) return "The period must end after it starts.";
  if (end <= new Date()) return "The period has already ended — pick a future end date.";
  return null;
}

/** Shared refinements for preview + apply. */
function refineSale(v, ctx) {
  const valueIssue = checkValue(v.discount_type, v.value);
  if (valueIssue)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: valueIssue });
  if (v.bundle_mode === "own") {
    if (!v.bundle_discount_type)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundle_discount_type"],
        message: "Pick how bundles are reduced.",
      });
    if (!v.bundle_value)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundle_value"],
        message: "Enter the bundle reduction.",
      });
    else if (v.bundle_discount_type) {
      const bundleIssue = checkValue(v.bundle_discount_type, v.bundle_value);
      if (bundleIssue)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bundle_value"], message: bundleIssue });
    }
  }
  if (v.service_mode === "own") {
    if (!v.service_discount_type)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["service_discount_type"],
        message: "Pick how services are reduced.",
      });
    if (!v.service_value)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["service_value"],
        message: "Enter the services reduction.",
      });
    else if (v.service_discount_type) {
      const serviceIssue = checkValue(v.service_discount_type, v.service_value);
      if (serviceIssue)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["service_value"], message: serviceIssue });
    }
  }
  const periodIssue = checkPeriod(v.period_start, v.period_end);
  if (periodIssue)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["period_end"], message: periodIssue });
}

const previewSchema = z.object(baseShape).strict().superRefine(refineSale);

const applySchema = z
  .object({
    ...baseShape,
    // Server-side confirmation gate — the apply is refused unless this is true.
    confirm: z.literal(true),
  })
  .strict()
  .superRefine(refineSale);

// Undo names the discount the caller believes is open, so a stale modal can't
// silently end a newer one. Optional — omitting it just ends whatever is open.
const undoSchema = z.object({ discount_id: z.string().uuid().optional() }).strict();

// Move the end of the open sale (extend or shorten). A bare date = end of day.
const extendSchema = z
  .object({
    discount_id: z.string().uuid().optional(),
    period_end: flexDatetime({ dateOnlyTime: "23:59:59" }),
  })
  .strict();

// The owner's (edited) announcement email.
const announceSendSchema = z
  .object({
    subject: z.string().trim().min(3).max(150),
    body: z.string().trim().min(20).max(4000),
  })
  .strict();

const mw = (s) => (req, _res, next) => {
  req.body = s.parse(req.body ?? {});
  next();
};

module.exports = {
  validatePreview: mw(previewSchema),
  validateApply: mw(applySchema),
  validateUndo: mw(undoSchema),
  validateExtend: mw(extendSchema),
  validateAnnounceSend: mw(announceSendSchema),
  // exported for tests
  previewSchema,
  applySchema,
  extendSchema,
};
