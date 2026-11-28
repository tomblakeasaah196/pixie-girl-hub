/**
 * Sales Campaigns — PUBLIC service (V2.2 §6.22 + §6.4).
 *
 * Powers the no-login landing page at /sale/:slug. Resolves the campaign to a
 * single brand using (in order): the brand set by hostBrandResolverMiddleware
 * (subdomain), then an explicit brand hint from header/query. We never fan a
 * slug query across all brands — that gave an attacker a timing oracle and
 * doubled DB load per public hit. Returns only public-safe data — never cost
 * prices, never the other brand's data, never draft/pending campaigns.
 */

"use strict";

const repo = require("./campaigns.repo");
const bundleRepo = require("./campaigns.bundles.repo");
const bundleService = require("./campaigns.bundles.service");
const { computeDeals } = require("./campaigns.deals.service");
const main = require("./campaigns.service");
const events = require("./campaigns.events");
const salesService = require("../sales/sales.service");
const salesRepo = require("../sales/sales.repo");
const couponService = require("../retention/coupon.service");
const zonesService = require("../logistics/zones.service");
const paymentLink = require("../sales/payment-link.service");
const paymentSettings = require("../sales/payment-settings.service");
const brandUrls = require("../../utils/brand-urls");
const contactsRepo = require("../../shared/contacts/contacts.repo");
const styledRepo = require("../catalogue/styled.repo");
const careGate = require("../catalogue/care-accessories.gate");
const styledVariantsRepo = require("../catalogue/styled_variants.repo");
const rewigService = require("../catalogue/rewig.service");
const { transaction, query } = require("../../config/database");
const { money, toCurrencyString } = require("../../utils/money");
const { NotFoundError, AppError } = require("../../utils/errors");
const { logger } = require("../../config/logger");
const { getSupportContact, supportSentence } = require("../../config/support");
const stages = require("./checkout.stages");
const usdPricing = require("../../services/usd-pricing.service");

const { BRANDS } = require("../../config/brands");

// Strip human formatting from a phone so "+234 (0)801 234 5678" and
// "08012345678" don't create duplicate contacts or fail length checks.
function normalizePhone(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const plus = trimmed.startsWith("+") ? "+" : "";
  return plus + trimmed.replace(/[^0-9]/g, "");
}

// Build a buyer-facing support block + a one-line sentence for messages.
function buildSupport(brand, brandConfig) {
  const c = getSupportContact(brand, brandConfig);
  return {
    contact: c,
    meta:
      c.whatsapp || c.email
        ? { whatsapp: c.whatsapp, email: c.email, message: supportSentence(c) }
        : null,
    sentence: supportSentence(c),
  };
}

// Pre-order delivery estimate for the checkout response so the UI can show
// "ships in N weeks" the moment the buyer pays.
function preorderResponse(order, campaign) {
  const pre = order && order._preorder;
  if (!pre || !pre.is_preorder) return null;
  const base = Number(campaign.delivery_weeks) || 0;
  const extra =
    campaign.preorder_extra_weeks === null ||
    campaign.preorder_extra_weeks === undefined
      ? 4
      : Number(campaign.preorder_extra_weeks);
  const weeks = base + extra;
  return {
    is_preorder: true,
    item_count: pre.line_count,
    items: pre.names,
    delivery_weeks: weeks,
    message: weeks
      ? `Pre-order confirmed — your item${pre.line_count > 1 ? "s" : ""} ship${pre.line_count > 1 ? "" : "s"} in about ${weeks} weeks.`
      : "Pre-order confirmed — we'll be in touch with your delivery date.",
  };
}

// Statuses that are publicly visible (the landing page exists for these).
const PUBLIC_STATUSES = new Set(["scheduled", "live", "paused", "ended"]);

// Fetch brand public identity info for the landing payload.
async function getBrandPublic(brand) {
  const { rows } = await query(
    `SELECT business_key, display_name, storefront_domain, sales_subdomain,
            support_email, instagram_handle, praxis_voice_profile,
            show_viewer_count_policy, viewer_count_floor
       FROM shared.business_config
      WHERE business_key = $1 AND is_active = true`,
    [brand],
  );
  return rows[0] || null;
}

// Attach brand public info to a landing payload.
function withBrandInfo(payload, brandInfo) {
  if (!brandInfo) return payload;
  const support = getSupportContact(brandInfo.business_key, brandInfo);
  return {
    ...payload,
    brand: {
      business_key: brandInfo.business_key,
      display_name: brandInfo.display_name,
      storefront_domain: brandInfo.storefront_domain,
      sales_subdomain: brandInfo.sales_subdomain,
      support_email: brandInfo.support_email,
      support_whatsapp: support.whatsapp || null,
      // Public Instagram handle (no @) — powers the Creator "tag us" modal.
      instagram_handle: brandInfo.instagram_handle || null,
      praxis_voice_profile: brandInfo.praxis_voice_profile,
      show_viewer_count_policy: brandInfo.show_viewer_count_policy,
      viewer_count_floor: brandInfo.viewer_count_floor,
    },
  };
}

/**
 * Resolve the campaign for a slug to a single brand.
 *
 * Priority order:
 *   1. `brand` already attached to the request by hostBrandResolverMiddleware
 *      (subdomain or admin-side X-Brand-Context).
 *   2. Explicit brandHint (query string or header) that matches an active brand.
 *
 * If neither resolves to a known brand we return null (→ 404). We deliberately
 * do NOT fan a slug query across every brand: that turns every public hit into
 * O(brands) DB queries and gives an attacker a timing oracle for slug
 * enumeration across brands. Subdomains are how production routes /sale/:slug.
 */
async function resolveCampaign({ slug, brand, brandHint }) {
  let targetBrand = null;
  if (brand && BRANDS.has(brand)) targetBrand = brand;
  else if (brandHint && BRANDS.has(brandHint)) targetBrand = brandHint;
  if (!targetBrand) return null;
  const c = await repo.findBySlug({ brand: targetBrand, slug });
  return c ? { campaign: c, brand: targetBrand } : null;
}

async function getLanding({ slug, brand, brandHint }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found || !PUBLIC_STATUSES.has(found.campaign.status)) {
    throw new NotFoundError("Campaign");
  }
  const { campaign, brand: resolvedBrand } = found;
  const state = main.resolveState(campaign);

  const [products, bundles, tiers, upsells] = await Promise.all([
    repo.listProducts({
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
    }),
    bundleService.listCampaignBundles({
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
    }),
    bundleService.listTiers({
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
    }),
    bundleService.listUpsells({
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
    }),
  ]);

  const careOn = await careGate.enabled(resolvedBrand);
  const publicProducts = careOn
    ? products
    : products.filter((p) => p.catalogue_role !== "retail");
  const payload = main.buildLandingPayload(campaign, publicProducts, state);
  // Campaigns follow the LIVE catalogue ₦/$ rate (owner, Sept 2026) — the
  // same rate checkout prices with — not a static per-campaign figure.
  payload.ngn_per_usd_rate = await usdPricing
    .catalogueRate(resolvedBrand)
    .catch(() => null);

  if (state === "live" || state === "before") {
    payload.bundles = careOn
      ? bundles || []
      : (bundles || []).filter(
          (bundle) =>
            !(bundle.components || []).some((component) => component.is_retail),
        );
    payload.tiers = tiers || [];
    payload.upsells = upsells || [];
    // A fixed-price bundle's own ₦ per catalogue $ (its bundle_price_usd), so
    // its card converts exactly as checkout prices it; else null → the rate.
    for (const b of payload.bundles) {
      const pair = await usdPricing
        .bundlePair({ brand: resolvedBrand, bundle_id: b.bundle_id })
        .catch(() => NO_USD_PAIR);
      b.ngn_per_usd = ngnPerUsd(pair.catalogue_ngn, pair.catalogue_usd);
    }
  }

  // Owner directive: the live-page social-proof overlays — the "X just bought
  // from Lekki/Ajah" purchase popups AND the "X viewing" viewer ticker — are
  // removed entirely, so no simulated social-proof is emitted.

  payload.starts_at = campaign.starts_at;
  payload.ends_at = campaign.ends_at;
  payload.exit_intent_enabled = campaign.exit_intent_enabled || false;
  payload.exit_intent_code = campaign.exit_intent_code || null;
  payload.exit_intent_discount_ngn = campaign.exit_intent_discount_ngn || null;
  payload.exit_intent_title = campaign.exit_intent_title || null;
  payload.exit_intent_body = campaign.exit_intent_body || null;
  payload.exit_intent_button = campaign.exit_intent_button || null;
  payload.show_viewer_count_policy = campaign.show_viewer_count_policy || null;
  payload.viewer_count_floor = campaign.viewer_count_floor || null;
  payload.last_call_surge_minutes = campaign.last_call_surge_minutes || 0;
  payload.vip_early_access_minutes = campaign.vip_early_access_minutes || 0;

  // Flexi Pay (PR-2): whether THIS campaign offers the instalment plan — the
  // storefront channel config AND the campaign's own allow_instalments toggle —
  // plus the plan name, terms and minimum-first-payment pct, so the checkout
  // renders the picker without a second round-trip. Never blocks the landing
  // page: a lookup failure degrades to "no instalments".
  try {
    payload.flexi_pay = await paymentSettings.publicConfig({
      brand: resolvedBrand,
      channel: "sales_campaign",
      campaign,
    });
  } catch {
    payload.flexi_pay = { instalments_enabled: false };
  }

  const brandInfo = await getBrandPublic(resolvedBrand);
  return withBrandInfo(payload, brandInfo);
}

/**
 * Storefront index for the sales subdomain root (no slug). Returns the
 * currently-open drop (if any), the next scheduled drops, and a short archive
 * of recent past drops — all public-safe fields only. Powers the editorial
 * "between drops" page and the VIP-gated archive.
 */
async function getIndex({ brand, brandHint }) {
  let targetBrand = null;
  if (brand && BRANDS.has(brand)) targetBrand = brand;
  else if (brandHint && BRANDS.has(brandHint)) targetBrand = brandHint;
  if (!targetBrand) throw new NotFoundError("Storefront");

  const pub = (c) => ({
    slug: c.slug,
    name: c.name,
    hero_image_url: c.landing_hero_image_url,
    og_image_url: c.og_image_url,
    hero_subtitle: c.landing_hero_subtitle,
    starts_at: c.starts_at,
    ends_at: c.ends_at,
    state: main.resolveState(c),
  });

  const [live, scheduled, ended] = await Promise.all([
    repo.findAll({
      brand: targetBrand,
      filters: { status: "live" },
      page: 1,
      page_size: 4,
      offset: 0,
    }),
    repo.findAll({
      brand: targetBrand,
      filters: { status: "scheduled" },
      page: 1,
      page_size: 3,
      offset: 0,
    }),
    repo.findAll({
      brand: targetBrand,
      filters: { status: "ended" },
      page: 1,
      page_size: 6,
      offset: 0,
    }),
  ]);

  // Only surface a live campaign whose window is actually open right now.
  const liveOpen = live.data.find((c) => main.resolveState(c) === "live");
  return {
    brand: targetBrand,
    active: liveOpen ? pub(liveOpen) : null,
    upcoming: scheduled.data.map(pub),
    past: ended.data.map(pub),
  };
}

