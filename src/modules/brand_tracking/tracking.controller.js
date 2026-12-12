"use strict";

const service = require("./tracking.service");
const validator = require("./tracking.validator");

const ctx = (req) => ({
  brand: req.brand,
  user: req.user,
  request_id: req.request_id,
});

async function getSettings(req, res) {
  res.json({ data: await service.getSettings({ brand: req.brand }) });
}

async function saveSettings(req, res) {
  res.json({
    data: await service.saveSettings({ ...ctx(req), input: req.body }),
  });
}

async function sendTestEvent(req, res) {
  res.json({
    data: await service.sendTestEvent({
      ...ctx(req),
      source_ip: req.ip,
      user_agent: req.headers["user-agent"],
    }),
  });
}

// Public: the pixel boot config for a surface. Short browser cache so a
// pasted ID takes effect within a minute, never longer.
async function getPublicConfig(req, res) {
  const { surface } = validator.parsePublicQuery(req.query);
  const brand = req.brand;
  if (!brand) {
    return res.status(404).json({
      error: { code: "UNKNOWN_BRAND", message: "Could not resolve the brand" },
    });
  }
  res.set("Cache-Control", "public, max-age=30");
  res.json({ data: await service.getPublicConfig({ brand, surface }) });
}

module.exports = { getSettings, saveSettings, sendTestEvent, getPublicConfig };
