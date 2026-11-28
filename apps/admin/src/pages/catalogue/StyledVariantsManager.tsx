import { useState } from "react";
import {
  Plus,
  Trash2,
  ImagePlus,
  Wand2,
  Palette,
  Video,
  Star,
  Undo2,
  Archive,
} from "lucide-react";
import { formatDate } from "@/lib/format";
import { Button, Card, MoneyText, Pill } from "@/components/ui/primitives";
import { ExpandableText } from "@/components/ui/ExpandableText";
import { cn } from "@/lib/cn";
import {
  NumberField,
  Toggle,
  MultiSelect,
  ConfirmDialog,
  Select,
} from "@/components/ui/controls";
import {
  useStyledProduct,
  useUpdateStyled,
  useStyledColours,
  useCreateColour,
  useUpdateColour,
  useDeleteColour,
  useColourImages,
  useAddColourImage,
  useRemoveColourImage,
  useStyledVariants,
  useBulkCreateVariants,
  useUpdateStyledVariant,
  useDeleteStyledVariant,
  useSizeConfig,
  useStyledProductTrash,
  useRestoreColour,
  useRestoreStyledVariant,
  type StyledColour,
  type StyledVariant,
} from "@/lib/catalogue";
import { UploadProgress } from "@/components/ui/UploadProgress";
import { useUploadProgress } from "@/lib/use-upload";
import { BrandedImageUpload } from "@/components/catalogue/BrandedImageUpload";
import { Modal } from "@/components/ui/Modal";
import { BaseProductPicker } from "./BaseProductPicker";
import { AutoUsdField } from "./AutoUsdField";

/**
 * Colour + size management for a styled product (catalogue PR).
 *
 * Colours each own their own gallery (2–3 minimum, up to MAX_COLOUR_IMAGES)
 * and an optional video / IG link, plus an optional per-colour price bump. The
 * colour × size matrix is generated in bulk; each variant's retail = the
 * styled anchor + colour premium + size premium, unless hand-overridden.
 */

/** Storefront gallery ceiling per colour/variant (mirrors the API cap). */
const MAX_COLOUR_IMAGES = 10;
export function StyledVariantsManager({
  styledId,
  anchorPrice,
  canEdit,
}: {
  styledId: string;
  anchorPrice: number | null;
  canEdit: boolean;
}) {
  const colours = useStyledColours(styledId);
  const variants = useStyledVariants(styledId);
  const styled = useStyledProduct(styledId);
  const setStyled = useUpdateStyled(styledId);
  const primaryImageId = styled.data?.primary_image_id ?? null;
  const setPrimary = (image_id: string) =>
    setStyled.mutate({ primary_image_id: image_id });

  return (
    <div className="space-y-4">
      <ColoursCard
        styledId={styledId}
        canEdit={canEdit}
        colours={colours.data ?? []}
        primaryImageId={primaryImageId}
        onSetPrimary={setPrimary}
      />
      <VariantsCard
        styledId={styledId}
        canEdit={canEdit}
        anchorPrice={anchorPrice}
        colours={colours.data ?? []}
        variants={variants.data ?? []}
        laceOptions={
          (styled.data?.lace_size_codes?.length
            ? styled.data.lace_size_codes
            : styled.data?.base_lace_size_codes) ?? []
        }
      />
      {canEdit && <ProductTrashCard styledId={styledId} />}
    </div>
  );
}

