"use strict";

/**
 * Stock → CEO Override: the CEO / COO add or deduct units of a base product in
 * one tap. Pinned here:
 *   · an add lands on the product's default variant and posts at once as a
 *     'ceo_override' adjustment (adjustment_in movement, approved + posted);
 *   · a deduct can only take AVAILABLE units (reserved stock belongs to open
 *     orders) and splits across variants, most available first;
 *   · Undo files the exact reverse, once, only for its author, only in window.
 */

jest.mock("../../../src/config/database", () => ({
  ex: (client) => (client ? client.query.bind(client) : jest.fn()),
  query: jest.fn(),
  transaction: jest.fn(),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/modules/stock/stock.repo");

const repo = require("../../../src/modules/stock/stock.repo");
const service = require("../../../src/modules/stock/stock.service");

const BRAND = "faitlynhair";
const USER = { user_id: "u-ceo", display_name: "CEO" };
const PRODUCT = { product_id: "p1", name: "Pixie Curls 12\"", product_code: "FLH079N" };
const LOC = { location_id: "loc-1", display_name: "Faitlyn Salon de Luxe" };

let movements;

beforeEach(() => {
  jest.clearAllMocks();
  movements = [];
  require("../../../src/config/database").transaction.mockImplementation((fn) =>
    fn({ query: jest.fn().mockResolvedValue({ rows: [] }) }),
  );
  repo.baseProductForOverride.mockResolvedValue(PRODUCT);
  repo.getDefaultLocation.mockResolvedValue(LOC);
  repo.getActiveLocation.mockResolvedValue(LOC);
  repo.defaultVariantForProduct.mockResolvedValue({ variant_id: "v-default" });
  repo.variantForIntake.mockResolvedValue({ variant_id: "v-default", track_stock: true, catalogue_role: "base" });
  repo.createAdjustment.mockResolvedValue({ adjustment_id: "adj-1", adjustment_number: "FLH-ADJ-0042" });
  repo.addAdjustmentLine.mockResolvedValue({});
  repo.markAdjustmentPosted.mockResolvedValue({
    adjustment_id: "adj-1",
    adjustment_number: "FLH-ADJ-0042",
    status: "posted",
    created_at: new Date().toISOString(),
  });
  repo.recordMovement.mockImplementation(async ({ input }) => {
    const m = { movement_id: `m${movements.length + 1}`, movement_number: "FLH-MOV-1", ...input };
    movements.push(m);
    return m;
  });
  repo.lockVariantCosting.mockResolvedValue({ qty_tracked: "0", avg_cost_ngn: "0" });
  repo.updateVariantCosting.mockResolvedValue();
});

const run = (input) =>
  service.ceoOverride({ brand: BRAND, user: USER, request_id: null, input: { product_id: "p1", ...input } });

describe("add", () => {
  test("posts an adjustment_in on the default variant as a ceo_override", async () => {
    repo.lockProductLevelsAtLocation.mockResolvedValue([
      { variant_id: "v-default", on_hand: 4, reserved: 1, available: 3 },
    ]);
    const res = await run({ direction: "add", quantity: 3 });

    expect(repo.createAdjustment).toHaveBeenCalledWith(
      expect.objectContaining({
        header: expect.objectContaining({ adjustment_type: "ceo_override", location_id: "loc-1" }),
      }),
    );
    expect(repo.addAdjustmentLine.mock.calls[0][0].line).toEqual(
      expect.objectContaining({ variant_id: "v-default", system_count: 4, physical_count: 7 }),
    );
    expect(movements).toHaveLength(1);
    expect(movements[0]).toEqual(
      expect.objectContaining({ movement_type: "adjustment_in", quantity: 3, reference_type: "adjustment" }),
    );
    expect(repo.markAdjustmentPosted).toHaveBeenCalledWith(
      expect.objectContaining({ id: "adj-1", approved_by: "u-ceo" }),
    );
    expect(res).toEqual(expect.objectContaining({ on_hand_before: 4, on_hand_after: 7, direction: "add" }));
  });

  test("a variant with no level row yet starts from zero", async () => {
    repo.lockProductLevelsAtLocation.mockResolvedValue([]);
    await run({ direction: "add", quantity: 2 });
    expect(repo.addAdjustmentLine.mock.calls[0][0].line).toEqual(
      expect.objectContaining({ system_count: 0, physical_count: 2 }),
    );
  });

  test("an unknown or non-base product is a 404", async () => {
    repo.baseProductForOverride.mockResolvedValue(null);
    await expect(run({ direction: "add", quantity: 1 })).rejects.toMatchObject({ http_status: 404 });
    expect(repo.createAdjustment).not.toHaveBeenCalled();
  });
});

describe("deduct", () => {
  test("splits across variants, most available first", async () => {
    repo.lockProductLevelsAtLocation.mockResolvedValue([
      { variant_id: "v-a", on_hand: 5, reserved: 0, available: 5 },
      { variant_id: "v-b", on_hand: 4, reserved: 1, available: 3 },
    ]);
    const res = await run({ direction: "deduct", quantity: 7 });
    expect(movements.map((m) => [m.variant_id, m.movement_type, m.quantity])).toEqual([
      ["v-a", "adjustment_out", -5],
      ["v-b", "adjustment_out", -2],
    ]);
    expect(res.on_hand_after).toBe(2);
  });

  test("refuses to touch reserved units", async () => {
    repo.lockProductLevelsAtLocation.mockResolvedValue([
      { variant_id: "v-a", on_hand: 4, reserved: 3, available: 1 },
    ]);
    await expect(run({ direction: "deduct", quantity: 2 })).rejects.toMatchObject({
      http_status: 409,
      code: "INSUFFICIENT_STOCK",
      user_message: expect.stringContaining("3 more reserved"),
    });
    expect(repo.createAdjustment).not.toHaveBeenCalled();
  });
});

describe("undo", () => {
  const ORIGINAL = {
    adjustment_id: "adj-1",
    adjustment_number: "FLH-ADJ-0042",
    adjustment_type: "ceo_override",
    status: "posted",
    location_id: "loc-1",
    created_by: "u-ceo",
    created_at: new Date().toISOString(),
    reverses_adjustment_id: null,
  };
  const undo = (user = USER) => service.undoCeoOverride({ brand: BRAND, user, request_id: null, id: "adj-1" });

  beforeEach(() => {
    repo.lockAdjustment.mockResolvedValue(ORIGINAL);
    repo.findReversal.mockResolvedValue(null);
    repo.listAdjustmentLines.mockResolvedValue([{ variant_id: "v-default", delta: 3 }]);
    repo.lockLevel.mockResolvedValue({ on_hand: 7, reserved: 0, available: 7 });
    repo.createAdjustment.mockResolvedValue({ adjustment_id: "adj-2", adjustment_number: "FLH-ADJ-0043" });
    repo.markAdjustmentPosted.mockResolvedValue({ adjustment_id: "adj-2", adjustment_number: "FLH-ADJ-0043" });
  });

  test("files the exact reverse, linked to the original", async () => {
    const res = await undo();
    expect(repo.createAdjustment).toHaveBeenCalledWith(
      expect.objectContaining({
        header: expect.objectContaining({ adjustment_type: "ceo_override", reverses_adjustment_id: "adj-1" }),
      }),
    );
    expect(movements[0]).toEqual(expect.objectContaining({ movement_type: "adjustment_out", quantity: -3 }));
    expect(res.reverses_adjustment_number).toBe("FLH-ADJ-0042");
  });

  test("only once", async () => {
    repo.findReversal.mockResolvedValue({ adjustment_id: "adj-2" });
    await expect(undo()).rejects.toMatchObject({ code: "ALREADY_UNDONE" });
  });

  test("only by the person who filed it", async () => {
    await expect(undo({ user_id: "u-coo" })).rejects.toMatchObject({ http_status: 403 });
  });

  test("only inside the window", async () => {
    repo.lockAdjustment.mockResolvedValue({
      ...ORIGINAL,
      created_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
    await expect(undo()).rejects.toMatchObject({ code: "UNDO_EXPIRED" });
  });

  test("not when the added units were already sold", async () => {
    repo.lockLevel.mockResolvedValue({ on_hand: 7, reserved: 6, available: 1 });
    await expect(undo()).rejects.toMatchObject({ code: "INSUFFICIENT_STOCK" });
    expect(repo.createAdjustment).not.toHaveBeenCalled();
  });

  test("never for a regular adjustment", async () => {
    repo.lockAdjustment.mockResolvedValue({ ...ORIGINAL, adjustment_type: "count" });
    await expect(undo()).rejects.toMatchObject({ http_status: 404 });
  });
});
