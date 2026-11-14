"use strict";

/**
 * Pre-order hold (owner directive, Nov 2026 — hard block).
 *
 * An order with an item still on pre-order may not be marked Order ready,
 * Dispatched or Completed, booked with a courier, or handed to one: each of
 * those tells the customer something about her parcel that isn't true yet.
 * When the stock arrives and the allocator covers the last waiting item, an
 * order whose Studio work is already done is released to Order ready by
 * itself (the QC pass that would have done it is behind us).
 */

const mockQuery = jest.fn();
jest.mock("../../../src/config/database", () => ({
  ex: () => mockQuery,
  transaction: jest.fn(async (fn) => fn({ __client: true })),
  query: jest.fn(),
}));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  advanceStatus: jest.fn(),
  findById: jest.fn(),
}));
jest.mock("../../../src/modules/sales/order-comms", () => ({
  orderReady: jest.fn(async () => {}),
}));
jest.mock("../../../src/modules/logistics/logistics.service", () => ({
  createForOrder: jest.fn(async () => ({ delivery_id: "del-1" })),
}));
jest.mock("../../../src/modules/service_jobs/service-jobs.repo", () => ({
  setShipmentForOrderJobs: jest.fn(async () => 1),
}));
jest.mock("../../../src/modules/sales/order-readiness", () => ({
  studioProgress: jest.fn(),
}));
jest.mock("../../../src/modules/sales/rewig-fill", () => ({
  fillWaitingLinesFromRewig: jest.fn(async () => []),
}));

const salesRepo = require("../../../src/modules/sales/sales.repo");
const orderComms = require("../../../src/modules/sales/order-comms");
const logistics = require("../../../src/modules/logistics/logistics.service");
const serviceJobsRepo = require("../../../src/modules/service_jobs/service-jobs.repo");
const orderReadiness = require("../../../src/modules/sales/order-readiness");
const hold = require("../../../src/modules/sales/preorder-hold");
const rewigFill = require("../../../src/modules/sales/rewig-fill");

const BRAND = "pixiegirl";
const waitingRow = (extra = {}) => ({
  is_preorder: true,
  preorder_ready_by: "2027-01-07",
  preorder_min_weeks: 4,
  preorder_max_weeks: 8,
  waiting: [{ product_name_snapshot: "Jamila Rae", variant_label_snapshot: "22 inch" }],
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockReset();
});

describe("preorderHold", () => {
  test("nothing waiting → null", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    expect(await hold.preorderHold({ brand: BRAND, order_id: "o1" })).toBeNull();
  });

  test("names the waiting items and the window", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [waitingRow()] });
    expect(await hold.preorderHold({ brand: BRAND, order_id: "o1" })).toEqual({
      items: ["Jamila Rae — 22 inch"],
      ready_by: "2027-01-07",
      min_weeks: 4,
      max_weeks: 8,
    });
  });
});

describe("assertNoPreorderHold — the hard block", () => {
  test("refuses with a message naming the item, its date and the automatic release", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [waitingRow()] });
    const err = await hold
      .assertNoPreorderHold({ brand: BRAND, order_id: "o1", action: "dispatched" })
      .catch((e) => e);
    expect(err.code).toBe("PREORDER_WAITING");
    expect(err.http_status).toBe(409);
    expect(err.user_message).toBe(
      "Jamila Rae — 22 inch is still on pre-order (ships by 7 Jan 2027). The order can't be marked Dispatched until it arrives — it is released automatically when the stock is received.",
    );
    expect(err.metadata.waiting_items).toEqual(["Jamila Rae — 22 inch"]);
  });

  test("passes when nothing waits", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    await expect(
      hold.assertNoPreorderHold({ brand: BRAND, order_id: "o1", action: "order_ready" }),
    ).resolves.toBeUndefined();
  });

  test("several items read as a list", () => {
    expect(hold.describeHold({ items: ["A", "B", "C"], ready_by: null })).toBe(
      "A, B and C are still on pre-order.",
    );
  });
});

