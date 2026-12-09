"use strict";

/**
 * A bank transfer into a business's Nomba account parks under THAT business.
 *
 * Transfers (POS-BY_TRANS-…) carry no order number and the checkout re-verify
 * doesn't find them, so they used to park with resolved_brand = NULL — hidden
 * from every business's Sales → POS Reconciliation tab (18 piled up in
 * Dec 2026). The handler now reads Nomba's signed data.merchant block and
 * files the row under the business whose configured Nomba account it names.
 */

const mockParked = [];
let mockLog = null;
let mockAccounts = {};

jest.mock("../../../src/config/env", () => ({ config: {} }));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn({ query: jest.fn() })),
  query: jest.fn(async () => ({ rows: [] })),
}));
jest.mock("../../../src/config/request-context", () => ({}));
jest.mock("../../../src/shared/outbox/outbox", () => ({
  enqueue: jest.fn(),
  register: jest.fn(),
}));
jest.mock("../../../src/services/paystack.service", () => ({}));
jest.mock("../../../src/services/opay.service", () => ({}));
jest.mock("../../../src/services/stripe.service", () => ({}));
jest.mock("../../../src/services/nomba.service", () => ({
  verifyTransaction: jest.fn(async () => null),
}));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findByOrderNumber: jest.fn(async () => null),
  findQuotationByNumber: jest.fn(async () => null),
  findById: jest.fn(async () => null),
  paymentExistsByProviderRef: jest.fn(async () => false),
}));
jest.mock("../../../src/modules/business_setup/webhooks.repo", () => ({
  insertLog: jest.fn(),
  findById: jest.fn(async () => mockLog),
  markProcessed: jest.fn(),
  listReplayable: jest.fn(),
}));
jest.mock(
  "../../../src/modules/business_setup/payment-gateways.service",
  () => ({
    resolveCredentials: jest.fn(async ({ brand }) => ({
      client_id: "c",
      account_id: mockAccounts[brand],
    })),
  }),
);
jest.mock("../../../src/modules/pos/pos.repo", () => ({
  enqueueReconciliation: jest.fn(async ({ row }) => {
    mockParked.push(row);
    return { recon_id: `recon-${mockParked.length}`, ...row };
  }),
}));
jest.mock("../../../src/modules/pos/pos.events", () => ({ emit: jest.fn() }));

const service = require("../../../src/modules/business_setup/webhooks.service");

function transferLog(merchant) {
  return {
    webhook_id: "wh-1",
    source: "nomba",
    processed: false,
    payload: {
      event_type: "payment_success",
      data: {
        merchant,
        transaction: {
          type: "vact_transfer",
          transactionId: "POS-BY_TRANS-00174-abc",
          transactionAmount: 445000,
          currency: "NGN",
          time: "2026-12-05T21:27:34Z",
        },
        customer: { senderName: "TOSIN AJAO", bankName: "GTBank" },
      },
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockParked.length = 0;
  mockAccounts = { pixiegirl: "acct-pxg-1111", faitlynhair: "acct-flh-2222" };
});

test("a transfer into Faitlyn Hair's Nomba account parks under faitlynhair", async () => {
  mockLog = transferLog({ userId: "acct-flh-2222", walletId: "w-1" });
  await service.onWebhookReceived({ webhook_id: "wh-1" });
  expect(mockParked).toHaveLength(1);
  expect(mockParked[0]).toMatchObject({
    resolved_brand: "faitlynhair",
    amount_ngn: "445000.00",
    sender_name: "TOSIN AJAO",
  });
});

test("an unknown account still parks — with no business, as before", async () => {
  mockLog = transferLog({ userId: "someone-else", walletId: "w-9" });
  await service.onWebhookReceived({ webhook_id: "wh-1" });
  expect(mockParked[0].resolved_brand).toBeNull();
});

test("an ambiguous match (both businesses on one account) is never guessed", async () => {
  mockAccounts = { pixiegirl: "shared-acct", faitlynhair: "shared-acct" };
  await expect(
    service.brandForNombaMerchant({ userId: "shared-acct" }),
  ).resolves.toBeNull();
});

test("matching ignores case and surrounding spaces, and accepts walletId", async () => {
  await expect(
    service.brandForNombaMerchant({ walletId: "  ACCT-PXG-1111 " }),
  ).resolves.toBe("pixiegirl");
  await expect(service.brandForNombaMerchant(undefined)).resolves.toBeNull();
});
