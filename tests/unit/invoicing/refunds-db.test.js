"use strict";

// Refunds — embedded-PostgreSQL coverage (migration 000397 + the refund and
// invoice-search SQL). Runs in a plain Node process: Jest's VM cannot load
// PGlite's Wasm module. Failures carry the node:test TAP output here.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

test("Refunds — real migration + SQL under PGlite", () => {
  const check = spawnSync(
    process.execPath,
    ["--test", path.resolve(__dirname, "../../helpers/refunds-pglite.node.cjs")],
    { encoding: "utf8", timeout: 120_000 },
  );
  if (check.error || check.status !== 0)
    throw new Error(`${check.error?.message ?? ""}\n${check.stdout}\n${check.stderr}`);
  if (!/# pass 7\b/.test(check.stdout))
    throw new Error(`expected 7 passing cases\n${check.stdout}`);
  if (!/# fail 0\b/.test(check.stdout)) throw new Error(check.stdout);
}, 150_000);
