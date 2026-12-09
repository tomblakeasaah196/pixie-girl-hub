/**
 * Refund → "Move to another order": pick the order that receives the money.
 *
 * Defaults to the SAME customer's open orders that still owe something (owner
 * decision, Dec 2026). "Another customer's order" switches to a search across
 * every open order in this business and asks why. The server enforces the
 * same rules (receiving order open, amount within what it owes, a reason for
 * another customer's order).
 */
import { useEffect, useState } from "react";
import { Search, ArrowRightLeft } from "lucide-react";
import { MoneyText, Pill } from "@/components/ui/primitives";
import { Toggle } from "@/components/ui/controls";
import { Field, TextInput } from "@/components/ui/Form";
import { cn } from "@/lib/cn";
import { useOrders } from "@/pages/sales/hooks";
import type { SalesOrder } from "@/pages/sales/types";

const num = (v: string | number | null | undefined) => Number(v ?? 0) || 0;

export function MoveToOrderPicker({
  contactId,
  contactName,
  sourceOrderId,
  selected,
  onSelect,
  otherCustomer,
  onOtherCustomer,
  reason,
  onReason,
}: {
  contactId: string | null;
  contactName: string | null;
  sourceOrderId: string | null;
  selected: SalesOrder | null;
  onSelect: (o: SalesOrder | null) => void;
  otherCustomer: boolean;
  onOtherCustomer: (v: boolean) => void;
  reason: string;
  onReason: (v: string) => void;
}) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const searching = otherCustomer && debounced.length >= 2;
  const { data, isLoading, isError, refetch } = useOrders(
    otherCustomer
      ? {
          outstanding_balance: true,
          search: searching ? debounced : undefined,
          page_size: 8,
        }
      : {
          outstanding_balance: true,
          contact_id: contactId ?? undefined,
          page_size: 20,
        },
  );
  const rows = (data?.data ?? []).filter(
    (o) => o.order_id !== sourceOrderId && num(o.balance_due_ngn) > 0,
  );
  const showList = !otherCustomer || searching;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-[10.5px] uppercase tracking-[0.1em] font-bold text-text-muted">
        <ArrowRightLeft className="w-3.5 h-3.5" />
        Move it to which order?
      </div>

      <Toggle
        checked={otherCustomer}
        onChange={(v) => {
          onOtherCustomer(v);
          onSelect(null);
        }}
        label="Another customer's order"
      />

      {otherCustomer && (
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-faint pointer-events-none" />
          <input
            aria-label="Find the order to pay"
            placeholder="Order # or customer name"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-full h-[42px] pl-10 pr-3 rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[14px] outline-none focus:border-accent/50"
            autoComplete="off"
            data-lpignore="true"
            data-1p-ignore=""
            data-form-type="other"
          />
        </div>
      )}

      {showList && isLoading && (
        <div className="space-y-2">
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="h-[56px] rounded-[11px] bg-text-primary/[0.04] animate-pulse" />
          ))}
        </div>
      )}
      {showList && isError && (
        <button
          type="button"
          onClick={() => refetch()}
          className="w-full p-3 rounded-[11px] border border-danger/30 bg-danger/[0.06] text-[13px] text-left"
        >
          Couldn't load orders. Tap to try again.
        </button>
      )}
      {showList && !isLoading && !isError && rows.length === 0 && (
        <div className="p-4 text-center text-[13px] text-text-muted rounded-[11px] border border-dashed border-line">
          {otherCustomer
            ? `No open order with a balance matches “${debounced}”.`
            : `${contactName ?? "This customer"} has no other order that still owes money. Create the new order first, or switch on “Another customer's order”.`}
        </div>
      )}
      {otherCustomer && !searching && (
        <p className="text-[12px] text-text-faint">Type at least 2 letters to search.</p>
      )}

      {showList && rows.length > 0 && (
        <div className="space-y-2" role="radiogroup" aria-label="Order to pay">
          {rows.map((o) => {
            const on = selected?.order_id === o.order_id;
            return (
              <button
                key={o.order_id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => onSelect(on ? null : o)}
                className={cn(
                  "w-full text-left p-3 rounded-[11px] border transition-colors flex items-center justify-between gap-3",
                  on
                    ? "border-accent/60 bg-accent/10"
                    : "border-line hover:border-accent/40 hover:bg-text-primary/[0.03]",
                )}
              >
                <span className="min-w-0">
                  <span className="block text-[14px] font-semibold font-mono truncate">
                    {o.order_number}
                  </span>
                  <span className="block text-[12px] text-text-muted truncate">
                    {o.contact_name ?? "Customer"}
                  </span>
                </span>
                <span className="text-right shrink-0">
                  <span className="block text-[11px] text-text-faint">Owes</span>
                  <MoneyText ngn={num(o.balance_due_ngn)} className="text-[14px]" />
                </span>
                {on && <Pill tone="info">Selected</Pill>}
              </button>
            );
          })}
        </div>
      )}

      {otherCustomer && selected && (
        <Field
          label="Why is this customer's money paying that order?"
          hint="required"
        >
          <TextInput
            value={reason}
            maxLength={500}
            onChange={(e) => onReason(e.target.value)}
            placeholder={`e.g. ${contactName ?? "The customer"} is paying for a friend's order`}
          />
        </Field>
      )}
    </div>
  );
}
