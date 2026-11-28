import { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  Gift,
  X,
  Image as ImageIcon,
  Pencil,
  Trash2,
  Upload,
} from "lucide-react";
import { useAddBundleToCampaign, type Campaign } from "@/lib/campaigns";
import { toastReport } from "@/lib/error-report";
import { CampaignPickerDropdown } from "@/components/campaign/CampaignPickerDropdown";
import { cn } from "@/lib/cn";
import {
  Button,
  Card,
  EmptyState,
  MoneyText,
  Pill,
} from "@/components/ui/primitives";
import { ExpandableText } from "@/components/ui/ExpandableText";
import {
  ErrorState,
  DeniedState,
  ConfirmDialog,
  Toggle,
  Select,
  NumberField,
} from "@/components/ui/controls";
import { Modal } from "@/components/ui/Modal";
import { Field } from "@/components/ui/Form";
import { useAuthStore } from "@/stores/auth";
import {
  useBundles,
  useCreateBundle,
  useToggleBundle,
  useUpdateBundle,
  useDeleteBundle,
  useBundle,
  useAddBundleComponent,
  useRemoveBundleComponent,
  useAddStyledToBundle,
  useBaseProducts,
  useUploadCoverImage,
  useAllowBaseInCollectionsBundles,
  type Bundle,
  type BundleComponentInput,
  type BundleCreateInput,
} from "@/lib/catalogue";
import { toViewableImage } from "@/lib/heic";
import { CoverImageEditor } from "./CoverImageEditor";
import { BundleCollageEditor } from "./BundleCollageEditor";
import { BundleProductPicker } from "./BundleProductPicker";
import { AutoUsdField } from "./AutoUsdField";
import { ImportExportControls } from "@/components/catalogue/ImportExportControls";
import {
  computeBundleEconomics,
  componentTotals,
} from "@/lib/bundle-pricing";

const ngn0 = (n: number) =>
  new Intl.NumberFormat("en-NG", { maximumFractionDigits: 0 }).format(
    Math.round(n),
  );

/**
 * Bundles run on the promotional engine in the retention module
 * (bundle_offers), surfaced here as a Catalogue tab. Permissions follow the
 * `retention` key (not catalogue), so the UI gates on those.
 *
 * Pricing in plain terms (owner-confirmed):
 *  • Fixed bundle price — one flat price for the whole bundle.
 *  • % off — take a percentage off the total of everything inside.
 *  • Amount off — take a fixed ₦ amount off EACH unit in the bundle. It scales
 *    with the number of items: "₦35,000 off each" on a 6-piece bundle = ₦210,000.
 */
const PRICING_MODELS = [
  { value: "fixed_bundle_price", label: "Fixed bundle price" },
  { value: "pct_off", label: "% off the bundle total" },
  { value: "amount_off", label: "₦ off each unit" },
];

const PRICING_HELP: Record<string, string> = {
  fixed_bundle_price:
    "One flat price for the whole bundle, whatever it contains.",
  pct_off:
    "Take this percentage off the total of everything in the bundle (scales naturally as you add products).",
  amount_off:
    "Take this fixed ₦ amount off EACH unit in the bundle — it multiplies by the number of items (e.g. ₦35,000 off each on a 6-piece bundle saves ₦210,000).",
};

const inputCls =
  "w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50";

const textareaCls =
  "w-full min-h-[88px] px-[13px] py-[10px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] leading-[1.5] outline-none focus:border-accent/50 resize-y";

