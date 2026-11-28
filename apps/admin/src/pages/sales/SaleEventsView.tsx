import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, ChevronRight, Percent, Table2 } from "lucide-react";
import { KpiTile, Pill, Skeleton, EmptyState, Button } from "@/components/ui/primitives";
import { ErrorState } from "@/components/ui/controls";
import { TrendChart } from "@/components/charts/charts";
import { money, formatDate } from "@/lib/format";
import { cn } from "@/lib/cn";
import {
  useSaleEventReport,
  useSaleEvents,
  type SaleEvent,
  type SaleEventReport,
} from "@/lib/sale-events";

/**
 * Sales → Sale Events: every site-wide sale (Catalogue → Styled → Temporary
 * discount) as a card — live, scheduled, ended — and, opened, one sale's
 * report: headline numbers vs the same number of days just before it, a
 * day-by-day chart with the before-period behind it, and the best sellers.
 *
 * Cash collected is the payment ledger (house rule), never an order total
 * labelled revenue; "Saved" is what customers saved vs pre-sale prices,
 * recorded on each order when it was placed.
 */

const reduction = (e: Pick<SaleEvent, "discount_type" | "value">) =>
  e.discount_type === "percentage"
    ? `${e.value}% off`
    : `${money(e.value)} off each item`;

function statusOf(e: SaleEvent): { label: string; tone: "success" | "warn" | "neutral" | "info" } {
  if (e.status === "active") return { label: "Live", tone: "success" };
  if (e.status === "scheduled") return { label: "Scheduled", tone: "warn" };
  if (e.status === "undone")
    return e.started_at || e.version < 2
      ? { label: "Ended early", tone: "neutral" }
      : { label: "Cancelled", tone: "neutral" };
  return { label: "Ended", tone: "info" };
}

function period(e: SaleEvent) {
  return `${formatDate(e.started_at || e.period_start)} → ${formatDate(e.ended_at || e.period_end)}`;
}

/** "ends in 2d 4h" / "starts in 22 days". */
function relative(iso: string, prefix: string) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return null;
  const d = Math.floor(ms / 864e5);
  const h = Math.floor((ms % 864e5) / 36e5);
  return d > 0 ? `${prefix} ${d}d ${h}h` : `${prefix} ${h}h ${Math.floor((ms % 36e5) / 6e4)}m`;
}

const pctText = (p: number | null | undefined) =>
  p == null ? null : `${p > 0 ? "+" : ""}${p}% vs before`;

export function SaleEventsView() {
  const [sp, setSp] = useSearchParams();
  const openId = sp.get("sale");
  const open = (id: string | null) => {
    const next = new URLSearchParams(sp);
    if (id) next.set("sale", id);
    else next.delete("sale");
    setSp(next);
  };
  return openId ? (
    <SaleReport id={openId} onBack={() => open(null)} />
  ) : (
    <SaleList onOpen={open} />
  );
}

