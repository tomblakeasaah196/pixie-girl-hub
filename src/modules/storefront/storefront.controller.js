/**
 * E-Commerce Storefront & Channel Sync (V2.2 §6.4) — HTTP controller.
 * All endpoints are public; brand resolves from the X-Brand-Context header
 * or ?brand (default pixiegirl).
 */

"use strict";

const service = require("./storefront.service");
const aiSearchService = require("./ai-search.service");
const { parseIdList } = require("./id-list");

const { VALID_BRANDS } = require("../../config/brands");
function brandHint(req) {
  // Authenticated requests carry req.brand (brand-context middleware);
  // public requests pass it via the X-Brand-Context header or ?brand.
  const h = req.brand || req.headers["x-brand-context"] || req.query.brand;
  return VALID_BRANDS.has(h) ? h : "pixiegirl";
}

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || "unknown";
}

// ── Catalogue ──────────────────────────────────────────────
async function listProducts(req, res) {
  res.json(
    await service.listProducts({
      brand: brandHint(req),
      filters: {
        category_slug: req.query.category,
        collection_slug: req.query.collection,
        bundle_code: req.query.bundle,
        shade_slug: req.query.shade,
        q: req.query.q,
        // ?ids=a,b,c — a hand-picked set, returned in the order given (the
        // home carousel's Studio-curated "featured products").
        ids: parseIdList(req.query.ids),
      },
      page: parseInt(req.query.page || "1", 10),
      page_size: Math.min(parseInt(req.query.page_size || "24", 10), 60),
    }),
  );
}

// "Ask Praxis" natural-language search — plain keywords or a real-life ask.
async function aiSearch(req, res) {
  res.json({
    data: await aiSearchService.search({
      brand: brandHint(req),
      device_id: req.headers["x-device-id"],
      ip: clientIp(req),
      query: req.body.query,
      history: req.body.history,
    }),
  });
}

async function getProduct(req, res) {
  res.json({
    data: await service.getProduct({
      brand: brandHint(req),
      slug: req.params.slug,
    }),
  });
}

async function listCategories(req, res) {
  res.json({ data: await service.listCategories({ brand: brandHint(req) }) });
}

async function getCollection(req, res) {
  res.json({
    data: await service.getCollection({
      brand: brandHint(req),
      slug: req.params.slug,
    }),
  });
}

async function listShades(req, res) {
  res.json({ data: await service.listShades({ brand: brandHint(req) }) });
}

async function getShade(req, res) {
  res.json({
    data: await service.getShade({
      brand: brandHint(req),
      slug: req.params.slug,
    }),
  });
}

async function listCollections(req, res) {
  res.json({ data: await service.listCollections({ brand: brandHint(req) }) });
}

async function listBundles(req, res) {
  res.json({ data: await service.listBundles({ brand: brandHint(req) }) });
}

async function getBundle(req, res) {
  res.json({
    data: await service.getBundle({
      brand: brandHint(req),
      slug: req.params.slug,
    }),
  });
}

// ── Care & Accessories (PR 2) — typed public retail catalogue ──
// PXG-only + gated inside the resolver; every other brand gets a clean 404.
async function listCareProducts(req, res) {
  res.json(
    await service.listCareProducts({
      brand: brandHint(req),
      q: req.query.q || null,
      category_id: req.query.category_id || null,
      page: parseInt(req.query.page || "1", 10),
      page_size: Math.min(parseInt(req.query.page_size || "24", 10), 60),
    }),
  );
}

async function getCareProduct(req, res) {
  res.json({
    data: await service.getCareProduct({
      brand: brandHint(req),
      slug: req.params.slug,
    }),
  });
}

async function careEnabled(req, res) {
  res.json({
    data: { enabled: await service.careEnabled({ brand: brandHint(req) }) },
  });
}

// The live site-wide sale for the banner, countdown and card badges.
async function getSale(req, res) {
  res.json({ data: await service.getLiveSale({ brand: brandHint(req) }) });
}

// Published Studio config for the SSR shell (theme tokens, nav, pages, popups).
// Optional ?path narrows to one page. The website hydrates the shell from this.
async function getSite(req, res) {
  res.json({
    data: await service.getSite({
      brand: brandHint(req),
      path: req.query.path || null,
      // Studio preview: a signed token flips this to the draft config.
      previewToken: req.query.preview || req.headers["x-sf-preview"] || null,
    }),
  });
}

async function listContent(req, res) {
  res.json({
    data: await service.listContent({
      brand: brandHint(req),
      type: req.params.type,
    }),
  });
}

async function getContent(req, res) {
  res.json({
    data: await service.getContent({
      brand: brandHint(req),
      type: req.params.type,
      slug: req.params.slug,
    }),
  });
}

// ── Public Order Form ──────────────────────────────────────
async function submitOrderForm(req, res) {
  // Build the storefront return URL from the incoming host so the gateway
  // sends the buyer back to OUR thank-you page after paying (same as the cart
  // checkout). Computed server-side from headers — never trusted from the body
  // (the schema is .strict()), so it can't become an open redirect.
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  const proto = req.headers["x-forwarded-proto"] || "https";
  const return_url_base = host ? `${proto}://${host}/checkout/thank-you` : undefined;
  res.status(201).json({
    data: await service.submitOrderForm({
      brand: brandHint(req),
      input: { ...req.body, return_url_base },
      request_id: req.request_id,
    }),
  });
}

// ── Analytics ──────────────────────────────────────────────
async function startSession(req, res) {
  res.status(201).json({
    data: await service.startSession({
      brand: brandHint(req),
      input: req.body,
      ip: req.ip,
    }),
  });
}

async function recordPageView(req, res) {
  res.status(201).json({
    data: await service.recordPageView({
      brand: brandHint(req),
      input: req.body,
    }),
  });
}

async function recordFunnelEvent(req, res) {
  res.status(201).json({
    data: await service.recordFunnelEvent({
      brand: brandHint(req),
      input: req.body,
    }),
  });
}

// ── Install Hub (public, resolved by tracking token) ───────
async function getInstallHub(req, res) {
  res.json({ data: await service.getInstallHub({ token: req.params.token }) });
}

module.exports = {
  listProducts,
  aiSearch,
  getProduct,
  listCategories,
  getCollection,
  listShades,
  getShade,
  listCollections,
  listBundles,
  getBundle,
  listCareProducts,
  getCareProduct,
  careEnabled,
  getSale,
  getSite,
  listContent,
  getContent,
  submitOrderForm,
  startSession,
  recordPageView,
  recordFunnelEvent,
  getInstallHub,
};
