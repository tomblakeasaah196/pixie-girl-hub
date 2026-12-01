import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Clock,
  Hourglass,
  Info,
  Mail,
  Package,
  Percent,
  RefreshCw,
  Scissors,
  TrendingDown,
  Undo2,
} from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/primitives";
import { formatDate } from "@/lib/format";
import { NumberField, Select } from "@/components/ui/controls";
import { SaleAnnouncementPanel } from "./SaleAnnouncementPanel";
import {
  useApplyTemporaryDiscount,
  useExtendTemporaryDiscount,
  useSaleAnnouncement,
  useTemporaryDiscount,
  useTemporaryDiscountPreview,
  useUndoTemporaryDiscount,
  type TemporaryDiscountBundleMode,
  type TemporaryDiscountCounts,
  type TemporaryDiscountInput,
  type TemporaryDiscountRounding,
  type TemporaryDiscountRun,
  type TemporaryDiscountServiceMode,
  type TemporaryDiscountType,
} from "@/lib/catalogue";

/**
 * "Temporary discount" — a real SALE on the catalogue.
 *
 * The owner picks a PERIOD and a REDUCTION (a percentage, or a flat ₦ amount
 * off every item). For that period every website + POS price drops in ₦ AND $
 * — the website, pay links, order links, POS and campaigns all read the same
 * prices — and at the end of the last day everything returns to today's
 * prices by itself. A start date in the future schedules the sale.
 *
 * Bundles are already discounted, so by default they keep their normal price;
 * the Bundles block can give them the same reduction (once per bundle) or one
 * of their own. Services (the Service Catalogue and products typed
 * "service" — installation, maintenance, revamps) keep their price by default
 * too; the Services block can put them on sale. Wholesale and partner prices
 * are never touched, and a price staff change during the sale is kept when it
 * ends.
 */
const DISCOUNT_TYPE_OPTIONS: { value: TemporaryDiscountType; label: string }[] = [
  { value: "percentage", label: "Percentage off" },
  { value: "amount", label: "Flat ₦ amount off" },
];

const ROUNDING_OPTIONS: { value: TemporaryDiscountRounding; label: string }[] = [
  { value: "exact", label: "Exact (2 decimals)" },
  { value: "whole", label: "Nearest whole $" },
  { value: "ninety_nine", label: "Charm price (.99)" },
];

const BUNDLE_MODES: {
  value: TemporaryDiscountBundleMode;
  label: string;
  hint: string;
}[] = [
  {
    value: "none",
    label: "Keep bundle prices",
    hint: "Bundles are already discounted — they sell at their normal bundle price.",
  },
  {
    value: "same",
    label: "Same reduction",
    hint: "Each bundle gets the sale's reduction once, on top of its bundle price.",
  },
  {
    value: "own",
    label: "Their own reduction",
    hint: "Give bundles a different percentage or ₦ amount (once per bundle).",
  },
];

const SERVICE_MODES: {
  value: TemporaryDiscountServiceMode;
  label: string;
  hint: string;
}[] = [
  {
    value: "none",
    label: "Keep service prices",
    hint: "Installation, revamps and other services sell at their normal price.",
  },
  {
    value: "same",
    label: "Same reduction",
    hint: "Services get the sale's reduction too.",
  },
  {
    value: "own",
    label: "Their own reduction",
    hint: "Give services a different percentage or ₦ amount.",
  },
];

/** Section labels for the per-section counts. */
const SECTION_LABELS: { key: keyof TemporaryDiscountCounts; label: string }[] = [
  { key: "styled", label: "Styled products" },
  { key: "styled_variants", label: "Styled variant prices" },
  { key: "variants", label: "Base & care products" },
  { key: "bundles", label: "Fixed-price bundles" },
  { key: "services", label: "Service catalogue" },
  { key: "service_products", label: "Service products" },
];

const fmtNgn = (n: number | null | undefined) =>
  n == null ? "—" : `₦${Number(n).toLocaleString()}`;