function SaleList({ onOpen }: { onOpen: (id: string) => void }) {
  const q = useSaleEvents();
  if (q.isLoading)
    return (
      <div className="space-y-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="glass rounded-[var(--radius)] shadow-glass p-5 space-y-3">
            <Skeleton className="w-40" />
            <Skeleton className="w-72" />
          </div>
        ))}
      </div>
    );
  if (q.isError) return <ErrorState onRetry={() => q.refetch()} />;
  const sales = q.data ?? [];
  if (!sales.length)
    return (
      <div className="glass rounded-[var(--radius)] shadow-glass">
        <EmptyState
          icon={<Percent className="w-8 h-8" />}
          title="No sales yet"
          message="Run a site-wide sale from Catalogue → Styled → Temporary discount. Every sale shows up here with its results."
          action={
            <Link to="/catalogue" className="inline-flex">
              <Button variant="primary">Go to Catalogue</Button>
            </Link>
          }
        />
      </div>
    );
  return (
    <ul className="space-y-3">
      {sales.map((e) => {
        const st = statusOf(e);
        const h = e.headline;
        const when =
          e.status === "active"
            ? relative(e.period_end, "ends in")
            : e.status === "scheduled"
              ? relative(e.period_start, "starts in")
              : null;
        const canOpen = !!h;
        return (
          <li key={e.discount_id}>
            <button
              type="button"
              disabled={!canOpen}
              onClick={() => canOpen && onOpen(e.discount_id)}
              className={cn(
                "w-full text-left glass rounded-[var(--radius)] shadow-glass p-[17px_18px] border-l-[3px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/50",
                canOpen ? "hover:bg-text-primary/[0.03]" : "cursor-default",
                e.status === "active" ? "border-l-success" : e.status === "scheduled" ? "border-l-warn" : "border-l-line",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone={st.tone}>{st.label}</Pill>
                <span className="font-mono text-[13px] text-text-primary">{reduction(e)}</span>
                <span className="text-[12.5px] text-text-muted">· {period(e)}</span>
                {when && <span className="text-[12px] text-text-faint">· {when}</span>}
                {canOpen && (
                  <span className="ml-auto inline-flex items-center gap-1 text-[12.5px] text-text-muted">
                    Open report <ChevronRight className="w-4 h-4" />
                  </span>
                )}
              </div>
              {h ? (
                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-text-muted">
                  <span>
                    Cash <span className="font-mono text-text-primary">{money(h.cash_collected_ngn)}</span>
                  </span>
                  <span>
                    <span className="font-mono text-text-primary">{h.orders}</span> order{h.orders === 1 ? "" : "s"}
                  </span>
                  <span>
                    Saved <span className="font-mono text-text-primary">{money(h.savings_ngn)}</span>
                  </span>
                  {pctText(e.cash_vs_before_pct) && <span>{pctText(e.cash_vs_before_pct)} (cash)</span>}
                </div>
              ) : (
                <p className="mt-2 text-[12.5px] text-text-faint">
                  {e.status === "scheduled"
                    ? "Results appear here once the sale starts."
                    : "Cancelled before it started — nothing to report."}
                </p>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function SaleReport({ id, onBack }: { id: string; onBack: () => void }) {
  const q = useSaleEventReport(id);
  const [metric, setMetric] = useState<"cash" | "orders">("cash");
  const [showTable, setShowTable] = useState(false);

  const back = (
    <Button variant="ghost" icon={<ArrowLeft className="w-4 h-4" />} onClick={onBack}>
      All sales
    </Button>
  );
  if (q.isLoading)
    return (
      <div className="space-y-4">
        {back}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="glass rounded-[var(--radius)] p-5">
              <Skeleton className="w-24" />
              <Skeleton className="w-32 mt-3" style={{ height: 24 }} />
            </div>
          ))}
        </div>
        <div className="glass rounded-[var(--radius)] h-[300px] animate-shimmer" />
      </div>
    );
  if (q.isError)
    return (
      <div className="space-y-4">
        {back}
        <ErrorState onRetry={() => q.refetch()} />
      </div>
    );
  const data = q.data as SaleEventReport;
  const e = data.sale;
  const r = data.report;
  const st = statusOf(e);

  if (!r)
    return (
      <div className="space-y-4">
        {back}
        <p className="text-text-muted">This sale hasn’t started yet — its report appears once it does.</p>
      </div>
    );

  const dlt = (p: number | null) => (p == null ? undefined : { up: p >= 0, text: `${p > 0 ? "+" : ""}${p}% vs before` });
  const series =
    metric === "cash"
      ? [
          { key: "sale", label: "This sale", points: r.series.map((d) => ({ x: d.date, y: d.cash_collected_ngn })) },
          { key: "previous", label: "Days before", points: r.series.map((d) => ({ x: d.date, y: d.before_cash_collected_ngn })) },
        ]
      : [
          { key: "sale", label: "This sale", points: r.series.map((d) => ({ x: d.date, y: d.orders })) },
          { key: "previous", label: "Days before", points: r.series.map((d) => ({ x: d.date, y: d.before_orders })) },
        ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        {back}
        <Pill tone={st.tone}>{st.label}</Pill>
        <h2 className="font-display text-xl font-medium">{reduction(e)}</h2>
        <span className="text-[13px] text-text-muted">{period(e)}</span>
      </div>
      <p className="text-[12px] text-text-faint -mt-2">
        Compared with the {r.window.days} day{r.window.days === 1 ? "" : "s"} just before the sale (
        {formatDate(r.before_window.from)} → {formatDate(r.before_window.to)}).
        {e.items_on_sale > 0 ? ` ${e.items_on_sale.toLocaleString()} items were on sale.` : ""}
        {e.kept_edits > 0 ? ` ${e.kept_edits} price edit${e.kept_edits === 1 ? "" : "s"} made during the sale were kept.` : ""}
      </p>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <KpiTile
          label="Cash collected"
          value={money(r.headline.cash_collected_ngn)}
          delta={dlt(r.deltas.cash_collected_pct)}
          hint={`${money(r.headline.order_value_ngn)} order value`}
        />
        <KpiTile label="Orders" value={String(r.headline.orders)} delta={dlt(r.deltas.orders_pct)} />
        <KpiTile label="Items sold" value={String(r.headline.units)} delta={dlt(r.deltas.units_pct)} />
        <KpiTile
          label="Average order"
          value={money(r.headline.average_order_ngn)}
          delta={dlt(r.deltas.average_order_pct)}
        />
        <KpiTile
          label="Customers saved"
          value={money(r.headline.savings_ngn)}
          hint="vs pre-sale prices"
        />
      </div>

      <section className="glass rounded-[var(--radius)] shadow-glass p-[17px_18px]">
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <h3 className="font-display text-[16px]">Day by day</h3>
          <div className="ml-auto flex items-center gap-1 p-1 rounded-[10px] bg-text-primary/[0.04]" role="tablist" aria-label="Measure">
            {(["cash", "orders"] as const).map((m) => (
              <button
                key={m}
                role="tab"
                aria-selected={metric === m}
                onClick={() => setMetric(m)}
                className={cn(
                  "px-3 h-8 rounded-[8px] text-[12.5px] font-semibold",
                  metric === m ? "bg-accent-deep text-[#F4E9D9]" : "text-text-muted hover:text-text-primary",
                )}
              >
                {m === "cash" ? "Cash collected" : "Orders"}
              </button>
            ))}
          </div>
          <Button
            size="sm"
            variant="ghost"
            icon={<Table2 className="w-3.5 h-3.5" />}
            onClick={() => setShowTable((v) => !v)}
            aria-pressed={showTable}
          >
            {showTable ? "Chart" : "Table"}
          </Button>
        </div>
        {showTable ? (
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px] min-w-[520px]">
              <thead className="text-text-faint">
                <tr>
                  <th className="text-left font-medium py-1.5">Day</th>
                  <th className="text-right font-medium py-1.5">Orders</th>
                  <th className="text-right font-medium py-1.5">Cash collected</th>
                  <th className="text-right font-medium py-1.5">Orders before</th>
                  <th className="text-right font-medium py-1.5">Cash before</th>
                </tr>
              </thead>
              <tbody>
                {r.series.map((d) => (
                  <tr key={d.date} className="border-t border-line">
                    <td className="py-1.5">{formatDate(d.date)}</td>
                    <td className="py-1.5 text-right font-mono">{d.orders}</td>
                    <td className="py-1.5 text-right font-mono">{money(d.cash_collected_ngn)}</td>
                    <td className="py-1.5 text-right font-mono text-text-muted">{d.before_orders}</td>
                    <td className="py-1.5 text-right font-mono text-text-muted">{money(d.before_cash_collected_ngn)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="h-[280px]">
            <TrendChart series={series} format={metric === "cash" ? "money" : "int"} granularity="day" />
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="glass rounded-[var(--radius)] shadow-glass p-[17px_18px]">
          <h3 className="font-display text-[16px] mb-3">Top products</h3>
          {r.top_products.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px] min-w-[420px]">
                <thead className="text-text-faint">
                  <tr>
                    <th className="text-left font-medium py-1.5">Product</th>
                    <th className="text-right font-medium py-1.5">Units</th>
                    <th className="text-right font-medium py-1.5">Sales value</th>
                    <th className="text-right font-medium py-1.5">Saved</th>
                  </tr>
                </thead>
                <tbody>
                  {r.top_products.map((p) => (
                    <tr key={p.item_id} className="border-t border-line">
                      <td className="py-1.5 truncate max-w-[220px]">{p.name}</td>
                      <td className="py-1.5 text-right font-mono">{p.units}</td>
                      <td className="py-1.5 text-right font-mono">{money(p.value_ngn)}</td>
                      <td className="py-1.5 text-right font-mono text-text-muted">{money(p.savings_ngn)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-[12.5px] text-text-faint">No products sold yet.</p>
          )}
        </section>
        <section className="glass rounded-[var(--radius)] shadow-glass p-[17px_18px]">
          <h3 className="font-display text-[16px] mb-3">Top bundles</h3>
          {r.top_bundles.length ? (
            <div className="overflow-x-auto">
              <table className="w-full text-[12.5px] min-w-[360px]">
                <thead className="text-text-faint">
                  <tr>
                    <th className="text-left font-medium py-1.5">Bundle</th>
                    <th className="text-right font-medium py-1.5">Orders</th>
                    <th className="text-right font-medium py-1.5">Items</th>
                    <th className="text-right font-medium py-1.5">Sales value</th>
                  </tr>
                </thead>
                <tbody>
                  {r.top_bundles.map((b) => (
                    <tr key={b.bundle_id} className="border-t border-line">
                      <td className="py-1.5 truncate max-w-[200px]">{b.name ?? "Bundle"}</td>
                      <td className="py-1.5 text-right font-mono">{b.orders}</td>
                      <td className="py-1.5 text-right font-mono">{b.units}</td>
                      <td className="py-1.5 text-right font-mono">{money(b.value_ngn)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-[12.5px] text-text-faint">No bundles sold during this sale.</p>
          )}
        </section>
      </div>
    </div>
  );
}
