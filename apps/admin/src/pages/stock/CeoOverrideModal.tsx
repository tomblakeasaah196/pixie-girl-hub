import { useEffect, useMemo, useRef, useState } from "react";
import { Minus, Plus, Search, X } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button, Pill } from "@/components/ui/primitives";
import { cn } from "@/lib/cn";
import { toast } from "@/stores/toast";
import { useCeoOverride, useProductStock, useStockLocations } from "./hooks";
import type { ProductStockRow, StockLocation } from "./types";

/**
 * CEO Override — the CEO / COO add or deduct units of any base product in a
 * few taps: pick Add or Deduct, search, tap the product, push. It posts at
 * once (no approval loop — they ARE the approvers) as a 'ceo_override'
 * adjustment, and the success toast carries a one-tap Undo.
 *
 * Built for a phone: the Modal is a bottom sheet there, every target is at
 * least 44px tall, picking a product closes the keyboard, and after a push the
 * sheet stays open and resets so the next product is one search away.
 */

export type OverrideDirection = "add" | "deduct";

const QUICK_QTY = [1, 2, 5, 10];

/** Same pick the API's getDefaultLocation makes: the flagged default, else
 *  the oldest active location. */
function defaultLocationId(locations: StockLocation[]): string {
  const active = locations.filter((l) => l.is_active);
  const flagged = active.find((l) => l.is_default);
  if (flagged) return flagged.location_id;
  const oldest = [...active].sort((a, b) =>
    a.created_at.localeCompare(b.created_at),
  )[0];
  return oldest?.location_id ?? "";
}

