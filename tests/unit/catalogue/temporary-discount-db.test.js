"use strict";

// Jest's VM cannot load PGlite's Wasm dynamic module without opt-in flags.
// Run the real embedded PostgreSQL fixture in a plain Node process — the same
// approach as care-migration-db.test.js. The node:test assertions and TAP
// output are retained on any failure.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

test("temporary discount: migration, apply, revert and the single-claim race against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/temporary-discount-pglite.node.cjs")],
    { encoding: "utf8", timeout: 90_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 120_000);

test("temporary discount: the repo's own SQL (applyAll / counts / restoreSnapshot) against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/temporary-discount-repo-pglite.node.cjs")],
    { encoding: "utf8", timeout: 90_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 120_000);
