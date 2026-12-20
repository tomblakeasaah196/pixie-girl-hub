import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  HeadContent,
  Scripts,
  useRouterState,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Toaster } from "sonner";

import appCss from "../styles.css?url";
import { type BrandKey } from "@/lib/brand";
import { ssrSite } from "@/lib/server";
import { SiteHeader } from "@/components/site/SiteHeader";
import { SiteFooter } from "@/components/site/SiteFooter";
import { PageTransition } from "@/components/site/PageTransition";
import { StudioPopups } from "@/components/site/StudioPopups";
import { CartDrawer } from "@/components/site/CartDrawer";
import { FloatingToolbar } from "@/components/site/FloatingToolbar";
import { ConciergeDock } from "@/components/site/ConciergeDock";
import { HelpGuide } from "@/components/site/HelpGuide";
import { SearchOverlay } from "@/components/site/SearchOverlay";
import { CustomCursor } from "@/components/site/CustomCursor";
import { SiteConfigProvider, type StudioPage } from "@/lib/site-config";
import { resolveToolbar } from "@/lib/toolbar";
import { useCurrencyFeed } from "@/lib/useCurrencyFeed";
import { useReferralCapture } from "@/lib/useStore";
import type { TrackingConfig } from "@/lib/tracking";
import { TrackingBoot } from "@/components/site/TrackingBoot";

/*
 * SSR shell for the Storefront Website (dark-first maison).
 * 1. Resolve brand from the request host (apps/landing pattern).
 * 2. Fetch published Studio config (theme tokens) from the Hub.
 * 3. Inject theme tokens as CSS variables + set <html data-brand class="dark">,
 *    then render the ported SiteHeader / SiteFooter chrome. Falls back to the
 *    baked maison tokens when /site is not published yet.
 */

interface SiteConfig {
  brand: BrandKey;
  theme?: { tokens?: Record<string, string> };
  navigation?: unknown;
  pages?: StudioPage[];
  popups?: unknown[];
  preview?: boolean;
  seo?: {
    origin: string;
    path: string;
    pageTitle: string;
    pageDescription: string;
    pageImage: string;
  };
  tracking?: TrackingConfig | null;
  visitorCountry?: string;
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  loader: async (): Promise<SiteConfig> => ssrSite(),
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, viewport-fit=cover",
      },
      { name: "robots", content: "index,follow,max-image-preview:large" },
      { name: "theme-color", content: "#0c0a09" },
    ],
    // The favicon is emitted dynamically in RootShell from the Studio-uploaded
    // branding tokens (dark/light aware), so it isn't declared here.
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFound,
});

// Branding tokens are consumed as image URLs (logo <img>, favicon <link>), not
// as CSS custom properties — keep them out of the palette <style> block.
const NON_CSS_TOKENS = new Set([
  "--logo-url",
  "--logo-url-dark",
  "--logo-url-light",
  "--favicon-url",
  "--favicon-url-dark",
  "--favicon-url-light",
  "--og-image",
]);

// Colour/type tokens the Studio theme may override. Branding image keys (logo /
// favicon / OG) are consumed separately (see brandingFrom) and skipped here.
function tokensToCss(tokens?: Record<string, string>): string | null {
  if (!tokens || Object.keys(tokens).length === 0) return null;
  const body = Object.entries(tokens)
    .filter(
      ([k]) =>
        !NON_CSS_TOKENS.has(k) &&
        (k.startsWith("--") || k.startsWith("color") || k.startsWith("font")),
    )
    .map(([k, v]) => `${k.startsWith("--") ? k : `--${k}`}: ${v};`)
    .join("");
  if (!body) return null;
  // Dark-first maison: Studio tokens override the baked DARK palette only, so
  // the light-mode inverse in :root is preserved.
  return `.dark{${body}}`;
}

const BRAND_NAMES: Record<BrandKey, string> = {
  faitlynhair: "Faitlyn Hair",
  pixiegirl: "Pixie Girl",
};

function firstToken(
  tokens: Record<string, string> | undefined,
  keys: string[],
): string | undefined {
  if (!tokens) return undefined;
  for (const k of keys) {
    const v = tokens[k];
    if (v) return v;
  }
  return undefined;
}

