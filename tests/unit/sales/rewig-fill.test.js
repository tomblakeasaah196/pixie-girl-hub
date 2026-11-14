"use strict";

/**
 * rewig-fill — the one way to fill an order line from a size-adjacent sibling
 * base outside placement and Change Order. Owner rule (Nov 2026): "Rewig should
 * always be tried before confirming any unavailability. ALWAYS."
 *
 * Used by the payment-time draw, the pre-order hold, the Studio's
 * "not in stock" gate and order reinstatement. The donor DECISION is the shared
 * rewig.service one; this pins what happens once a donor is found.
 */

jest.mock("../../../src/config/database", () => ({
  withSavepoint: jest.fn(async (_client, fn) => fn()),
}));
jest.mock("../../../src/modules/stock/stock.repo", () => ({
  netSoldForOrder: jest.fn(async () => 0),
  outstandingReservationForOrder: jest.fn(async () => 0),
  getDefaultLocation: jest.fn(async () => ({ location_id: "loc-1" })),
}));
jest.mock("../../../src/modules/stock/stock.service", () => ({
  deductForSale: jest.fn(async () => ({})),
  reserveForOrder: jest.fn(async () => ({})),
}));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  repointLineVariant: jest.fn(async () => ({})),
  resolvePreorderLines: jest.fn(async () => {}),
  recomputeOrderPreorderState: jest.fn(async () => ({ is_preorder: false })),
  clearShortfallForVariant: jest.fn(async () => {}),
  findById: jest.fn(),
}));
jest.mock("../../../src/modules/service_jobs/service-jobs.repo", () => ({
  repointJobsForLine: jest.fn(async () => []),
}));
jest.mock("../../../src/modules/catalogue/rewig.service", () => ({
  resolveDonorVariant: jest.fn(async () => null),
}));

const stockRepo = require("../../../src/modules/stock/stock.repo");
const stockService = require("../../../src/modules/stock/stock.service");
const salesRepo = require("../../../src/modules/sales/sales.repo");
const jobsRepo = require("../../../src/modules/service_jobs/service-jobs.repo");
const rewig = require("../../../src/modules/catalogue/rewig.service");
const { fillLineFromRewig, fillWaitingLinesFromRewig, fillModeFor } = require("../../../src/modules/sales/rewig-fill");

const BRAND = "pixiegirl";
const DONOR = { variant_id: "v-L", product_id: "p-L", product_name: "Nala Sleek L", sku: "NS-L", origin_variant_id: "v-M" };
const line = (extra = {}) => ({
  line_id: "l1", variant_id: "v-M", product_id: "p-M", quantity: 1,
  unit_cost_ngn: "150000.00", variant_label_snapshot: "Medium", is_preorder: true, ...extra,
});
const order = (status = "paid") => ({ order_id: "o1", status, sales_channel: "pos" });

beforeEach(() => jest.clearAllMocks());

test("paid order: draws the sibling at the LINE's cost, repoints line + job, stops the pre-order", async () => {
  rewig.resolveDonorVariant.mockResolvedValueOnce(DONOR);
  const l = line();
  const r = await fillLineFromRewig({ client: {}, brand: BRAND, user_id: "u1", order: order("paid"), line: l, location_id: "loc-1" });

  expect(r).toMatchObject({ line_id: "l1", from_variant_id: "v-M", to_variant_id: "v-L", mode: "deduct" });
  expect(stockService.deductForSale).toHaveBeenCalledWith(
    expect.objectContaining({ variant_id: "v-L", quantity: 1, unit_cost_ngn: "150000.00", reference_id: "o1" }),
  );
  expect(stockService.reserveForOrder).not.toHaveBeenCalled();
  expect(salesRepo.repointLineVariant).toHaveBeenCalledWith(
    expect.objectContaining({ line_id: "l1", variant_id: "v-L", note: "Rewig substitution: fulfil from Nala Sleek L (NS-L) — resize to Medium." }),
  );
  expect(jobsRepo.repointJobsForLine).toHaveBeenCalledWith(expect.objectContaining({ line_id: "l1", variant_id: "v-L" }));
  expect(salesRepo.resolvePreorderLines).toHaveBeenCalledWith(expect.objectContaining({ line_ids: ["l1"] }));
  expect(salesRepo.recomputeOrderPreorderState).toHaveBeenCalledWith(expect.objectContaining({ order_id: "o1" }));
  expect(salesRepo.clearShortfallForVariant).toHaveBeenCalledWith(expect.objectContaining({ variant_id: "v-M" }));
  expect(l).toMatchObject({ variant_id: "v-L", product_id: "p-L", is_preorder: false });
});

