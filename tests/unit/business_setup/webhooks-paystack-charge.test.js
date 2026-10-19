"use strict";

/**
 * A Paystack charge the CUSTOMER paid must never become the customer's credit.
 *
 * Reported from Faitlyn: with the Paystack account set to pass its charges to
 * the customer, a ₦414,000 order collected ₦415,800 and the Hub credited the
 * whole gross — the order showed a ₦1,800 "credit" and the amendment email told
 * the customer we owed it back. The charge is Paystack's fee, paid by the
 * customer: the order is credited with what we asked for, and the charge only
 * reduces the fee the business itself bears. Direct transfers, POS and cash
 * never pass through here, so no charge ever applies to them.
 */

jest.mock("../../../src/config/env", () => ({ config: {} }));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn({ query: jest.fn() })),
  // The brand's fee schedule: Paystack 1.5% capped at ₦2,000.
  query: jest.fn(async () => ({
    rows: [{ payment_gateway_fees: { paystack: { pct: 0.015, cap_ngn: 2000 } } }],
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
jest.mock("../../../src/services/nomba.service", () => ({}));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  paymentExistsByProviderRef: jest.fn(async () => false),
}));
jest.mock("../../../src/modules/sales/sales.service", () => ({
  addPayment: jest.fn(async () => ({})),
}));
jest.mock("../../../src/modules/business_setup/webhooks.repo", () => ({}));
jest.mock("../../../src/modules/pos/pos.repo", () => ({}));
jest.mock("../../../src/modules/pos/pos.events", () => ({ emit: jest.fn() }));

const salesService = require("../../../src/modules/sales/sales.service");
const {
  paystackAmounts,
  recordGatewayPayment,
} = require("../../../src/modules/business_setup/webhooks.service");

beforeEach(() => jest.clearAllMocks());

describe("paystackAmounts", () => {
  test("customer bore the charge: the order gets what we asked for, not the gross", () => {
    expect(
      paystackAmounts({
        amount: 41580000, // ₦415,800 charged to the card
        requested_amount: 41400000,
        fees: 180000, // Paystack's ₦1,800
        metadata: { amount_ngn: "414000.00" },
      }),
    ).toEqual({
      amount_ngn: "414000.00",
      customer_charge_ngn: "1800.00",
      fee_ngn: "0.00", // the customer covered all of it
    });
  });

  test("business bears the charge: gross is the order amount, and the fee is ours", () => {
    expect(
      paystackAmounts({
        amount: 41400000,
        requested_amount: 41400000,
        fees: 200000,
        metadata: { amount_ngn: "414000.00" },
      }),
    ).toEqual({
      amount_ngn: "414000.00",
      customer_charge_ngn: "0.00",
      fee_ngn: "2000.00",
    });
  });

  test("falls back to Paystack's requested_amount when our metadata lacks it", () => {
    expect(
      paystackAmounts({ amount: 41580000, requested_amount: 41400000, metadata: {} }),
    ).toMatchObject({ amount_ngn: "414000.00", customer_charge_ngn: "1800.00", fee_ngn: null });
  });

  test("never credits more than was collected, and survives a malformed field", () => {
    expect(
      paystackAmounts({ amount: 1000000, metadata: { amount_ngn: "999999" } }),
    ).toMatchObject({ amount_ngn: "10000.00", customer_charge_ngn: "0.00" });
    expect(
      paystackAmounts({ amount: 1000000, metadata: { amount_ngn: "not-a-number" } }),
    ).toMatchObject({ amount_ngn: "10000.00", customer_charge_ngn: "0.00" });
  });
});

describe("recordGatewayPayment", () => {
  const base = {
    brand: "faitlynhair",
    order_id: "ord-267",
    reference: "PSK-1",
    method: "card",
    provider: "paystack",
    webhook_id: "wh-1",
  };

  test("credits the order with the asked amount and posts no fee the customer paid", async () => {
    await recordGatewayPayment({
      ...base,
      amount_ngn: "414000.00",
      customer_charge_ngn: "1800.00",
      fee_ngn: "0.00",
    });

    expect(salesService.addPayment.mock.calls[0][0].input).toMatchObject({
      amount_ngn: "414000.00",
      fee_ngn: "0.00",
    });
  });

  test("without a reported fee, the schedule fee is reduced by what the customer paid", async () => {
    // Schedule: 1.5% of ₦414,000 capped at ₦2,000; the customer paid ₦1,800 of it.
    await recordGatewayPayment({
      ...base,
      amount_ngn: "414000.00",
      customer_charge_ngn: "1800.00",
    });

    expect(salesService.addPayment.mock.calls[0][0].input.fee_ngn).toBe("200.00");
  });

  test("no customer charge: the business bears the full schedule fee, as before", async () => {
    await recordGatewayPayment({
      ...base,
      provider: "paystack",
      amount_ngn: "414000.00",
    });

    expect(salesService.addPayment.mock.calls[0][0].input.fee_ngn).toBe("2000.00");
  });
});
