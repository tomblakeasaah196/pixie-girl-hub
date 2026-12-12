"use strict";

// ── Mocks: repo, secrets, audit, DB, logger, Meta transport ──
jest.mock("../../../src/modules/brand_tracking/tracking.repo", () => ({
  get: jest.fn(),
  getRaw: jest.fn(),
  getDomains: jest.fn(),
  upsert: jest.fn(),
  recordTest: jest.fn(),
  insertAttribution: jest.fn(),
  getAttribution: jest.fn(),
  markCapi: jest.fn(),
}));
jest.mock("../../../src/services/encryption.service", () => ({
  encrypt: jest.fn((v) => `enc(${v})`),
  decrypt: jest.fn((v) => String(v).replace(/^enc\(|\)$/g, "")),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/config/logger", () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));
jest.mock("../../../src/config/brands", () => ({
  t: (brand, table) => `${brand}.${table}`,
}));
jest.mock("../../../src/config/database", () => ({ query: jest.fn() }));
jest.mock("../../../src/config/env", () => ({
  config: { META_CAPI_GRAPH_VERSION: "v25.0" },
}));
jest.mock("../../../src/services/meta-capi.service", () => {
  const real = jest.requireActual("../../../src/services/meta-capi.service");
  return { ...real, sendEvents: jest.fn() };
});

const repo = require("../../../src/modules/brand_tracking/tracking.repo");
const capi = require("../../../src/services/meta-capi.service");
const { audit } = require("../../../src/middleware/audit");
const { query } = require("../../../src/config/database");
const svc = require("../../../src/modules/brand_tracking/tracking.service");

const user = { user_id: "00000000-0000-4000-8000-000000000001" };
const PIXEL = "2190655678008533";
const TOKEN = "EAAB_super_secret_token_value_0123456789";

beforeEach(() => {
  jest.clearAllMocks();
  svc.invalidate();
  repo.getDomains.mockResolvedValue({
    storefront_domain: "faitlynhair.com",
    sales_subdomain: "sales.faitlynhair.com",
    display_name: "Faitlyn Hair",
  });
  repo.upsert.mockImplementation(async ({ fields }) => ({ business_key: "faitlynhair", ...fields }));
});

describe("saveSettings", () => {
  it("refuses to switch a surface on without a Pixel ID", async () => {
    repo.getRaw.mockResolvedValue(null);
    await expect(
      svc.saveSettings({ brand: "faitlynhair", user, input: { website_enabled: true } }),
    ).rejects.toMatchObject({ code: "PIXEL_ID_REQUIRED" });
    expect(repo.upsert).not.toHaveBeenCalled();
  });

  it("refuses server-side tracking without a token", async () => {
    repo.getRaw.mockResolvedValue({ meta_pixel_id: PIXEL });
    await expect(
      svc.saveSettings({ brand: "faitlynhair", user, input: { capi_enabled: true } }),
    ).rejects.toMatchObject({ code: "CAPI_TOKEN_REQUIRED" });
  });

  it("encrypts the token, keeps only first4, and never audits the secret", async () => {
    repo.getRaw.mockResolvedValue({ meta_pixel_id: PIXEL });
    repo.get.mockResolvedValue({ meta_pixel_id: PIXEL, has_capi_token: true });
    await svc.saveSettings({
      brand: "faitlynhair",
      user,
      request_id: "r1",
      input: { capi_token: TOKEN, capi_enabled: true },
    });

    const { fields } = repo.upsert.mock.calls[0][0];
    expect(fields.capi_token_enc).toBe(`enc(${TOKEN})`);
    expect(fields.capi_token_first4).toBe("EAAB");
    expect(fields.capi_enabled).toBe(true);

    const auditArg = JSON.stringify(audit.mock.calls[0][0]);
    expect(auditArg).not.toContain(TOKEN);
    expect(auditArg).not.toContain("enc(");
    expect(audit.mock.calls[0][0]).toMatchObject({
      action_key: "brand_tracking.update",
      target_id: null,
      after: { capi_token_rotated: true },
    });
  });

  it("removing the token also turns server-side sending off (even if it was on)", async () => {
    repo.getRaw.mockResolvedValue({
      meta_pixel_id: PIXEL,
      capi_enabled: true,
      capi_token_enc: "enc(x)",
    });
    repo.get.mockResolvedValue({});
    await svc.saveSettings({
      brand: "faitlynhair",
      user,
      input: { clear_capi_token: true },
    });
    const { fields } = repo.upsert.mock.calls[0][0];
    expect(fields).toMatchObject({
      capi_token_enc: null,
      capi_token_first4: null,
      capi_enabled: false,
    });
  });

  it("rejects 'clear the token' + 'keep server-side on' as a contradiction", async () => {
    repo.getRaw.mockResolvedValue({ meta_pixel_id: PIXEL, capi_token_enc: "enc(x)" });
    await expect(
      svc.saveSettings({
        brand: "faitlynhair",
        user,
        input: { clear_capi_token: true, capi_enabled: true },
      }),
    ).rejects.toMatchObject({ code: "CAPI_TOKEN_REQUIRED" });
  });

  it("changing the Pixel ID is one save and takes effect for both surfaces", async () => {
    repo.getRaw.mockResolvedValue({ meta_pixel_id: PIXEL, website_enabled: true, landing_enabled: true });
    repo.get.mockResolvedValue({});
    await svc.saveSettings({
      brand: "faitlynhair",
      user,
      input: { meta_pixel_id: "1234567890123456" },
    });
    const { fields } = repo.upsert.mock.calls[0][0];
    expect(fields).toEqual({ meta_pixel_id: "1234567890123456" });
  });
});

describe("getSettings", () => {
  it("never returns the encrypted token and carries the brand's hosts", async () => {
    repo.get.mockResolvedValue({ meta_pixel_id: PIXEL, has_capi_token: true, capi_token_first4: "EAAB" });
    const s = await svc.getSettings({ brand: "faitlynhair" });
    expect(s.has_capi_token).toBe(true);
    expect(s.domains).toEqual({
      website: "faitlynhair.com",
      sales: "sales.faitlynhair.com",
      display_name: "Faitlyn Hair",
    });
    expect(JSON.stringify(s)).not.toContain("capi_token_enc");
  });
});

describe("getPublicConfig", () => {
  it("returns the id only for a switched-on surface; `configured` survives a switch-off", async () => {
    repo.get.mockResolvedValue({
      meta_pixel_id: PIXEL,
      website_enabled: false,
      landing_enabled: true,
      consent_mode: "all",
    });
    const web = await svc.getPublicConfig({ brand: "faitlynhair", surface: "website" });
    expect(web).toMatchObject({ enabled: false, configured: true, pixel_id: null, consent_mode: "all" });
    const land = await svc.getPublicConfig({ brand: "faitlynhair", surface: "landing" });
    expect(land).toMatchObject({ enabled: true, configured: true, pixel_id: PIXEL });
  });

  it("is 'not configured' when the brand has no pixel at all", async () => {
    repo.get.mockResolvedValue(null);
    const r = await svc.getPublicConfig({ brand: "newbrand", surface: "landing" });
    expect(r).toMatchObject({ enabled: false, configured: false, pixel_id: null, consent_mode: "eu_uk" });
  });

  it("asks the website to send checkout signals only when server-side tracking is fully on", async () => {
    const base = { meta_pixel_id: PIXEL, website_enabled: true };
    repo.get.mockResolvedValue({ ...base, capi_enabled: true, has_capi_token: true });
    expect((await svc.getPublicConfig({ brand: "faitlynhair" })).capture_checkout_signals).toBe(true);

    svc.invalidate();
    repo.get.mockResolvedValue({ ...base, capi_enabled: true, has_capi_token: false });
    expect((await svc.getPublicConfig({ brand: "faitlynhair" })).capture_checkout_signals).toBe(false);

    svc.invalidate();
    repo.get.mockResolvedValue({ ...base, capi_enabled: false, has_capi_token: true });
    expect((await svc.getPublicConfig({ brand: "faitlynhair" })).capture_checkout_signals).toBe(false);
  });
});

describe("recordCheckoutAttribution", () => {
  const tracking = { fbp: "fb.1.1700000000000.1", event_source_url: "https://faitlynhair.com/" };

  it("stores signals only when server-side tracking is on", async () => {
    repo.get.mockResolvedValue({ meta_pixel_id: PIXEL, website_enabled: true });
    expect(
      await svc.recordCheckoutAttribution({ brand: "faitlynhair", order_id: "o1", tracking }),
    ).toBe(false);
    expect(repo.insertAttribution).not.toHaveBeenCalled();

    svc.invalidate();
    repo.get.mockResolvedValue({
      meta_pixel_id: PIXEL,
      website_enabled: true,
      capi_enabled: true,
      has_capi_token: true,
    });
    expect(
      await svc.recordCheckoutAttribution({
        brand: "faitlynhair",
        order_id: "o1",
        tracking,
        ip: "1.2.3.4",
        user_agent: "UA",
      }),
    ).toBe(true);
    expect(repo.insertAttribution).toHaveBeenCalledWith(
      expect.objectContaining({ business: "faitlynhair", order_id: "o1", fbp: tracking.fbp, client_ip: "1.2.3.4" }),
    );
  });

  it("never throws — a tracking failure must not fail an order", async () => {
    repo.get.mockRejectedValue(new Error("db down"));
    await expect(
      svc.recordCheckoutAttribution({ brand: "faitlynhair", order_id: "o1", tracking }),
    ).resolves.toBe(false);
  });

  it("does nothing without tracking signals (= visitor wasn't allowed to be tracked)", async () => {
    expect(
      await svc.recordCheckoutAttribution({ brand: "faitlynhair", order_id: "o1", tracking: undefined }),
    ).toBe(false);
    expect(repo.insertAttribution).not.toHaveBeenCalled();
  });
});

describe("onOrderPaid → server-side Purchase", () => {
  const capiRow = { meta_pixel_id: PIXEL, capi_enabled: true, capi_token_enc: `enc(${TOKEN})` };
  const attribution = {
    fbp: "fb.1.1700000000000.1",
    fbc: null,
    client_ip: "1.2.3.4",
    client_user_agent: "UA",
    event_source_url: "https://faitlynhair.com/product/x",
    capi_status: null,
  };
  const order = {
    order_number: "ORD-1",
    total_ngn: "150000.00",
    payment_plan: "full",
    sales_channel: "storefront",
    paid_at: "2026-12-01T10:00:00Z",
    delivery_address_snapshot: { city: "Lagos", country_code: "NG" },
    email: "ada@example.com",
    primary_phone: "08031234567",
    first_name: "Ada",
    last_name: "Obi",
    contact_id: "c1",
  };
  const run = () => svc.onOrderPaid({ brand: "faitlynhair", order_id: "o1" });

  it("does nothing when server-side tracking is off", async () => {
    repo.getRaw.mockResolvedValue({ ...capiRow, capi_enabled: false });
    expect(await run()).toEqual({ sent: false, reason: "capi_off" });
    expect(capi.sendEvents).not.toHaveBeenCalled();
  });

  it("does nothing without an attribution row (visitor didn't consent / no pixel signals)", async () => {
    repo.getRaw.mockResolvedValue(capiRow);
    repo.getAttribution.mockResolvedValue(null);
    expect(await run()).toEqual({ sent: false, reason: "no_attribution" });
    expect(capi.sendEvents).not.toHaveBeenCalled();
  });

  it("is idempotent — an order already reported is never sent twice (outbox is at-least-once)", async () => {
    repo.getRaw.mockResolvedValue(capiRow);
    repo.getAttribution.mockResolvedValue({ ...attribution, capi_status: "sent" });
    expect(await run()).toEqual({ sent: false, reason: "already_sent" });
    expect(capi.sendEvents).not.toHaveBeenCalled();
  });

  it("skips non-storefront channels and instalment orders, recording why", async () => {
    repo.getRaw.mockResolvedValue(capiRow);
    repo.getAttribution.mockResolvedValue(attribution);

    query.mockResolvedValueOnce({ rows: [{ ...order, sales_channel: "pos" }] });
    expect(await run()).toEqual({ sent: false, reason: "not_storefront" });
    expect(repo.markCapi).toHaveBeenLastCalledWith(expect.objectContaining({ status: "skipped" }));

    query.mockResolvedValueOnce({ rows: [{ ...order, payment_plan: "instalment" }] });
    expect(await run()).toEqual({ sent: false, reason: "instalment" });
    expect(repo.markCapi).toHaveBeenLastCalledWith(expect.objectContaining({ status: "skipped" }));
    expect(capi.sendEvents).not.toHaveBeenCalled();
  });

  it("sends one Purchase with the shared event id, hashed buyer data, and marks it sent", async () => {
    repo.getRaw.mockResolvedValue(capiRow);
    repo.getAttribution.mockResolvedValue(attribution);
    query.mockResolvedValueOnce({ rows: [order] });
    capi.sendEvents.mockResolvedValueOnce({ events_received: 1, fbtrace_id: "FB1", messages: [] });

    expect(await run()).toEqual({ sent: true });

    const arg = capi.sendEvents.mock.calls[0][0];
    expect(arg.pixelId).toBe(PIXEL);
    expect(arg.accessToken).toBe(TOKEN); // decrypted just-in-time
    const ev = arg.events[0];
    expect(ev).toMatchObject({
      event_name: "Purchase",
      event_id: "purchase_ORD-1", // == what the browser's thank-you page sends
      custom_data: { value: 150000, currency: "NGN", order_id: "ORD-1" },
      event_source_url: "https://faitlynhair.com/product/x",
    });
    expect(ev.user_data.fbp).toBe("fb.1.1700000000000.1");
    expect(JSON.stringify(ev)).not.toContain("ada@example.com");
    expect(repo.markCapi).toHaveBeenCalledWith(expect.objectContaining({ status: "sent" }));
  });

  it("records a Meta failure as 'failed' and does NOT throw (no outbox retry storm)", async () => {
    repo.getRaw.mockResolvedValue(capiRow);
    repo.getAttribution.mockResolvedValue(attribution);
    query.mockResolvedValueOnce({ rows: [order] });
    capi.sendEvents.mockRejectedValueOnce(
      Object.assign(new Error("bad"), { user_message: "Invalid OAuth access token" }),
    );

    expect(await run()).toEqual({ sent: false, reason: "meta_error" });
    expect(repo.markCapi).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", message: "Invalid OAuth access token" }),
    );
  });
});

describe("sendTestEvent", () => {
  const row = {
    meta_pixel_id: PIXEL,
    capi_token_enc: `enc(${TOKEN})`,
    test_event_code: "TEST123",
  };

  it("needs a pixel id, a token and a test code, with a clear message for each", async () => {
    repo.getRaw.mockResolvedValueOnce({});
    await expect(svc.sendTestEvent({ brand: "faitlynhair", user })).rejects.toMatchObject({ code: "PIXEL_ID_REQUIRED" });
    repo.getRaw.mockResolvedValueOnce({ meta_pixel_id: PIXEL });
    await expect(svc.sendTestEvent({ brand: "faitlynhair", user })).rejects.toMatchObject({ code: "CAPI_TOKEN_REQUIRED" });
    repo.getRaw.mockResolvedValueOnce({ meta_pixel_id: PIXEL, capi_token_enc: "enc(x)" });
    await expect(svc.sendTestEvent({ brand: "faitlynhair", user })).rejects.toMatchObject({ code: "TEST_CODE_REQUIRED" });
  });

  it("sends a PageView with the test code and records the result", async () => {
    repo.getRaw.mockResolvedValue(row);
    capi.sendEvents.mockResolvedValueOnce({ events_received: 1, fbtrace_id: "T", messages: [] });
    const r = await svc.sendTestEvent({ brand: "faitlynhair", user, source_ip: "1.1.1.1", user_agent: "UA" });
    expect(r).toMatchObject({ ok: true, events_received: 1 });
    const arg = capi.sendEvents.mock.calls[0][0];
    expect(arg.testEventCode).toBe("TEST123");
    expect(arg.events[0].event_name).toBe("PageView");
    expect(repo.recordTest).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
  });

  it("records a failed test (so the modal can show why) and rethrows", async () => {
    repo.getRaw.mockResolvedValue(row);
    capi.sendEvents.mockRejectedValueOnce(
      Object.assign(new Error("x"), { user_message: "Invalid OAuth access token" }),
    );
    await expect(svc.sendTestEvent({ brand: "faitlynhair", user })).rejects.toThrow();
    expect(repo.recordTest).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, message: "Invalid OAuth access token" }),
    );
  });
});