export function CeoOverrideModal({
  open,
  initialDirection,
  onClose,
}: {
  open: boolean;
  initialDirection: OverrideDirection;
  onClose: () => void;
}) {
  const [direction, setDirection] = useState<OverrideDirection>(initialDirection);
  const [locationId, setLocationId] = useState("");
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [product, setProduct] = useState<ProductStockRow | null>(null);
  const [qty, setQty] = useState(1);
  const searchRef = useRef<HTMLInputElement>(null);

  const locations = useStockLocations();
  const activeLocations = useMemo(
    () => ((locations.data ?? []) as StockLocation[]).filter((l) => l.is_active),
    [locations.data],
  );
  const { push, undo } = useCeoOverride();

  // Mounted per open (see OverviewTab), so state starts clean. Focus the
  // search a frame later — the Modal's focus trap moves focus to its first
  // control on open and would otherwise win.
  useEffect(() => {
    const id = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (!locationId && activeLocations.length)
      setLocationId(defaultLocationId(activeLocations));
  }, [activeLocations, locationId]);

  useEffect(() => {
    const id = setTimeout(() => setDebouncedQ(q.trim()), 150);
    return () => clearTimeout(id);
  }, [q]);

  // Empty search → the most recently moved products, so a routine fix is
  // often a single tap with no typing at all.
  const results = useProductStock({
    q: debouncedQ || undefined,
    location_id: locationId || undefined,
    sort: debouncedQ ? "stock" : "recent",
    page: 1,
    page_size: 8,
  });
  const list = locationId ? (results.data?.data ?? []) : [];

  const location = activeLocations.find((l) => l.location_id === locationId);
  const isAdd = direction === "add";
  const tooMany = !isAdd && product !== null && qty > product.available;
  const canPush = !!product && !!locationId && qty >= 1 && !tooMany && !push.isPending;

  const pick = (row: ProductStockRow) => {
    setProduct(row);
    setQ("");
    // Close the phone keyboard so the quantity + push button are in view.
    searchRef.current?.blur();
  };

  const clearProduct = () => {
    setProduct(null);
    requestAnimationFrame(() => searchRef.current?.focus());
  };

  const submit = () => {
    if (!canPush || !product) return;
    push.mutate(
      { direction, product_id: product.product_id, quantity: qty, location_id: locationId },
      {
        onSuccess: (res) => {
          const sign = res.direction === "add" ? "+" : "−";
          toast.success(`${sign}${res.quantity} ${res.product.name}`, {
            description: `${res.adjustment_number} · CEO Override · now ${res.on_hand_after} on hand at ${res.location.display_name}`,
            durationMs: 10000,
            action: { label: "Undo", onClick: () => undo.mutate(res.adjustment_id) },
          });
          // Ready for the next one: same direction + location, fresh product.
          setProduct(null);
          setQty(1);
          requestAnimationFrame(() => searchRef.current?.focus());
        },
        onError: (e) =>
          toast.error(`Couldn't ${isAdd ? "add" : "deduct"} stock`, {
            description: e instanceof Error ? e.message : "Please try again.",
          }),
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title={
        <span className="flex flex-wrap items-center gap-2">
          Quick stock adjust
          <Pill tone="accent">CEO Override</Pill>
        </span>
      }
      footer={
        <Button
          variant={isAdd ? "primary" : "danger"}
          className={cn(
            "w-full h-12 text-[14px]",
            // Solid, like the Add button — a deduction is just as deliberate.
            !isAdd && "bg-danger border-danger text-white hover:bg-danger/90",
          )}
          disabled={!canPush}
          onClick={submit}
        >
          {push.isPending
            ? "Saving…"
            : !product
              ? "Pick a product"
              : isAdd
                ? `Add ${qty} to stock`
                : `Deduct ${qty} from stock`}
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {/* Add / Deduct */}
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Direction">
          {(["add", "deduct"] as const).map((d) => {
            const active = direction === d;
            return (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setDirection(d)}
                className={cn(
                  "h-12 rounded-xl border font-semibold text-[14px] inline-flex items-center justify-center gap-2 transition-colors",
                  active && d === "add" && "bg-success/15 border-success/50 text-success",
                  active && d === "deduct" && "bg-danger/15 border-danger/50 text-danger",
                  !active && "border-line text-text-muted hover:bg-text-primary/[0.05]",
                )}
              >
                {d === "add" ? <Plus className="w-4 h-4" /> : <Minus className="w-4 h-4" />}
                {d === "add" ? "Add stock" : "Deduct stock"}
              </button>
            );
          })}
        </div>

        {/* Location — only worth a row when there is a choice */}
        {activeLocations.length > 1 && (
          <div className="flex gap-2 overflow-x-auto -mx-1 px-1 pb-0.5" aria-label="Location">
            {activeLocations.map((l) => (
              <button
                key={l.location_id}
                type="button"
                onClick={() => {
                  setLocationId(l.location_id);
                  setProduct(null);
                }}
                className={cn(
                  "shrink-0 h-9 px-3 rounded-full border text-[12.5px] font-medium transition-colors",
                  l.location_id === locationId
                    ? "bg-accent/15 border-accent/50 text-text-primary"
                    : "border-line text-text-muted hover:bg-text-primary/[0.05]",
                )}
              >
                {l.display_name}
              </button>
            ))}
          </div>
        )}

        {/* Product: search + tap, or the picked one */}
        {product ? (
          <div className="flex items-center gap-3 min-w-0 p-3 rounded-xl border border-line bg-text-primary/[0.04]">
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold text-text-primary leading-snug break-words">
                {product.name}
              </div>
              <div className="text-[12px] text-text-muted mt-0.5">
                <span className="font-mono text-accent-glow">{product.product_code}</span>
                {" · "}
                {product.on_hand} on hand · {product.available} available
              </div>
            </div>
            <button
              type="button"
              onClick={clearProduct}
              aria-label="Change product"
              className="shrink-0 w-11 h-11 grid place-items-center rounded-lg text-text-faint hover:text-text-primary hover:bg-text-primary/[0.06]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="relative">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-text-faint pointer-events-none" />
              <input
                ref={searchRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && list[0]) {
                    e.preventDefault();
                    pick(list[0]);
                  }
                }}
                type="search"
                inputMode="search"
                enterKeyHint="go"
                aria-label="Search base products"
                placeholder="Search base product, code or SKU"
                className="w-full h-12 pl-10 pr-3 rounded-xl bg-text-primary/[0.04] border border-line text-text-primary text-[15px] outline-none focus:border-accent/50"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore=""
                data-form-type="other"
              />
            </div>
            <div className="flex flex-col max-h-[300px] overflow-y-auto overscroll-contain rounded-xl border border-line divide-y divide-line">
              {results.isLoading && !results.data ? (
                <div className="px-3 py-4 text-[13px] text-text-faint">Searching…</div>
              ) : list.length === 0 ? (
                <div className="px-3 py-4 text-[13px] text-text-faint">
                  {debouncedQ ? `No base products match “${debouncedQ}”.` : "No base products yet."}
                </div>
              ) : (
                list.map((row) => (
                  <button
                    key={row.product_id}
                    type="button"
                    onClick={() => pick(row)}
                    className="flex items-center gap-3 min-h-[52px] px-3 py-2 text-left hover:bg-text-primary/[0.06] active:bg-text-primary/[0.09]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[13.5px] text-text-primary leading-snug break-words">
                        {row.name}
                      </div>
                      <div className="text-[11.5px] font-mono text-accent-glow">{row.product_code}</div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className="text-[14px] font-semibold tabular-nums text-text-primary">
                        {row.available}
                      </div>
                      <div className="text-[10.5px] text-text-faint">available</div>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* Quantity */}
        {product && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-label="One less"
                onClick={() => setQty((n) => Math.max(1, n - 1))}
                className="w-12 h-12 shrink-0 grid place-items-center rounded-xl border border-line text-text-primary hover:bg-text-primary/[0.06]"
              >
                <Minus className="w-4 h-4" />
              </button>
              <input
                value={qty}
                onChange={(e) => {
                  const n = parseInt(e.target.value.replace(/\D/g, ""), 10);
                  setQty(Number.isFinite(n) && n > 0 ? n : 1);
                }}
                onKeyDown={(e) => e.key === "Enter" && submit()}
                inputMode="numeric"
                enterKeyHint="done"
                aria-label="Quantity"
                className="min-w-0 flex-1 h-12 rounded-xl bg-text-primary/[0.04] border border-line text-center text-[20px] font-semibold tabular-nums text-text-primary outline-none focus:border-accent/50"
              />
              <button
                type="button"
                aria-label="One more"
                onClick={() => setQty((n) => n + 1)}
                className="w-12 h-12 shrink-0 grid place-items-center rounded-xl border border-line text-text-primary hover:bg-text-primary/[0.06]"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-4 gap-2">
              {QUICK_QTY.map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setQty(n)}
                  className={cn(
                    "h-10 rounded-lg border text-[13px] font-semibold tabular-nums transition-colors",
                    qty === n
                      ? "bg-text-primary/[0.1] border-text-primary/30 text-text-primary"
                      : "border-line text-text-muted hover:bg-text-primary/[0.05]",
                  )}
                >
                  {n}
                </button>
              ))}
            </div>
            {tooMany && (
              <p className="text-[12.5px] text-danger">
                Only {product.available} available at {location?.display_name ?? "this location"}
                {product.reserved > 0 ? ` — ${product.reserved} more are reserved for orders.` : "."}
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