async function getStock({ slug, brand, brandHint }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  // Stock is only meaningful (and safe to expose) while the campaign is
  // actually live; we hide it pre-launch (competitor scouting) and post-end
  // (the dataset is just stale).
  if (!found || main.resolveState(found.campaign) !== "live") {
    throw new NotFoundError("Campaign");
  }
  const { campaign, brand: resolvedBrand } = found;
  const products = await repo.listProducts({
    brand: resolvedBrand,
    campaign_id: campaign.campaign_id,
  });
  return products
    .filter((p) => p.include_exclude === "include" && p.product_id)
    .map((p) => ({
      link_id: p.link_id,
      product_id: p.product_id,
      styled_id: p.styled_id,
      stock_remaining: p.live_base_stock,
    }));
}

async function signup({ slug, brand, brandHint, input, ip, user_agent }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found) throw new NotFoundError("Campaign");
  const { campaign, brand: resolvedBrand } = found;

  const state = main.resolveState(campaign);
  if (state === "ended") {
    throw new AppError("CAMPAIGN_ENDED", "This campaign has ended", 409);
  }
  if (!campaign.signup_for_notifications) {
    throw new AppError(
      "SIGNUPS_DISABLED",
      "Notifications are not enabled for this campaign",
      409,
    );
  }

  return transaction(async (client) => {
    // Race guard: two concurrent signups for the same email/phone on the same
    // campaign would both pass the dedupe check below and double-insert (there
    // is no unique index on the legacy table yet). A transaction-level advisory
    // lock keyed on (campaign_id, identifier) serialises them without a schema
    // change. hashtext is 32-bit so we feed Postgres two keys: campaign + ident.
    const identifier =
      (input.email || "").toLowerCase().trim() ||
      (input.phone || "").trim() ||
      "anon";
    await client.query(
      `SELECT pg_advisory_xact_lock(
         hashtext($1::text),
         hashtext($2::text)
       )`,
      [campaign.campaign_id, identifier],
    );

    const existing = await repo.findSignup({
      client,
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
      email: input.email,
      phone: input.phone,
    });
    if (existing) {
      return { already_signed_up: true, signup_id: existing.signup_id };
    }

    // Find or create a CRM contact for this signup. Unlike the newsletter form
    // which requires both email and phone, campaign signups accept either alone.
    let contactId = null;
    if (input.email || input.phone) {
      const email = (input.email || "").toLowerCase().trim() || null;
      const phone = (input.phone || "").trim() || null;

      // Try to find an existing contact by email or phone.
      const { rows: existing_contact } = await client.query(
        `SELECT contact_id FROM shared.contacts
           WHERE is_deleted = false AND (
             (email = $1 AND $1 IS NOT NULL) OR
             (primary_phone = $2 AND $2 IS NOT NULL)
           )
           LIMIT 1`,
        [email, phone],
      );

      if (existing_contact[0]) {
        contactId = existing_contact[0].contact_id;
      } else {
        // Create a new contact with source='website' (same as newsletter signups).
        const { rows: created_contact } = await client.query(
          `INSERT INTO shared.contacts
             (contact_type, display_name, email, primary_phone, source, visible_to)
           VALUES (ARRAY['lead'], $1, $2, $3, 'website', ARRAY[$4])
           RETURNING contact_id`,
          [email || "Lead from campaign signup", email, phone, resolvedBrand],
        );
        if (created_contact[0]) {
          contactId = created_contact[0].contact_id;
        }
      }
    }

    const created = await repo.createSignup({
      client,
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
      input,
      contact_id: contactId,
      ip,
      user_agent,
    });
    await repo.incrementCounters({
      client,
      brand: resolvedBrand,
      id: campaign.campaign_id,
      deltas: { total_signups: 1 },
    });
    events.emit("signup_received", {
      brand: resolvedBrand,
      id: campaign.campaign_id,
      signup_id: created.signup_id,
    });
    return { already_signed_up: false, signup_id: created.signup_id };
  });
}

/**
 * Public checkout — the public landing page submits a cart + contact + gateway.
 *
 * Flow:
 *   1. Resolve campaign (must be live).
 *   2. Find-or-create a shared CRM contact (+ address).
 *   3. Map the client cart (bundle_id / product_id + qty) to order lines by
 *      resolving each to its constituent variant(s). Prices are NEVER trusted
 *      from the client — the discount engine re-prices server-side.
 *   4. Create the Sales Order via salesService.createOrder (handles discount,
 *      margin-floor, stock reservation, idempotency, audit).
 *   5. Initiate payment via paymentLink.createPaymentLink (gateway chain +
 *      automatic fallback).
 *   6. Return { order_id, payment_url } — the frontend redirects the customer.
 */
// ── Deal-ladder lines ─────────────────────────────────────
// Map a public cart to the line shape the deals engine needs. The GROSS deal
// discount (position ladder + stacking bonus + quantity tier + bulk) is built
// purely from quantities/kinds — it does NOT depend on prices — so this is all
// checkout needs to compute the figure it hands to salesService.createOrder.
//
//   bundle  → wig_units = Σ component quantities (a 3-wig bundle counts as 3)
//   raw     → an unstyled wig (feeds the reseller/bulk tier)
//   styled  → a styled wig (feeds the per-wig position ladder)
async function buildDealLines({ brand, cart }) {
  const lines = [];
  for (const item of cart || []) {
    const quantity = Number(item.quantity) || 0;
    if (quantity <= 0) continue;
    if (item.bundle_id) {
      const items = await bundleRepo.listBundleItems({
        brand,
        bundle_id: item.bundle_id,
      });
      const wigUnits = items.reduce(
        (a, bi) =>
          bi.catalogue_role === "retail"
            ? a
            : a + (Number(bi.quantity) || 1),
        0,
      );
      lines.push({
        kind: "bundle",
        bundle_id: item.bundle_id,
        quantity,
        wig_units: wigUnits || 0,
      });
    } else if (item.variant_id) {
      const { rows } = await query(
        `SELECT p.catalogue_role
           FROM ${brand}.product_variants pv
           JOIN ${brand}.products p ON p.product_id = pv.product_id
          WHERE pv.variant_id = $1`,
        [item.variant_id],
      );
      const isRetail =
        rows[0] &&
        rows[0].catalogue_role === "retail";
      if (isRetail) {
        lines.push({
          kind: "retail",
          quantity,
          wig_units: 0,
        });
      } else {
        lines.push({
          kind: item.unstyled ? "raw" : "styled",
          quantity,
          wig_units: 1,
        });
      }
    } else if (item.styled_variant_id) {
      lines.push({
        kind: item.unstyled ? "raw" : "styled",
        quantity,
        wig_units: 1,
      });
    } else if (item.product_id) {
      const { rows } = await query(
        `SELECT catalogue_role FROM ${brand}.products WHERE product_id = $1`,
        [item.product_id],
      );
      const isRetail =
        rows[0] &&
        rows[0].catalogue_role === "retail";
      if (isRetail) {
        lines.push({
          kind: "retail",
          quantity,
          wig_units: 0,
        });
      } else {
        lines.push({
          kind: item.unstyled ? "raw" : "styled",
          quantity,
          wig_units: 1,
        });
      }
    }
  }
  return lines;
}

/** Price each cart item the way the quote does (priceQuoteLine), keeping its
 *  quantity and catalogue USD pair — shared by the quote and checkout's USD
 *  lock so both see identical lines. */
async function priceDealLines({ brand, cart, campaign_id }) {
  const lines = [];
  for (const item of cart || []) {
    const quantity = Number(item.quantity) || 0;
    if (quantity <= 0) continue;
    const priced = await priceQuoteLine({ brand, item, campaign_id });
    if (!priced) continue;
    lines.push({ ...priced, quantity });
  }
  return lines;
}

/**
 * Server-authoritative cart quote for the landing page. Resolves each line's
 * price the same way checkout does (never trusting the client), runs the deals
 * engine, and returns the full breakdown + "next rung" nudges. The figure here
 * matches what checkout charges because checkout feeds the SAME gross discount
 * into createOrder (which re-clamps it against the live margin floor).
 */
async function quoteCart({ slug, brand, brandHint, input }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found) throw new NotFoundError("Campaign");
  const { campaign, brand: resolvedBrand } = found;

  const tiers = await bundleService
    .listTiers({ brand: resolvedBrand, campaign_id: campaign.campaign_id })
    .catch(() => []);

  // Resolve a display price + margin floor for each line (best-effort; the
  // gross discount is price-independent, prices only drive the displayed
  // subtotal / savings / final total).
  const dealLines = await priceDealLines({
    brand: resolvedBrand,
    cart: input.cart,
    campaign_id: campaign.campaign_id,
  });

  const breakdown = computeDeals({ campaign, lines: dealLines, tiers });

  // Pre-compute whether the free-shipping threshold is met for this cart so
  // the cart UI can show "Free delivery applied" before checkout is submitted.
  const cartSubtotal = dealLines.reduce(
    (s, l) => s + Number(l.unit_price_ngn || 0) * (Number(l.quantity) || 0),
    0,
  );
  const freeShippingThreshold =
    campaign.free_shipping_threshold_ngn !== null &&
    campaign.free_shipping_threshold_ngn !== undefined
      ? Number(campaign.free_shipping_threshold_ngn)
      : null;

  const hasCareItems = dealLines.some((l) => l.kind === "retail");
  const isRetailOnly =
    hasCareItems && dealLines.every((l) => l.kind === "retail");
  // VAT on taxable Care & Accessories lines. createOrder ADDS it on top of the
  // line price, so without it the landing total would read less than the
  // gateway charges. Wig lines are unchanged.
  const careTax = dealLines.reduce(
    (sum, l) =>
      l.kind === "retail" && l.vat_rate
        ? sum.plus(
            money(
              toCurrencyString(
                money(l.unit_price_ngn || 0)
                  .times(Number(l.quantity) || 0)
                  .times(money(l.vat_rate)),
              ),
            ),
          )
        : sum,
    money(0),
  );

  // Dollar figures (usd-pricing engine, live catalogue rate): each line's
  // catalogue USD price, the deal discounts scaled at the goods' dollar ratio.
  // Checkout runs the same engine over the same priced lines and locks the
  // result, so the landing's $ total is the $ charged.
  // Care VAT rides inside the final total the buyer pays (Sales adds it on
  // top), so both the ₦ figure and the $ engine include it.
  const finalTotalNgn =
    careTax.gt(0) && breakdown.final_total_ngn !== undefined
      ? toCurrencyString(money(breakdown.final_total_ngn).plus(careTax))
      : breakdown.final_total_ngn;
  const usd = await campaignUsd({
    brand: resolvedBrand,
    dealLines,
    total_ngn: finalTotalNgn,
  });

  return {
    slug: campaign.slug,
    currency: "NGN",
    ...breakdown,
    tax_ngn: toCurrencyString(careTax),
    final_total_ngn: finalTotalNgn,
    usd,
    has_care_items: hasCareItems,
    care_delivery_notice: hasCareItems ? "EXTRA DELIVERY FEES MAY APPLY" : null,
    care_only: isRetailOnly,
    free_shipping_threshold_ngn: freeShippingThreshold,
    free_shipping_unlocked:
      freeShippingThreshold !== null && cartSubtotal >= freeShippingThreshold,
    lines: dealLines.map((l, i) => ({
      kind: l.kind,
      bundle_id: l.bundle_id || null,
      name: l.name || null,
      unit_price_ngn: toCurrencyString(money(l.unit_price_ngn || 0)),
      ...(usd ? { unit_price_usd: usd.lines[i] } : {}),
      quantity: l.quantity,
    })),
  };
}