describe("releaseAfterPreorder — the hold lets go when the stock arrives", () => {
  test("Studio already done → Order ready, one 'Order Ready' message, one parcel", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    orderReadiness.studioProgress.mockResolvedValue({ total: 1, done: 1, outstanding: 0, ready: true });
    salesRepo.advanceStatus.mockResolvedValue({ order_id: "o1", status: "order_ready" });
    salesRepo.findById.mockResolvedValue({ order_id: "o1", order_number: "PXG-1" });

    expect(await hold.releaseAfterPreorder({ brand: BRAND, order_id: "o1" })).toBe(true);
    expect(salesRepo.advanceStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: "o1", to: "order_ready", from: ["paid", "partially_paid", "assigned"] }),
    );
    expect(orderComms.orderReady).toHaveBeenCalledTimes(1);
    expect(logistics.createForOrder).toHaveBeenCalledTimes(1);
    expect(serviceJobsRepo.setShipmentForOrderJobs).toHaveBeenCalledWith(
      expect.objectContaining({ order_id: "o1", shipment_id: "del-1" }),
    );
  });

  test("Studio still working → left for the last QC pass", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    orderReadiness.studioProgress.mockResolvedValue({ total: 2, done: 1, outstanding: 1, ready: false });
    expect(await hold.releaseAfterPreorder({ brand: BRAND, order_id: "o1" })).toBe(false);
    expect(salesRepo.advanceStatus).not.toHaveBeenCalled();
  });

  test("a plain product order (no Studio jobs) keeps its manual path", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    orderReadiness.studioProgress.mockResolvedValue({ total: 0, done: 0, outstanding: 0, ready: false });
    expect(await hold.releaseAfterPreorder({ brand: BRAND, order_id: "o1" })).toBe(false);
    expect(orderComms.orderReady).not.toHaveBeenCalled();
  });

  test("another item is still waiting → stays held", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [waitingRow()] });
    expect(await hold.releaseAfterPreorder({ brand: BRAND, order_id: "o1" })).toBe(false);
    expect(orderReadiness.studioProgress).not.toHaveBeenCalled();
  });

  test("already past order_ready → no second message", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    orderReadiness.studioProgress.mockResolvedValue({ total: 1, done: 1, outstanding: 0, ready: true });
    salesRepo.advanceStatus.mockResolvedValue(null);
    expect(await hold.releaseAfterPreorder({ brand: BRAND, order_id: "o1" })).toBe(false);
    expect(orderComms.orderReady).not.toHaveBeenCalled();
  });

  test("never throws — the stock has already moved", async () => {
    mockQuery.mockRejectedValueOnce(new Error("db down"));
    await expect(hold.releaseAfterPreorder({ brand: BRAND, order_id: "o1" })).resolves.toBe(false);
  });
});

describe("publicPreorder — the customer's pay / tracking page", () => {
  test("item names and the window, date as YYYY-MM-DD", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [waitingRow({ preorder_ready_by: new Date(2027, 0, 7) })],
    });
    expect(await hold.publicPreorder({ brand: BRAND, order_id: "o1" })).toEqual({
      items: ["Jamila Rae — 22 inch"],
      min_weeks: 4,
      max_weeks: 8,
      ready_by: "2027-01-07",
    });
  });

  test("nothing waiting → null", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] });
    expect(await hold.publicPreorder({ brand: BRAND, order_id: "o1" })).toBeNull();
  });
});

describe("rewig is tried before the hold refuses (owner rule)", () => {
  test("an adjacent size fills the waiting item → the move is allowed", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [waitingRow()] }) // before
      .mockResolvedValueOnce({ rows: [{ is_preorder: false, waiting: [] }] }); // after the fill
    rewigFill.fillWaitingLinesFromRewig.mockResolvedValueOnce([{ line_id: "l1" }]);
    await expect(
      hold.assertNoPreorderHold({ brand: BRAND, order_id: "o1", action: "dispatched", user_id: "u1" }),
    ).resolves.toBeUndefined();
    expect(rewigFill.fillWaitingLinesFromRewig).toHaveBeenCalledWith(
      expect.objectContaining({ brand: BRAND, order_id: "o1", user_id: "u1" }),
    );
  });

  test("nothing can fill it → refused, after trying", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [waitingRow()] });
    await expect(
      hold.assertNoPreorderHold({ brand: BRAND, order_id: "o1", action: "dispatched" }),
    ).rejects.toMatchObject({ code: "PREORDER_WAITING" });
    expect(rewigFill.fillWaitingLinesFromRewig).toHaveBeenCalledTimes(1);
  });

  test("a plain read (customer page, release check) never writes", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [waitingRow()] });
    await hold.preorderHold({ brand: BRAND, order_id: "o1" });
    expect(rewigFill.fillWaitingLinesFromRewig).not.toHaveBeenCalled();
  });
});
