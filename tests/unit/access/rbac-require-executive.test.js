/**
 * requireExecutive / isExecutive — the CEO-or-COO gate behind Stock → CEO
 * Override. The CEO always passes; otherwise the caller needs an `owner` or
 * `chief_operating_officer` role granted for THIS brand (or '*'). No
 * permission-matrix grant can open it.
 */

"use strict";

jest.mock("../../../src/config/database", () => ({ query: jest.fn() }));
jest.mock("../../../src/shared/cache/identity-cache", () => ({ getGrants: jest.fn() }));

const { query } = require("../../../src/config/database");
const { requireExecutive, isExecutive } = require("../../../src/middleware/rbac");

const ROLE_COO = "33333333-3333-4333-8333-333333333333";

const reqWith = ({ brand = "faitlynhair", is_ceo = false, role_grants = [] } = {}) => ({
  brand,
  user: { user_id: "u-1", is_ceo, role_ids: role_grants.map((g) => g.role_id), role_grants },
});

beforeEach(() => query.mockReset());

test("the CEO passes without a role lookup", async () => {
  expect(await isExecutive(reqWith({ is_ceo: true }))).toBe(true);
  expect(query).not.toHaveBeenCalled();
});

test("a COO role granted for this brand passes", async () => {
  query.mockResolvedValue({ rows: [{ "?column?": 1 }] });
  const req = reqWith({ role_grants: [{ role_id: ROLE_COO, business: "faitlynhair" }] });
  expect(await isExecutive(req)).toBe(true);
  const [, params] = query.mock.calls[0];
  expect(params[0]).toEqual([ROLE_COO]);
  expect(params[1]).toEqual(["owner", "chief_operating_officer"]);
});

test("a COO grant for the OTHER brand does not count here", async () => {
  const req = reqWith({ brand: "pixiegirl", role_grants: [{ role_id: ROLE_COO, business: "faitlynhair" }] });
  expect(await isExecutive(req)).toBe(false);
  expect(query).not.toHaveBeenCalled();
});

test("staff without an executive role are refused with a 403", async () => {
  query.mockResolvedValue({ rows: [] });
  const req = reqWith({ role_grants: [{ role_id: ROLE_COO, business: "*" }] });
  const next = jest.fn();
  await expect(requireExecutive(req, {}, next)).rejects.toMatchObject({ http_status: 403 });
  expect(next).not.toHaveBeenCalled();
});
