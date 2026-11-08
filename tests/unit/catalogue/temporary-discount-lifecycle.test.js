"use strict";

/**
 * Temporary discount — lifecycle: apply, revert at period end, undo early.
 *
 * The promise to the owner is "it puts the prices back by itself". These tests
 * pin the three things that make that safe to believe:
 *
 *   1. Apply snapshots BEFORE it writes, and records the run in one transaction.
 *   2. Reverting restores the SNAPSHOT — it never recomputes from a rate, so a
 *      hand-edited price survives a sale.
 *   3. The cron, a lazy read-path revert and a manual Undo can race, and the
 *      prices are still restored exactly once (the status='active' claim).
 */

const mockApplied = [];
const mockRestored = [];
const mockClosed = [];

let mockActiveRow = null;
let mockDueRows = [];
let mockClaimSucceeds = true;

jest.mock("../../../src/config/database", () => {
  const client = { query: jest.fn() };
  return {
    ex: jest.fn(() => async () => ({ rows: [] })),
    query: jest.fn(async () => ({ rows: [] })),
    transaction: jest.fn(async (fn) => fn(client)),
  };
});

jest.mock("../../../src/modules/catalogue/catalogue.events", () => ({
  emit: jest.fn(),
}));

jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));

jest.mock("../../../src/modules/catalogue/temporary-discount.repo", () => ({
  TABLES: [],
  activeRun: jest.fn(async () => mockActiveRow),
  dueRuns: jest.fn(async () => mockDueRows),
  configuredFx: jest.fn(async () => 1650),
  applyAll: jest.fn(async ({ type, value }) => {
    mockApplied.push({ type, value });
    return {
      snapshot: [{ key: "styled", table: "styled_products", rows: [] }],
      counts: { styled: 2, total: 2 },
      rows_changed: 2,
    };
  }),
  insertRun: jest.fn(async (args) => {
    mockActiveRow = {
      discount_id: args.discount_id || "disc-1",
      discount_type: args.type,
      value: args.value,
      rounding: args.rounding,
      fx_rate: args.fx,
      styled_ids: args.styledIds,
      period_start: args.period_start,
      period_end: args.period_end,
      rows_changed: args.rows_changed,
      snapshot: args.snapshot,
      counts: args.counts,
      status: "active",
      applied_at: "2026-11-08T10:00:00Z",
    };
    return { discount_id: "disc-1", applied_at: mockActiveRow.applied_at };
  }),
  loadRun: jest.fn(async () => mockActiveRow),
  recentRuns: jest.fn(async () => (mockActiveRow ? [mockActiveRow] : [])),
  counts: jest.fn(async () => ({ styled: 2, total: 2 })),
  closeRun: jest.fn(async ({ status, reason }) => {
    if (!mockClaimSucceeds) return false;
    mockClosed.push({ status, reason });
    mockActiveRow = null;
    return true;
  }),
  restoreSnapshot: jest.fn(async ({ snapshot }) => {
    mockRestored.push(snapshot);
    return 2;
  }),
}));

const service = require("../../../src/modules/catalogue/temporary-discount.service");

const USER = { user_id: "user-1", email: "owner@pixiegirl.test" };

const validInput = {
  brand: "pixiegirl",
  user: USER,
  discount_type: "percentage",
  value: 10,
  rounding: "exact",
  period_start: "2026-11-01T00:00:00Z",
  period_end: "2026-11-30T23:59:59Z",
  confirm: true,
};

beforeEach(() => {
  mockApplied.length = 0;
  mockRestored.length = 0;
  mockClosed.length = 0;
  mockActiveRow = null;
  mockDueRows = [];
  mockClaimSucceeds = true;
});

describe("apply", () => {
  test("snapshots the prices and records the run", async () => {
    const out = await service.apply(validInput);
    expect(mockApplied).toEqual([{ type: "percentage", value: 10 }]);
    expect(out.status).toBe("active"); // the run is live now
    expect(out.rows_changed).toBe(2);
    expect(out.fx_rate).toBe(1650);
  });

  test("refuses without the server-side confirmation flag", async () => {
    await expect(
      service.apply({ ...validInput, confirm: false }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    expect(mockApplied).toHaveLength(0);
  });

  test("refuses while another discount is live — one sale at a time", async () => {
    mockActiveRow = { discount_id: "other", status: "active" };
    await expect(service.apply(validInput)).rejects.toMatchObject({
      code: "DISCOUNT_ALREADY_ACTIVE",
    });
    expect(mockApplied).toHaveLength(0);
  });
});

describe("revert at period end", () => {
  test("restores the SNAPSHOT, not a recomputed rate", async () => {
    await service.apply(validInput);
    const snapshot = mockActiveRow.snapshot;

    mockDueRows = [{ discount_id: "disc-1", period_end: "2026-11-30T23:59:59Z" }];
    const reverted = await service.revertExpired({ brand: "pixiegirl" });

    expect(reverted).toHaveLength(1);
    expect(reverted[0].rows_restored).toBe(2);
    // The exact snapshot that was taken at apply time is what came back.
    expect(mockRestored[0]).toBe(snapshot);
    expect(mockClosed).toEqual([{ status: "ended", reason: "expired" }]);
  });

  test("a losing racer restores nothing — prices come back exactly once", async () => {
    await service.apply(validInput);
    mockDueRows = [{ discount_id: "disc-1", period_end: "2026-11-30T23:59:59Z" }];
    // Someone else (manual Undo / a lazy revert) already claimed the row.
    mockClaimSucceeds = false;

    const reverted = await service.revertExpired({ brand: "pixiegirl" });
    expect(reverted).toHaveLength(0);
    expect(mockRestored).toHaveLength(0);
  });

  test("nothing due means nothing is touched", async () => {
    await service.apply(validInput);
    mockDueRows = [];
    expect(await service.revertExpired({ brand: "pixiegirl" })).toHaveLength(0);
    expect(mockRestored).toHaveLength(0);
  });
});

describe("undo", () => {
  test("ends the live discount early and restores the prices", async () => {
    await service.apply(validInput);
    const out = await service.undo({ brand: "pixiegirl", user: USER });

    expect(out.status).toBe("undone");
    expect(out.rows_restored).toBe(2);
    expect(mockClosed).toEqual([{ status: "undone", reason: "manual" }]);
  });

  test("refuses when nothing is running", async () => {
    await expect(
      service.undo({ brand: "pixiegirl", user: USER }),
    ).rejects.toMatchObject({ code: "NO_ACTIVE_DISCOUNT" });
  });

  test("refuses a stale discount id — a stale modal can't end a newer sale", async () => {
    await service.apply(validInput);
    await expect(
      service.undo({
        brand: "pixiegirl",
        user: USER,
        discount_id: "some-older-discount",
      }),
    ).rejects.toMatchObject({ code: "DISCOUNT_CHANGED" });
    expect(mockRestored).toHaveLength(0);
  });
});

describe("status", () => {
  test("reports the live discount and the FX rate it derives from", async () => {
    await service.apply(validInput);
    const status = await service.getStatus({ brand: "pixiegirl" });
    expect(status.fx_rate).toBe(1650);
    expect(status.active.discount_id).toBe("disc-1");
    expect(status.active.value).toBe(10);
  });

  test("reverts a closed window before reporting, so 'active' is never stale", async () => {
    await service.apply(validInput);
    mockDueRows = [{ discount_id: "disc-1", period_end: "2026-11-30T23:59:59Z" }];

    const status = await service.getStatus({ brand: "pixiegirl" });
    expect(status.active).toBeNull();
    expect(mockRestored).toHaveLength(1);
  });
});
