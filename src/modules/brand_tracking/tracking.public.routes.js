/**
 * Public pixel boot config — GET /api/public/tracking-config?surface=website|landing
 *
 * No auth. Mounted behind the host → brand resolver, so the Storefront Website
 * (X-Brand-Context / its own host) and the Sales Landing (sales.<brand> host)
 * both resolve the right brand. Returns the Pixel ID only when that surface is
 * switched on; never any secret.
 */

"use strict";

const express = require("express");
const controller = require("./tracking.controller");

const router = express.Router();

router.get("/", controller.getPublicConfig);

module.exports = router;
