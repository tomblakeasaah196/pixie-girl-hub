"use strict";

const {
  saveSchema,
  checkoutTracking,
  parsePublicQuery,
} = require("../../../src/modules/brand_tracking/tracking.validator");

describe("brand_tracking validator — save", () => {
  it("strips noise from a pasted Pixel ID", () => {
    const r = saveSchema.parse({ meta_pixel_id: " ID: 2190 6556 78008533 " });
    expect(r.meta_pixel_id).toBe("2190655678008533");
  });

  it("allows an empty id (clearing it) but rejects a short one", () => {
    expect(saveSchema.parse({ meta_pixel_id: "" }).meta_pixel_id).toBe("");
    expect(() => saveSchema.parse({ meta_pixel_id: "12345" })).toThrow();
  });

  it("is partial — one switch can be saved on its own", () => {
    expect(saveSchema.parse({ website_enabled: true })).toEqual({ website_enabled: true });
  });

  it("rejects unknown keys, a bad consent mode and a too-short token", () => {
    expect(() => saveSchema.parse({ pixel: "1" })).toThrow();
    expect(() => saveSchema.parse({ consent_mode: "sometimes" })).toThrow();
    expect(() => saveSchema.parse({ capi_token: "short" })).toThrow();
    expect(saveSchema.parse({ capi_token: "x".repeat(40) }).capi_token).toHaveLength(40);
  });
});

describe("brand_tracking validator — checkout signals", () => {
  const fbp = "fb.1.1700000000000.1234567890";
  const fbc = "fb.1.1700000000000.IwAR0abc_def-ghi";

  it("accepts Meta-format cookies and a landing URL", () => {
    expect(
      checkoutTracking.parse({ fbp, fbc, event_source_url: "https://faitlynhair.com/product/x" }),
    ).toMatchObject({ fbp, fbc });
    expect(checkoutTracking.parse({ event_source_url: "https://faitlynhair.com/" })).toBeTruthy();
  });

  it("rejects free-form values — this lands in a table we forward to Meta", () => {
    expect(() => checkoutTracking.parse({ fbp: "not-a-cookie" })).toThrow();
    expect(() => checkoutTracking.parse({ fbc: "fb.1.12.x" })).toThrow();
    expect(() => checkoutTracking.parse({ event_source_url: "javascript:alert(1)" })).toThrow();
    expect(() => checkoutTracking.parse({ email: "a@b.co" })).toThrow();
  });
});

describe("brand_tracking validator — public query", () => {
  it("defaults to the website surface and accepts landing", () => {
    expect(parsePublicQuery({})).toEqual({ surface: "website" });
    expect(parsePublicQuery({ surface: "landing" })).toEqual({ surface: "landing" });
    expect(() => parsePublicQuery({ surface: "admin" })).toThrow();
  });
});

describe("storefront checkout schema — tracking never blocks an order", () => {
  const { checkoutSchema } = require("../../../src/modules/storefront/storefront.validator");
  const base = { contact: { email: "ada@example.com" } };

  it("keeps a valid tracking block", () => {
    const r = checkoutSchema.parse({
      ...base,
      tracking: { fbp: "fb.1.1700000000000.123", event_source_url: "https://faitlynhair.com/" },
    });
    expect(r.tracking).toMatchObject({ fbp: "fb.1.1700000000000.123" });
  });

  it("silently drops a malformed block instead of failing checkout", () => {
    const r = checkoutSchema.parse({
      ...base,
      tracking: { fbp: "garbage", surprise: true },
    });
    expect(r.tracking).toBeUndefined();
    expect(r.contact.email).toBe("ada@example.com");
  });

  it("still accepts last-touch utm tags the storefront now forwards", () => {
    const r = checkoutSchema.parse({
      ...base,
      utm: { utm_source: "facebook", utm_medium: "paid_social", utm_campaign: "dec_sale" },
    });
    expect(r.utm).toEqual({ utm_source: "facebook", utm_medium: "paid_social", utm_campaign: "dec_sale" });
  });
});
