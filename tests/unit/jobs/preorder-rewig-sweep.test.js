"use strict";

/**
 * Hourly pre-order + rewig safety net. Owner rule: rewig is always tried before
 * an item is confirmed unavailable — this catches what moves no stock (Rewig
 * adjacency switched on, a size family linked) by running the same reconcile
 * the deploy runs, for every brand, notifying ops of any fill.
 */

jest.mock("../../../src/config/brands", () => ({ BRANDS: ["pixiegirl", "faitlynhair"] }));
jest.mock("../../../src/modules/sales/preorder-allocation.service", () => ({
  allocateForBrand: jest.fn(async () => ({
    ok: true,
    variants_scanned: 2,
    orders_fulfilled: 0,
    units_deducted: 0,
    units_reserved: 0,
  })),
}));

const allocation = require("../../../src/modules/sales/preorder-allocation.service");
const { runPreorderRewigSweep } = require("../../../src/jobs/schedulers/preorder-rewig-sweep");

beforeEach(() => jest.clearAllMocks());

test("reconciles every brand with the deploy sweep, as an 'event' run that notifies", async () => {
  await runPreorderRewigSweep();
  expect(allocation.allocateForBrand.mock.calls.map((c) => c[0])).toEqual([
    expect.objectContaining({ brand: "pixiegirl", mode: "event", notify: true }),
    expect.objectContaining({ brand: "faitlynhair", mode: "event", notify: true }),
  ]);
});

test("one brand failing never stops the other", async () => {
  allocation.allocateForBrand.mockRejectedValueOnce(new Error("db hiccup"));
  const out = await runPreorderRewigSweep();
  expect(allocation.allocateForBrand).toHaveBeenCalledTimes(2);
  expect(out.faitlynhair).toMatchObject({ ok: true });
});
