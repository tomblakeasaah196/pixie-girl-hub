# Pre-order stock deduction — fulfilling a pre-order when its stock arrives

> Companion to universal pre-orders (migration 000086). This is the other half:
> once the stock a pre-order has been waiting on comes in, the Hub applies it to
> the pre-orders **first**, before that stock is ever exposed to a new sale.

## The problem this solves

Under universal pre-orders, an out-of-stock line is **accepted as a pre-order**
rather than blocked:

- At **placement**, each line tries to reserve stock. If the variant is out of
  stock, the line is flagged `is_preorder` (on the line and the order), a
  `preorder_ready_by` deadline is set, and the buyer is told it ships on the
  production window.
- When that order is **paid**, `markPaid` tries to draw each line from stock. A
  pre-order line has none, so the draw is savepointed and the line is recorded
  as a **shortfall** (an internal note + `order.stock_shortfall` → ops alert).
  The payment still goes through — the gateway already took the money.

So a **paid pre-order** is money taken with no stock behind it; an **unpaid
pre-order** (e.g. an instalment plan) is a placement waiting on its balance.
Until this feature, **nothing linked newly-received stock back to those waiting
orders** — ops had to notice by hand, days later, when a stylist couldn't be
assigned the hair.

## What happens now

Every stock receipt that **raises on-hand** — Goods Reception (a posted GRN),
production in, or a positive count/adjustment — triggers a pre-order
**allocation** for that variant:

| Pre-order state | Action when stock arrives |
|---|---|
| **Paid** (money landed — status paid/assigned/order_ready/dispatched/completed) | **Draw** the units (a `sale` movement) — exactly as `markPaid` would have if the stock had been there. Relieves the shelf; the line is fulfilled. |
| **Unpaid** (pending_payment / partially_paid) | **Reserve** the units — hold them for that order so a walk-in can't buy them out from under it. They draw normally when the balance is paid. |

**Priority when the arriving quantity can't cover everyone:** paid orders first,
then **oldest-first** within each group. Partial receipts allocate down that
queue until the arriving pool runs out; whatever is left keeps its pre-order flag
and is picked up by the next receipt.

