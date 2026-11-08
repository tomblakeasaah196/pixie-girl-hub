import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  Clock,
  DollarSign,
  Minus,
  Percent,
  RefreshCw,
  Send,
  TrendingUp,
  Undo2,
  X,
} from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/primitives";
import { ExpandableText } from "@/components/ui/ExpandableText";
import { formatDate } from "@/lib/format";
import { NumberField, Select, DatePicker } from "@/components/ui/controls";
import {
  useApplyTemporaryDiscount,
  useDecideTemporaryDiscountChange,
  useUndoTemporaryDiscount,
  useTemporaryDiscountPricing,
  useTemporaryDiscountPreview,
  type TemporaryDiscountRateChangeRequest,
  type TemporaryDiscountRounding,
  type TemporaryDiscountType,
} from "@/lib/catalogue";
import { useAuthStore } from "@/stores/auth";

/**
 * "Temporary Discount" (Catalogue → Config). The owner picks a period,
 * then picks whether percentage reduction or amount reduction.
 * If percentage, enter a percent. If amount, enter like 40000.
 * Every product's amount reduces by that amount (converted from NGN to USD
 * using the exchange rate in config, then applied to dollars).
 * The discount is stored in the DB and reverts at the end of the period.
 */
const DISCOUNT_TYPE_OPTIONS: { value: TemporaryDiscountType; label: string }[] = [
  { value: "percentage", label: "Percentage reduction (%)" },
  { value: "amount", label: "Amount reduction (₦)" },
];

