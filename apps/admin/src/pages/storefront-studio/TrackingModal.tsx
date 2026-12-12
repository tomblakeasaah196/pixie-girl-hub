/**
 * Storefront Studio → "Tracking & Ads" modal.
 *
 * ONE place to manage the brand's ad tracking:
 *   • the Meta Pixel ID — pasted once, read by BOTH the Storefront Website and
 *     the Sales Landing (change it here and both follow, no deploy)
 *   • per-surface on/off + who must consent (EU/UK by default)
 *   • server-side Conversions API (token is write-only; test-event button)
 *   • an ad-link builder (UTM-tagged links to the brand's live domains)
 *   • a copy-ready brief for the agency / ad team
 *
 * Opens from the button at the top of Storefront Studio (see
 * StorefrontStudioPage). Changing anything here affects the LIVE site and real
 * ad spend, so saving needs the `approve` grant — the same bar as publishing.
 */

import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  Megaphone,
  Send,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Modal } from "@/components/ui/Modal";
import { Button, IconButton, Pill, Skeleton } from "@/components/ui/primitives";
import { Select, Toggle } from "@/components/ui/controls";
import { useAuthStore } from "@/stores/auth";
import { toast } from "@/stores/toast";
import { describeError } from "@/lib/error-report";
import { formatDateTime } from "@/lib/format";
import {
  buildAdLink,
  useBrandTracking,
  useSaveBrandTracking,
  useSendTrackingTestEvent,
  type BrandTrackingSaveInput,
  type BrandTrackingSettings,
  type ConsentMode,
} from "@/lib/brand-tracking-api";

const inputCls =
  "w-full rounded-[10px] border border-line bg-text-primary/[0.04] px-3 py-2 text-[13px] text-text-primary outline-none transition focus:border-accent-deep disabled:opacity-60";
const labelCls = "mb-1 block text-[12px] font-medium text-text-muted";
const hintCls = "mt-1 text-[12px] text-text-muted";

const CONSENT_OPTIONS: { value: ConsentMode; label: string }[] = [
  { value: "eu_uk", label: "Ask visitors in the EU, UK and Switzerland" },
  { value: "all", label: "Ask every visitor" },
  { value: "off", label: "Never ask (always track)" },
];

const PAGE_CHIPS = [
  { path: "/", label: "Home" },
  { path: "/shop", label: "Shop" },
  { path: "/bundles", label: "Bundles" },
  { path: "/collections", label: "Collections" },
  { path: "/shades", label: "Shades" },
];

interface Draft {
  pixel: string;
  website: boolean;
  landing: boolean;
  consent: ConsentMode;
  capi: boolean;
  testCode: string;
}

const toDraft = (s: BrandTrackingSettings): Draft => ({
  pixel: s.meta_pixel_id ?? "",
  website: s.website_enabled,
  landing: s.landing_enabled,
  consent: s.consent_mode,
  capi: s.capi_enabled,
  testCode: s.test_event_code ?? "",
});

function copy(text: string, what: string) {
  navigator.clipboard
    ?.writeText(text)
    .then(() => toast.success(`${what} copied`))
    .catch(() => toast.error("Couldn't copy — select the text and copy it manually"));
}

function SectionTitle({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="mb-3">
      <h3 className="text-[13px] font-semibold text-text-primary">{title}</h3>
      {hint ? <p className="mt-0.5 text-[12px] text-text-muted">{hint}</p> : null}
    </div>
  );
}

function Row({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <div className="min-w-0">
        <p className="text-[13px] font-medium text-text-primary">{title}</p>
        {hint ? <p className="mt-0.5 text-[12px] text-text-muted">{hint}</p> : null}
      </div>
      <div className="shrink-0 pt-0.5">{children}</div>
    </div>
  );
}

