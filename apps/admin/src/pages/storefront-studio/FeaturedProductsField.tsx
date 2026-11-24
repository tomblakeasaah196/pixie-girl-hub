/**
 * Featured products — Storefront Studio → Pages → Home → Signature.
 *
 * Sits under the section's eyebrow/heading as a "Select featured products"
 * button. It opens a two-step modal that curates the home carousel:
 *
 *   1. PICK  — search the live catalogue and tap products to add them (max 8).
 *              A picked product leaves the suggestions immediately and moves
 *              into the "Selected" tray; remove it from the tray and it comes
 *              back. Search never refetches on a tick, so scroll never jumps.
 *   2. ORDER — drag (or use the arrows) to set the left-to-right order the
 *              customer sees. #1 is the first card.
 *
 * Only ids are stored (`slots.signature.product_ids`). Saving here edits the
 * page draft in memory like every other Studio field; the usual Save draft →
 * Publish puts it on the website. Empty = the carousel falls back to the
 * newest published products, exactly as before this feature existed.
 *
 * Only products a customer can actually open are offered (live + visible on
 * the storefront) — the API enforces that, not this component.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Image as ImageIcon,
  Plus,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Button, MoneyText, Skeleton } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/Modal";
import { toast } from "@/stores/toast";
import { describeError } from "@/lib/error-report";
import {
  FEATURED_PRODUCTS_MAX as MAX,
  featuredResolveKey,
  useActiveBrand,
  useFeaturedProductSearch,
  useResolvedFeaturedProducts,
  type FeaturedProduct,
} from "@/lib/storefront-studio";

const labelCls = "mb-1 block text-[12px] font-medium text-text-muted";

/** The saved slot value → a clean id list (strings only, unique, capped). */
function toIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const v of value) {
    if (typeof v === "string" && v && !out.includes(v)) out.push(v);
    if (out.length >= MAX) break;
  }
  return out;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/* ── Small presentational pieces ─────────────────────────────────────── */

function Thumb({
  product,
  className,
}: {
  product: FeaturedProduct;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "relative block overflow-hidden bg-text-primary/[0.06]",
        className,
      )}
    >
      {product.cover_image_url ? (
        <img
          src={product.cover_image_url}
          alt=""
          loading="lazy"
          draggable={false}
          className="h-full w-full object-cover"
        />
      ) : (
        <span className="grid h-full w-full place-items-center text-text-faint">
          <ImageIcon className="h-4 w-4" aria-hidden />
        </span>
      )}
    </span>
  );
}

/** Pre-order / sold-out corner pill — mirrors what the website card shows. */
function StateBadge({ product }: { product: FeaturedProduct }) {
  const state = product.availability?.state;
  if (state !== "preorder" && state !== "out_of_stock") return null;
  return (
    <span className="rounded-full bg-black/60 px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-[0.14em] text-white backdrop-blur">
      {state === "preorder" ? "Pre-order" : "Sold out"}
    </span>
  );
}

