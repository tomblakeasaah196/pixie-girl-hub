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
  netSoldByOrder: jest.fn(async () => []),
  getCostBasisForVariants: jest.fn(async () => new Map()),
}));
jest.mock("../../../src/modules/stock/stock.service", () => ({
  releaseOrderReservation: jest.fn(async () => null),
  returnOrderStock: jest.fn(async () => []),
}));

const repo = require("../../../src/modules/sales/sales.repo");
const accountingRepo = require("../../../src/modules/accounting/accounting.repo");
const stockService = require("../../../src/modules/stock/stock.service");
const stockRepo = require("../../../src/modules/stock/stock.repo");
const accountingService = require("../../../src/modules/accounting/accounting.service");
const { ACCOUNTS } = require("../../../src/modules/accounting/posting-map");
const { undrawnPreorderUnits } = require("../../../src/modules/sales/preorder-cost");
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

// ── A paid pre-order cancelled before its stock arrived ──────
//
// order.paid booked COGS for the pre-order line at payment, but the unit was
// never drawn — so the ledger-driven return has nothing to put back and no
// `return` movement reverses that cost. The cancellation must reverse it by
// journal, once, or COGS stays overstated for a sale that no longer exists.

const PAID_PREORDER = () => ({
  ...BASE,
  status: "paid",
  amount_paid_ngn: "100000.00",
  fully_paid_at: "2026-11-01",
  lines: [
    { line_id: "l1", variant_id: "v-jamila", quantity: 1, is_preorder: true, unit_cost_ngn: "150000.00" },
  ],
});
const reversalCalls = () =>
  accountingService.postEntry.mock.calls.filter(
    (c) => c[0].entry.idempotency_key === "cancel_preorder_cogs:ord-1",
  );
const cancelPaid = () =>
  service.cancelOrderInTx({
    client: {},
    brand: "faitlynhair",
    user: USER,
    request_id: "r",
    order: mockOrder,
    reason: "Refunded",
    forfeitDeposits: false,
    cogsBooked: true,
  });

describe("refund + cancel of a paid pre-order that is still waiting", () => {
  test("reverses the cost booked at payment: DR Inventory / CR COGS, once", async () => {
    mockOrder = PAID_PREORDER();
    await cancelPaid();

    const calls = reversalCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0][0].lines).toEqual([
      expect.objectContaining({ account_code: ACCOUNTS.INVENTORY_FG, debit_ngn: "150000.00" }),
      expect.objectContaining({ account_code: ACCOUNTS.COGS, credit_ngn: "150000.00" }),
    ]);
    // The ledger is read before the stock goes back, or every unit would look undrawn.
    expect(stockRepo.netSoldByOrder.mock.invocationCallOrder[0]).toBeLessThan(
      stockService.returnOrderStock.mock.invocationCallOrder[0],
    );
  });

  test("a pre-order the allocator already drew is reversed by its stock return, not by journal", async () => {
    mockOrder = PAID_PREORDER();
    mockOrder.lines[0].is_preorder = false;
    await cancelPaid();
    expect(stockRepo.netSoldByOrder).not.toHaveBeenCalled();
    expect(reversalCalls()).toHaveLength(0);
  });

  test("a waiting line that shows drawn units in the ledger is only reversed for the rest", async () => {
    mockOrder = PAID_PREORDER();
    mockOrder.lines[0].quantity = 2;
    stockRepo.netSoldByOrder.mockResolvedValueOnce([
      { variant_id: "v-jamila", location_id: "loc-1", sold: 1 },
    ]);
    await cancelPaid();
    expect(reversalCalls()[0][0].lines[0].debit_ngn).toBe("150000.00");
  });

  test("no captured line cost → the same weighted-average basis the sale journal used", async () => {
    mockOrder = PAID_PREORDER();
    mockOrder.lines[0].unit_cost_ngn = null;
    stockRepo.getCostBasisForVariants.mockResolvedValueOnce(new Map([["v-jamila", "120000.00"]]));
    await cancelPaid();
    expect(reversalCalls()[0][0].lines[1].credit_ngn).toBe("120000.00");
  });

  test("a part-paid pre-order's cost was never booked, so nothing is reversed", async () => {
    mockOrder = { ...PAID_PREORDER(), status: "partially_paid", amount_paid_ngn: "40000.00", fully_paid_at: null };
    await service.cancelOrder({ brand: "faitlynhair", user: USER, request_id: "r", id: "ord-1" });
    expect(stockRepo.netSoldByOrder).not.toHaveBeenCalled();
    expect(reversalCalls()).toHaveLength(0);
  });

  test("approving a cancellation request on a paid pre-order reverses it too", async () => {
    mockOrder = PAID_PREORDER();
    repo.findCancellationById.mockResolvedValue({
      request_id: "cr-1",
      order_id: "ord-1",
      status: "pending_review",
      fee_amount_ngn: "0.00",
      refund_amount_ngn: "100000.00",
    });
    await service.reviewCancellation({
      brand: "faitlynhair",
      user: USER,
      request_id: "r",
      id: "cr-1",
      decision: "approve",
    });
    expect(reversalCalls()).toHaveLength(1);
  });
});

describe("undrawnPreorderUnits", () => {
  test("bounded by the pre-order lines; drawn units come off first", () => {
    const lines = [
      { variant_id: "a", quantity: 2, is_preorder: false },
      { variant_id: "a", quantity: 1, is_preorder: true, unit_cost_ngn: "10.00" },
      { variant_id: "b", quantity: 3, is_preorder: false },
    ];
    // a: 3 on the order, 2 drawn → 1 undrawn, and that is the pre-order one.
    // b: nothing drawn, but no pre-order line → never reversed (legacy guard).
    expect(undrawnPreorderUnits({ lines, soldByVariant: new Map([["a", 2]]) })).toEqual([
      { variant_id: "a", quantity: 1, unit_cost_ngn: "10.00" },
    ]);
  });

  test("everything drawn → nothing to reverse", () => {
    expect(
      undrawnPreorderUnits({
        lines: [{ variant_id: "a", quantity: 1, is_preorder: true }],
        soldByVariant: new Map([["a", 1]]),
      }),
    ).toEqual([]);
  });
});