Once a line is fully backed by stock its `is_preorder` flag clears; when an
order has no waiting lines left, `is_preorder` clears on the header and
`preorder_fulfilled_at` is stamped. Ops **and** sales are notified ("New stock
fulfilled N pre-orders — ready to assign/ship").

### Why the books stay right

The `order.paid` sale journal already posts **COGS + inventory relief** for every
line — including a pre-order line — at payment. A `sale` movement is deliberately
GL-excluded (the order.paid journal owns its COGS). So a paid pre-order draws
only the **physical** shelf; the receive that raised on-hand and this draw net to
zero inventory, which is exactly right — the unit came in and went straight out
to a buyer who already paid. No double posting.

### Why it can't double-draw (idempotency)

The arriving pool is `available = on_hand − reserved` under a row lock, and each
order's outstanding demand is **re-derived from the movement ledger** every pass
(units already drawn + units already reserved). So allocation only ever fills a
**genuine deficit against genuinely-available stock** — an at-least-once event
redelivery, or the deploy sweep running on top of the live path, allocates
nothing. Using `available` (not raw on-hand) as the pool also keeps the SSOT
invariant `reserved ≤ on_hand` true for both the draw and the reserve.

## How it runs

- **Live path** — `stock.service.applyMovement` enqueues a durable
  `stock.received` event (transactional outbox) on every inbound movement,
  deduped per movement. The worker dispatches it **post-commit** →
  `sales/preorder-allocation.service.allocateForVariant`. Post-commit so the
  allocator sees committed on-hand and its draws never bloat or roll back the
  goods receipt.
- **Safety net / backfill** — `scripts/backfill-preorder-allocations.js`
  (`npm run backfill:preorder-allocations`) sweeps, brand by brand, every variant
  that still has an open pre-order **and** every variant *holding* stock that a
  size-adjacent sibling's pre-orders could be filled from
  (`sales.repo.variantsStockedForSiblingPreorders`), then applies whatever stock
  is available. The second list is what makes the **rewig overflow** (below)
  reachable from a sweep at all: the overflow is keyed on the variant whose
  stock has *arrived*, and a variant with pre-orders of its own has no spare
  pool by definition — so a sweep built only from the first list always hit
  `pool <= 0` and returned before the overflow could run. A Large sitting on the
  shelf while the Extra Large beside it was on back-order was therefore
  unreachable by any sweep; only a fresh receipt of that Large fired the
  substitution. The donor list is a *candidate* list only —
  `allocateForVariant` re-runs the whole rewig decision (master switch, mode,
  per-listing override, direction, whole-line-only), so a candidate the brand's
  config would not substitute is simply a no-op. It
  is wired into the production deploy (`.github/workflows/ci.yml`, right after
  migrations) so **every deploy reconciles** anything the live path missed —
  history from before this feature, or an event dropped while the worker was
  down. Because allocation is idempotent, running it on every deploy is safe and
  a no-op when there's nothing to do. Each run is logged to
  `shared.preorder_allocation_runs` (so `hasEverRun` distinguishes the first
  historical backfill from a routine reconcile). Sweeps are silent — no customer
  email, no ops storm; the live path owns the ops/sales notification.

## Rewig overflow — arriving stock can fill the size next to it

Once a variant's own pre-orders are covered, whatever is **left** of the
arriving pool is offered to the pre-orders of **size-adjacent sibling** bases
(`allocateRewigOverflow`), using the same donor decision every other rewig path
shares (`catalogue/rewig.service.pickRewigDonorProductId`) — so this can never
fulfil a substitution the brand's Rewig config wouldn't otherwise allow. It is
**whole-line only**, the same rule as at checkout: a partial fill is not a
substitution, it is a pre-order with extra steps. A line already partly sourced
from its own variant keeps waiting for the rest of that stock rather than being
spliced across two donors.

A substitution re-points the order line at the donor SKU — and with it **any
still-open Studio job** behind that line (`service_jobs.repointJobsForLine`).
The job matters: the Studio's assignment gate asks whether the order drew or
holds a unit of **the job's own variant**, so a job left pinned to the ordered
(empty) size keeps refusing the stylist with the donor unit already drawn. Done
and void jobs are never moved — their variant records which wig was actually
worked on, and a line with a unit already drawn or held is excluded from
substitution anyway.

## Telling the customer — the email-only button

On the order (**Sales → order → the Pre-order card**) there's a
**"Notify customer (email)"** button. It sends a branded transactional email —
"your pre-ordered item has arrived and we're preparing it" — **by email only**.
It deliberately does **not** go through Comms Studio (which could pick a
configured WhatsApp/IG channel); it composes and sends straight through the email
service, so it can only ever reach the customer by email. It's manual (a human
decides when to send), refuses gracefully if the customer has no email on file,
and stamps `preorder_arrival_notified_at` (shown as "Customer emailed about
arrival on …"). Resend is allowed — stock can arrive in waves. Requires
`sales:edit`. Endpoint: `POST /api/v1/sales/orders/:id/preorder-arrival-email`.

## Seeing it / running it by hand — the "Fulfilled pre-orders" modal

Sales → **Pre-orders** tab → **Fulfilled pre-orders** button opens a modal that
is the visibility surface for all of the above (the main Pre-orders table only
lists orders *still* waiting, so fulfilled ones need their own home):

- **Fulfilled** — pre-orders stock has been applied to, newest first, each with
  its current order status (so you can see one that has since gone
  paid → dispatched) and whether the customer was emailed the arrival notice.
- **Still waiting** — pre-orders not yet covered, soonest ship-by first with
  overdue flagged, so the modal also answers "is anything stuck?".
- **Last reconcile** — the most recent run from `shared.preorder_allocation_runs`
  (when, mode, how many fulfilled), so the screen is proof the automation ran.
- **Run backfill now** (`sales:edit`) — a confirm-first manual reconcile for the
  **active brand**, with ops+sales notifications ON, so a manual run behaves
  exactly like a real stock receipt. Idempotent, so it's safe to click any time.
  Endpoints: `GET /api/v1/sales/preorders/history`,
  `POST /api/v1/sales/preorders/backfill`.

Note the manual run executes in the web process, so
`preorder-allocation.subscribers` is registered there too (see `src/server.js`) —
otherwise the in-process `preorder.allocated` notification would have no listener
on a manual run.

## Where it lives

| Piece | File |
|---|---|
| Allocation engine | `src/modules/sales/preorder-allocation.service.js` |
| Live trigger (outbox) + ops/sales notify | `src/modules/sales/preorder-allocation.subscribers.js` |
| `stock.received` enqueue | `src/modules/stock/stock.service.js` (`applyMovement`) |
| Customer arrival email | `src/modules/sales/preorder-arrival.service.js` |
| History modal read + manual run | `src/modules/sales/preorder-history.service.js` |
| History modal (frontend) | `apps/admin/src/pages/sales/PreorderHistoryModal.tsx` |
| Pre-order queries | `src/modules/sales/sales.repo.js` |
| Deploy/backfill reconcile | `scripts/backfill-preorder-allocations.js` |
| Fulfilment timestamps | `sales_orders.preorder_fulfilled_at`, `preorder_arrival_notified_at` (000097 / 000387) |
| Run audit table | `shared.preorder_allocation_runs` (000388) |

## When the order is changed before the stock arrives

A pre-order changed (Sales → order → **Change Order**) to a product that is in
stock stops being a pre-order immediately and fully — line and order flag,
production window, shortfall note, campaign marker, customer wording, and on a
paid order the cost booked for the unit that never arrived. It is **not**
counted as a fulfilled pre-order, and when the original item later arrives the
allocator never sees this order (it reads waiting lines only), so the units go
to the next waiting customer or the shelf. Details:
`docs/ORDER_AMENDMENTS.md` → "A pre-order swapped for an in-stock product
clears *fully*".

## When a paid pre-order is cancelled before the stock arrives

Refund → *Also cancel order* (or approving a cancellation request) on a paid
pre-order that is still waiting reverses the cost the order.paid journal
booked for the never-drawn unit (DR Inventory FG / CR COGS) in the same
transaction, so cost of goods isn't left on the books for a sale that no longer
exists. Details: `docs/REFUNDS.md` → "Stock always comes back", step 5.

## The pre-order hold — an order with a waiting item is not ready

Owner directive (Nov 2026, **hard block**): while any item on an order is still
on pre-order (`sales_orders.is_preorder`), the order may not be marked **Order
ready**, **Dispatched** or **Completed**, booked with a courier, or handed to
one. Each of those tells the customer something about her parcel that isn't
true yet. There is no override and no partial shipment; to ship without the
item, take it off with Change Order.

Before this the only fulfilment gate was the Studio's (`order-readiness.js`),
which counts Studio jobs — and a plain product line never opens one. On a mixed
order (an in-stock styled wig + an unstyled pre-order item) the wig's QC pass
released the order: "Order Ready" message, Logistics parcel, item not in the
building.

`src/modules/sales/preorder-hold.js` is the one predicate, enforced at:

| Where | What happens while held |
|---|---|
| Studio QC pass (`service-jobs.service`) | Stylist's job completes as normal; the order is **not** moved to `order_ready`, no message, no parcel. The QC audit row records `held_by_preorder` |
| Manual status move (`sales.service.setOrderStatus`) | `order_ready` / `dispatched` / `completed` refused `409 PREORDER_WAITING`, naming the item and its ships-by date. The admin dropdown hides them; the order's Pre-order card says why |
| Logistics readiness (`logistics.repo READINESS_SQL`) | New band **`awaiting_preorder`** ("Item still on pre-order"), checked before `awaiting_studio` |
| Book courier (`logistics.service.bookDeliveryTx`) | Refused — the `acknowledge_not_ready` "book anyway" does **not** apply to this band |
| Delivery moves (`advanceDelivery`) | Any forward move of a parcel that hasn't left (`queued`/`booked`), including the "mark delivered" shortcut, is refused. A parcel already on the road is not stranded |

**Release.** After the allocator commits, every order whose last waiting item
it just covered goes through `releaseAfterPreorder`: if its Studio work is
already done (it was held at the QC pass), it moves to `order_ready` with the
same effects that QC pass would have had — "Order Ready" message, Logistics
delivery, shipment stamped on its jobs. Runs whether or not notifications are
on, so the deploy/backfill sweep releases too. A plain product order (no Studio
jobs) keeps its manual path, which the hold now allows.

**Customer page.** `/pay/<token>` (landing + storefront) and `/track/<token>`
(storefront) show a **Pre-order** notice — the waiting items, the window and the
ships-by date — from `preorder` on the public preview / tracking payload
(`preorderHold.publicPreorder`: item names and dates only).

## A size that runs out between checkout and payment

The payment-time stock draw (`sales.service.drawStockForOrder` — the first
payment of any size, or full settlement) used to flag a short line as a
pre-order straight away. It now asks the shared rewig decision first
(`drawFromRewigDonor` → `rewig.service.resolveDonorVariant`, the same call
checkout and Change Order make): if a size-adjacent sibling base is in stock and
the brand's Rewig config allows it, the units are drawn from that base **at the
line's own recorded cost** (a resize is never a revaluation; the order.paid
journal costs the line from the same snapshot), the line and any Studio job
already open for it are repointed at the donor with the "resize to …" note, and
a line that was waiting as a pre-order stops waiting (flag cleared, order
re-derived, shortfall note pruned). Whole-line only — a line that already drew
part of its own size is never split across two bases — and savepointed, so a
failed donor draw leaves the line to the normal shortfall path (pre-order). The
customer is not told about the resize: she ordered that size and gets it.


