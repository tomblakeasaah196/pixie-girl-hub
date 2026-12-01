# Temporary discount — a real site-wide sale

**Where:** Catalogue → **Styled** → **Temporary discount** (`/catalogue`, Styled tab toolbar).
**Who:** Catalogue **edit** permission. No approval step — a sale is a merchandising action that undoes itself.
**Code:** `src/modules/catalogue/temporary-discount.*` (service, repo, math, sql, validator, controller), sweep in `src/jobs/schedulers/temporary-discount.js`, migrations `000102` / `000103` (templates) and `000398` / `000399` (existing brands).

> Owner (Nov 2026): *"I reduce 20000 off every item and it reduces the price in catalogue both Naira and dollar and it does so everywhere. Paylink, website, everywhere. If it is for 10 days it does so for 10 days. From start day to end day and after that everything becomes normal again."*

## What it does

1. The owner picks a **period** (start + end date), a **reduction** (a percentage, or a flat ₦ amount off each item), a dollar rounding, the **Bundles** setting and the **Services** setting.
2. **Preview** shows exactly what will change, built by the same planner the sale uses: items going on sale per section, a before → after sample in ₦ and $, items the ₦ amount leaves alone, items that will sell below their minimum price, and how bundles are priced.
3. **Start sale now** (start date today) changes the shelf in one transaction. **Schedule sale** (a future start date) changes nothing until that day; the sweep starts it.
4. For the whole period every channel charges the sale price, because they all read the same catalogue columns. That covers the website (cards, cart, checkout), pay links, WhatsApp/Instagram order links, Quick Sale and sales-campaign pages.
5. After the end date everything returns to the pre-sale prices **by itself**. The sweep runs every minute, and the status read settles lazily too. **End now and restore prices** ends a sale early; **Cancel scheduled sale** drops one that has not started. **Change the end date** moves the end either way.

Only **one** sale can be open (scheduled or live) per brand. A partial unique index enforces this, so two people pressing Apply together cannot both win.

## The rules (owner decisions)

| Rule | Detail |
|---|---|
| **Price lists** | Website (`price_storefront_*`) and POS (`price_pos_*`) only. Wholesale and partner lists are never touched. |
| **What goes on sale** | Base and Care product variants, styled products (anchor price), styled variant price overrides and fixed-price bundles (see Bundles). **Services** (this brand only) go on sale only when the Services block says so (see Services). The size/lace/colour **premium ladders are not discounted**: a flat ₦ amount is exact on every item, and a percentage comes off the base/anchor price. |
| **Flat ₦ amount** | Comes off every price **above** it. An item priced at or below the amount keeps its price, so a sale never makes anything free or negative. This is per column, so a POS price below the amount is left alone even if the website price is cut. |
| **Percentage** | `price × (1 − p/100)`, rounded to the kobo. Must be below 100. |
| **Dollars** | $ follows ₦ **in proportion**: `new$ = old$ × new₦ / old₦`, then the chosen rounding (exact / whole / .99), and **never above the old $**. This keeps a hand-set $249.99 consistent and matches the USD engine's own rule (`usd-pricing.service` `lineUsd`), so an order switched to dollars is priced correctly before, during and after a sale. A price with no $ twin stays without one; the engine converts its ₦ at the rate. |
| **Was-price** | Each item's compare-at is set to its pre-sale price for the period (kept if it was already higher), then restored. |
| **Margin floor** | **Not enforced** by a sale (owner: "ignore the floor"). Preview and the run record **how many** items go below their minimum price. Coupons and points still respect the floor at checkout, as before. |

## Bundles: never discounted twice

Bundles are already discounted, so the **Bundles** block decides their price during a sale:

- **Keep bundle prices** (default): bundles sell at their normal bundle price.
- **Same reduction**: each bundle gets the sale's reduction **once** (a ₦ amount once per bundle, not per item).
- **Their own reduction**: a different % or ₦ amount, once per bundle.

How it holds on every path:

