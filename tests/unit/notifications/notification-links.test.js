"use strict";

/**
 * A notification must open the screen it is about — under the right business.
 *
 * Reported: clicking a push or a bell notification sometimes landed on the
 * wrong page, or on the right page in its empty state. Three causes on the
 * server side, each pinned here:
 *   1. links pointing at routes / tabs the admin app doesn't have
 *      (`/intercompany`, `?tab=approvals`, Social's removed `?tab=board`…);
 *   2. push sending the raw action_url, so a notice that only named its
 *      record (the deep link resolved in notify()) opened /notifications;
 *   3. no business on the link, so a Faitlyn record opened while the app sat
 *      on Pixie Girl was fetched under the wrong business.
 */

const fs = require("fs");
const path = require("path");
const { URLSearchParams } = require("url");

const mockEmit = jest.fn();
const mockSendToUser = jest.fn(async () => {});
const mockQuery = jest.fn();

jest.mock("../../../src/config/database", () => ({
  query: (...args) => mockQuery(...args),
}));
jest.mock("../../../src/realtime/emitter", () => ({
  getBroadcaster: () => ({ to: () => ({ emit: mockEmit }) }),
}));
jest.mock("../../../src/realtime/rooms", () => ({
  ROOMS: { user_notifications: (id) => `user:${id}:notifications` },
}));
jest.mock("../../../src/shared/push/push.service", () => ({
  sendToUser: (...args) => mockSendToUser(...args),
}));

const {
  deepLinkFor,
  withBrand,
  ROUTES,
} = require("../../../src/shared/links/deep-links");
const notifications = require("../../../src/services/notifications.service");

const ADMIN = path.join(__dirname, "../../../apps/admin/src");
const ID = "00000000-0000-0000-0000-000000000001";

/** The slice of `src` from the bracket at `openIdx` to its match. */
function balanced(src, openIdx, open, close) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(openIdx, i + 1);
  }
  return "";
}

/**
 * The tab keys a page really accepts: the literals in its useUrlTab(...)
 * allow-list (and any TABS-style constant it names), its TABS / TAB_IDS
 * declaration, and `{ key, label }` tab objects. Strict on purpose — a loose
 * "the word appears somewhere in the file" check would have passed
 * `?tab=approvals` on Org & Workflow, which has no such tab.
 */
