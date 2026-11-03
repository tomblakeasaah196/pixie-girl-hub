/**
 * Refunds card on the order page — every refund given on this order, and the
 * one button to record another ("Process Refund"). The drawer itself is owned
 * by the page so the "In credit" pill in the header can open it too.
 */

import { Undo2, UserCheck } from "lucide-react";
import { Card, MoneyText, Pill, Button } from "@/components/ui/primitives";
import { formatDateTime } from "@/lib/format";
import { useRefunds } from "@/pages/invoicing/hooks";
import {
  REFUND_METHOD_LABEL,
  refundReasonLabel,
} from "@/pages/invoicing/constants";

export function OrderRefundsCard({
  orderId,
  canRefund,
  onRefund,
}: {
  orderId: string;
  /** Permission + an invoice with money paid on it. */
  canRefund: boolean;
  onRefund: () => void;
}) {
  const { data, isLoading, isError, refetch } = useRefunds({
    order_id: orderId,
    page_size: 50,
  });
  const refunds = data?.data ?? [];
  const total = refunds
    .filter((r) => r.kind === "refund")
    .reduce((a, r) => a + Number(r.total_ngn || 0), 0);

  // Nothing to show and nothing the viewer can do → stay out of the way.
  if (!isLoading && !isError && refunds.length === 0 && !canRefund) return null;

  return (
    <Card className="p-4">
      <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
        <div className="micro flex items-center gap-1.5">
          <Undo2 className="w-3.5 h-3.5" />
          Refunds
          {total > 0 && (
            <span className="normal-case tracking-normal font-normal text-text-faint">
              · <MoneyText ngn={total} className="text-[12px]" /> returned
            </span>
          )}
        </div>
        {canRefund && (
          <Button
            variant="secondary"
            size="sm"
            icon={<Undo2 className="w-3.5 h-3.5" />}
            onClick={onRefund}
          >
            Process Refund
          </Button>
        )}
      </div>

      {isLoading && (
        <div className="h-12 rounded-lg bg-text-primary/[0.04] animate-pulse" />
      )}
      {isError && (
        <div className="text-[13px] text-text-muted flex items-center gap-2">
          Couldn't load refunds.
          <button
            type="button"
            className="text-accent hover:underline"
            onClick={() => refetch()}
          >
            Try again
          </button>
        </div>
      )}
      {!isLoading && !isError && refunds.length === 0 && (
        <div className="text-[13px] text-text-faint">
          No refunds on this order. If the customer overpaid or is cancelling,
          use Process Refund once the money has gone back to them.
        </div>
      )}

      {refunds.length > 0 && (
        <div className="space-y-2">
          {refunds.map((r) => (
            <div
              key={r.credit_note_id}
              className="text-[13px] p-2.5 rounded-lg bg-text-primary/[0.02]"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold flex items-center gap-2 flex-wrap">
                    {r.credit_note_number}
                    {r.kind !== "refund" ? (
                      <Pill tone="neutral">Old credit note</Pill>
                    ) : (
                      r.cancelled_order && <Pill tone="warn">Order cancelled</Pill>
                    )}
                  </div>
                  <div className="text-[11px] text-text-faint">
                    {refundReasonLabel(r.reason_category) ?? r.reason}
                    {r.refund_method
                      ? ` · ${REFUND_METHOD_LABEL[r.refund_method] ?? r.refund_method}`
                      : ""}
                  </div>
                </div>
                <MoneyText ngn={Number(r.total_ngn)} className="shrink-0" />
              </div>
              <div className="mt-1.5 pt-1.5 border-t border-line/60 text-[11px] text-text-muted flex items-start gap-1.5">
                <UserCheck className="w-3 h-3 mt-[2px] shrink-0 text-text-faint" />
                <span>
                  {r.refunded_by_name ? (
                    <>
                      Refunded by{" "}
                      <span className="font-semibold text-text-primary">
                        {r.refunded_by_name}
                      </span>{" "}
                      ·{" "}
                    </>
                  ) : null}
                  {formatDateTime(r.refunded_at ?? r.created_at)}
                  {r.refund_reference && (
                    <>
                      {" "}
                      · ref <span className="font-mono">{r.refund_reference}</span>
                    </>
                  )}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
