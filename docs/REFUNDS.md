# Refunds (replacing credit notes)

**Owner directive (Nov 2026):** "No more credit notes. Someone overpays, we
refund and enter details. Someone wants to cancel an order, we refund and
cancel the order." The team knows the word *refund*; credit notes and their
line items confused everyone.

## What staff do

Payments (Invoicing) → **Refunds** → **Refund**, or the order's **Refunds** card
→ **Process Refund**, or an invoice → **Refund**, or tap the order's **In
credit** pill.

1. Find the invoice by **customer name, order # or invoice #**. Only paid /
   part-paid invoices are offered (`GET /invoicing/invoices?refundable=true`).
2. Amount (pre-filled with the overpayment if there is one, else everything
   that can still go back), reason (tap a chip), how it was sent (bank
   transfer, cash, Paystack, Nomba, OPay, Stripe), optional transaction id.
3. Optionally **Also cancel order** (forced when the customer has a pending
   cancellation request; not offered once dispatched/completed).

A refund records money that has **already left** — it posts at once, no
draft/issue step. Permission: `invoicing:approve`.

## Where the money comes from (refund.service.js)

The amount is split across four buckets, in order, and journalled against the
account the money left from (1100 bank, 1000 cash, gateway settlement):

| Bucket | When | Debit |
| --- | --- | --- |
| deposits | overpayment on a paid order; any money on an unpaid order | Customer Deposits 2400 |
| other income | deposit already forfeited when the order was cancelled | Other Income 4900 |
| credit | an old issued credit note that never paid anyone | AR 1200 |
| sale | a recognised sale given back | Sales Returns 4090 + VAT Output (pro rata) |

"Recognised" = the order has `fully_paid_at` or a `sales` journal (the
order.paid sale journal draws 2400 down by the order total).

## Deducts automatically

