"use strict";

/**
 * Temporary discount — the customer announcement email + the owner alerts.
 *
 *   · the draft is Gemini first, then DeepSeek, then a written template — it
 *     never comes back empty and never throws for an AI problem;
 *   · the owner's text is escaped into the email (no HTML injection) and the
 *     "Shop the sale" button is added;
 *   · it can only be sent for an open sale, once;
 *   · the owner hears when a sale starts and ends (with results), not when a
 *     scheduled one is cancelled.
 */

const mockState = {
  run: null,
  gemini: null,
  deepseek: null,
  gate: { ok: true },
  queries: [],
  notified: [],
};

jest.mock("../../../src/modules/catalogue/temporary-discount.repo", () => ({
  loadRun: jest.fn(async () => mockState.run),
}));
jest.mock("../../../src/config/database", () => ({
  query: jest.fn(async (sql, params) => {
    mockState.queries.push({ sql, params });
    if (/FROM shared.business_config/.test(sql))
      return { rows: [{ display_name: "Faitlyn Hair", praxis_voice_profile: { tone: "warm" } }] };
    if (/FROM .*catalogue_temporary_discounts\s+WHERE discount_id/.test(sql))
      return { rows: mockState.run ? [mockState.run] : [] };
    return { rows: [] };
  }),
  ex: jest.fn(() => async () => ({ rows: [] })),
  transaction: jest.fn(async (fn) => fn({})),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/modules/ai_governance/governance.service", () => ({
  canUseFeature: jest.fn(async () => mockState.gate),
  recordUsage: jest.fn(async () => {}),
}));
jest.mock("../../../src/services/ai-run.service", () => ({
  runGeminiCall: jest.fn(async () => {
    if (mockState.gemini instanceof Error) throw mockState.gemini;
    return { text: mockState.gemini };
  }),
}));
jest.mock("../../../src/services/llm.service", () => ({
  resolveVendor: jest.fn(async () => (mockState.deepseek === null ? null : { vendor: "deepseek" })),
  chat: jest.fn(async () => {
    if (mockState.deepseek instanceof Error) throw mockState.deepseek;
    return { content: mockState.deepseek, usage: {}, model: "deepseek-chat" };
  }),
}));
jest.mock("../../../src/services/notifications.service", () => ({
  notify: jest.fn(async (n) => {
    mockState.notified.push(n);
    return n;
  }),
}));
jest.mock("../../../src/shared/access/grants.repo", () => ({
  listExecutives: jest.fn(async () => [{ user_id: "ceo" }, { user_id: "coo" }]),
}));
jest.mock("../../../src/modules/sales/sale-events.service", () => ({
  getReport: jest.fn(async () => ({
    report: {
      headline: { cash_collected_ngn: 4200000, orders: 37, savings_ngn: 740000 },
      deltas: { cash_collected_pct: 41 },
    },
  })),
}));

const announce = require("../../../src/modules/catalogue/temporary-discount.announce");
const alerts = require("../../../src/modules/catalogue/temporary-discount.alerts");

const RUN = {
  discount_id: "11111111-1111-1111-1111-111111111111",
  status: "active",
  discount_type: "amount",
  value: "20000",
  period_start: "2026-11-28T00:00:00+01:00",
  period_end: "2026-12-07T23:59:59+01:00",
  bundle_mode: "none",
  applied_by: "owner",
};

beforeEach(() => {
  mockState.run = { ...RUN };
  mockState.gemini = null;
  mockState.deepseek = null;
  mockState.gate = { ok: true };
  mockState.queries = [];
  mockState.notified = [];
});

