"use strict";

// refund.service.recordRefund — the one-step "Record Refund" (owner
// directive, Nov 2026: no more credit notes). The repos are mocked; these
// tests guard the decisions: which bucket pays, what is written back onto the
// payments (so the order's paid figure nets the refund), when the order is
// cancelled / marked refunded, the invoice status, and the refusals.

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

beforeEach(() => jest.clearAllMocks());

test("overpayment refund: from Customer Deposits, netted off the newest payment, invoice untouched", async () => {
  setup();
  await record({ amount_ngn: 5000, reason_category: "overpayment", reference: "GTB123" });

  const row = repo.insertRefund.mock.calls[0][0].row;
  expect(row).toMatchObject({
    credit_note_number: "FLH-RF-0001",
    total_ngn: "5000.00",
    from_deposits_ngn: "5000.00",
    from_sale_ngn: "0.00",
    refund_method: "bank_transfer",
    refund_reference: "GTB123",
    paid_from_account_code: "1100",
    cancelled_order: false,
  });
  expect(repo.addRefundToPayment).toHaveBeenCalledWith(
    expect.objectContaining({ payment_id: "p2", amount_ngn: "5000.00" }),
  );
  const lines = accounting.postEntry.mock.calls[0][0].lines;
  expect(lines.map((l) => [l.account_code, l.debit_ngn || l.credit_ngn])).toEqual([
    ["2400", "5000.00"],
    ["1100", "5000.00"],
  ]);
  expect(accounting.postEntry.mock.calls[0][0].entry.idempotency_key).toBe("refund:rf-1");
  expect(invoicingRepo.setStatus).not.toHaveBeenCalled();
  expect(salesService.cancelOrderInTx).not.toHaveBeenCalled();
  expect(events.emit).toHaveBeenCalledWith("refund.recorded", expect.any(Object));
});

test("refund more than is refundable → 422 with the limit, nothing written", async () => {
  setup();
  await expect(record({ amount_ngn: 105000.01 })).rejects.toMatchObject({
    code: "REFUND_TOO_LARGE",
  });
  expect(repo.insertRefund).not.toHaveBeenCalled();
  expect(accounting.postEntry).not.toHaveBeenCalled();
});

test("refund + cancel on a paid order: excess from deposits, rest is a sales return; order cancelled without forfeit; invoice refunded", async () => {
  setup();
  await record({ amount_ngn: 105000, cancel_order: true });

  const row = repo.insertRefund.mock.calls[0][0].row;
  expect(row.from_deposits_ngn).toBe("5000.00");
  expect(row.from_sale_ngn).toBe("100000.00");
  expect(row.reason_category).toBe("order_cancelled");
  // Paid order: its stock goes back AND its COGS is reversed.
  expect(salesService.cancelOrderInTx).toHaveBeenCalledWith(
    expect.objectContaining({ forfeitDeposits: false, cogsBooked: true }),
  );
  expect(invoicingRepo.setStatus).toHaveBeenCalledWith(
    expect.objectContaining({ id: "inv-1", status: "refunded" }),
  );
  expect(invoicingRepo.cancelScheduledReminders).toHaveBeenCalled();
});

test("refund + cancel on a part-paid order: deposit returned, the rest is kept as the cancellation fee (forfeit on)", async () => {
  setup({
    invoice: { status: "partially_paid", amount_paid_ngn: "40000.00" },
    order: { status: "partially_paid", amount_paid_ngn: "40000.00" },
    payments: [{ payment_id: "p1", payment_number: "PAY-1", amount_ngn: "40000.00", refunded_amount_ngn: "0" }],
    recognised: false,
  });
  await record({ amount_ngn: 30000, cancel_order: true });

  const row = repo.insertRefund.mock.calls[0][0].row;
  expect(row.from_deposits_ngn).toBe("30000.00");
  // Part-paid: stock goes back, but its cost was never booked.
  expect(salesService.cancelOrderInTx).toHaveBeenCalledWith(
    expect.objectContaining({ forfeitDeposits: true, cogsBooked: false }),
  );
});

