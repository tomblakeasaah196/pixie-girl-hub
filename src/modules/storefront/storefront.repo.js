/**
 * E-Commerce Storefront & Channel Sync (V2.2 §6.4) — repository.
 *
 * Public catalogue reads (visible, non-deleted products) + storefront
 * analytics writes (sessions / page_views / funnel_events, per-brand) +
 * a contact upsert used by the no-login order form. Parameterised SQL only.
 */

"use strict";

const { query, ex } = require("../../config/database");
const { VALID_BRANDS, t } = require("../../config/brands");
const { styledStockSql } = require("../catalogue/availability");
// Bundle cards price themselves in the browser from these rows, so component
// prices must be the PRE-SALE ones checkout charges (retention bundle.repo
// listComponents) and an item-priced bundle must carry the sale's bundle-block
// reduction — a sale never cuts a bundle through its items.
const { presaleExpr, bundleSaleCols } = require("../catalogue/temporary-discount.sql");

/** A bundle component's unit price exactly as checkout charges it (retention
 *  bundle.repo listComponents): pinned variant → product default variant →
 *  styled anchor, all at their pre-sale value. */
function bundleComponentPriceSql(brand) {
  return `COALESCE(
    (SELECT ${presaleExpr(brand, "variants", "pv.variant_id", "price_storefront_ngn", "pv.price_storefront_ngn")}
       FROM ${t(brand, "product_variants")} pv WHERE pv.variant_id = bp.variant_id),
    (SELECT ${presaleExpr(brand, "variants", "dv.variant_id", "price_storefront_ngn", "dv.price_storefront_ngn")}
       FROM ${t(brand, "product_variants")} dv
      WHERE dv.product_id = bp.product_id
      ORDER BY dv.is_default DESC, dv.display_order
      LIMIT 1),
    ${presaleExpr(brand, "styled", "sp.styled_id", "retail_price_ngn", "sp.retail_price_ngn")}
  )`;
}
// SINGLE SOURCE for the storefront "from" price (lowest variant price) in BOTH
// currencies. The expression MIRRORS catalogue/styled_variants.repo.listVariants
// (effective_price_ngn/usd) so list cards and the detail page never diverge — we
// keep it in one place rather than re-deriving pricing per query. Used as a
// LATERAL correlated on the outer `s` (a styled_products row aliased `s`).
function fromPriceLateral(brand) {
  // Pre-sale twins of the from-price (equal to it when no sale is live): the
  // card's was-price during a temporary discount. Premium ladders are never
  // discounted, so only the override and the anchor are read pre-sale.
  const pre = (section, pk, col) =>
    presaleExpr(brand, section, pk, col, `${pk.split(".")[0]}.${col}`);
  return `LEFT JOIN LATERAL (
    SELECT min(COALESCE(v.price_override_ngn,
                 s.retail_price_ngn + c.premium_ngn + stt.premium_ngn
                   + COALESCE(ls.premium_ngn, 0))) AS from_price_ngn,
           min(CASE WHEN s.retail_price_usd IS NULL AND v.price_override_usd IS NULL
                    THEN NULL
                    ELSE COALESCE(v.price_override_usd,
                           s.retail_price_usd + COALESCE(c.premium_usd, 0)
                             + COALESCE(stt.premium_usd, 0)
                             + COALESCE(ls.premium_usd, 0))
               END) AS from_price_usd,
           min(COALESCE(${pre("styled_variants", "v.styled_variant_id", "price_override_ngn")},
                 ${pre("styled", "s.styled_id", "retail_price_ngn")} + c.premium_ngn + stt.premium_ngn
                   + COALESCE(ls.premium_ngn, 0))) AS presale_from_price_ngn,
           min(CASE WHEN s.retail_price_usd IS NULL AND v.price_override_usd IS NULL
                    THEN NULL
                    ELSE COALESCE(${pre("styled_variants", "v.styled_variant_id", "price_override_usd")},
                           ${pre("styled", "s.styled_id", "retail_price_usd")} + COALESCE(c.premium_usd, 0)
                             + COALESCE(stt.premium_usd, 0)
                             + COALESCE(ls.premium_usd, 0))
               END) AS presale_from_price_usd
      FROM ${t(brand, "styled_product_variants")} v
      JOIN ${t(brand, "styled_product_colours")} c ON c.colour_id = v.colour_id
      JOIN ${t(brand, "styled_size_tiers")} stt ON stt.size_code = v.size_code
      LEFT JOIN ${t(brand, "styled_lace_sizes")} ls ON ls.lace_code = v.lace_code
     WHERE v.styled_id = s.styled_id AND v.is_deleted = false AND v.is_active = true
       AND c.is_active = true
  ) fp ON true`;
}

// Resolve a live, storefront-visible styled product id from its slug. Pricing
// and the rest of the detail are then composed from the catalogue repos
// (styled_variants.listVariants etc.) so there's no duplicated price math here.
async function getLiveStyledIdBySlug({ brand, slug }) {
  const { rows } = await query(
    `SELECT styled_id FROM ${t(brand, "styled_products")}
      WHERE slug = $1 AND status = 'live'
        AND is_visible_storefront = true AND is_deleted = false`,
    [slug],
  );
  return rows[0]?.styled_id || null;
}