/* ── Colours ─────────────────────────────────────────────── */
function ColoursCard({
  styledId,
  canEdit,
  colours,
  primaryImageId,
  onSetPrimary,
}: {
  styledId: string;
  canEdit: boolean;
  colours: StyledColour[];
  primaryImageId: string | null;
  onSetPrimary: (imageId: string) => void;
}) {
  const create = useCreateColour(styledId);
  const [name, setName] = useState("");
  const [hex, setHex] = useState("#1B1B1B");
  const [premium, setPremium] = useState("");
  const [premiumUsd, setPremiumUsd] = useState("");

  const add = () => {
    if (!name.trim()) return;
    create.mutate(
      {
        name: name.trim(),
        hex: hex || null,
        premium_ngn: premium ? Number(premium) : 0,
        premium_usd: premiumUsd.trim() === "" ? null : Number(premiumUsd) || 0,
        is_default: colours.length === 0,
      },
      {
        onSuccess: () => {
          setName("");
          setPremium("");
          setPremiumUsd("");
        },
      },
    );
  };

  return (
    <Card className="p-5">
      <div className="flex items-center gap-2 mb-1">
        <Palette className="w-4 h-4 text-accent-glow" />
        <h3 className="font-display text-[15px]">Colours</h3>
        <span className="text-[11.5px] text-text-faint">
          each colour carries its own pictures
        </span>
      </div>

      {colours.length === 0 && (
        <p className="text-[12.5px] text-text-muted my-3">
          No colours yet. Add the first colour (e.g. <em>Natural Black</em>),
          then upload its pictures (2–3 minimum, up to {MAX_COLOUR_IMAGES}) and
          an optional video.
        </p>
      )}

      <div className="space-y-3 mt-3">
        {colours.map((c) => (
          <ColourRow
            key={c.colour_id}
            styledId={styledId}
            colour={c}
            canEdit={canEdit}
            primaryImageId={primaryImageId}
            onSetPrimary={onSetPrimary}
          />
        ))}
      </div>

      {canEdit && (
        <div className="mt-4 pt-4 border-t hairline">
          <div className="flex flex-wrap items-end gap-2.5">
            <label className="flex items-center gap-2">
              <input
                type="color"
                value={hex}
                onChange={(e) => setHex(e.target.value)}
                className="w-9 h-9 rounded-[9px] border border-line bg-transparent cursor-pointer"
                aria-label="Colour swatch"
              />
            </label>
            <div className="flex-1 min-w-[160px]">
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && add()}
                placeholder="Colour name (e.g. Dark Copper)"
                className="w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50" autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
              />
            </div>
            <div className="w-[140px]">
              <NumberField
                value={premium}
                onChange={setPremium}
                suffix="₦+"
                placeholder="₦ premium"
              />
            </div>
            <div className="w-[130px]">
              <AutoUsdField
                ngn={premium}
                value={premiumUsd}
                onChange={setPremiumUsd}
                suffix="$+"
                placeholder="$ premium"
                compact
              />
            </div>
            <Button
              size="sm"
              variant="primary"
              icon={<Plus className="w-3.5 h-3.5" />}
              disabled={!name.trim() || create.isPending}
              onClick={add}
            >
              Add colour
            </Button>
          </div>
          <p className="text-[11px] text-text-faint mt-2">
            Leave the premium at 0 to price a colour the same as the rest. Set
            it (e.g. blonde, highlights) to charge more for that colour across
            every size. The $ premium is independent — set it for USD-priced
            products, leave blank to skip.
          </p>
        </div>
      )}
    </Card>
  );
}

