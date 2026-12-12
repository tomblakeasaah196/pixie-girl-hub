/**
 * Top-level route mounting.
 *
 * URL convention:
 *   /api/v1/<module>/...
 *
 * Brand context is resolved from the X-Brand-Context header (preferred)
 * or path prefix. CEO-level cross-brand views live under /api/v1/group/*.
 *
 * Public/storefront endpoints (no auth) live under /api/public/*.
 * Webhook receivers live under /api/webhooks/*.
 */

"use strict";

const express = require("express");
const path = require("path");

const { config } = require("../config/env");
const { authMiddleware } = require("../middleware/auth");
const { brandContextMiddleware } = require("../middleware/brand-context");
const { idempotencyMiddleware } = require("../middleware/idempotency");
const {
  hostBrandResolverMiddleware,
} = require("../middleware/host-brand-resolver");
const { publicWriteLimiter } = require("../middleware");

// Auth & user-management
const authRouter = require("../shared/hr_payroll/auth.routes");

// Module routers — each exports an Express Router
const crmRouter = require("../modules/crm/crm.routes");
const catalogueRouter = require("../modules/catalogue/catalogue.routes");
const salesRouter = require("../modules/sales/sales.routes");
const posRouter = require("../modules/pos/pos.routes");
const storefrontRouter = require("../modules/storefront/storefront.routes");
const invoicingRouter = require("../modules/invoicing/invoicing.routes");
const accountingRouter = require("../modules/accounting/accounting.routes");
const expensesRouter = require("../modules/expenses/expenses.routes");
const purchasingRouter = require("../modules/purchasing/purchasing.routes");
const stockRouter = require("../modules/stock/stock.routes");
const logisticsRouter = require("../modules/logistics/logistics.routes");
const hrPayrollRouter = require("../shared/hr_payroll/hr.routes");
const hrOpsRouter = require("../shared/hr_payroll/hr_ops.routes");
// Payroll Pass-2 router (payroll-runs, payslips, commissions, bonuses). Also
// mounted under /hr — was previously defined but never wired, so every
// /hr/payroll-runs, /hr/payslips, /hr/commissions and /hr/bonuses call 404'd.
const payrollRouter = require("../shared/hr_payroll/payroll.routes");
const rewardsRouter = require("../shared/hr_payroll/rewards.routes");
const attendanceRouter = require("../shared/attendance/attendance.routes");
const contactsRouter = require("../shared/contacts/contacts.routes");
const documentsRouter = require("../shared/documents/documents.routes");
const socialMediaRouter = require("../modules/social_media/social.routes");
const emailCampaignsRouter = require("../modules/email_campaigns/email-campaigns.routes");
const smartcommRouter = require("../modules/smartcomm/smartcomm.routes");
const calendarRouter = require("../shared/calendar/calendar.routes");
const tasksRouter = require("../shared/tasks/tasks.routes");
const goalsRouter = require("../shared/goals/goals.routes");
const notesRouter = require("../shared/goals/notes.routes");
const dashboardsRouter = require("../modules/dashboards/dashboards.routes");
// Kaizen — JBS Praxis maintenance/ops console. Self-authenticating (its own
// operator identity + JWT); mounted outside the brand-scoped `api` router.
const { mountKaizen } = require("../modules/kaizen/kaizen.routes");
const businessSetupRouter = require("../modules/business_setup/business-setup.routes");
const platformSettingsRouter = require("../modules/platform_settings/platform-settings.routes");
const settingsRouter = require("../modules/settings/settings.routes");
const brandingPublicRouter = require("../modules/platform_settings/branding.public.routes");
const brandPublicRouter = require("../modules/business_setup/brand.public.routes");
const {
  welcomeRouter: geoPublicRouter,
  geoRouter,
} = require("../modules/platform_settings/geo.public.routes");
const manifestPublicRouter = require("../modules/platform_settings/manifest.public.routes");
const configPublicRouter = require("../modules/platform_settings/config.public.routes");
const salesCampaignsRouter = require("../modules/sales_campaigns/campaigns.routes");
const landingStudioRouter = require("../modules/landing_studio/landing.routes");
const retentionRouter = require("../modules/retention/retention.routes");
const productionRouter = require("../modules/production/production.routes");
const serviceJobsRouter = require("../modules/service_jobs/service-jobs.routes");
const customerAssetsRouter = require("../modules/customer_assets/customer-assets.routes");
const pricingRouter = require("../modules/pricing/pricing.routes");
const factoryAccountRouter = require("../modules/factory_account/factory-account.routes");
const factoryI18nRouter = require("../modules/factory_i18n/factory-i18n.routes");
const stylistRouter = require("../modules/stylist_programme/stylist.routes");
const stylistPortalRouter = require("../modules/stylist_programme/stylist.portal.routes");
const orgWorkflowRouter = require("../shared/org_workflow/org.routes");
const storefrontStudioRouter = require("../modules/storefront_studio/studio.routes");
const intercompanyRouter = require("../modules/intercompany/intercompany.routes");
const praxisRouter = require("../modules/praxis_ai/praxis.routes");
const cosRouter = require("../modules/chief_of_staff/cos.routes");
const aiInsightsRouter = require("../modules/ai_insights/insights.routes");
const aiGovernanceRouter = require("../modules/ai_governance/governance.routes");
const retailPartnersRouter = require("../modules/retail_partners/partners.routes");
const cashRequestRouter = require("../modules/cash_request/cash-request.routes");
const auditRouter = require("../shared/audit/audit.routes");
const accessRouter = require("../shared/access/access.routes");
const iamRouter = require("../shared/iam/iam.routes");
const notificationsRouter = require("../shared/notifications/notifications.routes");
const pushRouter = require("../shared/push/push.routes");
const searchRouter = require("../modules/search/search.routes");