// Styled-ONLY gallery (never base/factory shots), incl. per-colour shots so the
// product page can swap images on swatch select. Mirrors the rule the campaign
// detail enforces. Display data only — no pricing.
async function listStyledGallery({ brand, styled_id }) {
  // Order so the owner's explicit "module primary" (styled_products
  // .primary_image_id — the ⭐ star in the Catalogue) leads its colour, matching
  // the module card / listing cover. Falls back to the per-image is_primary flag
  // then display order, so nothing changes when no star is set.
  const { rows } = await query(
    `SELECT pi.image_id, pi.styled_colour_id,
            COALESCE(pi.cdn_url, pi.file_path) AS url,
            pi.alt_text, pi.is_primary, pi.display_order
       FROM ${t(brand, "product_images")} pi
       JOIN ${t(brand, "styled_products")} s ON s.styled_id = pi.styled_id
      WHERE pi.styled_id = $1
      ORDER BY (pi.image_id = s.primary_image_id) DESC NULLS LAST,
               pi.is_primary DESC, pi.display_order ASC NULLS LAST`,
    [styled_id],
  );
  return rows;
}

// ── Public catalogue ───────────────────────────────────────
// The website only ever shows STYLED products (storefront skins over a base),
// never base products themselves — a base is the China-origin, stock-bearing
// record and must never be published. A styled product reaches the web only
// when status='live' AND is_visible_storefront=true.
async function listProducts({ brand, filters = {}, page = 1, page_size = 24 }) {
  const where = [
    "s.status = 'live'",
    "s.is_visible_storefront = true",
    "s.is_deleted = false",
  ];
  const params = [];
  let i = 1;
  // Hand-picked set (the Studio "featured products" for the home carousel).
  // An array — even an EMPTY one — means "only these", so a garbage/empty list
  // matches nothing rather than widening to the whole catalogue. The result is
  // returned in the order the ids were given (see ORDER BY below). It still
  // sits behind the live + visible + not-deleted predicate above, so a product
  // that was hidden or unpublished after being picked simply drops out.
  let idsParam = null;
  if (Array.isArray(filters.ids)) {
    idsParam = i;
    where.push(`s.styled_id = ANY($${i++}::uuid[])`);
    params.push(filters.ids);
  }
  if (filters.category_slug) {
    where.push(`cat.slug = $${i++}`);
    params.push(filters.category_slug);
  }
  if (filters.collection_slug) {
    where.push(`EXISTS (
      SELECT 1 FROM ${t(brand, "product_collection_members")} pcm
       JOIN ${t(brand, "product_collections")} pc ON pc.collection_id = pcm.collection_id
      WHERE pcm.styled_id = s.styled_id AND pc.slug = $${i++}
    )`);
    params.push(filters.collection_slug);
  }
  if (filters.bundle_code) {
    where.push(`EXISTS (
      SELECT 1 FROM ${t(brand, "bundle_offer_products")} bop
       JOIN ${t(brand, "bundle_offers")} bo ON bo.bundle_id = bop.bundle_id
      WHERE bop.styled_id = s.styled_id AND bo.bundle_code = $${i++}
    )`);
    params.push(filters.bundle_code);
  }
  if (filters.shade_slug) {
    where.push(`EXISTS (
      SELECT 1 FROM ${t(brand, "styled_shades")} sh
      WHERE sh.shade_id = s.shade_id AND sh.slug = $${i++}
    )`);
    params.push(filters.shade_slug);
  }
  // Free-text search: every whitespace-separated token must match the name,
  // styled code, or an active colour name — in any order — so "burgundy bob"
  // and "bob burgundy" both find a Burgundy-coloured Bob. Capped at 8 tokens
  // so a pathological query string can't blow up the WHERE clause.
  const tokens = String(filters.q || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  for (const token of tokens) {
    where.push(`(
      s.name ILIKE $${i} OR s.styled_code ILIKE $${i} OR EXISTS (
        SELECT 1 FROM ${t(brand, "styled_product_colours")} sc
         WHERE sc.styled_id = s.styled_id AND sc.is_active = true AND sc.name ILIKE $${i}
      )
    )`);
    params.push(`%${token}%`);
    i++;
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;
  const { rows: countRows } = await query(
    `SELECT count(*)::int AS total
       FROM ${t(brand, "styled_products")} s
       LEFT JOIN ${t(brand, "product_categories")} cat ON cat.category_id = s.category_id
      ${whereSql}`,
    params,
  );
  const offset = (page - 1) * page_size;
  // Stock is variant-aware (styledStockSql): each colour×size variant reads
  // its own base, so a card stays purchasable while ANY size has stock.
  const stock = styledStockSql(brand, "s");
  const orderSql = idsParam
    ? `array_position($${idsParam}::uuid[], s.styled_id), s.name`
    : "s.published_at DESC NULLS LAST, s.name";
  const { rows } = await query(
    `SELECT s.styled_id, s.styled_code, s.name, s.slug, s.short_description,
            s.retail_price_ngn, s.retail_price_usd, s.compare_at_price_ngn,
            s.published_at,
            COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            COALESCE(fp.presale_from_price_ngn, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_ngn", "s.retail_price_ngn")}) AS was_price_ngn,
            COALESCE(fp.presale_from_price_usd, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_usd", "s.retail_price_usd")}) AS was_price_usd,
            COALESCE(fp.from_price_usd, s.retail_price_usd) AS effective_price_usd,
            b.preorder_enabled, b.preorder_excluded,
            b.expected_ready_date, b.production_lead_days,
            ${stock.expr} AS base_available,
            (SELECT img.cdn_url FROM ${t(brand, "product_images")} img
              WHERE img.styled_id = s.styled_id
              ORDER BY img.is_primary DESC, img.display_order LIMIT 1)
              AS cover_image_url
       FROM ${t(brand, "styled_products")} s
       LEFT JOIN ${t(brand, "product_categories")} cat ON cat.category_id = s.category_id
       LEFT JOIN ${t(brand, "products")} b ON b.product_id = s.base_product_id
       ${stock.joins}
       ${fromPriceLateral(brand)}
      ${whereSql}
      ORDER BY ${orderSql}
      LIMIT $${i++} OFFSET $${i}`,
    [...params, page_size, offset],
  );
  return { data: rows, page, page_size, total: countRows[0].total };
}

// Compact digest of the LIVE catalogue for the Shop AI Search grounding
// context (ai-search.service.js) — one row per styled product with just the
// fields the model needs to judge fit (name, blurb, price, shade, colours).
// Capped so a large catalogue can't blow up the prompt's token budget.
async function listCatalogueDigestForAI({ brand, limit = 300 }) {
  const { rows } = await query(
    `SELECT s.styled_id, s.name, s.slug, s.short_description,
            COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            cat.name AS category_name, sh.name AS shade_name, sh.slug AS shade_slug,
            COALESCE(
              (SELECT json_agg(DISTINCT c.name) FROM ${t(brand, "styled_product_colours")} c
                WHERE c.styled_id = s.styled_id AND c.is_active = true),
              '[]'
            ) AS colour_names
       FROM ${t(brand, "styled_products")} s
       LEFT JOIN ${t(brand, "product_categories")} cat ON cat.category_id = s.category_id
       LEFT JOIN ${t(brand, "styled_shades")} sh ON sh.shade_id = s.shade_id
       ${fromPriceLateral(brand)}
      WHERE s.status = 'live' AND s.is_visible_storefront = true AND s.is_deleted = false
      ORDER BY s.published_at DESC NULLS LAST, s.name
      LIMIT $1`,
    [limit],
  );
  return rows;
}

// Full ProductCard rows for a known set of slugs (AI search result hydration
// — same fields/pricing as listProducts). Order is NOT guaranteed to match
// `slugs`; callers re-sort to the model's ranked order themselves.
async function getProductCardsBySlugs({ brand, slugs }) {
  if (!slugs || slugs.length === 0) return [];
  const { rows } = await query(
    `SELECT s.styled_id, s.styled_code, s.name, s.slug, s.short_description,
            s.retail_price_ngn, s.retail_price_usd, s.compare_at_price_ngn,
            s.published_at,
            COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            COALESCE(fp.presale_from_price_ngn, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_ngn", "s.retail_price_ngn")}) AS was_price_ngn,
            COALESCE(fp.presale_from_price_usd, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_usd", "s.retail_price_usd")}) AS was_price_usd,
            COALESCE(fp.from_price_usd, s.retail_price_usd) AS effective_price_usd,
            (SELECT img.cdn_url FROM ${t(brand, "product_images")} img
              WHERE img.styled_id = s.styled_id
              ORDER BY img.is_primary DESC, img.display_order LIMIT 1)
              AS cover_image_url
       FROM ${t(brand, "styled_products")} s
       ${fromPriceLateral(brand)}
      WHERE s.slug = ANY($1) AND s.status = 'live'
        AND s.is_visible_storefront = true AND s.is_deleted = false`,
    [slugs],
  );
  return rows;
}

// Batch base-availability inputs for a set of styled products (000086 universal
// pre-orders). Returns one row per styled_id with its base product's pre-order
// flags + total available units, resolved through the SAME stock lateral as
// listProducts (pinned base_variant_id → that variant, else every active variant
// of the base). The service pairs each row with the brand policy + computeAvailability
// to set card.availability, so home/collections/shades/related cards never diverge
// from the shop grid. Order is not guaranteed; callers key by styled_id.
async function availabilityForStyled({ brand, styled_ids }) {
  if (!styled_ids || styled_ids.length === 0) return [];
  const stock = styledStockSql(brand, "s");
  const { rows } = await query(
    `SELECT s.styled_id,
            b.preorder_enabled, b.preorder_excluded,
            b.expected_ready_date, b.production_lead_days,
            ${stock.expr}::int AS base_available
       FROM ${t(brand, "styled_products")} s
       LEFT JOIN ${t(brand, "products")} b ON b.product_id = s.base_product_id
       ${stock.joins}
      WHERE s.styled_id = ANY($1::uuid[])`,
    [styled_ids],
  );
  return rows;
}

// Per-colour image galleries for the detail page (swatch → swap images).
// Display data only; pricing comes from listVariants (catalogue). Returns one
// row per active colour with its ordered images.
async function listColourGalleries({ brand, styled_id }) {
  const { rows } = await query(
    `SELECT c.colour_id, c.name, c.hex, c.video_url, c.external_video_url,
            c.display_order, c.is_default,
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'image_id', pi.image_id,
                        'url', COALESCE(pi.cdn_url, pi.file_path),
                        'alt_text', pi.alt_text, 'display_order', pi.display_order)
                        ORDER BY pi.is_primary DESC, pi.display_order)
                 FROM ${t(brand, "product_images")} pi
                WHERE pi.styled_colour_id = c.colour_id),
              '[]'::json) AS images
       FROM ${t(brand, "styled_product_colours")} c
      WHERE c.styled_id = $1 AND c.is_active = true
      ORDER BY c.display_order, c.name`,
    [styled_id],
  );
  return rows;
}

async function listCategories({ brand }) {
  const { rows } = await query(
    `SELECT category_id, parent_category_id, name, slug, display_order
       FROM ${t(brand, "product_categories")}
      WHERE is_active = true ORDER BY display_order, name`,
  );
  return rows;
}

async function getCollectionBySlug({ brand, slug }) {
  const { rows } = await query(
    `SELECT * FROM ${t(brand, "product_collections")}
      WHERE slug = $1 AND is_active = true AND is_visible_storefront = true`,
    [slug],
  );
  if (!rows[0]) return null;
  const collection = rows[0];
  // Collection membership points at the STYLED product directly (000047); show
  // the LIVE styled products in this collection (base products never reach the
  // web). DISTINCT ON keeps one row per styled product.
  const { rows: products } = await query(
    `SELECT DISTINCT ON (s.styled_id)
            s.styled_id, s.name, s.slug, s.short_description,
            s.retail_price_ngn, s.retail_price_usd,
            COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            COALESCE(fp.presale_from_price_ngn, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_ngn", "s.retail_price_ngn")}) AS was_price_ngn,
            COALESCE(fp.presale_from_price_usd, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_usd", "s.retail_price_usd")}) AS was_price_usd,
            COALESCE(fp.from_price_usd, s.retail_price_usd) AS effective_price_usd,
            (SELECT img.cdn_url FROM ${t(brand, "product_images")} img
              WHERE img.styled_id = s.styled_id
              ORDER BY img.is_primary DESC, img.display_order LIMIT 1) AS cover_image_url
       FROM ${t(brand, "product_collection_members")} m
       JOIN ${t(brand, "styled_products")} s ON s.styled_id = m.styled_id
       ${fromPriceLateral(brand)}
      WHERE m.collection_id = $1 AND m.styled_id IS NOT NULL
        AND s.status = 'live' AND s.is_visible_storefront = true
        AND s.is_deleted = false
      ORDER BY s.styled_id, s.published_at DESC NULLS LAST`,
    [collection.collection_id],
  );
  return { ...collection, products };
}

// SQL predicate: bundle `alias` contains a LIVE styled product that staff have
// switched OFF the website ("sold but not on the website"). A hidden product
// must not leak through the public site by way of a bundle, so such a bundle
// is withheld from the storefront (list, detail, add-to-cart, checkout) — it
// can't be shown or sold without exposing the product. Staff-built orders and
// order links never use this: they keep selling the bundle and the product.
// Scoped to status='live' on purpose: a draft/archived component already has
// visible=false for a different reason and its bundle behaves exactly as it
// did before this switch existed.
function bundleHasHiddenComponentSql(brand, alias = "b") {
  return `EXISTS (
    SELECT 1 FROM ${t(brand, "bundle_offer_products")} hbp
      JOIN ${t(brand, "styled_products")} hsp ON hsp.styled_id = hbp.styled_id
     WHERE hbp.bundle_id = ${alias}.bundle_id
       AND hsp.is_deleted = false AND hsp.status = 'live'
       AND hsp.is_visible_storefront = false)`;
}

// True when `bundle_id` includes a hidden-from-website product (see above).
// Used by the cart + checkout guards, which must refuse such a bundle even if a
// stale client or crafted request still holds its id.
async function bundleHasHiddenComponent({ brand, bundle_id }) {
  const { rows } = await query(
    `SELECT ${bundleHasHiddenComponentSql(brand, "b")} AS hidden
       FROM ${t(brand, "bundle_offers")} b
      WHERE b.bundle_id = $1`,
    [bundle_id],
  );
  return rows[0] ? rows[0].hidden === true : false;
}

// Promotional bundles that are live on the storefront (visible + active +
// inside their validity window), with their components for display.
async function listBundles({ brand }) {
  const { rows } = await query(
    `SELECT b.bundle_id, b.bundle_code, b.display_name, b.description,
            b.pricing_model, b.bundle_price_ngn, b.discount_value,
            b.hero_image_url, b.display_order,
            ${bundleSaleCols(brand, "b.pricing_model")},
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'product_id', bp.product_id, 'variant_id', bp.variant_id,
                        'styled_id', bp.styled_id,
                        'name', sp.name, 'slug', sp.slug,
                        'price_ngn', ${bundleComponentPriceSql(brand)},
                        'image_url', (SELECT img.cdn_url
                                        FROM ${t(brand, "product_images")} img
                                       WHERE img.styled_id = sp.styled_id
                                       ORDER BY img.is_primary DESC, img.display_order
                                       LIMIT 1),
                        'quantity', bp.quantity, 'role', bp.role)
                        ORDER BY bp.display_order)
                 FROM ${t(brand, "bundle_offer_products")} bp
                 LEFT JOIN ${t(brand, "styled_products")} sp
                        ON sp.styled_id = bp.styled_id
                WHERE bp.bundle_id = b.bundle_id),
              '[]'::json) AS components
       FROM ${t(brand, "bundle_offers")} b
      WHERE b.is_visible_storefront = true AND b.is_active = true
        AND (b.valid_from IS NULL OR b.valid_from <= now())
        AND (b.valid_to IS NULL OR b.valid_to >= now())
        AND NOT ${bundleHasHiddenComponentSql(brand, "b")}
      ORDER BY b.display_order, b.display_name`,
  );
  return rows;
}

// Browse-by-shade: list active shades (000062) with a live-product count so the
// shades index can show "N styles" per shade. Soft-deleted shades excluded.
async function listShades({ brand }) {
  const { rows } = await query(
    `SELECT sh.shade_id, sh.shade_code, sh.name, sh.slug, sh.short_description,
            sh.cover_image_url, sh.display_order,
            (SELECT count(*)::int FROM ${t(brand, "styled_products")} s
              WHERE s.shade_id = sh.shade_id AND s.status = 'live'
                AND s.is_visible_storefront = true AND s.is_deleted = false)
              AS product_count
       FROM ${t(brand, "styled_shades")} sh
      WHERE sh.is_active = true AND sh.deleted_at IS NULL
      ORDER BY sh.display_order, sh.name`,
  );
  return rows;
}

// A shade page: the shade itself + every LIVE styled product carrying its
// shade_id (one shade per styled product, per 000062).
async function getShadeBySlug({ brand, slug }) {
  const { rows } = await query(
    `SELECT * FROM ${t(brand, "styled_shades")}
      WHERE slug = $1 AND is_active = true AND deleted_at IS NULL`,
    [slug],
  );
  if (!rows[0]) return null;
  const shade = rows[0];
  const { rows: products } = await query(
    `SELECT s.styled_id, s.name, s.slug, s.short_description,
            s.retail_price_ngn, s.retail_price_usd,
            COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            COALESCE(fp.presale_from_price_ngn, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_ngn", "s.retail_price_ngn")}) AS was_price_ngn,
            COALESCE(fp.presale_from_price_usd, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_usd", "s.retail_price_usd")}) AS was_price_usd,
            COALESCE(fp.from_price_usd, s.retail_price_usd) AS effective_price_usd,
            (SELECT img.cdn_url FROM ${t(brand, "product_images")} img
              WHERE img.styled_id = s.styled_id
              ORDER BY img.is_primary DESC, img.display_order LIMIT 1)
              AS cover_image_url
       FROM ${t(brand, "styled_products")} s
       ${fromPriceLateral(brand)}
      WHERE s.shade_id = $1 AND s.status = 'live'
        AND s.is_visible_storefront = true AND s.is_deleted = false
      ORDER BY s.published_at DESC NULLS LAST, s.name`,
    [shade.shade_id],
  );
  return { ...shade, products };
}

// Browse-by-collection index (the detail-by-slug lives in getCollectionBySlug).
async function listCollections({ brand }) {
  // The admin cover uploader writes hero_image_url; display_image_url is the
  // optional card-specific override. Fall back to the hero so a collection with
  // a single uploaded cover still shows an image on the storefront cards.
  const { rows } = await query(
    `SELECT collection_id, name, slug, description, hero_image_url,
            COALESCE(display_image_url, hero_image_url) AS display_image_url,
            display_order
       FROM ${t(brand, "product_collections")}
      WHERE is_active = true AND is_visible_storefront = true
      ORDER BY display_order, name`,
  );
  return rows;
}

// Single live bundle by its code (bundle_offers has no slug — bundle_code is the
// stable, human-readable identifier used in the URL). Same shape as listBundles.
async function getBundleByCode({ brand, code }) {
  const { rows } = await query(
    `SELECT b.bundle_id, b.bundle_code, b.display_name, b.description,
            b.pricing_model, b.bundle_price_ngn, b.discount_value,
            b.hero_image_url, b.display_order,
            ${bundleSaleCols(brand, "b.pricing_model")},
            COALESCE(
              (SELECT json_agg(json_build_object(
                        'product_id', bp.product_id, 'variant_id', bp.variant_id,
                        'styled_id', bp.styled_id,
                        'name', sp.name, 'slug', sp.slug,
                        'price_ngn', ${bundleComponentPriceSql(brand)},
                        'image_url', (SELECT img.cdn_url
                                        FROM ${t(brand, "product_images")} img
                                       WHERE img.styled_id = sp.styled_id
                                       ORDER BY img.is_primary DESC, img.display_order
                                       LIMIT 1),
                        'quantity', bp.quantity, 'role', bp.role)
                        ORDER BY bp.display_order)
                 FROM ${t(brand, "bundle_offer_products")} bp
                 LEFT JOIN ${t(brand, "styled_products")} sp
                        ON sp.styled_id = bp.styled_id
                WHERE bp.bundle_id = b.bundle_id),
              '[]'::json) AS components
       FROM ${t(brand, "bundle_offers")} b
      WHERE b.bundle_code = $1
        AND b.is_visible_storefront = true AND b.is_active = true
        AND (b.valid_from IS NULL OR b.valid_from <= now())
        AND (b.valid_to IS NULL OR b.valid_to >= now())
        AND NOT ${bundleHasHiddenComponentSql(brand, "b")}`,
    [code],
  );
  return rows[0] || null;
}

// Published Storefront Studio config the website renders at SSR (theme tokens,
// navigation, pages, active popups). PUBLISHED rows only, public-safe columns
// only — drafts/internal fields never leave the building. Studio admin (which
// edits drafts) is untouched; this is the read side the storefront consumes.
// Shared tables keyed by business=brand. Optional `path` narrows to one page.
async function getPublishedSite({ brand, path }) {
  const [theme, nav, pages, popups] = await Promise.all([
    query(
      `SELECT tokens FROM shared.storefront_themes
        WHERE business = $1 AND status = 'published' LIMIT 1`,
      [brand],
    ),
    query(
      `SELECT header_items, footer_columns, socials
         FROM shared.storefront_navigation
        WHERE business = $1 AND status = 'published' LIMIT 1`,
      [brand],
    ),
    path
      ? query(
          `SELECT page_key, template_key, url_path, meta_title,
                  meta_description, og_image_url, slots
             FROM shared.storefront_pages
            WHERE business = $1 AND status = 'published' AND url_path = $2`,
          [brand, path],
        )
      : query(
          `SELECT page_key, template_key, url_path, meta_title,
                  meta_description, og_image_url, slots
             FROM shared.storefront_pages
            WHERE business = $1 AND status = 'published'
            ORDER BY page_key`,
          [brand],
        ),
    query(
      `SELECT popup_key, trigger_type, trigger_value, audience, content,
              display_rules, display_order
         FROM shared.storefront_popups
        WHERE business = $1 AND status = 'published' AND is_active = true
        ORDER BY display_order`,
      [brand],
    ),
  ]);

  return {
    theme: theme.rows[0] || null, // { tokens } | null → website falls back to baked tokens
    navigation: nav.rows[0] || null,
    pages: pages.rows,
    popups: popups.rows,
  };
}

// List PUBLISHED content posts of a type (journal, guide, policy, …) for index
// pages. The status filter is load-bearing now that Studio can create drafts —
// a draft or archived post must never surface publicly. Featured first, then
// the operator's display order, then newest.
async function listContentPosts({ brand, type, limit = 50 }) {
  const { rows } = await query(
    `SELECT * FROM ${t(brand, "storefront_content_posts")}
      WHERE post_type = $1 AND status = 'published'
      ORDER BY is_featured DESC, display_order ASC, published_at DESC NULLS LAST,
               created_at DESC
      LIMIT $2`,
    [type, limit],
  );
  return rows;
}

// Draft-preferred site config for STUDIO PREVIEW (not public). For each entity
// returns the draft row if present, else the published one - so the operator
// sees exactly what publishing would produce. Same shape as getPublishedSite.
async function getDraftSite({ brand, path }) {
  const [theme, nav, pages, popups] = await Promise.all([
    query(
      `SELECT tokens FROM shared.storefront_themes
        WHERE business = $1 AND status IN ('draft','published')
        ORDER BY (status = 'draft') DESC LIMIT 1`,
      [brand],
    ),
    query(
      `SELECT header_items, footer_columns, socials
         FROM shared.storefront_navigation
        WHERE business = $1 AND status IN ('draft','published')
        ORDER BY (status = 'draft') DESC LIMIT 1`,
      [brand],
    ),
    path
      ? query(
          `SELECT DISTINCT ON (page_key) page_key, template_key, url_path,
                  meta_title, meta_description, og_image_url, slots
             FROM shared.storefront_pages
            WHERE business = $1 AND status IN ('draft','published')
              AND url_path = $2
            ORDER BY page_key, (status = 'draft') DESC`,
          [brand, path],
        )
      : query(
          `SELECT DISTINCT ON (page_key) page_key, template_key, url_path,
                  meta_title, meta_description, og_image_url, slots
             FROM shared.storefront_pages
            WHERE business = $1 AND status IN ('draft','published')
            ORDER BY page_key, (status = 'draft') DESC`,
          [brand],
        ),
    query(
      `SELECT DISTINCT ON (popup_key) popup_key, trigger_type, trigger_value,
              audience, content, display_rules, display_order
         FROM shared.storefront_popups
        WHERE business = $1 AND status IN ('draft','published') AND is_active = true
        ORDER BY popup_key, (status = 'draft') DESC`,
      [brand],
    ),
  ]);
  return {
    theme: theme.rows[0] || null,
    navigation: nav.rows[0] || null,
    pages: pages.rows,
    popups: popups.rows,
  };
}

// Single PUBLISHED post by slug for a public detail page (journal / policy).
// Drafts 404 publicly — they only exist inside Studio.
async function getContentPost({ brand, type, slug }) {
  const { rows } = await query(
    `SELECT * FROM ${t(brand, "storefront_content_posts")}
      WHERE post_type = $1 AND slug = $2 AND status = 'published'`,
    [type, slug],
  );
  return rows[0] || null;
}

// ── Contact upsert (no-login order form) ───────────────────
async function findContactByEmailOrPhone({ client, email, phone }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.contacts
      WHERE is_deleted = false
        AND ( ($1::citext IS NOT NULL AND email = $1)
           OR ($2::text  IS NOT NULL AND primary_phone = $2) )
      ORDER BY created_at LIMIT 1`,
    [email || null, phone || null],
  );
  return rows[0] || null;
}

async function createContact({ client, brand, contact }) {
  const { rows } = await ex(client)(
    `INSERT INTO shared.contacts
       (contact_type, display_name, first_name, last_name, primary_phone,
        whatsapp_number, email, date_of_birth, visible_to)
     VALUES (ARRAY['customer'], $1, $2, $3, $4, $5, $6, $7, ARRAY[$8])
     RETURNING *`,
    [
      contact.display_name,
      contact.first_name || null,
      contact.last_name || null,
      contact.primary_phone || null,
      contact.whatsapp_number || null,
      contact.email || null,
      contact.date_of_birth || null,
      brand,
    ],
  );
  return rows[0];
}

// ── Analytics ──────────────────────────────────────────────
async function createSession({ brand, session }) {
  const { rows } = await query(
    `INSERT INTO ${t(brand, "storefront_sessions")}
       (visitor_id, contact_id, referrer, utm_source, utm_medium, utm_campaign,
        utm_content, utm_term, country_code, detected_currency, device_type,
        os, browser, user_agent, ip_address)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING session_id`,
    [
      session.visitor_id,
      session.contact_id || null,
      session.referrer || null,
      session.utm_source || null,
      session.utm_medium || null,
      session.utm_campaign || null,
      session.utm_content || null,
      session.utm_term || null,
      session.country_code || null,
      session.detected_currency || null,
      session.device_type || null,
      session.os || null,
      session.browser || null,
      session.user_agent || null,
      session.ip_address || null,
    ],
  );
  return rows[0];
}

async function recordPageView({ brand, view }) {
  const { rows } = await query(
    `INSERT INTO ${t(brand, "storefront_page_views")}
       (session_id, page_url, page_type, product_id, variant_id, category_id,
        collection_id, content_post_id, time_on_page_seconds, scroll_depth_pct)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING page_view_id`,
    [
      view.session_id,
      view.page_url,
      view.page_type,
      view.product_id || null,
      view.variant_id || null,
      view.category_id || null,
      view.collection_id || null,
      view.content_post_id || null,
      view.time_on_page_seconds || null,
      view.scroll_depth_pct || null,
    ],
  );
  // Keep the session page_count roughly in sync for quick funnel reads.
  await query(
    `UPDATE ${t(brand, "storefront_sessions")}
        SET page_count = page_count + 1 WHERE session_id = $1`,
    [view.session_id],
  );
  return rows[0];
}

async function recordFunnelEvent({ brand, event }) {
  const { rows } = await query(
    `INSERT INTO ${t(brand, "storefront_funnel_events")}
       (session_id, event_type) VALUES ($1,$2) RETURNING event_id`,
    [event.session_id, event.event_type],
  );
  return rows[0];
}

// ── Install Hub composition (V2.2 §6.10) ───────────────────
async function findOrderByTrackingToken({ token }) {
  for (const brand of VALID_BRANDS) {
    const { rows } = await query(
      `SELECT order_id, order_number, contact_id, sales_channel,
              delivery_address_snapshot
         FROM ${t(brand, "sales_orders")}
        WHERE public_tracking_token = $1`,
      [token],
    );
    if (rows[0]) {
      const { rows: lines } = await query(
        `SELECT line_id, product_id, variant_id, product_name_snapshot,
                variant_label_snapshot
           FROM ${t(brand, "sales_order_lines")}
          WHERE order_id = $1 ORDER BY display_order`,
        [rows[0].order_id],
      );
      return { brand, order: { ...rows[0], lines } };
    }
  }
  return null;
}

async function listCareGuides({ brand, limit = 4 }) {
  const { rows } = await query(
    `SELECT post_id, slug, title FROM ${t(brand, "storefront_content_posts")}
      WHERE post_type = 'guide' ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

/** Most recent proven (posted) social post tagging this styled product — the
 *  "as seen on Instagram" storefront badge's data source. Social Studio lives
 *  in `shared`, so this is a plain cross-schema read, same as nearbyStylists. */
async function getSocialProof({ brand, styled_id }) {
  const { rows } = await query(
    `SELECT platform, external_url, oembed_thumbnail_url, oembed_author_handle, published_at
       FROM shared.social_posts
      WHERE business = $1 AND status = 'posted' AND $2 = ANY(tagged_product_ids)
      ORDER BY published_at DESC LIMIT 1`,
    [brand, styled_id],
  );
  return rows[0] || null;
}

// Product videos (YouTube/Reels/TikTok/direct upload) for the media gallery —
// keyed on the BASE product (product_videos is base-level merchandising,
// shared across every styled skin built on that base).
async function listProductVideos({ brand, product_id }) {
  const { rows } = await query(
    `SELECT video_id, source, external_ref, embed_url, thumbnail_url,
            title, caption, duration_seconds, is_primary, display_order
       FROM ${t(brand, "product_videos")}
      WHERE product_id = $1
      ORDER BY is_primary DESC, display_order ASC`,
    [product_id],
  );
  return rows;
}

// "You May Also Love" — curated product_related pairs (admin-managed, keyed on
// the BASE product) resolved to a LIVE styled product per related base, topped
// up from the same category when curation doesn't fill the rail so the section
// is never empty. DISTINCT ON collapses multiple styled skins of the same
// related base down to its most recently published one.
async function listRelatedProducts({
  brand,
  base_product_id,
  category_id,
  exclude_styled_id,
  limit = 8,
}) {
  const { rows: curated } = await query(
    `SELECT DISTINCT ON (r.related_product_id)
            s.styled_id, s.name, s.slug, s.short_description,
            s.retail_price_ngn, s.retail_price_usd,
            COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            COALESCE(fp.presale_from_price_ngn, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_ngn", "s.retail_price_ngn")}) AS was_price_ngn,
            COALESCE(fp.presale_from_price_usd, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_usd", "s.retail_price_usd")}) AS was_price_usd,
            COALESCE(fp.from_price_usd, s.retail_price_usd) AS effective_price_usd,
            (SELECT img.cdn_url FROM ${t(brand, "product_images")} img
              WHERE img.styled_id = s.styled_id
              ORDER BY img.is_primary DESC, img.display_order LIMIT 1) AS cover_image_url,
            r.display_order, r.score
       FROM ${t(brand, "product_related")} r
       JOIN ${t(brand, "styled_products")} s ON s.base_product_id = r.related_product_id
       ${fromPriceLateral(brand)}
      WHERE r.product_id = $1
        AND s.status = 'live' AND s.is_visible_storefront = true AND s.is_deleted = false
        AND s.styled_id <> $2
      ORDER BY r.related_product_id, s.published_at DESC NULLS LAST`,
    [base_product_id, exclude_styled_id],
  );
  curated.sort(
    (a, b) =>
      (a.display_order || 0) - (b.display_order || 0) ||
      Number(b.score || 0) - Number(a.score || 0),
  );
  const picked = curated.slice(0, limit);

  if (picked.length < limit && category_id) {
    const have = [exclude_styled_id, ...picked.map((r) => r.styled_id)];
    const { rows: fallback } = await query(
      `SELECT s.styled_id, s.name, s.slug, s.short_description,
              s.retail_price_ngn, s.retail_price_usd,
              COALESCE(fp.from_price_ngn, s.retail_price_ngn) AS effective_price_ngn,
            COALESCE(fp.presale_from_price_ngn, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_ngn", "s.retail_price_ngn")}) AS was_price_ngn,
            COALESCE(fp.presale_from_price_usd, ${presaleExpr(brand, "styled", "s.styled_id", "retail_price_usd", "s.retail_price_usd")}) AS was_price_usd,
              COALESCE(fp.from_price_usd, s.retail_price_usd) AS effective_price_usd,
              (SELECT img.cdn_url FROM ${t(brand, "product_images")} img
                WHERE img.styled_id = s.styled_id
                ORDER BY img.is_primary DESC, img.display_order LIMIT 1) AS cover_image_url
         FROM ${t(brand, "styled_products")} s
         ${fromPriceLateral(brand)}
        WHERE s.category_id = $1
          AND s.status = 'live' AND s.is_visible_storefront = true AND s.is_deleted = false
          AND s.styled_id <> ALL($2::uuid[])
        ORDER BY s.published_at DESC NULLS LAST
        LIMIT $3`,
      [category_id, have, limit - picked.length],
    );
    picked.push(...fallback);
  }
  return picked.map(({ display_order: _display_order, score: _score, ...card }) => card);
}

async function nearbyStylists({ city, limit = 3 }) {
  const params = [];
  let where = "status = 'certified'";
  if (city) {
    where += " AND city ILIKE $1";
    params.push(city);
  }
  params.push(limit);
  const { rows } = await query(
    `SELECT stylist_id, display_name, city, state, current_tier_key
       FROM shared.stylist_partners
      WHERE ${where}
      ORDER BY display_name LIMIT $${params.length}`,
    params,
  );
  return rows;
}

module.exports = {
  fromPriceLateral, // pricing SSOT — reused by shade_finder so cards never diverge
  listProducts,
  listCatalogueDigestForAI,
  getProductCardsBySlugs,
  availabilityForStyled,
  getLiveStyledIdBySlug,
  listStyledGallery,
  listColourGalleries,
  listCategories,
  getCollectionBySlug,
  listShades,
  getShadeBySlug,
  listCollections,
  listBundles,
  getBundleByCode,
  bundleHasHiddenComponent,
  getPublishedSite,
  getDraftSite,
  listContentPosts,
  getContentPost,
  findContactByEmailOrPhone,
  createContact,
  createSession,
  recordPageView,
  recordFunnelEvent,
  findOrderByTrackingToken,
  listCareGuides,
  nearbyStylists,
  getSocialProof,
  listProductVideos,
  listRelatedProducts,
};
