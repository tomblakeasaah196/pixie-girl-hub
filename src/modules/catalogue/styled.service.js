/**
 * Styled products (V2.2 §6.4 P0-6) — business logic.
 *
 * A styled product is a storefront-facing skin over exactly one base
 * product. It carries no stock of its own; its availability is derived
 * from the base, so when the base runs out every styled name on it goes
 * out-of-stock — or into a PRODUCTION-framed pre-order if the base has
 * pre-order enabled (P0-7). Final price = base selling price + add-on.
 *
 * Lifecycle: draft → live → archived. Only a user with catalogue.approve
 * may promote a draft to live (enforced at the route — the same "commit"
 * gate every other publish-style endpoint uses: storefront_studio, social,
 * email_campaigns, retail_partners). AI may create a draft but never
 * publishes (P0-8).
 *
 * Website visibility is a SEPARATE switch on a live product
 * (`is_visible_storefront`, see setWebsiteVisibility): live + hidden means
 * "sellable by staff, absent from the public website".
 */

"use strict";

const repo = require("./styled.repo");
const variantsRepo = require("./styled_variants.repo");
const events = require("./catalogue.events");
const { audit } = require("../../middleware/audit");
const { transaction } = require("../../config/database");
const { NotFoundError, AppError } = require("../../utils/errors");
const { computeAvailability } = require("./availability");

const A = (brand, user_id, action_key, target_id, after, request_id, before) =>
  audit({
    business: brand,
    user_id,
    action_key,
    target_type: "styled_product",
    target_id,
    before,
    after,
    request_id,
  });

const money = (v) => (v === null || v === undefined ? 0 : Number(v));

/** Translate base stock into a customer-facing availability state. Delegates to
 *  the shared helper; an optional brand `policy` switches on universal
 *  pre-orders (storefront), while the catalogue keeps the legacy per-product
 *  opt-in when no policy is passed. */
function availabilityState(available, base, policy = null) {
  return computeAvailability(available, { base, policy });
}

/** Pure: attach computed price + availability given the base's stock + price.
 *  No DB access — the caller supplies the two derived numbers.
 *
 *  Pricing model: a styled product carries its OWN retail price
 *  (`retail_price_ngn`, the size-S anchor), independent of the base wholesale
 *  price. Rows created before this model fall back to the legacy
 *  base + style_addon figure so nothing reads ₦0. */
function enrichRow(styled, available, base_price) {
  const base = {
    preorder_enabled: styled.preorder_enabled,
    expected_ready_date: styled.expected_ready_date,
    production_lead_days: styled.production_lead_days,
  };
  const has_base_price = base_price !== null && base_price !== undefined;
  const anchor = styled.retail_price_ngn;
  const has_anchor = anchor !== null && anchor !== undefined;
  const anchor_usd = styled.retail_price_usd;
  const has_anchor_usd = anchor_usd !== null && anchor_usd !== undefined;
  const legacy = has_base_price
    ? money(base_price) + money(styled.style_addon_price_ngn)
    : null;
  return {
    ...styled,
    availability: availabilityState(available || 0, base),
    base_price_ngn: has_base_price ? base_price : null,
    retail_price_ngn: has_anchor ? anchor : null,
    // Headline "from" price: the styled retail anchor (size S), else legacy.
    effective_price_ngn: has_anchor ? money(anchor) : legacy,
    // USD headline: the USD anchor when set. USD has no legacy fallback (there
    // was never a base+addon USD figure), so it stays NULL until priced.
    effective_price_usd: has_anchor_usd ? money(anchor_usd) : null,
  };
}

/** Attach computed price + availability to a single styled row (2 reads).
 *  Availability is variant-aware: it sums stock across the bases behind the
 *  styled product's active variants, not just the seed base. */
async function enrich({ brand, styled }) {
  const available = await repo.styledAvailability({
    brand,
    styled_id: styled.styled_id,
  });
  const base_price = await repo.basePrice({
    brand,
    base_product_id: styled.base_product_id,
    base_variant_id: styled.base_variant_id,
  });
  return enrichRow(styled, available, base_price);
}

async function list({ brand, filters, page, page_size }) {
  const offset = (page - 1) * page_size;
  const res = await repo.list({ brand, filters, page, page_size, offset });
  // repo.list resolves availability + base price inline (LATERAL), so no
  // per-row queries here.
  res.data = res.data.map((styled) =>
    enrichRow(styled, styled.base_available, styled.base_price_storefront_ngn),
  );
  return res;
}

