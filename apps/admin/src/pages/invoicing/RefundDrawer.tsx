/**
 * Refund drawer — "the customer got money back", recorded in one step.
 *
 * Owner directive (Nov 2026): no more credit notes, no line items. Find the
 * paid invoice by customer name, order number or invoice number, say how much
 * went back, why, and how it was sent (optionally the transaction id). The
 * server works out where the money comes from on the books, nets an
 * overpayment off the order, and — when asked — cancels the order in the
 * same step. Only paid / part-paid invoices are offered.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Search, ArrowLeft, Info, AlertTriangle, Undo2 } from "lucide-react";
import { Drawer } from "@/components/ui/Drawer";
import { Button, Card, MoneyText, Pill } from "@/components/ui/primitives";
import { NumberField, Toggle } from "@/components/ui/controls";
import { Field, TextInput } from "@/components/ui/Form";
import { useToastStore } from "@/components/notifications/NotificationToast";
import { toastReport } from "@/lib/error-report";
import { money } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useInvoices, useRecordRefund, useRefundQuote } from "./hooks";
import { INVOICE_STATUS, REFUND_REASON_OPTIONS } from "./constants";
import type { Invoice, Refund, RefundMethod, RefundReasonCategory } from "./types";
import { MoveToOrderPicker } from "./MoveToOrderPicker";
import type { SalesOrder } from "@/pages/sales/types";

const num = (v: string | number | null | undefined) => Number(v ?? 0) || 0;

/** A row of tap-to-pick chips (single choice). */
function Chips<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T | "";
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={cn(
              "px-3 h-9 rounded-[10px] text-[13px] font-semibold border transition-colors",
              on
                ? "bg-accent-deep text-[#F4E9D9] border-transparent"
                : "border-line text-text-muted hover:text-text-primary hover:bg-text-primary/[0.05]",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function InvoicePicker({ onPick }: { onPick: (inv: Invoice) => void }) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const { data, isLoading, isError, refetch } = useInvoices({
    refundable: true,
    search: debounced.length >= 2 ? debounced : undefined,
    page_size: 8,
  });
  const rows = data?.data ?? [];

  return (
    <div className="space-y-3">
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-faint pointer-events-none" />
        <input
          autoFocus
          aria-label="Find the payment to refund"
          placeholder="Customer name, order # or invoice #"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="w-full h-[46px] pl-10 pr-3 rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[14px] outline-none focus:border-accent/50"
          autoComplete="off"
          data-lpignore="true"
          data-1p-ignore=""
          data-form-type="other"
        />
      </div>
      <div className="text-[11.5px] text-text-faint">
        {debounced.length >= 2
          ? "Paid and part-paid invoices matching your search"
          : "Most recent paid and part-paid invoices"}
      </div>

      {isLoading && (
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-[60px] rounded-[11px] bg-text-primary/[0.04] animate-pulse" />
          ))}
        </div>
      )}
      {isError && (
        <div className="p-3 rounded-[11px] border border-danger/30 bg-danger/[0.06] text-[13px] flex items-center justify-between gap-3">
          <span>Couldn't load invoices.</span>
          <Button variant="secondary" size="sm" onClick={() => refetch()}>
            Try again
          </Button>
        </div>
      )}
      {!isLoading && !isError && rows.length === 0 && (
        <div className="p-6 text-center text-[13px] text-text-muted rounded-[11px] border border-dashed border-line">
          {debounced.length >= 2
            ? `No paid invoice matches “${debounced}”. Only paid or part-paid invoices can be refunded.`
            : "No paid invoices yet — refunds start from money that was paid."}
        </div>
      )}

      <div className="space-y-2">
        {rows.map((inv) => {
          const paid = num(inv.order_amount_paid_ngn ?? inv.amount_paid_ngn);
          const total = num(inv.order_total_ngn ?? inv.total_ngn);
          const over = paid - total;
          const st = INVOICE_STATUS[inv.status];
          return (
            <button
              key={inv.invoice_id}
              type="button"
              onClick={() => onPick(inv)}
              className="w-full text-left p-3 rounded-[11px] border border-line hover:border-accent/40 hover:bg-text-primary/[0.03] transition-colors"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[14px] font-semibold truncate">
                    {inv.contact_name ?? "Customer"}
                  </div>
                  <div className="text-[12px] text-text-muted font-mono truncate">
                    {inv.order_number ? `${inv.order_number} · ` : ""}
                    {inv.invoice_number}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="text-[11px] text-text-faint">Paid</div>
                  <MoneyText ngn={paid} className="text-[14px]" />
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {st && <Pill tone={st.tone}>{st.label}</Pill>}
                {over > 0.005 && <Pill tone="info">Overpaid {money(over)}</Pill>}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function RefundDrawer({
  open,
  onClose,
  onRecorded,
  invoiceId = null,
}: {
  open: boolean;
  onClose: () => void;
  onRecorded?: (refund: Refund) => void;
  /** Pre-selected invoice (from an order or an invoice). Omit to search. */
  invoiceId?: string | null;
}) {
  const toast = useToastStore();
  const record = useRecordRefund();

  const [selectedId, setSelectedId] = useState<string | null>(invoiceId);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState<RefundReasonCategory | "">("");
  const [note, setNote] = useState("");
  const [method, setMethod] = useState<RefundMethod | "">("");
  const [reference, setReference] = useState("");
  const [cancelOrder, setCancelOrder] = useState(false);
  // "Move to another order": the order that receives the money.
  const [target, setTarget] = useState<SalesOrder | null>(null);
  const [otherCustomer, setOtherCustomer] = useState(false);
  const [transferReason, setTransferReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  // One key per attempt: a double tap or a retried request records once.
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());

  const { data: quote, isLoading: quoteLoading, isError: quoteError, refetch } =
    useRefundQuote(open ? selectedId : null);

  // Fresh form every time the drawer opens.
  useEffect(() => {
    if (!open) return;
    setSelectedId(invoiceId);
    setError(null);
  }, [open, invoiceId]);

  // Defaults, applied ONCE per opened invoice (a background refetch of the
  // quote must never overwrite what the operator typed): an overpaid order
  // defaults to refunding exactly the excess; otherwise everything that can
  // still go back.
  const appliedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      appliedFor.current = null;
      return;
    }
    if (!quote || quote.invoice_id !== selectedId) {
      if (appliedFor.current !== null) {
        appliedFor.current = null;
        setAmount("");
        setReason("");
        setNote("");
        setMethod("");
        setReference("");
        setCancelOrder(false);
        setTarget(null);
        setOtherCustomer(false);
        setTransferReason("");
        setError(null);
      }
      return;
    }
    if (appliedFor.current === quote.invoice_id) return;
    appliedFor.current = quote.invoice_id;
    const over = num(quote.overpaid_ngn);
    setAmount(String(over > 0 ? over : num(quote.refundable_ngn)));
    setReason(quote.default_reason ?? "");
    setNote("");
    setMethod(quote.default_method);
    setReference("");
    setCancelOrder(quote.must_cancel_order);
    setTarget(null);
    setOtherCustomer(false);
    setTransferReason("");
    setError(null);
    setIdemKey(crypto.randomUUID());
  }, [open, quote, selectedId]);

  const refundable = num(quote?.refundable_ngn);
  const overpaid = num(quote?.overpaid_ngn);
  const amt = num(amount);
  const isMove = method === "order_transfer";
  const targetOwes = num(target?.balance_due_ngn);
  const crossCustomer =
    isMove && !!target && !!quote && target.contact_id !== quote.contact_id;
  const amountError =
    amount === ""
      ? null
      : amt <= 0
        ? isMove
          ? "Enter how much to move."
          : "Enter how much was refunded."
        : amt > refundable + 0.001
          ? `You can ${isMove ? "move" : "refund"} up to ${money(refundable)}.`
          : isMove && target && amt > targetOwes + 0.001
            ? `${target.order_number} only owes ${money(targetOwes)}.`
            : null;
  const moveReady =
    !isMove ||
    (!!target && (!crossCustomer || transferReason.trim().length >= 3));
  const canSubmit =
    !!quote &&
    !quote.blocked_reason &&
    amt > 0 &&
    !amountError &&
    !!reason &&
    !!method &&
    moveReady &&
    !record.isPending;

  const quick = useMemo(() => {
    const out: { label: string; value: number }[] = [];
    if (overpaid > 0) out.push({ label: `Overpayment ${money(overpaid)}`, value: overpaid });
    if (refundable > 0 && Math.abs(refundable - overpaid) > 0.005)
      out.push({ label: `Everything ${money(refundable)}`, value: refundable });
    return out;
  }, [overpaid, refundable]);

  const toggleCancel = (v: boolean) => {
    setCancelOrder(v);
    if (v && !reason) setReason("order_cancelled");
  };

  const submit = async () => {
    if (!quote || !canSubmit || !method || !reason) return;
    setError(null);
    try {
      const refund = await record.mutateAsync({
        invoice_id: quote.invoice_id,
        amount_ngn: amt,
        reason_category: reason,
        reason: note.trim() || undefined,
        method,
        reference: isMove ? undefined : reference.trim() || undefined,
        cancel_order: quote.can_cancel_order ? cancelOrder : undefined,
        idempotency_key: idemKey,
        target_order_id: isMove && target ? target.order_id : undefined,
        transfer_reason:
          crossCustomer && transferReason.trim() ? transferReason.trim() : undefined,
      });
      toast.add({
        notification_id: crypto.randomUUID(),
        user_id: "",
        business: null,
        type: "invoicing",
        priority: "normal",
        title: isMove ? "Payment moved" : "Refund recorded",
        body: isMove && target
          ? `${money(amt)} moved from ${quote.order_number ?? quote.invoice_number} to ${target.order_number}${
              cancelOrder && quote.order_number ? ` — ${quote.order_number} cancelled` : ""
            }. ${refund.credit_note_number}`
          : `${money(amt)} back to ${quote.contact_name ?? "the customer"}${
              cancelOrder && quote.order_number ? ` — ${quote.order_number} cancelled` : ""
            }. ${refund.credit_note_number}`,
        reference_type: null,
        reference_id: null,
        action_url: null,
        is_read: false,
        read_at: null,
        created_at: new Date().toISOString(),
      });
      setIdemKey(crypto.randomUUID());
      onRecorded?.(refund);
      onClose();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "The refund wasn't recorded. Try again.";
      setError(msg);
      toastReport("Payments → Refund", "Refund not recorded", msg);
    }
  };

  const showPicker = !selectedId;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Refund"
      subtitle="Record money you've sent back to a customer"
      wide
      leading={<Undo2 className="w-5 h-5 text-accent" />}
      footer={
        showPicker ? (
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        ) : (
          <>
            <Button variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" onClick={submit} disabled={!canSubmit}>
              {record.isPending
                ? isMove
                  ? "Moving…"
                  : "Recording…"
                : isMove
                  ? target && amt > 0 && !amountError
                    ? `Move ${money(amt)} to ${target.order_number}`
                    : "Move payment"
                  : amt > 0 && !amountError
                    ? `Refund ${money(amt)}`
                    : "Record Refund"}
            </Button>
          </>
        )
      }
    >
      {showPicker ? (
        <InvoicePicker onPick={(inv) => setSelectedId(inv.invoice_id)} />
      ) : (
        <div className="space-y-5">
          {!invoiceId && (
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-text-muted hover:text-text-primary"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Pick a different invoice
            </button>
          )}

          {quoteLoading && (
            <div className="space-y-3">
              <div className="h-[110px] rounded-[13px] bg-text-primary/[0.04] animate-pulse" />
              <div className="h-[42px] rounded-[11px] bg-text-primary/[0.04] animate-pulse" />
              <div className="h-[42px] rounded-[11px] bg-text-primary/[0.04] animate-pulse" />
            </div>
          )}
          {quoteError && (
            <div className="p-4 rounded-[11px] border border-danger/30 bg-danger/[0.06] text-[13px] flex items-center justify-between gap-3">
              <span>Couldn't load this invoice's payments.</span>
              <Button variant="secondary" size="sm" onClick={() => refetch()}>
                Try again
              </Button>
            </div>
          )}

          {quote && (
            <>
              {/* Who + what was paid */}
              <Card className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[16px] font-semibold truncate">
                      {quote.contact_name ?? "Customer"}
                    </div>
                    <div className="text-[12px] text-text-muted font-mono">
                      {quote.order_number ? `${quote.order_number} · ` : ""}
                      {quote.invoice_number}
                    </div>
                  </div>
                  {INVOICE_STATUS[quote.invoice_status] && (
                    <Pill tone={INVOICE_STATUS[quote.invoice_status].tone}>
                      {INVOICE_STATUS[quote.invoice_status].label}
                    </Pill>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-3 mt-4">
                  <div>
                    <div className="micro">Total</div>
                    <MoneyText ngn={num(quote.total_ngn)} className="text-[15px]" />
                  </div>
                  <div>
                    <div className="micro">Paid</div>
                    <MoneyText ngn={num(quote.paid_ngn)} className="text-[15px]" />
                  </div>
                  <div>
                    <div className="micro">Refunded</div>
                    <MoneyText ngn={num(quote.refunded_ngn)} className="text-[15px]" />
                  </div>
                </div>
                {overpaid > 0 && (
                  <div className="mt-3 flex items-start gap-2 p-2.5 rounded-[10px] bg-info/[0.08] border border-info/20 text-[12.5px]">
                    <Info className="w-3.5 h-3.5 mt-[2px] shrink-0 text-info" />
                    <span>
                      The customer paid <b>{money(overpaid)}</b> more than this
                      order costs.
                    </span>
                  </div>
                )}
              </Card>

              {quote.blocked_reason ? (
                <div className="flex items-start gap-2 p-3 rounded-[11px] border border-warn/30 bg-warn/[0.06] text-[13px]">
                  <AlertTriangle className="w-4 h-4 mt-[1px] shrink-0 text-warn" />
                  <span>{quote.blocked_reason}</span>
                </div>
              ) : (
                <>
                  <Field
                    label={isMove ? "How much to move?" : "How much was refunded?"}
                    hint={`up to ${money(
                      isMove && target ? Math.min(refundable, targetOwes) : refundable,
                    )}`}
                  >
                    <NumberField
                      value={amount}
                      onChange={setAmount}
                      placeholder="0.00"
                      suffix="NGN"
                    />
                  </Field>
                  {quick.length > 0 && (
                    <div className="flex flex-wrap gap-2 -mt-2">
                      {quick.map((qk) => (
                        <button
                          key={qk.label}
                          type="button"
                          onClick={() => setAmount(String(qk.value))}
                          className="px-3 h-8 rounded-[9px] border border-line text-[12px] font-semibold text-text-muted hover:text-text-primary hover:bg-text-primary/[0.05]"
                        >
                          {qk.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {amountError && <p className="text-[12px] text-danger -mt-2">{amountError}</p>}

                  <div>
                    <div className="text-[10.5px] uppercase tracking-[0.1em] font-bold text-text-muted mb-2">
                      Why?
                    </div>
                    <Chips
                      ariaLabel="Refund reason"
                      value={reason}
                      options={REFUND_REASON_OPTIONS}
                      onChange={setReason}
                    />
                  </div>
                  <Field label="Note" hint="optional">
                    <TextInput
                      value={note}
                      maxLength={500}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="Anything worth remembering"
                    />
                  </Field>

                  <div>
                    <div className="text-[10.5px] uppercase tracking-[0.1em] font-bold text-text-muted mb-2">
                      How was it sent back?
                    </div>
                    <Chips
                      ariaLabel="Refund method"
                      value={method}
                      options={quote.methods}
                      onChange={setMethod}
                    />
                  </div>
                  {isMove ? (
                    <MoveToOrderPicker
                      contactId={quote.contact_id}
                      contactName={quote.contact_name}
                      sourceOrderId={quote.order_id}
                      selected={target}
                      onSelect={(o) => {
                        setTarget(o);
                        // Never pre-fill more than the chosen order owes.
                        if (o && num(amount) > num(o.balance_due_ngn))
                          setAmount(String(Math.min(refundable, num(o.balance_due_ngn))));
                      }}
                      otherCustomer={otherCustomer}
                      onOtherCustomer={(v) => {
                        setOtherCustomer(v);
                        setTransferReason("");
                      }}
                      reason={transferReason}
                      onReason={setTransferReason}
                    />
                  ) : (
                    <Field label="Transaction ID" hint="optional">
                      <TextInput
                        value={reference}
                        maxLength={200}
                        onChange={(e) => setReference(e.target.value)}
                        placeholder="e.g. the bank or Paystack reference"
                      />
                    </Field>
                  )}

                  {quote.can_cancel_order && quote.order_number && (
                    <Card className="p-3">
                      <Toggle
                        checked={cancelOrder}
                        onChange={toggleCancel}
                        disabled={quote.must_cancel_order}
                        label={`Also cancel order ${quote.order_number}`}
                      />
                      <p className="text-[11.5px] text-text-faint mt-2">
                        {quote.must_cancel_order
                          ? `The customer asked to cancel (${quote.pending_cancellation_number}) — this refund settles that request.`
                          : cancelOrder
                            ? quote.revenue_recognised
                              ? "The order is cancelled and every item it took goes back into stock."
                              : "The order is cancelled and every item it took goes back into stock. Anything you don't refund is kept as the cancellation fee."
                            : "Turn on if the customer is cancelling the order."}
                      </p>
                    </Card>
                  )}

                  {error && (
                    <div className="p-3 rounded-[11px] border border-danger/30 bg-danger/[0.06] text-[13px] text-danger">
                      {error}
                    </div>
                  )}

                  <p className="text-[11.5px] text-text-faint">
                    {isMove
                      ? "No money leaves your account: it comes off this order and is paid onto the one you picked, in one step. Both orders, their invoices and the books update straight away, and it's logged under your name."
                      : "Record this once the money has left your account. The order, the invoice and the books update straight away, and it's logged under your name."}
                  </p>
                </>
              )}
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}
