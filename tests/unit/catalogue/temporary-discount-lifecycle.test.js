"use strict";

/**
 * Temporary discount — the LIFECYCLE of a sale: apply now or schedule, start
 * on the day, end on the day (or early), move the end, and the races between
 * the sweep, the lazy status read and a manual Undo.
 *
 * The repo is an in-memory fake so these tests pin the service's decisions
 * (which writes happen, in which order, exactly once); the SQL itself is
 * proved against real PostgreSQL in temporary-discount-db.test.js.
 */

const mockState = {
  runs: [],
  order: [],
  writes: [],
  restores: [],
  legacyRestores: [],
  closeShouldFail: false,
};

jest.mock("../../../src/config/database", () => ({
  ex: jest.fn(() => async () => ({ rows: [] })),
  query: jest.fn(async () => ({ rows: [] })),
  transaction: jest.fn(async (fn) => fn({ id: "client" })),
}));
jest.mock("../../../src/modules/catalogue/catalogue.events", () => ({ emit: jest.fn() }));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));

jest.mock("../../../src/modules/catalogue/temporary-discount.repo", () => {
  const { SECTIONS, SECTION_BY_KEY } = jest.requireActual(
    "../../../src/modules/catalogue/temporary-discount.sql",
  );
  const find = (id) => mockState.runs.find((r) => r.discount_id === id) || null;
  const open = () => mockState.runs.find((r) => ["scheduled", "active"].includes(r.status)) || null;
  return {
    SECTIONS,
    SECTION_BY_KEY,
    loadSection: jest.fn(async ({ def }) =>
      def.key === "styled"
        ? [{ pk: "s1", retail_price_ngn: "388000", retail_price_usd: "249.99", compare_at_price_ngn: null, compare_at_price_usd: null }]
        : def.key === "bundles"
          ? [{ pk: "b1", bundle_price_ngn: "700000", bundle_price_usd: "500" }]
          : [],
    ),
    sectionCounts: jest.fn(async () => ({ total: 2 })),
    sampleStyled: jest.fn(async () => [
      { pk: "s1", name: "Boss Chick", retail_price_ngn: "388000", retail_price_usd: "249.99" },
    ]),
    bundleCounts: jest.fn(async () => ({ fixed: 1, item_priced: 2 })),
    // The sale writes its own $ prices: the "$ follows ₦" trigger is told to
    // stand aside for the transaction before anything touches the shelf.
    markExplicitUsd: jest.fn(async () => {
      mockState.order.push("explicit-usd");
    }),
    insertItems: jest.fn(async ({ section, items }) => {
      mockState.order.push(`items:${section}`);
      mockState.writes.push({ section, items });
      return items.length;
    }),
    writeSection: jest.fn(async () => 1),
    restoreRun: jest.fn(async ({ discount_id }) => {
      mockState.order.push("restore");
      mockState.restores.push(discount_id);
      return { restored: 3, kept_edits: 1 };
    }),
    restoreSnapshot: jest.fn(async ({ snapshot }) => {
      mockState.legacyRestores.push(snapshot);
      return 2;
    }),
    insertRun: jest.fn(async (a) => {
      const row = {
        discount_id: `run-${mockState.runs.length + 1}`,
        status: a.status,
        snapshot_version: 2,
        discount_type: a.type,
        value: a.value,
        rounding: a.rounding,
        period_start: a.period_start,
        period_end: a.period_end,
        bundle_mode: a.bundle_mode,
        bundle_discount_type: a.bundle_discount_type,
        bundle_value: a.bundle_value,
        applied_at: "2026-11-28T10:00:00Z",
      };
      mockState.runs.push(row);
      return { discount_id: row.discount_id, applied_at: row.applied_at };
    }),
    markStarted: jest.fn(async ({ discount_id, rows_changed }) => {
      const r = find(discount_id);
      r.status = "active";
      r.rows_changed = rows_changed;
      return true;
    }),
    openRun: jest.fn(async () => open()),
    dueToEnd: jest.fn(async ({ now }) =>
      mockState.runs.filter((r) => r.status === "active" && new Date(r.period_end) <= now),
    ),
    dueToStart: jest.fn(async ({ now }) =>
      mockState.runs.filter((r) => r.status === "scheduled" && new Date(r.period_start) <= now),
    ),
    loadRun: jest.fn(async ({ discount_id }) => find(discount_id)),
    recentRuns: jest.fn(async () => mockState.runs.slice().reverse()),
    closeRun: jest.fn(async ({ discount_id, from, status, reason }) => {
      const r = find(discount_id);
      if (mockState.closeShouldFail || !r || !from.includes(r.status)) return false;
      r.status = status;
      r.revert_reason = reason;
      return true;
    }),
    setPeriodEnd: jest.fn(async ({ discount_id, period_end }) => {
      const r = find(discount_id);
      r.period_end = period_end;
      return { discount_id, period_end };
    }),
    configuredFx: jest.fn(async () => 1300),
  };
});