function tabUniverse(src) {
  const regions = [];
  for (const m of src.matchAll(/useUrlTab(?:<[^>]*>)?\(/g)) {
    const args = balanced(src, m.index + m[0].length - 1, "(", ")");
    regions.push(args);
    for (const [, name] of args.matchAll(/\b([A-Z][A-Z_]{2,})\b/g)) {
      const decl = new RegExp(`const ${name}\\b[^=]*=\\s*\\[`).exec(src);
      if (decl) regions.push(balanced(src, decl.index + decl[0].length - 1, "[", "]"));
    }
  }
  for (const name of ["TABS", "TAB_IDS"]) {
    const decl = new RegExp(`const ${name}\\b[^=]*=\\s*\\[`).exec(src);
    if (decl) regions.push(balanced(src, decl.index + decl[0].length - 1, "[", "]"));
  }
  const keys = new Set();
  for (const r of regions) for (const [, k] of r.matchAll(/"([^"]+)"/g)) keys.add(k);
  for (const [, k] of src.matchAll(/\{\s*key:\s*"([^"]+)",\s*label:/g)) keys.add(k);
  return keys;
}

beforeEach(() => {
  jest.clearAllMocks();
  // isChannelEnabled → no preference row (enabled); the INSERT → a row.
  mockQuery.mockImplementation(async (sql) =>
    /INSERT INTO shared\.notifications/.test(sql)
      ? { rows: [{ notification_id: "n-1", created_at: "2026-10-19T20:30:00Z" }] }
      : { rows: [] },
  );
});

describe("withBrand — the link carries its business", () => {
  test("adds ?brand= / &brand=, keeping the hash", () => {
    expect(withBrand("/sales/orders/o-1", "faitlynhair")).toBe(
      "/sales/orders/o-1?brand=faitlynhair",
    );
    expect(withBrand("/stock?tab=adjustments&adjustment=a-1", "pixiegirl")).toBe(
      "/stock?tab=adjustments&adjustment=a-1&brand=pixiegirl",
    );
    expect(withBrand("/help/notes#top", "pixiegirl")).toBe(
      "/help/notes?brand=pixiegirl#top",
    );
  });

  test("leaves alone what it must not touch", () => {
    expect(withBrand("/sales?brand=faitlynhair", "pixiegirl")).toBe(
      "/sales?brand=faitlynhair",
    );
    expect(withBrand("https://evil.example/x", "pixiegirl")).toBe(
      "https://evil.example/x",
    );
    expect(withBrand("/sales", null)).toBe("/sales");
    expect(withBrand("/sales", "bad brand!")).toBe("/sales");
    expect(withBrand(null, "pixiegirl")).toBe(null);
  });
});

describe("deep links point at screens that exist", () => {
  // Every route the admin router declares (children are relative to "/").
  const routerSrc = fs.readFileSync(path.join(ADMIN, "router.tsx"), "utf8");
  const routePatterns = [...routerSrc.matchAll(/path: "([^"]+)"/g)]
    .map((m) => m[1])
    .filter((p) => p !== "*")
    .map((p) => (p.startsWith("/") ? p : `/${p}`))
    .map((p) => new RegExp(`^${p.replace(/:[A-Za-z]+/g, "[^/]+")}$`));

  // Pages whose `?tab=` keys the links rely on.
  const PAGE_FOR = {
    "/stock": "pages/stock/StockPage.tsx",
    "/cash-requests": "pages/cash-requests/CashRequestsPage.tsx",
    "/purchasing": "pages/purchasing/PurchasingPage.tsx",
    "/pricing": "pages/pricing/PricingPage.tsx",
    "/social": "pages/social/SocialPage.tsx",
    "/catalogue": "pages/catalogue/CataloguePage.tsx",
    "/service-jobs": "pages/service-jobs/ServiceJobsPage.tsx",
    "/workspace": "pages/workspace/WorkspacePage.tsx",
    "/org-workflow": "pages/OrgWorkflowPage.tsx",
    "/stylists": "pages/stylists/StylistsPage.tsx",
  };

  test.each(Object.keys(ROUTES))("%s → a real route and a real tab", (type) => {
    const link = deepLinkFor(type, ID);
    expect(link).toBeTruthy();
    const [pathname, search = ""] = link.split("?");
    expect(routePatterns.some((re) => re.test(pathname))).toBe(true);

    const tab = new URLSearchParams(search).get("tab");
    if (tab) {
      expect(PAGE_FOR[pathname]).toBeDefined();
      const page = fs.readFileSync(path.join(ADMIN, PAGE_FOR[pathname]), "utf8");
      expect([...tabUniverse(page)]).toContain(tab);
    }
  });

  test("the tab check is strict: it rejects the tabs that used to break", () => {
    const org = fs.readFileSync(path.join(ADMIN, PAGE_FOR["/org-workflow"]), "utf8");
    const social = fs.readFileSync(path.join(ADMIN, PAGE_FOR["/social"]), "utf8");
    expect(tabUniverse(org).has("approvals")).toBe(false);
    expect(tabUniverse(org).has("pending")).toBe(true);
    expect(tabUniverse(social).has("board")).toBe(false);
  });

  test("the fixed homes", () => {
    expect(deepLinkFor("sales_order", ID)).toBe(`/sales/orders/${ID}`);
    expect(deepLinkFor("workflow_instance", ID)).toBe(
      `/org-workflow?tab=pending&instance=${ID}`,
    );
    expect(deepLinkFor("social_post", ID)).toBe(`/social?tab=calendar&post=${ID}`);
    expect(deepLinkFor("price_change", ID)).toBe(`/pricing?tab=proposals&change=${ID}`);
    expect(deepLinkFor("intercompany_transactions", ID)).toBe("/org-workflow?tab=pending");
    expect(deepLinkFor("shared.stylist_payouts", ID)).toBe("/stylists?tab=Payouts");
    expect(deepLinkFor("calendar_event", ID)).toBe("/workspace?tab=calendar");
  });
});

describe("notify() — push opens the resolved link, under its business", () => {
  test("a notice that only names its record pushes that record's link, not /notifications", async () => {
    await notifications.notify({
      user_id: "u-1",
      business: "faitlynhair",
      type: "approval_request",
      title: "Approve stock write-off",
      reference_type: "stock_adjustment",
      reference_id: "adj-1",
    });

    expect(mockSendToUser).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "/stock?tab=adjustments&adjustment=adj-1&brand=faitlynhair",
      }),
    );
  });

  test("an explicit action_url still wins, and is tagged with the business", async () => {
    await notifications.notify({
      user_id: "u-1",
      business: "faitlynhair",
      type: "order_overpaid",
      title: "Overpayment on FLH-SO-0153",
      reference_type: "sales_order",
      reference_id: "o-153",
      action_url: "/sales/orders/o-153",
    });

    expect(mockSendToUser.mock.calls[0][0].url).toBe(
      "/sales/orders/o-153?brand=faitlynhair",
    );
  });

  test("the live toast carries the business and the row's id", async () => {
    await notifications.notify({
      user_id: "u-1",
      business: "pixiegirl",
      type: "order_paid",
      title: "Order paid",
      reference_type: "sales_order",
      reference_id: "o-9",
    });

    expect(mockEmit).toHaveBeenCalledWith(
      "notification:new",
      expect.objectContaining({
        id: "n-1",
        notification_id: "n-1",
        business: "pixiegirl",
        reference_type: "sales_order",
        reference_id: "o-9",
        action_url: "/sales/orders/o-9",
      }),
    );
  });

  test("the stored link stays clean — the business rides in its own column", async () => {
    await notifications.notify({
      user_id: "u-1",
      business: "faitlynhair",
      type: "order_paid",
      title: "Order paid",
      action_url: "/sales/orders/o-2",
    });

    const insert = mockQuery.mock.calls.find(([sql]) => /INSERT INTO/.test(sql));
    expect(insert[1]).toContain("/sales/orders/o-2");
    expect(insert[1]).toContain("faitlynhair");
  });
});

