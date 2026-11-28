import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  ArrowLeft,
  Sparkles,
  Send,
  Archive,
  Undo2,
  Trash2,
  Eye,
  EyeOff,
} from "lucide-react";
import { useBreadcrumbs } from "@/stores/breadcrumbs";
import { useAuthStore } from "@/stores/auth";
import { Button, Card, MoneyText, Pill } from "@/components/ui/primitives";
import {
  ErrorState,
  ConfirmDialog,
  NumberField,
  Toggle,
} from "@/components/ui/controls";
import { FormSection, Field } from "@/components/ui/Form";
import {
  useStyledProduct,
  useCreateStyled,
  useUpdateStyled,
  usePublishStyled,
  useUnpublishStyled,
  useSetStyledWebsiteVisibility,
  useRemoveStyled,
  type StyledProduct,
} from "@/lib/catalogue";
import { useAddStyledToCampaign, type Campaign } from "@/lib/campaigns";
import { CampaignPickerDropdown } from "@/components/campaign/CampaignPickerDropdown";
import { useToastStore } from "@/components/notifications/NotificationToast";
import { toastReport } from "@/lib/error-report";
import {
  AvailabilityPill,
  StyledStatusBadge,
  WebsiteHiddenBadge,
} from "./parts";
import { BaseProductPicker } from "./BaseProductPicker";
import { StyledVariantsManager } from "./StyledVariantsManager";
import { StyledProductionManager } from "./StyledProductionManager";
import { AddToCollection } from "./AddToCollection";
import { AddToBundle } from "./AddToBundle";
import { AddToShade } from "./AddToShade";
import { AutoUsdField } from "./AutoUsdField";

