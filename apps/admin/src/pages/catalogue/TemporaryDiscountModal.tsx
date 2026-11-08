import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Clock,
  DollarSign,
  Hourglass,
  Info,
  Percent,
  RefreshCw,
  TrendingDown,
  Undo2,
} from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/primitives";
import { formatDate } from "@/lib/format";
import { NumberField, Select } from "@/components/ui/controls";
import {
  useApplyTemporaryDiscount,
  useTemporaryDiscount,
  useTemporaryDiscountPreview,
  useUndoTemporaryDiscount,
  type TemporaryDiscountRounding,
  type TemporaryDiscountRun,
  type TemporaryDiscountType,
  type UsdRepriceCounts,
} from "@/lib/catalogue";

/**
 * "Temporary discount" — a sale window on the catalogue's USD selling prices.
 *
 * The owner picks a PERIOD, then a REDUCTION: a percentage off, or a flat ₦
 * amount per unit. Both are derived from the NGN price and the exchange rate
 * stored in Catalogue → Config (the same derivation the FX reprice tool uses),
 * so the discounted dollars always agree with the ₦ price they came from.
 *
 * The server snapshots the old prices and puts them back when the period ends
 * — automatically (every 5 minutes, plus a lazy revert on read), or right away
 * if you press Undo. Nothing here is an approval: it is a merchandising action
 * gated by catalogue:edit, and it undoes itself.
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

/** Section labels for the per-table counts, in the order the server returns. */
const SECTION_LABELS: { key: keyof UsdRepriceCounts; label: string }[] = [
  { key: "variants", label: "Base product variants" },
  { key: "styled", label: "Styled products" },
  { key: "styled_variants", label: "Styled variants" },
  { key: "bundles", label: "Bundle offers" },
  { key: "services", label: "Services" },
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

/** Today and one month out, as the `yyyy-mm-dd` a date input wants. */
function defaultPeriod(): { start: string; end: string } {
  const now = new Date();
  const start = now.toISOString().slice(0, 10);
  const end = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return { start, end };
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

  const initial = useMemo(defaultPeriod, []);
  const [discountType, setDiscountType] =
    useState<TemporaryDiscountType>("percentage");
  const [value, setValue] = useState("");
  const [rounding, setRounding] =
    useState<TemporaryDiscountRounding>("exact");
  const [periodStart, setPeriodStart] = useState(initial.start);
  const [periodEnd, setPeriodEnd] = useState(initial.end);
  const [confirm, setConfirm] = useState(false);

  const active = status.data?.active ?? null;
  const fxRate = status.data?.fx_rate ?? null;

  const valueNum = Number(value);
  const valueValid =
    value.trim() !== "" &&
    Number.isFinite(valueNum) &&
    valueNum > 0 &&
    (discountType === "percentage" ? valueNum < 100 : true);
  const periodValid =
    !!periodStart && !!periodEnd && periodEnd > periodStart;
  const canPreview = valueValid && periodValid && !active;

  // A preview is only trustworthy while it still matches the inputs on screen.
  const previewFresh =
    preview.data != null &&
    preview.data.discount_type === discountType &&
    preview.data.value === valueNum &&
    preview.data.rounding === rounding;

  const counts = preview.data?.counts ?? status.data?.counts ?? null;

  const footer = useMemo(
    () => (
      <>
        <Button variant="ghost" onClick={onClose}>
          {apply.isSuccess ? "Done" : "Cancel"}
        </Button>
        {!active && (
          <Button
            variant="primary"
            icon={
              apply.isPending ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : (
                <TrendingDown className="w-4 h-4" />
              )
            }
            disabled={!canPreview || !confirm || apply.isPending}
            onClick={() =>
              apply.mutate({
                discount_type: discountType,
                value: valueNum,
                rounding,
                period_start: `${periodStart}T00:00:00`,
                period_end: `${periodEnd}T23:59:59`,
              })
            }
          >
            {apply.isPending ? "Applying…" : "Apply discount"}
          </Button>
        )}
      </>
    ),
    [
      active,
      apply,
      canPreview,
      confirm,
      discountType,
      onClose,
      periodEnd,
      periodStart,
      rounding,
      valueNum,
    ],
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
      ) : active ? (
        <ActivePanel
          run={active}
          onUndo={() => undo.mutate({ discount_id: active.discount_id })}
          undoing={undo.isPending}
          undone={undo.isSuccess}
        />
      ) : (
        <div className="space-y-5">
          {!fxRate && (
            <div className="flex items-start gap-2 rounded-[11px] border border-warning/40 bg-warning/10 p-3 text-[12.5px]">
              <AlertTriangle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
              <p className="text-text-primary">
                No USD exchange rate is set for this brand. A temporary discount
                is derived from it — set one in <b>Catalogue → Config → Apply USD
                exchange rate</b> first.
              </p>
            </div>
          )}

          {/* Period */}
          <div>
            <label className="micro block mb-1.5">Discount period</label>
            <div className="flex flex-wrap items-end gap-3">
              <div className="w-[190px]">
                <label className="text-[11.5px] text-text-faint block mb-1">
                  Starts
                </label>
                <input
                  type="date"
                  value={periodStart}
                  onChange={(e) => setPeriodStart(e.target.value)}
                  className={dateCls}
                />
              </div>
              <div className="w-[190px]">
                <label className="text-[11.5px] text-text-faint block mb-1">
                  Ends
                </label>
                <input
                  type="date"
                  value={periodEnd}
                  min={periodStart || undefined}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                  className={dateCls}
                />
              </div>
              {periodValid && (
                <p className="text-[11.5px] text-text-faint flex items-center gap-1.5 pb-3">
                  <Clock className="w-3.5 h-3.5" />
                  Sale prices show from {formatDate(periodStart)} until the end of{" "}
                  {formatDate(periodEnd)}, then revert automatically.
                </p>
              )}
            </div>
            {!periodValid && (periodStart || periodEnd) && (
              <p className="text-[11.5px] text-danger mt-1">
                The period must end after it starts.
              </p>
            )}
          </div>

          {/* Type, value, rounding */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-[200px]">
              <label className="micro block mb-1">Reduction type</label>
              <Select
                value={discountType}
                onChange={(v) => {
                  setDiscountType(v);
                  setConfirm(false);
                }}
                options={DISCOUNT_TYPE_OPTIONS}
              />
            </div>
            <div className="w-[200px]">
              <label className="micro block mb-1">
                {discountType === "percentage" ? "Percent off" : "Amount off (₦)"}
              </label>
              <NumberField
                value={value}
                onChange={(v) => {
                  setValue(v);
                  setConfirm(false);
                }}
                suffix={discountType === "percentage" ? "%" : "₦"}
                placeholder={discountType === "percentage" ? "e.g. 10" : "e.g. 40000"}
              />
            </div>
            <div className="w-[200px]">
              <label className="micro block mb-1">USD rounding</label>
              <Select value={rounding} onChange={setRounding} options={ROUNDING_OPTIONS} />
            </div>
            {fxRate && (
              <p className="text-[11.5px] text-text-faint pb-3">
                Deriving at <span className="font-mono">₦{fxRate.toLocaleString()}/$1</span>
              </p>
            )}
          </div>

          {discountType === "amount" && valueValid && (
            <p className="text-[11.5px] text-text-faint flex items-start gap-1.5">
              <Info className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                ₦{valueNum.toLocaleString()} comes off every price at the same
                exchange rate. Products priced at or below that are left alone —
                a discount never makes an item free.
              </span>
            </p>
          )}

          {discountType === "percentage" && value.trim() !== "" && !valueValid && (
            <p className="text-[11.5px] text-danger">
              A percentage reduction must be above 0 and below 100.
            </p>
          )}

          {/* Preview */}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              icon={
                <RefreshCw
                  className={
                    preview.isPending
                      ? "w-3.5 h-3.5 animate-spin"
                      : "w-3.5 h-3.5"
                  }
                />
              }
              disabled={!canPreview || preview.isPending}
              onClick={() =>
                preview.mutate({
                  discount_type: discountType,
                  value: valueNum,
                  rounding,
                  period_start: `${periodStart}T00:00:00`,
                  period_end: `${periodEnd}T23:59:59`,
                })
              }
            >
              Preview
            </Button>
            {preview.isError && (
              <span className="text-[11.5px] text-danger">
                {preview.error instanceof Error
                  ? preview.error.message
                  : "Could not build a preview."}
              </span>
            )}
          </div>

          {previewFresh && preview.data && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-text-muted">
                <span>
                  <span className="font-mono text-text-primary">
                    {preview.data.counts.total.toLocaleString()}
                  </span>{" "}
                  price field{preview.data.counts.total === 1 ? "" : "s"} change
                </span>
                {preview.data.excluded_count > 0 && (
                  <span className="text-warning">
                    {preview.data.excluded_count} product
                    {preview.data.excluded_count === 1 ? "" : "s"} excluded
                    (priced at or below the amount)
                  </span>
                )}
              </div>

              {counts && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {SECTION_LABELS.filter((s) => Number(counts[s.key] ?? 0) > 0).map(
                    (s) => (
                      <div
                        key={String(s.key)}
                        className="rounded-[10px] border border-line px-2.5 py-2"
                      >
                        <div className="text-[11px] text-text-faint">{s.label}</div>
                        <div className="text-[13px] font-mono text-text-primary">
                          {Number(counts[s.key]).toLocaleString()}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              )}

              {preview.data.sample.length > 0 && (
                <div className="rounded-[11px] border border-line overflow-hidden">
                  <table className="w-full text-[12px]">
                    <thead className="bg-text-primary/[0.03] text-text-faint">
                      <tr>
                        <th className="text-left font-medium px-3 py-2">Product</th>
                        <th className="text-right font-medium px-3 py-2">₦ price</th>
                        <th className="text-right font-medium px-3 py-2">Now</th>
                        <th className="text-right font-medium px-3 py-2">During sale</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.data.sample.map((s) => (
                        <tr key={s.name} className="border-t border-line">
                          <td className="px-3 py-2 text-text-primary truncate max-w-[220px]">
                            {s.name}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-text-muted">
                            {fmtNgn(s.ngn)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-text-muted">
                            {fmtUsd(s.current_usd)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono text-success">
                            {s.excluded ? "unchanged" : fmtUsd(s.new_usd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <label className="flex items-start gap-2 text-[12.5px] text-text-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirm}
                  onChange={(e) => setConfirm(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I understand every in-scope USD selling price changes now, and
                  reverts to exactly today's prices at the end of the period.
                </span>
              </label>
            </div>
          )}

          {apply.isError && (
            <div className="flex items-start gap-2 rounded-[11px] border border-danger/40 bg-danger/10 p-3 text-[12.5px]">
              <AlertTriangle className="w-4 h-4 text-danger shrink-0 mt-0.5" />
              <span className="text-text-primary">
                {apply.error instanceof Error
                  ? apply.error.message
                  : "Could not apply the discount."}
              </span>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

const dateCls =
  "w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary outline-none transition-colors focus:border-accent/50";

/** The live window: what is discounted, until when, and the way out. */
function ActivePanel({
  run,
  onUndo,
  undoing,
  undone,
}: {
  run: TemporaryDiscountRun;
  onUndo: () => void;
  undoing: boolean;
  undone: boolean;
}) {
  const reduction =
    run.discount_type === "percentage"
      ? `${run.value}% off`
      : `₦${Number(run.value).toLocaleString()} off`;

  return (
    <div className="space-y-4 py-1">
      <div className="flex items-start gap-3">
        <div className="grid place-items-center w-11 h-11 rounded-full bg-success/15 text-success shrink-0">
          {run.discount_type === "percentage" ? (
            <Percent className="w-5 h-5" />
          ) : (
            <DollarSign className="w-5 h-5" />
          )}
        </div>
        <div>
          <h3 className="font-display text-[16px]">
            {undone ? "Discount ended — prices restored" : "Discount running"}
          </h3>
          <p className="text-[12.5px] text-text-muted">
            <span className="font-mono text-text-primary">{reduction}</span> for{" "}
            {periodLabel(run.period_start, run.period_end)} ·{" "}
            {run.rows_changed.toLocaleString()} price field
            {run.rows_changed === 1 ? "" : "s"} reduced
            {run.applied_by_email ? ` · applied by ${run.applied_by_email}` : ""}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-1.5 text-[11.5px] text-text-faint">
        <Hourglass className="w-3.5 h-3.5" />
        Prices revert on their own at the end of the period
        {run.styled_ids?.length
          ? ` — scoped to ${run.styled_ids.length} styled product${
              run.styled_ids.length === 1 ? "" : "s"
            }`
          : " — across the whole catalogue"}
        .
      </div>

      {undone ? (
        <p className="text-[12.5px] text-success">
          Every price is back to its pre-sale value.
        </p>
      ) : (
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            icon={
              undoing ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : (
                <Undo2 className="w-4 h-4" />
              )
            }
            disabled={undoing}
            onClick={onUndo}
          >
            {undoing ? "Restoring…" : "End now and restore prices"}
          </Button>
        </div>
      )}
    </div>
  );
}