/**
 * Campaign cart in dollars via the USD engine (usd-pricing): the goods, the
 * deal/coupon adjustments (at the goods' dollar ratio — `ratio` lets the
 * landing convert each discount row the same way) and the total. `delivery_ngn`
 * is converted at the catalogue rate, rounded up (the landing adds its live
 * delivery the same way). Null when a line can't be priced without a rate.
 */
async function campaignUsd({ brand, dealLines, total_ngn, delivery_ngn = 0 }) {
  const rate = await usdPricing.catalogueRate(brand);
  const usd = usdPricing.orderUsd({
    lines: dealLines.map((l) => ({
      unit_ngn: l.unit_price_ngn,
      quantity: l.quantity,
      ...(l.usd_pair || NO_USD_PAIR),
    })),
    total_ngn,
    delivery_ngn,
    rate,
  });
  if (!usd) return null;
  const goodsNgn = dealLines.reduce(
    (s, l) => s.plus(money(l.unit_price_ngn || 0).times(Number(l.quantity) || 1)),
    money(0),
  );
  return {
    rate,
    ratio: goodsNgn.gt(0)
      ? money(usd.goods_usd).dividedBy(goodsNgn).toString()
      : rate
        ? money(1).dividedBy(money(rate)).toString()
        : null,
    lines: usd.lines.map((l) => l.unit_price_usd),
    goods_usd: usd.goods_usd,
    adjustments_usd: usd.adjustments_usd,
    delivery_usd: usd.delivery_usd,
    total_usd: usd.usd_total,
    fx_rate: usd.fx_rate,
  };
}

// Bundle price maths moved to checkout.stages.js (pure); re-exported below
// so existing importers/tests keep working.
const { computeBundleDiscount } = stages;

// The campaign bundle price to charge for ONE bundle. Resolved LIVE from the
// source Catalogue offer (so the till matches the storefront the instant a
// discount is edited + saved in Catalogue → Bundles), falling back to the
// stored snapshot for one-off bundles with no Catalogue source. The link rows
// carry src_* pricing from getCampaignBundle. computeBundleDiscount then clamps
// it ≤ sum-of-parts, so a bundle can never be marked up or sold below its parts
// beyond the §6.25 margin floor enforced in createOrder.
function effectiveCampaignBundlePrice(link, components) {
  if (!link) return null;
  const subtotal = (components || []).reduce(
    (s, c) => s + (Number(c.unit_price_ngn) || 0) * (Number(c.quantity) || 1),
    0,
  );
  const totalUnits = (components || []).reduce(
    (s, c) => s + (Number(c.quantity) || 1),
    0,
  );
  const live = bundleService.liveBundlePriceFromSource(
    link,
    subtotal,
    totalUnits,
  );
  let base = live !== null ? live : (link.campaign_bundle_price_ngn ?? null);
  // The live sale's bundle block (item-priced bundles; components are priced
  // pre-sale by listBundleItems). Same order as the landing's displayed price
  // (campaigns.bundles.service listCampaignBundles): capped at the parts, then
  // reduced — so the till always equals the price the buyer saw. A bundle with
  // no campaign price of its own is reduced from its sum of parts, exactly as
  // the landing shows it.
  const saleOn =
    !!link.sale_reduction_type &&
    link.sale_reduction_value !== null &&
    link.sale_reduction_value !== undefined;
  if (base === null || base === undefined) {
    if (!saleOn) return base;
    base = subtotal;
  }
  if (!saleOn) return base;
  return bundleService.withBundleSaleReduction(Math.min(Number(base), subtotal), link);
}

// Brand head-size premium (absolute ₦, S = 0) for a chosen bundle size. The
// premium is added to each wig AFTER the S-based bundle discount, matching the
// per-size price the storefront shows (campaigns.bundles.service size_options).
async function sizePremiumFor({ brand, size_code }) {
  if (!size_code) return { premium: 0, label: null };
  const { rows } = await query(
    `SELECT label, premium_ngn FROM ${brand}.styled_size_tiers
      WHERE size_code = $1 LIMIT 1`,
    [size_code],
  );
  if (!rows[0]) return { premium: 0, label: null };
  return {
    premium: Number(rows[0].premium_ngn) || 0,
    label: rows[0].label || size_code,
  };
}

// The active default variant for a base product (stock/fulfilment anchor).
async function defaultVariantId({ brand, product_id }) {
  if (!product_id) return null;
  const { rows } = await query(
    `SELECT variant_id FROM ${brand}.product_variants
      WHERE product_id = $1 AND is_active = true
      ORDER BY is_default DESC, display_order ASC, created_at ASC
      LIMIT 1`,
    [product_id],
  );
  return rows[0] ? rows[0].variant_id : null;
}

// Resolve a bundle to sellable, variant-level order lines for `units` copies of
// the bundle, plus the order-level discount that lands the whole group at the
// campaign bundle price. STYLED components have no variant_id post-migration —
// they used to be silently skipped (`if (!bi.variant_id) continue`), so the
// bundle resolved to zero lines, quoted at ₦0 and never applied its discount.
// We now resolve each styled component to its styled product's base variant for
// stock/fulfilment, price it at the styled retail anchor (already resolved by
// listBundleItems), and carry the styled name as a snapshot so the order shows
// the styled item. The per-bundle discount = Σ component prices − campaign
// bundle price; createOrder re-clamps the combined order discount at the §6.25
// margin floor, so a bundle can never sell below cost.
async function resolveBundleForCheckout({
  brand,
  campaign_id,
  bundle_id,
  units,
  size_code,
}) {
  const copies = Number(units) || 1;
  const items = await bundleRepo.listBundleItems({ brand, bundle_id });
  if (!items.length) {
    throw new AppError("BUNDLE_EMPTY", `Bundle ${bundle_id} has no items`, 409);
  }
  const hasRetailComponent = items.some(
    (item) => item.catalogue_role === "retail",
  );
  const link = await bundleRepo.getCampaignBundle({
    brand,
    campaign_id,
    bundle_id,
  });
  // Retail bundles must be explicitly attached to this campaign. Preserve the
  // historic styled-bundle resolver behavior for existing callers/tests.
  if (hasRetailComponent && !link) {
    throw new AppError(
      "CAMPAIGN_BUNDLE_UNAVAILABLE",
      "This bundle is not included in the campaign",
      409,
    );
  }
  // Head-size premium (₦ per wig, S = 0). Added to each line AFTER the S-based
  // discount; the discount math below still uses the bare S `components`.
  const { premium: sizePremium, label: sizeLabel } = await sizePremiumFor({
    brand,
    size_code,
  });
  const lineUnit = (p) => toCurrencyString(money(p).plus(money(sizePremium)));
  const nameWithSize = (n) =>
    sizeLabel ? `${n || "Item"} · Size ${sizeLabel}` : n || null;
  const orderLines = [];
  const components = []; // per single bundle, drives the discount math
  for (const bi of items) {
    const compQty = Number(bi.quantity) || 1;
    const unitPrice = bi.unit_price_ngn || 0; // styled retail / variant storefront
    components.push({ unit_price_ngn: unitPrice, quantity: compQty });

    const isRetail = bi.catalogue_role === "retail";
    if (isRetail) await careGate.requireEnabled(brand);

    if (bi.styled_id) {
      let baseVariantId = bi.styled_base_variant_id;
      if (!baseVariantId) {
        baseVariantId = await defaultVariantId({
          brand,
          product_id: bi.styled_base_product_id,
        });
      }
      // Rewig adjacency (000088): draw from a size-adjacent sibling base when
      // this one's short — same fallback the storefront cart applies.
      if (baseVariantId && bi.styled_base_product_id) {
        const donorProductId = await rewigService.pickRewigDonorProductId({
          brand,
          styled: { rewig_override: bi.styled_rewig_override },
          originProductId: bi.styled_base_product_id,
          quantity: compQty * copies,
        });
        if (donorProductId) {
          const donorVariantId = await defaultVariantId({
            brand,
            product_id: donorProductId,
          });
          if (donorVariantId) baseVariantId = donorVariantId;
        }
      }
      if (!baseVariantId) {
        throw new AppError(
          "BUNDLE_COMPONENT_UNAVAILABLE",
          "One of the items in your bundle is no longer available. Please try again.",
          409,
        );
      }
      orderLines.push({
        line_kind: "product",
        variant_id: baseVariantId,
        quantity: compQty * copies,
        unit_price_ngn: isRetail
          ? toCurrencyString(unitPrice)
          : lineUnit(unitPrice),
        product_name_snapshot: isRetail
          ? bi.styled_name || bi.display_name
          : nameWithSize(bi.styled_name || bi.display_name),
        is_retail: isRetail,
      });
    } else if (bi.variant_id) {
      orderLines.push({
        line_kind: "product",
        variant_id: bi.variant_id,
        quantity: compQty * copies,
        unit_price_ngn: isRetail
          ? toCurrencyString(unitPrice)
          : lineUnit(unitPrice),
        ...(sizeLabel && !isRetail
          ? { product_name_snapshot: nameWithSize(bi.display_name) }
          : { product_name_snapshot: bi.display_name || bi.product_name }),
        is_retail: isRetail,
      });
    } else if (bi.product_id) {
      const variantId = await defaultVariantId({
        brand,
        product_id: bi.product_id,
      });
      if (!variantId) {
        throw new AppError(
          "BUNDLE_COMPONENT_UNAVAILABLE",
          "One of the items in your bundle is no longer available. Please try again.",
          409,
        );
      }
      orderLines.push({
        line_kind: "product",
        variant_id: variantId,
        quantity: compQty * copies,
        unit_price_ngn: isRetail
          ? toCurrencyString(unitPrice)
          : lineUnit(unitPrice),
        ...(sizeLabel && !isRetail
          ? { product_name_snapshot: nameWithSize(bi.display_name) }
          : { product_name_snapshot: bi.display_name || bi.product_name }),
        is_retail: isRetail,
      });
    }
  }
  if (!orderLines.length) {
    throw new AppError(
      "BUNDLE_EMPTY",
      `Bundle ${bundle_id} has no sellable items`,
      409,
    );
  }
  const { discountPerBundle, effectivePrice, sumOfParts } =
    computeBundleDiscount({
      components,
      campaignBundlePrice: effectiveCampaignBundlePrice(link, components),
    });
  // What the live sale's bundle block took off on top (recorded on the order
  // as sale savings): the same bundle priced as if no sale were running.
  let saleSavingsPerBundle = money(0);
  if (link && link.sale_reduction_type) {
    const { discountPerBundle: withoutSale } = computeBundleDiscount({
      components,
      campaignBundlePrice: effectiveCampaignBundlePrice(
        { ...link, sale_reduction_type: null, sale_reduction_value: null },
        components,
      ),
    });
    const diff = discountPerBundle.minus(withoutSale);
    if (diff.gt(0)) saleSavingsPerBundle = diff;
  }
  return {
    // The catalogue bundle each component line was sold in (Sale Events).
    orderLines: orderLines.map((l) => ({ ...l, bundle_offer_id: bundle_id })),
    discountNgn: discountPerBundle.times(copies),
    saleSavingsNgn: saleSavingsPerBundle.times(copies),
    effectivePrice,
    sumOfParts,
  };
}

const NO_USD_PAIR = { catalogue_ngn: null, catalogue_usd: null };

