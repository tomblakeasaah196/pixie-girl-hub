"use strict";

/**
 * Markdown → titled chunks for the Praxis RAG corpus (scripts/ai-ingest-docs.js).
 *
 * Break on headings, then split any long section on blank lines so no chunk
 * is enormous — aiming for ~CHUNK_TARGET characters a chunk.
 *
 * A single "paragraph" with no blank lines in it — typically one long bullet
 * list, like a module's "Common tasks" in PRAXIS_KNOWLEDGE_BASE.md — used to
 * come out as ONE chunk however long it was. "4.2 Sales" was ~33k characters
 * (~9–10k tokens), over the embedding model's 8,191-token input limit, so it
 * failed to embed (HTTP 400) on every deploy and Praxis never had the Sales
 * navigation guide. Any paragraph over HARD_MAX is now broken between list
 * items (else between lines, else hard-cut) and packed back to ~CHUNK_TARGET.
 *
 * Paragraphs at or under HARD_MAX are chunked exactly as before, so unchanged
 * docs keep identical chunks (and their embeddings).
 */

const CHUNK_TARGET = 1400; // aim ~1.4k chars/chunk (well under model limits)
const HARD_MAX = CHUNK_TARGET * 4; // a paragraph over this is split further

// A new list item: "- x", "* x", "+ x", "1. x", "1) x" (up to 3 spaces indent).
const LIST_ITEM_START = /\n(?=[ ]{0,3}(?:[-*+]|\d+[.)])[ \t])/;

/** Pieces of one paragraph, each ≤ HARD_MAX (a short paragraph is one piece). */
function splitOversized(p) {
  if (p.length <= HARD_MAX) return [p];
  let parts = p.split(LIST_ITEM_START);
  if (parts.length === 1) parts = p.split("\n");
  const out = [];
  for (const part of parts) {
    if (part.length <= HARD_MAX) {
      out.push(part);
      continue;
    }
    // One list item / line longer than HARD_MAX: its lines, then a hard cut.
    for (const line of part.split("\n")) {
      for (let i = 0; i < line.length; i += HARD_MAX) out.push(line.slice(i, i + HARD_MAX));
    }
  }
  return out;
}

/**
 * @param {string} fileLabel  e.g. "PRAXIS_KNOWLEDGE_BASE" (headings get "label › heading")
 * @param {string} text       the markdown
 * @returns {{ heading: string, body: string }[]}
 */
function chunkMarkdown(fileLabel, text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sections = [];
  let heading = fileLabel;
  let buf = [];
  const flush = () => {
    const body = buf.join("\n").trim();
    if (body) sections.push({ heading, body });
    buf = [];
  };
  for (const line of lines) {
    const h = /^(#{1,4})\s+(.+)$/.exec(line);
    if (h) {
      flush();
      heading = `${fileLabel} › ${h[2].trim()}`;
      continue;
    }
    buf.push(line);
  }
  flush();

  // Sub-split long sections on paragraph boundaries (and oversized paragraphs
  // on list-item / line boundaries). Pieces of one paragraph re-join with a
  // single newline, paragraphs with a blank line — as written.
  const chunks = [];
  for (const s of sections) {
    if (s.body.length <= CHUNK_TARGET) {
      chunks.push(s);
      continue;
    }
    const units = [];
    for (const p of s.body.split(/\n\s*\n/)) {
      splitOversized(p).forEach((piece, i) => units.push({ text: piece, sep: i === 0 ? "\n\n" : "\n" }));
    }
    let acc = "";
    for (const u of units) {
      if ((acc + u.sep + u.text).length > CHUNK_TARGET && acc) {
        chunks.push({ heading: s.heading, body: acc.trim() });
        acc = u.text;
      } else {
        acc = acc ? `${acc}${u.sep}${u.text}` : u.text;
      }
    }
    if (acc.trim()) chunks.push({ heading: s.heading, body: acc.trim() });
  }
  return chunks.filter((c) => c.body.length >= 40); // drop trivial fragments
}

module.exports = { chunkMarkdown, CHUNK_TARGET, HARD_MAX };