test("unpaid order: holds the sibling instead of drawing it", async () => {
  rewig.resolveDonorVariant.mockResolvedValueOnce(DONOR);
  const r = await fillLineFromRewig({ client: {}, brand: BRAND, order: order("pending_payment"), line: line(), location_id: "loc-1" });
  expect(r.mode).toBe("reserve");
  expect(stockService.reserveForOrder).toHaveBeenCalledWith(expect.objectContaining({ variant_id: "v-L", quantity: 1 }));
  expect(stockService.deductForSale).not.toHaveBeenCalled();
});

test("whole-line rule: a line holding/drawing some of its own size is never split", async () => {
  stockRepo.outstandingReservationForOrder.mockResolvedValueOnce(1);
  const r = await fillLineFromRewig({ client: {}, brand: BRAND, order: order(), line: line({ quantity: 2 }), location_id: "loc-1" });
  expect(r).toBeNull();
  expect(rewig.resolveDonorVariant).not.toHaveBeenCalled();
});

test("no donor allowed or in stock → null, nothing written", async () => {
  const r = await fillLineFromRewig({ client: {}, brand: BRAND, order: order(), line: line(), location_id: "loc-1" });
  expect(r).toBeNull();
  expect(salesRepo.repointLineVariant).not.toHaveBeenCalled();
});

test("the donor's draw fails → null, and the caller's line is untouched", async () => {
  rewig.resolveDonorVariant.mockResolvedValueOnce(DONOR);
  stockService.deductForSale.mockRejectedValueOnce(new Error("INSUFFICIENT_STOCK"));
  const l = line();
  expect(await fillLineFromRewig({ client: {}, brand: BRAND, order: order(), line: l, location_id: "loc-1" })).toBeNull();
  expect(l.variant_id).toBe("v-M");
});

test("a line that isn't a pre-order is filled without touching pre-order state", async () => {
  rewig.resolveDonorVariant.mockResolvedValueOnce(DONOR);
  await fillLineFromRewig({ client: {}, brand: BRAND, order: order(), line: line({ is_preorder: false }), location_id: "loc-1" });
  expect(salesRepo.resolvePreorderLines).not.toHaveBeenCalled();
});

test("fillWaitingLinesFromRewig only tries lines still waiting", async () => {
  salesRepo.findById.mockResolvedValue({
    ...order("paid"),
    lines: [line({ line_id: "waiting" }), line({ line_id: "in-hand", is_preorder: false, variant_id: "v-S" })],
  });
  rewig.resolveDonorVariant.mockResolvedValue(DONOR);
  const fills = await fillWaitingLinesFromRewig({ client: {}, brand: BRAND, order_id: "o1" });
  expect(fills.map((f) => f.line_id)).toEqual(["waiting"]);
});

test("fill mode follows the allocator's split: revenue states draw, others hold", () => {
  expect(fillModeFor({ status: "paid" })).toBe("deduct");
  expect(fillModeFor({ status: "order_ready" })).toBe("deduct");
  expect(fillModeFor({ status: "partially_paid" })).toBe("reserve");
  expect(fillModeFor({ status: "pending_payment" })).toBe("reserve");
});