/** A product's effective ₦ per $1 from its catalogue pair, or null. */
function ngnPerUsd(ngn, usd) {
  const n = Number(ngn);
  const u = Number(usd);
  return n > 0 && u > 0 ? Number((n / u).toFixed(6)) : null;
}

/**
 * A styled variant's catalogue (₦, $) pair, NULL-safe exactly like the
 * composer's effective_price_usd (styled_variants.repo.listVariants): no USD
 * anchor and no USD override → no USD price (never a partial sum of premiums).
 * Unstyled → the anchor pair.
 */
function styledUsdPair(sv, unitNgn, unstyled) {
  const n = (v) => (v === null || v === undefined ? null : money(v));
  if (unstyled)
    return { catalogue_ngn: sv.retail_price_ngn, catalogue_usd: sv.retail_price_usd };
  let usd = null;
  if (n(sv.price_override_usd)) usd = n(sv.price_override_usd);
  else if (n(sv.retail_price_usd))
    usd = n(sv.retail_price_usd)
      .plus(n(sv.colour_premium_usd) || 0)
      .plus(n(sv.size_premium_usd) || 0)
      .plus(n(sv.lace_premium_usd) || 0);
  return {
    catalogue_ngn: toCurrencyString(unitNgn),
    catalogue_usd: usd ? toCurrencyString(usd) : null,
  };
}

// Resolve one cart line to { kind, unit_price_ngn, wig_units, bundle_id?,
// floor_ngn, name, usd_pair } for the quote. Read-only; mirrors checkout
// pricing. usd_pair is the line's catalogue (₦, $) pair for the USD engine.
async function priceQuoteLine({ brand, item, campaign_id }) {
  if (item.bundle_id) {
    const items = await bundleRepo.listBundleItems({
      brand,
      bundle_id: item.bundle_id,
    });
    if (!items.length) return null;
    if (items.some((bi) => bi.catalogue_role === "retail")) {
      await careGate.requireEnabled(brand);
    }
    // Bundle quote price = the operator-set campaign bundle price when present,
    // else the live sum of component prices (styled retail / variant storefront,
    // already resolved by listBundleItems). STYLED components have no variant_id
    // and used to be skipped here, quoting the bundle at ₦0 — they are now priced
    // the same way checkout charges them, so the cart matches the till.
    // Retail components inside bundles are excluded from wig_units.
    const wigUnits = items.reduce(
      (a, bi) =>
        bi.catalogue_role === "retail"
          ? a
          : a + (Number(bi.quantity) || 1),
      0,
    );
    const components = items.map((bi) => ({
      unit_price_ngn: bi.unit_price_ngn || 0,
      quantity: Number(bi.quantity) || 1,
    }));
    const link = campaign_id
      ? await bundleRepo.getCampaignBundle({
          brand,
          campaign_id,
          bundle_id: item.bundle_id,
        })
      : null;
    if (
      campaign_id &&
      !link &&
      items.some((component) => component.catalogue_role === "retail")
    ) {
      throw new AppError(
        "CAMPAIGN_BUNDLE_UNAVAILABLE",
        "This bundle is not included in the campaign",
        409,
      );
    }
    const { effectivePrice } = computeBundleDiscount({
      components,
      campaignBundlePrice: effectiveCampaignBundlePrice(link, components),
    });
    // Head-size premium rides on top of the discounted-at-S price, once per wig
    // — the same figure listCampaignBundles' size_options and checkout produce.
    // Retail bundle components are excluded from head-size premiums.
    const { premium: sizePremium } = await sizePremiumFor({
      brand,
      size_code: item.size_code,
    });
    const sizedPrice = effectivePrice.plus(
      money(sizePremium).times(wigUnits || 0),
    );
    return {
      kind: "bundle",
      bundle_id: item.bundle_id,
      unit_price_ngn: toCurrencyString(sizedPrice),
      wig_units: wigUnits || 0,
      floor_ngn: null,
      name: null,
      // Catalogue (₦, $) pair for the USD engine — a fixed-price bundle's own
      // USD price, scaled to the campaign/sized price; else converted.
      usd_pair: await usdPricing
        .bundlePair({ brand, bundle_id: item.bundle_id })
        .catch(() => NO_USD_PAIR),
    };
  }

  if (item.variant_id) {
    const { rows: vrows } = await query(
      `SELECT pv.variant_id, pv.product_id, p.catalogue_role
         FROM ${brand}.product_variants pv
         JOIN ${brand}.products p ON p.product_id = pv.product_id
        WHERE pv.variant_id = $1 AND pv.is_active = true`,
      [item.variant_id],
    );
    const vrow = vrows[0];
    if (
      vrow &&
      (vrow.catalogue_role === "retail")
    ) {
      if (campaign_id) {
        const { rows: mem } = await query(
          `SELECT 1 FROM ${brand}.sales_campaign_products
            WHERE campaign_id = $1 AND product_id = $2 AND include_exclude = 'include'`,
          [campaign_id, vrow.product_id],
        );
        if (!mem.length) return null;
      }
      const retailResolver = require("../catalogue/retail-resolver");
      const priced = await retailResolver.resolveSellableVariant({
        brand,
        variant_id: item.variant_id,
        product_id: vrow.product_id,
        channel: "storefront",
      });
      return {
        kind: "retail",
        unit_price_ngn: toCurrencyString(priced.unit_price_ngn),
        wig_units: 0,
        floor_ngn: null,
        name: priced.name,
        // Sales adds a taxable item's VAT on top — the quote must show it.
        vat_rate: priced.taxable && priced.vat_rate ? priced.vat_rate : null,
        usd_pair: {
          catalogue_ngn: priced.unit_price_ngn,
          catalogue_usd: priced.unit_price_usd,
        },
      };
    }
  }

  if (item.styled_variant_id) {
    const { rows } = await query(
      `SELECT sv.price_override_ngn, sv.base_product_id AS sv_base_product_id,
              sp.styled_id, sp.name AS styled_name, sp.retail_price_ngn,
              sp.base_variant_id, sp.base_product_id AS sp_base_product_id,
              c.premium_ngn AS colour_premium,
              st.premium_ngn AS size_premium, ls.premium_ngn AS lace_premium,
              sv.price_override_usd, sp.retail_price_usd,
              c.premium_usd AS colour_premium_usd,
              st.premium_usd AS size_premium_usd,
              ls.premium_usd AS lace_premium_usd
         FROM ${brand}.styled_product_variants sv
         JOIN ${brand}.styled_products sp ON sp.styled_id = sv.styled_id
         JOIN ${brand}.styled_product_colours c ON c.colour_id = sv.colour_id
         JOIN ${brand}.styled_size_tiers st ON st.size_code = sv.size_code
         LEFT JOIN ${brand}.styled_lace_sizes ls ON ls.lace_code = sv.lace_code
        WHERE sv.styled_variant_id = $1
          AND sv.is_active = true AND sv.is_deleted = false`,
      [item.styled_variant_id],
    );
    const sv = rows[0];
    if (!sv) return null;
    // "Buy unstyled / raw": the anchor price WITHOUT styling premiums. A raw
    // line feeds the reseller/bulk tier; a styled line feeds the position ladder.
    const unitPrice = item.unstyled
      ? money(sv.retail_price_ngn || 0)
      : sv.price_override_ngn !== null && sv.price_override_ngn !== undefined
        ? money(sv.price_override_ngn)
        : money(sv.retail_price_ngn || 0)
            .plus(money(sv.colour_premium || 0))
            .plus(money(sv.size_premium || 0))
            .plus(money(sv.lace_premium || 0));
    // Campaign deals are floor-free (owner decision, CONFORMANCE_GAPS G-1): the
    // quote must not clamp at the variant min_price, so the figure the buyer sees
    // matches the floor-free charge. floor_ngn is therefore always null here.
    return {
      kind: item.unstyled ? "raw" : "styled",
      unit_price_ngn: toCurrencyString(unitPrice),
      wig_units: 1,
      floor_ngn: null,
      name: sv.styled_name,
      usd_pair: styledUsdPair(sv, unitPrice, item.unstyled),
    };
  }

  if (item.product_id) {
    const { rows: products } = await query(
      `SELECT catalogue_role
         FROM ${brand}.products
        WHERE product_id = $1`,
      [item.product_id],
    );
    if (products[0]?.catalogue_role === "retail") {
      await careGate.requireEnabled(brand);
      if (!item.variant_id) {
        throw new AppError(
          "RETAIL_VARIANT_REQUIRED",
          "An exact Care & Accessories SKU is required",
          422,
        );
      }
      if (campaign_id) {
        const { rows: mem } = await query(
          `SELECT 1
             FROM ${brand}.sales_campaign_products
            WHERE campaign_id = $1 AND product_id = $2 AND include_exclude = 'include'`,
          [campaign_id, item.product_id],
        );
        if (!mem.length) return null;
      }
      const retailResolver = require("../catalogue/retail-resolver");
      const priced = await retailResolver.resolveSellableVariant({
        brand,
        variant_id: item.variant_id,
        product_id: item.product_id,
        channel: "storefront",
      });
      return {
        kind: "retail",
        unit_price_ngn: toCurrencyString(priced.unit_price_ngn),
        wig_units: 0,
        floor_ngn: null,
        name: priced.name,
        // Sales adds a taxable item's VAT on top — the quote must show it.
        vat_rate: priced.taxable && priced.vat_rate ? priced.vat_rate : null,
        usd_pair: {
          catalogue_ngn: priced.unit_price_ngn,
          catalogue_usd: priced.unit_price_usd,
        },
      };
    }

    const { rows } = await query(
      `SELECT variant_id, price_storefront_ngn, price_storefront_usd, min_price_ngn
         FROM ${brand}.product_variants
        WHERE product_id = $1 AND is_active = true
        ORDER BY is_default DESC, display_order ASC, created_at ASC
        LIMIT 1`,
      [item.product_id],
    );
    if (!rows[0]) return null;
    return {
      kind: item.unstyled ? "raw" : "styled",
      unit_price_ngn: toCurrencyString(
        money(rows[0].price_storefront_ngn || 0),
      ),
      wig_units: 1,
      // Floor-free (owner decision, CONFORMANCE_GAPS G-1) — see styled branch.
      floor_ngn: null,
      name: null,
      usd_pair: {
        catalogue_ngn: rows[0].price_storefront_ngn,
        catalogue_usd: rows[0].price_storefront_usd,
      },
    };
  }
  return null;
}