function code(name: string) {
  return name
    .toUpperCase()
    .trim()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function BundlesTab() {
  const { can } = useAuthStore();
  const bundles = useBundles();
  const toggle = useToggleBundle();
  const [open, setOpen] = useState(false);
  const [coverFor, setCoverFor] = useState<Bundle | null>(null);
  const [editFor, setEditFor] = useState<Bundle | null>(null);

  if (!can("retention", "view")) {
    return (
      <DeniedState message="Bundles are part of Retention. Ask an admin for Retention access in Org & Workflow." />
    );
  }
  const canCreate = can("retention", "create");
  const canEdit = can("retention", "edit");

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 flex-wrap">
        {canCreate && (
          <ImportExportControls
            label="Bundles"
            templatePath="/catalogue/bundles/import-template"
            exportPath="/catalogue/bundles/export"
            importPath="/catalogue/bundles/import"
            onImported={() => bundles.refetch()}
          />
        )}
        {canCreate && (
          <Button
            size="sm"
            variant="primary"
            className="ml-auto"
            icon={<Plus className="w-3.5 h-3.5" />}
            onClick={() => setOpen(true)}
          >
            New bundle
          </Button>
        )}
      </div>

      {bundles.isLoading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div
              key={i}
              className="glass rounded-[var(--radius)] h-24 animate-pulse"
            />
          ))}
        </div>
      ) : bundles.isError ? (
        <ErrorState onRetry={() => bundles.refetch()} />
      ) : (bundles.data ?? []).length === 0 ? (
        <Card>
          <EmptyState
            icon={<Gift className="w-8 h-8" />}
            title="No bundles yet"
            message="Bundle base products into a promotional offer."
            action={
              canCreate ? (
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setOpen(true)}
                >
                  New bundle
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(bundles.data ?? []).map((b: Bundle) => {
            // USD only means something for a fixed-price bundle (an entered
            // anchor). For amount_off / pct_off the price is computed in NGN, so
            // a stored bundle_price_usd is stale noise (the phantom "$27" that
            // didn't match ₦2,092,000) — show NGN alone there.
            const cardUsd =
              b.pricing_model === "fixed_bundle_price"
                ? (b.bundle_price_usd ?? undefined)
                : undefined;
            return (
              <Card key={b.bundle_id} className="p-4">
              <div className="aspect-[4/5] -mx-4 -mt-4 mb-3 overflow-hidden rounded-t-[var(--radius)] bg-text-primary/[0.04] relative group">
                {b.hero_image_url ? (
                  <img
                    src={b.hero_image_url}
                    alt={b.display_name}
                    loading="lazy"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <div className="w-full h-full grid place-items-center text-text-faint">
                    <ImageIcon className="w-7 h-7" />
                  </div>
                )}
                {canEdit && (
                  <button
                    onClick={() => setCoverFor(b)}
                    className="absolute top-2 right-2 inline-flex items-center gap-1 px-2.5 h-8 md:h-7 rounded-[8px] text-[11px] font-semibold dropglass text-text-primary opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity"
                  >
                    <Pencil className="w-3 h-3" /> Cover
                  </button>
                )}
              </div>
              <div className="flex items-start justify-between gap-2 mb-1">
                <div className="min-w-0">
                  <ExpandableText
                    text={b.display_name}
                    className="text-[15px] font-display"
                  />
                  <div className="font-mono text-[10.5px] text-accent-glow">
                    {b.bundle_code}
                  </div>
                </div>
                {canEdit ? (
                  <Toggle
                    checked={b.is_active}
                    onChange={(v) =>
                      toggle.mutate({ id: b.bundle_id, is_active: v })
                    }
                  />
                ) : (
                  <Pill tone={b.is_active ? "success" : "neutral"} dot={false}>
                    {b.is_active ? "Active" : "Off"}
                  </Pill>
                )}
              </div>
              <div className="flex items-center gap-2 mt-2 flex-wrap">
                <Pill tone="info" dot={false}>
                  {b.pricing_model.replace(/_/g, " ")}
                </Pill>
                {b.effective_price_ngn != null && b.effective_price_ngn > 0 ? (
                  <>
                    <MoneyText
                      ngn={b.effective_price_ngn}
                      usd={cardUsd}
                      className="text-[14px]"
                    />
                    {b.discount_ngn != null &&
                      b.discount_ngn > 0 &&
                      b.component_subtotal_ngn != null && (
                        <>
                          <MoneyText
                            ngn={b.component_subtotal_ngn}
                            className="text-[11px] text-text-faint line-through"
                          />
                          <Pill tone="success" dot={false}>
                            Save ₦{ngn0(b.discount_ngn)}
                          </Pill>
                        </>
                      )}
                  </>
                ) : (
                  b.bundle_price_ngn != null && (
                    <MoneyText
                      ngn={b.bundle_price_ngn}
                      usd={cardUsd}
                      className="text-[14px]"
                    />
                  )
                )}
              </div>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => setEditFor(b)}
                  className="mt-3 inline-flex items-center gap-1 text-[11.5px] font-semibold text-accent-glow"
                >
                  <Pencil className="w-3 h-3" /> Edit & manage products
                </button>
              )}
              </Card>
            );
          })}
        </div>
      )}

      <CreateBundleModal open={open} onClose={() => setOpen(false)} />
      <BundleCoverModal bundle={coverFor} onClose={() => setCoverFor(null)} />
      <BundleEditorModal bundle={editFor} onClose={() => setEditFor(null)} />
    </div>
  );
}

