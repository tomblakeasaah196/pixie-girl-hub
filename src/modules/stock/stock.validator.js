/**
 * Stock (V2.2 §6.9) — Zod validators.
 */

"use strict";

const { z } = require("zod");

const locationCreate = z
  .object({
    location_code: z.string().min(1).max(40),
    display_name: z.string().min(1).max(160),
    location_type: z.enum([
      "warehouse",
      "showroom",
      "partner_consignment",
      "in_transit",
      "production",
      "reserved_holding",
      "amazon_fba",
      "salon",
      "retail_counter",
    ]),
    address: z.string().max(400).optional(),
    city: z.string().max(120).optional(),
    state: z.string().max(120).optional(),
    country: z.string().max(120).optional(),
    latitude: z.coerce.number().optional(),
    longitude: z.coerce.number().optional(),
    available_for_storefront: z.boolean().optional(),
    available_for_pos: z.boolean().optional(),
    is_active: z.boolean().optional(),
    is_default: z.boolean().optional(),
  })
  .strict();

const movementTypes = [
  "receive",
  "sale",
  "return",
  "transfer_out",
  "transfer_in",
  "adjustment_in",
  "adjustment_out",
  "reserve",
  "release_reserve",
  "production_in",
  "production_out",
  "consignment_out",
  "consignment_return",
  "damage",
  "sample",
  "theft_writeoff",
];

const movementCreate = z
  .object({
    variant_id: z.string().uuid(),
    location_id: z.string().uuid(),
    quantity: z.coerce
      .number()
      .int()
      .refine((n) => n !== 0, "quantity cannot be 0"),
    movement_type: z.enum(movementTypes),
    sales_channel: z.string().max(40).optional(),
    reference_type: z.string().max(40).optional(),
    reference_id: z.string().uuid().optional(),
    unit_cost_ngn: z.coerce.number().nonnegative().optional(),
    counterparty_type: z.string().max(40).optional(),
    counterparty_id: z.string().uuid().optional(),
    notes: z.string().max(2000).optional(),
  })
  .strict();

