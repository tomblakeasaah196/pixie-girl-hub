"use strict";

// Jest's VM cannot load PGlite's Wasm dynamic module without opt-in flags.
// Run the real embedded PostgreSQL fixture in a plain Node process — the same
// approach as temporary-discount-db.test.js. The node:test assertions and TAP
// output are retained on any failure.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

test("$ follows ₦: migration 000401 + template 000105 (trigger, deploy sync, live sale, the sale engine and the rate tool) against real PostgreSQL", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/usd-follows-ngn-pglite.node.cjs")],
    { encoding: "utf8", timeout: 120_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
}, 150_000);