- **Fixed-price bundles**: the sale writes the bundle's own price (`bundle_offers.bundle_price_ngn/usd`) with the block's reduction, or leaves it alone.
- **Item-priced bundles** (`pct_off`, `amount_off`, `buy_x_get_y`, `tiered_qty`): every component is priced at its **pre-sale** price and the block's reduction comes off **after** the bundle's own discount. The bundle row carries the reduction as `sale_reduction_type` / `sale_reduction_value` (`temporary-discount.sql` `bundleSaleCols`, set only while a v2 sale is live and only on item-priced bundles).
- **Pre-sale component prices** come from one helper (`temporary-discount.sql` `presaleExpr`). It reads the live run's item rows and is used by:
  - retention `bundle.repo` (`listComponents` / `list` / `getById`), which serves the Catalogue, the website cart and checkout, and order links
  - `campaigns.bundles.repo` (`listBundleItems` / link queries)
  - `storefront.repo` (`listBundles` / `getBundleByCode`), whose cards are priced in the browser by `apps/storefront/src/lib/home-content.ts` `bundleEffectiveNgn` + `applyBundleSaleReduction`
- **Orders sent with a `bundle_id`** (Quick Sale, order links): `sales.service` `createOrder` step 1b puts a component line priced at today's sale price, or not priced at all, back to its pre-sale channel price before any discount runs. A deliberate staff price is left alone.
- **`amount_off` bundles** take the amount off **each unit** in every path (owner directive). The order engine (`sales/pricing/bundle.js`) used to take it off once.

The pure reduction math lives in one place (`temporary-discount.math` `applyBundleSaleReduction`) and is mirrored in the storefront browser helper.

## Services: full price unless the owner says so

> Owner (Dec 2026): *"the services are being considered when it is not supposed to be."*

"Services" are two things, and the **Services** block prices both:

- the **Service Catalogue** (`shared.service_offerings`: wig revamp, bleach knots, custom style, closure repair…), section `services`;
- **product variants of a product typed `service`** (`products.product_type = 'service'`: Faitlyn installation, maintenance). They stay in the `variants` section, so every pre-sale read (`variants:<id>:<col>`) is unchanged; the planner just prices those rows with the services block instead of the main reduction (`temporary-discount.service` `planRows`, `temporary-discount.sql` `serviceVariantExpr`).

The block, like Bundles (`temporary-discount.math` `serviceReductionFor`):

- **Keep service prices** (default, `service_mode = 'none'`): services sell at their normal price.
- **Same reduction** (`'same'`): services get the sale's own reduction.
- **Their own reduction** (`'own'`): a different % or ₦ amount (`service_discount_type` / `service_value`).

The preview and the run's `counts` report `services` (the catalogue) and `service_products` (service-typed variants) apart from `variants` (products). The website banner says **"off all products"** instead of "off everything" while services keep their price, and the staff banner names how services are priced.

