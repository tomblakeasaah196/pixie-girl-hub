import { Clock } from "lucide-react";
import type { PayLinkPreorder } from "@/lib/storefront";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "7 Jan 2027" from "2027-01-07" — no Date parsing, so no timezone shift. */
const dayLabel = (iso: string | null) => {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : null;
};

/**
 * What on this order is still being made, and when it ships — the window she
 * was promised at checkout, kept visible where she checks on her order.
 */
export function PreorderNotice({ preorder }: { preorder: PayLinkPreorder }) {
  const { items, min_weeks: min, max_weeks: max } = preorder;
  const span =
    min && max && min !== max ? `${min}–${max} weeks` : max || min ? `${max || min} weeks` : null;
  const by = dayLabel(preorder.ready_by);
  const names =
    items.length > 1
      ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
      : items[0] || "An item on your order";
  return (
    <div
      role="status"
      className="mt-5 flex items-start gap-3 rounded-md border border-border bg-secondary/40 p-4 text-left"
    >
      <Clock className="mt-0.5 shrink-0 text-gold" size={18} aria-hidden />
      <div className="text-body-sm">
        <p className="font-medium">Pre-order</p>
        <p className="mt-1 text-muted-foreground">
          {names} {items.length > 1 ? "are" : "is"} made to order
          {span ? ` and ${items.length > 1 ? "ship" : "ships"} in about ${span}` : ""}
          {by ? ` (by ${by})` : ""}. Your order is sent once everything is ready.
        </p>
      </div>
    </div>
  );
}

