"use strict";

/**
 * Praxis RAG doc chunker (scripts/lib/markdown-chunks.js).
 *
 * Every chunk must fit the embedding model's input (8,191 tokens): a chunk
 * that doesn't fails with HTTP 400 on every deploy and that part of the docs
 * is never retrievable — which is what happened to PRAXIS_KNOWLEDGE_BASE.md
 * "4.2 Sales" (one ~33k-char bullet list with no blank lines).
 */

const fs = require("fs");
const path = require("path");
const { chunkMarkdown, CHUNK_TARGET, HARD_MAX } = require("../../../scripts/lib/markdown-chunks");

const squash = (s) => s.replace(/\s+/g, "");

describe("chunkMarkdown", () => {
  test("splits on headings and labels each chunk with its heading", () => {
    const md = [
      "Intro paragraph that is long enough to keep as a chunk of its own.",
      "",
      "## Sales",
      "Orders, quotations and payments live here — long enough to keep.",
      "### Tiny",
      "too short",
    ].join("\n");
    const c = chunkMarkdown("KB", md);
    expect(c.map((x) => x.heading)).toEqual(["KB", "KB › Sales"]); // < 40 chars dropped
  });

  test("a paragraph up to HARD_MAX is never split (unchanged docs keep identical chunks)", () => {
    const para = Array.from({ length: 40 }, (_, i) => `- item ${i} ${"x".repeat(80)}`).join("\n");
    expect(para.length).toBeGreaterThan(CHUNK_TARGET);
    expect(para.length).toBeLessThanOrEqual(HARD_MAX);
    const c = chunkMarkdown("KB", `## Section\n${para}`);
    expect(c).toHaveLength(1);
    expect(c[0].body).toBe(para);
  });

  test("one long bullet list with no blank lines is split between items, nothing lost", () => {
    const items = Array.from(
      { length: 200 },
      (_, i) => `- *How do I do task ${i}?* Go to Module → **Tab ${i}**\n  and press the button. ${"y".repeat(60)}`,
    );
    const md = `## 4.2 Sales\n**Common tasks.**\n${items.join("\n")}`;
    const c = chunkMarkdown("KB", md);
    expect(c.length).toBeGreaterThan(10);
    for (const x of c) {
      expect(x.heading).toBe("KB › 4.2 Sales");
      expect(x.body.length).toBeLessThanOrEqual(HARD_MAX);
      // never cut through an item: each chunk after the first starts a new item
    }
    for (const x of c.slice(1)) expect(x.body.startsWith("- *How do I do task")).toBe(true);
    expect(squash(c.map((x) => x.body).join("\n"))).toBe(squash(`**Common tasks.**\n${items.join("\n")}`));
  });

  test("a single enormous line is hard-cut to HARD_MAX", () => {
    const line = "z".repeat(HARD_MAX * 2 + 100); // (a tail under 40 chars would be dropped as a fragment)
    const c = chunkMarkdown("KB", `## Wall\n${line}`);
    for (const x of c) expect(x.body.length).toBeLessThanOrEqual(HARD_MAX);
    expect(c.map((x) => x.body).join("")).toBe(line);
  });

  test("the real Praxis knowledge base: every chunk fits, and Sale Events is retrievable", () => {
    const kb = fs.readFileSync(path.join(__dirname, "../../../docs/PRAXIS_KNOWLEDGE_BASE.md"), "utf8");
    const c = chunkMarkdown("PRAXIS_KNOWLEDGE_BASE", kb);
    for (const x of c) expect(x.body.length).toBeLessThanOrEqual(HARD_MAX);
    const sales = c.filter((x) => x.heading.endsWith("› 4.2 Sales"));
    expect(sales.length).toBeGreaterThan(1);
    expect(sales.some((x) => x.body.includes("/sales?tab=sale-events"))).toBe(true);
  });
});