const {
  cartRouter,
  wishlistRouter,
} = require("../modules/storefront/cart.routes");

const {
  adminRouter: staffInvitationsAdminRouter,
  publicRouter: staffInvitationsPublicRouter,
} = require("../shared/hr_payroll/invitations.routes");

const {
  adminRouter: walkinAdminRouter,
  publicRouter: walkinPublicRouter,
} = require("../modules/storefront/walkin.routes");

// Recruitment (HR & Staff → Recruitment): AI-drafted JD + offer letter, no-login
// candidate offer packet + e-sign, contract-on-sign, provision & email creds.
const {
  adminRouter: recruitmentAdminRouter,
  publicRouter: recruitmentPublicRouter,
} = require("../modules/recruitment/recruitment.routes");

// Careers (public, host-resolved brand): the storefront Careers page + no-login
// job application form. Feeds the same HR & Staff → Vacancies pipeline.
const careersPublicRouter = require("../modules/recruitment/recruitment.careers.public.routes");

// Customer onboarding (Online QR welcome form)
const {
  adminRouter: onboardingAdminRouter,
  publicRouter: onboardingPublicRouter,
} = require("../modules/customer_onboarding/customer-onboarding.routes");

// Order-link public checkout — resolves a short `/o/<slug>` link to its
// checkout context (items + contact + address pre-fill) for the page.
const orderLinkPublicRouter = require("../modules/smartcomm/smartcomm.order-links.public.routes");

// Service Catalogue (revamps, custom styles, repairs etc.)
const serviceCatalogueRouter = require("../modules/service_catalogue/service-catalogue.routes");

// Messaging Accounts (PR 6) — admin surface for inbound routing rows
const messagingAccountsRouter = require("../modules/messaging_accounts/messaging-accounts.routes");

// Apify Settings — encrypted key for the Social Studio public metrics scraper
const apifySettingsRouter = require("../modules/apify_settings/apify-settings.routes");
// Geoapify Settings — encrypted key for HR clock-in reverse geocoding + maps
const geoapifySettingsRouter = require("../modules/geoapify_settings/geoapify-settings.routes");
const brandTrackingRouter = require("../modules/brand_tracking/tracking.routes");
const publicBrandTrackingRouter = require("../modules/brand_tracking/tracking.public.routes");
// Social platform registry — extensible list of scrapeable networks
const socialPlatformsRouter = require("../modules/social_platforms/social-platforms.routes");

// WhatsApp approved templates + per-category send-cost rates
const whatsappTemplatesRouter = require("../modules/whatsapp_templates/whatsapp-templates.routes");

// WhatsApp inbound voice calls (Cloud API Calling — answered in-browser)
const callsRouter = require("../modules/calls/calls.routes");

