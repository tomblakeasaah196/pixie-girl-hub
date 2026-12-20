import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useQuery, keepPreviousData } from "@tanstack/react-query";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Clock, Loader2, Search, Sparkles, X } from "lucide-react";
import {
  getProducts,
  getShades,
  unwrap,
  priceFor,
  wasPriceFor,
  type ProductCard,
} from "@/lib/storefront";
import { mapShades } from "@/lib/home-content";
import { useCurrency, useSearchOpen, openSearch, takeSearchReturnFocus } from "@/lib/useStore";
import { preorderText } from "@/components/availability";
import {
  askPraxisSearch,
  isQuotaError,
  type AiSearchResult,
  type AiSearchTurn,
} from "@/lib/ai-search";
import { fbTrack } from "@/lib/tracking";

/**
 * Site-wide product search — the glass panel behind the header magnifier.
 *
 * Mobile-first: full screen with the keyboard already up, so a shopper on the
 * home page is one tap from typing. Desktop: the same panel as a centred sheet
 * (also opened with "/" or ⌘/Ctrl+K).
 *
 *  - Before typing: recent searches (this device only), popular searches
 *    (words that actually occur in the live catalogue's product names, so every
 *    chip returns something), shade dots, and an "Ask Praxis" card.
 *  - While typing: live results from the same lexical search the Shop page uses
 *    (`/products?q=` — name, styled code or colour, any word order). Tap a row →
 *    the product; "See all results" → /shop?q=… with the search pre-filled.
 *  - Praxis mode: Enter sends the words to the natural-language AI search
 *    (same endpoint and daily quota as the Shop page) and lists its picks here.
 */

const RECENT_KEY = "sf_recent_searches";
const RECENT_MAX = 6;
const SUGGEST_LIMIT = 8;
const FALLBACK_POPULAR = ["Pixie", "Bob", "Curls", "Glueless", "Blonde"];
// Words too generic to be a useful search chip on a hair storefront.
const STOP_WORDS = new Set([
  "the", "and", "with", "for", "from", "by", "of", "in", "on", "a", "an",
  "wig", "wigs", "hair", "unit", "units", "piece", "pieces", "inch", "inches",
  "faitlyn", "pixie girl", "new", "set", "style",
]);

