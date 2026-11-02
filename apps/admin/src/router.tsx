import { lazy, Suspense, type ComponentType } from "react";
import { createBrowserRouter, Navigate } from "react-router-dom";
import { AppShell } from "@/components/shell/AppShell";
import { RequireAuth } from "@/components/auth/RequireAuth";
import { RouteFallback } from "@/components/common/RouteFallback";
// Only the pre-auth entry screens stay in the eager bundle: they ARE the
// first paint. Every page behind the shell is lazy (see below) so the
// startup download is the shell + login, not all 37 modules — critical for
// mobile PWA cold-start time.
import { LoginPage } from "@/pages/LoginPage";
import { ResetPasswordPage } from "@/pages/ResetPasswordPage";
import { SelectEntityPage } from "@/pages/SelectEntityPage";


/**
 * Lazy-import wrapper that survives a redeploy. When a new build ships, the
 * hashed chunk names change and an import() to an old chunk 404s — React
 * Router then surfaces "Failed to fetch dynamically imported module". We retry
 * once after a short delay, then force a single full reload to fetch the fresh
 * index.html + asset graph. A sessionStorage flag prevents a reload loop.
 */
function lazyWithRetry<T extends ComponentType<any>>( // eslint-disable-line @typescript-eslint/no-explicit-any
  factory: () => Promise<{ default: T }>,
) {
  return lazy(async () => {
    const FLAG = "pgh-chunk-reloaded";
    try {
      const mod = await factory();
      sessionStorage.removeItem(FLAG);
      return mod;
    } catch {
      // One quiet retry first — covers a transient network blip.
      try {
        await new Promise((r) => setTimeout(r, 350));
        const mod = await factory();
        sessionStorage.removeItem(FLAG);
        return mod;
      } catch (err) {
        if (!sessionStorage.getItem(FLAG)) {
          sessionStorage.setItem(FLAG, "1");
          window.location.reload();
          return new Promise<{ default: T }>(() => {}); // never resolves; page reloads
        }
        throw err;
      }
    }
  });
}

// A tiny helper for the (many) pages exported as a named symbol.
function lazyNamed<M, K extends keyof M>(loader: () => Promise<M>, name: K) {
  return lazyWithRetry(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    loader().then((m) => ({ default: m[name] as ComponentType<any> })),
  );
}