async function checkout({ slug, brand, brandHint, input, ip, user_agent }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found) throw new NotFoundError("Campaign");
  const { campaign, brand: resolvedBrand } = found;

  if (main.resolveState(campaign) !== "live") {
    throw new AppError(
      "CAMPAIGN_NOT_LIVE",
      "This sale is not currently open for purchases",
      409,
    );
  }

  // Pure cart guards (checkout.stages.js): wholesale minimum across the
  // cart's raw wigs, and a usable delivery address unless pickup.
  stages.assertWholesaleMinimum(campaign, input.cart);
  stages.assertDeliveryAddress(input);

  // Pickup (collect-in-store) carries no delivery address and no delivery fee.
  const isPickup = input.fulfilment_type === "pickup";

  // ── 1. Find or create CRM contact + address ────────────
  // Runs in its own transaction so it doesn't nest inside salesService's.
  const { contact, deliveryAddress } = await transaction(async (client) => {
    const c = input.contact;
    const email = (c.email || "").toLowerCase().trim() || null;
    const phone = normalizePhone(c.phone);
    // Single-name buyers are allowed (last name optional) — build a sensible
    // display name from whatever we have so the NOT NULL display_name holds.
    const displayName =
      [c.first_name, c.last_name].filter(Boolean).join(" ").trim() ||
      email ||
      phone ||
      "Customer";

    let ct = await contactsRepo.findByPhoneOrEmail({ client, phone, email });
    if (!ct) {
      ct = await contactsRepo.create({
        client,
        input: {
          contact_type: ["customer"],
          display_name: displayName,
          first_name: c.first_name,
          last_name: c.last_name || null,
          email,
          primary_phone: phone,
          source: "campaign_checkout",
          instagram_handle: c.instagram_handle || null,
          visible_to: [resolvedBrand],
        },
        user_id: null,
      });
    } else {
      await contactsRepo.addContactTypes({
        client,
        id: ct.contact_id,
        types: ["customer"],
      });
    }

    // Ship-to-typed + save (owner decision): always honour the address the
    // buyer typed for THIS order and persist it as their default for next time
    // — never silently ship to a stale saved address. We clear the existing
    // default first so the (contact_id,'delivery',is_default) unique index
    // can't 409 a concurrent checkout. The whole save is wrapped in a SAVEPOINT
    // so an address hiccup can never poison this transaction (which would have
    // surfaced as INTERNAL_ERROR) — we fall back to any existing address.
    //
    // NB: address_type must be 'delivery' (CHECK allows delivery|billing|office
    // |home|other — 'shipping' 23514'd). State is omitted when blank so the
    // NOT NULL DEFAULT 'Lagos' applies (an explicit NULL 23502'd).
    // Pickup orders have no delivery address to persist.
    if (isPickup) return { contact: ct, deliveryAddress: null };

    const addr = c.address;
    let savedAddress = null;
    await client.query("SAVEPOINT pgh_addr");
    try {
      await contactsRepo.clearDefaultAddresses({
        client,
        contact_id: ct.contact_id,
        address_type: "delivery",
      });
      savedAddress = await contactsRepo.addAddress({
        client,
        contact_id: ct.contact_id,
        input: {
          address_type: "delivery",
          is_default: true,
          line1: addr.line1,
          line2: addr.line2 || null,
          city: addr.city,
          ...(addr.state ? { state: addr.state } : {}),
          country: addr.country || "Nigeria",
          // ISO-2 country code (e.g. "GB"); for NG we keep the human country
          // and route the delivery fee by zone_code (state/LGA) below.
          ...(addr.country_code && /^[A-Za-z]{2}$/.test(addr.country_code)
            ? { country_code: addr.country_code.toUpperCase() }
            : {}),
          ...(addr.landmark ? { landmark: addr.landmark } : {}),
          recipient_name: displayName,
          ...(phone ? { recipient_phone: phone } : {}),
        },
        user_id: null,
      });
      await client.query("RELEASE SAVEPOINT pgh_addr");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT pgh_addr");
      await client.query("RELEASE SAVEPOINT pgh_addr").catch(() => {});
      logger.warn(
        { err: err.message, contact_id: ct.contact_id },
        "checkout address save fell back to existing",
      );
      const existing = await contactsRepo.listAddresses({
        client,
        contact_id: ct.contact_id,
      });
      savedAddress =
        existing.find((a) => a.address_type === "delivery" && a.is_default) ||
        existing[0] ||
        null;
    }
    return { contact: ct, deliveryAddress: savedAddress };
  });

  // ── 2. Map cart items → order lines (variant-level) ────
  // The client sends bundle_id or product_id. We resolve each to its
  // constituent variant(s) so salesService.createOrder can do its job.
  // Prices are NEVER trusted from the client.
  const orderLines = [];
  // Σ of each bundle's (sum-of-parts − campaign bundle price). Folded into the
  // single order-level discount below so the campaign bundle price is actually
  // applied (it never was) without double-counting against the deal ladder.
  let bundlePriceDiscount = money(0);
  // Of that, what the live sale's bundle block gave (recorded as savings).
  let bundleSaleSavings = money(0);

  for (const cartItem of input.cart) {
    // Only a Care & Accessories SKU may arrive as a bare `variant_id`. Anything
    // else keeps the pre-retail routing below (styled / product / refused): a
    // non-retail variant id straight from the browser would skip campaign
    // membership and styled pricing and sell private hair-base stock at its
    // base channel price (often ₦0).
    let retailVariant = null;
    if (!cartItem.bundle_id && cartItem.variant_id) {
      const { rows: vrows } = await query(
        `SELECT pv.variant_id, pv.product_id, p.catalogue_role
           FROM ${resolvedBrand}.product_variants pv
           JOIN ${resolvedBrand}.products p ON p.product_id = pv.product_id
          WHERE pv.variant_id = $1 AND pv.is_active = true`,
        [cartItem.variant_id],
      );
      if (vrows[0] && vrows[0].catalogue_role === "retail") retailVariant = vrows[0];
    }
    if (cartItem.bundle_id) {
      // Resolve the bundle to variant-level lines (INCLUDING styled components,
      // which were previously skipped → ₦0 bundles) and accumulate the discount
      // that lands the bundle at its campaign price.
      const resolved = await resolveBundleForCheckout({
        brand: resolvedBrand,
        campaign_id: campaign.campaign_id,
        bundle_id: cartItem.bundle_id,
        units: cartItem.quantity,
        size_code: cartItem.size_code,
      });
      orderLines.push(...resolved.orderLines);
      bundlePriceDiscount = bundlePriceDiscount.plus(resolved.discountNgn);
      bundleSaleSavings = bundleSaleSavings.plus(resolved.saleSavingsNgn || 0);
    } else if (retailVariant) {
      const vr = retailVariant;
      {
        const { rows: mem } = await query(
          `SELECT 1 FROM ${resolvedBrand}.sales_campaign_products
            WHERE campaign_id = $1 AND product_id = $2 AND include_exclude = 'include'`,
          [campaign.campaign_id, vr.product_id],
        );
        if (!mem.length) {
          throw new AppError(
            "CAMPAIGN_PRODUCT_UNAVAILABLE",
            "This retail item is not included in this campaign",
            409,
          );
        }
        const retailResolver = require("../catalogue/retail-resolver");
        const sellable = await retailResolver.resolveSellableVariant({
          brand: resolvedBrand,
          variant_id: cartItem.variant_id,
          product_id: vr.product_id,
          channel: "storefront",
        });
        orderLines.push({
          line_kind: "product",
          product_id: sellable.product_id,
          variant_id: sellable.variant_id,
          quantity: cartItem.quantity,
          unit_price_ngn: toCurrencyString(sellable.unit_price_ngn),
          product_name_snapshot: sellable.name,
          variant_label_snapshot: sellable.variant_label || null,
          sku_snapshot: sellable.sku,
          is_retail: true,
        });
      }
    } else if (cartItem.styled_variant_id) {
      // Styled product line. Price comes from the STYLED tables (not the base
      // product_variants, which are intentionally ₦0 for a styled product):
      //   price = price_override_ngn, else
      //           retail_price_ngn + colour premium + size premium + lace premium.
      // The line attaches to the styled product's base variant for stock /
      // fulfilment (styled_products.base_variant_id, else the base product's
      // default variant), and carries styled snapshots for the label.
      const { rows } = await query(
        `SELECT sv.styled_variant_id, sv.sku AS styled_sku, sv.size_code,
                sv.lace_code, sv.price_override_ngn,
                sv.base_product_id AS sv_base_product_id,
                sp.styled_id, sp.name AS styled_name, sp.retail_price_ngn,
                sp.base_variant_id, sp.base_product_id AS sp_base_product_id,
                sp.rewig_override,
                c.name AS colour_name, c.premium_ngn AS colour_premium,
                st.label AS size_label, st.premium_ngn AS size_premium,
                ls.premium_ngn AS lace_premium
           FROM ${resolvedBrand}.styled_product_variants sv
           JOIN ${resolvedBrand}.styled_products sp ON sp.styled_id = sv.styled_id
           JOIN ${resolvedBrand}.styled_product_colours c ON c.colour_id = sv.colour_id
           JOIN ${resolvedBrand}.styled_size_tiers st ON st.size_code = sv.size_code
           LEFT JOIN ${resolvedBrand}.styled_lace_sizes ls ON ls.lace_code = sv.lace_code
          WHERE sv.styled_variant_id = $1
            AND sv.is_active = true AND sv.is_deleted = false`,
        [cartItem.styled_variant_id],
      );
      const sv = rows[0];
      if (!sv) {
        throw new AppError(
          "STYLED_VARIANT_UNAVAILABLE",
          "One of your items is no longer available. Please remove it and try again.",
          409,
        );
      }

      // "Buy unstyled / raw": the buyer ordered this wig WITHOUT styling, so we
      // price it at the styled product's anchor (retail_price_ngn) and drop the
      // colour/size/lace premiums. The line is flagged raw so it feeds the
      // reseller/bulk tier rather than the per-wig position ladder.
      // (Pure — checkout.stages.js.)
      const unitPrice = stages.styledUnitPrice(sv, cartItem.unstyled);
      if (!unitPrice.gt(0)) {
        throw new AppError(
          "STYLED_NOT_PRICED",
          "This item isn’t available for purchase right now.",
          409,
        );
      }

      // Resolve a base variant for stock/fulfilment. The picked colour×size
      // variant's OWN base wins when it has one (a size repointed to its
      // per-size base SKU deducts from that SKU); else the styled-level
      // base_variant_id pin, else the seed base's default variant — the same
      // order the availability reads use (styledStockSql).
      let baseVariantId = null;
      const ownBase =
        sv.sv_base_product_id &&
        sv.sv_base_product_id !== sv.sp_base_product_id
          ? sv.sv_base_product_id
          : null;
      if (ownBase) {
        const { rows: bv } = await query(
          `SELECT variant_id FROM ${resolvedBrand}.product_variants
             WHERE product_id = $1 AND is_active = true
             ORDER BY is_default DESC, display_order ASC, created_at ASC
             LIMIT 1`,
          [ownBase],
        );
        baseVariantId = bv[0] ? bv[0].variant_id : null;
      }
      if (!baseVariantId) baseVariantId = sv.base_variant_id;
      if (!baseVariantId && sv.sp_base_product_id) {
        const { rows: bv } = await query(
          `SELECT variant_id FROM ${resolvedBrand}.product_variants
             WHERE product_id = $1 AND is_active = true
             ORDER BY is_default DESC, display_order ASC, created_at ASC
             LIMIT 1`,
          [sv.sp_base_product_id],
        );
        baseVariantId = bv[0] ? bv[0].variant_id : null;
      }
      if (!baseVariantId) {
        throw new AppError(
          "STYLED_NO_BASE_VARIANT",
          "This item isn’t available for purchase right now.",
          409,
        );
      }
      // Rewig adjacency (000088): the resolution above is deterministic, not
      // stock-aware — if it's short, draw from a size-adjacent sibling base
      // instead so the reservation in salesService actually succeeds against
      // real inventory rather than falling through to pre-order.
      {
        const donorProductId = await rewigService.pickRewigDonorProductId({
          brand: resolvedBrand,
          styled: { rewig_override: sv.rewig_override },
          originProductId: ownBase || sv.sp_base_product_id,
          quantity: cartItem.quantity,
        });
        if (donorProductId) {
          const donorVariantId = await defaultVariantId({
            brand: resolvedBrand,
            product_id: donorProductId,
          });
          if (donorVariantId) baseVariantId = donorVariantId;
        }
      }

      const label = stages.styledLineLabel(sv, cartItem.unstyled);
      orderLines.push({
        variant_id: baseVariantId,
        quantity: cartItem.quantity,
        // Server-resolved styled price (client price is never trusted).
        unit_price_ngn: toCurrencyString(unitPrice),
        // Styled snapshots so the order line shows the styled item, not the base.
        product_name_snapshot: sv.styled_name,
        variant_label_snapshot: label || null,
        sku_snapshot: sv.styled_sku,
      });
    } else if (cartItem.product_id) {
      const { rows: prows } = await query(
        `SELECT catalogue_role FROM ${resolvedBrand}.products WHERE product_id = $1`,
        [cartItem.product_id],
      );
      if (prows[0] && prows[0].catalogue_role === "retail") {
        // A live retail SKU was handled above; reaching here means no variant
        // or one that is not an active SKU of a Care item — never fall back to
        // the product's default bottle size.
        throw new AppError(
          "RETAIL_VARIANT_REQUIRED",
          "An exact Care & Accessories SKU is required",
          422,
        );
      }
      const { rows } = await query(
        `SELECT variant_id FROM ${resolvedBrand}.product_variants
           WHERE product_id = $1 AND is_active = true
           ORDER BY display_order ASC, created_at ASC
           LIMIT 1`,
        [cartItem.product_id],
      );
      if (!rows[0]) {
        throw new AppError(
          "PRODUCT_NO_VARIANT",
          `Product ${cartItem.product_id} has no active variant`,
          409,
        );
      }
      orderLines.push({
        variant_id: rows[0].variant_id,
        quantity: cartItem.quantity,
      });
    } else {
      // Neither a bundle nor a product id — surface it instead of silently
      // dropping the line (which previously let a cart check out as an empty
      // order, looking like a "silent failure" to the buyer).
      throw new AppError(
        "CART_ITEM_UNRESOLVED",
        "One of your items is no longer available. Please remove it and try again.",
        409,
      );
    }
  }

  if (!orderLines.length) {
    throw new AppError("EMPTY_ORDER", "No valid items in the cart", 400);
  }

  const hasCareItems = orderLines.some((l) => l.is_retail);
  const retailOnly = hasCareItems && orderLines.every((l) => l.is_retail);

  // FAIL-CLOSED DELIVERY GATE FOR RETAIL:
  // Pending owner approval of provisional web delivery fee, retail web delivery
  // checkout is strictly gated to store pickup only.
  if (hasCareItems && !isPickup) {
    throw new AppError(
      "RETAIL_DELIVERY_ARRANGED",
      "Retail-containing web delivery checkout is gated pending the owner's fee approval",
      422,
      {
        user_message:
          "EXTRA DELIVERY FEES MAY APPLY for orders containing care products. Delivery for these orders is arranged with our team — please choose store pickup, or contact us and we'll set up delivery for you.",
      },
    );
  }

  // ── 2b. Resolve the delivery fee server-side ───────────
  // The wig-quantity tier × the buyer's delivery zone drives the fee. We NEVER
  // trust a client-sent amount — we re-quote against the seeded zone using the
  // zone_code (NG state/LGA) or ISO-2 country code the autofill captured.
  // Pickup is always free.
  // Retail lines are excluded from wigQty.
  let shippingFeeNgn = 0;
  let deliveryQuote = null;
  if (!isPickup) {
    const addr = input.contact.address || {};
    const zoneCode = addr.zone_code || addr.country_code || null;
    const wigQty = orderLines.reduce(
      (s, l) => s + (l.is_retail ? 0 : Number(l.quantity) || 0),
      0,
    );

    // (1) No zone code at all — the location was never resolved to a country /
    //     state / LGA we can price. Block, don't guess at ₦0.
    if (!zoneCode) {
      logger.warn(
        { slug: campaign.slug },
        "checkout blocked — delivery address has no resolved zone/country code",
      );
      throw new AppError(
        "DELIVERY_LOCATION_REQUIRED",
        "Delivery order has no resolvable zone/country code",
        422,
        {
          user_message:
            "Please pick your country from the list (and your state, plus your LGA for Lagos) so we can calculate delivery before you pay.",
        },
      );
    }

    deliveryQuote = await zonesService
      .quote({ brand: resolvedBrand, country_code: zoneCode, qty: wigQty })
      .catch((err) => {
        logger.warn({ err: err.message, zoneCode }, "delivery quote failed");
        return null;
      });

    // (2) No zone covers this location at all (unserviceable) → we genuinely
    //     cannot ship here. Refuse rather than create an order we can't fulfil.
    //     fee_ngn === null / fee_status 'unserviceable' both mean "no zone".
    if (
      !deliveryQuote ||
      deliveryQuote.fee_ngn === null ||
      deliveryQuote.fee_status === "unserviceable"
    ) {
      logger.error(
        { zoneCode, slug: campaign.slug },
        "checkout blocked — no delivery zone covers this location",
      );
      throw new AppError(
        "DELIVERY_UNAVAILABLE",
        `No delivery zone covers '${zoneCode}'`,
        422,
        {
          user_message:
            "We couldn't calculate delivery for that location. Please double-check your country, state and city — or contact us and we'll complete your order.",
        },
      );
    }

    // (3) Zone resolved → take the computed fee.
    shippingFeeNgn = Number(deliveryQuote.fee_ngn) || 0;

    // ── FAIL CLOSED — ZERO EXCEPTIONS (owner mandate) ──────
    // A delivery order MUST carry a real, positive shipping fee. There is no
    // longer ANY escape hatch — not a "free"-marked zone, not a "pending"
    // config-gap, not a campaign free-shipping threshold. If the resolved fee
    // is not strictly greater than ₦0, the checkout is refused outright.
    // Pickup is the only fulfilment that ships at ₦0. If someone picks
    // delivery, they do not leave this point without a delivery fee that has an
    // amount — ever, for any reason.
    if (!(shippingFeeNgn > 0)) {
      logger.error(
        {
          zoneCode: addr.zone_code || addr.country_code || null,
          feeStatus: deliveryQuote.fee_status,
          slug: campaign.slug,
        },
        "checkout blocked — delivery order has no billable (>₦0) logistics fee",
      );
      throw new AppError(
        "DELIVERY_FEE_REQUIRED",
        `Delivery order resolved to a non-billable shipping fee (status='${deliveryQuote.fee_status}')`,
        422,
        {
          user_message:
            "We couldn't charge a delivery fee for that address. Please double-check your country, state and city — or choose store pickup. We can't take a delivery order without a delivery fee.",
        },
      );
    }
  }

  // ── 2c. Campaign deal ladder ───────────────────────────
  // Compute the GROSS deal discount (position ladder + bundle stacking bonus +
  // quantity-tier ladder + reseller/bulk) from the cart's kinds/quantities —
  // the only inputs it needs. We hand this single figure to createOrder, which
  // applies it order-level and re-clamps it against the live margin floor, so
  // the charged total always matches the quote the buyer saw in the cart.
  // Quantity-tier bonuses (best-effort) — a tier DB hiccup skips the tier
  // bonus but must never silently zero the position ladder or bulk discount.
  let checkoutTiers = [];
  try {
    checkoutTiers = await bundleService.listTiers({
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
    });
  } catch (err) {
    logger.warn(
      { err: err.message, slug: campaign.slug },
      "campaign quantity-tier fetch failed — quantity-tier bonus will not apply this checkout",
    );
  }
  // buildDealLines and computeDeals are NOT allowed to fail silently.
  // A transient error here must surface to the caller so the buyer retries —
  // the order is idempotent on client_idempotency_key so retrying is safe.
  // Swallowing these errors would zero the entire discount and charge full price.
  const dealLines = await buildDealLines({
    brand: resolvedBrand,
    cart: input.cart,
  });
  const deal = computeDeals({
    campaign,
    lines: dealLines,
    tiers: checkoutTiers,
  });
  let campaignDealDiscountNgn = deal.gross_discount_ngn;

  // Fold the bundle-price savings (Σ sum-of-parts − campaign bundle price) into
  // the single order-level discount. The deal ladder above only covers the
  // multi-bundle stacking bonus — the per-bundle campaign price is a separate
  // axis, so adding it here does not double-count. createOrder re-clamps the
  // combined figure at the §6.25 margin floor, so a bundle can never sell below
  // cost.
  if (bundlePriceDiscount.gt(money(0))) {
    campaignDealDiscountNgn = toCurrencyString(
      money(campaignDealDiscountNgn).plus(bundlePriceDiscount),
    );
  }

  // ── 2d. Near-duplicate guard ─────────────────────────────
  // A buyer who abandons the Paystack/Nomba page and opens a new browser
  // tab (different session → new idempotency key) creates a fresh order each
  // time. Before writing a new order, check whether the same contact already
  // has a pending_payment order on this campaign within the last 15 minutes.
  // If yes — and the caller has not confirmed intent — surface a warning so
  // the frontend can ask the buyer rather than silently duplicating.
  if (!input.force_new_order) {
    const nearDups = await salesRepo.findNearDuplicates({
      brand: resolvedBrand,
      contact_id: contact.contact_id,
      campaign_id: campaign.campaign_id,
      minutes: 15,
    });
    if (nearDups.length > 0) {
      throw new AppError(
        "POTENTIAL_DUPLICATE",
        "Near-duplicate pending order detected for same contact + campaign within 15 min",
        409,
        {
          user_message:
            "You appear to have placed a recent order. Check your inbox or tap 'Place new order' to continue.",
          metadata: {
            existing_orders: nearDups.map((o) => ({
              order_id: o.order_id,
              order_number: o.order_number,
              total_ngn: o.total_ngn,
              created_at: o.created_at,
            })),
          },
        },
      );
    }
  }

  // ── 3. Create the Sales Order ──────────────────────────
  // salesService.createOrder runs its own transaction (discount engine,
  // margin-floor, stock reservation, idempotency, audit — all atomic).
  const order = await salesService.createOrder({
    brand: resolvedBrand,
    user: { user_id: null },
    request_id: input.client_idempotency_key,
    input: {
      contact_id: contact.contact_id,
      // Sales Campaign Landing checkouts are a distinct channel from the
      // storefront (V2.2 §6.4 · migration 000288 added 'sales_campaign' to
      // the CHECK constraint). Attribution + revenue-by-channel reports rely
      // on this: /storefront ≠ /landing, even when the same customer and
      // basket flow through both.
      sales_channel: "sales_campaign",
      order_type: isPickup ? "collection" : "dispatch",
      sales_campaign_id: campaign.campaign_id,
      campaign_slug: campaign.slug,
      lines: orderLines,
      // Gross campaign deal-ladder discount (position ladder + stacking bonus +
      // quantity tier + reseller/bulk). createOrder applies it order-level and
      // re-clamps against the margin floor.
      campaign_deal_discount_ngn: campaignDealDiscountNgn,
      // Of the bundle part, what the live sale's bundle block gave (internal;
      // recorded as the order's sale savings, never changes the charge).
      sale_bundle_savings_ngn: bundleSaleSavings.gt(money(0))
        ? toCurrencyString(bundleSaleSavings)
        : undefined,
      // Server-resolved delivery fee (0 for pickup / unresolved zone). The
      // discount engine still honours a free_shipping coupon on top of this.
      shipping_fee_ngn: shippingFeeNgn,
      // Flexi Pay (PR-2): the buyer's plan choice. createOrder re-validates
      // instalment availability (channel config + this campaign's
      // allow_instalments) and snapshots the deposit policy on the order.
      // Retail-only orders must be paid in full. Mixed carts retain the
      // campaign's wig instalment plan; retail adds no separate instalment.
      payment_plan:
        !retailOnly && input.payment_plan === "instalment"
          ? "instalment"
          : "full",
      coupon_code: input.coupon_code || null,
      // P0-3: customer referral rail — forwarded to createOrder which
      // resolves + applies the friend discount and stamps referral_code_used
      // so the retention subscriber credits the referrer on order.paid.
      customer_referral_code: input.customer_referral_code || null,
      specific_instructions: (input.specific_instructions && String(input.specific_instructions).trim()) ? String(input.specific_instructions).trim().slice(0,2000) : undefined,
      client_idempotency_key: input.client_idempotency_key,
      utm_source: input.utm?.utm_source || null,
      utm_medium: input.utm?.utm_medium || null,
      utm_campaign: input.utm?.utm_campaign || campaign.slug,
    },
  });

  // ── 4. Record checkout metadata + freeze the delivery address ──
  // sales_orders carries customer_notes (human, fulfilment-facing) and
  // internal_notes (structured: gift instructions, consent, request origin,
  // pre-order). We also snapshot the delivery address onto the order so
  // fulfilment ships exactly where the buyer typed — independent of any later
  // change to their saved address. Best-effort: a separate query (not inside a
  // transaction) so a hiccup here can never undo the order or poison anything.
  const c = input.contact;
  {
    // Notes / snapshot / currency assembly is pure — checkout.stages.js.
    const internal = stages.buildInternalNotes({
      contact: c,
      isPickup,
      deliveryQuote,
      shippingFeeNgn,
      order,
      ip,
      user_agent,
    });
    const customerNotes = stages.buildCustomerNotes({
      contact: c,
      isPickup,
      internal,
      order,
    });
    const addressSnapshot = stages.buildAddressSnapshot(deliveryAddress);
    // USD checkouts lock the dollar total the landing showed: the USD engine
    // (live catalogue rate, each line's catalogue USD price, deals at the
    // goods' dollar ratio, delivery at the rate) over the SAME priced lines the
    // quote used. display_total = the $ total, fx_rate_used = its effective
    // ₦/$ — what the pay link charges against and the webhook credits at.
    const usd =
      String(input.display_currency || "NGN").toUpperCase() === "USD"
        ? await campaignUsd({
            brand: resolvedBrand,
            dealLines: await priceDealLines({
              brand: resolvedBrand,
              cart: input.cart,
              campaign_id: campaign.campaign_id,
            }).catch(() => []),
            total_ngn: order.total_ngn,
            delivery_ngn: order.shipping_fee_ngn || 0,
          }).catch(() => null)
        : null;
    const { displayCurrency, displayTotal, fxRateUsed } =
      stages.resolveDisplayCurrency({
        display_currency: input.display_currency,
        usd,
      });

    try {
      await query(
        `UPDATE ${resolvedBrand}.sales_orders
            SET customer_notes = $1,
                internal_notes = $2,
                delivery_address_id = COALESCE($3, delivery_address_id),
                delivery_address_snapshot = COALESCE($4::jsonb, delivery_address_snapshot),
                display_currency = $6,
                display_total = $7,
                fx_rate_used = COALESCE($8, fx_rate_used)
          WHERE order_id = $5`,
        [
          customerNotes,
          Object.keys(internal).length ? JSON.stringify(internal) : null,
          deliveryAddress ? deliveryAddress.address_id : null,
          addressSnapshot ? JSON.stringify(addressSnapshot) : null,
          order.order_id,
          displayCurrency,
          displayTotal,
          fxRateUsed,
        ],
      );
    } catch (err) {
      logger.warn({ err, order_id: order.order_id }, "checkout meta skipped");
    }
  }

  // ── 5. Initiate payment ────────────────────────────────
  // Payment init hits external APIs — kept outside DB transactions so a
  // gateway timeout doesn't hold locks. If it fails the order still exists
  // in pending_payment state and the customer can retry (re-POSTing with the
  // same idempotency key returns this order and re-attempts payment).
  const brandConfig = await getBrandPublic(resolvedBrand);
  const support = buildSupport(resolvedBrand, brandConfig);
  // Same resolution as share links / go-live blasts: prefer the sales
  // subdomain so the gateway returns the buyer to the live sale site.
  const landingBase = main.publicSaleBaseUrl(brandConfig);
  const returnUrlBase = landingBase
    ? `${landingBase}/checkout/${slug}/thank-you`
    : undefined;

  // Buyer's chosen display currency drives gateway routing (USD → Nomba only,
  // NGN → Nomba then Paystack). Declared out here so the catch can branch on it.
  const checkoutCurrency = String(
    input.display_currency || "NGN",
  ).toUpperCase();

  // Per-campaign gateway gate (pure — checkout.stages.js): USD forces the
  // Nomba rail; NGN honours the buyer's pick within the campaign's enabled
  // set; a disabled/empty rail throws GATEWAY_NOT_AVAILABLE.
  const preferredProvider = stages.selectPaymentGateway({
    checkoutCurrency,
    requestedGateway: input.payment_gateway,
    campaign,
  });

  // Flexi Pay (PR-2): a full-plan order charges the whole balance; an
  // instalment order charges the buyer's chosen first payment (or the
  // snapshotted deposit when they picked "Pay deposit"). createPaymentLink
  // enforces the plan minimum and clamps to the outstanding balance.
  const hasVal = (v) => v !== null && v !== undefined;
  const firstAmountNgn =
    order.payment_plan === "instalment"
      ? hasVal(input.first_payment_ngn)
        ? String(input.first_payment_ngn)
        : hasVal(order.required_deposit_ngn)
          ? String(order.required_deposit_ngn)
          : undefined
      : undefined;

  try {
    const payResult = await paymentLink.createPaymentLink({
      brand: resolvedBrand,
      order_id: order.order_id,
      amount_ngn: firstAmountNgn,
      currency: checkoutCurrency,
      return_url_base: returnUrlBase,
      // Resolved against the campaign's enabled gateways above; USD forces Nomba.
      preferred_provider: preferredProvider,
    });
    events.emit("checkout_completed", {
      brand: resolvedBrand,
      campaign_id: campaign.campaign_id,
      order_id: order.order_id,
      gateway: payResult.provider,
    });
    const preorder = preorderResponse(order, campaign);
    // Flexi Pay (PR-2): thread the plan + permanent pay link back so the
    // thank-you page can show the running balance and "save this link to pay
    // the rest anytime". balance_ngn = total − whatever the first payment was
    // (still unconfirmed until the webhook lands, so we show the total less the
    // first charge as the expected remaining).
    const flexi =
      order.payment_plan === "instalment"
        ? {
            payment_plan: "instalment",
            total_ngn: String(order.total_ngn),
            first_payment_ngn: firstAmountNgn || String(order.total_ngn),
            pay_url: order.public_tracking_token
              ? await brandUrls.payLinkUrl(
                  resolvedBrand,
                  order.public_tracking_token,
                )
              : null,
          }
        : null;
    return {
      order_id: order.order_id,
      payment_url: payResult.checkout_url,
      has_care_items: hasCareItems,
      care_delivery_notice: hasCareItems
        ? "EXTRA DELIVERY FEES MAY APPLY"
        : null,
      care_only: hasCareItems && orderLines.every((l) => l.is_retail),
      ...(flexi ? { flexi_pay: flexi } : {}),
      ...(preorder ? { preorder } : {}),
      ...(order._notices && order._notices.length
        ? { notices: order._notices }
        : {}),
    };
  } catch (err) {
    logger.error(
      {
        err: err.message,
        order_id: order.order_id,
        currency: checkoutCurrency,
      },
      "payment gateway init failed after order creation",
    );
    // USD has no NGN fallback rail (owner: dollar is the universal currency for
    // international buyers, we don't convert them to Naira). Hand the buyer
    // straight to support with their order reference instead of a dead 500.
    if (checkoutCurrency === "USD") {
      throw new AppError(
        "USD_PAYMENT_UNAVAILABLE",
        "USD payment could not be initiated",
        502,
        {
          user_message: `We couldn't start your USD payment right now. ${support.sentence} Your order is saved (reference ${order.order_id}).`,
          metadata: {
            order_id: order.order_id,
            retryable: false,
            support: support.meta,
          },
        },
      );
    }
    // NGN: the order is saved — invite a retry (idempotency-key-safe) and give
    // them support as a backstop.
    throw new AppError(
      "PAYMENT_INIT_FAILED",
      "Order created but payment could not be initiated",
      502,
      {
        user_message:
          "Your order is saved but we couldn't start the payment. Please tap pay again to retry — you won't be charged twice.",
        metadata: {
          order_id: order.order_id,
          retryable: true,
          support: support.meta,
        },
      },
    );
  }
}