const fmtUsd = (n: number | null | undefined) =>
  n == null
    ? "—"
    : `$${Number(n).toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

/** "1 – 30 Nov 2026", or the raw dates while they're half-filled. */
function periodLabel(start: string, end: string) {
  try {
    return `${formatDate(start)} → ${formatDate(end)}`;
  } catch {
    return `${start} → ${end}`;
  }
}

/** A Date as the local `yyyy-mm-dd` a date input wants. */
function ymd(d: Date) {
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Today and ten days out — the shape of a typical sale. */
function defaultPeriod(): { start: string; end: string } {
  const now = new Date();
  return {
    start: ymd(now),
    end: ymd(new Date(now.getTime() + 9 * 24 * 60 * 60 * 1000)),
  };
}

/** "₦20,000 off" / "10% off". */
function reductionLabel(type: TemporaryDiscountType, value: number) {
  return type === "percentage"
    ? `${value}% off`
    : `₦${Number(value).toLocaleString()} off`;
}

/** How a run prices bundles, in one line. */
function bundleLabel(run: Pick<TemporaryDiscountRun, "bundle_mode" | "bundle_discount_type" | "bundle_value" | "discount_type" | "value">) {
  if (run.bundle_mode === "same")
    return `Bundles: ${reductionLabel(run.discount_type, run.value)} once per bundle`;
  if (run.bundle_mode === "own" && run.bundle_discount_type && run.bundle_value)
    return `Bundles: ${reductionLabel(run.bundle_discount_type, run.bundle_value)} once per bundle`;
  return "Bundles keep their normal price";
}

/** How a run prices services, in one line. */
function serviceLabel(
  run: Pick<TemporaryDiscountRun, "service_mode" | "service_discount_type" | "service_value" | "discount_type" | "value">,
) {
  if (run.service_mode === "same")
    return `Services: ${reductionLabel(run.discount_type, run.value)}`;
  if (run.service_mode === "own" && run.service_discount_type && run.service_value)
    return `Services: ${reductionLabel(run.service_discount_type, run.service_value)}`;
  return "Services keep their normal price";
}

/** A block's "own reduction" value is usable (above 0; a % below 100). */
function blockValid(mode: string, type: TemporaryDiscountType, raw: string) {
  if (mode !== "own") return true;
  const n = Number(raw);
  return (
    raw.trim() !== "" &&
    Number.isFinite(n) &&
    n > 0 &&
    (type === "percentage" ? n < 100 : true)
  );
}

export function TemporaryDiscountModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const status = useTemporaryDiscount();
  const preview = useTemporaryDiscountPreview();
  const apply = useApplyTemporaryDiscount();
  const undo = useUndoTemporaryDiscount();
  const extend = useExtendTemporaryDiscount();

  const initial = useMemo(defaultPeriod, []);
  const [discountType, setDiscountType] =
    useState<TemporaryDiscountType>("amount");
  const [value, setValue] = useState("");
  const [rounding, setRounding] =
    useState<TemporaryDiscountRounding>("exact");
  const [periodStart, setPeriodStart] = useState(initial.start);
  const [periodEnd, setPeriodEnd] = useState(initial.end);
  const [bundleMode, setBundleMode] =
    useState<TemporaryDiscountBundleMode>("none");
  const [bundleType, setBundleType] =
    useState<TemporaryDiscountType>("amount");
  const [bundleValue, setBundleValue] = useState("");
  // Services keep their price unless the owner says otherwise.
  const [serviceMode, setServiceMode] =
    useState<TemporaryDiscountServiceMode>("none");
  const [serviceType, setServiceType] =
    useState<TemporaryDiscountType>("amount");
  const [serviceValue, setServiceValue] = useState("");
  const [confirm, setConfirm] = useState(false);

  const openRun = status.data?.active ?? null;

  const valueNum = Number(value);
  const valueValid =
    value.trim() !== "" &&
    Number.isFinite(valueNum) &&
    valueNum > 0 &&
    (discountType === "percentage" ? valueNum < 100 : true);
  const bundleValueNum = Number(bundleValue);
  const bundleValid = blockValid(bundleMode, bundleType, bundleValue);
  const serviceValueNum = Number(serviceValue);
  const serviceValid = blockValid(serviceMode, serviceType, serviceValue);
  const today = ymd(new Date());
  const periodValid =
    !!periodStart && !!periodEnd && periodEnd >= periodStart && periodEnd >= today;
  const startsLater = !!periodStart && periodStart > today;
  const canPreview = valueValid && bundleValid && serviceValid && periodValid && !openRun;

  const input: TemporaryDiscountInput = {
    discount_type: discountType,
    value: valueNum,
    rounding,
    period_start: `${periodStart}T00:00:00`,
    period_end: `${periodEnd}T23:59:59`,
    bundle_mode: bundleMode,
    bundle_discount_type: bundleMode === "own" ? bundleType : null,
    bundle_value: bundleMode === "own" ? bundleValueNum : null,
    service_mode: serviceMode,
    service_discount_type: serviceMode === "own" ? serviceType : null,
    service_value: serviceMode === "own" ? serviceValueNum : null,
  };

  // A preview is only trustworthy while it still matches the inputs on screen.
  const previewFresh =
    preview.data != null &&
    preview.data.discount_type === discountType &&
    preview.data.value === valueNum &&
    preview.data.rounding === rounding &&
    preview.data.bundle_mode === bundleMode &&
    (bundleMode !== "own" ||
      (preview.data.bundle_discount_type === bundleType &&
        preview.data.bundle_value === bundleValueNum)) &&
    (preview.data.service_mode ?? "none") === serviceMode &&
    (serviceMode !== "own" ||
      (preview.data.service_discount_type === serviceType &&
        preview.data.service_value === serviceValueNum));

  const resetConfirm = () => setConfirm(false);

  const footer = (
    <>
      <Button variant="ghost" onClick={onClose}>
        {apply.isSuccess ? "Done" : "Cancel"}
      </Button>
      {!openRun && (
        <Button
          variant="primary"
          icon={
            apply.isPending ? (
              <RefreshCw className="w-4 h-4 animate-spin" />
            ) : startsLater ? (
              <CalendarClock className="w-4 h-4" />
            ) : (
              <TrendingDown className="w-4 h-4" />
            )
          }
          disabled={!canPreview || !previewFresh || !confirm || apply.isPending}
          onClick={() => apply.mutate(input)}
        >
          {apply.isPending
            ? startsLater
              ? "Scheduling…"
              : "Starting…"
            : startsLater
              ? "Schedule sale"
              : "Start sale now"}
        </Button>
      )}
    </>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Temporary discount"
      size="lg"
      footer={footer}
    >
      {status.isLoading ? (
        <div className="py-10 text-center text-[12.5px] text-text-faint">
          Loading…
        </div>
      ) : status.isError ? (
        <div className="py-8 text-center space-y-3">
          <p className="text-[12.5px] text-danger">
            Couldn’t load the sale status.
          </p>
          <Button size="sm" variant="ghost" onClick={() => status.refetch()}>
            Try again
          </Button>
        </div>
      ) : openRun ? (
        <OpenSalePanel
          run={openRun}
          onUndo={() => undo.mutate({ discount_id: openRun.discount_id })}
          undoing={undo.isPending}
          undoError={undo.isError ? (undo.error instanceof Error ? undo.error.message : "Could not end the sale.") : null}
          onExtend={(end) =>
            extend.mutate({ discount_id: openRun.discount_id, period_end: `${end}T23:59:59` })
          }
          extending={extend.isPending}
          extendError={extend.isError ? (extend.error instanceof Error ? extend.error.message : "Could not change the end date.") : null}
          extended={extend.isSuccess}
          // Just set up → the announcement draft opens by itself.
          announceOnOpen={apply.isSuccess}
        />
      ) : (
        <div className="space-y-5">
          {undo.isSuccess && (
            <div className="rounded-[11px] border border-success/40 bg-success/10 p-3 text-[12.5px] text-text-primary">
              {undo.data?.was === "scheduled"
                ? "The scheduled sale was cancelled — nothing had changed."
                : "The sale has ended and prices are back to their pre-sale values."}
              {undo.data && undo.data.kept_edits > 0
                ? ` ${undo.data.kept_edits} item${undo.data.kept_edits === 1 ? "" : "s"} edited during the sale kept the new price.`
                : ""}
            </div>
          )}

          {/* Period */}
          <div>
            <label className="micro block mb-1.5">Sale period</label>
            <div className="flex flex-wrap items-end gap-3">
              <div className="w-[190px] max-w-full">
                <label className="text-[11.5px] text-text-faint block mb-1">Starts</label>
                <input
                  type="date"
                  value={periodStart}
                  min={today}
                  onChange={(e) => {
                    setPeriodStart(e.target.value);
                    resetConfirm();
                  }}
                  className={dateCls}
                />
              </div>
              <div className="w-[190px] max-w-full">
                <label className="text-[11.5px] text-text-faint block mb-1">Ends</label>
                <input
                  type="date"
                  value={periodEnd}
                  min={periodStart || today}
                  onChange={(e) => {
                    setPeriodEnd(e.target.value);
                    resetConfirm();
                  }}
                  className={dateCls}
                />
              </div>
            </div>
            {periodValid ? (
              <p className="text-[11.5px] text-text-faint flex items-start gap-1.5 mt-2">
                <Clock className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                <span>
                  {startsLater
                    ? `Prices drop at the start of ${formatDate(periodStart)}`
                    : "Prices drop as soon as you start the sale"}{" "}
                  and return to today’s prices after {formatDate(periodEnd)} — by
                  themselves.
                </span>
              </p>
            ) : (
              (periodStart || periodEnd) && (
                <p className="text-[11.5px] text-danger mt-1">
                  The sale must end on or after its start, and not in the past.
                </p>
              )
            )}
          </div>

          {/* Reduction */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-[200px] max-w-full">
              <label className="micro block mb-1">Reduction</label>
              <Select
                value={discountType}
                onChange={(v) => {
                  setDiscountType(v);
                  resetConfirm();
                }}
                options={DISCOUNT_TYPE_OPTIONS}
              />
            </div>
            <div className="w-[200px] max-w-full">
              <label className="micro block mb-1">
                {discountType === "percentage" ? "Percent off" : "Amount off each item (₦)"}
              </label>
              <NumberField
                value={value}
                onChange={(v) => {
                  setValue(v);
                  resetConfirm();
                }}
                suffix={discountType === "percentage" ? "%" : "₦"}
                placeholder={discountType === "percentage" ? "e.g. 10" : "e.g. 20000"}
              />
            </div>
            <div className="w-[200px] max-w-full">
              <label className="micro block mb-1">Dollar rounding</label>
              <Select
                value={rounding}
                onChange={(v) => {
                  setRounding(v);
                  resetConfirm();
                }}
                options={ROUNDING_OPTIONS}
              />
            </div>
          </div>
          <p className="text-[11.5px] text-text-faint flex items-start gap-1.5 -mt-2">
            <Info className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>
              Applies to every website and POS product price in ₦ and $ (dollar prices
              follow the ₦ cut in proportion). Wholesale and partner prices are
              not touched; services follow the Services block below.
              {discountType === "amount" && valueValid
                ? ` Items priced at ₦${valueNum.toLocaleString()} or less keep their price — a sale never makes anything free.`
                : ""}
            </span>
          </p>
          {discountType === "percentage" && value.trim() !== "" && !valueValid && (
            <p className="text-[11.5px] text-danger">
              A percentage must be above 0 and below 100.
            </p>
          )}

          {/* Bundles block */}
          <ReductionBlock
            title="Bundles"
            ariaLabel="How bundles are priced"
            modes={BUNDLE_MODES}
            mode={bundleMode}
            onMode={(m) => {
              setBundleMode(m);
              resetConfirm();
            }}
            type={bundleType}
            onType={(t) => {
              setBundleType(t);
              resetConfirm();
            }}
            value={bundleValue}
            onValue={(v) => {
              setBundleValue(v);
              resetConfirm();
            }}
            valid={bundleValid}
            reductionLabel="Bundle reduction"
            percentLabel="Percent off each bundle"
            amountLabel="₦ off each bundle"
            amountPlaceholder="e.g. 30000"
            invalidText="Enter a bundle reduction above 0"
          />

          {/* Services block — services keep their price unless told otherwise */}
          <ReductionBlock
            title="Services"
            ariaLabel="How services are priced"
            modes={SERVICE_MODES}
            mode={serviceMode}
            onMode={(m) => {
              setServiceMode(m);
              resetConfirm();
            }}
            type={serviceType}
            onType={(t) => {
              setServiceType(t);
              resetConfirm();
            }}
            value={serviceValue}
            onValue={(v) => {
              setServiceValue(v);
              resetConfirm();
            }}
            valid={serviceValid}
            reductionLabel="Services reduction"
            percentLabel="Percent off each service"
            amountLabel="₦ off each service"
            amountPlaceholder="e.g. 5000"
            invalidText="Enter a services reduction above 0"
          />

          {/* Preview */}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              icon={
                <RefreshCw className={preview.isPending ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />
              }
              disabled={!canPreview || preview.isPending}
              onClick={() => preview.mutate(input)}
            >
              Preview
            </Button>
            {!previewFresh && canPreview && (
              <span className="text-[11.5px] text-text-faint">
                Preview to see exactly what changes before you start.
              </span>
            )}
            {preview.isError && (
              <span className="text-[11.5px] text-danger">
                {preview.error instanceof Error ? preview.error.message : "Could not build a preview."}
              </span>
            )}
          </div>

          {previewFresh && preview.data && (
            <PreviewBlock data={preview.data} />
          )}

          {previewFresh && preview.data && (
            <label className="flex items-start gap-2 text-[12.5px] text-text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={confirm}
                onChange={(e) => setConfirm(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                I understand every website and POS price (₦ and $) changes{" "}
                {startsLater ? `from ${formatDate(periodStart)}` : "now"} and returns to
                today’s prices after {formatDate(periodEnd)}.
              </span>
            </label>
          )}

          {apply.isError && (
            <div className="flex items-start gap-2 rounded-[11px] border border-danger/40 bg-danger/10 p-3 text-[12.5px]">
              <AlertTriangle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
              <span className="text-text-primary">
                {apply.error instanceof Error ? apply.error.message : "Could not start the sale."}
              </span>
            </div>
          )}

          {(status.data?.recent?.length ?? 0) > 0 && (
            <RecentSales runs={status.data!.recent.filter((r) => r.status === "ended" || r.status === "undone").slice(0, 3)} />
          )}
        </div>
      )}
    </Modal>
  );
}

/** A "keep / same / own reduction" block (Bundles, Services). */
function ReductionBlock<M extends string>({
  title,
  ariaLabel,
  modes,
  mode,
  onMode,
  type,
  onType,
  value,
  onValue,
  valid,
  reductionLabel: typeLabel,
  percentLabel,
  amountLabel,
  amountPlaceholder,
  invalidText,
}: {
  title: string;
  ariaLabel: string;
  modes: { value: M; label: string; hint: string }[];
  mode: M;
  onMode: (m: M) => void;
  type: TemporaryDiscountType;
  onType: (t: TemporaryDiscountType) => void;
  value: string;
  onValue: (v: string) => void;
  valid: boolean;
  reductionLabel: string;
  percentLabel: string;
  amountLabel: string;
  amountPlaceholder: string;
  invalidText: string;
}) {
  return (
    <div>
      <label className="micro block mb-1.5">{title}</label>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup" aria-label={ariaLabel}>
        {modes.map((m) => {
          const on = mode === m.value;
          return (
            <button
              key={m.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onMode(m.value)}
              className={`text-left rounded-[11px] border px-3 py-2.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${
                on
                  ? "border-accent/60 bg-accent/10"
                  : "border-line hover:bg-text-primary/[0.03]"
              }`}
            >
              <span className="block text-[12.5px] text-text-primary">{m.label}</span>
              <span className="block text-[11px] text-text-faint mt-0.5">{m.hint}</span>
            </button>
          );
        })}
      </div>
      {mode === "own" && (
        <div className="flex flex-wrap items-end gap-3 mt-3">
          <div className="w-[200px] max-w-full">
            <label className="micro block mb-1">{typeLabel}</label>
            <Select value={type} onChange={onType} options={DISCOUNT_TYPE_OPTIONS} />
          </div>
          <div className="w-[200px] max-w-full">
            <label className="micro block mb-1">
              {type === "percentage" ? percentLabel : amountLabel}
            </label>
            <NumberField
              value={value}
              onChange={onValue}
              suffix={type === "percentage" ? "%" : "₦"}
              placeholder={type === "percentage" ? "e.g. 5" : amountPlaceholder}
            />
          </div>
        </div>
      )}
      {mode === "own" && value.trim() !== "" && !valid && (
        <p className="text-[11.5px] text-danger mt-1">
          {invalidText}
          {type === "percentage" ? " and below 100" : ""}.
        </p>
      )}
    </div>
  );
}

const dateCls =
  "w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary outline-none transition-colors focus:border-accent/50";

/** Counts, warnings, bundles and a before → after sample. */
function PreviewBlock({ data }: { data: NonNullable<ReturnType<typeof useTemporaryDiscountPreview>["data"]> }) {
  const counts = data.counts;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-text-muted">
        <span>
          <span className="font-mono text-text-primary">{counts.total.toLocaleString()}</span>{" "}
          item{counts.total === 1 ? "" : "s"} go on sale
        </span>
        {data.excluded_count > 0 && (
          <span className="text-text-faint">
            {data.excluded_count} keep their price (priced at or below the amount)
          </span>
        )}
      </div>

      {data.below_floor_count > 0 && (
        <div className="flex items-start gap-2 rounded-[11px] border border-warning/40 bg-warning/10 p-3 text-[12.5px]">
          <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
          <span className="text-text-primary">
            {data.below_floor_count} item{data.below_floor_count === 1 ? "" : "s"} will sell
            below {data.below_floor_count === 1 ? "its" : "their"} minimum price during this sale.
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {SECTION_LABELS.filter((s) => Number(counts[s.key] ?? 0) > 0).map((s) => (
          <div key={String(s.key)} className="rounded-[10px] border border-line px-2.5 py-2">
            <div className="text-[11px] text-text-faint">{s.label}</div>
            <div className="text-[13px] font-mono text-text-primary">
              {Number(counts[s.key]).toLocaleString()}
            </div>
          </div>
        ))}
      </div>

      <p className="text-[11.5px] text-text-faint flex items-start gap-1.5">
        <Package className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <span>
          {bundleLabel({
            bundle_mode: data.bundle_mode,
            bundle_discount_type: data.bundle_discount_type,
            bundle_value: data.bundle_value,
            discount_type: data.discount_type,
            value: data.value,
          })}
          {data.bundles.fixed + data.bundles.item_priced > 0
            ? ` — ${data.bundles.fixed + data.bundles.item_priced} active bundle${
                data.bundles.fixed + data.bundles.item_priced === 1 ? "" : "s"
              }. Their items are always priced at their normal price inside a bundle.`
            : "."}
        </span>
      </p>

      <p className="text-[11.5px] text-text-faint flex items-start gap-1.5">
        <Scissors className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <span>
          {serviceLabel({
            service_mode: data.service_mode,
            service_discount_type: data.service_discount_type,
            service_value: data.service_value,
            discount_type: data.discount_type,
            value: data.value,
          })}
          {" "}— the service catalogue and products typed as a service
          (installation, maintenance).
        </span>
      </p>

      {data.sample.length > 0 && (
        <div className="rounded-[11px] border border-line overflow-x-auto">
          <table className="w-full text-[12px] min-w-[460px]">
            <thead className="bg-text-primary/[0.03] text-text-faint">
              <tr>
                <th className="text-left font-medium px-3 py-2">Product</th>
                <th className="text-right font-medium px-3 py-2">Now</th>
                <th className="text-right font-medium px-3 py-2">On sale</th>
                <th className="text-right font-medium px-3 py-2">$ now</th>
                <th className="text-right font-medium px-3 py-2">$ on sale</th>
              </tr>
            </thead>
            <tbody>
              {data.sample.map((s) => (
                <tr key={s.name} className="border-t border-line">
                  <td className="px-3 py-2 text-text-primary truncate max-w-[200px]">{s.name}</td>
                  <td className="px-3 py-2 text-right font-mono text-text-muted">{fmtNgn(s.ngn)}</td>
                  <td className="px-3 py-2 text-right font-mono text-success">
                    {s.excluded ? "unchanged" : fmtNgn(s.new_ngn)}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-text-muted">{fmtUsd(s.current_usd)}</td>
                  <td className="px-3 py-2 text-right font-mono text-success">
                    {s.excluded ? "unchanged" : fmtUsd(s.new_usd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** The open sale — live or scheduled: what, until when, and the controls. */
function OpenSalePanel({
  run,
  onUndo,
  undoing,
  undoError,
  onExtend,
  extending,
  extendError,
  extended,
  announceOnOpen,
}: {
  run: TemporaryDiscountRun;
  onUndo: () => void;
  undoing: boolean;
  undoError: string | null;
  onExtend: (endYmd: string) => void;
  extending: boolean;
  extendError: string | null;
  extended: boolean;
  announceOnOpen: boolean;
}) {
  const scheduled = run.status === "scheduled";
  const legacy = run.version < 2;
  const [announcing, setAnnouncing] = useState(announceOnOpen && !legacy);
  const announcement = useSaleAnnouncement(legacy ? null : run.discount_id);
  const announced =
    announcement.data?.status === "sending" || announcement.data?.status === "sent";
  const [newEnd, setNewEnd] = useState(() => ymd(new Date(run.period_end)));
  const today = ymd(new Date());
  const endChanged = newEnd !== ymd(new Date(run.period_end));

  return (
    <div className="space-y-4 py-1">
      <div className="flex items-start gap-3">
        <div
          className={`grid place-items-center w-11 h-11 rounded-full shrink-0 ${
            scheduled ? "bg-warning/15 text-warning" : "bg-success/15 text-success"
          }`}
        >
          {scheduled ? <CalendarClock className="w-5 h-5" /> : <Percent className="w-5 h-5" />}
        </div>
        <div className="min-w-0">
          <h3 className="font-display text-[16px]">
            {scheduled ? "Sale scheduled" : "Sale running"}
          </h3>
          <p className="text-[12.5px] text-text-muted">
            <span className="font-mono text-text-primary">
              {reductionLabel(run.discount_type, run.value)}
            </span>{" "}
            · {periodLabel(run.period_start, run.period_end)}
            {run.applied_by_email ? ` · set up by ${run.applied_by_email}` : ""}
          </p>
          <p className="text-[12px] text-text-faint mt-0.5">
            {legacy
              ? "Dollar prices only (set up before Naira sales existed)."
              : `${bundleLabel(run)}. ${serviceLabel(run)}.`}
            {!scheduled && run.rows_changed > 0
              ? ` ${run.rows_changed.toLocaleString()} item${run.rows_changed === 1 ? "" : "s"} on sale.`
              : ""}
            {!scheduled && run.below_floor_count > 0
              ? ` ${run.below_floor_count} below minimum price.`
              : ""}
          </p>
        </div>
      </div>

      <div className="flex items-start gap-1.5 text-[11.5px] text-text-faint">
        <Hourglass className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <span>
          {scheduled
            ? `Prices drop by themselves at the start of ${formatDate(run.period_start)}.`
            : "Prices return to their pre-sale values by themselves at the end of the period."}{" "}
          A price someone changes during the sale keeps the new value.
        </span>
      </div>

      {/* Move the end */}
      <div>
        <label className="micro block mb-1.5">Change the end date</label>
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-[190px] max-w-full">
            <input
              type="date"
              value={newEnd}
              min={today}
              onChange={(e) => setNewEnd(e.target.value)}
              className={dateCls}
              aria-label="New end date"
            />
          </div>
          <Button
            variant="ghost"
            icon={extending ? <RefreshCw className="w-4 h-4 animate-spin" /> : <CalendarClock className="w-4 h-4" />}
            disabled={!endChanged || !newEnd || newEnd < today || extending}
            onClick={() => onExtend(newEnd)}
          >
            {extending ? "Saving…" : "Save end date"}
          </Button>
        </div>
        {extended && !endChanged && (
          <p className="text-[11.5px] text-success mt-1">End date updated.</p>
        )}
        {extendError && <p className="text-[11.5px] text-danger mt-1">{extendError}</p>}
      </div>

      {/* Customer announcement email (draft → review → send, once). */}
      {!legacy &&
        (announcing ? (
          <SaleAnnouncementPanel
            discountId={run.discount_id}
            onDone={() => setAnnouncing(false)}
          />
        ) : announced ? (
          <p className="text-[12px] text-text-faint">
            Announced to {(announcement.data?.sent_to ?? 0).toLocaleString()} customers by email.
          </p>
        ) : (
          <Button variant="ghost" icon={<Mail className="w-4 h-4" />} onClick={() => setAnnouncing(true)}>
            Tell your customers
          </Button>
        ))}

      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          icon={undoing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Undo2 className="w-4 h-4" />}
          disabled={undoing}
          onClick={onUndo}
        >
          {undoing
            ? scheduled
              ? "Cancelling…"
              : "Restoring…"
            : scheduled
              ? "Cancel scheduled sale"
              : "End now and restore prices"}
        </Button>
      </div>
      {undoError && <p className="text-[11.5px] text-danger">{undoError}</p>}
    </div>
  );
}

/** The last few sales, for context. */
function RecentSales({ runs }: { runs: TemporaryDiscountRun[] }) {
  if (!runs.length) return null;
  return (
    <div className="pt-1">
      <label className="micro block mb-1.5">Recent sales</label>
      <ul className="space-y-1">
        {runs.map((r) => (
          <li key={r.discount_id} className="text-[11.5px] text-text-faint">
            <span className="font-mono text-text-muted">{reductionLabel(r.discount_type, r.value)}</span>{" "}
            · {periodLabel(r.period_start, r.period_end)} ·{" "}
            {r.status === "undone" ? (r.started_at ? "ended early" : "cancelled") : "ended"}
            {r.kept_edits > 0 ? ` · ${r.kept_edits} edit${r.kept_edits === 1 ? "" : "s"} kept` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}