// Resolve the operator's uploaded logos/favicons from the theme tokens. Reads
// the dark/light keys, falling back to the legacy single key (`--logo-url` /
// `--favicon-url`, and the older non-prefixed aliases) so nothing regresses.
function brandingFrom(tokens: Record<string, string> | undefined, brand: BrandKey) {
  return {
    name: BRAND_NAMES[brand] ?? "",
    logoDark: firstToken(tokens, ["--logo-url-dark", "--logo-url", "logo_url", "logo-url"]),
    logoLight: firstToken(tokens, ["--logo-url-light", "--logo-url", "logo_url", "logo-url"]),
    faviconDark: firstToken(tokens, ["--favicon-url-dark", "--favicon-url", "favicon_url", "favicon-url"]),
    faviconLight: firstToken(tokens, ["--favicon-url-light", "--favicon-url", "favicon_url", "favicon-url"]),
  };
}

// Applied before paint so a stored light-mode choice doesn't flash dark.
const THEME_BOOT = `try{var t=localStorage.getItem('sf_theme');var d=document.documentElement;if(t==='light'){d.classList.remove('dark');d.classList.add('light');}else{d.classList.add('dark');}}catch(e){document.documentElement.classList.add('dark');}`;

// Social scrapers (WhatsApp/Facebook/Twitter) need an ABSOLUTE og:image — a
// relative `/media/...` (what the Studio stores) is meaningless to them. The
// storefront proxies `/media` to the Hub, so absolutising against the request
// origin resolves correctly. Already-absolute URLs pass through untouched.
function absoluteImage(origin: string | undefined, ref: string | undefined): string {
  const s = String(ref || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  if (!origin) return "";
  return `${origin}${s.startsWith("/") ? "" : "/"}${s}`;
}

function RootShell({ children }: { children: ReactNode }) {
  const { brand, theme, seo } = Route.useLoaderData();
  const themeCss = tokensToCss(theme?.tokens);
  const { faviconDark, faviconLight } = brandingFrom(theme?.tokens, brand);
  // Share/SEO meta, emitted here in the shell so every route gets a rich,
  // brand-correct preview without touching each route file.
  //
  // The home page ("/") shares the SITE-WIDE card, whose single source of truth
  // is the Branding tab (theme tokens og_title / og_description / --og-image).
  // So on the home page the brand tokens WIN and any legacy per-page value is
  // only a fallback — this is what lets the composed Share banner replace the
  // old per-page hero image. Deeper pages keep their own per-page override
  // first, then fall back to the brand default, then the brand name.
  const tokens = (theme?.tokens || {}) as Record<string, string>;
  const brandName = BRAND_NAMES[brand] ?? "";
  const isHome = (seo?.path || "/") === "/";
  const ogTitle =
    (isHome
      ? tokens.og_title || seo?.pageTitle
      : seo?.pageTitle || tokens.og_title) || brandName;
  const ogDesc =
    (isHome
      ? tokens.og_description || seo?.pageDescription
      : seo?.pageDescription || tokens.og_description) || "";
  const ogImage = absoluteImage(
    seo?.origin,
    isHome
      ? tokens["--og-image"] || seo?.pageImage
      : seo?.pageImage || tokens["--og-image"],
  );
  const ogUrl = seo?.origin ? `${seo.origin}${seo.path || ""}` : "";
  // Dark-default site → the plain link (fallback for browsers that ignore
  // `media` on icons) uses the dark favicon; the media links pick the right
  // one by the browser/OS colour scheme, which is what renders the tab.
  const faviconDefault = faviconDark || faviconLight;
  return (
    <html lang="en" data-brand={brand} className="dark">
      <head>
        <HeadContent />
        {/* Open Graph / Twitter / SEO — rich, brand-correct link previews. */}
        {ogTitle ? <meta property="og:title" content={ogTitle} /> : null}
        {ogDesc ? <meta name="description" content={ogDesc} /> : null}
        {ogDesc ? <meta property="og:description" content={ogDesc} /> : null}
        <meta property="og:type" content="website" />
        {brandName ? <meta property="og:site_name" content={brandName} /> : null}
        {ogUrl ? <meta property="og:url" content={ogUrl} /> : null}
        {ogImage ? <meta property="og:image" content={ogImage} /> : null}
        {ogImage ? <meta property="og:image:width" content="1200" /> : null}
        {ogImage ? <meta property="og:image:height" content="630" /> : null}
        <meta
          name="twitter:card"
          content={ogImage ? "summary_large_image" : "summary"}
        />
        {ogTitle ? <meta name="twitter:title" content={ogTitle} /> : null}
        {ogDesc ? <meta name="twitter:description" content={ogDesc} /> : null}
        {ogImage ? <meta name="twitter:image" content={ogImage} /> : null}
        {faviconDefault ? (
          <>
            <link rel="icon" href={faviconDefault} />
            <link rel="icon" href={faviconDark || faviconDefault} media="(prefers-color-scheme: dark)" />
            <link rel="icon" href={faviconLight || faviconDefault} media="(prefers-color-scheme: light)" />
          </>
        ) : (
          <link rel="icon" href="/favicon.ico" />
        )}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT }} />
        {themeCss ? (
          <style dangerouslySetInnerHTML={{ __html: themeCss }} />
        ) : null}
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

/** Loads the currency feed + hydrates the client currency runtime. Renders
 *  nothing; lives inside the QueryClientProvider so useQuery has its context. */
function CurrencyFeedBoot() {
  useCurrencyFeed();
  // P0-3: also capture any ?ref=<code> in the URL into localStorage so the
  // checkout page can forward it as customer_referral_code. Effect-only,
  // runs once at mount, does nothing on pages without the param.
  useReferralCapture();
  return null;
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const { preview, theme, pages, popups, navigation, brand, tracking, visitorCountry } =
    Route.useLoaderData();
  const branding = brandingFrom(theme?.tokens, brand);
  // Immersive routes own the full viewport (Claude/Gemini-style app frame):
  // the shared header, footer, floating toolbar and newsletter pop-up are
  // suppressed so the page's own pinned chrome is the only scroll context.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const immersive = pathname === "/shade-finder";
  // Toolbar config lives in the theme tokens (Studio → Toolbar); fall back to
  // the brand's WhatsApp from nav socials when no number is set there.
  const navSocials = (navigation as { socials?: Record<string, string> } | null)
    ?.socials;
  const toolbar = resolveToolbar(
    (theme?.tokens as Record<string, unknown> | undefined)?.toolbar,
    navSocials?.whatsapp,
  );
  return (
    <QueryClientProvider client={queryClient}>
      <SiteConfigProvider
        pages={pages}
        popups={popups as never}
        navigation={navigation as never}
        branding={branding}
        toolbar={toolbar}
      >
        {/* Hydrate the currency runtime (rates/symbols) + apply the geo default
            once, globally — even on immersive routes that hide the header. */}
        <CurrencyFeedBoot />
        {/* Meta Pixel + cookie consent + UTM capture. Id/switches come from the
            Hub (Studio → Tracking & Ads); a no-op when the website pixel is off.
            Skipped in the Studio preview so editing never pollutes ad data. */}
        {preview ? null : <TrackingBoot tracking={tracking} country={visitorCountry} />}
        {preview ? (
          <div className="bg-primary py-1.5 text-center text-[0.62rem] tracking-[0.4em] uppercase text-primary-foreground">
            Preview — showing draft changes (not published)
          </div>
        ) : null}
        {immersive ? null : <SiteHeader />}
        <PageTransition>
          <Outlet />
        </PageTransition>
        {immersive ? null : <SiteFooter />}
        {immersive ? null : <FloatingToolbar />}
        {immersive ? null : <ConciergeDock />}
        <CartDrawer />
        {immersive ? null : <StudioPopups />}
        {immersive ? null : <HelpGuide />}
        {immersive ? null : <SearchOverlay />}
        <CustomCursor />
        <Toaster position="bottom-center" theme="dark" />
      </SiteConfigProvider>
    </QueryClientProvider>
  );
}

function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-ink px-4 text-cream">
      <div className="text-center">
        <h1 className="font-display text-7xl">404</h1>
        <p className="mt-3 text-sm text-taupe">This page does not exist.</p>
        <Link
          to="/"
          className="mt-6 inline-block text-[0.65rem] tracking-[0.4em] uppercase text-taupe underline-offset-4 hover:underline"
        >
          Go home
        </Link>
      </div>
    </div>
  );
}