// In-shell pages (all render inside <AppShell/>, which provides the single
// Suspense boundary — no per-route <Suspense> wrapper needed for these).
const CommandCenter = lazyNamed(
  () => import("@/pages/CommandCenter"),
  "CommandCenter",
);
const ContactsPage = lazyNamed(
  () => import("@/pages/contacts/ContactsPage"),
  "ContactsPage",
);
const ContactProfilePage = lazyNamed(
  () => import("@/pages/contacts/ContactProfilePage"),
  "ContactProfilePage",
);
const EmployeeOnboardingPage = lazyNamed(
  () => import("@/pages/contacts/EmployeeOnboardingPage"),
  "EmployeeOnboardingPage",
);
const MilestonesPage = lazyNamed(
  () => import("@/pages/contacts/MilestonesPage"),
  "MilestonesPage",
);
const ContactTagsPage = lazyNamed(
  () => import("@/pages/ContactTagsPage"),
  "ContactTagsPage",
);
const CrmPage = lazyNamed(() => import("@/pages/crm/CrmPage"), "CrmPage");
const ClientProfilePage = lazyNamed(
  () => import("@/pages/crm/clients/ClientProfilePage"),
  "ClientProfilePage",
);
const SalesPage = lazyNamed(
  () => import("@/pages/sales/SalesPage"),
  "SalesPage",
);
const OrderDetailPage = lazyNamed(
  () => import("@/pages/sales/OrderDetailPage"),
  "OrderDetailPage",
);
const DashboardPage = lazyNamed(
  () => import("@/pages/dashboard/DashboardPage"),
  "DashboardPage",
);
const DealDetailPage = lazyNamed(
  () => import("@/pages/crm/deals/DealDetailPage"),
  "DealDetailPage",
);
const CataloguePage = lazyNamed(
  () => import("@/pages/catalogue/CataloguePage"),
  "CataloguePage",
);
const BaseProductPage = lazyNamed(
  () => import("@/pages/catalogue/BaseProductPage"),
  "BaseProductPage",
);
const CareProductPage = lazyNamed(
  () => import("@/pages/catalogue/CareProductPage"),
  "CareProductPage",
);
const StyledProductPage = lazyNamed(
  () => import("@/pages/catalogue/StyledProductPage"),
  "StyledProductPage",
);
const AppearancePage = lazyNamed(
  () => import("@/pages/AppearancePage"),
  "AppearancePage",
);
const LoginEditorPage = lazyNamed(
  () => import("@/pages/LoginEditorPage"),
  "LoginEditorPage",
);
const CatchAll = lazyNamed(
  () => import("@/pages/CatchAll"),
  "CatchAll",
);
const OrgWorkflowPage = lazyNamed(
  () => import("@/pages/OrgWorkflowPage"),
  "OrgWorkflowPage",
);
// Settings (full module)
const SettingsHome = lazyNamed(
  () => import("@/pages/SettingsHome"),
  "SettingsHome",
);
const BusinessSetupPage = lazyNamed(
  () => import("@/pages/BusinessSetupPage"),
  "BusinessSetupPage",
);
const BusinessesPage = lazyNamed(
  () => import("@/pages/BusinessesPage"),
  "BusinessesPage",
);
const CurrenciesPage = lazyNamed(
  () => import("@/pages/CurrenciesPage"),
  "CurrenciesPage",
);
const TaxRatesPage = lazyNamed(
  () => import("@/pages/TaxRatesPage"),
  "TaxRatesPage",
);
const PaymentGatewaysPage = lazyNamed(
  () => import("@/pages/PaymentGatewaysPage"),
  "PaymentGatewaysPage",
);
const BankAccountsPage = lazyNamed(
  () => import("@/pages/BankAccountsPage"),
  "BankAccountsPage",
);
const DocumentNumberingPage = lazyNamed(
  () => import("@/pages/DocumentNumberingPage"),
  "DocumentNumberingPage",
);
const CustomFieldsPage = lazyNamed(
  () => import("@/pages/CustomFieldsPage"),
  "CustomFieldsPage",
);
const PipelineStagesPage = lazyNamed(
  () => import("@/pages/PipelineStagesPage"),
  "PipelineStagesPage",
);
const DocumentTemplatesPage = lazyNamed(
  () => import("@/pages/DocumentTemplatesPage"),
  "DocumentTemplatesPage",
);
const EmailSignaturesPage = lazyNamed(
  () => import("@/pages/EmailSignaturesPage"),
  "EmailSignaturesPage",
);
const NotificationPreferencesPage = lazyNamed(
  () => import("@/pages/NotificationPreferencesPage"),
  "NotificationPreferencesPage",
);
const ScheduledReportsPage = lazyNamed(
  () => import("@/pages/ScheduledReportsPage"),
  "ScheduledReportsPage",
);
const IntegrationSecretsPage = lazyNamed(
  () => import("@/pages/IntegrationSecretsPage"),
  "IntegrationSecretsPage",
);
const BusinessPoliciesPage = lazyNamed(
  () => import("@/pages/BusinessPoliciesPage"),
  "BusinessPoliciesPage",
);
// IAM & Security (full module)
const IamSecurityPage = lazyNamed(
  () => import("@/pages/IamSecurityPage"),
  "IamSecurityPage",
);
const IamUsersPage = lazyNamed(
  () => import("@/pages/IamUsersPage"),
  "IamUsersPage",
);
const IamAuditPage = lazyNamed(
  () => import("@/pages/IamAuditPage"),
  "IamAuditPage",
);
const IamSecurityEventsPage = lazyNamed(
  () => import("@/pages/IamSecurityEventsPage"),
  "IamSecurityEventsPage",
);
const IamSessionsPage = lazyNamed(
  () => import("@/pages/IamSessionsPage"),
  "IamSessionsPage",
);
const IamAccessReviewsPage = lazyNamed(
  () => import("@/pages/IamAccessReviewsPage"),
  "IamAccessReviewsPage",
);
const IamMfaPage = lazyNamed(() => import("@/pages/IamMfaPage"), "IamMfaPage");
// Notifications
const NotificationsPage = lazyNamed(
  () => import("@/pages/NotificationsPage"),
  "NotificationsPage",
);
// Help Center
const HelpCenterPage = lazyNamed(
  () => import("@/pages/HelpCenterPage"),
  "HelpCenterPage",
);
const HelpArticlePage = lazyNamed(
  () => import("@/pages/HelpArticlePage"),
  "HelpArticlePage",
);
const HelpEditorPage = lazyNamed(
  () => import("@/pages/HelpEditorPage"),
  "HelpEditorPage",
);

