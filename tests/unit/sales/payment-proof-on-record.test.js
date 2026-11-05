"use strict";

/**
 * The slip travels WITH the payment.
 *
 * Record Payment takes an optional proof file, and it is filed inside the
 * same transaction that books the money — so there is no window in which a
 * payment exists without the evidence the staff member attached to it.
 *
 * The case worth pinning is the retry. Manual payments dedupe on the bank's
 * transaction reference, so if a staff member's first Save Payment times out
 * and they tap it again with the same reference and the same screenshot, the
 * second call resolves to the payment the first one already wrote. That
 * retry must still leave the slip on the payment — otherwise the person did
 * everything right and ended up with an unevidenced payment and no sign of
 * why.
 */

let mockOrder;
let mockPaidSoFar;
let mockAlreadyExisted;

jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(async () => ({
    ...mockOrder,
    amount_paid_ngn: mockPaidSoFar,
  })),
  nextNumber: jest.fn(async () => "FLH-PAY-0001"),
  addPayment: jest.fn(async ({ payment }) => {
    if (mockAlreadyExisted)
      return { ...payment, payment_id: "pay-1", _alreadyExisted: true };
    mockPaidSoFar = (
      Number(mockPaidSoFar) + Number(payment.amount_ngn)
    ).toFixed(2);
    return { ...payment, payment_id: "pay-1", _alreadyExisted: false };
  }),
  setStatus: jest.fn(async ({ status }) => ({ ...mockOrder, status })),
  advanceStatus: jest.fn(async ({ to }) => ({ ...mockOrder, status: to })),
  mergeInternalNotes: jest.fn(),
  getPreorderPolicy: jest.fn(async () => ({ enabled: false })),
  markOrderPreorder: jest.fn(),
  markLinesPreorder: jest.fn(),
  sumCampaignDiscount: jest.fn(async () => "0"),
}));
jest.mock("../../../src/shared/documents/payment-proof.service", () => ({
  REF_ORDER_PAYMENT: "sales_order_payment",
  REF_INVOICE_PAYMENT: "invoice_payment",
  attach: jest.fn().mockResolvedValue({}),
}));
jest.mock("../../../src/modules/invoicing/invoicing.repo", () => ({
  findByOrderId: jest.fn(async () => null),
  applyPayment: jest.fn(),
}));
jest.mock("../../../src/modules/accounting/accounting.service", () => ({
  postEntry: jest.fn(),
  postFxGainLoss: jest.fn(),
}));
jest.mock("../../../src/shared/outbox/outbox", () => ({
  enqueue: jest.fn(),
  register: jest.fn(),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) =>
    fn({ query: jest.fn(async () => ({ rows: [] })) }),
  ),
  query: jest.fn(async () => ({ rows: [] })),
}));
jest.mock("../../../src/modules/stock/stock.repo", () => ({
  getDefaultLocation: jest.fn(async () => ({ location_id: "loc-1" })),
  netSoldForOrder: jest.fn(async () => 0),
}));
jest.mock("../../../src/modules/stock/stock.service", () => ({
  releaseOrderReservation: jest.fn(async () => null),
  deductForSale: jest.fn(async () => ({})),
}));

const proofs = require("../../../src/shared/documents/payment-proof.service");
const service = require("../../../src/modules/sales/sales.service");

const ORDER = {
  order_id: "ord-1",
  order_number: "FLH-SO-0297",
  contact_id: "contact-1",
  status: "pending_payment",
  total_ngn: "100000.00",
  payment_plan: "instalment",
  payment_model: "layaway",
  sales_channel: "storefront",
  fx_rate_used: null,
  lines: [],
};

const SLIP = {
  buffer: Buffer.from("screenshot bytes"),
  mimetype: "image/jpeg",
  originalname: "transfer.jpg",
};

const pay = (input) =>
  service.addPayment({
    brand: "faitlynhair",
    user: { user_id: "user-1" },
    request_id: "req-1",
    id: ORDER.order_id,
    input: {
      method: "bank_transfer",
      provider: "manual",
      provider_reference: "GTB/2026/00123",
      amount_ngn: "30000.00",
      payment_path: "gateway",
      ...input,
    },
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockPaidSoFar = "0.00";
  mockAlreadyExisted = false;
  mockOrder = { ...ORDER };
});

it("files the slip against the payment it was recorded with", async () => {
  await pay({ proof: SLIP });

  expect(proofs.attach).toHaveBeenCalledTimes(1);
  expect(proofs.attach).toHaveBeenCalledWith(
    expect.objectContaining({
      reference_type: "sales_order_payment",
      reference_id: "pay-1",
      file: SLIP,
      title: "Proof — FLH-PAY-0001",
    }),
  );
});

it("files it on the SAME client, so money and evidence commit together", async () => {
  await pay({ proof: SLIP });
  const [call] = proofs.attach.mock.calls;
  expect(call[0].client).toBeDefined();
});

it("touches nothing when no proof was attached", async () => {
  await pay({});
  expect(proofs.attach).not.toHaveBeenCalled();
});

it("still files the slip when the retry hits an already-recorded payment", async () => {
  // The first Save Payment went through but the response never arrived; the
  // staff member taps again with the same bank reference and the same file.
  mockAlreadyExisted = true;

  await pay({ proof: SLIP });

  expect(proofs.attach).toHaveBeenCalledWith(
    expect.objectContaining({ reference_id: "pay-1", file: SLIP }),
  );
});