async function getById({ brand, id }) {
  const styled = await repo.getById({ brand, id });
  if (!styled) throw new NotFoundError("Styled product");
  const enriched = await enrich({ brand, styled });
  // Attach the colour options + the colour×size variant matrix with their
  // computed retail prices, plus the headline price range across live variants.
  const [colours, variants, memberships] = await Promise.all([
    variantsRepo.listColours({ brand, styled_id: id }),
    variantsRepo.listVariants({ brand, styled_id: id }),
    repo.listMemberships({ brand, id }),
  ]);
  const prices = variants
    .filter((v) => v.is_active && v.effective_price_ngn !== null)
    .map((v) => Number(v.effective_price_ngn));
  const pricesUsd = variants
    .filter((v) => v.is_active && v.effective_price_usd !== null)
    .map((v) => Number(v.effective_price_usd));
  enriched.colours = colours;
  enriched.variants = variants;
  // Where this listing currently lives — its collections + bundles — so the
  // detail page can show (and undo) memberships in place.
  enriched.collections = memberships.collections;
  enriched.bundles = memberships.bundles;
  enriched.price_range = prices.length
    ? { min: Math.min(...prices), max: Math.max(...prices) }
    : null;
  // USD range across variants that have a USD price (NULL when none priced).
  enriched.price_range_usd = pricesUsd.length
    ? { min: Math.min(...pricesUsd), max: Math.max(...pricesUsd) }
    : null;
  return enriched;
}

async function create({ brand, user, request_id, input, ai }) {
  return transaction(async (client) => {
    const base = await repo.baseProduct({
      client,
      brand,
      base_product_id: input.base_product_id,
    });
    if (!base || base.is_deleted) {
      throw new AppError("INVALID_BASE", "Base product not found", 422);
    }
    const styled_code =
      input.styled_code || (await repo.nextCode({ client, brand }));
    const row = {
      ...input,
      styled_code,
      created_by: user.user_id,
    };
    if (ai) {
      // AI-draft provenance (P0-8): created as a draft for human review.
      row.ai_drafted = true;
      row.ai_model = ai.model || null;
      row.ai_confidence = ai.confidence ?? null;
    }
    const created = await repo.create({ client, brand, row });
    // ai_* columns aren't in STYLED_COLS; set them directly when present.
    if (ai) {
      await repo.setStatus({
        client,
        brand,
        id: created.styled_id,
        status: "draft",
        fields: {
          ai_drafted: true,
          ai_model: ai.model || null,
          ai_confidence: ai.confidence ?? null,
          ai_drafted_at: new Date(),
          ai_drafted_by: user.user_id,
        },
      });
    }
    await A(
      brand,
      user.user_id,
      "catalogue.styled.create",
      created.styled_id,
      { styled_code, base_product_id: input.base_product_id, ai: !!ai },
      request_id,
    );
    events.emit("styled.created", { brand, id: created.styled_id });
    return created;
  });
}

async function update({ brand, user, request_id, id, patch }) {
  const before = await repo.getById({ brand, id });
  if (!before) throw new NotFoundError("Styled product");

  // Re-pointing the base product is sensitive: the styled product's variants,
  // its base_variant_id, and stock pulls are all tied to the base. Validate the
  // new base, and only allow the change while the styled product is a draft
  // (mirrors publish()'s gating) so a live product's links can't be orphaned.
  if (
    patch.base_product_id !== undefined &&
    patch.base_product_id !== before.base_product_id
  ) {
    if (before.status !== "draft") {
      throw new AppError(
        "BASE_LOCKED",
        "The base product can only be changed while the styled product is a draft. Unpublish it to a draft first.",
        409,
      );
    }
    const base = await repo.baseProduct({
      brand,
      base_product_id: patch.base_product_id,
    });
    if (!base || base.is_deleted) {
      throw new AppError("INVALID_BASE", "Base product not found", 422);
    }
    // The existing base_variant_id points at the OLD base — clear it unless the
    // caller supplies a new one, so it can't dangle against the new base.
    if (patch.base_variant_id === undefined) patch.base_variant_id = null;
  }

  const updated = await repo.update({ brand, id, patch });
  await A(
    brand,
    user.user_id,
    "catalogue.styled.update",
    id,
    updated,
    request_id,
    before,
  );
  events.emit("styled.updated", { brand, id });
  return updated;
}

