"use strict";

// Refunds replace credit notes (owner directive, Nov 2026). The pure money
// rules: how much can still go back, which ledger bucket each naira comes out
// of, and that every journal balances. The service tests cover the
// transaction; these lock down the arithmetic.

jest.mock("../../../src/config/database", () => ({
  query: jest.fn(),
  transaction: jest.fn(),
}));

const {
  refundCapacity,
  planRefund,
  buildRefundLines,
  allocateToPayments,
} = require("../../../src/modules/invoicing/refund.service");

const s = (d) => d.toFixed(2);
const totals = (o = {}) => ({
  refunded_ngn: "0",
  from_deposits_ngn: "0",
  from_other_income_ngn: "0",
  from_credit_ngn: "0",
  from_sale_ngn: "0",
  legacy_credit_ngn: "0",
  ...o,
});

function balanced(lines) {
  const dr = lines.reduce((a, l) => a + Number(l.debit_ngn || 0), 0);
  const cr = lines.reduce((a, l) => a + Number(l.credit_ngn || 0), 0);
  expect(dr.toFixed(2)).toBe(cr.toFixed(2));
}

describe("refundCapacity", () => {
  test("paid order overpaid by ₦5,000 → excess comes from deposits, the rest is sale", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: true,
      net_paid: "105000",
      order_total: "100000",
      totals: totals(),
    });
    expect(s(c.deposits)).toBe("5000.00");
    expect(s(c.overpaid)).toBe("5000.00");
    expect(s(c.sale)).toBe("100000.00");
    expect(s(c.total)).toBe("105000.00");
  });

  test("part-paid (unrecognised) order → every naira paid is still a deposit", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: false,
      net_paid: "40000",
      order_total: "100000",
      totals: totals(),
    });
    expect(s(c.deposits)).toBe("40000.00");
    expect(s(c.sale)).toBe("0.00");
    expect(s(c.overpaid)).toBe("0.00");
    expect(s(c.total)).toBe("40000.00");
  });

  test("cancelled order whose deposit was forfeited → comes back out of Other Income", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: false,
      forfeited: true,
      net_paid: "30000",
      order_total: "100000",
      totals: totals(),
    });
    expect(s(c.other_income)).toBe("30000.00");
    expect(s(c.deposits)).toBe("0.00");
    expect(s(c.total)).toBe("30000.00");
  });

  test("earlier sale refunds shrink what is left; never more than was paid", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: true,
      net_paid: "100000",
      order_total: "100000",
      totals: totals({ refunded_ngn: "60000", from_sale_ngn: "60000" }),
    });
    expect(s(c.sale)).toBe("40000.00");
    expect(s(c.total)).toBe("40000.00");
  });

  test("an old issued credit note that sent no money is still owed → AR bucket", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: true,
      net_paid: "100000",
      order_total: "100000",
      totals: totals({ legacy_credit_ngn: "20000" }),
    });
    expect(s(c.credit)).toBe("20000.00");
    expect(s(c.sale)).toBe("80000.00");
    expect(s(c.total)).toBe("100000.00");
  });

  test("standalone invoice → paid amount less earlier refunds, from the sale", () => {
    const c = refundCapacity({
      orderBacked: false,
      invoice_paid: "50000",
      totals: totals({ refunded_ngn: "10000", from_sale_ngn: "10000" }),
    });
    expect(s(c.sale)).toBe("40000.00");
    expect(s(c.total)).toBe("40000.00");
  });

  test("nothing paid → nothing refundable", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: false,
      net_paid: "0",
      order_total: "100000",
      totals: totals(),
    });
    expect(s(c.total)).toBe("0.00");
  });
});

describe("planRefund", () => {
  const cap = refundCapacity({
    orderBacked: true,
    recognised: true,
    net_paid: "107500",
    order_total: "107500",
    totals: totals(),
  });

  test("deposits first, then the sale; VAT pro-rated off the sale part", () => {
    const capOver = refundCapacity({
      orderBacked: true,
      recognised: true,
      net_paid: "112500",
      order_total: "107500",
      totals: totals(),
    });
    // ₦5,000 excess + ₦10,750 of a sale carrying 7.5% VAT (₦7,500 on ₦107,500).
    const p = planRefund({
      amount: "15750",
      capacity: capOver,
      tax_ngn: "7500",
      total_ngn: "107500",
    });
    expect(s(p.deposits)).toBe("5000.00");
    expect(s(p.sale)).toBe("10750.00");
    expect(s(p.sale_vat)).toBe("750.00");
    expect(s(p.sale_net)).toBe("10000.00");
  });

  test("more than can go back → null", () => {
    expect(planRefund({ amount: "107500.01", capacity: cap })).toBeNull();
  });

  test("exactly the refundable amount is allowed", () => {
    expect(planRefund({ amount: "107500", capacity: cap })).not.toBeNull();
  });
});

describe("buildRefundLines", () => {
  test("every bucket balances against the account the money left from", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: true,
      net_paid: "120000",
      order_total: "107500",
      totals: totals({ legacy_credit_ngn: "2500" }),
    });
    const plan = planRefund({
      amount: "50000",
      capacity: c,
      tax_ngn: "7500",
      total_ngn: "107500",
    });
    const lines = buildRefundLines({
      plan,
      paid_from_account: "1100",
      contact_id: "c1",
      reference: "FLH-SO-0001",
    });
    balanced(lines);
    const codes = lines.map((l) => l.account_code);
    expect(codes).toEqual(["2400", "1200", "4090", "2100", "1100"]);
    expect(lines.at(-1).credit_ngn).toBe("50000.00");
  });

  test("overpayment only → DR Customer Deposits / CR Bank, nothing touches revenue", () => {
    const c = refundCapacity({
      orderBacked: true,
      recognised: true,
      net_paid: "105000",
      order_total: "100000",
      totals: totals(),
    });
    const plan = planRefund({ amount: "5000", capacity: c, tax_ngn: "0", total_ngn: "100000" });
    const lines = buildRefundLines({
      plan,
      paid_from_account: "1120",
      contact_id: "c1",
      reference: "X",
    });
    balanced(lines);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ account_code: "2400", debit_ngn: "5000.00" });
    expect(lines[1]).toMatchObject({ account_code: "1120", credit_ngn: "5000.00" });
  });
});

describe("allocateToPayments", () => {
  const payments = [
    { payment_id: "p2", payment_number: "PAY-2", amount_ngn: "5000", refunded_amount_ngn: "0" },
    { payment_id: "p1", payment_number: "PAY-1", amount_ngn: "100000", refunded_amount_ngn: "0" },
  ];

  test("newest payment first, spilling over to older ones", () => {
    expect(allocateToPayments(payments, "8000")).toEqual([
      { payment_id: "p2", payment_number: "PAY-2", amount_ngn: "5000.00" },
      { payment_id: "p1", payment_number: "PAY-1", amount_ngn: "3000.00" },
    ]);
  });

  test("skips what was already refunded off a payment", () => {
    const partly = [{ ...payments[0], refunded_amount_ngn: "5000" }, payments[1]];
    expect(allocateToPayments(partly, "1000")).toEqual([
      { payment_id: "p1", payment_number: "PAY-1", amount_ngn: "1000.00" },
    ]);
  });

  test("more than the payments carry → null", () => {
    expect(allocateToPayments(payments, "105000.01")).toBeNull();
  });
});
