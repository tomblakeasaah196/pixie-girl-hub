"use strict";

/**
 * "Show on website" switch for a LIVE styled product (sold, but not listed).
 *
 *  - service: only a live product can be toggled; same-state is a no-op (no
 *    write, no audit); a real flip writes, audits with the right action key and
 *    emits an event.
 *
 * (Repo SQL — the live-only guard and the list filter — is in
 * styled-website-visibility-repo.test.js.)
 */

const mockRepo = {
  getById: jest.fn(),
  setWebsiteVisibility: jest.fn(),
};
jest.mock("../../../src/modules/catalogue/styled.repo", () => mockRepo);
jest.mock("../../../src/modules/catalogue/styled_variants.repo", () => ({}));

const mockAudit = jest.fn(async () => {});
jest.mock("../../../src/middleware/audit", () => ({
  audit: (...args) => mockAudit(...args),
}));
jest.mock("../../../src/modules/catalogue/catalogue.events", () => ({
  emit: jest.fn(),
}));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(),
  query: jest.fn(),
}));

const service = require("../../../src/modules/catalogue/styled.service");
const events = require("../../../src/modules/catalogue/catalogue.events");
const { NotFoundError, AppError } = require("../../../src/utils/errors");

const user = { user_id: "user-1" };
const call = (visible) =>
  service.setWebsiteVisibility({
    brand: "pixiegirl",
    user,
    request_id: "req-1",
    id: "sty-1",
    visible,
  });

beforeEach(() => {
  jest.clearAllMocks();
});

describe("styled.service.setWebsiteVisibility", () => {
  test("404s when the styled product does not exist", async () => {
    mockRepo.getById.mockResolvedValueOnce(null);
    await expect(call(false)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockRepo.setWebsiteVisibility).not.toHaveBeenCalled();
  });

  test.each(["draft", "archived"])(
    "refuses a %s product (only live products have a website switch)",
    async (status) => {
      mockRepo.getById.mockResolvedValueOnce({
        styled_id: "sty-1",
        status,
        is_visible_storefront: false,
      });
      const err = await call(true).catch((e) => e);
      expect(err).toBeInstanceOf(AppError);
      expect(err.code).toBe("STYLED_NOT_LIVE");
      expect(err.http_status).toBe(409);
      expect(mockRepo.setWebsiteVisibility).not.toHaveBeenCalled();
      expect(mockAudit).not.toHaveBeenCalled();
    },
  );

  test("is a no-op when already in the requested state", async () => {
    const row = {
      styled_id: "sty-1",
      status: "live",
      is_visible_storefront: false,
    };
    mockRepo.getById.mockResolvedValueOnce(row);
    await expect(call(false)).resolves.toBe(row);
    expect(mockRepo.setWebsiteVisibility).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  test("hides a visible live product: writes, audits, emits", async () => {
    mockRepo.getById.mockResolvedValueOnce({
      styled_id: "sty-1",
      status: "live",
      is_visible_storefront: true,
    });
    const updated = {
      styled_id: "sty-1",
      status: "live",
      is_visible_storefront: false,
    };
    mockRepo.setWebsiteVisibility.mockResolvedValueOnce(updated);

    await expect(call(false)).resolves.toBe(updated);

    expect(mockRepo.setWebsiteVisibility).toHaveBeenCalledWith({
      brand: "pixiegirl",
      id: "sty-1",
      visible: false,
    });
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit.mock.calls[0][0]).toEqual({
      business: "pixiegirl",
      user_id: "user-1",
      action_key: "catalogue.styled.hide_from_website",
      target_type: "styled_product",
      target_id: "sty-1",
      before: { is_visible_storefront: true },
      after: { is_visible_storefront: false },
      request_id: "req-1",
    });
    expect(events.emit).toHaveBeenCalledWith(
      "styled.website_visibility_changed",
      {
        brand: "pixiegirl",
        id: "sty-1",
        visible: false,
      },
    );
  });

  test("shows a hidden live product with the show_on_website audit key", async () => {
    mockRepo.getById.mockResolvedValueOnce({
      styled_id: "sty-1",
      status: "live",
      is_visible_storefront: false,
    });
    mockRepo.setWebsiteVisibility.mockResolvedValueOnce({
      styled_id: "sty-1",
      status: "live",
      is_visible_storefront: true,
    });
    await call(true);
    expect(mockAudit.mock.calls[0][0].action_key).toBe(
      "catalogue.styled.show_on_website",
    );
  });

  test("404s if the guarded write finds nothing (raced to draft/deleted)", async () => {
    mockRepo.getById.mockResolvedValueOnce({
      styled_id: "sty-1",
      status: "live",
      is_visible_storefront: true,
    });
    mockRepo.setWebsiteVisibility.mockResolvedValueOnce(null);
    await expect(call(false)).rejects.toBeInstanceOf(NotFoundError);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});
