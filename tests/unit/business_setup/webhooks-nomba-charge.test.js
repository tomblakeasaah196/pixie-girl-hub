"use strict";

/**
 * A Nomba fee the customer paid must never become the customer's credit.
 *
 * FLH-SO-0267, from the live webhook log: a ₦414,000 order, paid by Nomba
 * online checkout with the fee passed to the customer. Nomba reported
 * order.amount 415,800 and transaction.fee 1,800; the Hub credited the whole
 * 415,800, so the order showed a ₦1,800 "credit" and the change-order email
 * told the customer we owed it back. The fee is between Nomba and the
 * customer: the order is credited with exactly what our checkout asked for.
 *
 * Nomba's checkout takes no metadata, so "what we asked for" comes from
 * shared.gateway_checkouts (000395), written when the pay link opened the
 * checkout. A checkout opened before that row existed falls back to the order's
 * balance: a capture of exactly balance + Nomba's fee is that balance.
 */

let mockLog = null;
let mockOrder = null;
let mockCheckout = null;
let mockCheckoutLookupFails = false;
const mockPayments = [];

jest.mock("../../../src/config/env", () => ({ config: {} }));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn({ query: jest.fn() })),
  // The brand's Nomba schedule (0.5% capped at ₦500) — used only when Nomba
  // reports no fee of its own.
  query: jest.fn(async () => ({
    rows: [{ payment_gateway_fees: { nomba: { pct: 0.005, cap_ngn: 500 } } }],
  })),
}));
jest.mock("../../../src/config/request-context", () => ({
  run: (_ctx, fn) => fn(),
}));
jest.mock("../../../src/shared/outbox/outbox", () => ({
  enqueue: jest.fn(),
  register: jest.fn(),
}));
jest.mock("../../../src/services/paystack.service", () => ({}));
jest.mock("../../../src/services/opay.service", () => ({}));
jest.mock("../../../src/services/stripe.service", () => ({}));
jest.mock("../../../src/services/nomba.service", () => ({
  // No re-verification hit: the handler proceeds on the signed payload.
  verifyTransaction: jest.fn(async () => null),
}));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findByOrderNumber: jest.fn(async ({ order_number }) =>
    mockOrder && mockOrder.order_number === order_number ? mockOrder : null,
  ),
  findQuotationByNumber: jest.fn(async () => null),
  findById: jest.fn(async () => mockOrder),
  paymentExistsByProviderRef: jest.fn(async () => false),
  findGatewayCheckout: jest.fn(async ({ reference }) => {
    if (mockCheckoutLookupFails) throw new Error("relation does not exist");
    return mockCheckout && mockCheckout.reference === reference
      ? mockCheckout
      : null;
  }),
}));
jest.mock("../../../src/modules/sales/payment-link.service", () => ({
  settlementFxRate: jest.fn(async () => null),
}));
jest.mock("../../../src/modules/sales/sales.service", () => ({
  addPayment: jest.fn(async ({ input }) => {
    mockPayments.push(input);
  }),
}));
jest.mock("../../../src/modules/business_setup/webhooks.repo", () => ({
  insertLog: jest.fn(),
  findById: jest.fn(async () => mockLog),
  markProcessed: jest.fn(),
  listReplayable: jest.fn(),
}));
jest.mock(
  "../../../src/modules/business_setup/payment-gateways.service",
  () => ({ resolveCredentials: jest.fn(async () => ({ client_id: "c" })) }),
);
jest.mock("../../../src/modules/pos/pos.repo", () => ({
  enqueueReconciliation: jest.fn(async ({ row }) => ({ recon_id: "r", ...row })),
}));
jest.mock("../../../src/modules/pos/pos.events", () => ({ emit: jest.fn() }));

const service = require("../../../src/modules/business_setup/webhooks.service");

const REF = "nomba-FLH-SO-0267-mv8b81z5";

/** A Nomba online-checkout capture shaped like the live FLH-SO-0267 payload. */
function capture({ amount, fee }) {
  return {
    webhook_id: "wh-1",
    source: "nomba",
    processed: false,
    payload: {
      event_type: "payment_success",
      data: {
        order: { orderReference: REF, amount, currency: "NGN" },
        transaction: {
          type: "online_checkout",
          transactionId: "TX-267",
          transactionAmount: amount,
          fee,
        },
      },
    },
  };
}

const confirm = () => service.onWebhookReceived({ webhook_id: "wh-1" });

beforeEach(() => {
  jest.clearAllMocks();
  mockPayments.length = 0;
  mockCheckoutLookupFails = false;
  mockOrder = {
    order_id: "ord-267",
    order_number: "FLH-SO-0267",
    status: "pending",
    total_ngn: "414000.00",
    amount_paid_ngn: "0.00",
  };
  mockCheckout = { reference: REF, provider: "nomba", amount_ngn: "414000.00", currency: "NGN" };
});

test("FLH-SO-0267: the order is credited ₦414,000, not the ₦415,800 Nomba collected", async () => {
  mockLog = capture({ amount: 415800, fee: 1800 });
  await confirm();

  expect(mockPayments).toHaveLength(1);
  expect(mockPayments[0]).toMatchObject({
    provider: "nomba",
    amount_ngn: "414000.00",
    // The customer paid Nomba's fee — none of it is the business's expense.
    fee_ngn: "0.00",
  });
});

test("a checkout opened before the amount was recorded: balance + Nomba's fee is the balance", async () => {
  mockCheckout = null;
  mockLog = capture({ amount: 415800, fee: 1800 });
  await confirm();

  expect(mockPayments[0]).toMatchObject({ amount_ngn: "414000.00", fee_ngn: "0.00" });
});

test("the fee absorbed by the business: credited in full, and the fee is ours", async () => {
  mockLog = capture({ amount: 414000, fee: 1800 });
  await confirm();

  expect(mockPayments[0]).toMatchObject({ amount_ngn: "414000.00", fee_ngn: "1800.00" });
});

test("a part payment is credited exactly the part we asked for", async () => {
  mockCheckout = { ...mockCheckout, amount_ngn: "200000.00" };
  mockLog = capture({ amount: 201800, fee: 1800 });
  await confirm();

  expect(mockPayments[0]).toMatchObject({ amount_ngn: "200000.00", fee_ngn: "0.00" });
});

test("never credits more than Nomba collected", async () => {
  mockLog = capture({ amount: 100000, fee: 500 });
  await confirm();

  expect(mockPayments[0].amount_ngn).toBe("100000.00");
});

test("a failed lookup never blocks the payment — it falls back to the balance rule", async () => {
  mockCheckoutLookupFails = true;
  mockLog = capture({ amount: 415800, fee: 1800 });
  await confirm();

  expect(mockPayments[0]).toMatchObject({ amount_ngn: "414000.00", fee_ngn: "0.00" });
});

test("no fee reported: credited as asked, and the schedule fee is ours", async () => {
  mockLog = capture({ amount: 414000, fee: undefined });
  await confirm();

  // 0.5% of ₦414,000 capped at ₦500.
  expect(mockPayments[0]).toMatchObject({ amount_ngn: "414000.00", fee_ngn: "500.00" });
});
