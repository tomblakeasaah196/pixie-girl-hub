/**
 * Cart & Wishlist (V2.2 §6.4) — repository.
 * Tables live in `shared` schema (cross-brand): carts, cart_items,
 * customer_wishlists. The `business` column scopes each cart to one brand.
 */

"use strict";

const { query } = require("../../config/database");
const { t } = require("../../config/brands");
const {
  styledVariantStockSql,
  rewigBonusSql,
} = require("../catalogue/availability");
const ex = (client) => (client ? client.query.bind(client) : query);

// ── Carts ─────────────────────────────────────────────────

async function findActiveCart({ client, business, contact_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.carts
      WHERE business = $1 AND contact_id = $2 AND status = 'active'
      LIMIT 1`,
    [business, contact_id],
  );
  return rows[0] || null;
}

async function findCartBySession({ client, business, session_token }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.carts
      WHERE business = $1 AND session_token = $2 AND status = 'active'
      LIMIT 1`,
    [business, session_token],
  );
  return rows[0] || null;
}

async function findCartById({ client, id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.carts WHERE cart_id = $1`,
    [id],
  );
  return rows[0] || null;
}

async function createCart({
  client,
  business,
  contact_id,
  session_token,
  display_currency,
}) {
  const { rows } = await ex(client)(
    `INSERT INTO shared.carts (business, contact_id, session_token, display_currency, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING *`,
    [
      business,
      contact_id || null,
      session_token || null,
      display_currency || "NGN",
    ],
  );
  return rows[0];
}

async function listCartItems({ client, cart_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.cart_items WHERE cart_id = $1 ORDER BY added_at`,
    [cart_id],
  );
  return rows;
}

async function findCartItem({ client, cart_id, cart_item_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.cart_items WHERE cart_id = $1 AND cart_item_id = $2`,
    [cart_id, cart_item_id],
  );
  return rows[0] || null;
}

async function findCartItemByVariant({ client, cart_id, variant_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.cart_items WHERE cart_id = $1 AND variant_id = $2`,
    [cart_id, variant_id],
  );
  return rows[0] || null;
}

// Match an existing line by its SELLABLE TARGET so re-adding the same thing
// bumps quantity instead of creating a duplicate row. A storefront line is one
// of: a bundle, a styled variant (distinguished by the unstyled flag), or a
// base product variant (legacy/auth cart).
async function findCartItemByTarget({ client, cart_id, target = {} }) {
  if (target.bundle_id) {
    const { rows } = await ex(client)(
      `SELECT * FROM shared.cart_items WHERE cart_id = $1 AND bundle_id = $2`,
      [cart_id, target.bundle_id],
    );
    return rows[0] || null;
  }
  if (target.styled_variant_id) {
    const { rows } = await ex(client)(
      `SELECT * FROM shared.cart_items
        WHERE cart_id = $1 AND styled_variant_id = $2 AND unstyled = $3`,
      [cart_id, target.styled_variant_id, !!target.unstyled],
    );
    return rows[0] || null;
  }
  if (target.variant_id) {
    return findCartItemByVariant({
      client,
      cart_id,
      variant_id: target.variant_id,
    });
  }
  return null;
}

async function upsertCartItem({ client, item }) {
  const existing = await findCartItemByTarget({
    client,
    cart_id: item.cart_id,
    target: {
      styled_variant_id: item.styled_variant_id,
      bundle_id: item.bundle_id,
      variant_id: item.variant_id,
      unstyled: item.unstyled,
    },
  });
  if (existing) {
    const { rows } = await ex(client)(
      `UPDATE shared.cart_items SET quantity = quantity + $2, added_at = now()
        WHERE cart_item_id = $1 RETURNING *`,
      [existing.cart_item_id, item.quantity],
    );
    return rows[0];
  }
  const { rows } = await ex(client)(
    `INSERT INTO shared.cart_items
       (cart_id, business, product_id, variant_id, styled_variant_id, bundle_id,
        unstyled, quantity, product_name_snapshot, variant_label_snapshot,
        thumbnail_url_snapshot, unit_price_ngn, unit_display_price,
        display_currency, custom_spec)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [
      item.cart_id,
      item.business,
      item.product_id || null,
      item.variant_id || null,
      item.styled_variant_id || null,
      item.bundle_id || null,
      item.unstyled || false,
      item.quantity,
      item.product_name_snapshot,
      item.variant_label_snapshot || null,
      item.thumbnail_url_snapshot || null,
      item.unit_price_ngn,
      item.unit_display_price || null,
      item.display_currency || "NGN",
      item.custom_spec ? JSON.stringify(item.custom_spec) : null,
    ],
  );
  return rows[0];
}

// Both writes are scoped to the caller's own cart: a cart_item_id alone is not
// authority — without the cart_id filter any guest could edit or empty another
// shopper's bag by item id.
async function updateCartItemQuantity({ client, cart_id, cart_item_id, quantity }) {
  const { rows } = await ex(client)(
    `UPDATE shared.cart_items SET quantity = $2
      WHERE cart_item_id = $1 AND cart_id = $3 RETURNING *`,
    [cart_item_id, quantity, cart_id],
  );
  return rows[0] || null;
}

async function removeCartItem({ client, cart_id, cart_item_id }) {
  await ex(client)(
    `DELETE FROM shared.cart_items WHERE cart_item_id = $1 AND cart_id = $2`,
    [cart_item_id, cart_id],
  );
}

async function clearCartItems({ client, cart_id }) {
  await ex(client)(`DELETE FROM shared.cart_items WHERE cart_id = $1`, [
    cart_id,
  ]);
}

async function updateCart({ client, cart_id, patch }) {
  const sets = [];
  const params = [cart_id];
  let i = 2;
  if (patch.applied_coupon_id !== undefined) {
    sets.push(`applied_coupon_id = $${i++}`);
    params.push(patch.applied_coupon_id);
  }
  if (patch.status !== undefined) {
    sets.push(`status = $${i++}`);
    params.push(patch.status);
  }
  if (patch.abandoned_at !== undefined) {
    sets.push(`abandoned_at = $${i++}`);
    params.push(patch.abandoned_at);
  }
  if (patch.last_interaction_at !== undefined) {
    sets.push(`last_interaction_at = $${i++}`);
    params.push(patch.last_interaction_at);
  }
  if (patch.converted_order_id !== undefined) {
    sets.push(`converted_order_id = $${i++}`);
    params.push(patch.converted_order_id);
  }
  if (patch.contact_id !== undefined) {
    sets.push(`contact_id = $${i++}`);
    params.push(patch.contact_id);
  }
  if (!sets.length) return findCartById({ client, id: cart_id });
  const { rows } = await ex(client)(
    `UPDATE shared.carts SET ${sets.join(",")} WHERE cart_id = $1 RETURNING *`,
    params,
  );
  return rows[0] || null;
}

// ── Cart line availability inputs (000086 universal pre-orders) ──
// Base stock + pre-order flags for cart lines, resolved to the base product
// behind each line kind, under the same variant-aware rules as the catalogue
// + storefront (catalogue/availability.js styledStockSql). The service pairs
// these with the brand policy + computeAvailability to tag each line
// in-stock / pre-order / sold-out.

// Styled-variant lines → the stock behind each line's OWN base: the picked
// colour×size variant's base_product_id, else the styled product's seed base
// (styledVariantStockSql) — so a Medium in the bag reads Medium's base, not
// the seed's. Pre-order framing comes from the same resolved base.
async function styledVariantBaseAvailability({ client, brand, styled_variant_ids }) {
  if (!styled_variant_ids || !styled_variant_ids.length) return [];
  const { rows } = await ex(client)(
    `SELECT sv.styled_variant_id,
            b.preorder_enabled, b.preorder_excluded,
            b.expected_ready_date, b.production_lead_days,
            COALESCE(vstock.available, 0)::int AS base_available
       FROM ${t(brand, "styled_product_variants")} sv
       JOIN ${t(brand, "styled_products")} s ON s.styled_id = sv.styled_id
       LEFT JOIN ${t(brand, "products")} b
              ON b.product_id = COALESCE(sv.base_product_id, s.base_product_id)
       ${styledVariantStockSql(brand, "sv", "s")}
      WHERE sv.styled_variant_id = ANY($1::uuid[])`,
    [styled_variant_ids],
  );
  return rows;
}

// Base-product/variant lines (legacy + auth carts) → that variant's product.
// Stock is restricted to ACTIVE, STOREFRONT-SELLABLE locations — the same
// definition the catalogue, storefront and retail resolver use. Summing every
// location reported transit/production units as buyable (and let the last
// sellable bottle "sell" from a warehouse the checkout can't reach).
async function baseVariantAvailability({ client, brand, variant_ids }) {
  if (!variant_ids || !variant_ids.length) return [];
  const { rows } = await ex(client)(
    `SELECT pv.variant_id,
            b.preorder_enabled, b.preorder_excluded,
            b.expected_ready_date, b.production_lead_days,
            COALESCE(SUM(sl.available), 0)::int
              -- Rewig is tried before a line reads unavailable (owner rule):
              -- a size-adjacent sibling base it could be resized from counts.
              + ${rewigBonusSql(brand, "b.product_id", "nostyle")} AS base_available
       FROM ${t(brand, "product_variants")} pv
       JOIN ${t(brand, "products")} b ON b.product_id = pv.product_id
       -- A bare base line has no listing: follow the brand's rewig mode.
       LEFT JOIN (SELECT NULL::text AS rewig_override) nostyle ON true
       LEFT JOIN ${t(brand, "stock_levels")} sl
              ON sl.variant_id = pv.variant_id
             AND EXISTS (
               SELECT 1 FROM ${t(brand, "stock_locations")} loc
                WHERE loc.location_id = sl.location_id
                  AND loc.is_active = true
                  AND loc.available_for_storefront = true
             )
      WHERE pv.variant_id = ANY($1::uuid[])
      GROUP BY pv.variant_id, b.product_id, nostyle.rewig_override,
               b.preorder_enabled, b.preorder_excluded,
               b.expected_ready_date, b.production_lead_days`,
    [variant_ids],
  );
  return rows;
}

// Bundle lines → one row per component's base (styled → base, else the raw
// base product), so the service can reduce them to a bundle-level state.
// Styled components are VARIANT-AWARE (vav, mirroring styledStockSql): stock
// is summed across the bases of the styled product's active variants, with
// the old single-base lateral kept as the fallback for raw base-product
// components and variant-less styled drafts.
async function bundleComponentAvailability({ client, brand, bundle_ids }) {
  if (!bundle_ids || !bundle_ids.length) return [];
  const { rows } = await ex(client)(
    `SELECT bp.bundle_id,
            b.preorder_enabled, b.preorder_excluded,
            b.expected_ready_date, b.production_lead_days,
            COALESCE(vav.available, av.available, 0)::int AS base_available
       FROM ${t(brand, "bundle_offer_products")} bp
       LEFT JOIN ${t(brand, "styled_products")} s ON s.styled_id = bp.styled_id
       LEFT JOIN ${t(brand, "products")} b
              ON b.product_id = COALESCE(s.base_product_id, bp.product_id)
       LEFT JOIN LATERAL (
         SELECT SUM(src.available)::int AS available
           FROM (SELECT DISTINCT COALESCE(v.base_product_id, s.base_product_id) AS src_product_id
                   FROM ${t(brand, "styled_product_variants")} v
                  WHERE v.styled_id = s.styled_id
                    AND v.is_active = true AND v.is_deleted = false) bases
          CROSS JOIN LATERAL (
            SELECT COALESCE(SUM(sl.available), 0)::int
                   + ${rewigBonusSql(brand, "bases.src_product_id", "s")} AS available
              FROM ${t(brand, "stock_levels")} sl
              JOIN ${t(brand, "product_variants")} pv ON pv.variant_id = sl.variant_id
             WHERE CASE WHEN s.base_variant_id IS NOT NULL
                             AND bases.src_product_id = s.base_product_id
                        THEN sl.variant_id = s.base_variant_id
                        ELSE pv.product_id = bases.src_product_id AND pv.is_active = true
                   END
          ) src
       ) vav ON true
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(sl.available), 0)::int
                + ${rewigBonusSql(
                  brand,
                  `COALESCE(s.base_product_id, bp.product_id,
                     (SELECT pvb.product_id FROM ${t(brand, "product_variants")} pvb
                       WHERE pvb.variant_id = bp.variant_id))`,
                  "s",
                )} AS available
           FROM ${t(brand, "stock_levels")} sl
           JOIN ${t(brand, "product_variants")} pv ON pv.variant_id = sl.variant_id
          WHERE CASE
                  WHEN s.base_variant_id IS NOT NULL
                       THEN pv.variant_id = s.base_variant_id
                  WHEN s.base_product_id IS NOT NULL
                       THEN pv.product_id = s.base_product_id AND pv.is_active = true
                  WHEN bp.variant_id IS NOT NULL
                       THEN pv.variant_id = bp.variant_id
                  ELSE pv.product_id = bp.product_id AND pv.is_active = true
                END
       ) av ON true
      WHERE bp.bundle_id = ANY($1::uuid[])`,
    [bundle_ids],
  );
  return rows;
}

// ── Wishlists ─────────────────────────────────────────────

async function listWishlistItems({ client, contact_id, business }) {
  const where = ["contact_id = $1", "removed_at IS NULL"];
  const params = [contact_id];
  let i = 2;
  if (business) {
    where.push(`business = $${i++}`);
    params.push(business);
  }
  const { rows } = await ex(client)(
    `SELECT * FROM shared.customer_wishlists WHERE ${where.join(" AND ")} ORDER BY added_at DESC`,
    params,
  );
  return rows;
}

async function findWishlistItem({ client, contact_id, business, variant_id }) {
  const { rows } = await ex(client)(
    `SELECT * FROM shared.customer_wishlists
      WHERE contact_id = $1 AND business = $2 AND variant_id = $3 AND removed_at IS NULL`,
    [contact_id, business, variant_id],
  );
  return rows[0] || null;
}

async function addWishlistItem({ client, item }) {
  const { rows } = await ex(client)(
    `INSERT INTO shared.customer_wishlists
       (contact_id, business, variant_id, product_name_snapshot, variant_label_snapshot,
        thumbnail_url_snapshot, price_ngn_at_add, display_price_at_add, display_currency_at_add)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (contact_id, business, variant_id) DO UPDATE
       SET removed_at = NULL, added_at = now()
     RETURNING *`,
    [
      item.contact_id,
      item.business,
      item.variant_id,
      item.product_name_snapshot,
      item.variant_label_snapshot || null,
      item.thumbnail_url_snapshot || null,
      item.price_ngn_at_add || null,
      item.display_price_at_add || null,
      item.display_currency_at_add || "NGN",
    ],
  );
  return rows[0];
}

async function removeWishlistItem({
  client,
  contact_id,
  business,
  variant_id,
}) {
  const { rows } = await ex(client)(
    `UPDATE shared.customer_wishlists
       SET removed_at = now(), removed_reason = 'customer_removed'
      WHERE contact_id = $1 AND business = $2 AND variant_id = $3 AND removed_at IS NULL
     RETURNING *`,
    [contact_id, business, variant_id],
  );
  return rows[0] || null;
}

module.exports = {
  findActiveCart,
  findCartBySession,
  findCartById,
  createCart,
  listCartItems,
  findCartItem,
  findCartItemByVariant,
  findCartItemByTarget,
  upsertCartItem,
  updateCartItemQuantity,
  removeCartItem,
  clearCartItems,
  updateCart,
  styledVariantBaseAvailability,
  baseVariantAvailability,
  bundleComponentAvailability,
  listWishlistItems,
  findWishlistItem,
  addWishlistItem,
  removeWishlistItem,
};
