"use strict";

/**
 * Change Order × pre-order residue.
 *
 * When a pre-order is changed to a product that is on the shelf, the pre-order
 * must come off EVERYWHERE — not just the line/order flag:
 *   • the "paid but nothing to draw" stock_shortfall note ops chase,
 *   • campaign checkout's `preorder` marker and its "Contains pre-order
 *     item(s)." sentence in the fulfilment notes,
 *   • the customer's wording (the order_amended letter's status line),
 *   • and on a paid order, the cost order.paid booked for the unit that never
 *     arrived (reversed in the amendment journal).
 * And an order that starts waiting again must not carry the previous cycle's
 * "fulfilled / customer notified" stamps.
 */

const mockQuery = jest.fn();
jest.mock("../../../src/config/database", () => ({
  ex: () => mockQuery,
  query: jest.fn(),
  transaction: jest.fn(),
}));

const {
  scrubPreorderNotes,
  scrubPreorderResidue,
  PREORDER_NOTE_SENTENCE,
} = require("../../../src/modules/sales/amendment.repo");
const { summarisePreorderChange } = require("../../../src/modules/sales/pricing/amendment-diff");
const { buildAmendmentLines } = require("../../../src/modules/sales/sales.postings");
const { ACCOUNTS } = require("../../../src/modules/accounting/posting-map");
const salesRepo = require("../../../src/modules/sales/sales.repo");

beforeEach(() => mockQuery.mockReset());

describe("scrubPreorderNotes", () => {
  const notes = (obj) => JSON.stringify(obj);

  test("drops shortfall entries for variants no longer waiting, keeps the rest", () => {
    const out = scrubPreorderNotes({
      internal_notes: notes({
        channel: "storefront",
        stock_shortfall: {
          flagged_at: "2026-11-01T00:00:00Z",
          lines: [{ variant_id: "jamila" }, { variant_id: "still-waiting" }],
        },
      }),
      customer_notes: null,
      is_preorder: true,
      waiting_variant_ids: ["still-waiting"],
    });
    expect(JSON.parse(out.internal_notes)).toEqual({
      channel: "storefront",
      stock_shortfall: {
        flagged_at: "2026-11-01T00:00:00Z",
        lines: [{ variant_id: "still-waiting" }],
      },
    });
    expect(out.customer_notes).toBeNull();
  });

  test("an order that is no longer a pre-order loses every marker", () => {
    const out = scrubPreorderNotes({
      internal_notes: notes({
        channel: "campaign",
        preorder: { line_count: 1, items: ["Jamila Rae"] },
        stock_shortfall: { lines: [{ variant_id: "jamila" }] },
      }),
      customer_notes: `Leave at the gate\nDelivery zone: Lekki (gig).\n${PREORDER_NOTE_SENTENCE}`,
      is_preorder: false,
      waiting_variant_ids: [],
    });
    expect(JSON.parse(out.internal_notes)).toEqual({ channel: "campaign" });
    expect(out.customer_notes).toBe("Leave at the gate\nDelivery zone: Lekki (gig).");
  });

  test("a still-waiting order keeps its campaign marker and sentence", () => {
    const out = scrubPreorderNotes({
      internal_notes: notes({ preorder: { line_count: 2 } }),
      customer_notes: PREORDER_NOTE_SENTENCE,
      is_preorder: true,
      waiting_variant_ids: ["x"],
    });
    expect(out).toEqual({ internal_notes: null, customer_notes: null });
  });

  test("free-text internal notes are never touched", () => {
    const out = scrubPreorderNotes({
      internal_notes: "called her, she is fine waiting",
      customer_notes: null,
      is_preorder: false,
      waiting_variant_ids: [],
    });
    expect(out).toEqual({ internal_notes: null, customer_notes: null });
  });
});

