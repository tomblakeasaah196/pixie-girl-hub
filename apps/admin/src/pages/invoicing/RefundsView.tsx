import { useEffect, useState } from "react";
import { Undo2, Plus, Search } from "lucide-react";
import { DataTable, type Column } from "@/components/ui/DataTable";
import { Pill, MoneyText, Button } from "@/components/ui/primitives";
import { ErrorState } from "@/components/ui/controls";
import { useAuthStore } from "@/stores/auth";
import { formatDate } from "@/lib/format";
import { useRefunds } from "./hooks";
import { REFUND_METHOD_LABEL, refundReasonLabel } from "./constants";
import { RefundDetail } from "./RefundDetail";
import { RefundDrawer } from "./RefundDrawer";
import type { Refund } from "./types";

const columns: Column<Refund>[] = [
  {
    key: "number",
    header: "Refund #",
    width: "140px",
    render: (r) => (
      <span className="font-mono text-[13px] font-semibold">{r.credit_note_number}</span>
    ),
  },
  {
    key: "contact",
    header: "Customer",
    render: (r) => (
      <div className="min-w-0">
        <div className="text-[13px] font-semibold truncate">{r.contact_name ?? "—"}</div>
        <div className="text-[11.5px] text-text-faint font-mono truncate">
          {r.order_number ?? r.invoice_number ?? ""}
        </div>
      </div>
    ),
  },
  {
    key: "reason",
    header: "Why",
    render: (r) =>
      r.kind === "refund" ? (
        <span className="text-[13px]">
          {refundReasonLabel(r.reason_category) ?? "—"}
          {r.cancelled_order && (
            <span className="ml-2">
              <Pill tone="warn">Cancelled</Pill>
            </span>
          )}
        </span>
      ) : (
        <Pill tone="neutral">Old credit note</Pill>
      ),
  },
  {
    key: "method",
    header: "Sent by",
    render: (r) => (
      <span className="text-[13px] text-text-muted">
        {r.refund_method ? REFUND_METHOD_LABEL[r.refund_method] ?? r.refund_method : "—"}
      </span>
    ),
  },
  {
    key: "date",
    header: "Date",
    render: (r) => (
      <span className="text-[13px] text-text-muted">
        {formatDate(r.refunded_at ?? r.issue_date)}
      </span>
    ),
  },
  {
    key: "total",
    header: "Amount",
    align: "right",
    render: (r) => <MoneyText ngn={Number(r.total_ngn)} />,
  },
];

export function RefundsView() {
  const can = useAuthStore((s) => s.can);
  const canRefund = can("invoicing", "approve");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(q.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const { data, isLoading, isError, refetch } = useRefunds({
    search: search.length >= 2 ? search : undefined,
    page,
    page_size: 25,
  });

  const rows = data?.data ?? [];
  const meta = data?.meta;

  const newButton = canRefund ? (
    <Button
      variant="primary"
      size="sm"
      icon={<Plus className="w-3.5 h-3.5" />}
      onClick={() => setShowCreate(true)}
    >
      Refund
    </Button>
  ) : null;

  if (isError)
    return <ErrorState onRetry={() => refetch()} />;

  return (
    <>
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.credit_note_id}
        onRowClick={(r) => setSelectedId(r.credit_note_id)}
        loading={isLoading}
        empty={{
          icon: <Undo2 className="w-8 h-8" />,
          title: search ? "No refunds match" : "No refunds yet",
          message: search
            ? "Try a customer name, order number, invoice number or transaction id."
            : "When you send money back to a customer — an overpayment, a cancelled order, a return — record it here.",
          action: search ? undefined : newButton ?? undefined,
        }}
        toolbar={
          <>
            <div className="relative w-full sm:w-[280px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-faint pointer-events-none" />
              <input
                aria-label="Search refunds"
                placeholder="Search customer, order, invoice…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="w-full h-[38px] pl-9 pr-3 rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore=""
                data-form-type="other"
              />
            </div>
            {newButton}
          </>
        }
      />

      {meta && meta.total > meta.page_size && (
        <div className="flex items-center justify-between text-[12px] text-text-muted mt-3 px-1">
          <span>
            Showing {(meta.page - 1) * meta.page_size + 1}–{Math.min(meta.page * meta.page_size, meta.total)} of {meta.total}
          </span>
          <div className="flex gap-1">
            <button
              disabled={meta.page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className="px-3 h-8 rounded-[9px] border border-line text-[12px] font-semibold disabled:opacity-40 hover:bg-text-primary/[0.05]"
            >
              Prev
            </button>
            <button
              disabled={!meta.has_more}
              onClick={() => setPage((p) => p + 1)}
              className="px-3 h-8 rounded-[9px] border border-line text-[12px] font-semibold disabled:opacity-40 hover:bg-text-primary/[0.05]"
            >
              Next
            </button>
          </div>
        </div>
      )}

      <RefundDetail refundId={selectedId} onClose={() => setSelectedId(null)} />
      <RefundDrawer
        open={showCreate}
        onClose={() => setShowCreate(false)}
        onRecorded={(r) => setSelectedId(r.credit_note_id)}
      />
    </>
  );
}