The deposit / other-income part is written onto the order's payment rows
(`sales_order_payments.refunded_amount_ngn`, newest first) and the order's
`amount_paid_ngn` trigger now sums `amount_ngn − refunded_amount_ngn`
(migration 000397). So an overpayment refund turns "In credit" back into
"Settled" on its own; a deposit returned on an open part-paid order raises its
balance (and the invoice's paid figure is reduced to match). A sale refund
never lowers the paid figure — the sale was reversed, not unpaid; the invoice
goes to `partially_refunded` / `refunded`, and a fully given-back order to
`refunded`.

## Cancelling with the refund

Runs `sales.service.cancelOrderInTx` in the same transaction (reservations
released, stock returned — below — status `cancelled`, reason stamped,
`order.cancelled` emitted). On an unrecognised order whatever deposit is left
after the refund is forfeited to Other Income — the kept cancellation fee. A
pending cancellation request is marked `superseded`. The invoice is closed as
`refunded` and its reminders cancelled.

### Stock always comes back

Owner directive (Nov 2026): "return stock automatically when a refund cancels
the order — ALWAYS. If not it makes the stock unfaithful." Every cancellation
— Refund → *Also cancel order*, the order drawer's **Cancel**, and approving a
customer's cancellation request — runs `sales.service.restockCancelledOrder`
before the status flips, in the same transaction:

1. **Release holds** (reservations) — as before.
2. **Return what the order took** — `stockService.returnOrderStock` reads the
   movement ledger (`stock.repo.netSoldByOrder`: the order's `sale` movements
   less any `return` already booked, per variant × location) and books a
   `return` movement for each, at the cost the sale went out at. Ledger-driven
   so a rewig substitution (a sibling variant) and a pre-order drawn later by
   the allocator come back too; netting makes a retry a no-op.
3. **Books follow the shelf only if the cost was booked.** A paid order's
   order.paid journal posted COGS, so each `return` posts DR Inventory FG /
   CR COGS. A part-paid order's draw is GL-excluded (no COGS yet), so its
   return is physical only (`postGl: false`). The test is
   `sales.service.isCogsBooked`: fully paid, or the sale journal exists.
4. Returned units are offered to waiting pre-orders first (`return` now
   enqueues `stock.received`, like a receipt).
5. **A paid pre-order that never arrived has its cost reversed by journal.**
   order.paid books COGS for every line, pre-orders included, but a pre-order
   unit is only drawn when its stock arrives — so a paid order cancelled while
   it is still waiting has no `return` to reverse that cost. Before the returns
   in step 2, `undrawnPreorderCost` reads the ledger and counts each variant's
   undrawn units (`preorder-cost.undrawnPreorderUnits`: line quantity − units
   drawn, capped at what is on **pre-order** lines, so a legacy order with no
   ledger is never touched). They are reversed at the line's captured cost,
   else the same weighted-average basis the sale journal used, as one
   `DR Inventory FG / CR COGS` entry (`salesPostings.buildUndrawnPreorderCogsReversalLines`,
   idempotency key `cancel_preorder_cogs:<order_id>`). Only when the cost was
   booked (same `isCogsBooked` test); a pre-order the allocator already drew
   is covered by its `return` instead. Change Order does the same for a
   pre-order line taken off a paid order (`docs/ORDER_AMENDMENTS.md`).

If the stock can't be put back, the cancellation fails rather than leaving a
cancelled order with its units still counted as sold. A refund that does
**not** cancel (e.g. a goodwill refund on a completed order) moves no stock.

## Move to another order (Dec 2026)

Method **Move to another order** (`order_transfer`) refunds the order and pays
the money onto another open order **in the same transaction** — the owner's
"use the refund to pay for another order". Nothing leaves the bank.

* **Who receives it:** the same customer's open orders that still owe money by
  default; **Another customer's order** is allowed with a required reason
  (`transfer_reason`, kept on the refund and the audit row).
* **Limits:** any amount the refund allows (with optional **Also cancel**), but
  never more than the receiving order's `balance_due_ngn`. The receiving order
  can't be draft / cancelled / refunded / failed / cancel-requested. Both
  orders are locked `FOR UPDATE`.
* **The receiving payment:** `sales.service.addPaymentInTx` on the refund's
  transaction — method `wallet`, provider `order_transfer`, provider_reference
  = the refund number, idempotency key `transfer:<refund id>`. It runs every
  normal side effect (paid/part-paid status, stock draw, Studio job, invoice
  mirror, order.paid) but posts **no capture journal**: the money is already
  in Customer Deposits.
* **Books:** the refund's credit side is **Customer Deposits 2400** on the
  receiving order's customer instead of a bank account. For the same customer
  the deposit part (DR 2400 / CR 2400 on one person) is netted away, so a
  plain deposit move posts no journal; a reversed sale posts DR Sales Returns
  (+VAT) / CR 2400. A different customer: DR 2400 (them) / CR 2400 (the other).
* **Cash Collected:** a moved payment is not new cash —
  `order-status.notMovedPaymentSql` keeps provider `order_transfer` out of every
  cash-collected query, while it still counts toward the order's paid amount.

Tests: `tests/unit/invoicing/refund-move-to-order.test.js`.

## Safety

* Invoice + order rows locked (`FOR UPDATE`) before the figures are read.
* `client_idempotency_key` (unique) — a double tap records once.
* A payment can never be refunded beyond its amount (guarded UPDATE).
* GL entry idempotency key `refund:<id>`.
* A cancellation approved through Sales already refunded the customer — those
  orders are refused.

## Storage

A refund is a `credit_notes` row with `kind = 'refund'`, status `refunded`,
numbered `<PREFIX>-RF-0001` (template 000101 / migration 000397). Old credit
notes stay readable and show as **Old credit note**; the legacy
`/invoicing/credit-notes` endpoints remain for compatibility.

Tests: `tests/unit/invoicing/refund-plan.test.js`, `refund-service.test.js`,
`refunds-db.test.js` (PGlite: the real migration + SQL).
