"use strict";

/**
 * A payment's proof is only reachable through the order that owns the
 * payment.
 *
 * The proof routes live under /sales/orders/:id/payments/:paymentId/proofs
 * and are gated by the SALES permission, not the documents one. If the
 * service took the payment id on trust, a user with sales.view on one order
 * could read (or delete) the bank slips of a payment on any other order
 * simply by pairing their own order id with someone else's payment id. So
 * every entry point resolves the payment through the order's own ledger
 * first, and a mismatch is a flat not-found.
 */

jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(),
  listPayments: jest.fn(),
}));
jest.mock("../../../src/shared/documents/payment-proof.service", () => ({
  REF_ORDER_PAYMENT: "sales_order_payment",
  REF_INVOICE_PAYMENT: "invoice_payment",
  list: jest.fn().mockResolvedValue([]),
  attach: jest.fn().mockResolvedValue({}),
  download: jest.fn().mockResolvedValue({}),
  remove: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../../src/shared/outbox/outbox", () => ({
  enqueue: jest.fn(),
  register: jest.fn(),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn({ query: jest.fn() })),
  query: jest.fn(async () => ({ rows: [] })),
}));

const repo = require("../../../src/modules/sales/sales.repo");
const proofs = require("../../../src/shared/documents/payment-proof.service");
const service = require("../../../src/modules/sales/sales.service");
const { NotFoundError } = require("../../../src/utils/errors");

const BRAND = "faitlynhair";
const USER = { user_id: "u1" };
const ORDER_ID = "ord-1";
const PAYMENT_ID = "pay-1";
const FOREIGN_PAYMENT_ID = "pay-on-someone-elses-order";

beforeEach(() => {
  jest.clearAllMocks();
  repo.findById.mockResolvedValue({
    order_id: ORDER_ID,
    order_number: "FLH-SO-0297",
  });
  repo.listPayments.mockResolvedValue([
    { payment_id: PAYMENT_ID, payment_number: "FLH-PAY-0001" },
  ]);
});

it("lists the proofs of a payment that is on this order", async () => {
  await service.listPaymentProofs({
    brand: BRAND,
    id: ORDER_ID,
    payment_id: PAYMENT_ID,
  });
  expect(proofs.list).toHaveBeenCalledWith({
    brand: BRAND,
    reference_type: "sales_order_payment",
    reference_id: PAYMENT_ID,
  });
});

it("refuses a payment id that is not on this order", async () => {
  await expect(
    service.listPaymentProofs({
      brand: BRAND,
      id: ORDER_ID,
      payment_id: FOREIGN_PAYMENT_ID,
    }),
  ).rejects.toThrow(NotFoundError);
  expect(proofs.list).not.toHaveBeenCalled();
});

it("refuses when the order itself doesn't exist", async () => {
  repo.findById.mockResolvedValue(null);
  await expect(
    service.listPaymentProofs({
      brand: BRAND,
      id: ORDER_ID,
      payment_id: PAYMENT_ID,
    }),
  ).rejects.toThrow(NotFoundError);
  expect(repo.listPayments).not.toHaveBeenCalled();
});

it("applies the same fence to attaching", async () => {
  await expect(
    service.attachPaymentProof({
      brand: BRAND,
      user: USER,
      id: ORDER_ID,
      payment_id: FOREIGN_PAYMENT_ID,
      file: { buffer: Buffer.from("x"), mimetype: "image/jpeg" },
    }),
  ).rejects.toThrow(NotFoundError);
  expect(proofs.attach).not.toHaveBeenCalled();
});

it("applies the same fence to downloading and removing", async () => {
  await expect(
    service.downloadPaymentProof({
      brand: BRAND,
      id: ORDER_ID,
      payment_id: FOREIGN_PAYMENT_ID,
      document_id: "doc-1",
    }),
  ).rejects.toThrow(NotFoundError);
  await expect(
    service.removePaymentProof({
      brand: BRAND,
      user: USER,
      id: ORDER_ID,
      payment_id: FOREIGN_PAYMENT_ID,
      document_id: "doc-1",
    }),
  ).rejects.toThrow(NotFoundError);
  expect(proofs.download).not.toHaveBeenCalled();
  expect(proofs.remove).not.toHaveBeenCalled();
});

it("titles an attached slip with the payment number", async () => {
  await service.attachPaymentProof({
    brand: BRAND,
    user: USER,
    id: ORDER_ID,
    payment_id: PAYMENT_ID,
    file: { buffer: Buffer.from("x"), mimetype: "image/jpeg" },
  });
  expect(proofs.attach).toHaveBeenCalledWith(
    expect.objectContaining({
      reference_type: "sales_order_payment",
      reference_id: PAYMENT_ID,
      title: "Proof — FLH-PAY-0001",
    }),
  );
});