describe("draft — Gemini → DeepSeek → template", () => {
  const good = JSON.stringify({
    subject: "₦20,000 off everything 💕",
    body: "Hi {{first_name}},\n\nOur sale is on — ₦20,000 off everything until Monday. Bundles keep their usual price.",
  });

  test("Gemini answers", async () => {
    mockState.gemini = "```json\n" + good + "\n```";
    const d = await announce.draft({ brand: "faitlynhair", user: { user_id: "u" }, discount_id: RUN.discount_id });
    expect(d.provider).toBe("gemini");
    expect(d.subject).toBe("₦20,000 off everything 💕");
    expect(d.body.startsWith("Hi {{first_name}},")).toBe(true);
  });

  test("Gemini fails → DeepSeek", async () => {
    mockState.gemini = new Error("GEMINI_CALL_FAILED");
    mockState.deepseek = good;
    const d = await announce.draft({ brand: "faitlynhair", user: { user_id: "u" }, discount_id: RUN.discount_id });
    expect(d.provider).toBe("deepseek");
  });

  test("both fail (or return junk) → the written template, never empty", async () => {
    mockState.gemini = "sorry, I can't";
    mockState.deepseek = new Error("down");
    const d = await announce.draft({ brand: "faitlynhair", user: { user_id: "u" }, discount_id: RUN.discount_id });
    expect(d.provider).toBe("template");
    expect(d.subject).toContain("₦20,000 off everything at Faitlyn Hair");
    expect(d.body).toContain("Hi {{first_name}},");
    expect(d.body).toContain("Bundles keep their usual");
  });

  test("feature switched off in AI Control → template with the reason", async () => {
    mockState.gate = { ok: false, reason: "FEATURE_DISABLED" };
    const d = await announce.draft({ brand: "faitlynhair", user: { user_id: "u" }, discount_id: RUN.discount_id });
    expect(d.provider).toBe("template");
    expect(d.note).toBe("FEATURE_DISABLED");
  });
});

describe("the email body", () => {
  test("escapes the owner's text and adds the Shop-the-sale button", () => {
    const html = announce.bodyToHtml('Hi {{first_name}},\n\n<script>alert(1)</script> "50%" & more');
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&quot;50%&quot; &amp; more");
    expect(html).toContain("{{first_name}}");
    expect(html).toContain('href="{{cta_url}}"');
  });

  test("parseDraft rejects junk and keeps sane lengths", () => {
    expect(announce.parseDraft("no json here")).toBeNull();
    expect(announce.parseDraft('{"subject":"x","body":"short"}')).toBeNull();
    expect(announce.parseDraft('{"subject":"Hello there","body":"' + "a".repeat(30) + '"}')).toEqual({
      subject: "Hello there",
      body: "a".repeat(30),
    });
  });
});

describe("send guards", () => {
  test("only an open sale, only once", async () => {
    mockState.run.status = "ended";
    await expect(
      announce.send({ brand: "faitlynhair", user: { user_id: "u" }, discount_id: RUN.discount_id, subject: "Hi there", body: "x".repeat(30) }),
    ).rejects.toMatchObject({ code: "SALE_NOT_OPEN" });
    mockState.run = { ...RUN, announcement_status: "sent" };
    await expect(
      announce.send({ brand: "faitlynhair", user: { user_id: "u" }, discount_id: RUN.discount_id, subject: "Hi there", body: "x".repeat(30) }),
    ).rejects.toMatchObject({ code: "ALREADY_ANNOUNCED" });
  });
});

describe("owner alerts", () => {
  test("a sale starting tells the executives and whoever set it up", async () => {
    await alerts.onStarted({ brand: "faitlynhair", discount_id: RUN.discount_id });
    expect(mockState.notified.map((n) => n.user_id).sort()).toEqual(["ceo", "coo", "owner"]);
    expect(mockState.notified[0].title).toBe("Sale is live: ₦20,000 off everything");
    expect(mockState.notified[0].action_url).toBe(`/sales?tab=sale-events&sale=${RUN.discount_id}`);
  });

  test("a sale ending reports the results", async () => {
    await alerts.onEnded({ brand: "faitlynhair", discount_id: RUN.discount_id, reason: "expired", kept_edits: 2 });
    const n = mockState.notified[0];
    expect(n.title).toBe("Sale ended: ₦20,000 off");
    expect(n.body).toContain("₦4,200,000 collected from 37 orders");
    expect(n.body).toContain("customers saved ₦740,000");
    expect(n.body).toContain("+41% cash vs the days before");
    expect(n.body).toContain("2 price edits made during the sale were kept");
  });
});
