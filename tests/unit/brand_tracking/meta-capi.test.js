"use strict";

const mockConfig = { META_CAPI_GRAPH_VERSION: "v25.0" };
jest.mock("../../../src/config/env", () => ({ config: mockConfig }));

const crypto = require("crypto");
const capi = require("../../../src/services/meta-capi.service");

const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");

describe("meta-capi — hashing (Meta normalisation rules)", () => {
  it("hashes email lower-cased and trimmed", () => {
    expect(capi.hashEmail("  Ada@Example.COM ")).toBe(sha("ada@example.com"));
    expect(capi.hashEmail("   ")).toBeUndefined();
    expect(capi.hashEmail(null)).toBeUndefined();
  });

  it("normalises a Nigerian local phone to 234…, leaves international as digits", () => {
    expect(capi.hashPhone("0803 123 4567")).toBe(sha("2348031234567"));
    expect(capi.hashPhone("+234 803 123 4567")).toBe(sha("2348031234567"));
    expect(capi.hashPhone("+44 7700 900123")).toBe(sha("447700900123"));
    expect(capi.hashPhone("")).toBeUndefined();
  });

  it("hashes names / city as lower-case letters only", () => {
    expect(capi.hashText("Ada-Lovelace Jr.")).toBe(sha("adalovelacejr"));
    expect(capi.hashText("Ibadàn")).toBe(sha("ibadàn"));
    expect(capi.hashText("123")).toBeUndefined();
  });

  it("hashes only a 2-letter country code", () => {
    expect(capi.hashCountry("NG")).toBe(sha("ng"));
    expect(capi.hashCountry("Nigeria")).toBeUndefined();
  });
});

describe("meta-capi — payloads", () => {
  it("user_data: hashes PII, sends fbp/fbc/ip/UA unhashed, drops empties", () => {
    const ud = capi.buildUserData({
      email: "ada@example.com",
      phone: "08031234567",
      first_name: "Ada",
      city: "Lagos",
      country_code: "NG",
      fbp: "fb.1.1700000000000.123456",
      fbc: "fb.1.1700000000000.AbCd",
      client_ip: "102.89.1.1",
      client_user_agent: "Mozilla/5.0",
      external_id: "contact-1",
    });
    expect(ud.em).toEqual([sha("ada@example.com")]);
    expect(ud.ph).toEqual([sha("2348031234567")]);
    expect(ud.fn).toEqual([sha("ada")]);
    expect(ud.ct).toEqual([sha("lagos")]);
    expect(ud.country).toEqual([sha("ng")]);
    expect(ud.external_id).toEqual([sha("contact-1")]);
    expect(ud.fbp).toBe("fb.1.1700000000000.123456");
    expect(ud.fbc).toBe("fb.1.1700000000000.AbCd");
    expect(ud.client_ip_address).toBe("102.89.1.1");
    expect(ud.client_user_agent).toBe("Mozilla/5.0");
    expect(ud.ln).toBeUndefined();
    expect(JSON.stringify(ud)).not.toContain("ada@example.com");
  });

  it("purchase event id is purchase_<order number> — the browser must match it", () => {
    expect(capi.purchaseEventId("ORD-2026-0042")).toBe("purchase_ORD-2026-0042");
    const ev = capi.buildPurchaseEvent({
      order_number: "ORD-2026-0042",
      value_ngn: "125000.50",
      event_time: 1_700_000_000.9,
      event_source_url: "https://faitlynhair.com/product/x",
      user: { email: "ada@example.com" },
    });
    expect(ev).toMatchObject({
      event_name: "Purchase",
      event_id: "purchase_ORD-2026-0042",
      event_time: 1_700_000_000,
      action_source: "website",
      event_source_url: "https://faitlynhair.com/product/x",
      custom_data: {
        value: 125000.5,
        currency: "NGN",
        order_id: "ORD-2026-0042",
        surface: "website",
      },
    });
  });
});

describe("meta-capi — sendEvents", () => {
  const ok = (json) => ({ ok: true, status: 200, json: async () => json });
  const events = [{ event_name: "PageView" }];

  it("refuses to run without a pixel id and token", async () => {
    await expect(
      capi.sendEvents({ pixelId: "", accessToken: "x", events }),
    ).rejects.toMatchObject({ code: "CAPI_NOT_CONFIGURED" });
    await expect(
      capi.sendEvents({ pixelId: "123", accessToken: "", events }),
    ).rejects.toMatchObject({ code: "CAPI_NOT_CONFIGURED" });
  });

  it("keeps the access token in the body, never in the URL", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(ok({ events_received: 1, fbtrace_id: "T1" }));
    const r = await capi.sendEvents({
      pixelId: "2190655678008533",
      accessToken: "SECRET_TOKEN_VALUE_1234567890",
      events,
      testEventCode: " TEST123 ",
      fetchImpl,
    });
    expect(r).toEqual({ events_received: 1, fbtrace_id: "T1", messages: [] });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toMatch(/^https:\/\/graph\.facebook\.com\/v[0-9.]+\/2190655678008533\/events$/);
    expect(url).not.toContain("SECRET_TOKEN");
    const body = JSON.parse(init.body);
    expect(body.access_token).toBe("SECRET_TOKEN_VALUE_1234567890");
    expect(body.test_event_code).toBe("TEST123");
    expect(body.data).toEqual(events);
    expect(init.signal).toBeDefined();
  });

  it("honours META_CAPI_GRAPH_VERSION", async () => {
    mockConfig.META_CAPI_GRAPH_VERSION = "v99.0";
    try {
      const fetchImpl = jest.fn().mockResolvedValue(ok({ events_received: 1 }));
      await capi.sendEvents({ pixelId: "123456789", accessToken: "t".repeat(24), events, fetchImpl });
      expect(fetchImpl.mock.calls[0][0]).toContain("/v99.0/123456789/events");
    } finally {
      mockConfig.META_CAPI_GRAPH_VERSION = "v25.0";
    }
  });

  it("surfaces Meta's own message when it rejects (bad token etc.)", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { message: "Invalid OAuth access token", code: 190, fbtrace_id: "ABC" },
      }),
    });
    await expect(
      capi.sendEvents({ pixelId: "123456789", accessToken: "t".repeat(24), events, fetchImpl }),
    ).rejects.toMatchObject({
      code: "CAPI_REJECTED",
      user_message: "Invalid OAuth access token",
    });
  });

  it("maps a network failure to CAPI_UNREACHABLE", async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error("ECONNRESET"));
    await expect(
      capi.sendEvents({ pixelId: "123456789", accessToken: "t".repeat(24), events, fetchImpl }),
    ).rejects.toMatchObject({ code: "CAPI_UNREACHABLE" });
  });
});
