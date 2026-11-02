"use strict";

// Regression guard: "the app is telling people to login to make payment".
//
// A staff-minted pay link (the order's Pay Link, Quick Sale's in-store QR)
// passes no return URL, and the gateway used to send the buyer — AFTER they
// had paid — to `${APP_URL}/pay/callback`. No app serves that path, so the
// hub showed them the staff sign-in page. The default return is now the
// order's own pay page; `/pay/callback` is only the last resort (and the hub
// SPA now answers it with a public "thank you" page).

const ORDER = {
  order_id: "ord-1",
  order_number: "PXG-SO-0042",
  status: "pending",
  contact_id: "contact-1",
  sales_campaign_id: null,
  total_ngn: "949000.00",
  amount_paid_ngn: "0.00",
  display_currency: null,
  fx_rate_used: null,
};

let mockPayLinkUrl = async (_brand, token) =>
  `https://shop.example.com/pay/${token}`;
let mockEnsureToken = async () => "tok-123";
const mockNombaCalls = [];

jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(async () => ORDER),
  findByPublicToken: jest.fn(async () => null),
  ensurePublicTrackingToken: jest.fn((...a) => mockEnsureToken(...a)),
}));

jest.mock("../../../src/utils/brand-urls", () => ({
  payLinkUrl: jest.fn((...a) => mockPayLinkUrl(...a)),
}));

jest.mock("../../../src/modules/sales_campaigns/campaigns.repo", () => ({
  findById: jest.fn(async () => null),
}));

jest.mock(
  "../../../src/modules/business_setup/payment-gateways.service",
  () => ({
    getActiveChain: jest.fn(async () => [
      { provider: "nomba", credentials: { client_id: "c" } },
    ]),
  }),
);

jest.mock("../../../src/services/nomba.service", () => ({
  initializePayment: jest.fn(async (args) => {
    mockNombaCalls.push(args);
    return { data: { checkoutLink: "https://pay.nomba.com/checkout/xyz" } };
  }),
}));

jest.mock("../../../src/services/paystack.service", () => ({}));
jest.mock("../../../src/services/opay.service", () => ({}));
jest.mock("../../../src/services/stripe.service", () => ({}));

jest.mock("../../../src/config/database", () => ({
  query: jest.fn(async () => ({ rows: [{ email: "buyer@example.com" }] })),
}));

jest.mock("../../../src/config/env", () => ({
  config: { APP_URL: "https://hub.example.com" },
}));

const paymentLink = require("../../../src/modules/sales/payment-link.service");

beforeEach(() => {
  mockNombaCalls.length = 0;
  mockPayLinkUrl = async (_brand, token) =>
    `https://shop.example.com/pay/${token}`;
  mockEnsureToken = async () => "tok-123";
});

test("a staff pay link returns the buyer to the order's pay page, not the hub", async () => {
  await paymentLink.createPaymentLink({ brand: "pixiegirl", order_id: "ord-1" });

  expect(mockNombaCalls).toHaveLength(1);
  const cb = mockNombaCalls[0].callback_url;
  expect(cb.startsWith("https://shop.example.com/pay/tok-123?ref=")).toBe(true);
  expect(cb).toContain("order_id=ord-1");
  expect(cb).not.toContain("/pay/callback");
});

test("an explicit return URL (public pay page, order form) still wins", async () => {
  await paymentLink.createPaymentLink({
    brand: "pixiegirl",
    order_id: "ord-1",
    return_url_base: "https://shop.example.com/checkout/thank-you",
  });

  expect(
    mockNombaCalls[0].callback_url.startsWith(
      "https://shop.example.com/checkout/thank-you?ref=",
    ),
  ).toBe(true);
});

test("a relative pay-page URL (no public base) is never handed to a gateway", async () => {
  mockPayLinkUrl = async (_brand, token) => `/pay/${token}`;

  await paymentLink.createPaymentLink({ brand: "pixiegirl", order_id: "ord-1" });

  // Falls back to the hub's /pay/callback, which the SPA now serves as a
  // public thank-you page (PaymentReturnPage) — never a relative path.
  expect(
    mockNombaCalls[0].callback_url.startsWith(
      "https://hub.example.com/pay/callback?ref=",
    ),
  ).toBe(true);
});

test("a token failure never stops the link being minted", async () => {
  mockEnsureToken = async () => {
    throw new Error("db down");
  };

  const res = await paymentLink.createPaymentLink({
    brand: "pixiegirl",
    order_id: "ord-1",
  });

  expect(res.checkout_url).toBe("https://pay.nomba.com/checkout/xyz");
  expect(mockNombaCalls[0].callback_url).toContain("/pay/callback?ref=");
});
