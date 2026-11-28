"use strict";

// Jest's VM cannot load PGlite's Wasm dynamic module without opt-in flags.
// Run the real embedded PostgreSQL fixture in a plain Node process — the same
// approach as care-migration-db.test.js. The node:test assertions and TAP
// output are retained on any failure.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

test("temporary discount: migrations 000102/000103/000399, the open-sale index and the single-claim race against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/temporary-discount-pglite.node.cjs")],
    { encoding: "utf8", timeout: 90_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 120_000);

test("temporary discount: the engine's own SQL (plan → items → shelf → pre-sale reads → edit-safe restore) against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/temporary-discount-repo-pglite.node.cjs")],
    { encoding: "utf8", timeout: 90_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 120_000);

test("temporary discount × bundles: real apply/undo + every bundle read path against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/temporary-sale-bundles-pglite.node.cjs")],
    { encoding: "utf8", timeout: 90_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 120_000);

test("Sale Events report money SQL + the 24-hour nudge against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/sale-events-pglite.node.cjs")],
    { encoding: "utf8", timeout: 90_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 120_000);
