/**
 * Brand tracking (Storefront Studio → "Tracking & Ads") — admin routes.
 * Mounted at /api/v1/brand-tracking. Permission key: storefront_studio (the
 * same module that owns the site it affects — no new module key).
 *
 * view    → read settings (token is never returned, only has_capi_token)
 * approve → change anything that affects the LIVE site or real ad spend
 *           (pixel id, switches, consent, token) or fire a test event —
 *           the same bar as publishing a Studio page.
 */

"use strict";

const express = require("express");
const c = require("./tracking.controller");
const v = require("./tracking.validator");
const { requirePermission } = require("../../middleware/rbac");

const router = express.Router();
const can = (action) => requirePermission("storefront_studio", action);

router.get("/", can("view"), c.getSettings);
router.put("/", can("approve"), v.validateSave, c.saveSettings);
router.post("/test-event", can("approve"), c.sendTestEvent);

module.exports = router;
