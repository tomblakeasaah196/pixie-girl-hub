/**
 * Temporary discount (Catalogue → Styled tab) — HTTP controllers.
 * Thin: req/res only. All rules live in the service.
 */

"use strict";

const service = require("./temporary-discount.service");
const announce = require("./temporary-discount.announce");

const base = (req) => ({
  brand: req.brand,
  user: req.user,
  request_id: req.request_id,
});

const saleInput = (body) => ({
  discount_type: body.discount_type,
  value: body.value,
  rounding: body.rounding,
  bundle_mode: body.bundle_mode,
  bundle_discount_type: body.bundle_discount_type ?? null,
  bundle_value: body.bundle_value ?? null,
  service_mode: body.service_mode,
  service_discount_type: body.service_discount_type ?? null,
  service_value: body.service_value ?? null,
});

async function status(req, res) {
  res.json({ data: await service.getStatus({ brand: req.brand }) });
}

async function preview(req, res) {
  res.json({
    data: await service.preview({ brand: req.brand, ...saleInput(req.body) }),
  });
}

async function apply(req, res) {
  res.json({
    data: await service.apply({
      ...base(req),
      ...saleInput(req.body),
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

async function extend(req, res) {
  res.json({
    data: await service.extend({
      ...base(req),
      discount_id: req.body.discount_id ?? null,
      period_end: req.body.period_end,
    }),
  });
}

// The live sale in one line for the Hub staff banner (any signed-in staff).
async function live(req, res) {
  res.json({ data: await service.liveSummary({ brand: req.brand }) });
}

// Customer announcement email (draft → review/edit → send once).
async function announcementStatus(req, res) {
  res.json({ data: await announce.audience({ brand: req.brand, discount_id: req.params.id }) });
}

async function announcementDraft(req, res) {
  res.json({
    data: await announce.draft({ brand: req.brand, user: req.user, discount_id: req.params.id }),
  });
}

async function announcementSend(req, res) {
  res.json({
    data: await announce.send({
      ...base(req),
      discount_id: req.params.id,
      subject: req.body.subject,
      body: req.body.body,
    }),
  });
}

module.exports = {
  status,
  preview,
  apply,
  undo,
  extend,
  live,
  announcementStatus,
  announcementDraft,
  announcementSend,
};