**Live sale at upgrade** (migration `000402`, owner decision): a sale that is live when this ships gives its services back **at once**: every service ₦ / $ / was-price it wrote goes back to its pre-sale value (edit-safe: only where the shelf still holds the sale's value), and those item rows are removed from the run so its own end can never write them again. Products stay on sale until the run's end date. Orders already placed are **not** repriced; staff correct any with Change Order.

## The data

- `catalogue_temporary_discounts` (per brand): one row per sale.
  - `status`: `scheduled → active → ended | undone`.
  - `snapshot_version`: 1 = legacy USD-only run with a JSON `snapshot`; 2 = this design.
  - Also `bundle_mode` / `bundle_discount_type` / `bundle_value`, `service_mode` / `service_discount_type` / `service_value` (template `000106`, migration `000402`), `started_at`, `kept_edits` and `below_floor_count`.
- `catalogue_temporary_discount_items` (per brand): **every value a v2 sale changed**, as `(discount_id, section, pk, col, before_value, after_value)`.
  - The end-of-sale restore uses it.
  - Every pre-sale read uses it, through an index on `(section, pk, col)`.
- **Edit-safe restore.** A value goes back to `before_value` **only while the shelf still holds `after_value`**. Anything someone changed during the sale keeps their value, and the run counts it as a kept edit.
- **The order's sale record.** It is written by `createOrder` and read by Sales → Sale Events. Nothing is recomputed later:
  - `sales_orders.temporary_discount_id`: the live sale when the order was placed.
  - `sales_orders.sale_savings_ngn`: what the sale saved the customer (each line's list-price drop × quantity, plus the bundle block's reduction).
  - `sales_order_lines.presale_unit_price_ngn`: the pre-sale price, set only when the line was sold **at** a sale price; never a guess.
  - `sales_order_lines.bundle_offer_id`: the catalogue bundle a component line was sold in.
- **Existing orders never move.** Lines store their own price, and USD orders lock `display_total` / `fx_rate_used`. A sale starting or ending never reprices an order, invoice or pay link.

## Interlocks and edge cases

- **Apply USD exchange rate** (Catalogue → Config) is **refused while a sale is live**. Rewriting $ from sale ₦ prices would leave dollar prices at sale level after the sale ends. A scheduled sale does not block it.
- **SmartComm order links** snapshot each styled item's price when the link is created. While a sale runs, a line whose snapshot equals the item's **pre-sale** price shows and charges the sale price, so links sent before the sale follow it too. A price staff set to anything else (a negotiated quote) is left exactly as is.
- A scheduled sale whose whole window passes while the worker is down is closed **without ever touching prices**.
- Back-to-back sales: the sweep ends what is over **before** it starts what is due, so the new sale plans against restored prices.
- **Legacy live sale at upgrade** (migration `000399`): a USD-only sale that is live when this ships has its **bundle** prices restored at once (owner decision), and its bundles section is removed from its snapshot so its own end cannot write them again. The rest of that sale ends normally from its JSON snapshot.

## What customers and staff see (PR 2)

- **Website** (`apps/storefront`):
  - `GET /api/public/storefront/sale` returns the live sale, public-safe: the reduction, when it ends and how bundles are treated (`storefront.service` `getLiveSale`).
  - A **banner with a countdown** sits above the promo bar (`SaleBanner`) and disappears at the end.
  - Product cards show the **was-price** struck through and a **−₦20,000 / −10% badge** (`was_price_ngn/usd` from `fromPriceLateral`'s pre-sale twins).
  - The product page shows the was-price and **You save** for the picked variant (`was_price_*` on each variant, from `listVariants`' `presale_effective_*`).
  - The bag and checkout show **You save (sale)**: the quote's `was_unit_price_ngn` per line and `sale_savings_ngn` / `sale_savings_display`, display only.
- **Hub staff banner** (`SaleLiveBanner`, from `GET /catalogue/temporary-discount/live`, any signed-in staff): what is off, the bundles rule and the end, on every page.
- **Owner alerts** (`temporary-discount.alerts`) go to the executives plus whoever set the sale up:
  - when it starts;
  - 24 hours before it ends (claimed once per end date through `ending_soon_notified_for`, so extending re-arms it);
  - when it ends, with the results (cash collected, orders, savings, cash vs the days before).
- **Sales → Sale Events** (`sale-events.*`): cards for every sale, and one sale's report.
  - The report has headline numbers vs the same number of days just before the sale, a day-by-day series (with the before-period aligned by day) and top products and bundles.
  - Cash collected follows the house rule: captured/authorised payments on the sale's live orders.
  - The sale's orders are the ones stamped with its `temporary_discount_id`. A legacy USD-only run falls back to its window.
- **Customer announcement** (`temporary-discount.announce`):
  - Praxis drafts `{subject, body}` as soon as a sale is set up: Gemini first, then DeepSeek, then a written template, so it is never empty. The feature is `sale_announcement_ai` (migration `000400`).
  - The owner edits the draft in the modal and sends it once. Sending needs `email_campaigns:approve`.
  - It becomes an Email Campaigns template and campaign to every **customer** with an email address. Consent rules apply: the `email_unsubscribed` tag and `preferred_channel = none` are skipped.
  - The campaign pipeline adds the brand frame, the "Shop the sale" button and the unsubscribe link.
  - The minute sweep sends it in batches of 1,000 until done (`announcement_status`). The columns are added by migration `000104` / `000400`.

## Tests

- `tests/unit/catalogue/temporary-discount.test.js`: the math, the SQL helper guards, validation.
- `tests/unit/catalogue/temporary-discount-lifecycle.test.js`: apply now / schedule / start / end / undo / extend / races.
- `tests/unit/catalogue/temporary-discount-db.test.js`: real PostgreSQL (PGlite), covering:
  - migrations `000102` / `000103` / `000399`
  - the engine's own SQL end to end
  - the **real** `apply` / `undo` with every bundle read path
- `tests/unit/sales/temporary-sale-bundles.test.js`: the order engine's bundle math and line records.
- `tests/helpers/care-sales-pglite.node.cjs`: `createOrder` during a live sale records the pre-sale price, savings and the sale; the bag shows the saving and the public sale feed is live; after the sale, nothing.
- `tests/helpers/sale-events-pglite.node.cjs`: the Sale Events money SQL (cash vs order value, cancelled excluded, day alignment, top products and bundles) and the 24-hour nudge's once-per-end claim.
- `tests/unit/catalogue/temporary-discount-announce.test.js`: the draft fallback chain, HTML escaping, the once-only send and the owner alerts.