// Outbound Channel Policy (cost discipline — PR 2)
const outboundPolicyRouter = require("../modules/outbound_policy/outbound-policy.routes");

// Communications Studio — CEO-editable automated-message control plane
const commsStudioRouter = require("../modules/comms_studio/comms-studio.routes");

// Help Center (DB-driven guides + FAQs — PR 2)
const helpCenterRouter = require("../modules/help_center/help-center.routes");

// Public (storefront-facing, no auth)
const publicCatalogueRouter = require("../modules/storefront/public.routes");
const publicServicesRouter = require("../modules/service_catalogue/service-catalogue.public.routes");
const publicTrackingRouter = require("../modules/logistics/tracking.routes");
const publicInvoiceRouter = require("../modules/invoicing/invoice-public.routes");
const publicOrderTimelineRouter = require("../modules/sales/order-timeline.routes");
const publicPayLinkRouter = require("../modules/sales/payment-link.public.routes");
const publicQuotationPayRouter = require("../modules/sales/quotation-pay.public.routes");
const publicOrderFormRouter = require("../modules/storefront/order-form.routes");
const publicInstallHubRouter = require("../modules/storefront/install-hub.routes");
const publicStorefrontGeoRouter = require("../modules/storefront/geo.routes");
const publicStorefrontCartRouter = require("../modules/storefront/cart.public.routes");
const publicStorefrontCheckoutRouter = require("../modules/storefront/checkout.public.routes");
const publicStorefrontReviewsRouter = require("../modules/storefront/reviews.public.routes");
const publicStorefrontSitemapRouter = require("../modules/storefront/sitemap.routes");
const customerAuthRouter = require("../modules/customer_auth/customer-auth.routes");
const {
  customerAuthOptional,
} = require("../middleware/customer-auth");
const publicAnalyticsRouter = require("../modules/storefront/analytics.public.routes");
const publicStylistVerifyRouter = require("../modules/stylist_programme/verify.routes");
const publicStylistProgrammeRouter = require("../modules/stylist_programme/stylist.public.routes");
const publicReferralRouter = require("../modules/retention/referral.routes");
const publicHairQuizRouter = require("../modules/retention/hair-quiz.routes");
const publicShadeFinderRouter = require("../modules/shade_finder/shade-finder.routes");
const publicCampaignRouter = require("../modules/sales_campaigns/campaigns.public.routes");
const publicLandingRouter = require("../modules/landing_studio/landing.public.routes");
const publicSignRouter = require("../shared/documents/documents.esign.public.routes");
const publicNewsletterRouter = require("../modules/email_campaigns/newsletter.routes");
const publicEmailTrackingRouter = require("../modules/email_campaigns/tracking.routes");

// Webhooks
const webhooksRouter = require("../modules/business_setup/webhooks.routes");