function BundleCoverModal({
  bundle,
  onClose,
}: {
  bundle: Bundle | null;
  onClose: () => void;
}) {
  const update = useUpdateBundle();
  if (!bundle) return null;
  const save = (url: string | null) =>
    update.mutate(
      { id: bundle.bundle_id, patch: { hero_image_url: url } },
      { onSuccess: onClose },
    );
  return (
    <Modal open onClose={onClose} title={`Cover — ${bundle.display_name}`}>
      <div className="space-y-5">
        <BundleCollageEditor bundleId={bundle.bundle_id} />
        <div className="flex items-center gap-3">
          <div className="h-px flex-1 bg-line" />
          <span className="micro">or set it yourself</span>
          <div className="h-px flex-1 bg-line" />
        </div>
        <CoverImageEditor
          value={bundle.hero_image_url}
          referenceType="bundle"
          referenceId={bundle.bundle_id}
          onChange={save}
        />
      </div>
    </Modal>
  );
}

/** Full editor: rename, change pricing (NGN + USD), add/remove products, delete. */
function BundleEditorModal({
  bundle,
  onClose,
}: {
  bundle: Bundle | null;
  onClose: () => void;
}) {
  const detail = useBundle(bundle?.bundle_id ?? null);
  const update = useUpdateBundle();
  const del = useDeleteBundle();
  const addComp = useAddBundleComponent(bundle?.bundle_id ?? "");
  const addStyled = useAddStyledToBundle();
  const removeComp = useRemoveBundleComponent(bundle?.bundle_id ?? "");
  const bases = useBaseProducts();
  const allowBase = useAllowBaseInCollectionsBundles();
  const addToCampaign = useAddBundleToCampaign();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [model, setModel] = useState("fixed_bundle_price");
  const [priceNgn, setPriceNgn] = useState("");
  const [priceUsd, setPriceUsd] = useState("");
  const [amount, setAmount] = useState("");
  const [pick, setPick] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [campaignFeedback, setCampaignFeedback] = useState<string | null>(null);

  const handleAddToCampaign = (campaign: Campaign) => {
    if (!bundle) return;
    addToCampaign.mutate(
      {
        campaignId: campaign.campaign_id,
        campaignSlug: campaign.slug,
        bundleOfferId: bundle.bundle_id,
      },
      {
        onSuccess: () => {
          setCampaignFeedback(`Added to "${campaign.name}"`);
          setTimeout(() => setCampaignFeedback(null), 3000);
        },
        onError: (err) => {
          toastReport("Catalogue → Bundles", "Add to campaign", err);
          setCampaignFeedback(
            err instanceof Error ? err.message : "Could not add to campaign.",
          );
          setTimeout(() => setCampaignFeedback(null), 4000);
        },
      },
    );
  };

  useEffect(() => {
    if (bundle) {
      setName(bundle.display_name);
      setDescription(bundle.description ?? "");
      setModel(bundle.pricing_model);
      setPriceNgn(
        bundle.bundle_price_ngn != null ? String(bundle.bundle_price_ngn) : "",
      );
      setPriceUsd(
        bundle.bundle_price_usd != null ? String(bundle.bundle_price_usd) : "",
      );
      // pct_off stores a fraction (0.10) — show it as a whole percent.
      setAmount(
        bundle.discount_value != null
          ? String(
              bundle.pricing_model === "pct_off"
                ? bundle.discount_value * 100
                : bundle.discount_value,
            )
          : "",
      );
      setPick("");
    }
  }, [bundle]);

  // Memoised so the live-economics hook has a stable dependency, and so both
  // run before the early return (hooks must never be conditional).
  const components = useMemo(
    () => detail.data?.components ?? [],
    [detail.data],
  );
  const num = amount ? Number(amount) : 0;
  // Live economics from the CURRENT form state (model + discount input +
  // components), so the price + saving react the instant you change the
  // discount or add a product — before Save round-trips. Mirrors the backend's
  // computeBundleEconomics so the preview equals what's stored / charged.
  const live = useMemo(() => {
    const { subtotal, units } = componentTotals(components);
    return computeBundleEconomics({
      pricing_model: model,
      discount_value: model === "pct_off" ? num / 100 : num,
      bundle_price_ngn: priceNgn ? Number(priceNgn) : 0,
      subtotal_ngn: subtotal,
      units,
    });
  }, [components, model, num, priceNgn]);

  if (!bundle) return null;

  const componentIds = new Set(components.map((c) => c.product_id));
  const componentStyledIds = new Set(
    components
      .map((c) => c.styled_id)
      .filter((id): id is string => !!id),
  );
  const pickOptions = allowBase
    ? [
        { value: "", label: "Add a base product…" },
        ...(bases.data ?? [])
          .filter((b) => !componentIds.has(b.product_id))
          .map((b) => ({
            value: b.product_id,
            label: `${b.name} · ${b.product_code}`,
          })),
      ]
    : [];

  const saveMeta = () => {
    const num = amount ? Number(amount) : undefined;
    const patch: Partial<Bundle> = {
      display_name: name.trim(),
      description: description.trim() || null,
      pricing_model: model,
    };
    if (model === "fixed_bundle_price") {
      patch.bundle_price_ngn = priceNgn ? Number(priceNgn) : 0;
      patch.bundle_price_usd = priceUsd ? Number(priceUsd) : null;
    } else if (model === "pct_off") {
      patch.discount_value = (num ?? 0) / 100;
    } else if (model === "amount_off") {
      patch.discount_value = num ?? 0;
    }
    update.mutate({ id: bundle.bundle_id, patch });
  };

  const add = (productId: string) => {
    if (!productId) return;
    addComp.mutate({ product_id: productId, quantity: 1, role: "core" });
    setPick("");
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit — ${bundle.display_name}`}
      footer={
        <>
          <button
            onClick={() => setConfirmDelete(true)}
            className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text-faint hover:text-danger transition-colors mr-auto"
          >
            <Trash2 className="w-3.5 h-3.5" /> Delete bundle
          </button>
          <CampaignPickerDropdown
            label="Add to campaign"
            busy={addToCampaign.isPending}
            onSelect={handleAddToCampaign}
          />
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!name.trim() || update.isPending}
            onClick={saveMeta}
          >
            {update.isPending ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {campaignFeedback && (
          <div
            className={cn(
              "rounded-[10px] px-3 py-2 text-[12px] font-medium",
              campaignFeedback.startsWith("Added")
                ? "bg-success/10 text-success"
                : "bg-danger/10 text-danger",
            )}
          >
            {campaignFeedback}
          </div>
        )}
        <Field label="Display name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputCls} autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
          />
        </Field>
        <Field label="Description" hint="shown on the storefront — optional">
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={1000}
            rows={3}
            placeholder="Tell the story of this bundle…"
            className={textareaCls}
          />
        </Field>
        <Field label="Pricing model">
          <Select value={model} onChange={setModel} options={PRICING_MODELS} />
        </Field>
        <p className="text-[11.5px] text-accent-glow font-medium -mt-1">
          {PRICING_HELP[model]}
        </p>

        {model === "fixed_bundle_price" ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Bundle price" hint="Naira">
              <NumberField value={priceNgn} onChange={setPriceNgn} suffix="₦" />
            </Field>
            <Field label="Bundle price" hint="US Dollar">
              <AutoUsdField ngn={priceNgn} value={priceUsd} onChange={setPriceUsd} />
            </Field>
          </div>
        ) : (
          <Field
            label={model === "pct_off" ? "Discount percentage" : "Discount amount"}
            hint={model === "pct_off" ? "percent off the total" : "₦ off each unit (× number of items)"}
          >
            <NumberField
              value={amount}
              onChange={setAmount}
              suffix={model === "pct_off" ? "%" : "₦"}
            />
          </Field>
        )}

        {components.length > 0 && (
          <div className="rounded-[12px] border border-line bg-text-primary/[0.03] p-3 space-y-1.5">
            <div className="flex items-center justify-between text-[12px] text-text-faint">
              <span>Components total</span>
              <MoneyText ngn={live.subtotal} className="text-[12px]" />
            </div>
            {live.discount > 0 && (
              <div className="flex items-center justify-between text-[12px] text-text-faint">
                <span>
                  {model === "amount_off"
                    ? `Discount · ₦${ngn0(num)} × ${live.units}`
                    : model === "pct_off"
                      ? `Discount · ${num}%`
                      : "Discount"}
                </span>
                <span className="text-accent-glow inline-flex items-center gap-0.5">
                  −<MoneyText ngn={live.discount} className="text-[12px] text-accent-glow" />
                </span>
              </div>
            )}
            <div className="h-px bg-line my-0.5" />
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-semibold">Bundle price</span>
              <div className="flex items-center gap-2">
                {live.discount > 0 && (
                  <MoneyText
                    ngn={live.subtotal}
                    className="text-[11px] text-text-faint line-through"
                  />
                )}
                <MoneyText ngn={live.effective} className="text-[16px] font-semibold" />
              </div>
            </div>
            {live.discount > 0 && (
              <div className="text-right text-[11px] text-success">
                Save ₦{ngn0(live.discount)}
              </div>
            )}
          </div>
        )}

        <div>
          <div className="flex items-center justify-between mb-2">
            <div className="micro">Products in this bundle</div>
          </div>
          <div className="space-y-2">
            <BundleProductPicker
              existingStyledIds={componentStyledIds}
              busy={addStyled.isPending}
              onAdd={async (items) => {
                await Promise.all(
                  items.map((it) =>
                    addStyled.mutateAsync({
                      bundleId: bundle.bundle_id,
                      styledId: it.styled_id,
                    }),
                  ),
                );
              }}
            />
            {allowBase && (
              <Select value={pick} onChange={add} options={pickOptions} />
            )}
          </div>
          <div className="mt-3 space-y-2">
            {detail.isLoading ? (
              <div className="h-10 rounded-[11px] bg-text-primary/[0.05] animate-pulse" />
            ) : components.length === 0 ? (
              <p className="text-[11.5px] text-text-faint">
                No products yet. A bundle needs at least one product.
              </p>
            ) : (
              components.map((c) => (
                <div
                  key={c.bundle_product_id}
                  className="flex items-center gap-2 rounded-[11px] border border-line bg-text-primary/[0.03] px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <ExpandableText
                      text={c.styled_name ?? c.product_name ?? c.product_code ?? "Product"}
                      className="w-full text-[13px]"
                    />
                    <div className="flex items-center gap-1.5 text-[11px] text-text-faint">
                      {c.styled_name && <Pill tone="accent" dot={false}>styled</Pill>}
                      {c.quantity > 1 && <span>× {c.quantity}</span>}
                    </div>
                  </div>
                  {c.unit_price_ngn != null && (
                    <MoneyText
                      ngn={c.unit_price_ngn}
                      className="text-[12px] text-text-faint"
                    />
                  )}
                  <button
                    onClick={() => removeComp.mutate(c.bundle_product_id)}
                    disabled={removeComp.isPending}
                    className="grid place-items-center w-7 h-7 rounded-[8px] text-text-faint hover:text-danger hover:bg-danger/10 transition-colors"
                    aria-label="Remove product"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() =>
          del.mutate(bundle.bundle_id, {
            onSuccess: () => {
              setConfirmDelete(false);
              onClose();
            },
          })
        }
        title="Delete bundle?"
        message="This removes the bundle offer. The base products inside it are not affected."
        confirmLabel="Delete"
        busy={del.isPending}
      />
    </Modal>
  );
}

function CreateBundleModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const create = useCreateBundle();
  const upload = useUploadCoverImage();
  const update = useUpdateBundle();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [model, setModel] = useState("fixed_bundle_price");
  const [amount, setAmount] = useState("");
  const [amountUsd, setAmountUsd] = useState("");
  const [components, setComponents] = useState<
    { styled_id: string; name: string; quantity: number }[]
  >([]);
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [coverPreview, setCoverPreview] = useState<string | null>(null);
  const coverFileRef = useRef<HTMLInputElement>(null);

  const reset = () => {
    setName("");
    setDescription("");
    setAmount("");
    setAmountUsd("");
    setModel("fixed_bundle_price");
    setComponents([]);
    setCoverFile(null);
    if (coverPreview) URL.revokeObjectURL(coverPreview);
    setCoverPreview(null);
  };

  const addProducts = (items: { styled_id: string; name: string }[]) =>
    setComponents((prev) => {
      const have = new Set(prev.map((c) => c.styled_id));
      const fresh = items
        .filter((it) => !have.has(it.styled_id))
        .map((it) => ({ styled_id: it.styled_id, name: it.name, quantity: 1 }));
      return [...prev, ...fresh];
    });

  const setQty = (styledId: string, qty: number) =>
    setComponents((prev) =>
      prev.map((c) =>
        c.styled_id === styledId ? { ...c, quantity: Math.max(1, qty) } : c,
      ),
    );

  const removeComponent = (styledId: string) =>
    setComponents((prev) => prev.filter((c) => c.styled_id !== styledId));

  const canSubmit = !!name.trim() && components.length > 0 && !create.isPending;

  const submit = () => {
    if (!name.trim() || components.length === 0) return;
    const num = amount ? Number(amount) : undefined;
    const payloadComponents: BundleComponentInput[] = components.map((c) => ({
      styled_id: c.styled_id,
      quantity: c.quantity,
      role: "core",
    }));
    const payload: BundleCreateInput = {
      bundle_code: code(name),
      display_name: name.trim(),
      description: description.trim() || undefined,
      pricing_model: model,
      components: payloadComponents,
    };
    if (model === "fixed_bundle_price") {
      payload.bundle_price_ngn = num ?? 0;
      payload.bundle_price_usd = amountUsd ? Number(amountUsd) : undefined;
    } else if (model === "pct_off") {
      // priceBundle expects a FRACTION (0.10 for 10%), not a whole percent.
      payload.discount_value = (num ?? 0) / 100;
    } else {
      payload.discount_value = num ?? 0;
    }
    create.mutate(payload, {
      onSuccess: (bundle) => {
        if (coverFile) {
          upload.mutate(
            {
              file: coverFile,
              reference_type: "bundle",
              reference_id: bundle.bundle_id,
            },
            {
              onSuccess: (res) => {
                update.mutate({
                  id: bundle.bundle_id,
                  patch: { hero_image_url: res.cdn_url },
                });
              },
            },
          );
        }
        reset();
        onClose();
      },
    });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New bundle"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!canSubmit}
            onClick={submit}
          >
            {create.isPending ? "Creating…" : "Create"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Display name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputCls} autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
          />
        </Field>

        <Field label="Description" hint="shown on the storefront — optional">
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={1000}
            rows={3}
            placeholder="Tell the story of this bundle…"
            className={textareaCls}
          />
        </Field>

        <Field label="Cover image" hint="optional">
          <div className="space-y-2">
            {coverPreview ? (
              <div className="relative aspect-[16/9] rounded-[11px] overflow-hidden border border-line">
                <img
                  src={coverPreview}
                  alt="Cover preview"
                  className="w-full h-full object-cover"
                />
                <button
                  type="button"
                  onClick={() => {
                    URL.revokeObjectURL(coverPreview);
                    setCoverFile(null);
                    setCoverPreview(null);
                  }}
                  className="absolute top-2 right-2 grid place-items-center w-6 h-6 rounded-full bg-black/60 text-white hover:bg-black/80 transition-colors"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => coverFileRef.current?.click()}
                className="w-full h-[72px] rounded-[11px] border border-dashed border-line hover:border-accent/60 flex flex-col items-center justify-center gap-1 text-text-faint hover:text-accent-glow transition-colors"
              >
                <Upload className="w-4 h-4" />
                <span className="text-[11.5px]">Choose cover image</span>
              </button>
            )}
            <input
              ref={coverFileRef}
              type="file"
              accept="image/*,.heic,.heif"
              hidden
              onChange={async (e) => {
                const picked = e.target.files?.[0];
                e.target.value = "";
                if (!picked) return;
                // Convert HEIC → JPEG client-side so the preview renders on
                // non-Safari browsers; the converted file is what we upload.
                const file = await toViewableImage(picked);
                setCoverFile(file);
                setCoverPreview(URL.createObjectURL(file));
              }}
            />
          </div>
        </Field>

        <Field label="Pricing model">
          <Select value={model} onChange={setModel} options={PRICING_MODELS} />
        </Field>
        <p className="text-[11.5px] text-accent-glow font-medium -mt-1">
          {PRICING_HELP[model]}
        </p>

        {model === "fixed_bundle_price" ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Bundle price" hint="Naira">
              <NumberField value={amount} onChange={setAmount} suffix="₦" />
            </Field>
            <Field label="Bundle price" hint="US Dollar">
              <AutoUsdField
                ngn={amount}
                value={amountUsd}
                onChange={setAmountUsd}
              />
            </Field>
          </div>
        ) : (
          <Field
            label={model === "pct_off" ? "Discount percentage" : "Discount amount"}
            hint={
              model === "pct_off" ? "percent off the total" : "flat ₦ off the bundle"
            }
          >
            <NumberField
              value={amount}
              onChange={setAmount}
              suffix={model === "pct_off" ? "%" : "₦"}
            />
          </Field>
        )}

        <Field label="Styled products in this bundle" hint="at least one">
          <BundleProductPicker
            existingStyledIds={new Set(components.map((c) => c.styled_id))}
            onAdd={addProducts}
          />
        </Field>

        {components.length > 0 && (
          <div className="space-y-2">
            {components.map((c) => (
              <div
                key={c.styled_id}
                className="flex items-center gap-2 rounded-[11px] border border-line bg-text-primary/[0.03] px-3 py-2"
              >
                <ExpandableText
                  text={c.name}
                  className="min-w-0 w-auto flex-1 text-[13px]"
                />
                <input
                  type="number"
                  min={1}
                  value={c.quantity}
                  onChange={(e) => setQty(c.styled_id, Number(e.target.value))}
                  className="w-14 h-8 px-2 rounded-[8px] bg-text-primary/[0.05] border border-line text-text-primary text-[12px] text-center outline-none focus:border-accent/50"
                  aria-label="Quantity" autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
                />
                <button
                  onClick={() => removeComponent(c.styled_id)}
                  className="grid place-items-center w-7 h-7 rounded-[8px] text-text-faint hover:text-danger hover:bg-danger/10 transition-colors"
                  aria-label="Remove product"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        {components.length === 0 && (
          <p className="text-[11.5px] text-text-faint">
            Search and pick styled products for this bundle. A bundle needs at
            least one.
          </p>
        )}

        {create.isError && (
          <p className="text-[12px] text-danger">
            {create.error instanceof Error
              ? create.error.message
              : "Could not create bundle."}
          </p>
        )}
      </div>
    </Modal>
  );
}