function priceOf(p: FeaturedProduct): number | null {
  const n = Number(p.effective_price_ngn);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ── The field shown inside the Signature section ────────────────────── */

export function FeaturedProductsField({
  value,
  onChange,
}: {
  /** Raw `signature.product_ids` slot value (may be missing on old pages). */
  value: unknown;
  onChange: (ids: string[]) => void;
}) {
  const ids = useMemo(() => toIds(value), [value]);
  const brand = useActiveBrand();
  const qc = useQueryClient();
  const resolved = useResolvedFeaturedProducts(ids);
  const [open, setOpen] = useState(false);

  const cards = resolved.data ?? [];
  const loading = ids.length > 0 && resolved.isLoading;
  // Picks that no longer resolve were hidden/unpublished after being chosen.
  // The website skips them; surface it so the team can re-curate.
  const offline =
    ids.length > 0 && resolved.isSuccess ? Math.max(0, ids.length - cards.length) : 0;

  const commit = useCallback(
    (picked: FeaturedProduct[]) => {
      const next = picked.map((p) => p.styled_id);
      // Seed the cache so the summary strip paints instantly (no skeleton flash).
      if (next.length) qc.setQueryData(featuredResolveKey(brand, next), picked);
      onChange(next);
      setOpen(false);
      toast.success(
        next.length
          ? `${plural(next.length, "featured product")} set`
          : "Featured products cleared",
        {
          description:
            "Press Save draft, then Publish, to put this on the website.",
        },
      );
    },
    [brand, onChange, qc],
  );

  return (
    <div>
      <span className={labelCls}>Featured products</span>
      <p className="mb-2 text-[12px] text-text-muted">
        Hand-pick up to {MAX} products for this carousel and set the order they
        appear in. Leave it empty and the carousel shows your newest products
        automatically.
      </p>

      <div className="space-y-3 rounded-[12px] border hairline bg-text-primary/[0.03] p-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="mr-auto text-[12.5px] text-text-muted">
            {ids.length ? (
              <>
                <span className="font-mono tabular-nums text-text-primary">
                  {ids.length} / {MAX}
                </span>{" "}
                featured
              </>
            ) : (
              "Automatic — showing your newest products"
            )}
          </p>
          {ids.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => commit([])}
              aria-label="Clear featured products"
            >
              Clear
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon={<Sparkles className="h-3.5 w-3.5" aria-hidden />}
            disabled={loading}
            onClick={() => setOpen(true)}
          >
            {ids.length ? "Edit featured products" : "Select featured products"}
          </Button>
        </div>

        {loading && (
          <ol className="flex gap-2 overflow-hidden" aria-busy="true" aria-label="Loading featured products">
            {ids.map((id) => (
              <li key={id} className="w-[64px] shrink-0">
                <Skeleton className="aspect-[3/4] w-full" style={{ height: "auto" }} />
              </li>
            ))}
          </ol>
        )}

        {resolved.isError && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 rounded-[10px] border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger"
          >
            <span className="mr-auto">
              Couldn't load your featured products. {describeError(resolved.error).message}
            </span>
            <Button variant="secondary" size="sm" onClick={() => resolved.refetch()}>
              Try again
            </Button>
          </div>
        )}

        {cards.length > 0 && (
          <ol
            className="flex gap-2 overflow-x-auto pb-1"
            aria-label="Featured products, in order"
          >
            {cards.map((p, i) => (
              <li key={p.styled_id} className="w-[64px] shrink-0" title={p.name}>
                <div className="relative">
                  <Thumb product={p} className="aspect-[3/4] w-full rounded-[8px]" />
                  <span className="absolute left-1 top-1 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-black/65 px-1 font-display text-[11px] leading-none text-white">
                    {i + 1}
                  </span>
                </div>
                <p className="mt-1 truncate text-[10.5px] text-text-muted">{p.name}</p>
              </li>
            ))}
          </ol>
        )}

        {offline > 0 && (
          <p
            role="status"
            className="flex items-start gap-2 rounded-[10px] border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn"
          >
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              {plural(offline, "featured product")} {offline === 1 ? "is" : "are"} no
              longer live (hidden or unpublished), so the website skips{" "}
              {offline === 1 ? "it" : "them"}. Open the picker to replace{" "}
              {offline === 1 ? "it" : "them"}.
            </span>
          </p>
        )}
      </div>

      <FeaturedProductsModal
        open={open}
        initial={cards}
        onClose={() => setOpen(false)}
        onSave={commit}
      />
    </div>
  );
}

/* ── The two-step modal ──────────────────────────────────────────────── */

type Step = "pick" | "order";