function slugify(s: string) {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Detail + create for a styled product. /new renders the create form; an id
 *  renders the editor with publish controls. */
export function StyledProductPage() {
  const { id } = useParams();
  const isNew = !id || id === "new";
  return isNew ? <StyledCreate /> : <StyledDetail id={id!} />;
}

/* ── Create ─────────────────────────────────────────────── */
function StyledCreate() {
  const nav = useNavigate();
  useBreadcrumbs([
    { label: "Catalogue", href: "/catalogue" },
    { label: "New styled" },
  ]);
  const create = useCreateStyled();
  const [baseId, setBaseId] = useState("");
  const [name, setName] = useState("");
  const [retail, setRetail] = useState("");

  const submit = () => {
    if (!baseId || !name.trim()) return;
    create.mutate(
      {
        base_product_id: baseId,
        name: name.trim(),
        slug: slugify(name),
        retail_price_ngn: retail ? Number(retail) : undefined,
      },
      {
        onSuccess: (s) => {
          sessionStorage.setItem("pgh_catalogue_return_styled", s.styled_id);
          nav(`/catalogue/styled/${s.styled_id}`);
        },
      },
    );
  };

  return (
    <div className="max-w-[640px]">
      <BackBar label="New styled product" />
      <Card className="p-5">
        <FormSection title="Basics">
          <Field
            label="Base product"
            hint="the raw base this styling sits on — stock is drawn from here"
          >
            <BaseProductPicker value={baseId} onChange={setBaseId} />
          </Field>
          <Field label="Name">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Bardot Bob — Bridal Edit"
              className="w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50" autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
            />
          </Field>
          <Field
            label="Retail price"
            hint="the styled product's own price (size S); add colours & sizes next"
          >
            <NumberField value={retail} onChange={setRetail} suffix="₦" />
          </Field>
        </FormSection>
        {create.isError && (
          <p className="text-[12px] text-danger mb-3">
            {create.error instanceof Error
              ? create.error.message
              : "Could not create."}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => nav("/catalogue?tab=styled")}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!baseId || !name.trim() || create.isPending}
            onClick={submit}
          >
            {create.isPending ? "Creating…" : "Create draft"}
          </Button>
        </div>
        <p className="text-[11.5px] text-text-faint mt-3">
          New styled products start as a{" "}
          <span className="text-text-primary">draft</span>. Publish from the
          detail screen once reviewed.
        </p>
      </Card>
    </div>
  );
}

/* ── Detail / edit ──────────────────────────────────────── */
function StyledDetail({ id }: { id: string }) {
  const nav = useNavigate();
  const { can } = useAuthStore();
  const styled = useStyledProduct(id);
  useBreadcrumbs([
    { label: "Catalogue", href: "/catalogue" },
    { label: styled.data?.name ?? "Styled product" },
  ]);

  if (styled.isLoading) {
    return (
      <div className="max-w-[860px]">
        <BackBar label="Styled product" />
        <Card className="p-6 h-64 animate-pulse">
          <span />
        </Card>
      </div>
    );
  }
  if (styled.isError || !styled.data) {
    return (
      <div className="max-w-[860px]">
        <BackBar label="Styled product" />
        <ErrorState onRetry={() => styled.refetch()} />
      </div>
    );
  }

  return (
    <StyledEditor
      s={styled.data}
      canPublish={can("catalogue", "approve")}
      canEdit={can("catalogue", "edit")}
      onBack={() => nav("/catalogue?tab=styled")}
    />
  );
}

function StyledEditor({
  s,
  canPublish,
  canEdit,
  onBack,
}: {
  s: StyledProduct;
  canPublish: boolean;
  canEdit: boolean;
  onBack: () => void;
}) {
  const update = useUpdateStyled(s.styled_id);
  const toast = useToastStore();
  const publish = usePublishStyled();
  const unpublish = useUnpublishStyled();
  const setWebsite = useSetStyledWebsiteVisibility();
  const [confirmHide, setConfirmHide] = useState(false);
  const remove = useRemoveStyled();
  const addToCampaign = useAddStyledToCampaign();

  // Public bundles that include this product. A hidden product can't be shown
  // or sold on the website, so these bundles leave the website with it (staff
  // can still sell them). Surfaced in the confirm so it's never a surprise.
  const publicBundles = (s.bundles ?? []).filter((b) => b.is_visible_storefront);

  const applyWebsiteVisibility = (visible: boolean) =>
    setWebsite.mutate(
      { id: s.styled_id, visible },
      {
        onSuccess: () => setConfirmHide(false),
        onError: (err) =>
          toastReport(
            "Catalogue → Styled product",
            visible
              ? "Could not show on website"
              : "Could not hide from website",
            err,
          ),
      },
    );

  // The bases this style actually sells from — the distinct per-size bases of
  // its ACTIVE variants (not just the size-S seed the card used to headline).
  // Grouped by base family (name minus its size suffix) with the sizes it
  // covers, so a multi-size style reads "…HD13x4 — S · M · L" instead of a lone
  // "…- Small". Falls back to the seed base for a variant with no base of its
  // own. `count` is the number of distinct base SKUs behind the style.
  const stockBases = useMemo(() => {
    const ABBR: Record<string, string> = {
      small: "S",
      medium: "M",
      large: "L",
      xl: "XL",
    };
    const ORDER = ["S", "M", "L", "XL"];
    const families = new Map<string, Set<string>>();
    const baseIds = new Set<string>();
    for (const v of s.variants ?? []) {
      if (!v.is_active) continue;
      const name = v.base_product_name ?? s.base_name;
      if (v.base_product_id) baseIds.add(v.base_product_id);
      const m = name.match(/^(.*?)\s*-\s*(small|medium|large|xl)\s*$/i);
      const family = (m ? m[1] : name).trim();
      const size = m ? (ABBR[m[2].toLowerCase()] ?? m[2]) : null;
      if (!families.has(family)) families.set(family, new Set());
      if (size) families.get(family)!.add(size);
    }
    const list = [...families.entries()].map(([family, sizes]) => ({
      family,
      sizes: [...sizes].sort(
        (a, b) => ORDER.indexOf(a) - ORDER.indexOf(b),
      ),
    }));
    return { list, count: baseIds.size };
  }, [s.variants, s.base_name]);

  const [name, setName] = useState(s.name);
  const [campaignFeedback, setCampaignFeedback] = useState<string | null>(null);
  const [shortDesc, setShortDesc] = useState(s.short_description ?? "");
  const [longDesc, setLongDesc] = useState(s.long_description ?? "");
  const [retail, setRetail] = useState(
    s.retail_price_ngn != null ? String(s.retail_price_ngn) : "",
  );
  const [retailUsd, setRetailUsd] = useState(
    s.retail_price_usd != null ? String(s.retail_price_usd) : "",
  );
  const [compareAt, setCompareAt] = useState(
    s.compare_at_price_ngn != null ? String(s.compare_at_price_ngn) : "",
  );
  const [compareAtUsd, setCompareAtUsd] = useState(
    s.compare_at_price_usd != null ? String(s.compare_at_price_usd) : "",
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editingBase, setEditingBase] = useState(false);

  // Seed the editable fields from the server row ONCE per styled product — not
  // on every refetch. Adding a colour/size in the manager below (and any other
  // background refetch) invalidates this product's detail query; without this
  // guard the re-seed would silently revert an in-progress description/price
  // edit, and the next Save would then persist the stale text. That is the
  // reported "I edit the descriptions, save, and they don't appear".
  const seededFor = useRef<string | null>(null);
  useEffect(() => {
    if (seededFor.current === s.styled_id) return;
    seededFor.current = s.styled_id;
    setName(s.name);
    setShortDesc(s.short_description ?? "");
    setLongDesc(s.long_description ?? "");
    setRetail(s.retail_price_ngn != null ? String(s.retail_price_ngn) : "");
    setRetailUsd(s.retail_price_usd != null ? String(s.retail_price_usd) : "");
    setCompareAt(
      s.compare_at_price_ngn != null ? String(s.compare_at_price_ngn) : "",
    );
    setCompareAtUsd(
      s.compare_at_price_usd != null ? String(s.compare_at_price_usd) : "",
    );
  }, [s]);

  const dirty =
    name !== s.name ||
    shortDesc !== (s.short_description ?? "") ||
    longDesc !== (s.long_description ?? "") ||
    retail !== (s.retail_price_ngn != null ? String(s.retail_price_ngn) : "") ||
    retailUsd !==
      (s.retail_price_usd != null ? String(s.retail_price_usd) : "") ||
    compareAt !==
      (s.compare_at_price_ngn != null ? String(s.compare_at_price_ngn) : "") ||
    compareAtUsd !==
      (s.compare_at_price_usd != null ? String(s.compare_at_price_usd) : "");

  const save = () => {
    // Persist exactly the trimmed values we send. On success, snap the local
    // fields to that same payload so the form immediately reads "clean" (Save
    // disables) — visible confirmation the edit took. Storefront reads are live
    // (no publish snapshot/cache), so a saved change ships at once.
    const payload = {
      name: name.trim(),
      short_description: shortDesc.trim() || null,
      long_description: longDesc.trim() || null,
      retail_price_ngn: retail ? Number(retail) : null,
      retail_price_usd: retailUsd ? Number(retailUsd) : null,
      compare_at_price_ngn: compareAt ? Number(compareAt) : null,
      compare_at_price_usd: compareAtUsd ? Number(compareAtUsd) : null,
    };
    update.mutate(payload, {
      onSuccess: () => {
        setName(payload.name);
        setShortDesc(payload.short_description ?? "");
        setLongDesc(payload.long_description ?? "");
        setRetail(
          payload.retail_price_ngn != null
            ? String(payload.retail_price_ngn)
            : "",
        );
        setRetailUsd(
          payload.retail_price_usd != null
            ? String(payload.retail_price_usd)
            : "",
        );
        setCompareAt(
          payload.compare_at_price_ngn != null
            ? String(payload.compare_at_price_ngn)
            : "",
        );
        setCompareAtUsd(
          payload.compare_at_price_usd != null
            ? String(payload.compare_at_price_usd)
            : "",
        );
        toast.add({
          notification_id: crypto.randomUUID(),
          user_id: "",
          business: null,
          type: "catalogue_save_complete",
          priority: "low",
          title: "Changes saved",
          body: `“${payload.name}” has been updated.`,
          reference_type: null,
          reference_id: null,
          action_url: null,
          is_read: false,
          read_at: null,
          created_at: new Date().toISOString(),
        });
      },
      onError: (err) =>
        toastReport("Catalogue → Styled product", "Could not save", err),
    });
  };

  const handleAddToCampaign = (campaign: Campaign) => {
    addToCampaign.mutate(
      { campaignId: campaign.campaign_id, styledId: s.styled_id },
      {
        onSuccess: () => {
          setCampaignFeedback(`Added to "${campaign.name}"`);
          setTimeout(() => setCampaignFeedback(null), 3000);
        },
        onError: (err) => {
          toastReport(
            "Catalogue → Styled product",
            "Could not add to campaign",
            err,
          );
          setCampaignFeedback(
            err instanceof Error ? err.message : "Could not add to campaign.",
          );
          setTimeout(() => setCampaignFeedback(null), 4000);
        },
      },
    );
  };

  return (
    <div className="max-w-[920px]">
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <Button
          variant="ghost"
          size="sm"
          icon={<ArrowLeft className="w-4 h-4" />}
          onClick={onBack}
        >
          Catalogue
        </Button>
        <StyledStatusBadge status={s.status} />
        <WebsiteHiddenBadge s={s} />
        {s.ai_drafted && (
          <Pill tone="accent" dot={false}>
            <Sparkles className="w-3 h-3" /> AI draft
            {s.ai_confidence != null
              ? ` · ${Math.round(s.ai_confidence * 100)}%`
              : ""}
          </Pill>
        )}
        <div className="ml-auto flex items-center gap-2 flex-wrap">
          {campaignFeedback && (
            <span
              className={
                campaignFeedback.startsWith("Added")
                  ? "text-[12px] text-success"
                  : "text-[12px] text-danger"
              }
            >
              {campaignFeedback}
            </span>
          )}
          {canPublish && (
            <CampaignPickerDropdown
              label="Publish to campaign"
              busy={addToCampaign.isPending}
              onSelect={handleAddToCampaign}
            />
          )}
          {canPublish && s.status !== "live" && (
            <Button
              variant="primary"
              size="sm"
              icon={<Send className="w-3.5 h-3.5" />}
              disabled={publish.isPending}
              onClick={() => publish.mutate(s.styled_id)}
            >
              Publish to storefront
            </Button>
          )}
          {canPublish && s.status === "live" && (
            <Button
              size="sm"
              icon={<Undo2 className="w-3.5 h-3.5" />}
              disabled={unpublish.isPending}
              title="Back to draft: off the website AND no longer sellable via order links. To keep selling it without listing it online, switch off “Show on website” below."
              onClick={() => unpublish.mutate({ id: s.styled_id })}
            >
              Unpublish
            </Button>
          )}
          {canPublish && s.status !== "archived" && (
            <Button
              size="sm"
              icon={<Archive className="w-3.5 h-3.5" />}
              disabled={unpublish.isPending}
              onClick={() =>
                unpublish.mutate({ id: s.styled_id, archive: true })
              }
            >
              Archive
            </Button>
          )}
        </div>
      </div>

      {/* Show on website — sold-but-not-listed switch. Only a LIVE product has
          one: drafts/archived aren't sold, so there is nothing to hide. */}
      {s.status === "live" && (
        <Card className="p-4 mb-4 flex items-center gap-4 flex-wrap">
          <span className="grid place-items-center w-10 h-10 rounded-[12px] bg-text-primary/[0.06] text-text-muted shrink-0">
            {s.is_visible_storefront ? (
              <Eye className="w-[18px] h-[18px]" />
            ) : (
              <EyeOff className="w-[18px] h-[18px]" />
            )}
          </span>
          <div className="flex-1 min-w-[220px]">
            <div className="font-display text-[15px]">Show on website</div>
            <div className="text-[12px] text-text-muted leading-relaxed">
              {s.is_visible_storefront
                ? "Customers can find and buy this on the website. Switch it off to keep selling it in Quick Sale, orders and order links without listing it online."
                : "Hidden from the website, its search, collections and shade finder. You can still sell it in Quick Sale, orders, quotes and order links."}
            </div>
          </div>
          <Toggle
            checked={s.is_visible_storefront}
            disabled={!canPublish || setWebsite.isPending}
            ariaLabel="Show on website"
            label={s.is_visible_storefront ? "On website" : "Not on website"}
            onChange={(v) => {
              if (v) applyWebsiteVisibility(true);
              else setConfirmHide(true);
            }}
          />
        </Card>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-4">
        {/* Editor */}
        <Card className="p-5">
          <FormSection title="Listing">
            <Field label="Name">
              <input
                value={name}
                disabled={!canEdit}
                onChange={(e) => setName(e.target.value)}
                className="w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50 disabled:opacity-60" autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
              />
            </Field>
            <Field label="Short description" hint="storefront teaser">
              <textarea
                value={shortDesc}
                disabled={!canEdit}
                onChange={(e) => setShortDesc(e.target.value)}
                rows={2}
                className="w-full px-[13px] py-2.5 rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50 resize-y disabled:opacity-60"
              />
            </Field>
            <Field label="Long description">
              <textarea
                value={longDesc}
                disabled={!canEdit}
                onChange={(e) => setLongDesc(e.target.value)}
                rows={5}
                className="w-full px-[13px] py-2.5 rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50 resize-y disabled:opacity-60"
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Retail price" hint="Naira · size S">
                <NumberField
                  value={retail}
                  onChange={setRetail}
                  suffix="₦"
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Retail price" hint="US Dollar · size S">
                <AutoUsdField
                  ngn={retail}
                  value={retailUsd}
                  onChange={setRetailUsd}
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Compare-at" hint="Naira · was/now">
                <NumberField
                  value={compareAt}
                  onChange={setCompareAt}
                  suffix="₦"
                  disabled={!canEdit}
                />
              </Field>
              <Field label="Compare-at" hint="US Dollar · was/now">
                <AutoUsdField
                  ngn={compareAt}
                  value={compareAtUsd}
                  onChange={setCompareAtUsd}
                  disabled={!canEdit}
                />
              </Field>
            </div>
          </FormSection>

          {canEdit && (
            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text-faint hover:text-danger transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" /> Delete
              </button>
              <Button
                variant="primary"
                size="sm"
                disabled={!dirty || update.isPending}
                onClick={save}
              >
                {update.isPending ? "Saving…" : "Save changes"}
              </Button>
            </div>
          )}
        </Card>

        {/* Summary */}
        <div className="space-y-4">
          <Card className="p-4">
            <div className="micro mb-2">Availability</div>
            <AvailabilityPill availability={s.availability} />
            {s.availability.state === "preorder" && s.availability.message && (
              <p className="text-[11.5px] text-text-faint mt-2">
                {s.availability.message}
              </p>
            )}
          </Card>
          <Card className="p-4">
            <div className="micro mb-1.5">Price</div>
            {s.price_range ? (
              s.price_range.min === s.price_range.max ? (
                <MoneyText ngn={s.price_range.min} className="text-[22px]" />
              ) : (
                <div className="flex items-baseline gap-1.5">
                  <MoneyText ngn={s.price_range.min} className="text-[20px]" />
                  <span className="text-text-faint text-[13px]">–</span>
                  <MoneyText ngn={s.price_range.max} className="text-[16px]" />
                </div>
              )
            ) : s.retail_price_ngn != null ? (
              <MoneyText ngn={s.retail_price_ngn} className="text-[22px]" />
            ) : (
              <span className="text-text-faint text-[13px]">
                Set a retail price
              </span>
            )}
            <p className="text-[11px] text-text-faint mt-1">
              across colours &amp; sizes
            </p>
          </Card>
          <Card className="p-4">
            <div className="flex items-center justify-between mb-1.5">
              <div className="micro">Stock bases</div>
              {canEdit && s.status === "draft" && !editingBase && (
                <button
                  type="button"
                  onClick={() => setEditingBase(true)}
                  className="text-[12px] font-semibold text-accent-glow hover:underline"
                >
                  change seed
                </button>
              )}
            </div>
            {editingBase ? (
              <div>
                <BaseProductPicker
                  value={s.base_product_id}
                  disabled={update.isPending}
                  onChange={(id) => {
                    if (!id || id === s.base_product_id) {
                      setEditingBase(false);
                      return;
                    }
                    // Re-point the styled product at a new base. The server
                    // validates the base and clears the now-stale base_variant_id.
                    update.mutate(
                      { base_product_id: id },
                      { onSuccess: () => setEditingBase(false) },
                    );
                  }}
                />
                <button
                  type="button"
                  onClick={() => setEditingBase(false)}
                  className="mt-1.5 text-[11px] text-text-faint hover:text-text-primary"
                >
                  cancel
                </button>
              </div>
            ) : stockBases.list.length > 0 ? (
              <>
                <div className="text-[11px] text-text-faint mb-1.5">
                  Sells from {stockBases.count} base SKU
                  {stockBases.count === 1 ? "" : "s"} across sizes:
                </div>
                <ul className="flex flex-col gap-1">
                  {stockBases.list.map((b) => (
                    <li key={b.family} className="text-[12.5px] leading-snug">
                      {b.family}
                      {b.sizes.length > 0 && (
                        <span className="text-text-faint">
                          {" "}
                          — {b.sizes.join(" · ")}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="text-[11px] text-text-faint mt-2">
                  price anchor ·{" "}
                  <span className="font-mono text-accent-glow">
                    {s.base_product_code}
                  </span>{" "}
                  (size S)
                  {s.status === "draft"
                    ? ""
                    : " — unpublish to a draft to change"}
                </p>
              </>
            ) : (
              // No active variants yet (a fresh draft) — show the seed base
              // itself, since there are no per-size bases to list.
              <>
                <div className="text-[13px]">{s.base_name}</div>
                <div className="font-mono text-[10.5px] text-accent-glow">
                  {s.base_product_code}
                </div>
                <p className="text-[11px] text-text-faint mt-1.5">
                  wholesale seed base · add colours &amp; sizes, then each draws
                  stock from its own base
                </p>
              </>
            )}
          </Card>
          {canEdit && (
            <Card className="p-4">
              <AddToCollection
                styledId={s.styled_id}
                current={s.collections ?? []}
              />
            </Card>
          )}
          {canEdit && (
            <Card className="p-4">
              <AddToBundle styledId={s.styled_id} current={s.bundles ?? []} />
            </Card>
          )}
          {canEdit && (
            <Card className="p-4">
              <AddToShade styledId={s.styled_id} currentShadeId={s.shade_id} />
            </Card>
          )}
        </div>
      </div>

      {/* Colours + colour×size variants */}
      <div className="mt-4">
        <StyledVariantsManager
          styledId={s.styled_id}
          anchorPrice={s.retail_price_ngn}
          canEdit={canEdit}
        />
      </div>

      {/* Production DNA — how this style is made (Stylist Studio) */}
      <div className="mt-4">
        <StyledProductionManager styledId={s.styled_id} canEdit={canEdit} />
      </div>

      <ConfirmDialog
        open={confirmHide}
        onClose={() => setConfirmHide(false)}
        onConfirm={() => applyWebsiteVisibility(false)}
        title="Hide from the website?"
        message={
          <>
            <p>
              “{s.name}” will disappear from the website — shop, search,
              collections, shade finder and its own page — and customers will
              no longer be able to add it to their bag. Staff can still sell it
              in Quick Sale, orders, quotes and order links. You can turn it
              back on any time.
            </p>
            {publicBundles.length > 0 && (
              <p className="mt-2">
                {publicBundles.length === 1
                  ? "This public bundle includes it and will also leave the website: "
                  : `These ${publicBundles.length} public bundles include it and will also leave the website: `}
                <span className="text-text-primary">
                  {publicBundles.map((b) => b.display_name).join(", ")}
                </span>
                . Staff can still sell them.
              </p>
            )}
          </>
        }
        confirmLabel="Hide from website"
        tone="accent"
        busy={setWebsite.isPending}
      />
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => remove.mutate(s.styled_id, { onSuccess: onBack })}
        title="Delete styled product?"
        message="This moves the styled product, its colours, and all variants to the trash. They can be restored within 15 days — after that they are permanently purged. The base product and its stock are unaffected."
        confirmLabel="Move to trash"
        busy={remove.isPending}
      />
    </div>
  );
}

function BackBar({ label }: { label: string }) {
  const nav = useNavigate();
  return (
    <div className="flex items-center gap-3 mb-4">
      <Button
        variant="ghost"
        size="sm"
        icon={<ArrowLeft className="w-4 h-4" />}
        onClick={() => nav("/catalogue?tab=styled")}
      >
        Catalogue
      </Button>
      <span className="font-display text-lg">{label}</span>
    </div>
  );
}