const ROUNDING_OPTIONS: { value: TemporaryDiscountRounding; label: string }[] = [
  { value: "exact", label: "Exact (2 decimals)" },
  { value: "whole", label: "Nearest whole $" },
  { value: "ninety_nine", label: "Charm price (.99)" },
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

export function TemporaryDiscountModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const status = useTemporaryDiscountPricing();
  const preview = useTemporaryDiscountPreview();
  const apply = useApplyTemporaryDiscount();
  const undo = useUndoTemporaryDiscount();
  const decide = useDecideTemporaryDiscountChange();
  const isCeo = useAuthStore((st) => st.user?.isCeo ?? false);
  const pending = status.data?.pending_request ?? null;

  const [discountType, setDiscountType] = useState<TemporaryDiscountType>("amount");
  const [value, setValue] = useState("");
  const [rounding, setRounding] = useState<TemporaryDiscountRounding>("exact");
  const [periodStart, setPeriodStart] = useState<string | null>(null);
  const [periodEnd, setPeriodEnd] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const lastRun =
    status.data?.last_run && !status.data.last_run.is_undone
      ? status.data.last_run
      : null;

  const rateNum = Number(value);
  const rateValid = value.trim() !== "" && Number.isFinite(rateNum) && rateNum > 0;
  const periodValid = periodStart != null && periodEnd != null && new Date(periodEnd) > new Date(periodStart);

  // The preview is "fresh" only while it matches the current inputs
  const previewFresh =
    preview.data != null &&
    preview.data.discount_type === discountType &&
    preview.data.value === rateNum &&
    preview.data.rounding === rounding &&
    preview.data.period_start === periodStart &&
    preview.data.period_end === periodEnd;

  const counts = preview.data?.counts ?? status.data?.counts ?? null;
  const applied =
    apply.data?.status === "applied"
      ? apply.data
      : decide.data?.status === "applied"
        ? decide.data
        : null;
  const requested = apply.data?.status === "pending_approval" ? apply.data : null;
  const rejected = decide.data?.status === "rejected";
  const appliedOk = !!(applied || requested || rejected);
  const blockedByPending = !!pending && !appliedOk;

  const footer = useMemo(
    () => (
      <>
        <Button variant="ghost" onClick={onClose}>
          {appliedOk ? "Done" : "Cancel"}
        </Button>
        {!appliedOk && !blockedByPending && (
          <Button
            variant="primary"
            icon={
              isCeo ? (
                <DollarSign className="w-4 h-4" />
              ) : (
                <Send className="w-4 h-4" />
              )
            }
            disabled={!rateValid || !periodValid || !previewFresh || !confirm || apply.isPending}
            onClick={() => {
              apply.mutate(
                { discount_type: discountType, value: rateNum, rounding, period_start: periodStart!, period_end: periodEnd! },
                { onSuccess: () => setConfirm(false) },
              );
            }}
          >
            {apply.isPending
              ? isCeo
                ? "Applying…"
                : "Sending…"
              : isCeo
                ? "Apply discount"
                : "Request approval"}
          </Button>
        )}
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [appliedOk, blockedByPending, isCeo, rateValid, periodValid, previewFresh, confirm, apply.isPending],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title="Temporary Discount"
      footer={footer}
    >
      {applied ? (
        <AppliedPanel
          rowsChanged={applied.rows_changed}
          discount_type={applied.discount_type}
          value={applied.value}
          period_start={applied.period_start}
          period_end={applied.period_end}
          canUndo={isCeo}
          onUndo={() => undo.mutate()}
          undoing={undo.isPending}
          undone={undo.isSuccess}
        />
      ) : requested ? (
        <RequestedPanel rate={requested.value} periodStart={requested.period_start} periodEnd={requested.period_end} />
      ) : rejected ? (
        <div className="py-2 text-[13px] text-text-muted flex items-center gap-2">
          <X className="w-4 h-4 text-danger" />
          Discount change rejected — nothing was changed.
        </div>
      ) : blockedByPending ? (
        <PendingPanel
          request={pending!}
          isCeo={isCeo}
          deciding={decide.isPending}
          failed={decide.isError}
          onDecide={(decision) =>
            decide.mutate({ instance_id: pending!.instance_id, decision })
          }
        />
      ) : (
        <div className="space-y-5">
          {/* Last applied banner */}
          {lastRun && (
            <div className="text-[12px] text-text-muted flex items-center gap-1.5">
              <TrendingUp className="w-3.5 h-3.5 text-accent-glow" />
              Last applied{" "}
              <span className="font-mono text-text-primary">
                {lastRun.discount_type === "percentage" ? `${lastRun.value}%` : `₦${Number(lastRun.value).toLocaleString()}`}
              </span>{" "}
              ·{" "}
              {formatDate(lastRun.applied_at)}
              {lastRun.applied_by_email ? ` · ${lastRun.applied_by_email}` : ""}
            </div>
          )}

          {/* Period, Type, Value, Rounding */}
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-[200px]">
              <label className="micro block mb-1">Discount Period</label>
              <div className="flex gap-2">
                <DatePicker
                  value={periodStart}
                  onChange={setPeriodStart}
                  placeholder="Start date"
                />
                <DatePicker
                  value={periodEnd}
                  onChange={setPeriodEnd}
                  placeholder="End date"
                />
              </div>
            </div>
            <div className="w-[200px]">
              <label className="micro block mb-1">Reduction Type</label>
              <Select
                value={discountType}
                onChange={setDiscountType}
                options={DISCOUNT_TYPE_OPTIONS}
              />
            </div>
            <div className="w-[200px]">
              <label className="micro block mb-1">{discountType === "percentage" ? "Percent (%)" : "Amount (₦)"}</label>
              <NumberField
                value={value}
                onChange={setValue}
                suffix={discountType === "percentage" ? "%" : "₦"}
                placeholder={discountType === "percentage" ? "e.g. 10" : "e.g. 40000"}
              />
            </div>
            <div className="w-[200px]">
              <label className="micro block mb-1">USD Rounding</label>
              <Select
                value={rounding}
                onChange={setRounding}
                options={ROUNDING_OPTIONS}
              />
            </div>
            <Button
              variant="secondary"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              disabled={!rateValid || !periodValid || preview.isPending}
              onClick={() => {
                preview.mutate({ discount_type: discountType, value: rateNum, rounding, period_start: periodStart!, period_end: periodEnd! });
              }}
            >
              {preview.isPending ? "Calculating…" : "Preview"}
            </Button>
          </div>

          {/* Market-rate hint (if applicable) */}
          {/* Note: The exchange rate is already in the config, but we can show the current rate */}
          {status.data?.config?.usd_fx_rate != null && (
            <div className="text-[12px] text-text-muted">
              Current FX rate ≈{" "}
              <span className="font-mono text-accent-glow">{status.data.config.usd_fx_rate}/$1</span>
              {" "}— used for conversion.
            </div>
          )}

          {/* Soft warning */}
          <div className="rounded-[12px] border border-warn/30 bg-warn/[0.06] p-3.5 flex gap-2.5">
            <AlertTriangle className="w-4 h-4 text-warn shrink-0 mt-0.5" />
            <div className="text-[12.5px] text-text-muted space-y-1">
              <p>
                This <strong>overwrites every product price</strong> in the catalogue (styled products) from its current value — including any you set by hand.
              </p>
              <p className="text-[11.5px] text-text-faint">
                Scope: styled products. The discount is temporary and will revert at the end of the period.
              </p>
            </div>
          </div>

          {/* Counts */}
          {counts && (
            <div className="text-[12.5px] text-text-muted">
              <span className="font-display text-text-primary text-[15px]">
                {counts.total.toLocaleString()}
              </span>{" "}
              product price fields will be recomputed
              {previewFresh
                ? ` for the period ${formatDate(periodStart!)} to ${formatDate(periodEnd!)}.`
                : " — preview to see the new figures."}
            </div>
          )}

          {/* Preview sample */}
          {previewFresh && preview.data!.sample.length > 0 && (
            <div className="rounded-[12px] border border-line overflow-hidden">
              <div className="px-3.5 py-2 text-[11px] text-text-faint border-b hairline">
                Sample — new prices during discount period
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[420px] text-[12.5px]">
                  <tbody>
                    {preview.data!.sample.map((s, i) => (
                      <tr key={i} className="border-b hairline last:border-0">
                        <td className="px-3.5 py-2 max-w-[260px]">
                          <ExpandableText
                            text={s.name}
                            className="text-[12.5px]"
                          />
                        </td>
                        <td className="px-2 py-2 text-right text-text-muted">
                          {fmtNgn(s.ngn)}
                        </td>
                        <td className="px-2 py-2 text-center text-text-faint">→</td>
                        <td className="px-3.5 py-2 text-right">
                          <span className="font-display text-text-primary">
                            {fmtUsd(s.new_usd)}
                          </span>
                          {s.current_usd != null &&
                            s.current_usd !== s.new_usd && (
                              <span className="block font-mono text-[10px] text-text-faint line-through">
                                {fmtUsd(s.current_usd)}
                              </span>
                            )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {preview.isError && (
            <p className="text-[12.5px] text-danger">
              Couldn’t build the preview. Check the inputs and try again.
            </p>
          )}

          {/* Confirm gate */}
          <label
            className={`flex items-start gap-2.5 rounded-[11px] border p-3 cursor-pointer transition-colors ${
              confirm ? "border-accent/50 bg-accent/[0.05]" : "border-line"
            } ${!previewFresh ? "opacity-50 pointer-events-none" : ""}`}
          >
            <input
              type="checkbox"
              checked={confirm}
              disabled={!previewFresh}
              onChange={(e) => setConfirm(e.target.checked)}
              className="mt-0.5 accent-[var(--accent)] w-4 h-4"
            />
            <span className="text-[12.5px] text-text-muted">
              I understand this applies the <strong>temporary discount</strong> to all styled products, and have reviewed the preview.
              {!isCeo && (
                <span className="block text-[11.5px] text-text-faint mt-0.5">
                  The CEO approves discount changes — this sends them the request;
                  nothing changes until they approve.
                </span>
              )}
            </span>
          </label>

          {apply.isError && (
            <p className="text-[12.5px] text-danger">
              The discount application failed and nothing was changed. Please try again.
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}

/** The request is with the CEO — nothing has changed yet. */
function RequestedPanel({ rate, periodStart, periodEnd }: { rate: number; periodStart: string; periodEnd: string }) {
  return (
    <div className="flex items-center gap-3 py-2">
      <div className="grid place-items-center w-11 h-11 rounded-full bg-info/15 text-info shrink-0">
        <Send className="w-5 h-5" />
      </div>
      <div>
        <h3 className="font-display text-[16px]">Sent to the CEO for approval</h3>
        <p className="text-[12.5px] text-text-muted">
          <span className="font-mono">{rate}% or ₦{rate}</span>{" "}
          discount is waiting for approval. Prices don't change until it’s approved.
          Period: {formatDate(periodStart)} to {formatDate(periodEnd)}.
        </p>
      </div>
    </div>
  );
}

/** A rate change is waiting: the CEO decides it here; anyone else waits. */
function PendingPanel({
  request,
  isCeo,
  deciding,
  failed,
  onDecide,
}: {
  request: TemporaryDiscountRateChangeRequest;
  isCeo: boolean;
  deciding: boolean;
  failed: boolean;
  onDecide: (decision: "approve" | "reject") => void;
}) {
  return (
    <div className="space-y-4 py-1">
      <div className="rounded-[12px] border border-info/30 bg-info/[0.06] p-3.5 flex gap-2.5">
        <Clock className="w-4 h-4 text-info shrink-0 mt-0.5" />
        <div className="text-[12.5px] text-text-muted space-y-1">
          <p>
            <span className="font-mono">{request.value}% or ₦{request.value}</span>{" "}
            discount was requested
            {request.requested_by_email ? ` by ${request.requested_by_email}` : ""} on{" "}
            {formatDate(request.requested_at)}
            . Period: {formatDate(request.period_start)} to {formatDate(request.period_end)}.
          </p>
          <p className="text-[11.5px] text-text-faint">
            {isCeo
              ? "Approving applies the discount to every styled product price and makes it active for the period. It reverts automatically at the end."
              : "It’s waiting for the CEO. Another change can’t be requested until this one is approved or rejected."}
          </p>
        </div>
      </div>
      {isCeo && (
        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            icon={<Check className="w-4 h-4" />}
            disabled={deciding}
            onClick={() => onDecide("approve")}
          >
            {deciding ? "Working…" : "Approve & apply"}
          </Button>
          <Button
            variant="ghost"
            icon={<X className="w-4 h-4" />}
            disabled={deciding}
            onClick={() => onDecide("reject")}
          >
            Reject
          </Button>
        </div>
      )}
      {failed && (
        <p className="text-[12.5px] text-danger">
          That didn’t go through and nothing was changed. Please try again.
        </p>
      )}
    </div>
  );
}

/** A discount change was applied. */
function AppliedPanel({
  rowsChanged,
  discount_type,
  value,
  period_start,
  period_end,
  canUndo,
  onUndo,
  undoing,
  undone,
}: {
  rowsChanged: number;
  discount_type: TemporaryDiscountType;
  value: number;
  period_start: string;
  period_end: string;
  canUndo: boolean;
  onUndo: () => void;
  undoing: boolean;
  undone: boolean;
}) {
  return (
    <div className="space-y-4 py-2">
      <div className="flex items-center gap-3">
        <div className="grid place-items-center w-11 h-11 rounded-full bg-success/15 text-success shrink-0">
          <Check className="w-5 h-5" />
        </div>
        <div>
          <h3 className="font-display text-[16px]">Temporary discount applied</h3>
          <p className="text-[12.5px] text-text-muted">
            {rowsChanged.toLocaleString()} price field
            {rowsChanged === 1 ? "" : "s"} updated for the period {formatDate(period_start)} to {formatDate(period_end)}.
            Discount: {discount_type === "percentage" ? `${value}%` : `₦${value}`}.
          </p>
        </div>
      </div>

      {undone ? (
        <div className="rounded-[11px] border border-line p-3 text-[12.5px] text-text-muted flex items-center gap-2">
          <Undo2 className="w-4 h-4 text-accent-glow" />
          Reverted — prices restored to their previous values.
        </div>
      ) : canUndo ? (
        <div className="rounded-[11px] border border-line p-3 flex items-center justify-between gap-3">
          <span className="text-[12.5px] text-text-muted">
            Changed your mind? Restore the previous prices.
          </span>
          <Button
            variant="secondary"
            icon={<Undo2 className="w-3.5 h-3.5" />}
            disabled={undoing}
            onClick={onUndo}
          >
            {undoing ? "Undoing…" : "Undo this apply"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
