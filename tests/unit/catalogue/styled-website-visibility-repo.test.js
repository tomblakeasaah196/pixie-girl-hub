"use strict";

// Repo SQL for the "Show on website" switch — mocks the pg pool exactly like
// tests/unit/storefront/catalogue-digest.test.js.
jest.mock("../../../src/config/database", () => {
  const query = jest.fn(async () => ({ rows: [{ total: 0 }] }));
  return { query, ex: (c) => (c ? c.query.bind(c) : query) };
});

const db = require("../../../src/config/database");
const repo = require("../../../src/modules/catalogue/styled.repo");

beforeEach(() => {
  db.query.mockClear();
});

describe("styled.repo.setWebsiteVisibility", () => {
  test("only touches live, undeleted rows (draft/archived can never be flipped on)", async () => {
    db.query.mockResolvedValueOnce({ rows: [{ styled_id: "sty-1" }] });
    const row = await repo.setWebsiteVisibility({
      brand: "pixiegirl",
      id: "sty-1",
      visible: false,
    });
    const [sql, params] = db.query.mock.calls[0];
    expect(sql).toMatch(/SET is_visible_storefront = \$2/);
    expect(sql).toContain("status = 'live'");
    expect(sql).toContain("is_deleted = false");
    expect(params).toEqual(["sty-1", false]);
    expect(row).toEqual({ styled_id: "sty-1" });
  });

  test("returns null for a missing / non-live row", async () => {
    db.query.mockResolvedValueOnce({ rows: [] });
    await expect(
      repo.setWebsiteVisibility({ brand: "pixiegirl", id: "x", visible: true }),
    ).resolves.toBeNull();
  });
});

describe("styled.repo.list website filter", () => {
  test("'hidden' = live AND not visible (a draft is not 'hidden')", async () => {
    await repo.list({ brand: "pixiegirl", filters: { website: "hidden" } });
    expect(db.query.mock.calls[0][0]).toContain(
      "s.status = 'live' AND s.is_visible_storefront = false",
    );
  });

  test("'visible' = on the website", async () => {
    await repo.list({ brand: "pixiegirl", filters: { website: "visible" } });
    expect(db.query.mock.calls[0][0]).toContain(
      "s.is_visible_storefront = true",
    );
  });

  test("no website filter leaves the list unfiltered by visibility", async () => {
    await repo.list({ brand: "pixiegirl", filters: {} });
    expect(db.query.mock.calls[0][0]).not.toContain("is_visible_storefront");
  });
});