const service = require("../../../src/modules/catalogue/temporary-discount.service");
const events = require("../../../src/modules/catalogue/catalogue.events");

const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
const DAY = 864e5;
const sale = (over = {}) => ({
  brand: "pixiegirl",
  user: { user_id: "u1" },
  discount_type: "amount",
  value: 20000,
  rounding: "exact",
  period_start: iso(-60e3),
  period_end: iso(10 * DAY),
  bundle_mode: "none",
  confirm: true,
  ...over,
});

beforeEach(() => {
  mockState.runs = [];
  mockState.order = [];
  mockState.writes = [];
  mockState.restores = [];
  mockState.legacyRestores = [];
  mockState.closeShouldFail = false;
  jest.clearAllMocks();
});

describe("apply", () => {
  test("a start date today goes live now: plan → items → shelf, in one transaction", async () => {
    const out = await service.apply(sale());
    expect(out.status).toBe("active");
    const sections = mockState.writes.map((w) => w.section);
    expect(sections).toEqual(["styled"]); // bundle block 'none' → bundles untouched
    const styled = mockState.writes[0].items;
    expect(styled.find((i) => i.col === "retail_price_ngn").after).toBe("368000.00");
    expect(styled.find((i) => i.col === "compare_at_price_ngn").after).toBe("388000.00");
    expect(events.emit).toHaveBeenCalledWith("temporary_discount.applied", expect.any(Object));
    // $ written by the sale itself, not re-derived by the trigger.
    expect(mockState.order[0]).toBe("explicit-usd");
  });

  test("bundle block 'same' writes the fixed bundle's own price, once", async () => {
    await service.apply(sale({ bundle_mode: "same" }));
    const b = mockState.writes.find((w) => w.section === "bundles");
    expect(b.items.find((i) => i.col === "bundle_price_ngn").after).toBe("680000.00");
  });

  test("a start date in the future is SCHEDULED — nothing changes until the day", async () => {
    const out = await service.apply(sale({ period_start: iso(2 * DAY) }));
    expect(out.status).toBe("scheduled");
    expect(mockState.writes).toEqual([]);
    expect(events.emit).toHaveBeenCalledWith("temporary_discount.scheduled", expect.any(Object));
  });

  test("refused while another sale is open (live or scheduled)", async () => {
    await service.apply(sale({ period_start: iso(2 * DAY) }));
    await expect(service.apply(sale())).rejects.toMatchObject({ code: "DISCOUNT_ALREADY_ACTIVE" });
  });

  test("refused without the confirmation", async () => {
    await expect(service.apply(sale({ confirm: false }))).rejects.toMatchObject({
      code: "CONFIRMATION_REQUIRED",
    });
  });
});

describe("the sweep", () => {
  test("starts a scheduled sale whose day has arrived", async () => {
    await service.apply(sale({ period_start: iso(2 * DAY) }));
    const started = await service.startDue({ brand: "pixiegirl", now: new Date(Date.now() + 3 * DAY) });
    expect(started).toHaveLength(1);
    expect(mockState.runs[0].status).toBe("active");
    expect(mockState.writes.length).toBeGreaterThan(0);
    expect(events.emit).toHaveBeenCalledWith("temporary_discount.started", expect.any(Object));
  });

  test("never applies a sale whose whole window passed while nothing ran", async () => {
    await service.apply(sale({ period_start: iso(2 * DAY), period_end: iso(3 * DAY) }));
    const started = await service.startDue({ brand: "pixiegirl", now: new Date(Date.now() + 4 * DAY) });
    expect(started).toEqual([]);
    expect(mockState.writes).toEqual([]);
    expect(mockState.runs[0].status).toBe("ended");
  });

  test("ends a live sale at period end: edit-safe restore, exactly once", async () => {
    await service.apply(sale({ period_end: iso(DAY) }));
    const later = new Date(Date.now() + 2 * DAY);
    // In PostgreSQL the run's row lock (loadRun FOR UPDATE) serialises racers,
    // so the second sweep only gets in after the first committed — and then
    // finds nothing left to end.
    const a = await service.revertExpired({ brand: "pixiegirl", now: later });
    const b = await service.revertExpired({ brand: "pixiegirl", now: later });
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
    expect(mockState.restores).toHaveLength(1);
    expect(mockState.runs[0].status).toBe("ended");
    expect(a[0].kept_edits).toBe(1);
    // The restore writes exact pre-sale $ values: marked explicit first.
    const r = mockState.order.indexOf("restore");
    expect(mockState.order[r - 1]).toBe("explicit-usd");
  });

  test("a legacy (USD-only) run ends from its JSON snapshot", async () => {
    mockState.runs.push({
      discount_id: "legacy",
      status: "active",
      snapshot_version: 1,
      period_end: iso(-1000),
      snapshot: [{ key: "styled" }],
      discount_type: "percentage",
      value: 10,
    });
    const ended = await service.revertExpired({ brand: "pixiegirl" });
    expect(ended).toHaveLength(1);
    expect(mockState.legacyRestores).toEqual([[{ key: "styled" }]]);
    expect(mockState.restores).toEqual([]);
  });

  test("a failed claim leaves the run live for the next sweep (no half restore)", async () => {
    await service.apply(sale({ period_end: iso(DAY) }));
    mockState.closeShouldFail = true;
    const ended = await service.revertExpired({ brand: "pixiegirl", now: new Date(Date.now() + 2 * DAY) });
    expect(ended).toEqual([]);
    expect(mockState.runs[0].status).toBe("active");
  });

  test("sweepAllBrands restores what ended BEFORE it plans what starts", async () => {
    // Back-to-back windows: the new sale must plan against the restored shelf.
    const repo = require("../../../src/modules/catalogue/temporary-discount.repo");
    mockState.runs.push(
      { discount_id: "ending", status: "active", snapshot_version: 2, period_end: iso(-1000), discount_type: "amount", value: 20000 },
      {
        discount_id: "starting",
        status: "scheduled",
        snapshot_version: 2,
        period_start: iso(-1000),
        period_end: iso(DAY),
        discount_type: "percentage",
        value: 10,
        rounding: "exact",
        bundle_mode: "none",
      },
    );
    const out = await service.sweepAllBrands({ now: new Date() });
    expect(out[0].ended.map((e) => e.discount_id)).toEqual(["ending"]);
    expect(out[0].started.map((e) => e.discount_id)).toEqual(["starting"]);
    expect(repo.restoreRun.mock.invocationCallOrder[0]).toBeLessThan(
      repo.insertItems.mock.invocationCallOrder[0],
    );
  });
});