function mountRoutes(app) {
  // ── Health & system ────────────────────────────────────
  app.get("/health", async (req, res) => {
    // Default: cheap liveness probe for the load balancer.
    if (!req.query.deep) {
      return res.json({ ok: true, ts: new Date().toISOString() });
    }
    // ?deep=1: shallow db + redis booleans (no secrets, no internals leaked).
    let db = false;
    let redis = false;
    try {
      const { query } = require("../config/database");
      await query("SELECT 1");
      db = true;
    } catch {
      /* db down */
    }
    try {
      const { getClient } = require("../config/redis");
      redis = (await getClient().ping()) === "PONG";
    } catch {
      /* redis down */
    }
    const ok = db && redis;
    res.status(ok ? 200 : 503).json({ ok, db, redis, ts: new Date().toISOString() });
  });
  app.get("/version", (_req, res) =>
    res.json({
      version: require("../../package.json").version,
      node: process.version,
    }),
  );

  // Storefront sitemap.xml — brand resolved from the host. nginx routes
  // `location = /sitemap.xml` on each brand domain to the backend.
  app.use(
    "/sitemap.xml",
    hostBrandResolverMiddleware,
    publicStorefrontSitemapRouter,
  );

  // ── Public endpoints (no auth) ─────────────────────────
  const publicRouter = express.Router();
  publicRouter.use("/catalogue", publicCatalogueRouter);
  publicRouter.use("/services", publicServicesRouter);
  publicRouter.use("/tracking", publicTrackingRouter);
  publicRouter.use("/invoices", publicInvoiceRouter);
  publicRouter.use("/receipts", publicInvoiceRouter.receiptRouter);
  publicRouter.use("/order-timeline", publicOrderTimelineRouter);
  // Public WRITE endpoints (H-10): stricter per-IP throttle to blunt abuse on
  // unauthenticated record-creating routes.
  publicRouter.use("/order-form", publicWriteLimiter, publicOrderFormRouter);
  publicRouter.use("/install-hub", publicInstallHubRouter);
  // Storefront geo: currency/FX + geofenced delivery quote (the website calls
  // these to localise prices and resolve the delivery fee from the address).
  publicRouter.use("/storefront", publicStorefrontGeoRouter);
  // Storefront catalogue under the SAME /storefront prefix the website calls
  // (products/shades/collections/bundles/content). Geo's paths above don't
  // overlap, so both routers coexist. Legacy /catalogue mount kept below.
  publicRouter.use("/storefront", publicCatalogueRouter);
  // Customer accounts (register/login/refresh/logout/me/orders).
  publicRouter.use("/auth", publicWriteLimiter, customerAuthRouter);
  // Persistent guest cart (shared.carts) — public writes throttled per IP.
  // customerAuthOptional resolves a logged-in shopper to their contact cart;
  // guests fall through to the sf_cart cookie.
  // NOTE: no publicWriteLimiter here — a normal shopper makes many cart writes
  // (add/update/remove/quote) and checkout retries, so the per-IP write throttle
  // was 429-ing legitimate shopping. Rate limiting stays on /auth (login) only.
  publicRouter.use(
    "/storefront/cart",
    customerAuthOptional,
    publicStorefrontCartRouter,
  );
  // Storefront checkout (creates a sales_order via createOrder → outbox).
  publicRouter.use(
    "/storefront/checkout",
    customerAuthOptional,
    publicStorefrontCheckoutRouter,
  );
  // Storefront product reviews (GET approved + POST by a signed-in customer).
  // customerAuthOptional resolves req.customer for the POST guard; GET is open.
  publicRouter.use(
    "/storefront",
    customerAuthOptional,
    publicStorefrontReviewsRouter,
  );
  // Storefront analytics ingestion at the canonical /api/public/analytics path.
  publicRouter.use("/analytics", publicWriteLimiter, publicAnalyticsRouter);
  publicRouter.use("/stylist-verify", publicStylistVerifyRouter);
  // Stylist programme public surface (§6.26): questionnaire + application
  // intake, certified-partner directory, tokenised customer reviews, referral
  // redirect. The write limiter blunts application/review spam.
  publicRouter.use(
    "/stylist-programme",
    publicWriteLimiter,
    publicStylistProgrammeRouter,
  );
  publicRouter.use("/referral", publicWriteLimiter, publicReferralRouter);
  publicRouter.use("/hair-quiz", publicWriteLimiter, publicHairQuizRouter);
  // Praxis Shade Finder — photo → shade + product recommendations.
  // NOTE: no publicWriteLimiter here (same reasoning as /storefront/cart) —
  // a conversational session posts many small turns and would trip the
  // 20-per-window throttle. The module enforces its own per-device 10/day
  // photo quota, an IP-ceiling backstop, and a chat-turn daily cap in Redis.
  publicRouter.use("/shade-finder", publicShadeFinderRouter);
  // Public sales landing — host → brand resolver runs first so the
  // /sale/:slug controller knows which brand to load when served from a
  // brand's sales subdomain (business_config.sales_subdomain).
  publicRouter.use("/sale", hostBrandResolverMiddleware, publicCampaignRouter);
  // Brand-level "no active sale" landing config (Landing Studio output).
  publicRouter.use("/landing", hostBrandResolverMiddleware, publicLandingRouter);
  // Pixel boot config (Meta Pixel id per surface) — Storefront Studio → Tracking & Ads.
  publicRouter.use(
    "/tracking-config",
    hostBrandResolverMiddleware,
    publicBrandTrackingRouter,
  );
  publicRouter.use("/sign", publicWriteLimiter, publicSignRouter);
  publicRouter.use("/newsletter", publicWriteLimiter, publicNewsletterRouter);
  publicRouter.use(
    "/staff-invite",
    publicWriteLimiter,
    staffInvitationsPublicRouter,
  );
  publicRouter.use("/walk-in", publicWriteLimiter, walkinPublicRouter);
  // Candidate offer packet — the emailed link opens this (no auth). GET reads the
  // JD + offer letter; POST /:token/sign captures the e-signature.
  publicRouter.use("/offer", publicWriteLimiter, recruitmentPublicRouter);
  // Public Careers page + no-login job application form. Brand comes from the
  // host (the storefront domain); the apply route is write-limited + captcha/
  // honeypot guarded in the service.
  publicRouter.use("/careers", hostBrandResolverMiddleware, careersPublicRouter);
  // Customer Onboarding form — public, token-protected. The token
  // itself is sufficient auth; the per-IP write limiter blunts abuse.
  publicRouter.use("/onboarding", publicWriteLimiter, onboardingPublicRouter);
  // Order-link checkout — the `/o/<slug>` page GETs its prefill context and
  // POSTs live cart activity. Write-limited (the activity POST).
  publicRouter.use("/order-link", publicWriteLimiter, orderLinkPublicRouter);
  publicRouter.use("/pay", publicWriteLimiter, publicPayLinkRouter);
  // Quotation pay-link — the `/quote/<token>` page. Paying it converts the
  // quote into an order at webhook confirmation (000090).
  publicRouter.use("/quote", publicWriteLimiter, publicQuotationPayRouter);
  publicRouter.use("/email", publicEmailTrackingRouter);
  // Unauthenticated branding feed — the login page calls this before
  // a token exists so the shell can theme itself.
  publicRouter.use("/branding", brandingPublicRouter);
  // Per-brand public identity (name, domains, support mailbox) straight
  // from business_config — the public apps read this instead of
  // hardcoding brand domains anywhere.
  publicRouter.use("/brand", brandPublicRouter);
  // Runtime client config (Google Maps key for the public address forms).
  // Lets the key be set on the server without rebuilding the admin bundle.
  publicRouter.use("/config", configPublicRouter);
  // Per-IP login greeting ("Welcome from Africa"). Not cached.
  publicRouter.use("/geo-welcome", geoPublicRouter);
  // Storefront SSR currency detection — GET /api/public/geo/currency
  publicRouter.use("/geo", geoRouter);
  // Dynamic PWA manifest (live product name + icons).
  publicRouter.use("/manifest.webmanifest", manifestPublicRouter);
  app.use("/api/public", publicRouter);

  // ── Public document links — the customer-facing invoice/receipt PDFs ──
  // Canonical: /api/public/documents/{invoice|receipt}/<uuid> — inside the
  // /api prefix every vhost in this repo proxies to Node (the rest of the
  // host is nginx/SPA, so a bare /<uuid> would show a customer a login page).
  publicRouter.use("/documents", publicInvoiceRouter.documentRouter);

  // Short aliases /i/<uuid> and /r/<uuid> for Node-served hosts (Docker,
  // local, or a vhost that proxies root paths). Mounted at the ROOT, before
  // the SPA fallback in server.js.
  app.use(publicInvoiceRouter.shortDocumentRouter);

  // Public branding assets (logos, login background) — served only from
  // the storage root's `branding/` subfolder so private media (documents,
  // product files) is never exposed. Cached for a day.
  app.use(
    "/media/branding",
    express.static(path.join(config.STORAGE_LOCAL_ROOT, "branding"), {
      maxAge: "1d",
      index: false,
    }),
  );

  // ── Webhooks (signed payloads; auth via signature, not JWT) ──
  app.use("/api/webhooks", webhooksRouter);

  // ── Auth (issues JWTs; no auth required to call) ───────
  app.use("/api/v1/auth", authRouter);

  // ── Stylist portal (separate JWT class; self-authenticating) ──
  app.use("/api/v1/stylist-portal", stylistPortalRouter);

  // ── Kaizen ops console (separate operator identity; self-authenticating) ──
  mountKaizen(app);

  // ── Protected API surface ──────────────────────────────
  // All routes below require an authenticated user and a brand context.
  // Declarative registry: one row per module, mounted by the loop below.
  // The guard rejects an accidental duplicate mount at boot — two routers
  // may share a path only when listed together as [path, [routerA, routerB]]
  // (e.g. /hr, where ops and payroll are deliberately split).
  const api = express.Router();
  api.use(authMiddleware);
  api.use(brandContextMiddleware);
  // Header-gated: a no-op unless a request carries `Idempotency-Key` (only the
  // CoS plan executor does), so a retried/duplicated write replays instead of
  // creating a twin. Keyed after auth+brand so it scopes by user.
  api.use(idempotencyMiddleware);

  const PROTECTED_MOUNTS = [
    ["/crm", crmRouter],
    ["/catalogue", catalogueRouter],
    ["/sales", salesRouter],
    ["/pos", posRouter],
    ["/storefront", storefrontRouter],
    ["/invoicing", invoicingRouter],
    ["/accounting", accountingRouter],
    ["/expenses", expensesRouter],
    ["/purchasing", purchasingRouter],
    ["/stock", stockRouter],
    ["/logistics", logisticsRouter],
    ["/hr", [hrOpsRouter, hrPayrollRouter, payrollRouter, rewardsRouter]],
    ["/staff-invitations", staffInvitationsAdminRouter],
    ["/recruitment", recruitmentAdminRouter],
    ["/walk-in", walkinAdminRouter],
    ["/attendance", attendanceRouter],
    ["/contacts", contactsRouter],
    ["/documents", documentsRouter],
    ["/social", socialMediaRouter],
    ["/email-campaigns", emailCampaignsRouter],
    ["/smartcomm", smartcommRouter],
    ["/customer-onboarding", onboardingAdminRouter],
    ["/service-catalogue", serviceCatalogueRouter],
    ["/messaging-accounts", messagingAccountsRouter],
    ["/apify-settings", apifySettingsRouter],
    ["/geoapify-settings", geoapifySettingsRouter],
    ["/brand-tracking", brandTrackingRouter],
    ["/social-platforms", socialPlatformsRouter],
    ["/whatsapp-templates", whatsappTemplatesRouter],
    ["/calls", callsRouter],
    ["/outbound-policy", outboundPolicyRouter],
    ["/comms-studio", commsStudioRouter],
    ["/help", helpCenterRouter],
    ["/calendar", calendarRouter],
    ["/tasks", tasksRouter],
    ["/goals", goalsRouter],
    ["/notes", notesRouter],
    ["/dashboards", dashboardsRouter],
    ["/business-setup", businessSetupRouter],
    ["/settings", settingsRouter],
    ["/platform-settings", platformSettingsRouter],
    ["/sales-campaigns", salesCampaignsRouter],
    ["/landing-studio", landingStudioRouter],
    ["/retention", retentionRouter],
    ["/production", productionRouter],
    ["/service-jobs", serviceJobsRouter],
    ["/customer-assets", customerAssetsRouter],
    ["/pricing", pricingRouter],
    ["/factory-accounts", factoryAccountRouter],
    ["/factory-i18n", factoryI18nRouter],
    ["/stylists", stylistRouter],
    ["/org", orgWorkflowRouter],
    ["/storefront-studio", storefrontStudioRouter],
    ["/intercompany", intercompanyRouter],
    ["/praxis", praxisRouter],
    ["/cos", cosRouter],
    ["/insights", aiInsightsRouter],
    ["/ai-governance", aiGovernanceRouter],
    ["/retail-partners", retailPartnersRouter],
    ["/cash-request", cashRequestRouter],
    ["/audit", auditRouter],
    ["/access", accessRouter],
    ["/iam", iamRouter],
    ["/notifications", notificationsRouter],
    ["/push", pushRouter],
    ["/search", searchRouter],
    ["/cart", cartRouter],
    ["/wishlist", wishlistRouter],
  ];

  const seen = new Set();
  for (const [path, routers] of PROTECTED_MOUNTS) {
    if (seen.has(path)) {
      // Fail fast at boot: a duplicate row is almost always a bad merge that
      // would silently shadow one module's routes with another's.
      throw new Error(`duplicate protected mount: ${path}`);
    }
    seen.add(path);
    for (const r of Array.isArray(routers) ? routers : [routers]) {
      api.use(path, r);
    }
  }

  app.use("/api/v1", api);
}

module.exports = { mountRoutes };
