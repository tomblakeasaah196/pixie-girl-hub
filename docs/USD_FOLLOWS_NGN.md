# Dollar prices follow the Naira price

**Owner decision (Nov 2026):** "once a product is added or a price changes in
Naira it automatically computes and gives the accurate dollar price." Always:
the $ box is no longer typed by hand. Every existing $ price was brought into
line at the approved rate when this shipped.

Before this, a $ price changed only when someone typed it or the CEO applied a
rate. A corrected ₦ price (₦388 → ₦388,000) therefore kept a stale or blank
dollar price until the next rate apply.

## The rule

```
$ = ₦ ÷ catalogue_config.usd_fx_rate, rounded by catalogue_config.usd_rounding
```

- **When it applies:** on INSERT, or whenever either side of a ₦/$ pair is
  written with a new value. So a typed $ is replaced, and a form that sends the
  old $ alongside a new ₦ still gets the new $.
- **Clearing the ₦ price** clears its $, because the $ was derived from it.
- **A $ price with no ₦ price** (e.g. a $-only partner price) is left as
  written, since there is nothing to follow. This matches what the rate tool
  has always done.
- **Rounding** is the rate tool's maths (`usd-reprice.repo roundExpr`, JS mirror
  `usd-reprice.service roundUsd`, SQL `shared.usd_round`):
  - `exact` = 2 dp, half-up
  - `whole` = nearest dollar
  - `ninety_nine` = floor + .99
  - **₦0 is $0 under every rounding.** Before this, a ₦0 colour premium became
    +$0.99 under .99 rounding.
- **Where the rate and rounding come from:** both are stored on
  `catalogue_config` by the rate tool (Catalogue → Config → **Apply USD
  exchange rate**, CEO approval). The same rate converts every dollar checkout.

### Where it applies

The same set of pairs as the rate tool:

| Table | Pairs |
|---|---|
| `product_variants` (base products) | storefront, POS, wholesale, partner, compare-at |
| `styled_products` | retail, compare-at |
| `styled_product_variants` | price override, compare-at |
| `styled_size_tiers`, `styled_lace_sizes`, `styled_product_colours` | premium |
| `bundle_offers` | bundle price |
| `shared.service_offerings` | base price, compare-at (rate of the row's `business`) |

### Not applied

- **No approved rate** (`usd_fx_rate` NULL): $ prices stay as typed, and the
  admin $ boxes stay editable.
- **Care & Accessories SKUs** (`product_variants` of a non-`base` product):
  their $ prices are separately authored. The rate tool skips them too, and
  their admin screens keep editable $ boxes.
- **The two bulk writers that set $ themselves.** Each runs
  `set_config('pgh.usd_explicit', 'on', true)` in its transaction, which is
  transaction-local:
  - **Temporary discount:** start (`startRunTx`) and edit-safe restore
    (`restoreTx`). The sale writes the planned sale $ (the ₦ cut in proportion,
    under the sale's **Dollar rounding**) and puts back the exact pre-sale $.
    The flag keeps the shelf identical to the run's recorded `after_value`.
    The restore, and every `presaleExpr` lookup (website was-price, bundles
    never discounted twice), compares against that value.
  - **Rate tool:** apply and undo. Apply writes every $ at the new rate and
    stores the rate and its rounding. Undo restores the snapshot and then puts
    the **previous** run's rate and rounding back in force, re-deriving every $
    from today's ₦ at that rate. Otherwise the next ₦ edit would price its $ at
    the rate just undone. If there is no earlier run, the snapshot stands and
    the rate is left as it is.

A staff ₦ edit made **during** a sale is not flagged. Its $ follows at once, and
the sale's restore treats both as the edit that stands (counted once in
`kept_edits`).

## Where it lives

- `migrations/000401_usd_follows_ngn.sql`:
  - `shared.usd_round()` and `shared.fn_usd_follows_ngn()` (the trigger)
  - the services trigger
  - for each existing brand: template 000105 plus the one-off sync (below)
- `migrations/template/000105_business_usd_follows_ngn.sql.template`:
  `catalogue_config.usd_rounding` plus one `trg_usd_follows_ngn` per priced
  table. It is re-run by `repair-business-schema` on every deploy, and is
  idempotent.
- `src/modules/catalogue/usd-reprice.{repo,service}.js` and
  `temporary-discount.{repo,service}.js`: `markExplicitUsd`, the rounding
  stored with the rate, and the undo rate.
- Admin: `apps/admin/src/pages/catalogue/AutoUsdField.tsx` and
  `apps/admin/src/lib/auto-usd.ts`. The read-only $ box ("auto · ₦ ÷ 1,300")
  on the styled product, colours, variant overrides, size tiers, lace ladder,
  bundles, services and base products. It is editable only while no rate is
  approved.

## The one-off sync (migration 000401)

For each brand with an approved rate:

1. `usd_rounding` is set to the last applied (not undone) run's rounding.
2. If a temporary discount is **live**, its $ records are rewritten to the new
   rule:
   - Each on-sale ₦ price's $ twin is recorded as before = ₦before ÷ rate and
     after = ₦after ÷ rate.
   - A $ record with no ₦ partner is dropped (that ₦ wasn't changed by the
     sale).
   - Care SKUs are untouched.

   This lets the sale end exactly on ₦ ÷ rate. A **legacy** (v1, USD-only)
   live sale skips the brand; its snapshot owns those $ prices.
3. Every followed $ price is set to ₦ ÷ rate, writing only the rows that differ.
   The NOTICE reports the row count.

## Tests

- `tests/helpers/usd-follows-ngn-pglite.node.cjs` runs against real PostgreSQL,
  via `tests/unit/catalogue/usd-follows-ngn-db.test.js`. It covers:
  - the deploy sync
  - the owner's ₦388 → ₦388,000 example
  - typed $, cleared ₦, Care, $-only prices, another brand
  - no rate
  - the flag's transaction scope
  - rounding parity between `shared.usd_round`, `roundExpr` and `roundUsd`
  - a sale live across the deploy
  - a sale started and ended by the engine afterwards, with a staff edit
    mid-sale
  - the rate tool's apply and undo with the trigger on
- `tests/unit/catalogue/usd-rate-approval.test.js`: the explicit flag, rounding
  stored with the rate, and the undo rate.
- `tests/unit/catalogue/temporary-discount-lifecycle.test.js`: the sale flags
  its start and restore.