describe("undo + extend", () => {
  test("undo of a SCHEDULED sale just cancels it (nothing was ever changed)", async () => {
    await service.apply(sale({ period_start: iso(2 * DAY) }));
    const out = await service.undo({ brand: "pixiegirl", user: { user_id: "u1" } });
    expect(out.was).toBe("scheduled");
    expect(mockState.restores).toEqual([]);
    expect(mockState.runs[0].status).toBe("undone");
  });

  test("undo of a LIVE sale restores (edit-safe) and closes it", async () => {
    await service.apply(sale());
    const out = await service.undo({ brand: "pixiegirl", user: { user_id: "u1" } });
    expect(out.was).toBe("active");
    expect(out.kept_edits).toBe(1);
    expect(mockState.restores).toHaveLength(1);
  });

  test("undo naming a different sale is refused (stale modal)", async () => {
    await service.apply(sale());
    await expect(
      service.undo({ brand: "pixiegirl", discount_id: "someone-else" }),
    ).rejects.toMatchObject({ code: "DISCOUNT_CHANGED" });
  });

  test("extend moves the end; refuses a past end or one before the start", async () => {
    await service.apply(sale());
    const newEnd = iso(20 * DAY);
    const out = await service.extend({ brand: "pixiegirl", period_end: newEnd });
    expect(mockState.runs[0].period_end).toBe(newEnd);
    expect(out).toBeTruthy();
    await expect(service.extend({ brand: "pixiegirl", period_end: iso(-DAY) })).rejects.toMatchObject({
      code: "PERIOD_IN_PAST",
    });
    await service.undo({ brand: "pixiegirl" });
    await service.apply(sale({ period_start: iso(5 * DAY), period_end: iso(9 * DAY) }));
    await expect(service.extend({ brand: "pixiegirl", period_end: iso(4 * DAY) })).rejects.toMatchObject({
      code: "PERIOD_INVALID",
    });
  });

  test("nothing open → undo / extend explain themselves", async () => {
    await expect(service.undo({ brand: "pixiegirl" })).rejects.toMatchObject({ code: "NO_ACTIVE_DISCOUNT" });
    await expect(service.extend({ brand: "pixiegirl", period_end: iso(DAY) })).rejects.toMatchObject({
      code: "NO_ACTIVE_DISCOUNT",
    });
  });
});

describe("preview", () => {
  test("built by the apply's planner: counts, sample before → after (₦ and $), bundles", async () => {
    const p = await service.preview({ brand: "pixiegirl", discount_type: "amount", value: 20000, rounding: "exact", bundle_mode: "none" });
    expect(p.counts.styled).toBe(1);
    expect(p.counts.bundles).toBe(0);
    expect(p.sample[0]).toMatchObject({ ngn: 388000, new_ngn: 368000, current_usd: 249.99, new_usd: 237.1 });
    expect(p.bundles).toEqual({ fixed: 1, item_priced: 2 });
    expect(mockState.writes).toEqual([]);
  });
});