function ColourRow({
  styledId,
  colour,
  canEdit,
  primaryImageId,
  onSetPrimary,
}: {
  styledId: string;
  colour: StyledColour;
  canEdit: boolean;
  primaryImageId: string | null;
  onSetPrimary: (imageId: string) => void;
}) {
  const images = useColourImages(styledId, colour.colour_id);
  const addImage = useAddColourImage(styledId, colour.colour_id);
  const { progress, run } = useUploadProgress();
  const removeImage = useRemoveColourImage(styledId, colour.colour_id);
  const update = useUpdateColour(styledId);
  const del = useDeleteColour(styledId);
  const [addOpen, setAddOpen] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [igUrl, setIgUrl] = useState(colour.external_video_url ?? "");
  const [editName, setEditName] = useState(colour.name);
  const [editHex, setEditHex] = useState(colour.hex ?? "#1B1B1B");
  const [editPremiumNgn, setEditPremiumNgn] = useState(
    String(colour.premium_ngn ?? 0),
  );
  const [editPremiumUsd, setEditPremiumUsd] = useState(
    colour.premium_usd != null ? String(colour.premium_usd) : "",
  );
  const premiumDirty =
    editPremiumNgn !== String(colour.premium_ngn ?? 0) ||
    editPremiumUsd !== (colour.premium_usd != null ? String(colour.premium_usd) : "");

  const imgs = images.data ?? [];

  // The branded-upload modal hands back one finished image (natural, or the
  // subject dropped onto a brand colour); push it through the normal
  // colour-image endpoint, reusing the shared progress bar.
  const onBrandedComplete = async (f: File) => {
    await run((onProgress) => addImage.mutateAsync({ file: f, onProgress }));
  };

  return (
    <div className="rounded-[12px] border border-line p-3">
      <div className="flex items-center gap-2.5">
        <span
          className="w-6 h-6 rounded-full border border-line shrink-0"
          style={{ background: colour.hex ?? "transparent" }}
        />
        <div className="flex-1 min-w-0">
          <div className="text-[13.5px] font-semibold truncate flex items-center gap-2">
            {colour.name}
            {colour.is_default && <Pill tone="neutral">default</Pill>}
            {Number(colour.premium_ngn) > 0 && (
              <span className="text-[11px] text-accent-glow">
                +₦{Number(colour.premium_ngn).toLocaleString()}
              </span>
            )}
            {colour.premium_usd != null && Number(colour.premium_usd) > 0 && (
              <span className="text-[11px] text-accent-glow">
                +${Number(colour.premium_usd).toLocaleString()}
              </span>
            )}
          </div>
          <div className="text-[11px] text-text-faint flex items-center gap-2 flex-wrap">
            <span>
              {imgs.length} picture{imgs.length === 1 ? "" : "s"}
            </span>
            {imgs.length < 2 && <span className="text-warn">· add 2–3</span>}
            {(colour.external_video_url || colour.video_url) && (
              <span className="inline-flex items-center gap-1 text-accent-glow">
                <Video className="w-3 h-3" /> video
              </span>
            )}
          </div>
        </div>
        {canEdit && (
          <>
            <button
              onClick={() => setExpanded((v) => !v)}
              className="text-[12px] font-semibold text-text-muted hover:text-text-primary px-2 h-8 rounded-[9px] hover:bg-text-primary/[0.06]"
            >
              {expanded ? "Done" : "Edit"}
            </button>
            <button
              onClick={() => setConfirmDel(true)}
              className="text-text-faint hover:text-danger p-1.5 rounded-[9px] hover:bg-danger/10"
              aria-label="Delete colour"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </>
        )}
      </div>

      {/* Thumbnails */}
      <div className="flex flex-wrap gap-2 mt-3">
        {imgs.map((im) => {
          const isPrimary = im.image_id === primaryImageId;
          return (
            <div key={im.image_id} className="relative group">
              <img
                src={im.cdn_url ?? ""}
                alt={im.alt_text ?? colour.name}
                className={cn(
                  "w-16 h-16 rounded-[10px] object-cover border",
                  isPrimary
                    ? "border-accent ring-2 ring-accent/50"
                    : "border-line",
                )}
              />
              {canEdit && (
                <button
                  onClick={() => onSetPrimary(im.image_id)}
                  className={cn(
                    "absolute -top-1.5 -left-1.5 w-5 h-5 grid place-items-center rounded-full transition-opacity",
                    isPrimary
                      ? "bg-accent text-white opacity-100"
                      : "bg-text-primary/70 text-white opacity-0 group-hover:opacity-100",
                  )}
                  title={isPrimary ? "Module primary" : "Set as module primary"}
                >
                  <Star
                    className="w-3 h-3"
                    fill={isPrimary ? "currentColor" : "none"}
                  />
                </button>
              )}
              {canEdit && (
                <button
                  onClick={() => removeImage.mutate(im.image_id)}
                  className="absolute -top-1.5 -right-1.5 w-5 h-5 grid place-items-center rounded-full bg-danger text-white opacity-0 group-hover:opacity-100 transition-opacity"
                  aria-label="Remove picture"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          );
        })}
        {canEdit && imgs.length < MAX_COLOUR_IMAGES && (
          <button
            onClick={() => setAddOpen(true)}
            disabled={addImage.isPending}
            className="w-16 h-16 rounded-[10px] border border-dashed border-line grid place-items-center text-text-faint hover:text-accent-glow hover:border-accent/40 transition-colors"
            aria-label="Add picture"
          >
            {addImage.isPending ? (
              <span className="text-[10px]">…</span>
            ) : (
              <ImagePlus className="w-5 h-5" />
            )}
          </button>
        )}
      </div>
      {canEdit && (
        <BrandedImageUpload
          open={addOpen}
          onClose={() => setAddOpen(false)}
          onComplete={onBrandedComplete}
          title={`Add a picture — ${colour.name}`}
        />
      )}
      <UploadProgress value={progress} className="mt-2" />
      {canEdit && (
        <p className="text-[11px] text-text-faint mt-1.5">
          {imgs.length >= MAX_COLOUR_IMAGES
            ? `Gallery full (${MAX_COLOUR_IMAGES}). Remove a picture to add another.`
            : `Add as many angles as you like — up to ${MAX_COLOUR_IMAGES} per colour.`}
        </p>
      )}

      {/* Video — always available (the storefront shows it on the colour) */}
      {canEdit && (
        <div className="mt-3">
          <label className="micro block mb-1 flex items-center gap-1.5">
            <Video className="w-3.5 h-3.5" /> Video / Instagram link (optional)
          </label>
          <div className="flex gap-2">
            <input
              value={igUrl}
              onChange={(e) => setIgUrl(e.target.value)}
              placeholder="Paste a YouTube / Instagram / TikTok / video URL…"
              className="flex-1 h-[40px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50" autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
            />
            <Button
              size="sm"
              disabled={igUrl === (colour.external_video_url ?? "")}
              onClick={() =>
                update.mutate({
                  colourId: colour.colour_id,
                  patch: { external_video_url: igUrl.trim() || null },
                })
              }
            >
              Save
            </Button>
          </div>
        </div>
      )}

      {/* Expanded editor: name, hex, default + active toggles */}
      {expanded && canEdit && (
        <div className="mt-3 pt-3 border-t hairline space-y-3">
          <div className="flex flex-wrap items-end gap-2.5">
            <label className="flex items-center gap-2">
              <input
                type="color"
                value={editHex}
                onChange={(e) => setEditHex(e.target.value)}
                className="w-9 h-9 rounded-[9px] border border-line bg-transparent cursor-pointer"
                aria-label="Colour swatch"
              />
            </label>
            <div className="flex-1 min-w-[140px]">
              <input
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="Colour name"
                className="w-full h-[40px] px-[11px] rounded-[10px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50" autoComplete="off" data-lpignore="true" data-1p-ignore="" data-form-type="other"
              />
            </div>
            {(editName !== colour.name ||
              editHex !== (colour.hex ?? "#1B1B1B")) && (
              <Button
                size="sm"
                disabled={!editName.trim() || update.isPending}
                onClick={() =>
                  update.mutate({
                    colourId: colour.colour_id,
                    patch: {
                      name: editName.trim(),
                      hex: editHex || null,
                    },
                  })
                }
              >
                Rename
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <Toggle
              checked={colour.is_default}
              onChange={(v) =>
                update.mutate({
                  colourId: colour.colour_id,
                  patch: { is_default: v },
                })
              }
              label="Default colour"
            />
            <Toggle
              checked={colour.is_active}
              onChange={(v) =>
                update.mutate({
                  colourId: colour.colour_id,
                  patch: { is_active: v },
                })
              }
              label="Active"
            />
          </div>
          {/* Per-colour price bump — NGN + the independent USD premium. */}
          <div className="flex flex-wrap items-end gap-2.5">
            <div className="w-[150px]">
              <label className="micro block mb-1">Colour premium (₦)</label>
              <NumberField
                value={editPremiumNgn}
                onChange={setEditPremiumNgn}
                suffix="₦+"
              />
            </div>
            <div className="w-[150px]">
              <label className="micro block mb-1">Colour premium ($)</label>
              <AutoUsdField
                ngn={editPremiumNgn || 0}
                value={editPremiumUsd}
                onChange={setEditPremiumUsd}
                suffix="$+"
                placeholder="—"
                compact
              />
            </div>
            {premiumDirty && (
              <Button
                size="sm"
                disabled={update.isPending}
                onClick={() =>
                  update.mutate({
                    colourId: colour.colour_id,
                    patch: {
                      premium_ngn: Number(editPremiumNgn) || 0,
                      premium_usd:
                        editPremiumUsd.trim() === ""
                          ? null
                          : Number(editPremiumUsd) || 0,
                    },
                  })
                }
              >
                Save premium
              </Button>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDel}
        onClose={() => setConfirmDel(false)}
        onConfirm={() =>
          del.mutate(colour.colour_id, {
            onSuccess: () => setConfirmDel(false),
          })
        }
        title={`Trash "${colour.name}"?`}
        message="This moves the colour and its variants to the trash. You can restore them within 15 days — after that they are permanently purged. Pictures are kept until purge."
        confirmLabel="Move to trash"
        busy={del.isPending}
      />
    </div>
  );
}

/* ── Variants (colour × size matrix) ─────────────────────── */
function VariantsCard({
  styledId,
  canEdit,
  anchorPrice,
  colours,
  variants,
  laceOptions,
}: {
  styledId: string;
  canEdit: boolean;
  anchorPrice: number | null;
  colours: StyledColour[];
  variants: StyledVariant[];
  laceOptions: string[];
}) {
  const sizeCfg = useSizeConfig();
  const bulk = useBulkCreateVariants(styledId);
  const styled = useStyledProduct(styledId);
  const setStyled = useUpdateStyled(styledId);
  const rewigOverride = styled.data?.rewig_override ?? "";
  const rewigMode = sizeCfg.data?.config?.rewig_mode ?? "automatic";
  const tiers = (sizeCfg.data?.tiers ?? []).filter((t) => t.is_active);
  const laceLadder = sizeCfg.data?.lace_sizes ?? [];
  // Label each supported lace code from the brand ladder (falls back to code).
  const laceChoices = laceOptions.map((code) => ({
    value: code,
    label: laceLadder.find((l) => l.lace_code === code)?.label ?? code,
  }));
  const hasLace = laceChoices.length > 0;

  const [allSizes, setAllSizes] = useState(true);
  const [pickedSizes, setPickedSizes] = useState<string[]>([]);
  const [withLace, setWithLace] = useState(false);
  const [pickedLace, setPickedLace] = useState<string[]>([]);
  // Default ON: point each size at its own per-size base where one exists.
  const [autoMapBases, setAutoMapBases] = useState(true);

  const prices = variants
    .filter((v) => v.is_active && v.effective_price_ngn != null)
    .map((v) => Number(v.effective_price_ngn));
  const range = prices.length
    ? { min: Math.min(...prices), max: Math.max(...prices) }
    : null;

  const generate = () => {
    if (!colours.length) return;
    bulk.mutate({
      all_sizes: allSizes,
      size_codes: allSizes ? undefined : pickedSizes,
      auto_map_bases: autoMapBases,
      // Lace axis is opt-in; when on, pick a subset or use all supported lace.
      ...(hasLace && withLace
        ? pickedLace.length
          ? { lace_codes: pickedLace }
          : { all_lace: true }
        : {}),
    });
  };

  return (
    <Card className="p-5">
      <div className="flex items-center gap-2 mb-1 flex-wrap">
        <h3 className="font-display text-[15px]">Sizes &amp; variants</h3>
        {range && (
          <span className="ml-auto text-[12px] text-text-muted">
            {range.min === range.max ? (
              <MoneyText ngn={range.min} className="text-[14px]" />
            ) : (
              <span className="inline-flex items-center gap-1">
                <MoneyText ngn={range.min} className="text-[14px]" /> –{" "}
                <MoneyText ngn={range.max} className="text-[14px]" />
              </span>
            )}
          </span>
        )}
      </div>

      {anchorPrice == null && (
        <p className="text-[12.5px] text-warn my-2">
          Set the styled <strong>retail price</strong> above first — variant
          prices are built from it plus the size premium.
        </p>
      )}

      {/* Generator */}
      {canEdit && (
        <div className="rounded-[12px] border border-line p-3 my-3">
          <div className="flex flex-wrap items-center gap-3">
            <Toggle
              checked={allSizes}
              onChange={setAllSizes}
              label="All sizes"
            />
            {!allSizes && (
              <MultiSelect
                values={pickedSizes}
                onChange={setPickedSizes}
                options={tiers.map((t) => ({
                  value: t.size_code,
                  label: t.size_code,
                }))}
              />
            )}
            <Button
              size="sm"
              variant="primary"
              icon={<Wand2 className="w-3.5 h-3.5" />}
              disabled={
                !colours.length ||
                bulk.isPending ||
                (!allSizes && !pickedSizes.length)
              }
              onClick={generate}
              className="ml-auto"
            >
              {bulk.isPending ? "Generating…" : "Generate variants"}
            </Button>
          </div>

          {hasLace && (
            <div className="flex flex-wrap items-center gap-3 mt-3 pt-3 border-t hairline">
              <Toggle
                checked={withLace}
                onChange={setWithLace}
                label="Include lace sizes"
              />
              {withLace && (
                <MultiSelect
                  values={pickedLace}
                  onChange={setPickedLace}
                  options={laceChoices}
                />
              )}
              {withLace && (
                <span className="text-[11px] text-text-faint">
                  {pickedLace.length
                    ? `${pickedLace.length} lace × sizes × colours`
                    : "all supported lace"}
                </span>
              )}
              <span className="w-full text-[11px] text-text-faint">
                Lace = the base's construction — this list is what the base(s)
                behind this style are built in. To offer another construction,
                add a variant on a base made that way.
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 mt-3 pt-3 border-t hairline">
            <Toggle
              checked={autoMapBases}
              onChange={setAutoMapBases}
              label="Auto-map each size to its own base"
            />
            <span className="text-[11px] text-text-faint">
              matches “{"{name}"} - Small/Medium/…” bases; falls back to the seed
              base when none exists
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 mt-3 pt-3 border-t hairline">
            <span className="text-[12.5px] shrink-0">Rewig for this listing</span>
            <Select
              value={rewigOverride}
              disabled={!canEdit || setStyled.isPending}
              onChange={(v) =>
                setStyled.mutate({
                  rewig_override: (v || null) as "enabled" | "disabled" | null,
                })
              }
              options={[
                {
                  value: "",
                  label: `Follow brand setting (currently ${rewigMode === "automatic" ? "on for every listing" : "opt-in"})`,
                },
                { value: "enabled", label: "Always on for this listing" },
                { value: "disabled", label: "Always off for this listing" },
              ]}
            />
            <span className="text-[11px] text-text-faint">
              &ldquo;Always off&rdquo; wins over the brand setting — this listing
              will never resize from an adjacent size, even while Catalogue →
              Config → Rewig adjacency is on for everything else. Leave it on
              &ldquo;Follow brand setting&rdquo; unless you mean to override.
            </span>
          </div>

          <p className="text-[11px] text-text-faint mt-2">
            Creates a SKU for every colour × size{hasLace ? " × lace" : ""}.
            Existing combinations are skipped, so it's safe to run again after
            adding a colour, size{hasLace ? ", lace" : ""} or option.
          </p>
          {!colours.length && (
            <p className="text-[11.5px] text-warn mt-1">
              Add at least one colour first.
            </p>
          )}
        </div>
      )}

      {/* Variant table */}
      {variants.length === 0 ? (
        <p className="text-[12.5px] text-text-muted">No variants yet.</p>
      ) : (
        <div className="overflow-x-auto -mx-1 px-1">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="text-text-faint text-left border-b hairline">
                <th className="py-2 font-semibold">Colour</th>
                <th className="py-2 font-semibold">Size</th>
                <th className="py-2 font-semibold">Lace</th>
                <th className="py-2 font-semibold">SKU</th>
                <th className="py-2 font-semibold">Base</th>
                <th className="py-2 font-semibold text-right">Stock</th>
                <th className="py-2 font-semibold text-right">Retail</th>
                <th className="py-2 font-semibold text-right">Override ₦</th>
                <th className="py-2 font-semibold text-right">Override $</th>
                <th className="py-2 font-semibold text-center">Active</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {variants.map((v) => (
                <VariantRow
                  key={v.styled_variant_id}
                  styledId={styledId}
                  v={v}
                  canEdit={canEdit}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function VariantRow({
  styledId,
  v,
  canEdit,
}: {
  styledId: string;
  v: StyledVariant;
  canEdit: boolean;
}) {
  const update = useUpdateStyledVariant(styledId);
  const del = useDeleteStyledVariant(styledId);
  const [override, setOverride] = useState(
    v.price_override_ngn != null ? String(v.price_override_ngn) : "",
  );
  const [overrideUsd, setOverrideUsd] = useState(
    v.price_override_usd != null ? String(v.price_override_usd) : "",
  );
  // Per-variant base picker: each colour×size variant draws stock from its own
  // base, so the Base cell is a link → modal to repoint just this variant.
  const [baseOpen, setBaseOpen] = useState(false);
  const [pickedBase, setPickedBase] = useState(v.base_product_id ?? "");

  const saveBase = () => {
    update.mutate(
      { variantId: v.styled_variant_id, patch: { base_product_id: pickedBase } },
      { onSuccess: () => setBaseOpen(false) },
    );
  };

  const ngnStr = v.price_override_ngn != null ? String(v.price_override_ngn) : "";
  const usdStr = v.price_override_usd != null ? String(v.price_override_usd) : "";
  const overrideDirty = override !== ngnStr || overrideUsd !== usdStr;

  const saveOverride = () => {
    update.mutate({
      variantId: v.styled_variant_id,
      patch: {
        price_override_ngn: override.trim() === "" ? null : Number(override),
        price_override_usd:
          overrideUsd.trim() === "" ? null : Number(overrideUsd),
      },
    });
  };

  return (
    <tr className="border-b hairline last:border-0">
      <td className="py-2">
        <span className="inline-flex items-center gap-1.5">
          <span
            className="w-3 h-3 rounded-full border border-line"
            style={{ background: v.colour_hex ?? "transparent" }}
          />
          {v.colour_name}
        </span>
      </td>
      <td className="py-2">{v.size_code}</td>
      <td className="py-2 text-text-muted">
        {v.lace_label ?? v.lace_code ?? "—"}
      </td>
      <td className="py-2 font-mono text-[10.5px] text-text-faint">{v.sku}</td>
      <td className="py-2 text-[11px] max-w-[140px]">
        {canEdit ? (
          <div className="flex flex-col items-start gap-1">
            <ExpandableText
              text={v.base_product_name ?? "Set base"}
              className="max-w-[140px] text-left text-accent-glow"
            />
            <button
              type="button"
              onClick={() => {
                setPickedBase(v.base_product_id ?? "");
                setBaseOpen(true);
              }}
              className="text-[10px] text-text-faint hover:text-accent-glow"
            >
              Change base
            </button>
          </div>
        ) : (
          <ExpandableText
            text={v.base_product_name ?? "—"}
            className="max-w-[140px] text-left text-text-muted"
          />
        )}
        <Modal
          open={baseOpen}
          onClose={() => setBaseOpen(false)}
          title="Change base for this variant"
          size="sm"
          footer={
            <>
              <Button variant="ghost" size="sm" onClick={() => setBaseOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={!pickedBase || update.isPending}
                onClick={saveBase}
              >
                {update.isPending ? "Saving…" : "Save base"}
              </Button>
            </>
          }
        >
          <p className="text-[12.5px] text-text-muted mb-3">
            {v.colour_name} · {v.size_code}
            {v.lace_code ? ` · ${v.lace_code}` : ""} draws its stock from this
            base SKU. Repointing changes only this variant.
          </p>
          <BaseProductPicker value={pickedBase} onChange={setPickedBase} />
        </Modal>
      </td>
      <td className="py-2 text-right">
        {v.base_available != null ? (
          <span
            className={
              Number(v.base_available) > 0
                ? "text-[12px] font-mono text-success"
                : "text-[12px] font-mono text-danger"
            }
          >
            {Number(v.base_available)}
          </span>
        ) : (
          <span className="text-text-faint">—</span>
        )}
      </td>
      <td className="py-2 text-right">
        {v.effective_price_ngn != null ? (
          <div>
            <MoneyText
              ngn={Number(v.effective_price_ngn)}
              className="text-[12.5px]"
            />
            {v.effective_price_usd != null && (
              <span className="block font-mono text-text-faint text-[10px]">
                $
                {Number(v.effective_price_usd).toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </span>
            )}
          </div>
        ) : (
          <span className="text-text-faint">—</span>
        )}
      </td>
      <td className="py-2 text-right">
        {canEdit ? (
          <div className="w-[120px] ml-auto">
            <NumberField
              value={override}
              onChange={setOverride}
              placeholder="auto"
              suffix="₦"
              className="[&_input]:h-[34px]"
            />
            {overrideDirty && (
              <button
                onClick={saveOverride}
                className="text-[10.5px] text-accent-glow font-semibold mt-0.5"
              >
                save
              </button>
            )}
          </div>
        ) : v.price_override_ngn != null ? (
          <MoneyText
            ngn={Number(v.price_override_ngn)}
            className="text-[12.5px]"
          />
        ) : (
          <span className="text-text-faint">—</span>
        )}
      </td>
      <td className="py-2 text-right">
        {canEdit ? (
          <div className="w-[110px] ml-auto">
            <AutoUsdField
              ngn={override}
              value={overrideUsd}
              onChange={setOverrideUsd}
              placeholder="—"
              className="[&_input]:h-[34px]"
              compact
            />
          </div>
        ) : v.price_override_usd != null ? (
          <span className="text-[12.5px]">${v.price_override_usd}</span>
        ) : (
          <span className="text-text-faint">—</span>
        )}
      </td>
      <td className="py-2 text-center">
        <Toggle
          checked={v.is_active}
          disabled={!canEdit}
          onChange={(val) =>
            update.mutate({
              variantId: v.styled_variant_id,
              patch: { is_active: val },
            })
          }
        />
      </td>
      <td className="py-2 text-right">
        {canEdit && (
          <button
            onClick={() => del.mutate(v.styled_variant_id)}
            className="text-text-faint hover:text-danger p-1 rounded-[8px] hover:bg-danger/10"
            aria-label="Trash variant"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </td>
    </tr>
  );
}

/* ── Per-product trash (trashed colours + variants) ────── */
function formatPurge(iso: string) {
  return formatDate(iso);
}

function ProductTrashCard({ styledId }: { styledId: string }) {
  const trash = useStyledProductTrash(styledId);
  const restoreColour = useRestoreColour(styledId);
  const restoreVariant = useRestoreStyledVariant(styledId);
  const colours = trash.data?.colours ?? [];
  const variants = trash.data?.variants ?? [];
  if (!colours.length && !variants.length) return null;

  return (
    <Card className="p-5">
      <div className="flex items-center gap-2 mb-3">
        <Archive className="w-4 h-4 text-text-faint" />
        <h3 className="font-display text-[15px]">Trash</h3>
        <span className="text-[11.5px] text-text-faint">
          restored within 15 days or permanently purged
        </span>
      </div>

      {colours.length > 0 && (
        <div className="mb-3">
          <div className="micro mb-1.5">Colours</div>
          <div className="space-y-1.5">
            {colours.map((c) => (
              <div
                key={c.colour_id}
                className="flex items-center gap-2.5 rounded-[10px] border border-line p-2.5"
              >
                <span
                  className="w-5 h-5 rounded-full border border-line shrink-0"
                  style={{ background: c.hex ?? "transparent" }}
                />
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] font-semibold truncate">
                    {c.name}
                  </div>
                  {c.purge_at && (
                    <div className="text-[10.5px] text-danger">
                      Purged {formatPurge(c.purge_at)}
                    </div>
                  )}
                </div>
                <Button
                  size="sm"
                  icon={<Undo2 className="w-3.5 h-3.5" />}
                  disabled={restoreColour.isPending}
                  onClick={() => restoreColour.mutate(c.colour_id)}
                >
                  Restore
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}

      {variants.length > 0 && (
        <div>
          <div className="micro mb-1.5">Variants</div>
          <div className="space-y-1.5">
            {variants.map((v) => (
              <div
                key={v.styled_variant_id}
                className="flex items-center gap-2.5 rounded-[10px] border border-line p-2.5"
              >
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] font-semibold truncate">
                    {v.colour_name} · {v.size_code}
                    {v.lace_code ? ` · ${v.lace_code}` : ""}
                  </div>
                  <div className="text-[10.5px] text-text-faint font-mono">
                    {v.sku}
                  </div>
                  {v.purge_at && (
                    <div className="text-[10.5px] text-danger">
                      Purged {formatPurge(v.purge_at)}
                    </div>
                  )}
                </div>
                <Button
                  size="sm"
                  icon={<Undo2 className="w-3.5 h-3.5" />}
                  disabled={restoreVariant.isPending}
                  onClick={() => restoreVariant.mutate(v.styled_variant_id)}
                >
                  Restore
                </Button>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
