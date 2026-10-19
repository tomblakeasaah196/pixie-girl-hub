"use strict";

/**
 * The repair for credits left by Nomba fees the customer paid.
 *
 * FLH-SO-0267 is the shape: a ₦414,000 order whose Nomba payment was credited
 * 415,800 (Nomba's order.amount, fee 1,800 included), so the order held a
 * ₦1,800 "credit" the customer never had. The repair takes exactly the fee out
 * of the payment and posts the matching journal. It touches nothing it can't
 * fully explain: every other credit is left for a person to decide.
 */

const mockClient = { query: jest.fn() };

jest.mock("../../../src/config/database", () => ({
  transaction: jest.fn(async (fn) => fn(mockClient)),
}));
jest.mock("../../../src/modules/sales/gateway-charge-repair.repo", () => ({
  ordersInCredit: jest.fn(),
  lockOrder: jest.fn(),
  nombaPaymentsWithWebhook: jest.fn(),
  reducePayment: jest.fn(),
}));
jest.mock("../../../src/modules/accounting/accounting.service", () => ({
  postEntry: jest.fn(async () => ({ entry_id: "je-1" })),
}));
jest.mock("../../../src/middleware/audit", () => ({
  audit: jest.fn(async () => {}),
}));
jest.mock("../../../src/config/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const repo = require("../../../src/modules/sales/gateway-charge-repair.repo");
const accounting = require("../../../src/modules/accounting/accounting.service");
const { audit } = require("../../../src/middleware/audit");
const repair = require("../../../src/modules/sales/gateway-charge-repair.service");
const { money } = require("../../../src/utils/money");

const BRAND = "faitlynhair";

const order = (over = {}) => ({
  order_id: "ord-267",
  order_number: "FLH-SO-0267",
  status: "paid",
  contact_id: "contact-1",
  total_ngn: "414000.00",
  amount_paid_ngn: "415800.00",
  ...over,
});

/** A Nomba payment credited at Nomba's gross, as the webhook reported it. */
const payment = (over = {}) => ({
  payment_id: "pay-1",
  payment_number: "FLH-PAY-0300",
  method: "nomba_online",
  amount_ngn: "415800.00",
  fee_ngn: "500.00", // the schedule fee booked as ours at capture
  paid_currency: null,
  provider_reference: "nomba-FLH-SO-0267-mv8b81z5",
  order_amount: "415800",
  tx_fee: "1800",
  tx_type: "online_checkout",
  currency: "NGN",
  applied_ngn: "414000.00",
  bank_matched: false,
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe("planOrder — what may be repaired", () => {
  test("FLH-SO-0267: the whole credit is Nomba's fee → fixable", () => {
    const plan = repair.planOrder({ order: order(), payments: [payment()] });

    expect(plan.fixable).toBe(true);
    expect(plan.credit_ngn).toBe("1800.00");
    expect(plan.fixes).toEqual([
      expect.objectContaining({
        payment_number: "FLH-PAY-0300",
        amount_ngn: "415800.00",
        gateway_fee_ngn: "1800.00",
        new_amount_ngn: "414000.00",
        booked_fee_ngn: "500.00",
      }),
    ]);
  });

  test("two fee-inclusive payments whose fees make up the whole credit → fixable", () => {
    const plan = repair.planOrder({
      order: order({ amount_paid_ngn: "417600.00" }),
      payments: [
        payment({ amount_ngn: "201800.00", order_amount: "201800", applied_ngn: "200000.00" }),
        payment({
          payment_id: "pay-2",
          payment_number: "FLH-PAY-0301",
          amount_ngn: "215800.00",
          order_amount: "215800",
          applied_ngn: "214000.00",
        }),
      ],
    });

    expect(plan.fixable).toBe(true);
    expect(plan.fixes.map((f) => f.new_amount_ngn)).toEqual(["200000.00", "214000.00"]);
  });

  test("a real overpayment is left for a person — the credit is not the fee", () => {
    const plan = repair.planOrder({
      order: order({ amount_paid_ngn: "419000.00" }),
      payments: [payment({ amount_ngn: "419000.00", order_amount: "419000" })],
    });

    expect(plan.fixable).toBe(false);
    expect(plan.reasons.join()).toMatch(/neither the Nomba fees credited/);
  });

  test("a credit with no fee-inclusive Nomba payment (e.g. a downgrade) is left alone", () => {
    const plan = repair.planOrder({ order: order(), payments: [] });

    expect(plan.fixable).toBe(false);
    expect(plan.reasons.join()).toMatch(/no Nomba payment/);
  });

  test("a payment already credited at our amount is not touched", () => {
    const plan = repair.planOrder({
      order: order(),
      payments: [payment({ amount_ngn: "414000.00", order_amount: "415800" })],
    });

    expect(plan.fixes).toEqual([]);
    expect(plan.fixable).toBe(false);
  });

  test("a payment matched to a bank statement line is left for a person", () => {
    const plan = repair.planOrder({
      order: order(),
      payments: [payment({ bank_matched: true })],
    });

    expect(plan.fixable).toBe(false);
    expect(plan.reasons.join()).toMatch(/bank statement/);
  });

  test("a payment an invoice applied in full is left for a person", () => {
    const plan = repair.planOrder({
      order: order(),
      payments: [payment({ applied_ngn: "415800.00" })],
    });

    expect(plan.fixable).toBe(false);
    expect(plan.reasons.join()).toMatch(/invoice applied/);
  });

  test("USD captures and terminal payments are never read as fee-inclusive", () => {
    for (const p of [
      payment({ paid_currency: "USD" }),
      payment({ currency: "USD" }),
      payment({ tx_type: "pos" }),
      payment({ tx_fee: null }),
      payment({ tx_fee: "not-a-number" }),
    ]) {
      expect(repair.planOrder({ order: order(), payments: [p] }).fixes).toEqual([]);
    }
  });
});

describe("planOrder — a foreign card: the customer paid only a share of Nomba's fee", () => {
  // Live figures (dry run, 2026-10-19): FLH-SO-0238 was a ₦465,000 order paid
  // by foreign card. Nomba's fee was 4% (₦18,600); the customer paid only the
  // capped ₦1,800 on top (₦466,800 collected); Nomba took the rest from us.
  const foreign = () => ({
    order: order({
      order_number: "FLH-SO-0238",
      total_ngn: "465000.00",
      amount_paid_ngn: "466800.00",
    }),
    payments: [
      payment({
        payment_number: "FLH-PAY-0180",
        amount_ngn: "466800.00",
        order_amount: "466800",
        tx_fee: "18600",
        applied_ngn: "465000.00",
      }),
    ],
  });

  test("FLH-SO-0238: only the ₦1,800 comes out; ₦18,600 − ₦1,800 is our fee", () => {
    const plan = repair.planOrder(foreign());

    expect(plan.fixable).toBe(true);
    expect(plan.fixes).toEqual([
      expect.objectContaining({
        amount_ngn: "466800.00",
        new_amount_ngn: "465000.00",
        gateway_fee_ngn: "18600.00",
        customer_charge_ngn: "1800.00",
        new_fee_ngn: "16800.00",
      }),
    ]);
  });

  test("the customer's share follows Nomba's rule: 1.4%, capped at ₦1,800", () => {
    expect(repair.nombaCustomerFee(money("125000")).toFixed(2)).toBe("1750.00");
    expect(repair.nombaCustomerFee(money("15000")).toFixed(2)).toBe("210.00");
    expect(repair.nombaCustomerFee(money("465000")).toFixed(2)).toBe("1800.00");
  });

  test("a credit that is not the customer's share is left for a person (FLH-SO-0247)", () => {
    // ₦40,000 charged → the customer's share would be ₦560, not ₦534.80.
    const plan = repair.planOrder({
      order: order({ total_ngn: "40000.00", amount_paid_ngn: "40534.80" }),
      payments: [
        payment({ amount_ngn: "40534.80", order_amount: "40534.80", tx_fee: "2334.80", applied_ngn: "38734.80" }),
      ],
    });

    expect(plan.fixable).toBe(false);
    expect(plan.reasons.join()).toMatch(/nor the customer's share/);
  });

  test("a real overpayment smaller than a foreign-card fee is still left alone", () => {
    const f = foreign();
    f.order.amount_paid_ngn = "470000.00"; // ₦5,000 over — not a ₦1,800 share
    f.payments[0].amount_ngn = "470000.00";
    f.payments[0].order_amount = "470000";

    expect(repair.planOrder(f).fixable).toBe(false);
  });

  test("a share is only ever read off a single payment", () => {
    const f = foreign();
    f.order.amount_paid_ngn = "668600.00";
    f.payments.push(
      payment({ payment_id: "pay-2", payment_number: "FLH-PAY-0181", amount_ngn: "201800.00", order_amount: "201800", applied_ngn: "0" }),
    );

    expect(repair.planOrder(f).fixable).toBe(false);
  });
});

describe("correctionLines — the journal", () => {
  const fix = {
    gateway_fee_ngn: "1800.00",
    customer_charge_ngn: "1800.00",
    booked_fee_ngn: "500.00",
    new_fee_ngn: "0.00",
  };

  test("takes the fee out of deposits and settlement, and reverses the fee booked as ours", () => {
    const lines = repair.correctionLines({
      fix,
      order_number: "FLH-SO-0267",
      contact_id: "contact-1",
    });

    expect(lines).toEqual([
      expect.objectContaining({ account_code: "2400", debit_ngn: "1800.00", contact_id: "contact-1" }),
      expect.objectContaining({ account_code: "1140", credit_ngn: "1800.00" }),
      expect.objectContaining({ account_code: "1140", debit_ngn: "500.00" }),
      expect.objectContaining({ account_code: "5513", credit_ngn: "500.00" }),
    ]);
    const sum = (k) => lines.reduce((s, l) => s + Number(l[k] || 0), 0);
    expect(sum("debit_ngn")).toBe(sum("credit_ngn"));
  });

  test("no fee booked as ours → just the deposit/settlement pair", () => {
    const lines = repair.correctionLines({
      fix: { ...fix, booked_fee_ngn: "0.00" },
      order_number: "FLH-SO-0267",
    });

    expect(lines).toHaveLength(2);
  });

  test("foreign card (FLH-SO-0238): the customer's share out, the rest of Nomba's fee booked as ours", () => {
    const lines = repair.correctionLines({
      fix: {
        gateway_fee_ngn: "18600.00",
        customer_charge_ngn: "1800.00",
        booked_fee_ngn: "500.00",
        new_fee_ngn: "16800.00",
      },
      order_number: "FLH-SO-0238",
      contact_id: "contact-1",
    });

    expect(lines).toEqual([
      expect.objectContaining({ account_code: "2400", debit_ngn: "1800.00" }),
      expect.objectContaining({ account_code: "1140", credit_ngn: "1800.00" }),
      // ₦16,800 is ours; ₦500 was already booked at capture.
      expect.objectContaining({ account_code: "5513", debit_ngn: "16300.00" }),
      expect.objectContaining({ account_code: "1140", credit_ngn: "16300.00" }),
    ]);
    // Settlement: 466,800 captured − 500 booked − 1,800 − 16,300 = 448,200,
    // exactly what Nomba paid out (466,800 − its 18,600 fee).
    const settlement = 466800 - 500 - 1800 - 16300;
    expect(settlement).toBe(466800 - 18600);
  });
});

describe("repairOrder — writes, under the lock", () => {
  test("reduces the payment, posts one idempotent journal, audits — and nothing customer-facing", async () => {
    repo.lockOrder
      .mockResolvedValueOnce(order())
      .mockResolvedValueOnce(order({ amount_paid_ngn: "414000.00" }));
    repo.nombaPaymentsWithWebhook.mockResolvedValue([payment()]);
    repo.reducePayment.mockResolvedValue({ payment_id: "pay-1" });

    const r = await repair.repairOrder({ brand: BRAND, order_id: "ord-267" });

    expect(r.repaired).toBe(true);
    expect(repo.reducePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_id: "pay-1",
        expected_amount_ngn: "415800.00",
        new_amount_ngn: "414000.00",
        new_fee_ngn: "0.00",
      }),
    );
    expect(accounting.postEntry).toHaveBeenCalledTimes(1);
    expect(accounting.postEntry.mock.calls[0][0].entry).toMatchObject({
      source_type: "payment",
      source_id: "pay-1",
      idempotency_key: "payment_gateway_charge_repair:pay-1",
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action_key: "sales.payment.gateway_charge_repair" }),
    );
  });

  test("an order that changed since the scan is skipped, not rewritten", async () => {
    // The credit was refunded in the meantime: the order now holds its total.
    repo.lockOrder.mockResolvedValueOnce(order({ amount_paid_ngn: "414000.00" }));
    repo.nombaPaymentsWithWebhook.mockResolvedValue([payment({ amount_ngn: "414000.00" })]);

    const r = await repair.repairOrder({ brand: BRAND, order_id: "ord-267" });

    expect(r.repaired).toBe(false);
    expect(repo.reducePayment).not.toHaveBeenCalled();
    expect(accounting.postEntry).not.toHaveBeenCalled();
  });

  test("a payment that moved under us aborts the whole order", async () => {
    repo.lockOrder.mockResolvedValueOnce(order());
    repo.nombaPaymentsWithWebhook.mockResolvedValue([payment()]);
    repo.reducePayment.mockResolvedValue(null);

    await expect(
      repair.repairOrder({ brand: BRAND, order_id: "ord-267" }),
    ).rejects.toThrow(/changed while being repaired/);
    expect(accounting.postEntry).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  test("if the order would not land on exactly its total, nothing is kept", async () => {
    repo.lockOrder
      .mockResolvedValueOnce(order())
      .mockResolvedValueOnce(order({ amount_paid_ngn: "414500.00" }));
    repo.nombaPaymentsWithWebhook.mockResolvedValue([payment()]);
    repo.reducePayment.mockResolvedValue({ payment_id: "pay-1" });

    await expect(
      repair.repairOrder({ brand: BRAND, order_id: "ord-267" }),
    ).rejects.toThrow(/nothing written/);
    expect(audit).not.toHaveBeenCalled();
  });
});

test("repairOrder on a foreign-card order writes the customer's share and our real fee", async () => {
  repo.lockOrder
    .mockResolvedValueOnce(order({ order_number: "FLH-SO-0238", total_ngn: "465000.00", amount_paid_ngn: "466800.00" }))
    .mockResolvedValueOnce(order({ order_number: "FLH-SO-0238", total_ngn: "465000.00", amount_paid_ngn: "465000.00" }));
  repo.nombaPaymentsWithWebhook.mockResolvedValue([
    payment({ amount_ngn: "466800.00", order_amount: "466800", tx_fee: "18600", applied_ngn: "465000.00" }),
  ]);
  repo.reducePayment.mockResolvedValue({ payment_id: "pay-1" });

  const r = await repair.repairOrder({ brand: BRAND, order_id: "ord-238" });

  expect(r.repaired).toBe(true);
  expect(repo.reducePayment).toHaveBeenCalledWith(
    expect.objectContaining({ new_amount_ngn: "465000.00", new_fee_ngn: "16800.00" }),
  );
  const lines = accounting.postEntry.mock.calls[0][0].lines;
  expect(lines.map((l) => [l.account_code, l.debit_ngn || l.credit_ngn])).toEqual([
    ["2400", "1800.00"],
    ["1140", "1800.00"],
    ["5513", "16300.00"],
    ["1140", "16300.00"],
  ]);
});