function FeaturedProductsModal({
  open,
  initial,
  onClose,
  onSave,
}: {
  open: boolean;
  /** The saved picks (live ones only), in saved order. */
  initial: FeaturedProduct[];
  onClose: () => void;
  onSave: (picked: FeaturedProduct[]) => void;
}) {
  const [step, setStep] = useState<Step>("pick");
  const [picked, setPicked] = useState<FeaturedProduct[]>(initial);
  const [q, setQ] = useState("");
  const [live, setLive] = useState("");

  // Fresh state every time it opens. `initial` is read through a ref so a
  // background refetch of the saved picks can't clobber work in progress.
  const initialRef = useRef(initial);
  initialRef.current = initial;
  useEffect(() => {
    if (!open) return;
    setPicked(initialRef.current);
    setStep("pick");
    setQ("");
    setLive("");
  }, [open]);

  const debouncedQ = useDebounced(q.trim(), 250);
  const search = useFeaturedProductSearch(debouncedQ, open);

  // Flatten the pages (de-duped — a publish mid-scroll can shift a row onto the
  // next page) and hide anything already picked.
  const all = useMemo(() => {
    const seen = new Map<string, FeaturedProduct>();
    for (const page of search.data?.pages ?? [])
      for (const p of page.data) if (!seen.has(p.styled_id)) seen.set(p.styled_id, p);
    return [...seen.values()];
  }, [search.data]);
  const pickedIds = useMemo(() => new Set(picked.map((p) => p.styled_id)), [picked]);
  const suggestions = useMemo(
    () => all.filter((p) => !pickedIds.has(p.styled_id)),
    [all, pickedIds],
  );
  const atCap = picked.length >= MAX;

  const add = (p: FeaturedProduct) => {
    if (atCap || pickedIds.has(p.styled_id)) return;
    setPicked((cur) => [...cur, p]);
    setLive(`Added ${p.name}. ${picked.length + 1} of ${MAX} picked.`);
  };
  const remove = (p: FeaturedProduct) => {
    setPicked((cur) => cur.filter((x) => x.styled_id !== p.styled_id));
    setLive(`Removed ${p.name}. ${picked.length - 1} of ${MAX} picked.`);
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= picked.length || from === to) return;
    const name = picked[from].name;
    setPicked((cur) => arrayMove(cur, from, to));
    setLive(`${name} moved to position ${to + 1} of ${picked.length}.`);
  };

  const sensors = useSensors(
    // A small distance keeps a plain tap/scroll on the handle from starting a drag.
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const from = picked.findIndex((p) => p.styled_id === e.active.id);
    const to = picked.findIndex((p) => p.styled_id === e.over!.id);
    if (from >= 0 && to >= 0) move(from, to);
  };

  const hadPicks = initial.length > 0;
  const empty = picked.length === 0;

  const counter = (
    <span
      className="mr-auto font-mono text-[12px] tabular-nums text-text-muted"
      aria-hidden
    >
      {picked.length} / {MAX} picked
    </span>
  );

  const footer =
    step === "pick" ? (
      <>
        {counter}
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        {empty && hadPicks ? (
          <Button variant="primary" onClick={() => onSave([])}>
            Clear selection
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={empty}
            onClick={() => setStep("order")}
            icon={<ArrowRight className="h-4 w-4" aria-hidden />}
            // icon renders before the label; keep the arrow trailing instead.
            className="flex-row-reverse"
          >
            Next: Order
          </Button>
        )}
      </>
    ) : (
      <>
        {counter}
        <Button
          variant="secondary"
          onClick={() => setStep("pick")}
          icon={<ArrowLeft className="h-4 w-4" aria-hidden />}
        >
          Back
        </Button>
        <Button
          variant="primary"
          onClick={() => onSave(picked)}
          aria-label={empty ? "Clear selection" : "Save featured products"}
        >
          {empty ? (
            "Clear selection"
          ) : (
            // One span: the Button is a flex row, so loose text + a span would
            // become two flex items with a gap between them.
            <span>
              Save<span className="max-sm:hidden"> featured products</span>
            </span>
          )}
        </Button>
      </>
    );

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      footer={footer}
      title={
        <span>
          Featured products
          <span className="ml-2.5 align-middle font-sans text-[10.5px] font-semibold uppercase tracking-[0.18em] text-text-faint">
            Step {step === "pick" ? 1 : 2} of 2 · {step === "pick" ? "Pick" : "Order"}
          </span>
        </span>
      }
    >
      <p className="sr-only" role="status" aria-live="polite">
        {live}
      </p>

      {step === "pick" ? (
        <PickStep
          picked={picked}
          suggestions={suggestions}
          loadedCount={all.length}
          q={q}
          setQ={setQ}
          debouncedQ={debouncedQ}
          atCap={atCap}
          onAdd={add}
          onRemove={remove}
          search={search}
        />
      ) : (
        <OrderStep
          picked={picked}
          sensors={sensors}
          onDragEnd={onDragEnd}
          onMove={move}
          onRemove={remove}
          onBack={() => setStep("pick")}
        />
      )}
    </Modal>
  );
}

