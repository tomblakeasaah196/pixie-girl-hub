"use strict";

/**
 * Staff-recorded payments never fail silently (FLH-SO-0444, Dec 2026).
 *
 * The bug: a manual payment's bank reference went into provider_reference,
 * whose UNIQUE index spans every order. Staff typed the account name ("The
 * Faitlyn Brand") as the reference — already used on FLH-SO-0437 — so the
 * insert collided, resolved to 0437's payment as an "idempotent retry", saved
 * nothing, and answered 200: the screen said "Payment Recorded".
 *
 * The rules pinned here (owner decisions 2026-12-09):
 *   • a possible duplicate (same reference on any order, same screenshot, or —
 *     with no reference — same amount + bank today) is a 409 listing the
 *     matches; nothing is saved until staff confirm with confirm_duplicate;
 *   • evidence is the reference OR a proof screenshot (bank name always);
 *   • a staff retry that resolves to an existing payment says so (409) instead
 *     of pretending it saved something; gateway re-deliveries stay silent.
 */

let mockOrder;
let mockPaidSoFar;
let mockAlreadyExisted;
let mockDuplicates;
let mockSameFile;

jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(async () => ({
    ...mockOrder,
    amount_paid_ngn: mockPaidSoFar,
  })),
  nextNumber: jest.fn(async () => "FLH-PAY-0001"),
  findPossibleDuplicatePayments: jest.fn(async () => mockDuplicates),
  addPayment: jest.fn(async ({ payment }) => {
    if (mockAlreadyExisted)
      return {
        ...payment,
        payment_id: "pay-1",
        amount_ngn: "445000.00",
        _alreadyExisted: true,
      };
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
jest.mock("../../../src/modules/business_setup/business-config.repo", () => ({
  findByKey: jest.fn(async () => ({
    allow_staff_recorded_manual_payments: true,
    installment_settings: {},
  })),
}));
jest.mock("../../../src/shared/documents/payment-proof.service", () => ({
  REF_ORDER_PAYMENT: "sales_order_payment",
  REF_INVOICE_PAYMENT: "invoice_payment",
  prepare: jest.fn(async () => ({
    shrunk: { buffer: Buffer.from("x") },
    content_hash: "hash-1",
  })),
  paymentsWithSameFile: jest.fn(async () => mockSameFile),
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

const repo = require("../../../src/modules/sales/sales.repo");
const proofs = require("../../../src/shared/documents/payment-proof.service");
const service = require("../../../src/modules/sales/sales.service");

const ORDER = {
  order_id: "ord-0444",
  order_number: "FLH-SO-0444",
  contact_id: "contact-1",
  status: "pending_payment",
  total_ngn: "445000.00",
  payment_plan: "full",
  payment_model: "full_payment_only",
  sales_channel: "instagram",
  fx_rate_used: null,
  lines: [],
};

const SLIP = {
  buffer: Buffer.from("screenshot bytes"),
  mimetype: "image/jpeg",
  originalname: "receipt.jpg",
};

const OTHER_ORDER_PAYMENT = {
  payment_id: "pay-0437",
  payment_number: "FLH-PAY-0900",
  provider: "manual",
  provider_reference: "The Faitlyn Brand",
  amount_ngn: "1400000.00",
  recorded_at: "2026-12-08T07:04:22Z",
  manual_bank_transaction_id: "The Faitlyn Brand",
  manual_bank_name: "Access bank",
  order_id: "ord-0437",
  order_number: "FLH-SO-0437",
};

const record = (input) =>
  service.addPayment({
    brand: "faitlynhair",
    user: { user_id: "user-1" },
    request_id: "req-1",
    id: ORDER.order_id,
    input: {
      method: "bank_transfer",
      provider: "manual",
      payment_path: "staff_recorded",
      amount_ngn: "445000.00",
      manual_bank_name: "Access Bank",
      client_idempotency_key: "manual:ord-0444:submission-1",
      ...input,
    },
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockPaidSoFar = "0.00";
  mockAlreadyExisted = false;
  mockDuplicates = [];
  mockSameFile = [];
  mockOrder = { ...ORDER };
});

it("warns (409) when the reference is already on another order — and saves nothing", async () => {
  mockDuplicates = [OTHER_ORDER_PAYMENT];
  const err = await record({
    manual_bank_transaction_id: "The Faitlyn Brand",
  }).catch((e) => e);

  expect(err.code).toBe("POSSIBLE_DUPLICATE_PAYMENT");
  expect(err.http_status).toBe(409);
  expect(err.metadata.duplicates).toEqual([
    expect.objectContaining({
      order_number: "FLH-SO-0437",
      same_order: false,
      amount_ngn: "1400000.00",
      matched_on: "reference",
    }),
  ]);
  expect(repo.addPayment).not.toHaveBeenCalled();
});

it("records it once staff confirm it is a different transfer", async () => {
  mockDuplicates = [OTHER_ORDER_PAYMENT];
  await record({
    manual_bank_transaction_id: "The Faitlyn Brand",
    confirm_duplicate: true,
  });

  expect(repo.findPossibleDuplicatePayments).not.toHaveBeenCalled();
  expect(repo.addPayment).toHaveBeenCalledTimes(1);
  const { payment } = repo.addPayment.mock.calls[0][0];
  // The reference no longer rides the cross-order unique index.
  expect(payment.provider_reference).toBeNull();
  expect(payment.manual_bank_transaction_id).toBe("The Faitlyn Brand");
  expect(payment.client_idempotency_key).toBe("manual:ord-0444:submission-1");
});

it("looks up duplicates by the trimmed reference, amount and bank", async () => {
  await record({ manual_bank_transaction_id: "  TRX-998877  " });
  expect(repo.findPossibleDuplicatePayments).toHaveBeenCalledWith(
    expect.objectContaining({
      brand: "faitlynhair",
      reference: "TRX-998877",
      amount_ngn: "445000.00",
      bank_name: "Access Bank",
    }),
  );
  expect(repo.addPayment.mock.calls[0][0].payment.manual_bank_transaction_id).toBe(
    "TRX-998877",
  );
});

it("refuses (422) with neither a reference nor a screenshot", async () => {
  const err = await record({}).catch((e) => e);
  expect(err.code).toBe("MANUAL_EVIDENCE_REQUIRED");
  expect(err.http_status).toBe(422);
  expect(repo.addPayment).not.toHaveBeenCalled();
});

it("refuses (422) without the bank name", async () => {
  const err = await record({
    manual_bank_transaction_id: "TRX-1",
    manual_bank_name: "  ",
  }).catch((e) => e);
  expect(err.code).toBe("MANUAL_BANK_REQUIRED");
  expect(repo.addPayment).not.toHaveBeenCalled();
});

it("accepts a screenshot instead of a reference, with a traceable placeholder", async () => {
  await record({ proof: SLIP });

  expect(repo.findPossibleDuplicatePayments).toHaveBeenCalledWith(
    expect.objectContaining({ reference: null, payment_ids: [] }),
  );
  const { payment } = repo.addPayment.mock.calls[0][0];
  expect(payment.manual_bank_transaction_id).toBe("Proof only · FLH-PAY-0001");
  expect(payment.provider_reference).toBeNull();
  // Compressed once, reused for the attach.
  expect(proofs.prepare).toHaveBeenCalledTimes(1);
  expect(proofs.attach).toHaveBeenCalledWith(
    expect.objectContaining({
      reference_id: "pay-1",
      prepared: expect.objectContaining({ content_hash: "hash-1" }),
    }),
  );
});

it("warns when the very same screenshot is already on another payment", async () => {
  mockSameFile = ["pay-0437"];
  mockDuplicates = [{ ...OTHER_ORDER_PAYMENT }];
  const err = await record({ proof: SLIP }).catch((e) => e);

  expect(repo.findPossibleDuplicatePayments).toHaveBeenCalledWith(
    expect.objectContaining({ payment_ids: ["pay-0437"] }),
  );
  expect(err.code).toBe("POSSIBLE_DUPLICATE_PAYMENT");
  expect(err.metadata.duplicates[0].matched_on).toBe("screenshot");
  expect(repo.addPayment).not.toHaveBeenCalled();
});

it("a staff retry of an already-saved submission says so instead of 'recorded'", async () => {
  mockAlreadyExisted = true;
  const err = await record({ manual_bank_transaction_id: "TRX-1" }).catch(
    (e) => e,
  );
  expect(err.code).toBe("PAYMENT_ALREADY_RECORDED");
  expect(err.http_status).toBe(409);
  expect(err.user_message).toMatch(/already recorded on this order/);
});

it("a gateway re-delivery stays a silent no-op", async () => {
  mockAlreadyExisted = true;
  const out = await service.addPayment({
    brand: "faitlynhair",
    user: { user_id: null },
    request_id: "webhook:1",
    id: ORDER.order_id,
    input: {
      method: "nomba_online",
      provider: "nomba",
      provider_reference: "nomba-FLH-SO-0444-abc",
      amount_ngn: "445000.00",
      payment_path: "gateway",
    },
  });
  expect(out).toEqual(expect.objectContaining({ order_number: "FLH-SO-0444" }));
  expect(repo.findPossibleDuplicatePayments).not.toHaveBeenCalled();
});
