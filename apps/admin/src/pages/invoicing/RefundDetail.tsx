import { useNavigate } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import { formatDate, formatDateTime } from "@/lib/format";
import { Drawer } from "@/components/ui/Drawer";
import { Card, Pill, MoneyText, Button } from "@/components/ui/primitives";
import { ErrorState } from "@/components/ui/controls";
import { useRefund } from "./hooks";
import { REFUND_METHOD_LABEL, refundReasonLabel } from "./constants";

const num = (v: string | null | undefined) => Number(v ?? 0) || 0;

/** One refund — what went back, why, how, and who recorded it. */
export function RefundDetail({ refundId, onClose }: { refundId: string | null; onClose: () => void }) {
  const navigate = useNavigate();
  const { data: r, isLoading, isError, refetch } = useRefund(refundId);
  const isLegacy = r ? r.kind !== "refund" : false;
  const orderId = r?.order_id ?? r?.linked_order_id ?? null;

  const sources = r
    ? [
        { label: "Overpayment / deposit returned", v: num(r.from_deposits_ngn) },
        { label: "Kept cancellation fee returned", v: num(r.from_other_income_ngn) },
        { label: "Earlier credit paid out", v: num(r.from_credit_ngn) },
        { label: "Sale given back", v: num(r.from_sale_ngn) },
      ].filter((x) => x.v > 0)
    : [];

  return (
    <Drawer
      open={!!refundId}
      onClose={onClose}
      title={r?.credit_note_number ?? "Refund"}
      subtitle={
        r &&
        (isLegacy ? (
          <Pill tone="neutral">Old credit note</Pill>
        ) : (
          <Pill tone="accent">Refunded</Pill>
        ))
      }
      wide
    >
      {isLoading && (
        <div className="space-y-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-12 rounded-xl bg-text-primary/[0.04] animate-pulse" />
          ))}
        </div>
      )}
      {isError && <ErrorState onRetry={() => refetch()} />}
      {r && (
        <div className="space-y-5">
          <Card className="p-4">
            <div className="micro">Amount</div>
            <MoneyText ngn={num(r.total_ngn)} className="text-[28px]" />
            <div className="text-[13px] text-text-muted mt-1">
              to <span className="font-semibold text-text-primary">{r.contact_name ?? "the customer"}</span>
            </div>
            {r.cancelled_order && (
              <div className="mt-2">
                <Pill tone="warn">Order cancelled with this refund</Pill>
              </div>
            )}
          </Card>

          {isLegacy && (
            <div className="p-3 rounded-[11px] border border-line bg-text-primary/[0.03] text-[12.5px] text-text-muted">
              This is an old credit note from before refunds. A credit note
              only reduced what the customer owed — it didn't record money
              being sent. If the customer still needs paying, use{" "}
              <span className="font-semibold text-text-primary">Refund</span> on
              their invoice.
            </div>
          )}

          <Card className="p-4">
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-[13px]">
              <div>
                <dt className="micro">Reason</dt>
                <dd className="mt-1">{refundReasonLabel(r.reason_category) ?? "—"}</dd>
                {r.reason && r.reason !== refundReasonLabel(r.reason_category) && (
                  <dd className="text-text-muted mt-0.5">{r.reason}</dd>
                )}
              </div>
              <div>
                <dt className="micro">Sent back by</dt>
                <dd className="mt-1">
                  {r.refund_method ? REFUND_METHOD_LABEL[r.refund_method] ?? r.refund_method : "—"}
                </dd>
              </div>
              <div>
                <dt className="micro">Transaction ID</dt>
                <dd className="mt-1 font-mono break-all">{r.refund_reference || "—"}</dd>
              </div>
              <div>
                <dt className="micro">Date</dt>
                <dd className="mt-1">
                  {r.refunded_at ? formatDateTime(r.refunded_at) : formatDate(r.issue_date)}
                </dd>
              </div>
              <div>
                <dt className="micro">Recorded by</dt>
                <dd className="mt-1">{r.refunded_by_name ?? "—"}</dd>
              </div>
              <div>
                <dt className="micro">Order · Invoice</dt>
                <dd className="mt-1 font-mono">
                  {r.order_number ? `${r.order_number} · ` : ""}
                  {r.invoice_number ?? "—"}
                </dd>
              </div>
            </dl>
          </Card>

          {sources.length > 0 && (
            <Card className="p-4">
              <div className="micro mb-2">Where it came from in the books</div>
              <div className="space-y-1.5">
                {sources.map((s) => (
                  <div key={s.label} className="flex justify-between text-[13px]">
                    <span className="text-text-muted">{s.label}</span>
                    <MoneyText ngn={s.v} />
                  </div>
                ))}
              </div>
            </Card>
          )}

          {orderId && (
            <Button
              variant="secondary"
              size="sm"
              icon={<ExternalLink className="w-3.5 h-3.5" />}
              onClick={() => navigate(`/sales/orders/${orderId}`)}
            >
              Open order {r.order_number ?? ""}
            </Button>
          )}
        </div>
      )}
    </Drawer>
  );
}