/* ── Step 1 — Pick ───────────────────────────────────────────────────── */

function PickStep({
  picked,
  suggestions,
  loadedCount,
  q,
  setQ,
  debouncedQ,
  atCap,
  onAdd,
  onRemove,
  search,
}: {
  picked: FeaturedProduct[];
  suggestions: FeaturedProduct[];
  /** Products loaded so far, BEFORE hiding the picked ones. */
  loadedCount: number;
  q: string;
  setQ: (v: string) => void;
  debouncedQ: string;
  atCap: boolean;
  onAdd: (p: FeaturedProduct) => void;
  onRemove: (p: FeaturedProduct) => void;
  search: ReturnType<typeof useFeaturedProductSearch>;
}) {
  const firstLoad = search.isLoading;
  const stale = search.isPlaceholderData;

  return (
    <div className="space-y-4">
      {/* Selected tray — picked products live here, not in the suggestions. */}
      <section aria-label="Selected products">
        <div className="mb-2 flex items-baseline justify-between">
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.18em] text-text-faint">
            Selected
          </h3>
          <span className="font-mono text-[12px] tabular-nums text-text-muted">
            {picked.length} / {MAX}
          </span>
        </div>
        {picked.length === 0 ? (
          <p className="rounded-[10px] border border-dashed hairline px-3 py-3 text-center text-[12.5px] text-text-muted">
            Nothing picked yet — tap a product below to add it.
          </p>
        ) : (
          <ul className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
            {picked.map((p) => (
              <li
                key={p.styled_id}
                className="flex w-[176px] shrink-0 items-center gap-2 rounded-[10px] border hairline bg-text-primary/[0.04] p-1.5 pr-1"
              >
                <Thumb product={p} className="h-11 w-8 shrink-0 rounded-[6px]" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
                  {p.name}
                </span>
                <button
                  type="button"
                  onClick={() => onRemove(p)}
                  aria-label={`Remove ${p.name}`}
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-text-muted outline-none transition hover:bg-text-primary/10 hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent-glow"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Search */}
      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-faint"
          aria-hidden
        />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search by name, code or colour…"
          aria-label="Search products"
          className="h-[42px] w-full rounded-[11px] border hairline bg-text-primary/[0.04] pl-9 pr-3 text-[13px] text-text-primary outline-none transition focus:border-accent-deep"
          autoComplete="off"
          data-lpignore="true"
          data-1p-ignore=""
          data-form-type="other"
        />
      </div>

      {atCap && (
        <p
          role="status"
          className="rounded-[10px] border border-accent/30 bg-accent/10 px-3 py-2 text-[12.5px] text-text-primary"
        >
          You've picked {MAX} — remove one above to add a different product.
        </p>
      )}

      {/* Suggestions */}
      {firstLoad ? (
        <ul
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4"
          aria-busy="true"
          aria-label="Loading products"
        >
          {Array.from({ length: 8 }, (_, i) => (
            <li key={i}>
              <Skeleton
                className="aspect-[3/4] w-full rounded-[12px]"
                style={{ height: "auto" }}
              />
            </li>
          ))}
        </ul>
      ) : search.isError && loadedCount === 0 ? (
        <div
          role="alert"
          className="rounded-[12px] border border-danger/40 bg-danger/10 px-4 py-6 text-center"
        >
          <p className="text-[13px] font-medium text-danger">Couldn't load products</p>
          <p className="mx-auto mt-1 max-w-[360px] text-[12px] text-text-muted">
            {describeError(search.error).message}
          </p>
          <Button className="mt-3" variant="secondary" size="sm" onClick={() => search.refetch()}>
            Try again
          </Button>
        </div>
      ) : loadedCount === 0 ? (
        <div className="rounded-[12px] border border-dashed hairline px-4 py-10 text-center">
          <p className="font-display text-[16px]">
            {debouncedQ ? `No products match “${debouncedQ}”` : "No live products yet"}
          </p>
          <p className="mx-auto mt-1 max-w-[340px] text-[12.5px] text-text-muted">
            {debouncedQ
              ? "Try a shorter word, or a colour or product code."
              : "Only products that are live and visible on the website can be featured. Publish some from Catalogue first."}
          </p>
          {debouncedQ && (
            <Button className="mt-3" variant="secondary" size="sm" onClick={() => setQ("")}>
              Clear search
            </Button>
          )}
        </div>
      ) : (
        <>
          {suggestions.length === 0 ? (
            <p className="rounded-[10px] border border-dashed hairline px-3 py-6 text-center text-[12.5px] text-text-muted">
              Every product shown here is already picked.
              {search.hasNextPage ? " Show more to keep browsing." : ""}
            </p>
          ) : (
            <ul
              className={cn(
                "grid grid-cols-2 gap-3 transition-opacity sm:grid-cols-3 md:grid-cols-4",
                stale && "opacity-60",
              )}
              aria-label="Products you can feature"
              aria-busy={stale}
            >
              {suggestions.map((p) => {
                const price = priceOf(p);
                return (
                  <li key={p.styled_id}>
                    <button
                      type="button"
                      disabled={atCap}
                      onClick={() => onAdd(p)}
                      aria-label={`Add ${p.name}`}
                      className="group relative block aspect-[3/4] w-full overflow-hidden rounded-[12px] border hairline bg-text-primary/[0.04] text-left outline-none transition hover:border-accent/60 focus-visible:ring-2 focus-visible:ring-accent-glow disabled:pointer-events-none disabled:opacity-45"
                    >
                      {p.cover_image_url ? (
                        <img
                          src={p.cover_image_url}
                          alt=""
                          loading="lazy"
                          draggable={false}
                          className="h-full w-full object-cover motion-safe:transition-transform motion-safe:duration-500 group-hover:scale-[1.04]"
                        />
                      ) : (
                        <span className="grid h-full w-full place-items-center text-text-faint">
                          <ImageIcon className="h-6 w-6" aria-hidden />
                        </span>
                      )}
                      <span className="absolute inset-x-0 bottom-0 block bg-gradient-to-t from-black/85 via-black/45 to-transparent p-2.5 pt-9">
                        <span className="line-clamp-2 block text-[12.5px] font-medium leading-tight text-white">
                          {p.name}
                        </span>
                        {price != null && (
                          <MoneyText ngn={price} className="mt-0.5 block text-[11px] text-white/75" />
                        )}
                      </span>
                      <span className="absolute left-2 top-2">
                        <StateBadge product={p} />
                      </span>
                      <span
                        aria-hidden
                        className="absolute right-2 top-2 grid h-7 w-7 place-items-center rounded-full bg-black/60 text-white backdrop-blur transition group-hover:bg-accent-deep"
                      >
                        <Plus className="h-4 w-4" />
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {search.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                size="sm"
                disabled={search.isFetchingNextPage}
                onClick={() => search.fetchNextPage()}
              >
                {search.isFetchingNextPage ? "Loading…" : "Show more products"}
              </Button>
            </div>
          )}
          {search.isError && (
            <p role="alert" className="text-center text-[12px] text-danger">
              Couldn't load more. {describeError(search.error).message}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/* ── Step 2 — Order ──────────────────────────────────────────────────── */

function OrderStep({
  picked,
  sensors,
  onDragEnd,
  onMove,
  onRemove,
  onBack,
}: {
  picked: FeaturedProduct[];
  sensors: ReturnType<typeof useSensors>;
  onDragEnd: (e: DragEndEvent) => void;
  onMove: (from: number, to: number) => void;
  onRemove: (p: FeaturedProduct) => void;
  onBack: () => void;
}) {
  if (picked.length === 0) {
    return (
      <div className="rounded-[12px] border border-dashed hairline px-4 py-10 text-center">
        <p className="font-display text-[16px]">Nothing to order</p>
        <p className="mx-auto mt-1 max-w-[340px] text-[12.5px] text-text-muted">
          Save now to go back to the automatic newest-products carousel, or go back
          and pick some products.
        </p>
        <Button className="mt-3" variant="secondary" size="sm" onClick={onBack}>
          Back to picking
        </Button>
      </div>
    );
  }

  // After an arrow press the row re-sorts; hand focus to the same arrow on the
  // moved row (or its opposite at the ends) so keyboard users can keep nudging.
  const nudge = (index: number, dir: -1 | 1) => {
    const id = picked[index].styled_id;
    onMove(index, index + dir);
    setTimeout(() => {
      const root = document.querySelector<HTMLElement>(`[data-feat-row="${id}"]`);
      const same = root?.querySelector<HTMLButtonElement>(`[data-dir="${dir}"]:not(:disabled)`);
      (same ?? root?.querySelector<HTMLButtonElement>(`[data-dir="${-dir}"]:not(:disabled)`))?.focus();
    }, 0);
  };

  return (
    <div className="space-y-3">
      <p className="text-[12.5px] text-text-muted">
        Drag the handle — or use the arrows — to set the order. <strong className="font-semibold text-text-primary">#1</strong> is
        the first card customers see in the carousel.
      </p>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext
          items={picked.map((p) => p.styled_id)}
          strategy={verticalListSortingStrategy}
        >
          <ol className="space-y-2">
            {picked.map((p, i) => (
              <OrderRow
                key={p.styled_id}
                product={p}
                index={i}
                count={picked.length}
                onNudge={(dir) => nudge(i, dir)}
                onRemove={() => onRemove(p)}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
    </div>
  );
}

function OrderRow({
  product,
  index,
  count,
  onNudge,
  onRemove,
}: {
  product: FeaturedProduct;
  index: number;
  count: number;
  onNudge: (dir: -1 | 1) => void;
  onRemove: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: product.styled_id });
  const price = priceOf(product);
  const iconBtn =
    "grid h-9 w-9 place-items-center rounded-[9px] text-text-muted outline-none transition hover:bg-text-primary/10 hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent-glow disabled:pointer-events-none disabled:opacity-30";

  return (
    <li
      ref={setNodeRef}
      data-feat-row={product.styled_id}
      // Vertical-only: the list is a single column, so a drag must never wander
      // sideways out of the dialog.
      style={{
        transform: CSS.Transform.toString(transform && { ...transform, x: 0 }),
        transition,
      }}
      className={cn(
        "flex items-center gap-2 rounded-[12px] border hairline bg-text-primary/[0.04] p-2 pr-1.5",
        isDragging && "relative z-10 border-accent/60 shadow-glass",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        aria-label={`Drag to reorder ${product.name}. Position ${index + 1} of ${count}.`}
        className="grid h-10 w-8 shrink-0 cursor-grab touch-none place-items-center rounded-[8px] text-text-faint outline-none transition hover:bg-text-primary/[0.06] hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent-glow active:cursor-grabbing"
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-4 w-4" aria-hidden />
      </button>
      <span
        className="w-6 shrink-0 text-center font-display text-[20px] leading-none tabular-nums text-text-primary"
        aria-hidden
      >
        {index + 1}
      </span>
      <Thumb product={product} className="h-14 w-11 shrink-0 rounded-[8px]" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-medium">{product.name}</p>
        <p className="truncate font-mono text-[11px] text-text-faint">
          {[product.styled_code, price != null ? <MoneyText key="m" ngn={price} className="font-mono text-[11px] font-normal" /> : null]
            .filter(Boolean)
            .map((part, i) => (
              <span key={i}>
                {i > 0 ? " · " : ""}
                {part}
              </span>
            ))}
        </p>
      </div>
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          data-dir="-1"
          className={iconBtn}
          disabled={index === 0}
          onClick={() => onNudge(-1)}
          aria-label={`Move ${product.name} up`}
        >
          <ChevronUp className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          data-dir="1"
          className={iconBtn}
          disabled={index === count - 1}
          onClick={() => onNudge(1)}
          aria-label={`Move ${product.name} down`}
        >
          <ChevronDown className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          className={cn(iconBtn, "hover:text-danger")}
          onClick={onRemove}
          aria-label={`Remove ${product.name}`}
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </li>
  );
}