## Rewig is always tried before anything is called unavailable (owner rule)

Owner directive (Nov 2026): *"Rewig should always be tried before confirming any
unavailability. ALWAYS."* Every place that decides or tells someone an item is
unavailable consults the shared rewig decision (`rewig.service`) first:

| Where | Before saying… | How |
|---|---|---|
| Checkout, every channel (`createOrderTx`) | "pre-order" | existing donor fallback |
| Change Order + its preview (`amendment.service`) | "pre-order" | existing substitution |
| Stock arrival (`preorder-allocation`) | — | primary pass + rewig overflow |
| Payment-time draw (`drawStockForOrder`) | "pre-order" | `rewig-fill` (draw) |
| Pre-order hold — status moves, courier booking/moves, QC | "still on pre-order" | `preorderHold({ tryRewig: true })` → `rewig-fill.fillWaitingLinesFromRewig` |
| Studio "assign stylist" | "This hair isn't in stock" | `rewig-fill` on the job's line |
| Reinstate a cancelled order (dry run + commit) | "no longer in stock — back as a pre-order" | `resolveDonorVariant` (dry run) / `rewig-fill` (hold) |
| Customer badges: storefront, cart (styled, base and bundle lines), sales-campaign products and bundles | "pre-order" / "sold out" | `rewigBonusSql` adds stock an adjacent size could be resized from |

`src/modules/sales/rewig-fill.js` is the one implementation of "a donor was
found — take it": draw (revenue states) or hold (otherwise) at the line's own
cost, repoint the line and any open Studio job with the resize note, and clear
the line's pre-order state. Whole line only; savepointed.

**Keeping the passive displays true.** The allocator now also runs when a hold
is released (`release_reserve` enqueues `stock.received` like a receipt), and an
hourly sweep (`jobs/schedulers/preorder-rewig-sweep.js`, run mode `event`)
re-runs the deploy reconcile for every brand — catching what moves no stock at
all (Rewig adjacency switched on, a mode or listing override changed, a size
family linked).

**Admin.** The order's **Move to…** dropdown offers Order ready / Dispatched /
Completed even while an item is waiting, and Logistics keeps **Book courier**
usable, so staff can trigger the attempt; the server refuses only when no
adjacent size can fill it.
