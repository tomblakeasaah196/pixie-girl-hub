"use strict";

/**
 * Home → Signature "featured products": the API is the real gate on the
 * 8-product cap (the Studio picker only enforces it in the UI).
 */

const {
  pageDraftSchema,
  FEATURED_PRODUCTS_MAX,
} = require("../../../src/modules/storefront_studio/studio.validator");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ids = (count) => Array.from({ length: count }, (_, n) => id(n + 1));

const home = (productIds, extra = {}) => ({
  page_key: "home",
  template_key: "home_v1",
  url_path: "/",
  slots: {
    signature: {
      eyebrow: "Signature collection",
      heading: "The house edit",
      ...(productIds === undefined ? {} : { product_ids: productIds }),
    },
  },
  ...extra,
});

const parse = (page) => pageDraftSchema.safeParse(page);
const messages = (r) => r.error.issues.map((i) => i.message).join(" | ");

describe("pageDraftSchema — signature.product_ids", () => {
  test("cap is 8", () => {
    expect(FEATURED_PRODUCTS_MAX).toBe(8);
  });

  test("a home page with no picks (key absent) saves — the carousel stays automatic", () => {
    expect(parse(home(undefined)).success).toBe(true);
  });

  test("an empty list saves (clears the curation)", () => {
    expect(parse(home([])).success).toBe(true);
  });

  test("1 through 8 picks save, and keep their order", () => {
    for (const n of [1, 5, 8]) {
      const r = parse(home(ids(n)));
      expect(r.success).toBe(true);
      expect(r.data.slots.signature.product_ids).toEqual(ids(n));
    }
  });

  test("a 9th pick is rejected", () => {
    const r = parse(home(ids(9)));
    expect(r.success).toBe(false);
    expect(messages(r)).toMatch(/at most 8/i);
    expect(r.error.issues[0].path).toEqual(["slots", "signature", "product_ids"]);
  });

  test("the same product twice is rejected", () => {
    const r = parse(home([id(1), id(2), id(1)]));
    expect(r.success).toBe(false);
    expect(messages(r)).toMatch(/only be picked once/i);
  });

  test("duplicates are caught case-insensitively", () => {
    const lower = "abcdefab-abcd-4abc-8abc-abcdefabcdef";
    const r = parse(home([lower, lower.toUpperCase()]));
    // identical hex in a different case is still the same id
    expect(r.success).toBe(false);
    expect(messages(r)).toMatch(/only be picked once/i);
  });

  test("non-ids (slugs, numbers, objects) are rejected", () => {
    expect(parse(home(["signature-pixie-pink"])).success).toBe(false);
    expect(parse(home([123])).success).toBe(false);
    expect(parse(home([{ styled_id: id(1) }])).success).toBe(false);
    expect(parse(home("not-a-list")).success).toBe(false);
  });

  test("only the HOME page is checked — other pages are untouched", () => {
    const page = home(ids(12), { page_key: "about", url_path: "/about" });
    expect(parse(page).success).toBe(true);
  });

  test("a home page without a signature group still saves", () => {
    const r = parse({
      page_key: "home",
      template_key: "home_v1",
      url_path: "/",
      slots: { hero: { heading: "Hair" } },
    });
    expect(r.success).toBe(true);
  });
});
