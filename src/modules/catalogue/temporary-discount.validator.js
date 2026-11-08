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
  // Optional narrowing to specific styled products. Empty/null = every styled
  // product the catalogue rule already includes.
  styled_ids: z.array(z.string().uuid()).max(500).nullish(),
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

const previewSchema = z
  .object(baseShape)
  .strict()
  .superRefine((v, ctx) => {
    const valueIssue = checkValue(v.discount_type, v.value);
    if (valueIssue)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: valueIssue });
    const periodIssue = checkPeriod(v.period_start, v.period_end);
    if (periodIssue)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["period_end"],
        message: periodIssue,
      });
  });

const applySchema = z
  .object({
    ...baseShape,
    // Server-side confirmation gate — the apply is refused unless this is true.
    confirm: z.literal(true),
  })
  .strict()
  .superRefine((v, ctx) => {
    const valueIssue = checkValue(v.discount_type, v.value);
    if (valueIssue)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: valueIssue });
    const periodIssue = checkPeriod(v.period_start, v.period_end);
    if (periodIssue)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["period_end"],
        message: periodIssue,
      });
  });

// Undo names the discount the caller believes is live, so a stale modal can't
// silently end a newer one. Optional — omitting it just undoes whatever is live.
const undoSchema = z.object({ discount_id: z.string().uuid().optional() }).strict();

const mw = (s) => (req, _res, next) => {
  req.body = s.parse(req.body ?? {});
  next();
};

module.exports = {
  validatePreview: mw(previewSchema),
  validateApply: mw(applySchema),
  validateUndo: mw(undoSchema),
};
