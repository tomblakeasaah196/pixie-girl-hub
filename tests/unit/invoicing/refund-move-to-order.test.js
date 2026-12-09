"use strict";

// Payments → Refund → "Move to another order" (owner request, Dec 2026):
// refund one order and pay the money straight onto another, in one
// transaction, instead of sending it back to the customer. These tests guard
// the books (no bank account is touched; a same-customer deposit move posts
// nothing), the payment on the receiving order, and the refusals.

jest.mock("../../../src/modules/invoicing/refund.repo", () => ({
  lockInvoice: jest.fn(),
  lockOrder: jest.fn(),
  listOrderPayments: jest.fn(),
  refundTotals: jest.fn(),
  findForfeitEntry: jest.fn(),
  findCancellationRequest: jest.fn(),
  findByIdempotencyKey: jest.fn(),
  insertRefund: jest.fn(),
  insertRefundLine: jest.fn(),
  setJournal: jest.fn(),
  addRefundToPayment: jest.fn(),
  listApplicationsForPayment: jest.fn(),
  reduceApplication: jest.fn(),
  listRefunds: jest.fn(),
}));
jest.mock("../../../src/modules/invoicing/invoicing.repo", () => ({
  findById: jest.fn(),
  nextNumber: jest.fn(),
  setStatus: jest.fn(),
  cancelScheduledReminders: jest.fn(),
  findCreditNoteById: jest.fn(),
}));
jest.mock("../../../src/modules/invoicing/invoicing.events", () => ({
  emit: jest.fn(),
}));
jest.mock("../../../src/modules/accounting/accounting.service", () => ({
  postEntry: jest.fn(),
}));
jest.mock("../../../src/modules/accounting/accounting.repo", () => ({
  findEntryBySource: jest.fn(),
}));
jest.mock("../../../src/modules/sales/sales.repo", () => ({
  findById: jest.fn(),
  setStatus: jest.fn(),
  setCancellationStatus: jest.fn(),
}));
jest.mock("../../../src/modules/sales/sales.service", () => ({
  cancelOrderInTx: jest.fn(),
  addPaymentInTx: jest.fn(),
}));
jest.mock("../../../src/middleware/audit", () => ({ audit: jest.fn() }));
jest.mock("../../../src/config/database", () => ({
  query: jest.fn(),
  transaction: jest.fn(async (fn) => fn({})),
}));

const repo = require("../../../src/modules/invoicing/refund.repo");
const invoicingRepo = require("../../../src/modules/invoicing/invoicing.repo");
const accounting = require("../../../src/modules/accounting/accounting.service");
const accountingRepo = require("../../../src/modules/accounting/accounting.repo");
const salesRepo = require("../../../src/modules/sales/sales.repo");
const salesService = require("../../../src/modules/sales/sales.service");
const events = require("../../../src/modules/invoicing/invoicing.events");
const service = require("../../../src/modules/invoicing/refund.service");

const USER = { user_id: "u1" };
const NO_REFUNDS = {
  refunded_ngn: "0",
  from_deposits_ngn: "0",
  from_other_income_ngn: "0",
  from_credit_ngn: "0",
  from_sale_ngn: "0",
  legacy_credit_ngn: "0",
  refund_count: 0,
};