async function getOrderStatus({ slug, brand, brandHint, orderId }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found) throw new NotFoundError("Campaign");
  const { brand: resolvedBrand } = found;

  const order = await salesRepo.findById({ brand: resolvedBrand, id: orderId });
  if (!order) throw new NotFoundError("Order");

  return {
    order_id: order.order_id,
    order_number: order.order_number,
    status: order.status,
    total_ngn: order.total_ngn,
    currency: "NGN",
    // Flexi Pay (PR-2): so the thank-you page can show the running balance and
    // the permanent pay link even after the gateway round-trip.
    payment_plan: order.payment_plan || "full",
    amount_paid_ngn: order.amount_paid_ngn || "0",
    balance_due_ngn: order.balance_due_ngn || "0",
    pay_token: order.public_tracking_token || null,
  };
}

/**
 * Public product detail for the landing-page product modal.
 *
 * Returns the gallery, long description, variants (size × lace with each
 * option's effective price = anchor + colour/size/lace premiums), and the
 * brand's head-size guide + optional video. The styled product must be
 * either attached to the campaign as a `sales_campaign_products` link OR
 * present inside one of the campaign's attached bundles — otherwise we
 * refuse the lookup so the public endpoint can't be used to enumerate the
 * whole catalogue.
 */
async function getProductDetail({ slug, brand, brandHint, styled_id }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found) throw new NotFoundError("Campaign");
  const { campaign, brand: resolvedBrand } = found;
  if (!PUBLIC_STATUSES.has(campaign.status)) {
    throw new NotFoundError("Campaign");
  }

  // Check if styled_id is a retail product attached to the campaign:
  const { rows: retailLink } = await query(
    `SELECT p.product_id, p.slug
       FROM ${resolvedBrand}.sales_campaign_products scp
       JOIN ${resolvedBrand}.products p ON p.product_id = scp.product_id
      WHERE scp.campaign_id = $1 AND scp.product_id = $2
        AND scp.include_exclude = 'include'
        AND p.catalogue_role = 'retail' AND p.retail_status = 'live' AND p.is_deleted = false
      LIMIT 1`,
    [campaign.campaign_id, styled_id],
  );
  if (retailLink.length > 0) {
    if (!(await careGate.enabled(resolvedBrand))) throw new NotFoundError("Product");
    const retailResolver = require("../catalogue/retail-resolver");
    const retailProduct = await retailResolver.getProductBySlug({
      brand: resolvedBrand,
      slug: retailLink[0].slug,
    });
    const { rows: imgRows } = await query(
      `SELECT COALESCE(cdn_url, file_path) AS url, alt_text, is_primary, display_order
         FROM ${resolvedBrand}.product_images
        WHERE product_id = $1 AND styled_id IS NULL
        ORDER BY is_primary DESC, display_order ASC NULLS LAST
        LIMIT 24`,
      [retailProduct.product_id],
    );
    const seen = new Set();
    const gallery = [];
    for (const r of imgRows) {
      if (!r.url || seen.has(r.url)) continue;
      seen.add(r.url);
      gallery.push(r);
    }
    return {
      is_retail: true,
      styled_id: null,
      product_id: retailProduct.product_id,
      name: retailProduct.name,
      slug: retailProduct.slug,
      short_description: retailProduct.short_description,
      long_description: retailProduct.long_description,
      ingredients: retailProduct.ingredients,
      directions: retailProduct.directions,
      warnings: retailProduct.warnings,
      retail_price_ngn: retailProduct.options[0]?.unit_price_ngn ?? null,
      anchor_price_ngn: retailProduct.options[0]?.unit_price_ngn ?? null,
      // ₦ per catalogue $ for this product (see buildLandingPayload): the modal
      // converts its prices at it, matching checkout's USD engine.
      ngn_per_usd: ngnPerUsd(
        retailProduct.options[0]?.unit_price_ngn,
        retailProduct.options[0]?.unit_price_usd,
      ),
      gallery,
      options: retailProduct.options,
      variants: retailProduct.options.map((opt) => ({
        variant_id: opt.variant_id,
        colour_name: "",
        size_code: null,
        size_label: opt.variant_label || "Standard",
        size_premium_ngn: 0,
        lace_code: null,
        lace_label: null,
        lace_premium_ngn: 0,
        effective_price_ngn: opt.unit_price_ngn,
        available: opt.available,
        is_default: opt.is_default_variant,
      })),
      size_tiers: [],
      lace_sizes: [],
      size_guide: null,
      size_guide_video_url: null,
      delivery_weeks: campaign.delivery_weeks || null,
      preorder: false,
    };
  }

  // Authorisation: the styled product must be referenced by this campaign,
  // either directly via sales_campaign_products or transitively via a
  // bundle on the campaign.
  const { rows: linkRows } = await query(
    `SELECT 1
       FROM ${resolvedBrand}.sales_campaign_products
      WHERE campaign_id = $1 AND styled_id = $2
        AND include_exclude = 'include'
      LIMIT 1`,
    [campaign.campaign_id, styled_id],
  );
  if (!linkRows.length) {
    const { rows: bundleRows } = await query(
      `SELECT 1
         FROM ${resolvedBrand}.sales_campaign_bundles scb
         JOIN ${resolvedBrand}.bundle_offer_products bop
           ON bop.bundle_id = scb.bundle_id
        WHERE scb.campaign_id = $1 AND bop.styled_id = $2
        LIMIT 1`,
      [campaign.campaign_id, styled_id],
    );
    if (!bundleRows.length) throw new NotFoundError("Product");
  }

  const styled = await styledRepo.getById({
    brand: resolvedBrand,
    id: styled_id,
  });
  if (!styled || styled.is_deleted || styled.status !== "live") {
    throw new NotFoundError("Product");
  }

  // Gallery: STYLED-ONLY. Every image uploaded through the catalogue for a
  // styled product — including each per-colour multi-angle shot — carries the
  // styled_id (see catalogue styled_variants.service addColourImage, which sets
  // product_id=base AND styled_id AND styled_colour_id). So a single query keyed
  // on styled_id returns the complete multi-angle set. We deliberately do NOT
  // top up with base-product-only images (styled_id IS NULL): the landing page
  // must never surface a raw factory/base shot. If a styled product has only one
  // image, the gallery shows one — fix it by adding angles in the catalogue.
  const { rows: styledRows } = await query(
    `SELECT COALESCE(cdn_url, file_path) AS url, alt_text, is_primary, display_order
       FROM ${resolvedBrand}.product_images
      WHERE styled_id = $1
      ORDER BY is_primary DESC, display_order ASC NULLS LAST
      LIMIT 24`,
    [styled_id],
  );
  const seen = new Set();
  const gallery = [];
  for (const r of styledRows) {
    if (!r.url || seen.has(r.url)) continue;
    seen.add(r.url);
    gallery.push(r);
    if (gallery.length >= 24) break;
  }

  // The storefront must show ONLY variants a buyer can actually purchase, using
  // the SAME gate the checkout applies (is_active = true AND is_deleted = false,
  // see the STYLED_VARIANT_UNAVAILABLE branch above). listVariants already drops
  // is_deleted rows; we additionally drop DEACTIVATED ones here. Without this a
  // lace/size whose variants were switched off (not trashed) in the catalogue
  // kept appearing on the campaign & landing page, then failed at checkout —
  // "I took the lace type off but the website still shows it."
  const variants = (
    await styledVariantsRepo.listVariants({
      brand: resolvedBrand,
      styled_id,
    })
  ).filter((v) => v.is_active);

  // Size tiers: surface only sizes that this styled product actually SELLS —
  // i.e. that still have at least one active, non-deleted variant. The brand's
  // styled_size_tiers ladder lists every size the brand offers, so (like the
  // lace filter below) it must be narrowed to what styled_product_variants has
  // live, or a size whose variants were all removed would keep showing.
  const { rows: tierRows } = await query(
    `SELECT st.size_code, st.label, st.premium_ngn, st.circumference_min_in,
            st.circumference_max_in, st.guidance_text, st.display_order
       FROM ${resolvedBrand}.styled_size_tiers st
      WHERE st.is_active = true
        AND st.size_code IN (
          SELECT DISTINCT size_code
            FROM ${resolvedBrand}.styled_product_variants
           WHERE styled_id = $1 AND is_deleted = false AND is_active = true
        )
      ORDER BY st.display_order`,
    [styled_id],
  );
  // Only surface lace types that actually have a live, ACTIVE variant for this
  // styled product — the brand-wide styled_lace_sizes ladder includes every
  // lace type the brand sells, not just the ones generated here, so it must be
  // filtered down to what styled_product_variants currently has sellable. The
  // is_active clause mirrors the size filter above and the checkout gate: a lace
  // whose variants were deactivated (or partially trashed away) drops off here.
  const { rows: laceRows } = await query(
    `SELECT ls.lace_code, ls.label, ls.premium_ngn, ls.display_order
       FROM ${resolvedBrand}.styled_lace_sizes ls
      WHERE ls.is_active = true
        AND ls.lace_code IN (
          SELECT DISTINCT lace_code
            FROM ${resolvedBrand}.styled_product_variants
           WHERE styled_id = $1 AND lace_code IS NOT NULL
             AND is_deleted = false AND is_active = true
        )
      ORDER BY ls.display_order`,
    [styled_id],
  );

  const cfg = await styledVariantsRepo.getConfig({ brand: resolvedBrand });

  return {
    styled_id,
    name: styled.name,
    slug: styled.slug,
    short_description: styled.short_description,
    long_description: styled.long_description,
    retail_price_ngn: styled.retail_price_ngn,
    anchor_price_ngn: styled.retail_price_ngn,
    ngn_per_usd: ngnPerUsd(styled.retail_price_ngn, styled.retail_price_usd),
    gallery,
    variants: variants.map((v) => ({
      // The styled variant's id IS its primary key (styled_product_variants
      // has no `variant_id` column). The checkout's styled branch expects this
      // value as `styled_variant_id`; the modal forwards it from here.
      variant_id: v.styled_variant_id,
      colour_name: v.colour_name,
      colour_hex: v.colour_hex,
      colour_premium_ngn: Number(v.colour_premium_ngn || 0),
      size_code: v.size_code,
      size_label: v.size_label,
      size_premium_ngn: Number(v.size_premium_ngn || 0),
      lace_code: v.lace_code,
      lace_label: v.lace_label,
      lace_premium_ngn: Number(v.lace_premium_ngn || 0),
      effective_price_ngn: Number(v.effective_price_ngn || 0),
      is_default: Boolean(v.colour_is_default),
    })),
    size_tiers: tierRows.map((r) => ({
      size_code: r.size_code,
      label: r.label,
      premium_ngn: Number(r.premium_ngn || 0),
      circumference_in:
        r.circumference_min_in !== null &&
        r.circumference_min_in !== undefined &&
        r.circumference_max_in !== null &&
        r.circumference_max_in !== undefined
          ? `${r.circumference_min_in}–${r.circumference_max_in}"`
          : null,
      guidance_text: r.guidance_text,
    })),
    lace_sizes: laceRows.map((r) => ({
      lace_code: r.lace_code,
      label: r.label,
      premium_ngn: Number(r.premium_ngn || 0),
    })),
    size_guide: cfg
      ? {
          title: cfg.size_guide_title || "How to find your head size",
          guide_md: cfg.head_size_guide_md || null,
          video_url: cfg.head_size_video_url || null,
        }
      : null,
  };
}