async function publish({ brand, user, request_id, id }) {
  const before = await repo.getById({ brand, id });
  if (!before) throw new NotFoundError("Styled product");
  if (before.status === "live") return before;
  // "Never a style without a base." The styled product carries its seed base,
  // and every sellable variant carries its own base — so a product can only go
  // live once it has at least one live variant to sell. This is the publish-time
  // guarantee that replaces a styled-level-only base requirement.
  const variants = await variantsRepo.listVariants({ brand, styled_id: id });
  const sellable = variants.filter((v) => v.is_active);
  if (sellable.length === 0) {
    throw new AppError(
      "STYLED_NO_VARIANTS",
      "Add at least one active variant before publishing",
      422,
      {
        user_message:
          "Add at least one colour & size (a sellable variant) before going live. Each variant draws from its own base product.",
      },
    );
  }
  const updated = await repo.setStatus({
    brand,
    id,
    status: "live",
    fields: {
      is_visible_storefront: true,
      published_by: user.user_id,
      published_at: new Date(),
    },
  });
  await A(
    brand,
    user.user_id,
    "catalogue.styled.publish",
    id,
    { status: "live" },
    request_id,
    { status: before.status },
  );
  events.emit("styled.published", { brand, id });
  return updated;
}

/**
 * "Show on website" switch for a LIVE styled product.
 *
 * Status (draft → live → archived) answers "may we sell this?"; the
 * `is_visible_storefront` flag answers "do we show it on the public website?".
 * They are independent for a live product: live + visible=false is the
 * "sold but not on the website" state. Staff surfaces (Quick Sale, orders,
 * quotes, Change Order, WhatsApp/DM order links, Stock, Praxis) key off status
 * only, so they keep selling it; every public storefront read additionally
 * requires the flag (see storefront.repo / cart.service), so the site behaves
 * as if the product doesn't exist.
 *
 * Only a live product can be toggled: a draft/archived one is not sold at all,
 * and publish() is the only path that puts a product on the site. Unpublish →
 * draft still forces the flag off, and publish() sets it back on.
 */
async function setWebsiteVisibility({ brand, user, request_id, id, visible }) {
  const before = await repo.getById({ brand, id });
  if (!before) throw new NotFoundError("Styled product");
  if (before.status !== "live") {
    throw new AppError(
      "STYLED_NOT_LIVE",
      "Only a live styled product can be shown or hidden on the website",
      409,
      {
        user_message:
          "Only live products can be shown or hidden on the website. Publish it first.",
      },
    );
  }
  // Idempotent: flipping to the state it's already in is a no-op (no audit
  // noise, no needless event).
  if (before.is_visible_storefront === visible) return before;
  const updated = await repo.setWebsiteVisibility({ brand, id, visible });
  if (!updated) throw new NotFoundError("Styled product");
  await A(
    brand,
    user.user_id,
    visible
      ? "catalogue.styled.show_on_website"
      : "catalogue.styled.hide_from_website",
    id,
    { is_visible_storefront: visible },
    request_id,
    { is_visible_storefront: before.is_visible_storefront },
  );
  events.emit("styled.website_visibility_changed", { brand, id, visible });
  return updated;
}

async function unpublish({ brand, user, request_id, id, archive }) {
  const before = await repo.getById({ brand, id });
  if (!before) throw new NotFoundError("Styled product");
  const status = archive ? "archived" : "draft";
  const updated = await repo.setStatus({
    brand,
    id,
    status,
    fields: { is_visible_storefront: false },
  });
  await A(
    brand,
    user.user_id,
    archive ? "catalogue.styled.archive" : "catalogue.styled.unpublish",
    id,
    { status },
    request_id,
    { status: before.status },
  );
  events.emit("styled.unpublished", { brand, id });
  return updated;
}

/** Delete an ENTIRE styled product → Trash (15-day purge). Its colours and
 *  variants are soft-deleted in the SAME transaction, so they share one
 *  deleted_at and a later restore brings the whole product back intact. */
