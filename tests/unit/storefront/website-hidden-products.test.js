"use strict";

/**
 * A live styled product with "Show on website" OFF is sold by staff but must be
 * invisible AND unbuyable on the public storefront.
 *
 *  - storefront.repo: public bundle list/detail withhold a bundle that holds a
 *    hidden product, and bundleHasHiddenComponent reads that same predicate.
 *  - cart.service.addStorefrontItem: a hidden product / a bundle containing one
 *    is refused as "no longer available" (same 404 as a missing product).
 *
 * (The bag + checkout re-validation is covered in quote-cart-usd.test.js.)
 */

jest.mock("../../../src/config/database", () => {
  const query = jest.fn(async () => ({ rows: [] }));
  return {
    query,
    transaction: jest.fn(),
    ex: (c) => (c ? c.query.bind(c) : query),
  };
});

const mockCartRepo = {
  findCartById: jest.fn(),
  upsertCartItem: jest.fn(async ({ item }) => item),
  updateCart: jest.fn(async () => ({})),
};
jest.mock("../../../src/modules/storefront/cart.repo", () => mockCartRepo);

const mockStyledRepo = { getById: jest.fn() };
jest.mock("../../../src/modules/catalogue/styled.repo", () => mockStyledRepo);
const mockVariantsRepo = { listVariants: jest.fn() };
jest.mock(
  "../../../src/modules/catalogue/styled_variants.repo",
  () => mockVariantsRepo,
);
jest.mock("../../../src/modules/retention/bundle.service", () => ({
  getBundle: jest.fn(async () => ({ effective_price_ngn: 50000 })),
}));
jest.mock("../../../src/modules/catalogue/retail-resolver", () => ({
  resolveSellableVariants: jest.fn(async () => new Map()),
}));

const db = require("../../../src/config/database");
const storefrontRepo = require("../../../src/modules/storefront/storefront.repo");
const cart = require("../../../src/modules/storefront/cart.service");

const lastSql = () => db.query.mock.calls[db.query.mock.calls.length - 1][0];

beforeEach(() => {
  jest.clearAllMocks();
  db.query.mockImplementation(async () => ({ rows: [] }));
  mockCartRepo.findCartById.mockResolvedValue({
    cart_id: "cart-1",
    business: "pixiegirl",
    status: "active",
  });
});

describe("storefront.repo bundles withhold a hidden component", () => {
  test("listBundles excludes bundles with a live-but-hidden styled component", async () => {
    await storefrontRepo.listBundles({ brand: "pixiegirl" });
    const sql = lastSql();
    expect(sql).toMatch(/AND NOT EXISTS \(/);
    expect(sql).toContain("hsp.status = 'live'");
    expect(sql).toContain("hsp.is_visible_storefront = false");
    expect(sql).toContain("hsp.is_deleted = false");
  });

  test("getBundleByCode applies the same predicate", async () => {
    await storefrontRepo.getBundleByCode({ brand: "pixiegirl", code: "KIT" });
    const sql = lastSql();
    expect(sql).toMatch(/AND NOT EXISTS \(/);
    expect(sql).toContain("hsp.is_visible_storefront = false");
  });

  test("the predicate is scoped to LIVE components (draft behaviour unchanged)", async () => {
    await storefrontRepo.listBundles({ brand: "pixiegirl" });
    // a draft component also has visible=false; it must not trigger the rule
    expect(lastSql()).toContain("hsp.status = 'live'");
  });

  test("bundleHasHiddenComponent reflects the EXISTS result", async () => {
    db.query.mockResolvedValueOnce({ rows: [{ hidden: true }] });
    await expect(
      storefrontRepo.bundleHasHiddenComponent({
        brand: "pixiegirl",
        bundle_id: "b1",
      }),
    ).resolves.toBe(true);

    db.query.mockResolvedValueOnce({ rows: [{ hidden: false }] });
    await expect(
      storefrontRepo.bundleHasHiddenComponent({
        brand: "pixiegirl",
        bundle_id: "b1",
      }),
    ).resolves.toBe(false);

    db.query.mockResolvedValueOnce({ rows: [] });
    await expect(
      storefrontRepo.bundleHasHiddenComponent({
        brand: "pixiegirl",
        bundle_id: "gone",
      }),
    ).resolves.toBe(false);
  });
});

describe("cart.service.addStorefrontItem — public add-to-cart", () => {
  const styledItem = { styled_variant_id: "sv-1", quantity: 1 };
  const setStyled = (over = {}) => {
    db.query.mockImplementation(async (sql) =>
      String(sql).includes("styled_product_variants")
        ? { rows: [{ styled_id: "sty-1" }] }
        : { rows: [] },
    );
    mockVariantsRepo.listVariants.mockResolvedValue([
      {
        styled_variant_id: "sv-1",
        effective_price_ngn: "380000",
        colour_name: "Natural",
        size_label: "M",
      },
    ]);
    mockStyledRepo.getById.mockResolvedValue({
      styled_id: "sty-1",
      name: "Bone Straight",
      status: "live",
      is_visible_storefront: true,
      is_deleted: false,
      retail_price_ngn: "350000",
      ...over,
    });
  };

  test("adds a live, visible product", async () => {
    setStyled();
    await cart.addStorefrontItem({
      business: "pixiegirl",
      cart_id: "cart-1",
      item: styledItem,
    });
    expect(mockCartRepo.upsertCartItem).toHaveBeenCalledTimes(1);
  });

  test("refuses a live product that is hidden from the website", async () => {
    setStyled({ is_visible_storefront: false });
    const err = await cart
      .addStorefrontItem({
        business: "pixiegirl",
        cart_id: "cart-1",
        item: styledItem,
      })
      .catch((e) => e);
    expect(err.code).toBe("VARIANT_NOT_FOUND");
    expect(err.http_status).toBe(404);
    expect(mockCartRepo.upsertCartItem).not.toHaveBeenCalled();
  });

  test("still refuses a draft (existing behaviour)", async () => {
    setStyled({ status: "draft", is_visible_storefront: false });
    await expect(
      cart.addStorefrontItem({
        business: "pixiegirl",
        cart_id: "cart-1",
        item: styledItem,
      }),
    ).rejects.toMatchObject({ code: "VARIANT_NOT_FOUND" });
  });

  const bundleItem = { bundle_id: "b1", quantity: 1 };
  const setBundle = (hidden) => {
    db.query.mockImplementation(async (sql) => {
      const s = String(sql);
      if (s.includes("hbp.bundle_id")) return { rows: [{ hidden }] };
      if (s.includes("bundle_offers"))
        return {
          rows: [
            {
              bundle_id: "b1",
              display_name: "Kit",
              bundle_price_ngn: "50000",
              hero_image_url: null,
            },
          ],
        };
      return { rows: [] };
    });
  };

  test("adds a bundle with only website-visible products", async () => {
    setBundle(false);
    await cart.addStorefrontItem({
      business: "pixiegirl",
      cart_id: "cart-1",
      item: bundleItem,
    });
    expect(mockCartRepo.upsertCartItem).toHaveBeenCalledTimes(1);
  });

  test("refuses a bundle that contains a hidden-from-website product", async () => {
    setBundle(true);
    const err = await cart
      .addStorefrontItem({
        business: "pixiegirl",
        cart_id: "cart-1",
        item: bundleItem,
      })
      .catch((e) => e);
    expect(err.code).toBe("BUNDLE_NOT_FOUND");
    expect(err.http_status).toBe(404);
    expect(mockCartRepo.upsertCartItem).not.toHaveBeenCalled();
  });
});