/**
 * Read-only preview of a promo / VIP code's flat ₦ value, so the checkout
 * summary can SHOW the saving (and currency-convert it through the campaign's
 * display rate) the moment the buyer applies it — the way the exit-intent code
 * already does. No redemption, no contact: per-customer limits and the §6.25
 * margin floor are enforced authoritatively at checkout. Never throws on a bad
 * code — returns { valid:false } so the UI stays quiet and lets the Hub decide.
 */
async function previewCoupon({ slug, brand, brandHint, input }) {
  const found = await resolveCampaign({ slug, brand, brandHint });
  if (!found || !PUBLIC_STATUSES.has(found.campaign.status))
    throw new NotFoundError("Campaign");
  const { campaign, brand: resolvedBrand } = found;
  const entered = String(input.code || "").trim();
  if (entered.length < 2) return { valid: false, reason: "EMPTY" };
  const subtotal = input.subtotal_ngn ?? 0;

  // The campaign's own exit-intent code is a flat ₦-off that isn't a retention
  // coupon — match it first so this endpoint is consistent for it too.
  if (
    campaign.exit_intent_enabled &&
    campaign.exit_intent_code &&
    String(campaign.exit_intent_code).trim().toUpperCase() ===
      entered.toUpperCase() &&
    campaign.exit_intent_discount_ngn !== null &&
    campaign.exit_intent_discount_ngn !== undefined &&
    money(campaign.exit_intent_discount_ngn).gt(money(0)) &&
    main.resolveState(campaign) === "live"
  ) {
    return {
      valid: true,
      source: "exit_intent",
      discount_type: "fixed_amount",
      discount_ngn: toCurrencyString(money(campaign.exit_intent_discount_ngn)),
    };
  }

  // Otherwise it may be a retention / VIP coupon. Read-only validation.
  const cr = await couponService.validateCoupon({
    brand: resolvedBrand,
    code: entered,
    order_subtotal_ngn: subtotal,
  });
  if (!cr.valid) return { valid: false, reason: cr.reason };
  return {
    valid: true,
    source: "coupon",
    discount_type: cr.discount_type,
    discount_ngn: cr.discount_ngn,
  };
}

module.exports = {
  getIndex,
  getLanding,
  getStock,
  signup,
  checkout,
  quoteCart,
  previewCoupon,
  getOrderStatus,
  getProductDetail,
  // Exported for unit tests / reuse.
  computeBundleDiscount,
  resolveBundleForCheckout,
  priceQuoteLine,
  styledUsdPair,
  campaignUsd,
};
