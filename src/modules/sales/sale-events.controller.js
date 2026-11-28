/**
 * Sales → Sale Events — HTTP controllers. Thin: req/res only.
 */

"use strict";

const service = require("./sale-events.service");

const list = async (req, res) =>
  res.json({ data: await service.listEvents({ brand: req.brand }) });

const report = async (req, res) =>
  res.json({
    data: await service.getReport({ brand: req.brand, discount_id: req.params.id }),
  });

module.exports = { list, report };