function readRecent(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function writeRecent(list: string[]) {
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {
    /* storage blocked — recents are a nicety */
  }
}

function titleCase(w: string): string {
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** The most common meaningful words across product names (one vote per product). */
export function popularTerms(products: Pick<ProductCard, "name">[], max = 6): string[] {
  const counts = new Map<string, number>();
  for (const p of products) {
    const words = new Set(
      String(p.name || "")
        .toLowerCase()
        .split(/[^a-z\u00c0-\u024f'-]+/)
        .map((w) => w.replace(/^['-]+|['-]+$/g, ""))
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w)),
    );
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => titleCase(w));
}

export function SearchOverlay() {
  const { open, setOpen } = useSearchOpen();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  // "/" or ⌘/Ctrl+K opens search from anywhere (desktop convenience), unless
  // the shopper is already typing in a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing =
        !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        openSearch();
      } else if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Navigating anywhere closes the panel.
  useEffect(() => {
    setOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return (
    <AnimatePresence>
      {open ? <SearchPanel key="search" onClose={() => setOpen(false)} /> : null}
    </AnimatePresence>
  );
}

function SearchPanel({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [currency] = useCurrency();
  const inputRef = useRef<HTMLInputElement>(null);

  const [q, setQ] = useState("");
  const [dq, setDq] = useState("");
  const [recent, setRecent] = useState<string[]>([]);
  const [praxisMode, setPraxisMode] = useState(false);
  const [ai, setAi] = useState<AiSearchResult | null>(null);
  const [aiHistory, setAiHistory] = useState<AiSearchTurn[]>([]);
  const [aiError, setAiError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  // Focus, scroll-lock, Escape, and focus-restore on close.
  useEffect(() => {
    setRecent(readRecent());
    inputRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onEsc);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onEsc);
      const back = takeSearchReturnFocus();
      if (back && document.contains(back)) back.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounce keystrokes into the live query.
  useEffect(() => {
    const id = setTimeout(() => setDq(q.trim()), 220);
    return () => clearTimeout(id);
  }, [q]);

  const term = q.trim();
  const liveEnabled = !praxisMode && dq.length >= 2;
  const suggest = useQuery({
    queryKey: ["search-suggest", dq],
    queryFn: async () => {
      const qs = new URLSearchParams({ q: dq, page: "1", page_size: String(SUGGEST_LIMIT) });
      const res = await getProducts(`?${qs.toString()}`);
      const rows = (unwrap(res) as ProductCard[]) ?? [];
      const total =
        res && typeof res === "object" && "total" in res && typeof (res as { total?: unknown }).total === "number"
          ? (res as { total: number }).total
          : rows.length;
      return { rows, total };
    },
    enabled: liveEnabled,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  const catalogue = useQuery({
    queryKey: ["search-popular"],
    queryFn: async () => (unwrap(await getProducts("?page=1&page_size=60")) as ProductCard[]) ?? [],
    staleTime: 10 * 60_000,
  });
  const popular = useMemo(() => {
    const terms = popularTerms(catalogue.data ?? []);
    return terms.length ? terms : catalogue.isLoading ? [] : FALLBACK_POPULAR;
  }, [catalogue.data, catalogue.isLoading]);

  const { data: shadeRows } = useQuery({ queryKey: ["shades"], queryFn: () => getShades() });
  const shades = mapShades(shadeRows ?? []);

  const remember = (text: string) => {
    const t = text.trim();
    if (!t) return;
    const next = [t, ...recent.filter((r) => r.toLowerCase() !== t.toLowerCase())].slice(0, RECENT_MAX);
    setRecent(next);
    writeRecent(next);
    fbTrack("Search", { search_string: t });
  };

  const clearRecent = () => {
    setRecent([]);
    writeRecent([]);
  };

  const seeAll = (text = term) => {
    if (!text) return;
    remember(text);
    onClose();
    void navigate({ to: "/shop", search: { q: text } });
  };

  const fill = (text: string) => {
    setQ(text);
    setDq(text);
    inputRef.current?.focus();
  };

  const askPraxis = async () => {
    const question = term;
    if (!question || asking) return;
    setAsking(true);
    setAiError(null);
    try {
      const result = await askPraxisSearch(question, aiHistory);
      remember(question);
      setAi(result);
      setAiHistory((h) =>
        [...h, { role: "user" as const, content: question }, { role: "assistant" as const, content: result.message }].slice(-6),
      );
      setQ("");
    } catch (err) {
      setAiError(
        isQuotaError(err)
          ? "You've used today's free Praxis searches — plain search still works."
          : (err as { userMessage?: string })?.userMessage || "Praxis couldn't answer that — please try again.",
      );
    } finally {
      setAsking(false);
    }
  };

  const enterPraxis = () => {
    setPraxisMode(true);
    setAiError(null);
    inputRef.current?.focus();
  };
  const exitPraxis = () => {
    setPraxisMode(false);
    setAi(null);
    setAiHistory([]);
    setAiError(null);
    inputRef.current?.focus();
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (praxisMode) void askPraxis();
    else seeAll();
  };

  const results = suggest.data?.rows ?? [];
  const total = suggest.data?.total ?? 0;
  const showLive = !praxisMode && term.length >= 2;
  const searching = showLive && (dq !== term || suggest.isFetching);
  const placeholder = praxisMode
    ? aiHistory.length
      ? "Ask a follow-up — “something shorter”, “warmer tones”…"
      : "Describe the look — “soft curls for a beach wedding”"
    : "Search wigs, styles or colours";

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      className="fixed inset-0 z-[70]"
    >
      <div className="absolute inset-0 bg-ink/80 backdrop-blur-md" onClick={onClose} aria-hidden="true" />
      <motion.div
        role="dialog"
        aria-modal="true"
        aria-label="Search the catalogue"
        initial={{ y: -16, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: -16, opacity: 0 }}
        transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
        className="relative flex h-[100dvh] w-full flex-col bg-ink/95 backdrop-blur-xl md:mx-auto md:mt-[8vh] md:h-auto md:max-h-[80vh] md:w-[min(720px,92vw)] md:overflow-hidden md:rounded-2xl md:border md:border-taupe/20 md:shadow-2xl"
      >
        {/* Search bar */}
        <form
          role="search"
          onSubmit={onSubmit}
          className="flex items-center gap-2 border-b border-taupe/15 px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] md:px-5 md:pt-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3 rounded-full border border-taupe/30 bg-cream/[0.04] px-4 transition-colors focus-within:border-taupe">
            {praxisMode ? (
              <Sparkles size={17} strokeWidth={1.6} className="shrink-0 text-rose" aria-hidden="true" />
            ) : (
              <Search size={17} strokeWidth={1.6} className="shrink-0 text-taupe" aria-hidden="true" />
            )}
            <input
              ref={inputRef}
              type="search"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={placeholder}
              aria-label={praxisMode ? "Ask Praxis" : "Search products"}
              className="h-12 w-full min-w-0 bg-transparent text-base text-cream placeholder:text-cream/40 outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {q ? (
              <button
                type="button"
                onClick={() => fill("")}
                aria-label="Clear search"
                className="-mr-2 grid h-9 w-9 shrink-0 place-items-center rounded-full text-taupe transition-colors hover:text-cream"
              >
                <X size={16} strokeWidth={1.75} />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-12 shrink-0 px-2 text-[0.62rem] tracking-[0.26em] uppercase text-taupe transition-colors hover:text-cream"
          >
            Close
          </button>
        </form>

        <div className="flex-1 overflow-y-auto overscroll-contain px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-5 md:px-5">
          {praxisMode ? (
            <PraxisBody
              ai={ai}
              asking={asking}
              error={aiError}
              term={term}
              currency={currency}
              onAsk={() => void askPraxis()}
              onExit={exitPraxis}
              onPick={() => onClose()}
            />
          ) : showLive ? (
            <section aria-label="Results">
              <p className="sr-only" aria-live="polite">
                {searching ? "Searching…" : `${total} result${total === 1 ? "" : "s"}`}
              </p>
              {suggest.isLoading && !suggest.data ? (
                <ul className="space-y-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <li key={i} className="flex items-center gap-4 p-2">
                      <div className="h-[72px] w-14 shrink-0 animate-pulse rounded-lg bg-cream/10" />
                      <div className="flex-1 space-y-2">
                        <div className="h-3.5 w-2/3 animate-pulse rounded bg-cream/10" />
                        <div className="h-3 w-1/3 animate-pulse rounded bg-cream/10" />
                      </div>
                    </li>
                  ))}
                </ul>
              ) : suggest.isError ? (
                <div className="py-10 text-center">
                  <p className="text-cream/70">We couldn't load results just now.</p>
                  <button
                    type="button"
                    onClick={() => void suggest.refetch()}
                    className="mt-4 text-[0.62rem] tracking-[0.3em] uppercase text-taupe underline underline-offset-4 hover:text-cream"
                  >
                    Try again
                  </button>
                </div>
              ) : results.length === 0 && !searching ? (
                <div className="py-8 text-center">
                  <p className="font-display text-xl text-cream">No matches for “{term}”</p>
                  <p className="mt-2 text-sm text-cream/60">
                    Try a style or colour — or let Praxis find it from a description.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      enterPraxis();
                      void askPraxis();
                    }}
                    className="mt-5 inline-flex items-center gap-2 rounded-full border border-rose/40 px-5 py-3 text-[0.62rem] tracking-[0.28em] uppercase text-cream transition-colors hover:bg-rose/10"
                  >
                    <Sparkles size={14} strokeWidth={1.6} className="text-rose" />
                    Ask Praxis
                  </button>
                </div>
              ) : (
                <>
                  <div className="mb-2 flex items-center justify-between px-1">
                    <p className="text-[0.58rem] tracking-[0.4em] uppercase text-taupe">Products</p>
                    {searching ? <Loader2 size={14} className="animate-spin text-taupe" aria-hidden="true" /> : null}
                  </div>
                  <ul className={`space-y-1 transition-opacity ${searching ? "opacity-60" : ""}`}>
                    {results.map((p) => (
                      <li key={p.styled_id}>
                        <ResultRow product={p} currency={currency} onPick={() => remember(term)} />
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    onClick={() => seeAll()}
                    className="mt-4 flex w-full items-center justify-between rounded-2xl border border-taupe/25 px-5 py-4 text-left transition-colors hover:bg-cream/[0.05]"
                  >
                    <span className="min-w-0 truncate text-[0.66rem] tracking-[0.26em] uppercase text-cream">
                      See all {total > results.length ? `${total} ` : ""}results for “{term}”
                    </span>
                    <ArrowRight size={15} strokeWidth={1.6} className="shrink-0 text-taupe" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      enterPraxis();
                      void askPraxis();
                    }}
                    className="mt-2 flex w-full items-center gap-3 rounded-2xl px-5 py-3.5 text-left transition-colors hover:bg-rose/10"
                  >
                    <Sparkles size={15} strokeWidth={1.6} className="shrink-0 text-rose" />
                    <span className="min-w-0 truncate text-sm text-cream/80">
                      Ask Praxis about “{term}”
                    </span>
                  </button>
                </>
              )}
            </section>
          ) : (
            <StartBody
              recent={recent}
              popular={popular}
              shades={shades}
              onFill={fill}
              onClearRecent={clearRecent}
              onPraxis={enterPraxis}
              onPickShade={onClose}
            />
          )}
        </div>
      </motion.div>
    </motion.div>
  );
}

// ── Rows & sections ─────────────────────────────────────────────────────────

function ResultRow({
  product: p,
  currency,
  onPick,
}: {
  product: ProductCard;
  currency: string;
  onPick: () => void;
}) {
  const was = wasPriceFor(p, currency);
  const note = preorderText(p.availability);
  return (
    <Link
      to="/product/$slug"
      params={{ slug: p.slug }}
      onClick={onPick}
      className="group flex items-center gap-4 rounded-xl p-2 transition-colors hover:bg-cream/[0.06] focus-visible:bg-cream/[0.06] focus-visible:outline-none"
    >
      <div className="h-[72px] w-14 shrink-0 overflow-hidden rounded-lg bg-card">
        {p.cover_image_url ? (
          <img src={p.cover_image_url} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate font-display text-base text-cream transition-colors group-hover:text-taupe">
          {p.name}
        </p>
        <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-sm">
          <span className="text-taupe">{priceFor(p, currency)}</span>
          {was ? <span className="text-cream/40 line-through">{was}</span> : null}
        </p>
        {note ? (
          <p className="mt-0.5 text-[0.58rem] tracking-[0.2em] uppercase text-cream/50">{note}</p>
        ) : null}
      </div>
      <ArrowRight
        size={15}
        strokeWidth={1.5}
        className="shrink-0 text-taupe/60 transition-transform group-hover:translate-x-0.5"
        aria-hidden="true"
      />
    </Link>
  );
}

const CHIP =
  "inline-flex items-center gap-1.5 rounded-full border border-taupe/30 px-4 py-2.5 text-sm text-cream/85 transition-colors hover:border-taupe hover:bg-cream/[0.05] hover:text-cream";

function StartBody({
  recent,
  popular,
  shades,
  onFill,
  onClearRecent,
  onPraxis,
  onPickShade,
}: {
  recent: string[];
  popular: string[];
  shades: ReturnType<typeof mapShades>;
  onFill: (t: string) => void;
  onClearRecent: () => void;
  onPraxis: () => void;
  onPickShade: () => void;
}) {
  return (
    <div className="space-y-8">
      {recent.length ? (
        <section aria-labelledby="sr-recent">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 id="sr-recent" className="text-[0.58rem] tracking-[0.4em] uppercase text-taupe">
              Recent searches
            </h2>
            <button
              type="button"
              onClick={onClearRecent}
              className="text-[0.55rem] tracking-[0.28em] uppercase text-cream/55 transition-colors hover:text-cream"
            >
              Clear
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {recent.map((r) => (
              <button key={r} type="button" onClick={() => onFill(r)} className={CHIP}>
                <Clock size={13} strokeWidth={1.6} className="text-taupe" aria-hidden="true" />
                {r}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {popular.length ? (
        <section aria-labelledby="sr-popular">
          <h2 id="sr-popular" className="mb-3 text-[0.58rem] tracking-[0.4em] uppercase text-taupe">
            Popular searches
          </h2>
          <div className="flex flex-wrap gap-2">
            {popular.map((p) => (
              <button key={p} type="button" onClick={() => onFill(p)} className={CHIP}>
                {p}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {shades.length ? (
        <section aria-labelledby="sr-shades">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 id="sr-shades" className="text-[0.58rem] tracking-[0.4em] uppercase text-taupe">
              Shop by shade
            </h2>
            <Link
              to="/shades"
              onClick={onPickShade}
              className="text-[0.55rem] tracking-[0.28em] uppercase text-cream/55 transition-colors hover:text-cream"
            >
              View all
            </Link>
          </div>
          <div className="flex flex-wrap gap-3">
            {shades.map((s) => (
              <Link
                key={s.slug}
                to="/shades/$slug"
                params={{ slug: s.slug }}
                onClick={onPickShade}
                aria-label={s.name}
                title={s.name}
                className="h-10 w-10 overflow-hidden rounded-full border border-taupe/25 bg-cover bg-center shadow-sm transition-transform duration-200 hover:scale-110 hover:border-taupe"
                style={
                  s.image ? { backgroundImage: `url(${s.image})` } : { background: s.swatch ?? "var(--taupe)" }
                }
              >
                <span className="sr-only">{s.name}</span>
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      <button
        type="button"
        onClick={onPraxis}
        className="flex w-full items-center gap-4 rounded-2xl border border-rose/30 bg-rose/[0.06] px-5 py-4 text-left transition-colors hover:bg-rose/10"
      >
        <Sparkles size={20} strokeWidth={1.5} className="shrink-0 text-rose" />
        <span className="min-w-0">
          <span className="block text-[0.66rem] tracking-[0.26em] uppercase text-cream">
            Not sure? Ask Praxis
          </span>
          <span className="mt-1 block text-sm leading-snug text-cream/60">
            Our AI stylist picks pieces from a description — “something chic for a first date”.
          </span>
        </span>
        <ArrowRight size={15} strokeWidth={1.5} className="ml-auto shrink-0 text-taupe" />
      </button>
    </div>
  );
}

function PraxisBody({
  ai,
  asking,
  error,
  term,
  currency,
  onAsk,
  onExit,
  onPick,
}: {
  ai: AiSearchResult | null;
  asking: boolean;
  error: string | null;
  term: string;
  currency: string;
  onAsk: () => void;
  onExit: () => void;
  onPick: () => void;
}) {
  return (
    <section aria-label="Praxis AI search" aria-busy={asking}>
      <button
        type="button"
        onClick={onExit}
        className="mb-5 inline-flex items-center gap-1.5 text-[0.58rem] tracking-[0.3em] uppercase text-cream/55 transition-colors hover:text-cream"
      >
        <ArrowLeft size={13} strokeWidth={1.75} />
        Back to search
      </button>

      {asking ? (
        <div className="flex items-center gap-3 rounded-2xl border border-rose/25 bg-rose/5 p-5" aria-live="polite">
          <Loader2 size={16} className="animate-spin text-rose" />
          <p className="text-sm text-cream/75">Praxis is choosing pieces for you…</p>
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-taupe/25 p-5" role="alert">
          <p className="text-sm text-cream/80">{error}</p>
          {term ? (
            <button
              type="button"
              onClick={onAsk}
              className="mt-3 text-[0.6rem] tracking-[0.3em] uppercase text-taupe underline underline-offset-4 hover:text-cream"
            >
              Try again
            </button>
          ) : null}
        </div>
      ) : ai ? (
        <>
          <div className="rounded-2xl border border-rose/25 bg-rose/5 p-5" aria-live="polite">
            <p className="text-[0.58rem] tracking-[0.35em] uppercase text-rose">Praxis</p>
            <p className="mt-2 leading-relaxed text-cream/85">{ai.message}</p>
            {ai.followup_question ? (
              <p className="mt-2 text-sm italic text-cream/60">{ai.followup_question}</p>
            ) : null}
          </div>
          {ai.products.length ? (
            <ul className="mt-4 space-y-1">
              {ai.products.map((p) => (
                <li key={p.styled_id}>
                  <ResultRow product={p} currency={currency} onPick={onPick} />
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-6 text-center text-sm text-cream/55">
              Praxis didn't find a match in the current catalogue — try rephrasing.
            </p>
          )}
        </>
      ) : (
        <div className="rounded-2xl border border-rose/25 bg-rose/5 p-5">
          <p className="text-[0.58rem] tracking-[0.35em] uppercase text-rose">Ask Praxis</p>
          <p className="mt-2 leading-relaxed text-cream/80">
            Tell our AI stylist the occasion, the look or the budget, then press search. For example:
          </p>
          <ul className="mt-3 space-y-1.5 text-sm italic text-cream/60">
            <li>“A low-maintenance bob for work”</li>
            <li>“Something bold for a birthday dinner”</li>
            <li>“Natural-looking curls for every day”</li>
          </ul>
          {term ? (
            <button
              type="button"
              onClick={onAsk}
              className="mt-5 inline-flex items-center gap-2 rounded-full bg-taupe px-5 py-3 text-[0.62rem] tracking-[0.28em] uppercase text-ink transition-opacity hover:opacity-90"
            >
              <Sparkles size={14} strokeWidth={1.6} />
              Ask Praxis
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
