"use strict";

/**
 * Cancelling an order puts back on the shelf every unit it took (owner
 * directive, Nov 2026: "return stock automatically when a refund cancels the
 * order — ALWAYS — if not it makes the stock unfaithful"). Pinned here:
 *   · stockService.returnOrderStock returns exactly what the ledger says the
 *     order still has out, per variant × location, at the cost it left at;
 *   · the return reverses COGS only when the sale's cost was booked — a
 *     part-paid order's draw is GL-excluded, so its return is physical only;
 *   · returned units are offered to waiting pre-orders (stock.received);
 *   · nothing out → nothing written.
 */

jest.mock("../../../src/config/database", () => ({
  ex: (client) => (client ? client.query.bind(client) : jest.fn()),
  query: jest.fn(),
  transaction: jest.fn(),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/modules/stock/stock.repo");
jest.mock("../../../src/modules/accounting/accounting.service", () => ({
  postEntry: jest.fn(),
}));
jest.mock("../../../src/shared/outbox/outbox", () => ({
  enqueue: jest.fn(),
  register: jest.fn(),
}));

const repo = require("../../../src/modules/stock/stock.repo");
const accounting = require("../../../src/modules/accounting/accounting.service");
const outbox = require("../../../src/shared/outbox/outbox");
const service = require("../../../src/modules/stock/stock.service");

const BRAND = "faitlynhair";
const CLIENT = { query: jest.fn().mockResolvedValue({ rows: [] }) };
let movements;

beforeEach(() => {
  jest.clearAllMocks();
  movements = [];
  repo.recordMovement.mockImplementation(async ({ input }) => {
    const m = {
      movement_id: `m${movements.length + 1}`,
      movement_number: `FLH-MOV-${movements.length + 1}`,
      ...input,
    };
    movements.push(m);
    return m;
  });
  repo.lockVariantCosting.mockResolvedValue({ qty_tracked: "5", avg_cost_ngn: "40000" });
  repo.updateVariantCosting.mockResolvedValue();
  accounting.postEntry.mockResolvedValue({ entry_id: "je" });
});

const run = (cogsBooked) =>
  service.returnOrderStock({
    client: CLIENT,
    brand: BRAND,
    order_id: "ord-1",
    user_id: "u1",
    cogsBooked,
    reason: "Order cancelled — FLH-SO-0231",
  });

test("paid order: every unit it took goes back as a 'return', reversing COGS at the cost it left at", async () => {
  repo.netSoldByOrder.mockResolvedValue([
    { variant_id: "v-wig", location_id: "loc-1", sold: 2, unit_cost_ngn: "55000.00" },
    // a rewig substitution drew a sibling variant — the ledger knows, the lines don't
    { variant_id: "v-sibling", location_id: "loc-1", sold: 1, unit_cost_ngn: "48000.00" },
  ]);
  const out = await run(true);

  expect(out).toEqual([
    { variant_id: "v-wig", location_id: "loc-1", quantity: 2 },
    { variant_id: "v-sibling", location_id: "loc-1", quantity: 1 },
  ]);
  expect(movements).toEqual([
    expect.objectContaining({
      variant_id: "v-wig",
      movement_type: "return",
      quantity: 2,
      reference_type: "sales_order",
      reference_id: "ord-1",
      unit_cost_ngn: "55000.00",
    }),
    expect.objectContaining({ variant_id: "v-sibling", movement_type: "return", quantity: 1 }),
  ]);
  // DR Inventory FG 1300 / CR COGS at 2 × 55,000 and 1 × 48,000.
  expect(accounting.postEntry).toHaveBeenCalledTimes(2);
  const first = accounting.postEntry.mock.calls[0][0].lines;
  expect(first[0]).toMatchObject({ account_code: "1300", debit_ngn: "110000.00" });
  expect(first[1]).toMatchObject({ credit_ngn: "110000.00" });
  // Back on the shelf → waiting pre-orders get first claim.
  expect(outbox.enqueue).toHaveBeenCalledWith(
    CLIENT,
    expect.objectContaining({ event_type: "stock.received" }),
  );
});

test("part-paid order: the units go back physically but the books are untouched (its cost was never booked)", async () => {
  repo.netSoldByOrder.mockResolvedValue([
    { variant_id: "v-wig", location_id: "loc-1", sold: 1, unit_cost_ngn: "55000.00" },
  ]);
  await run(false);
  expect(movements).toEqual([
    expect.objectContaining({ variant_id: "v-wig", movement_type: "return", quantity: 1 }),
  ]);
  expect(accounting.postEntry).not.toHaveBeenCalled();
  // Weighted-average costing still sees the unit come back.
  expect(repo.updateVariantCosting).toHaveBeenCalled();
});

test("nothing still out (never drawn, or already returned) → nothing written", async () => {
  repo.netSoldByOrder.mockResolvedValue([]);
  const out = await run(true);
  expect(out).toEqual([]);
  expect(repo.recordMovement).not.toHaveBeenCalled();
  expect(accounting.postEntry).not.toHaveBeenCalled();
});

test("cogsBooked must be exactly true to touch the books", async () => {
  repo.netSoldByOrder.mockResolvedValue([
    { variant_id: "v-wig", location_id: "loc-1", sold: 1, unit_cost_ngn: "55000.00" },
  ]);
  await run(undefined);
  expect(accounting.postEntry).not.toHaveBeenCalled();
});

// Owner rule: rewig is always tried before an item is confirmed unavailable.
// A released hold frees sellable units without raising on-hand — they may be
// exactly what a waiting pre-order, or one a size away, needs — so they are
// offered to the waiting queue like a receipt.
test("a released hold is offered to waiting pre-orders (stock.received)", async () => {
  repo.outstandingReservationForOrder.mockResolvedValue(1); // the order holds one
  await service.releaseOrderReservation({
    client: CLIENT,
    brand: BRAND,
    variant_id: "v-wig",
    location_id: "loc-1",
    quantity: 1,
    reference_id: "ord-9",
    user_id: "u1",
    reason: "order cancelled",
  });
  expect(movements).toEqual([
    expect.objectContaining({ movement_type: "release_reserve", variant_id: "v-wig", quantity: 1 }),
  ]);
  expect(outbox.enqueue).toHaveBeenCalledWith(
    CLIENT,
    expect.objectContaining({
      event_type: "stock.received",
      payload: expect.objectContaining({ variant_id: "v-wig", movement_type: "release_reserve" }),
      dedup_key: "stock.received:m1",
    }),
  );
});

test("an order holding nothing releases nothing and offers nothing", async () => {
  repo.outstandingReservationForOrder.mockResolvedValue(0);
  await service.releaseOrderReservation({
    client: CLIENT, brand: BRAND, variant_id: "v-wig", location_id: "loc-1",
    quantity: 1, reference_id: "ord-9", user_id: "u1",
  });
  expect(movements).toEqual([]);
  expect(outbox.enqueue).not.toHaveBeenCalled();
});