const CashRequestsPage = lazyWithRetry(
  () => import("@/pages/cash-requests/CashRequestsPage"),
);
const ExpensesPage = lazyWithRetry(
  () => import("@/pages/expenses/ExpensesPage"),
);
const AccountingPage = lazyWithRetry(
  () => import("@/pages/accounting/AccountingPage"),
);
const ProductionPage = lazyWithRetry(() =>
  import("@/pages/production/ProductionPage").then((m) => ({
    default: m.ProductionPage,
  })),
);
const PricingPage = lazyWithRetry(() =>
  import("@/pages/pricing/PricingPage").then((m) => ({
    default: m.PricingPage,
  })),
);
const PurchasingPage = lazyWithRetry(() =>
  import("@/pages/purchasing/PurchasingPage").then((m) => ({
    default: m.PurchasingPage,
  })),
);
const ServiceJobsPage = lazyWithRetry(() =>
  import("@/pages/service-jobs/ServiceJobsPage").then((m) => ({
    default: m.ServiceJobsPage,
  })),
);
const StylistsPage = lazyWithRetry(() =>
  import("@/pages/stylists/StylistsPage").then((m) => ({
    default: m.StylistsPage,
  })),
);
const FactoryLanguagePage = lazyWithRetry(() =>
  import("@/pages/FactoryLanguagePage").then((m) => ({
    default: m.FactoryLanguagePage,
  })),
);
const SmartCommPage = lazyWithRetry(() =>
  import("@/pages/smartcomm/SmartCommPage").then((m) => ({
    default: m.SmartCommPage,
  })),
);
const CustomerOnboardingPublic = lazyWithRetry(() =>
  import("@/pages/onboarding/CustomerOnboardingPublic").then((m) => ({
    default: m.CustomerOnboardingPublic,
  })),
);
const WalkInPublic = lazyWithRetry(() =>
  import("@/pages/walkin/WalkInPublic").then((m) => ({
    default: m.WalkInPublic,
  })),
);
const OrderCheckoutPublic = lazyWithRetry(() =>
  import("@/pages/order/OrderCheckoutPublic").then((m) => ({
    default: m.OrderCheckoutPublic,
  })),
);
const SignDocumentPage = lazyWithRetry(() =>
  import("@/pages/sign/SignDocumentPage").then((m) => ({
    default: m.SignDocumentPage,
  })),
);
const VerifyDocumentPage = lazyWithRetry(() =>
  import("@/pages/sign/VerifyDocumentPage").then((m) => ({
    default: m.VerifyDocumentPage,
  })),
);
// Customer document link (/i|/r/<uuid>) that reached the SPA rather than the
// backend proxy — bounces to the always-proxied /api/public document URL.
const PaymentReturnPage = lazyWithRetry(() =>
  import("@/pages/PaymentReturnPage").then((m) => ({
    default: m.PaymentReturnPage,
  })),
);
const DocumentLinkRedirect = lazyWithRetry(() =>
  import("@/pages/DocumentLinkRedirect").then((m) => ({
    default: m.DocumentLinkRedirect,
  })),
);
const OfferPage = lazyWithRetry(() =>
  import("@/pages/offer/OfferPage").then((m) => ({
    default: m.OfferPage,
  })),
);
const AiControlPage = lazyWithRetry(() =>
  import("@/pages/ai-control/AiControlPage").then((m) => ({
    default: m.AiControlPage,
  })),
);
const BrandVoicePage = lazyWithRetry(() =>
  import("@/pages/ai-control/BrandVoicePage").then((m) => ({
    default: m.BrandVoicePage,
  })),
);
const StockPage = lazyWithRetry(() =>
  import("@/pages/stock/StockPage").then((m) => ({ default: m.StockPage })),
);
const SalesCampaignsListPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/SalesCampaignsListPage").then((m) => ({
    default: m.SalesCampaignsListPage,
  })),
);
const CampaignBuilderPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/CampaignBuilderPage").then((m) => ({
    default: m.CampaignBuilderPage,
  })),
);
const CampaignDetailPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/CampaignDetailPage").then((m) => ({
    default: m.CampaignDetailPage,
  })),
);
const CampaignBundlesPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/CampaignBundlesPage").then((m) => ({
    default: m.CampaignBundlesPage,
  })),
);
const SpecialCodesPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/SpecialCodesPage").then((m) => ({
    default: m.SpecialCodesPage,
  })),
);
const LandingStudioPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/landing/LandingStudioPage").then((m) => ({
    default: m.LandingStudioPage,
  })),
);
const LandingPreviewPage = lazyWithRetry(() =>
  import("@/pages/sales-campaigns/landing/LandingPreviewPage").then((m) => ({
    default: m.LandingPreviewPage,
  })),
);
const StorefrontStudioPage = lazyWithRetry(() =>
  import("@/pages/storefront-studio/StorefrontStudioPage").then((m) => ({
    default: m.StorefrontStudioPage,
  })),
);
const ModelsAndVendorsPage = lazyWithRetry(() =>
  import("@/pages/ai-control/ModelsAndVendorsPage").then((m) => ({
    default: m.ModelsAndVendorsPage,
  })),
);
const WorkspacePage = lazyWithRetry(() =>
  import("@/pages/workspace/WorkspacePage").then((m) => ({
    default: m.WorkspacePage,
  })),
);
const PraxisPage = lazyWithRetry(() => import("@/pages/praxis/PraxisPage"));
const InsightsPage = lazyWithRetry(() =>
  import("@/pages/insights/InsightsPage").then((m) => ({
    default: m.InsightsPage,
  })),
);
const AiInsightsControlPage = lazyWithRetry(() =>
  import("@/pages/ai-control/AiInsightsControlPage").then((m) => ({
    default: m.AiInsightsControlPage,
  })),
);
const TrainPraxisPage = lazyWithRetry(() =>
  import("@/pages/ai-control/TrainPraxisPage").then((m) => ({
    default: m.TrainPraxisPage,
  })),
);
const AiHealthLogsPage = lazyWithRetry(() =>
  import("@/pages/ai-control/AiHealthLogsPage").then((m) => ({
    default: m.AiHealthLogsPage,
  })),
);
const SpendBudgetPage = lazyWithRetry(() =>
  import("@/pages/ai-control/SpendBudgetPage").then((m) => ({
    default: m.SpendBudgetPage,
  })),
);
const FeatureFlagsPage = lazyWithRetry(() =>
  import("@/pages/ai-control/FeatureFlagsPage").then((m) => ({
    default: m.FeatureFlagsPage,
  })),
);
const AiAccessPage = lazyWithRetry(() =>
  import("@/pages/ai-control/AiAccessPage").then((m) => ({
    default: m.AiAccessPage,
  })),
);
const InvoicingPage = lazyWithRetry(() =>
  import("@/pages/invoicing/InvoicingPage").then((m) => ({
    default: m.InvoicingPage,
  })),
);
const SocialPage = lazyWithRetry(() =>
  import("@/pages/social/SocialPage").then((m) => ({
    default: m.SocialPage,
  })),
);
const MarketingPage = lazyWithRetry(() =>
  import("@/pages/marketing/MarketingPage").then((m) => ({
    default: m.MarketingPage,
  })),
);
const RetentionPage = lazyWithRetry(() =>
  import("@/pages/retention/RetentionPage").then((m) => ({
    default: m.RetentionPage,
  })),
);
const StrategyBuilderPage = lazyWithRetry(() =>
  import("@/pages/retention/StrategyBuilderPage").then((m) => ({
    default: m.StrategyBuilderPage,
  })),
);
const DocumentsPage = lazyWithRetry(() =>
  import("@/pages/documents/DocumentsPage").then((m) => ({
    default: m.DocumentsPage,
  })),
);
const LogisticsPage = lazyWithRetry(() =>
  import("@/pages/logistics/LogisticsPage").then((m) => ({
    default: m.LogisticsPage,
  })),
);
const RetailPartnersPage = lazyWithRetry(() =>
  import("@/pages/retail-partners/RetailPartnersPage").then((m) => ({
    default: m.RetailPartnersPage,
  })),
);
const HrStaffPage = lazyWithRetry(() => import("@/pages/hr/HrStaffPage"));
const EmployeeProfilePage = lazyWithRetry(() => import("@/pages/hr/EmployeeProfilePage"));
const PayrollPage = lazyWithRetry(() => import("@/pages/hr/PayrollPage"));
const PerformancePage = lazyWithRetry(() => import("@/pages/hr/PerformancePage"));