describe("scrubPreorderResidue", () => {
  test("writes only when something changed; a sentence-only note becomes NULL", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          internal_notes: null,
          customer_notes: PREORDER_NOTE_SENTENCE,
          is_preorder: false,
          waiting_variant_ids: [],
        },
      ],
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await scrubPreorderResidue({ client: {}, brand: "pixiegirl", id: "ord-1" });
    expect(res).toEqual({ internal_notes: false, customer_notes: true });
    const [sql, params] = mockQuery.mock.calls[1];
    expect(sql).toMatch(/NULLIF\(\$3, ''\)/);
    expect(params).toEqual(["ord-1", null, "", true]);
  });

  test("nothing to scrub → no UPDATE", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ internal_notes: null, customer_notes: "Gift wrap", is_preorder: false, waiting_variant_ids: [] }],
    });
    await scrubPreorderResidue({ client: {}, brand: "pixiegirl", id: "ord-1" });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

describe("summarisePreorderChange — the customer's status line", () => {
  test("the wait is over", () => {
    expect(summarisePreorderChange({ was_preorder: true, is_preorder: false })).toBe(
      "Good news — everything on your order is now in stock, so there is no longer a production wait.",
    );
  });

  test("a new made-to-order item states its window and date", () => {
    expect(
      summarisePreorderChange({
        was_preorder: false,
        is_preorder: true,
        flagged_names: ["Jamila Rae — 22 inch"],
        min_weeks: 4,
        max_weeks: 8,
        ready_by: "2027-01-07",
      }),
    ).toBe("Jamila Rae — 22 inch is made to order and ships in about 4–8 weeks (by 7 Jan 2027).");
  });

  test("one item now in stock while another still waits", () => {
    expect(
      summarisePreorderChange({
        was_preorder: true,
        is_preorder: true,
        cleared_names: ["Nala Sleek"],
      }),
    ).toBe("Good news — Nala Sleek is now in stock.");
  });

  test("no pre-order change → nothing said", () => {
    expect(summarisePreorderChange({ was_preorder: false, is_preorder: false })).toBe("");
    expect(summarisePreorderChange({ was_preorder: true, is_preorder: true })).toBe("");
  });
});

describe("buildAmendmentLines — cost reversed on a removed pre-order unit", () => {
  test("swap of equal-cost items nets COGS and inventory to zero and still balances", () => {
    const lines = buildAmendmentLines({
      delta_total_ngn: "0",
      delta_net_ngn: "0",
      delta_shipping_ngn: "0",
      delta_tax_ngn: "0",
      cogs_added_ngn: "150000.00",
      cogs_reversed_ngn: "150000.00",
      revenue_account_code: "4000",
      reference: "PXG-SO-0101",
    });
    const total = (side) => lines.reduce((n, l) => n + Number(l[side] || 0), 0);
    expect(total("debit_ngn")).toBe(total("credit_ngn"));
    const inv = lines.filter((l) => l.account_code === ACCOUNTS.INVENTORY_FG);
    expect(inv.map((l) => l.debit_ngn || `-${l.credit_ngn}`)).toEqual(["-150000.00", "150000.00"]);
  });

  test("a pure removal of a paid pre-order posts DR Inventory / CR COGS", () => {
    const lines = buildAmendmentLines({
      delta_total_ngn: "-395000.00",
      delta_net_ngn: "-395000.00",
      delta_shipping_ngn: "0",
      delta_tax_ngn: "0",
      cogs_added_ngn: "0",
      cogs_reversed_ngn: "150000.00",
      revenue_account_code: "4000",
      reference: "PXG-SO-0101",
    });
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: ACCOUNTS.INVENTORY_FG, debit_ngn: "150000.00" }),
        expect.objectContaining({ account_code: ACCOUNTS.COGS, credit_ngn: "150000.00" }),
      ]),
    );
  });
});

describe("markOrderPreorder — a new waiting cycle", () => {
  test("clears the previous cycle's fulfilled / notified stamps only when the order was not already waiting", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await salesRepo.markOrderPreorder({
      client: {},
      brand: "pixiegirl",
      order_id: "ord-1",
      ready_by: "2027-01-07",
      min_weeks: 4,
      max_weeks: 8,
    });
    const sql = mockQuery.mock.calls[0][0];
    expect(sql).toMatch(
      /preorder_fulfilled_at = CASE WHEN is_preorder\s+THEN preorder_fulfilled_at ELSE NULL END/,
    );
    expect(sql).toMatch(
      /preorder_arrival_notified_at = CASE WHEN is_preorder\s+THEN preorder_arrival_notified_at ELSE NULL END/,
    );
  });
});