async function remove({ brand, user, request_id, id }) {
  return transaction(async (client) => {
    const ok = await repo.softDelete({ client, brand, id });
    if (!ok) throw new NotFoundError("Styled product");
    await variantsRepo.softDeleteVariantsForStyled({
      client,
      brand,
      styled_id: id,
      user_id: user.user_id,
    });
    await variantsRepo.softDeleteColoursForStyled({
      client,
      brand,
      styled_id: id,
      user_id: user.user_id,
    });
    await A(
      brand,
      user.user_id,
      "catalogue.styled.delete",
      id,
      { trashed: true },
      request_id,
    );
    events.emit("styled.deleted", { brand, id });
  });
}

// ── Trash + Restore ──────────────────────────────────────
function listTrash({ brand, page, page_size }) {
  const offset = (page - 1) * page_size;
  return repo.listTrashed({ brand, page, page_size, offset });
}

const restoreSuffix = () => Date.now().toString(36).slice(-4);

async function restore({ brand, user, request_id, id }) {
  return transaction(async (client) => {
    const trashed = await repo.getTrashedById({ client, brand, id });
    if (!trashed) throw new NotFoundError("Styled product");
    let slug = null;
    let styled_code = null;
    let renamed = false;
    if (await repo.styledSlugTaken({ client, brand, slug: trashed.slug })) {
      slug = `${trashed.slug}-restored-${restoreSuffix()}`;
      renamed = true;
    }
    if (
      await repo.styledCodeTaken({ client, brand, code: trashed.styled_code })
    ) {
      styled_code = `${trashed.styled_code}-R${restoreSuffix()}`;
      renamed = true;
    }
    const s = await repo.restore({ client, brand, id, slug, styled_code });
    // Bring back the colours + variants that were trashed in the same breath as
    // the product (matched by the shared deleted_at), so a restore is whole.
    await variantsRepo.restoreColoursDeletedAt({
      client,
      brand,
      styled_id: id,
      deleted_at: trashed.deleted_at,
    });
    await variantsRepo.restoreVariantsDeletedAt({
      client,
      brand,
      styled_id: id,
      deleted_at: trashed.deleted_at,
    });
    await A(
      brand,
      user.user_id,
      "catalogue.styled.restore",
      id,
      { renamed, slug: s.slug, styled_code: s.styled_code },
      request_id,
      { status: trashed.status },
    );
    events.emit("styled.updated", { brand, id });
    return { ...s, renamed };
  });
}

// ── Stylist Studio: production DNA + default materials (BOM) ──
async function getProduction({ brand, id }) {
  const s = await repo.getById({ brand, id });
  if (!s) throw new NotFoundError("Styled product");
  const bom = await repo.listBom({ brand, styled_id: id });
  return {
    styled_id: s.styled_id,
    default_service_type_id: s.default_service_type_id ?? null,
    default_recipe_id: s.default_recipe_id ?? null,
    standard_turnaround_days: s.standard_turnaround_days ?? null,
    sop_steps: s.sop_steps ?? [],
    bom,
  };
}
async function saveProduction({ brand, user, request_id, id, patch }) {
  const before = await repo.getById({ brand, id });
  if (!before) throw new NotFoundError("Styled product");
  const row = await repo.setProduction({ brand, id, patch });
  await A(
    brand,
    user ? user.user_id : null,
    "catalogue.styled.production",
    id,
    patch,
    request_id,
  );
  return row;
}
async function addBomItem({ brand, user, request_id, id, item }) {
  const before = await repo.getById({ brand, id });
  if (!before) throw new NotFoundError("Styled product");
  await repo.addBom({ brand, styled_id: id, item });
  await A(
    brand,
    user ? user.user_id : null,
    "catalogue.styled.bom.add",
    id,
    { kind: item.kind },
    request_id,
  );
  return repo.listBom({ brand, styled_id: id });
}
async function removeBomItem({ brand, user, request_id, id, bom_id }) {
  const ok = await repo.deleteBom({ brand, styled_id: id, bom_id });
  if (!ok) throw new NotFoundError("BOM item");
  await A(
    brand,
    user ? user.user_id : null,
    "catalogue.styled.bom.remove",
    id,
    { bom_id },
    request_id,
  );
  return repo.listBom({ brand, styled_id: id });
}

module.exports = {
  availabilityState,
  enrich,
  list,
  getById,
  create,
  update,
  publish,
  setWebsiteVisibility,
  unpublish,
  remove,
  listTrash,
  restore,
  getProduction,
  saveProduction,
  addBomItem,
  removeBomItem,
};
