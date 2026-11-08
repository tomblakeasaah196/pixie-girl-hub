/**
 * Temporary discount (Catalogue → Styled tab) — HTTP controllers.
 * Thin: req/res only. All rules live in the service.
 */

"use strict";

const service = require("./temporary-discount.service");

const base = (req) => ({
  brand: req.brand,
  user: req.user,
  request_id: req.request_id,
});

async function status(req, res) {
  res.json({ data: await service.getStatus({ brand: req.brand }) });
}

async function preview(req, res) {
  res.json({
    data: await service.preview({
      brand: req.brand,
      discount_type: req.body.discount_type,
      value: req.body.value,
      rounding: req.body.rounding,
      styled_ids: req.body.styled_ids ?? null,
    }),
  });
}

async function apply(req, res) {
  res.json({
    data: await service.apply({
      ...base(req),
      discount_type: req.body.discount_type,
      value: req.body.value,
      rounding: req.body.rounding,
      styled_ids: req.body.styled_ids ?? null,
      period_start: req.body.period_start,
      period_end: req.body.period_end,
      confirm: req.body.confirm,
    }),
  });
}

async function undo(req, res) {
  res.json({
    data: await service.undo({
      ...base(req),
      discount_id: req.body.discount_id ?? null,
    }),
  });
}

module.exports = { status, preview, apply, undo };
