import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLiveSale } from "@/hooks/use-live-sale";
import { formatFromNgn } from "@/lib/money";
import { useCurrency } from "@/lib/useStore";

/** "2d 04h 12m" (days shown only when there are any; seconds in the last hour). */
function countdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (d > 0) return `${d}d ${pad(h)}h ${pad(m)}m`;
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  return `${m}m ${pad(s)}s`;
}

/**
 * Site-wide sale strip with a live countdown, shown above the promo bar ONLY
 * while a Temporary discount is running ("₦20,000 OFF EVERYTHING · ENDS IN
 * 2d 04h 12m"). It disappears by itself when the countdown reaches zero (and
 * re-checks the server, which restores prices on the minute).
 */
export function SaleBanner() {
  const sale = useLiveSale();
  const [currency] = useCurrency();
  const qc = useQueryClient();
  const [now, setNow] = useState(() => Date.now());

  const endsAt = sale && sale.active ? new Date(sale.ends_at).getTime() : null;

  useEffect(() => {
    if (!endsAt) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [endsAt]);

  const left = endsAt ? endsAt - now : 0;
  useEffect(() => {
    if (endsAt && left <= 0) qc.invalidateQueries({ queryKey: ["live-sale"] });
  }, [endsAt, left, qc]);

  if (!sale || !sale.active || !endsAt || left <= 0) return null;

  // Services keep their price unless the sale's services block says otherwise,
  // so "everything" is only promised when they are on sale too.
  const scope = sale.services ? "everything" : "all products";
  const offer =
    sale.discount_type === "percentage"
      ? `${sale.value}% off ${scope}`
      : `${formatFromNgn(sale.value, currency)} off ${scope}`;

  return (
    <div
      role="region"
      aria-label="Sale"
      className="bg-rose/90 text-ink border-b border-rose"
    >
      <p className="mx-auto flex max-w-[1400px] flex-wrap items-center justify-center gap-x-3 gap-y-0.5 px-4 py-2 text-center text-[0.62rem] uppercase tracking-[0.32em]">
        <span className="font-medium">Sale</span>
        <span aria-hidden="true">·</span>
        <span>{offer}</span>
        <span aria-hidden="true">·</span>
        <span>
          Ends in{" "}
          <span className="font-mono normal-case tracking-normal tabular-nums" aria-live="off">
            {countdown(left)}
          </span>
        </span>
      </p>
    </div>
  );
}