function setup({ invoice = {}, order = {}, payments, totals = {}, recognised = true, pending = null } = {}) {
  const inv = {
    invoice_id: "inv-1",
    invoice_number: "FLH-INV-0001",
    order_id: "ord-1",
    contact_id: "c1",
    status: "paid",
    total_ngn: "100000.00",
    tax_amount_ngn: "0.00",
    amount_paid_ngn: "100000.00",
    ...invoice,
  };
  const ord =
    order === null
      ? null
      : {
          order_id: "ord-1",
          order_number: "FLH-SO-0001",
          status: "paid",
          total_ngn: "100000.00",
          tax_amount_ngn: "0.00",
          amount_paid_ngn: "105000.00",
          fully_paid_at: recognised ? "2026-11-01T00:00:00Z" : null,
          lines: [],
          ...order,
        };
  repo.lockInvoice.mockResolvedValue(inv);
  invoicingRepo.findById.mockResolvedValue(inv);
  salesRepo.findById.mockResolvedValue(ord);
  repo.refundTotals.mockResolvedValue({ ...NO_REFUNDS, ...totals });
  repo.listOrderPayments.mockResolvedValue(
    payments || [
      { payment_id: "p2", payment_number: "PAY-2", amount_ngn: "5000.00", refunded_amount_ngn: "0", method: "bank_transfer" },
      { payment_id: "p1", payment_number: "PAY-1", amount_ngn: "100000.00", refunded_amount_ngn: "0", method: "bank_transfer" },
    ],
  );
  accountingRepo.findEntryBySource.mockResolvedValue(recognised ? { entry_id: "sale-je" } : null);
  repo.findForfeitEntry.mockResolvedValue(null);
  repo.findCancellationRequest.mockImplementation(async ({ statuses }) =>
    statuses.includes("pending_review") ? pending : null,
  );
  repo.findByIdempotencyKey.mockResolvedValue(null);
  invoicingRepo.nextNumber.mockResolvedValue("FLH-RF-0001");
  repo.insertRefund.mockImplementation(async ({ row }) => ({
    credit_note_id: "rf-1",
    ...row,
  }));
  repo.addRefundToPayment.mockResolvedValue({ payment_id: "x" });
  accounting.postEntry.mockResolvedValue({ entry_id: "je-1" });
  invoicingRepo.findCreditNoteById.mockResolvedValue({
    credit_note_id: "rf-1",
    invoice_id: "inv-1",
    total_ngn: "5000.00",
  });
  salesService.cancelOrderInTx.mockResolvedValue({ status: "cancelled" });
  return { inv, ord };
}

const record = (input) =>
  service.recordRefund({
    brand: "faitlynhair",
    user: USER,
    request_id: "r1",
    input: { invoice_id: "inv-1", method: "bank_transfer", ...input },
  });

const TARGET = {
  order_id: "ord-2",
  order_number: "FLH-SO-0002",
  status: "pending_payment",
  contact_id: "c1",
  contact_name: "Ada",
  total_ngn: "80000.00",
  balance_due_ngn: "80000.00",
};

function withTarget(target = {}, opts = {}) {
  const ctx = setup(opts);
  const tgt = { ...TARGET, ...target };
  salesRepo.findById.mockImplementation(async ({ id }) =>
    id === "ord-2" ? tgt : ctx.ord,
  );
  salesService.addPaymentInTx.mockResolvedValue({ ...tgt, status: "partially_paid" });
  return { ...ctx, tgt };
}

const move = (input) =>
  record({ method: "order_transfer", target_order_id: "ord-2", ...input });

beforeEach(() => jest.clearAllMocks());

test("overpayment moved to the same customer's other order: no journal, payment lands on the target", async () => {
  withTarget();
  await move({ amount_ngn: 5000, reason_category: "overpayment" });

  const row = repo.insertRefund.mock.calls[0][0].row;
  expect(row).toMatchObject({
    refund_method: "order_transfer",
    refund_reference: "FLH-SO-0002",
    paid_from_account_code: "2400",
    from_deposits_ngn: "5000.00",
  });
  expect(row.reason).toMatch(/moved to FLH-SO-0002/);
  // Same person's deposit moving between their own orders: nothing to post.
  expect(accounting.postEntry).not.toHaveBeenCalled();
  expect(repo.addRefundToPayment).toHaveBeenCalledWith(
    expect.objectContaining({ payment_id: "p2", amount_ngn: "5000.00" }),
  );
  expect(salesService.addPaymentInTx).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "ord-2",
      input: expect.objectContaining({
        method: "wallet",
        provider: "order_transfer",
        provider_reference: "FLH-RF-0001",
        amount_ngn: "5000.00",
        client_idempotency_key: "transfer:rf-1",
        _internal_order_transfer: true,
      }),
    }),
  );
  expect(events.emit).toHaveBeenCalledWith(
    "refund.moved_to_order",
    expect.objectContaining({ from_order_id: "ord-1", to_order_id: "ord-2" }),
  );
});