const adjustmentCreate = z
  .object({
    location_id: z.string().uuid(),
    adjustment_type: z.enum([
      "count",
      "damage",
      "theft",
      "found",
      "quality_reject",
      "sample",
      "other",
    ]),
    reason: z.string().min(1).max(500),
    evidence_document_id: z.string().uuid().optional(),
    approval_required_above_units: z.coerce.number().int().min(0).optional(),
    lines: z
      .array(
        z
          .object({
            variant_id: z.string().uuid(),
            system_count: z.coerce.number().int(),
            physical_count: z.coerce.number().int(),
            unit_cost_ngn: z.coerce.number().nonnegative().optional(),
            notes: z.string().max(500).optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const transferCreate = z
  .object({
    from_location_id: z.string().uuid(),
    to_location_id: z.string().uuid(),
    reason: z.string().max(500).optional(),
    carrier_name: z.string().max(160).optional(),
    tracking_reference: z.string().max(160).optional(),
    lines: z
      .array(
        z
          .object({
            variant_id: z.string().uuid(),
            qty_dispatched: z.coerce.number().int().positive(),
            notes: z.string().max(500).optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .refine((v) => v.from_location_id !== v.to_location_id, {
    message: "from and to locations must differ",
    path: ["to_location_id"],
  });

const transferReceive = z
  .object({
    lines: z
      .array(
        z
          .object({
            line_id: z.string().uuid(),
            qty_received: z.coerce.number().int().min(0),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

const shipmentCreate = z
  .object({
    origin_country: z.string().max(120).optional(),
    origin_port: z.string().max(120).optional(),
    carrier_name: z.string().max(160).optional(),
    tracking_reference: z.string().max(160).optional(),
    shipping_method: z
      .enum(["air", "sea", "land", "courier", "hand_carry"])
      .optional(),
    destination_location_id: z.string().uuid().optional(),
    total_factory_cost_ngn: z.coerce.number().nonnegative().optional(),
    total_freight_ngn: z.coerce.number().nonnegative().optional(),
    total_customs_ngn: z.coerce.number().nonnegative().optional(),
    total_other_ngn: z.coerce.number().nonnegative().optional(),
    lines: z
      .array(
        z
          .object({
            variant_id: z.string().uuid(),
            po_line_id: z.string().uuid().optional(),
            qty_expected: z.coerce.number().int().positive(),
            unit_cost: z.coerce.number().nonnegative().optional(),
            unit_cost_currency: z.string().max(4).optional(),
            unit_cost_ngn: z.coerce.number().nonnegative().optional(),
            fx_rate_used: z.coerce.number().optional(),
            unit_weight_g: z.coerce.number().int().optional(),
            notes: z.string().max(500).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

// Goods Reception: base product_id still resolves to its default variant;
// Care & Accessories MUST name an exact variant_id and positive operational
// unit cost. True confidential cost stays separately in the Cost Vault.
// received_at is a calendar date, receiver editable on the register.
const goodsReceiptCreate = z
  .object({
    destination_location_id: z.string().uuid(),
    received_at: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "received_at must be YYYY-MM-DD")
      .optional(),
    received_by_name: z.string().max(160).optional(),
    notes: z.string().max(2000).optional(),
    // Set when this delivery is against a purchase order. The receipt then
    // books itself back: the PO's outstanding quantities come down and its
    // status follows (partially_received / received), so one warehouse action
    // keeps stock and the order in step.
    purchase_order_id: z.string().uuid().optional(),
    lines: z
      .array(
        z
          .object({
            product_id: z.string().uuid().optional(),
            variant_id: z.string().uuid().optional(),
            quantity: z.coerce.number().int().positive(),
            unit_cost_ngn: z.coerce.number().positive().optional(),
            // Which PO line this quantity satisfies. Per line, because one
            // delivery can close some lines and leave others outstanding.
            po_line_id: z.string().uuid().optional(),
          })
          .strict()
          .refine((l) => Boolean(l.product_id) !== Boolean(l.variant_id), {
            message: "Provide a base product_id OR an exact SKU variant_id",
          }),
      )
      .min(1),
  })
  .strict();

const shipmentStatus = z
  .object({
    status: z.enum([
      "in_production",
      "quality_check",
      "ready_to_ship",
      "in_transit",
      "arrived_lagos",
      "cleared_customs",
      "received",
      "cancelled",
    ]),
  })
  .strict();

const shipmentReceive = z
  .object({
    location_id: z.string().uuid().optional(),
    lines: z
      .array(
        z
          .object({
            line_id: z.string().uuid(),
            qty_received: z.coerce.number().int().min(0),
            qty_rejected: z.coerce.number().int().min(0).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

const mw = (s) => (req, _res, next) => {
  req.body = s.parse(req.body ?? {});
  next();
};

// Count import (Stock → Adjustments → Import Count). The client parses the
// workbook and posts plain rows; the sheet's own headers are already resolved
// to these fields, so anything unrecognised is rejected here rather than
// silently ignored downstream. `units` is nullable on purpose — null is a
// BLANK cell, which is not the same as a counted zero.
// SKU-exact PXG Care count. Never reuse the hair-axis matcher and never let a
// client override the family/brand; the route and service hard-code retail.
const careCountImport = z.object({
  location_id: z.string().uuid(),
  blank: z.enum(["skip", "zero"]).default("skip"),
  unlisted: z.enum(["skip", "zero"]).default("skip"),
  reason: z.string().max(300).optional(),
  commit: z.boolean().default(false),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    .min(1).max(5000),
}).strict();

const countImport = z
  .object({
    location_id: z.string().uuid().optional(),
    blank: z.enum(["skip", "zero"]).default("zero"),
    unlisted: z.enum(["skip", "zero"]).default("zero"),
    reason: z.string().max(300).optional(),
    commit: z.boolean().default(false),
    allow_unmatched: z.boolean().default(false),
    rows: z
      .array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
      .min(1)
      .max(5000),
  })
  .strict();

// CEO Override (Stock → Overview): one base product, one direction, a whole
// number of units. location_id omitted → the default stock location.
const ceoOverride = z
  .object({
    direction: z.enum(["add", "deduct"]),
    product_id: z.string().uuid(),
    quantity: z.coerce.number().int().min(1).max(100000),
    location_id: z.string().uuid().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

module.exports = {
  validateLocationCreate: mw(locationCreate),
  validateLocationUpdate: mw(locationCreate.partial()),
  validateMovementCreate: mw(movementCreate),
  validateAdjustmentCreate: mw(adjustmentCreate),
  validateTransferCreate: mw(transferCreate),
  validateTransferReceive: mw(transferReceive),
  validateShipmentCreate: mw(shipmentCreate),
  validateGoodsReceiptCreate: mw(goodsReceiptCreate),
  validateCountImport: mw(countImport),
  validateCareCountImport: mw(careCountImport),
  validateCeoOverride: mw(ceoOverride),
  validateShipmentStatus: mw(shipmentStatus),
  validateShipmentReceive: mw(shipmentReceive),
  locationCreate,
  movementCreate,
};
