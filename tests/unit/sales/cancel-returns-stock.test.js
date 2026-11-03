"use strict";

/**
 * Owner directive (Nov 2026): "Return stock automatically when a refund
 * cancels the order — ALWAYS. If not it makes the stock unfaithful."
 *
 * Every way an order gets cancelled now puts its units back on the shelf in
 * the same transaction (sales.service restockCancelledOrder →
 * stockService.returnOrderStock):
 *   · Refund → "Also cancel order" (cancelOrderInTx, cogsBooked from the refund);
 *   · the order drawer's Cancel on a part-paid order (cancelOrder);
 *   · approving a customer's cancellation request (reviewCancellation).
 * And whether the return reverses COGS follows whether the cost was booked.
 */

let mockOrder;

jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(async () => mockOrder),
  setStatus: jest.fn(async ({ status }) => ({ ...mockOrder, status })),
  setCancellationReason: jest.fn(async () => ({ ...mockOrder, status: "cancelled" })),
  findCancellationById: jest.fn(),
  setCancellationStatus: jest.fn(async ({ status }) => ({ status })),
}));
jest.mock("../../../src/modules/accounting/accounting.service", () => ({
  postEntry: jest.fn(async () => ({ entry_id: "je" })),
  findEntryBySource: jest.fn(async () => null),
}));
jest.mock("../../../src/modules/accounting/accounting.repo", () => ({
  findEntryBySource: jest.fn(async () => null),
}));
jest.mock("../../../src/shared/outbox/outbox", () => ({
  enqueue: jest.fn(),
  register: jest.fn(),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn({ query: jest.fn(async () => ({ rows: [] })) })),
  query: jest.fn(async () => ({ rows: [] })),
}));
jest.mock("../../../src/modules/stock/stock.repo", () => ({
  getDefaultLocation: jest.fn(async () => ({ location_id: "loc-1" })),
}));
jest.mock("../../../src/modules/stock/stock.service", () => ({
  releaseOrderReservation: jest.fn(async () => null),
  returnOrderStock: jest.fn(async () => []),
}));

const repo = require("../../../src/modules/sales/sales.repo");
const accountingRepo = require("../../../src/modules/accounting/accounting.repo");
const stockService = require("../../../src/modules/stock/stock.service");
const service = require("../../../src/modules/sales/sales.service");

const USER = { user_id: "u1" };
const BASE = {
  order_id: "ord-1",
  order_number: "FLH-SO-0231",
  contact_id: "c1",
  total_ngn: "100000.00",
  tax_amount_ngn: "0.00",
  lines: [{ line_id: "l1", variant_id: "v-wig", quantity: 1 }],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockOrder = { ...BASE, status: "partially_paid", amount_paid_ngn: "40000.00", fully_paid_at: null };
});

test("drawer Cancel on a part-paid order: its drawn wig goes back, books untouched (cost never booked)", async () => {
  await service.cancelOrder({ brand: "faitlynhair", user: USER, request_id: "r", id: "ord-1", reason: "changed mind" });
  expect(stockService.returnOrderStock).toHaveBeenCalledWith(
    expect.objectContaining({ order_id: "ord-1", cogsBooked: false }),
  );
  // Stock goes back BEFORE the order is marked cancelled (same transaction).
  const returnedAt = stockService.returnOrderStock.mock.invocationCallOrder[0];
  const cancelledAt = repo.setStatus.mock.invocationCallOrder[0];
  expect(returnedAt).toBeLessThan(cancelledAt);
});

test("refund + cancel on a paid order: the refund's cogsBooked=true is honoured", async () => {
  mockOrder = { ...BASE, status: "paid", amount_paid_ngn: "100000.00", fully_paid_at: "2026-11-01" };
  await service.cancelOrderInTx({
    client: {},
    brand: "faitlynhair",
    user: USER,
    request_id: "r",
    order: mockOrder,
    reason: "Refunded",
    forfeitDeposits: false,
    cogsBooked: true,
  });
  expect(stockService.returnOrderStock).toHaveBeenCalledWith(
    expect.objectContaining({ cogsBooked: true }),
  );
});

test("cogsBooked is worked out when the caller doesn't say: a posted sale journal means booked", async () => {
  accountingRepo.findEntryBySource.mockResolvedValueOnce({ entry_id: "sale-je" });
  await service.cancelOrderInTx({
    client: {},
    brand: "faitlynhair",
    user: USER,
    request_id: "r",
    order: mockOrder,
    reason: "x",
  });
  expect(stockService.returnOrderStock).toHaveBeenCalledWith(
    expect.objectContaining({ cogsBooked: true }),
  );
});

test("a stock return that fails stops the cancellation (no half-cancelled order)", async () => {
  stockService.returnOrderStock.mockRejectedValueOnce(new Error("boom"));
  await expect(
    service.cancelOrder({ brand: "faitlynhair", user: USER, request_id: "r", id: "ord-1" }),
  ).rejects.toThrow("boom");
  expect(repo.setStatus).not.toHaveBeenCalled();
});

test("approving a customer's cancellation request also returns the stock", async () => {
  repo.findCancellationById.mockResolvedValue({
    request_id: "cr-1",
    order_id: "ord-1",
    status: "pending_review",
    fee_amount_ngn: "0.00",
    refund_amount_ngn: "40000.00",
  });
  await service.reviewCancellation({
    brand: "faitlynhair",
    user: USER,
    request_id: "r",
    id: "cr-1",
    decision: "approve",
  });
  expect(stockService.returnOrderStock).toHaveBeenCalledWith(
    expect.objectContaining({ order_id: "ord-1" }),
  );
  expect(repo.setStatus).toHaveBeenCalledWith(
    expect.objectContaining({ status: "cancelled" }),
  );
});
