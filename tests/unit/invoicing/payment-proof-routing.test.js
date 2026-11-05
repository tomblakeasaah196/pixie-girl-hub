"use strict";

/**
 * Where an invoice's payment proof actually gets filed.
 *
 * This is the one non-obvious decision in the feature. The invoice screen
 * addresses a payment by its APPLICATION id (invoice_payments.application_id)
 * — but an application is not the money. For an order-backed invoice the
 * money is the sales order payment it mirrors, and the proof must hang off
 * THAT, so the slip uploaded from the invoice is the same slip the order
 * screen shows. Only a standalone invoice — one with no order behind it —
 * has nowhere else to put it, and there the application row IS the money.
 *
 * Get this wrong and the evidence quietly splits in two: a slip visible on
 * the invoice and a payment on the order that looks unevidenced.
 */

jest.mock("../../../src/modules/invoicing/invoicing.repo", () => ({
  findById: jest.fn(),
  findPaymentApplication: jest.fn(),
}));
jest.mock("../../../src/shared/documents/payment-proof.service", () => ({
  REF_ORDER_PAYMENT: "sales_order_payment",
  REF_INVOICE_PAYMENT: "invoice_payment",
  list: jest.fn().mockResolvedValue([]),
  attach: jest.fn().mockResolvedValue({}),
  download: jest.fn().mockResolvedValue({}),
  remove: jest.fn().mockResolvedValue(undefined),
}));

const repo = require("../../../src/modules/invoicing/invoicing.repo");
const proofs = require("../../../src/shared/documents/payment-proof.service");
const service = require("../../../src/modules/invoicing/invoicing.service");
const { NotFoundError } = require("../../../src/utils/errors");

const BRAND = "faitlynhair";
const USER = { user_id: "33333333-3333-3333-3333-333333333333" };
const INVOICE_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const APPLICATION_ID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const ORDER_PAYMENT_ID = "cccccccc-cccc-cccc-cccc-cccccccccccc";

beforeEach(() => {
  jest.clearAllMocks();
  repo.findById.mockResolvedValue({
    invoice_id: INVOICE_ID,
    invoice_number: "FLH-INV-0230",
  });
});

it("an order-backed payment files its proof on the SALES ORDER payment", async () => {
  repo.findPaymentApplication.mockResolvedValue({
    application_id: APPLICATION_ID,
    invoice_id: INVOICE_ID,
    sales_order_payment_id: ORDER_PAYMENT_ID,
  });

  await service.listPaymentProofs({
    brand: BRAND,
    id: INVOICE_ID,
    application_id: APPLICATION_ID,
  });

  expect(proofs.list).toHaveBeenCalledWith({
    brand: BRAND,
    reference_type: "sales_order_payment",
    reference_id: ORDER_PAYMENT_ID,
  });
});

it("a standalone invoice payment files its proof on the application row", async () => {
  repo.findPaymentApplication.mockResolvedValue({
    application_id: APPLICATION_ID,
    invoice_id: INVOICE_ID,
    sales_order_payment_id: null,
  });

  await service.listPaymentProofs({
    brand: BRAND,
    id: INVOICE_ID,
    application_id: APPLICATION_ID,
  });

  expect(proofs.list).toHaveBeenCalledWith({
    brand: BRAND,
    reference_type: "invoice_payment",
    reference_id: APPLICATION_ID,
  });
});

it("attaching follows the same routing and titles the file with the invoice", async () => {
  repo.findPaymentApplication.mockResolvedValue({
    application_id: APPLICATION_ID,
    invoice_id: INVOICE_ID,
    sales_order_payment_id: ORDER_PAYMENT_ID,
  });

  await service.attachPaymentProof({
    brand: BRAND,
    user: USER,
    id: INVOICE_ID,
    application_id: APPLICATION_ID,
    file: { buffer: Buffer.from("x"), mimetype: "image/jpeg" },
  });

  expect(proofs.attach).toHaveBeenCalledWith(
    expect.objectContaining({
      reference_type: "sales_order_payment",
      reference_id: ORDER_PAYMENT_ID,
      title: "Proof — FLH-INV-0230",
    }),
  );
});

it("refuses an application id that belongs to another invoice", async () => {
  // The repo scopes the lookup to the invoice, so a foreign id comes back
  // empty — the service must turn that into a flat not-found, never reach
  // the documents layer with it.
  repo.findPaymentApplication.mockResolvedValue(null);

  await expect(
    service.listPaymentProofs({
      brand: BRAND,
      id: INVOICE_ID,
      application_id: APPLICATION_ID,
    }),
  ).rejects.toThrow(NotFoundError);
  expect(proofs.list).not.toHaveBeenCalled();
});

it("refuses when the invoice itself doesn't exist", async () => {
  repo.findById.mockResolvedValue(null);
  await expect(
    service.listPaymentProofs({
      brand: BRAND,
      id: INVOICE_ID,
      application_id: APPLICATION_ID,
    }),
  ).rejects.toThrow(NotFoundError);
  expect(repo.findPaymentApplication).not.toHaveBeenCalled();
});