describe("the bell can span every business", () => {
  const controller = require("../../../src/shared/notifications/notifications.controller");

  test("business=all lists across businesses; nothing → the active one", async () => {
    const list = jest.spyOn(notifications, "list").mockResolvedValue({
      data: [],
      page: 1,
      page_size: 30,
      total: 0,
    });
    const res = { json: jest.fn() };

    await controller.list(
      { user: { user_id: "u-1" }, brand: "pixiegirl", query: { business: "all" } },
      res,
    );
    expect(list.mock.calls[0][0].business).toBeNull();

    await controller.list(
      { user: { user_id: "u-1" }, brand: "pixiegirl", query: {} },
      res,
    );
    expect(list.mock.calls[1][0].business).toBe("pixiegirl");
  });

  test("unread count and read-all honour the same scope", async () => {
    const unread = jest.spyOn(notifications, "unreadCount").mockResolvedValue(3);
    const readAll = jest.spyOn(notifications, "markAllRead").mockResolvedValue({ marked: 3 });
    const res = { json: jest.fn() };

    await controller.unreadCount(
      { user: { user_id: "u-1" }, brand: "pixiegirl", query: { business: "all" } },
      res,
    );
    await controller.markAllRead(
      { user: { user_id: "u-1" }, brand: "pixiegirl", body: { business: "all" } },
      res,
    );

    expect(unread.mock.calls[0][0].business).toBeNull();
    expect(readAll.mock.calls[0][0].business).toBeNull();
  });
});