test("cancel-and-move a paid order: the sale is reversed into the new order's deposit, never the bank", async () => {
  withTarget({ total_ngn: "200000.00", balance_due_ngn: "200000.00" });
  await move({ amount_ngn: 105000, cancel_order: true });

  const lines = accounting.postEntry.mock.calls[0][0].lines;
  expect(lines.map((l) => [l.account_code, l.debit_ngn || null, l.credit_ngn || null])).toEqual([
    ["4090", "100000.00", null],
    ["2400", null, "100000.00"],
  ]);
  expect(lines.some((l) => l.account_code === "1100")).toBe(false);
  expect(salesService.cancelOrderInTx).toHaveBeenCalled();
  expect(salesService.addPaymentInTx).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ amount_ngn: "105000.00" }) }),
  );
});

test("moving to another customer's order needs a reason, and the deposit changes hands on the books", async () => {
  withTarget({ contact_id: "c2", contact_name: "Ada's mum" });
  await expect(move({ amount_ngn: 5000 })).rejects.toMatchObject({
    code: "TRANSFER_REASON_REQUIRED",
  });
  expect(repo.insertRefund).not.toHaveBeenCalled();

  jest.clearAllMocks();
  withTarget({ contact_id: "c2", contact_name: "Ada's mum" });
  await move({ amount_ngn: 5000, transfer_reason: "Mum is paying for her order" });
  const lines = accounting.postEntry.mock.calls[0][0].lines;
  expect(lines).toEqual([
    expect.objectContaining({ account_code: "2400", debit_ngn: "5000.00", contact_id: "c1" }),
    expect.objectContaining({ account_code: "2400", credit_ngn: "5000.00", contact_id: "c2" }),
  ]);
  expect(repo.insertRefund.mock.calls[0][0].row.reason).toMatch(/Mum is paying/);
});

test("can't move more than the receiving order still owes", async () => {
  withTarget({ balance_due_ngn: "3000.00" });
  await expect(move({ amount_ngn: 5000 })).rejects.toMatchObject({
    code: "TRANSFER_TOO_LARGE",
  });
  expect(repo.insertRefund).not.toHaveBeenCalled();
  expect(salesService.addPaymentInTx).not.toHaveBeenCalled();
});

test("refusals: no target, the same order, a cancelled target", async () => {
  withTarget();
  await expect(record({ method: "order_transfer", amount_ngn: 5000 })).rejects.toMatchObject({
    code: "TRANSFER_TARGET_REQUIRED",
  });
  await expect(move({ amount_ngn: 5000, target_order_id: "ord-1" })).rejects.toMatchObject({
    code: "TRANSFER_SAME_ORDER",
  });
  withTarget({ status: "cancelled" });
  await expect(move({ amount_ngn: 5000 })).rejects.toMatchObject({
    code: "TRANSFER_TARGET_CLOSED",
  });
  expect(repo.insertRefund).not.toHaveBeenCalled();
});

test("the quote offers Move to another order only on an order's invoice", async () => {
  setup();
  const q = await service.getQuote({ brand: "faitlynhair", invoice_id: "inv-1" });
  expect(q.methods.map((m) => m.value)).toContain("order_transfer");

  setup({ invoice: { order_id: null }, order: null });
  const q2 = await service.getQuote({ brand: "faitlynhair", invoice_id: "inv-1" });
  expect(q2.methods.map((m) => m.value)).not.toContain("order_transfer");
});
