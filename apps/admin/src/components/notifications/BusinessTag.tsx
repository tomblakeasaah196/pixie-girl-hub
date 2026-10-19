import { useBusinesses } from "@/stores/business";

/**
 * Which business a notification belongs to — shown only when there is more
 * than one, since the bell lists every business's notifications together.
 * The dot carries the business's own gradient (data, like the switcher's
 * logo tile); the name stays in the muted text token.
 */
export function BusinessTag({ businessKey }: { businessKey: string | null }) {
  const businesses = useBusinesses();
  if (!businessKey || businesses.length < 2) return null;
  const b = businesses.find((x) => x.key === businessKey);
  if (!b) return null;
  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-text-faint">
      <span
        aria-hidden
        className="w-1.5 h-1.5 rounded-full shrink-0"
        style={{ background: `linear-gradient(140deg, ${b.grad1}, ${b.grad2})` }}
      />
      {b.name}
    </span>
  );
}