/**
 * Two trees:
 *  - Public, pre-auth routes (/login, /reset-password) render standalone.
 *  - Everything else sits behind <RequireAuth/>, which restores the session
 *    from the refresh cookie before rendering. /select-entity is authed but
 *    lives OUTSIDE the AppShell (it's a full-screen chooser); the shell and
 *    its module routes are the authenticated app.
 *
 * `/settings` is the landing (card grid); each sub-page is a focused tile.
 * Audit and IAM live in /iam-security; help in /help.
 */
export const router = createBrowserRouter(
  [
    { path: "/login", element: <LoginPage /> },
    { path: "/reset-password", element: <ResetPasswordPage /> },
    // Public Walk-in registration (the counter QR opens this; no auth). The
    // brand rides in the path; the form POSTs to /api/public/walk-in.
    {
      path: "/walkin/:brand",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <WalkInPublic />
        </Suspense>
      ),
    },
    // Public Online QR welcome form (token-protected, no auth required).
    {
      path: "/welcome/:business/:token",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <CustomerOnboardingPublic />
        </Suspense>
      ),
    },
    // Public order checkout — the short `/o/<slug>` link a staffer shares
    // (customer picks items, checks out, and is sent to the payment gateway).
    {
      path: "/o/:slug",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <OrderCheckoutPublic />
        </Suspense>
      ),
    },
    // Public document signing (emailed token link; no auth). Draw a signature
    // or unlock a saved one with a PIN.
    {
      path: "/sign/:token",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <SignDocumentPage />
        </Suspense>
      ),
    },
    // Public candidate offer packet (emailed token link; no auth). Reads the
    // JD + offer letter and signs at the bottom via the e-sign engine.
    {
      path: "/offer/:token",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <OfferPage />
        </Suspense>
      ),
    },
    // Public signature verification (the code printed on a signed document).
    {
      path: "/verify/:code",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <VerifyDocumentPage />
        </Suspense>
      ),
    },
    // Customer document links (/i|/r/<uuid>). Normally nginx proxies these to
    // the backend, which streams the PDF; when a host serves the SPA instead
    // these bounce straight to the proxied API path so the customer still
    // lands on their invoice — not a login screen. Public by design.
    {
      path: "/i/:id",
      element: <DocumentLinkRedirect kind="invoice" />,
    },
    {
      path: "/r/:id",
      element: <DocumentLinkRedirect kind="receipt" />,
    },
    // Where a payment gateway / the public order form returns a buyer when
    // it lands on the hub instead of the shop. Neither path existed, so a
    // customer who had just paid saw the staff sign-in. Public by design.
    {
      path: "/pay/callback",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <PaymentReturnPage />
        </Suspense>
      ),
    },
    {
      path: "/checkout/thank-you",
      element: (
        <Suspense fallback={<RouteFallback />}>
          <PaymentReturnPage />
        </Suspense>
      ),
    },
    {
      element: <RequireAuth />,
      children: [
        { path: "/select-entity", element: <SelectEntityPage /> },
        // Landing Studio — standalone full-screen editor + chrome-less
        // preview tab. Authed (session restored by RequireAuth) but outside
        // the AppShell so it owns the whole viewport.
        {
          path: "/landing-studio",
          element: (
            <Suspense fallback={<RouteFallback />}>
              <LandingStudioPage />
            </Suspense>
          ),
        },
        {
          path: "/landing-studio/preview",
          element: (
            <Suspense fallback={<RouteFallback />}>
              <LandingPreviewPage />
            </Suspense>
          ),
        },
        {
          path: "/",
          element: <AppShell />,
          children: [
            { index: true, element: <CommandCenter /> },
            { path: "dashboard", element: <DashboardPage /> },
            {
              path: "insights",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <InsightsPage />
                </Suspense>
              ),
            },
            { path: "sales", element: <SalesPage /> },
            { path: "sales/orders/:orderId", element: <OrderDetailPage /> },
            // Storefront Studio - renders inside the app shell like other modules.
            {
              path: "storefront-studio",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <StorefrontStudioPage />
                </Suspense>
              ),
            },
            { path: "contacts", element: <ContactsPage /> },
            { path: "contacts/milestones", element: <MilestonesPage /> },
            { path: "contacts/staff/new", element: <EmployeeOnboardingPage /> },
            { path: "contacts/:id", element: <ContactProfilePage /> },
            {
              // My HR moved into Workspace as a tab (module consolidation) —
              // redirect old bookmarks/links rather than 404ing them.
              path: "my-hr",
              element: <Navigate to="/workspace?tab=my-hr" replace />,
            },
            {
              path: "hr",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <HrStaffPage />
                </Suspense>
              ),
            },
            {
              path: "hr/employees/:profileId",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <EmployeeProfilePage />
                </Suspense>
              ),
            },
            {
              path: "payroll",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <PayrollPage />
                </Suspense>
              ),
            },
            {
              path: "performance",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <PerformancePage />
                </Suspense>
              ),
            },
            { path: "crm", element: <CrmPage /> },
            { path: "crm/clients/:contactId", element: <ClientProfilePage /> },
            { path: "crm/deals/:id", element: <DealDetailPage /> },
            {
              path: "expenses",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <ExpensesPage />
                </Suspense>
              ),
            },
            {
              path: "accounting",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <AccountingPage />
                </Suspense>
              ),
            },
            {
              path: "cash-requests",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <CashRequestsPage />
                </Suspense>
              ),
            },

            // Catalogue — base/styled product model, categories, collections,
            // bundles. Detail/create live on their own routes.
            { path: "catalogue", element: <CataloguePage /> },
            { path: "catalogue/base/:id", element: <BaseProductPage /> },
            { path: "catalogue/care/:id", element: <CareProductPage /> },
            { path: "catalogue/styled/:id", element: <StyledProductPage /> },

            // Workspace (Tasks + Calendar + My Day)
            // Praxis AI agent (§6.29) — full workspace; the drawer opens
            // from the FloatingLauncher on every screen.
            {
              path: "praxis",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <PraxisPage />
                </Suspense>
              ),
            },
            {
              path: "workspace",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <WorkspacePage />
                </Suspense>
              ),
            },

            // Stock & Inventory
            {
              path: "stock",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <StockPage />
                </Suspense>
              ),
            },

            // Sales Campaigns & Landing Pages (V2.2 §6.22).
            {
              path: "sales-campaigns",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <SalesCampaignsListPage />
                </Suspense>
              ),
            },
            {
              path: "sales-campaigns/bundles",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <CampaignBundlesPage />
                </Suspense>
              ),
            },
            {
              path: "sales-campaigns/codes",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <SpecialCodesPage />
                </Suspense>
              ),
            },
            {
              path: "sales-campaigns/:id",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <CampaignDetailPage />
                </Suspense>
              ),
            },
            {
              path: "sales-campaigns/:id/edit",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <CampaignBuilderPage />
                </Suspense>
              ),
            },

            // Social Media, Marketing & Email Campaigns, Documents & Signatures.
            {
              path: "social",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <SocialPage />
                </Suspense>
              ),
            },
            {
              path: "marketing",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <MarketingPage />
                </Suspense>
              ),
            },

            // Customer Retention & Loyalty (V2.2 §6.23).
            {
              path: "retention",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <RetentionPage />
                </Suspense>
              ),
            },
            {
              path: "retention/strategies/new",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <StrategyBuilderPage />
                </Suspense>
              ),
            },
            {
              path: "retention/strategies/:id/edit",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <StrategyBuilderPage />
                </Suspense>
              ),
            },
            {
              path: "documents",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <DocumentsPage />
                </Suspense>
              ),
            },
            {
              path: "logistics",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <LogisticsPage />
                </Suspense>
              ),
            },

            // Service Jobs (Faitlyn hair assignment register)
            {
              path: "service-jobs",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <ServiceJobsPage />
                </Suspense>
              ),
            },

            // Stylist Partner Programme (§6.26 — PXG partner network)
            {
              path: "stylists",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <StylistsPage />
                </Suspense>
              ),
            },

            // Production (China factory account + production runs)
            {
              path: "production",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <ProductionPage />
                </Suspense>
              ),
            },
            // Pricing Engine
            {
              path: "pricing",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <PricingPage />
                </Suspense>
              ),
            },
            // Purchasing (PO lifecycle + GRN + invoices)
            {
              path: "purchasing",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <PurchasingPage />
                </Suspense>
              ),
            },
            // Invoicing & Billing (V2.2 §6.5) — invoices, credit notes, AR ageing.
            {
              path: "invoicing",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <InvoicingPage />
                </Suspense>
              ),
            },
            // Retail / Consignment Partners (V2.2 §6.29, guide §2.21).
            {
              path: "retail-partners",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <RetailPartnersPage />
                </Suspense>
              ),
            },

            // Settings — landing + sub-pages.
            { path: "settings", element: <SettingsHome /> },
            { path: "settings/appearance", element: <AppearancePage /> },
            { path: "settings/login", element: <LoginEditorPage /> },
            { path: "settings/business-setup", element: <BusinessSetupPage /> },
            { path: "settings/businesses", element: <BusinessesPage /> },
            { path: "settings/currencies", element: <CurrenciesPage /> },
            { path: "settings/tax-rates", element: <TaxRatesPage /> },
            {
              path: "settings/payment-gateways",
              element: <PaymentGatewaysPage />,
            },
            { path: "settings/bank-accounts", element: <BankAccountsPage /> },
            {
              path: "settings/document-numbering",
              element: <DocumentNumberingPage />,
            },
            { path: "settings/custom-fields", element: <CustomFieldsPage /> },
            {
              path: "settings/pipeline-stages",
              element: <PipelineStagesPage />,
            },
            {
              path: "settings/document-templates",
              element: <DocumentTemplatesPage />,
            },
            {
              path: "settings/email-signatures",
              element: <EmailSignaturesPage />,
            },
            {
              path: "settings/notifications",
              element: <NotificationPreferencesPage />,
            },
            {
              path: "settings/scheduled-reports",
              element: <ScheduledReportsPage />,
            },
            {
              path: "settings/integration-secrets",
              element: <IntegrationSecretsPage />,
            },
            { path: "settings/policies", element: <BusinessPoliciesPage /> },
            { path: "settings/contact-tags", element: <ContactTagsPage /> },
            {
              path: "settings/factory-languages",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <FactoryLanguagePage />
                </Suspense>
              ),
            },

            // Org & Workflow (roles / approvals / permission matrix).
            { path: "org-workflow", element: <OrgWorkflowPage /> },

            // IAM & Security — landing + sub-pages.
            { path: "iam-security", element: <IamSecurityPage /> },
            { path: "iam-security/users", element: <IamUsersPage /> },
            { path: "iam-security/audit", element: <IamAuditPage /> },
            { path: "iam-security/events", element: <IamSecurityEventsPage /> },
            { path: "iam-security/sessions", element: <IamSessionsPage /> },
            { path: "iam-security/reviews", element: <IamAccessReviewsPage /> },
            { path: "iam-security/mfa", element: <IamMfaPage /> },

            // Notifications inbox.
            { path: "notifications", element: <NotificationsPage /> },

            // Help Center.
            { path: "help", element: <HelpCenterPage /> },
            { path: "help/editor", element: <HelpEditorPage /> },
            { path: "help/:slug", element: <HelpArticlePage /> },

            // Smart Comm (Messaging).
            {
              path: "smartcomm",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <SmartCommPage />
                </Suspense>
              ),
            },

            // AI Control + Brand Voice editor (PR 3).
            {
              path: "ai-control",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <AiControlPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/brand-voice",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <BrandVoicePage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/insights",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <AiInsightsControlPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/vendors",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <ModelsAndVendorsPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/training",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <TrainPraxisPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/health",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <AiHealthLogsPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/budget",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <SpendBudgetPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/governance",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <FeatureFlagsPage />
                </Suspense>
              ),
            },
            {
              path: "ai-control/access",
              element: (
                <Suspense fallback={<RouteFallback />}>
                  <AiAccessPage />
                </Suspense>
              ),
            },

            // Catch-all: a bare /<uuid> path routes to that invoice's drawer
            // (the "module renders here" dead end is gone); anything else
            // keeps the unbuilt-module scaffold.
            { path: "*", element: <CatchAll /> },
          ],
        },
      ],
    },
  ],
  {
    future: {
      v7_relativeSplatPath: true,
    },
  },
);
