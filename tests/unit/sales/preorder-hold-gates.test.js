"use strict";

/**
 * Where the pre-order hold is enforced (owner directive — hard block):
 *   • Sales → order → status move to Order ready / Dispatched / Completed
 *   • Logistics → Book courier (no "book anyway" acknowledgement)
 *   • Logistics → any forward move of a parcel that hasn't left yet
 * The hold's own logic is in preorder-hold.test.js; this pins the gates.
 */

const mockHoldError = () =>
  Object.assign(new Error("held"), {
    code: "PREORDER_WAITING",
    http_status: 409,
    user_message: "Jamila Rae is still on pre-order.",
  });

jest.mock("../../../src/modules/sales/preorder-hold", () => ({
  HELD_STATUSES: ["order_ready", "dispatched", "completed"],
  preorderHold: jest.fn(async () => null),
  assertNoPreorderHold: jest.fn(async () => {}),
  releaseAfterPreorder: jest.fn(async () => false),
  publicPreorder: jest.fn(async () => null),
}));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn({ query: jest.fn(async () => ({ rows: [] })) })),
  query: jest.fn(async () => ({ rows: [] })),
  ex: () => jest.fn(async () => ({ rows: [] })),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/shared/outbox/outbox", () => ({ enqueue: jest.fn(), register: jest.fn() }));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(),
  setStatus: jest.fn(),
}));
jest.mock("../../../src/modules/logistics/logistics.repo", () => ({
  getDelivery: jest.fn(),
  setDeliveryStatus: jest.fn(),
  listDeliveryCosts: jest.fn(async () => []),
  addStateHistory: jest.fn(),
  getCourier: jest.fn(),
}));

const hold = require("../../../src/modules/sales/preorder-hold");
const salesRepo = require("../../../src/modules/sales/sales.repo");
const logisticsRepo = require("../../../src/modules/logistics/logistics.repo");
const salesService = require("../../../src/modules/sales/sales.service");
const logistics = require("../../../src/modules/logistics/logistics.service");

const USER = { user_id: "u1" };
const BRAND = "pixiegirl";

beforeEach(() => {
  jest.clearAllMocks();
  salesRepo.findById.mockResolvedValue({ order_id: "o1", status: "paid", lines: [] });
});

describe("manual status move", () => {
  test.each(["order_ready", "dispatched", "completed"])(
    "%s is refused while an item is on pre-order, and nothing is written",
    async (status) => {
      hold.assertNoPreorderHold.mockRejectedValueOnce(mockHoldError());
      await expect(
        salesService.setOrderStatus({ brand: BRAND, user: USER, request_id: "r", id: "o1", status }),
      ).rejects.toMatchObject({ code: "PREORDER_WAITING" });
      expect(hold.assertNoPreorderHold).toHaveBeenCalledWith(
        expect.objectContaining({ order_id: "o1", action: status }),
      );
      expect(salesRepo.setStatus).not.toHaveBeenCalled();
    },
  );

  test("Assigned (stylist work) is not a parcel move — the hold isn't consulted", async () => {
    salesRepo.setStatus.mockResolvedValue({ order_id: "o1", status: "assigned" });
    await salesService
      .setOrderStatus({ brand: BRAND, user: USER, request_id: "r", id: "o1", status: "assigned" })
      .catch(() => {});
    expect(hold.assertNoPreorderHold).not.toHaveBeenCalled();
  });
});

describe("Logistics", () => {
  const delivery = (extra = {}) => ({
    delivery_id: "d1",
    order_id: "o1",
    status: "queued",
    readiness: "awaiting_preorder",
    ...extra,
  });

  test("booking a courier is refused — even with 'book anyway' ticked", async () => {
    logisticsRepo.getDelivery.mockResolvedValue(delivery());
    hold.assertNoPreorderHold.mockRejectedValueOnce(mockHoldError());
    await expect(
      logistics.bookDelivery({
        brand: BRAND,
        user: USER,
        request_id: "r",
        id: "d1",
        input: { acknowledge_not_ready: true, not_ready_reason: "ship it" },
      }),
    ).rejects.toMatchObject({ code: "PREORDER_WAITING" });
    expect(logisticsRepo.setDeliveryStatus).not.toHaveBeenCalled();
  });

  test.each(["picked_up", "delivered"])(
    "a booked parcel can't be marked %s while an item is on pre-order",
    async (to_status) => {
      logisticsRepo.getDelivery.mockResolvedValue(delivery({ status: "booked" }));
      hold.assertNoPreorderHold.mockRejectedValueOnce(mockHoldError());
      await expect(
        logistics.advanceDelivery({ brand: BRAND, user: USER, request_id: "r", id: "d1", to_status }),
      ).rejects.toMatchObject({ code: "PREORDER_WAITING" });
      expect(logisticsRepo.setDeliveryStatus).not.toHaveBeenCalled();
    },
  );

  test("cancelling the delivery is still allowed", async () => {
    logisticsRepo.getDelivery.mockResolvedValue(delivery({ status: "booked" }));
    await logistics
      .advanceDelivery({ brand: BRAND, user: USER, request_id: "r", id: "d1", to_status: "cancelled" })
      .catch(() => {});
    expect(hold.assertNoPreorderHold).not.toHaveBeenCalled();
  });

  test("a parcel already on the road is not stranded", async () => {
    logisticsRepo.getDelivery.mockResolvedValue(delivery({ status: "in_transit" }));
    await logistics
      .advanceDelivery({ brand: BRAND, user: USER, request_id: "r", id: "d1", to_status: "out_for_delivery" })
      .catch(() => {});
    expect(hold.assertNoPreorderHold).not.toHaveBeenCalled();
  });

  test("other readiness bands keep their advisory 'book anyway'", async () => {
    logisticsRepo.getDelivery.mockResolvedValue(delivery({ readiness: "awaiting_studio" }));
    await expect(
      logistics.bookDelivery({ brand: BRAND, user: USER, request_id: "r", id: "d1", input: {} }),
    ).rejects.toThrow(/not ready to dispatch/);
    expect(hold.assertNoPreorderHold).not.toHaveBeenCalled();
  });
});
