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
released, status `cancelled`, reason stamped, `order.cancelled` emitted). On an
unrecognised order whatever deposit is left after the refund is forfeited to
Other Income — the kept cancellation fee. A pending cancellation request is
marked `superseded`. The invoice is closed as `refunded` and its reminders
cancelled. Stock that was already drawn as a sale is **not** returned
automatically — use Stock → Adjustments if the goods come back.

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
