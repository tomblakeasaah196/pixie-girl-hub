"use strict";

/**
 * Home carousel "featured products" — the public ?ids= / ?exclude= filters.
 * Mocks the pg pool (same approach as products-filters.test.js) so we can
 * assert on the SQL + bound params without a live database.
 */

jest.mock("../../../src/config/database", () => {
  const query = jest.fn(async () => ({ rows: [{ total: 0 }] }));
  return { query, ex: (c) => (c ? c.query.bind(c) : query) };
});

const db = require("../../../src/config/database");
const repo = require("../../../src/modules/storefront/storefront.repo");
const { parseIdList } = require("../../../src/modules/storefront/id-list");

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

const countCall = () => db.query.mock.calls[0] || [];
const selectCall = () => db.query.mock.calls[1] || [];

describe("parseIdList", () => {
  test("absent param → undefined (no filter asked for)", () => {
    expect(parseIdList(undefined)).toBeUndefined();
    expect(parseIdList(null)).toBeUndefined();
  });

  test("keeps the given order and splits on commas", () => {
    expect(parseIdList(`${B},${A},${C}`)).toEqual([B, A, C]);
  });

  test("accepts a repeated param (?ids=a&ids=b)", () => {
    expect(parseIdList([A, B])).toEqual([A, B]);
  });

  test("drops duplicates, junk and blanks; lower-cases", () => {
    // A upper-cased then A again → one entry; the last piece has trailing junk
    // after a valid-looking id, so it is rejected whole (never partially parsed).
    expect(
      parseIdList(` ${A.toUpperCase()} ,not-a-uuid,,${A},${B}; DROP TABLE x`),
    ).toEqual([A]);
  });

  test("present but nothing valid → [] (must match NOTHING, not everything)", () => {
    expect(parseIdList("garbage")).toEqual([]);
    expect(parseIdList("")).toEqual([]);
  });

  test("caps the list", () => {
    const many = Array.from(
      { length: 20 },
      (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    );
    expect(parseIdList(many.join(","), { max: 8 })).toHaveLength(8);
    expect(parseIdList(many.join(","))).toHaveLength(20);
  });
});

describe("storefront.repo.listProducts — ids / exclude_ids", () => {
  beforeEach(() => {
    db.query.mockClear();
    db.query
      .mockResolvedValueOnce({ rows: [{ total: 0 }] }) // count
      .mockResolvedValueOnce({ rows: [] }); // rows
  });

  test("no ids → newest-published ordering, no uuid[] param (unchanged default)", async () => {
    await repo.listProducts({ brand: "faitlynhair", filters: {} });
    expect(countCall()[0]).not.toContain("uuid[]");
    expect(selectCall()[0]).toContain("ORDER BY s.published_at DESC NULLS LAST");
    expect(selectCall()[0]).not.toContain("array_position");
  });

  test("ids → ANY($1::uuid[]), still behind the live/visible predicate", async () => {
    await repo.listProducts({ brand: "faitlynhair", filters: { ids: [B, A] } });
    const [sql, params] = countCall();
    expect(sql).toContain("s.status = 'live'");
    expect(sql).toContain("s.is_visible_storefront = true");
    expect(sql).toContain("s.styled_id = ANY($1::uuid[])");
    expect(params).toEqual([[B, A]]);
  });

  test("ids → result is ordered by the position in the given list", async () => {
    await repo.listProducts({ brand: "faitlynhair", filters: { ids: [B, A] } });
    const [sql, params] = selectCall();
    expect(sql).toContain("ORDER BY array_position($1::uuid[], s.styled_id)");
    expect(sql).not.toContain("published_at DESC");
    // ids, then LIMIT / OFFSET
    expect(params).toEqual([[B, A], 24, 0]);
  });

  test("an EMPTY ids array matches nothing (never widens to the catalogue)", async () => {
    await repo.listProducts({ brand: "faitlynhair", filters: { ids: [] } });
    expect(countCall()[0]).toContain("s.styled_id = ANY($1::uuid[])");
    expect(countCall()[1]).toEqual([[]]);
  });

  test("ids + other filters bind in placeholder order", async () => {
    await repo.listProducts({
      brand: "faitlynhair",
      filters: { ids: [A, C], q: "pixie" },
    });
    const [sql, params] = countCall();
    expect(params).toEqual([[A, C], "%pixie%"]);
    expect(sql).toContain("s.styled_id = ANY($1::uuid[])");
    expect(sql).toContain("s.name ILIKE $2");
    // The paginated SELECT reuses them, then LIMIT/OFFSET at $3/$4.
    expect(selectCall()[1]).toEqual([[A, C], "%pixie%", 24, 0]);
    expect(selectCall()[0]).toContain("LIMIT $3 OFFSET $4");
  });
});