test("part-paid order refunded without cancelling: the invoice's paid figure comes down too", async () => {
  setup({
    invoice: { status: "partially_paid", amount_paid_ngn: "40000.00" },
    order: { status: "partially_paid", amount_paid_ngn: "40000.00" },
    payments: [{ payment_id: "p1", payment_number: "PAY-1", amount_ngn: "40000.00", refunded_amount_ngn: "0" }],
    recognised: false,
  });
  repo.listApplicationsForPayment.mockResolvedValue([
    { application_id: "a1", amount_applied_ngn: "40000.00" },
  ]);
  await record({ amount_ngn: 10000 });
  expect(repo.reduceApplication).toHaveBeenCalledWith(
    expect.objectContaining({ application_id: "a1", amount_ngn: "10000.00" }),
  );
});

test("whole sale given back on a completed order (no cancel) → order marked refunded", async () => {
  setup({ order: { status: "completed", amount_paid_ngn: "100000.00" } });
  await record({ amount_ngn: 100000, reason_category: "return" });
  expect(salesRepo.setStatus).toHaveBeenCalledWith(
    expect.objectContaining({ id: "ord-1", status: "refunded" }),
  );
  expect(invoicingRepo.setStatus).toHaveBeenCalledWith(
    expect.objectContaining({ status: "refunded" }),
  );
});

test("partial goodwill refund on a completed order → invoice partially refunded, order status kept", async () => {
  setup({ order: { status: "completed", amount_paid_ngn: "100000.00" } });
  await record({ amount_ngn: 10000, reason_category: "goodwill" });
  expect(salesRepo.setStatus).not.toHaveBeenCalled();
  expect(invoicingRepo.setStatus).toHaveBeenCalledWith(
    expect.objectContaining({ status: "partially_refunded" }),
  );
  expect(repo.addRefundToPayment).not.toHaveBeenCalled();
});

test("a dispatched order can't be cancelled with its refund", async () => {
  setup({ order: { status: "dispatched" } });
  await expect(record({ amount_ngn: 5000, cancel_order: true })).rejects.toMatchObject({
    code: "CANNOT_CANCEL",
  });
});

test("a pending customer cancellation request must be settled by cancelling — and is superseded", async () => {
  const pending = { request_id: "cr-1", request_number: "FLH-CR-0001" };
  setup({ order: { status: "cancellation_requested" }, pending });
  await expect(record({ amount_ngn: 5000 })).rejects.toMatchObject({
    code: "CANCEL_REQUIRED",
  });
  await record({ amount_ngn: 5000, cancel_order: true });
  expect(salesRepo.setCancellationStatus).toHaveBeenCalledWith(
    expect.objectContaining({ id: "cr-1", status: "superseded" }),
  );
});

test("draft invoice → refused", async () => {
  setup({ invoice: { status: "draft" } });
  await expect(record({ amount_ngn: 1 })).rejects.toMatchObject({ code: "NOT_REFUNDABLE" });
});

test("same idempotency key twice → the first refund comes back, nothing re-posted", async () => {
  setup();
  repo.findByIdempotencyKey.mockResolvedValue({ credit_note_id: "rf-1" });
  const out = await record({ amount_ngn: 5000, idempotency_key: "key-12345678" });
  expect(out.credit_note_id).toBe("rf-1");
  expect(repo.insertRefund).not.toHaveBeenCalled();
  expect(accounting.postEntry).not.toHaveBeenCalled();
  expect(events.emit).not.toHaveBeenCalled();
});

test("gateway refund posts against the gateway's settlement account", async () => {
  setup();
  await record({ amount_ngn: 5000, method: "paystack" });
  const lines = accounting.postEntry.mock.calls[0][0].lines;
  expect(lines.at(-1)).toMatchObject({ account_code: "1120", credit_ngn: "5000.00" });
});

test("quote: overpaid order defaults to an overpayment refund and names the limit", async () => {
  setup();
  const q = await service.getQuote({ brand: "faitlynhair", invoice_id: "inv-1" });
  expect(q).toMatchObject({
    refundable_ngn: "105000.00",
    overpaid_ngn: "5000.00",
    default_reason: "overpayment",
    default_method: "bank_transfer",
    can_cancel_order: true,
    must_cancel_order: false,
    blocked_reason: null,
  });
});