/** Header button: opens the modal; the dot says at a glance whether it's live. */
export function TrackingButton({ onOpen }: { onOpen: () => void }) {
  const can = useAuthStore((s) => s.can);
  const allowed = can("storefront_studio", "view");
  const { data } = useBrandTracking(allowed);
  if (!allowed) return null;
  const live = Boolean(data?.meta_pixel_id && (data.website_enabled || data.landing_enabled));
  const set = Boolean(data?.meta_pixel_id);
  return (
    <Button
      onClick={onOpen}
      icon={<Megaphone className="h-4 w-4" />}
      aria-label="Tracking and ads"
      title="Tracking & Ads"
      className="relative shrink-0"
    >
      <span className="hidden sm:inline">Tracking &amp; Ads</span>
      <span
        aria-hidden
        className={cn(
          "h-2 w-2 rounded-full",
          live ? "bg-success" : set ? "bg-warn" : "bg-text-muted/40",
        )}
      />
    </Button>
  );
}

export function TrackingModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const can = useAuthStore((s) => s.can);
  const canEdit = can("storefront_studio", "approve");
  const { data, isLoading, isError, refetch } = useBrandTracking(open);
  const save = useSaveBrandTracking();
  const testEvent = useSendTrackingTestEvent();

  const [draft, setDraft] = useState<Draft | null>(null);
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);

  // Re-seed the form whenever fresh server data lands (open, save, brand switch).
  useEffect(() => {
    if (data) {
      setDraft(toDraft(data));
      setToken("");
      setClearToken(false);
    }
  }, [data]);

  const patch = (p: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...p } : d));

  const pixelOk = !draft || draft.pixel === "" || /^[0-9]{8,20}$/.test(draft.pixel);
  const hasTokenAfter = Boolean(token) || (Boolean(data?.has_capi_token) && !clearToken);

  const problem = useMemo(() => {
    if (!draft) return null;
    if (!pixelOk) return "A Meta Pixel ID is 8–20 digits.";
    if ((draft.website || draft.landing) && !draft.pixel)
      return "Add your Meta Pixel ID before switching tracking on.";
    if (draft.capi && !hasTokenAfter)
      return "Server-side tracking needs a Conversions API token.";
    return null;
  }, [draft, pixelOk, hasTokenAfter]);

  const dirty = useMemo(() => {
    if (!data || !draft) return false;
    const base = toDraft(data);
    return (
      (Object.keys(base) as (keyof Draft)[]).some((k) => base[k] !== draft[k]) ||
      token !== "" ||
      clearToken
    );
  }, [data, draft, token, clearToken]);

  async function onSave() {
    if (!data || !draft || problem) return;
    const base = toDraft(data);
    const input: BrandTrackingSaveInput = {};
    if (draft.pixel !== base.pixel) input.meta_pixel_id = draft.pixel;
    if (draft.website !== base.website) input.website_enabled = draft.website;
    if (draft.landing !== base.landing) input.landing_enabled = draft.landing;
    if (draft.consent !== base.consent) input.consent_mode = draft.consent;
    if (draft.capi !== base.capi) input.capi_enabled = draft.capi;
    if (draft.testCode !== base.testCode) input.test_event_code = draft.testCode;
    if (token) input.capi_token = token;
    else if (clearToken) input.clear_capi_token = true;
    try {
      await save.mutateAsync(input);
      toast.success("Tracking settings saved — live within a minute");
    } catch (err) {
      const { message, detail } = describeError(err);
      toast.error("Couldn't save tracking settings", {
        description: message,
        report: {
          area: "Storefront Studio",
          action: "Save tracking settings",
          message,
          detail,
        },
      });
    }
  }

  async function onTest() {
    try {
      const r = await testEvent.mutateAsync();
      toast.success(`Meta received ${r.events_received} test event — check Test Events`);
    } catch (err) {
      const { message } = describeError(err);
      toast.error("Test event failed", { description: message });
    }
  }

  const footer = (
    <>
      {problem ? (
        <span className="mr-auto text-[12px] text-danger">{problem}</span>
      ) : !canEdit ? (
        <span className="mr-auto text-[12px] text-text-muted">
          View only — saving needs publish rights.
        </span>
      ) : null}
      <Button variant="ghost" onClick={onClose}>
        Close
      </Button>
      <Button
        variant="primary"
        onClick={onSave}
        disabled={!canEdit || !dirty || Boolean(problem) || save.isPending}
      >
        {save.isPending ? "Saving…" : "Save changes"}
      </Button>
    </>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={
        <span className="inline-flex items-center gap-2">
          <Megaphone className="h-5 w-5 text-accent" /> Tracking &amp; Ads
        </span>
      }
      footer={footer}
    >
      {isLoading || (!draft && !isError) ? (
        <div className="space-y-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : isError || !data || !draft ? (
        <div className="py-6 text-center">
          <p className="text-[13px] text-text-muted">Couldn't load tracking settings.</p>
          <Button className="mt-3" onClick={() => refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <div className="space-y-6">
          {/* ── Meta Pixel ─────────────────────────── */}
          <section>
            <SectionTitle
              title="Meta Pixel"
              hint="Paste the ID once — the website and the sales landing both use it. To change it later, paste the new one here."
            />
            <label className={labelCls} htmlFor="trk-pixel">
              Meta Pixel ID
            </label>
            <input
              id="trk-pixel"
              className={cn(inputCls, "font-mono", !pixelOk && "border-danger")}
              inputMode="numeric"
              autoComplete="off"
              placeholder="e.g. 2190655678008533"
              value={draft.pixel}
              disabled={!canEdit}
              onChange={(e) => patch({ pixel: e.target.value.replace(/[^0-9]/g, "") })}
            />
            <p className={hintCls}>
              Find it in Meta Events Manager → Data sources → your pixel. It's a number, not a secret.
            </p>
            <div className="mt-3 divide-y divide-line rounded-[12px] border border-line px-4">
              <Row
                title={`Website${data.domains.website ? ` · ${data.domains.website}` : ""}`}
                hint="Track visits, add-to-bag, checkout and purchases on the main site."
              >
                <Toggle
                  ariaLabel="Track the website"
                  checked={draft.website}
                  disabled={!canEdit}
                  onChange={(v) => patch({ website: v })}
                />
              </Row>
              <Row
                title={`Sales landing${data.domains.sales ? ` · ${data.domains.sales}` : ""}`}
                hint="Track the timed-sale pages and their checkout."
              >
                <Toggle
                  ariaLabel="Track the sales landing"
                  checked={draft.landing}
                  disabled={!canEdit}
                  onChange={(v) => patch({ landing: v })}
                />
              </Row>
            </div>
            <div className="mt-3">
              <span className={labelCls}>Cookie consent</span>
              <Select<ConsentMode>
                ariaLabel="Who is asked for cookie consent"
                value={draft.consent}
                disabled={!canEdit}
                onChange={(v) => patch({ consent: v })}
                options={CONSENT_OPTIONS}
              />
              <p className={hintCls}>
                Visitors who must be asked see a banner; the pixel only loads if they accept.
              </p>
            </div>
          </section>

          {/* ── Conversions API ────────────────────── */}
          <section>
            <SectionTitle
              title="Server-side tracking (Conversions API)"
              hint="Reports each paid website order to Meta from our server too, so sales are still counted when a browser blocks the pixel. Meta counts each sale once."
            />
            <div className="rounded-[12px] border border-line px-4">
              <Row title="Send purchases from the server" hint="Needs the Pixel ID and a token.">
                <Toggle
                  ariaLabel="Send purchases from the server"
                  checked={draft.capi}
                  disabled={!canEdit}
                  onChange={(v) => patch({ capi: v })}
                />
              </Row>
            </div>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <div>
                <label className={labelCls} htmlFor="trk-token">
                  Conversions API token
                </label>
                {data.has_capi_token && !clearToken ? (
                  <div className="flex items-center gap-2">
                    <div
                      className={cn(inputCls, "flex items-center gap-2 font-mono text-text-muted")}
                    >
                      <ShieldCheck className="h-4 w-4 text-success" />
                      {data.capi_token_first4}••••••••
                    </div>
                    {canEdit ? (
                      <IconButton
                        aria-label="Remove saved token"
                        title="Remove saved token"
                        onClick={() => setClearToken(true)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </IconButton>
                    ) : null}
                  </div>
                ) : (
                  <input
                    id="trk-token"
                    className={cn(inputCls, "font-mono")}
                    type="password"
                    name="capi-access-token"
                    // "new-password" is the one value Chrome honours for password-type
                    // boxes — "off" is ignored, and the browser then drops a saved login
                    // password in here, which the API rejects as too short.
                    autoComplete="new-password"
                    data-1p-ignore
                    data-lpignore="true"
                    data-form-type="other"
                    placeholder={clearToken ? "Saving will remove the token" : "Paste a new token"}
                    value={token}
                    disabled={!canEdit}
                    onChange={(e) => setToken(e.target.value.trim())}
                  />
                )}
                <p className={hintCls}>
                  Events Manager → Settings → Conversions API → Generate access token. Stored encrypted; never shown again.
                </p>
              </div>
              <div>
                <label className={labelCls} htmlFor="trk-test-code">
                  Test event code
                </label>
                <input
                  id="trk-test-code"
                  className={cn(inputCls, "font-mono")}
                  autoComplete="off"
                  placeholder="e.g. TEST12345"
                  value={draft.testCode}
                  disabled={!canEdit}
                  onChange={(e) => patch({ testCode: e.target.value.trim() })}
                />
                <p className={hintCls}>From Events Manager → Test events. Only used by the button below.</p>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button
                icon={<Send className="h-4 w-4" />}
                onClick={onTest}
                disabled={
                  !canEdit ||
                  dirty ||
                  testEvent.isPending ||
                  !data.meta_pixel_id ||
                  !data.has_capi_token ||
                  !data.test_event_code
                }
                title={dirty ? "Save your changes first" : undefined}
              >
                {testEvent.isPending ? "Sending…" : "Send test event"}
              </Button>
              {data.last_test_at ? (
                <span className="inline-flex items-center gap-2 text-[12px] text-text-muted">
                  <Pill tone={data.last_test_ok ? "success" : "danger"} dot={false}>
                    {data.last_test_ok ? "last test ok" : "last test failed"}
                  </Pill>
                  {formatDateTime(data.last_test_at)}
                  {data.last_test_message ? ` · ${data.last_test_message}` : ""}
                </span>
              ) : null}
            </div>
          </section>

          <AdLinkBuilder data={data} draft={draft} />
        </div>
      )}
    </Modal>
  );
}

// ── Ad link builder + ad-team brief ──────────────────────

function AdLinkBuilder({ data, draft }: { data: BrandTrackingSettings; draft: Draft }) {
  const hosts = useMemo(
    () =>
      [
        data.domains.website ? { value: "website", label: data.domains.website } : null,
        data.domains.sales ? { value: "sales", label: data.domains.sales } : null,
      ].filter((h): h is { value: string; label: string } => Boolean(h)),
    [data.domains],
  );
  const [hostKey, setHostKey] = useState("website");
  const [path, setPath] = useState("/");
  const [source, setSource] = useState("facebook");
  const [medium, setMedium] = useState("paid_social");
  const [campaign, setCampaign] = useState("");
  const [content, setContent] = useState("");

  const host =
    (hostKey === "sales" ? data.domains.sales : data.domains.website) ??
    hosts[0]?.label ??
    "";
  const link = buildAdLink({ host, path, source, medium, campaign, content });

  const brief = [
    `${data.domains.display_name || "Brand"} — ad setup`,
    ``,
    `Destination: ${link || `https://${host}/`}`,
    `Meta Pixel ID: ${draft.pixel || "(not set yet)"}`,
    `Website pixel: ${draft.website ? "ON" : "off"} · Sales landing pixel: ${draft.landing ? "ON" : "off"} · Server-side (CAPI): ${draft.capi ? "ON" : "off"}`,
    `Events reported: PageView, ViewContent, AddToCart, InitiateCheckout, Purchase (website events carry surface=website)`,
    ``,
    `To do on your side:`,
    `1. In Meta Business Manager, give your ad account access to this pixel (Events Manager → Data sources → the pixel → Assign).`,
    `2. Confirm ${data.domains.website || "the domain"} is verified under Brand safety → Domains.`,
    `3. Use the destination link above exactly as written (UTMs identify the campaign inside our orders).`,
  ].join("\n");

  return (
    <section>
      <SectionTitle
        title="Ad link builder"
        hint="Links carry UTM tags, so every order shows which ad it came from."
      />
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <span className={labelCls}>Send people to</span>
          <Select<string>
            ariaLabel="Destination site"
            value={hostKey}
            onChange={setHostKey}
            options={hosts.length ? hosts : [{ value: "website", label: "No domain set" }]}
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="adl-path">
            Page
          </label>
          <input
            id="adl-path"
            className={inputCls}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/"
          />
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {PAGE_CHIPS.map((c) => (
          <button
            key={c.path}
            type="button"
            onClick={() => setPath(c.path)}
            className={cn(
              "rounded-full border px-3 py-1 text-[12px] transition",
              path === c.path
                ? "border-accent-deep bg-accent-deep/15 text-text-primary"
                : "border-line text-text-muted hover:text-text-primary",
            )}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        <div>
          <label className={labelCls} htmlFor="adl-source">
            Source
          </label>
          <input id="adl-source" className={inputCls} value={source} onChange={(e) => setSource(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="adl-medium">
            Medium
          </label>
          <input id="adl-medium" className={inputCls} value={medium} onChange={(e) => setMedium(e.target.value)} />
        </div>
        <div>
          <label className={labelCls} htmlFor="adl-campaign">
            Campaign name
          </label>
          <input
            id="adl-campaign"
            className={inputCls}
            value={campaign}
            placeholder="e.g. december_launch"
            onChange={(e) => setCampaign(e.target.value)}
          />
        </div>
      </div>
      <div className="mt-3">
        <label className={labelCls} htmlFor="adl-content">
          Ad / creative name (optional)
        </label>
        <input
          id="adl-content"
          className={inputCls}
          value={content}
          placeholder="e.g. reel_unboxing_v1"
          onChange={(e) => setContent(e.target.value)}
        />
      </div>
      <div className="mt-3 flex items-start gap-2 rounded-[12px] border border-line bg-text-primary/[0.03] p-3">
        <p className="min-w-0 flex-1 break-all font-mono text-[12px] text-text-primary">
          {link || "Fill in source, medium and campaign to build the link."}
        </p>
        <Button
          size="sm"
          icon={<Copy className="h-3.5 w-3.5" />}
          disabled={!link}
          onClick={() => copy(link, "Link")}
        >
          Copy link
        </Button>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button icon={<Check className="h-4 w-4" />} onClick={() => copy(brief, "Ad-team brief")}>
          Copy brief for the ad team
        </Button>
        <span className="text-[12px] text-text-muted">
          Pixel ID, link and what to set up on their side — ready to paste into an email or chat.
        </span>
      </div>

      <details className="mt-4 rounded-[12px] border border-line px-4 py-3">
        <summary className="cursor-pointer text-[13px] font-medium text-text-primary">
          Test it before the ad goes live
        </summary>
        <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-[12.5px] text-text-muted">
          <li>Paste the Pixel ID, switch the Website on, and save.</li>
          <li>Open the site with the Meta Pixel Helper extension — a green PageView should show.</li>
          <li>
            In Events Manager → Test events, browse a product, add it to the bag and start checkout.
          </li>
          <li>Save the token and test code, then press Send test event — it appears under “Server”.</li>
          <li>
            Place one small real order. The Purchase should appear once, marked as deduplicated (browser + server).
          </li>
        </ol>
      </details>
    </section>
  );
}
