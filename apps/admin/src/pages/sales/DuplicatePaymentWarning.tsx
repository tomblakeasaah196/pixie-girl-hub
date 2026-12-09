/**
 * Possible-duplicate warning for a staff-recorded payment.
 *
 * The API answers 409 POSSIBLE_DUPLICATE_PAYMENT, listing payments that look
 * like the same money: the same bank reference (on any order), the same proof
 * screenshot, or — when no reference was given — the same amount from the same
 * bank today. Nothing has been saved yet. Staff check the list and either fix
 * the form or confirm it is a different transfer ("Record anyway").
 *
 * Used by both Record Payment forms (Sales → Order, Invoicing → Invoice).
 */
import { AlertTriangle } from "lucide-react";
import { ApiError } from "@/lib/api";
import { Button } from "@/components/ui/primitives";
import { formatDate, money } from "@/lib/format";

export interface DuplicatePayment {
  payment_number: string;
  order_id: string;
  order_number: string;
  same_order: boolean;
  amount_ngn: string;
  recorded_at: string;
  provider: string;
  reference: string | null;
  bank_name: string | null;
  matched_on: "reference" | "screenshot" | "amount_bank_day";
}

/** The duplicates list when `err` is the API's possible-duplicate refusal. */
export function duplicatesFromError(err: unknown): DuplicatePayment[] | null {
  if (!(err instanceof ApiError) || err.code !== "POSSIBLE_DUPLICATE_PAYMENT")
    return null;
  const list = (err.body as { error?: { duplicates?: DuplicatePayment[] } })
    ?.error?.duplicates;
  return Array.isArray(list) && list.length ? list : null;
}

const WHY: Record<DuplicatePayment["matched_on"], string> = {
  reference: "same reference",
  screenshot: "same screenshot",
  amount_bank_day: "same amount and bank today",
};

export function DuplicatePaymentWarning({
  duplicates,
  saving,
  onConfirm,
  onCancel,
}: {
  duplicates: DuplicatePayment[];
  saving: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      role="alert"
      className="mt-3 p-3 rounded-[11px] border border-warn/40 bg-warn/[0.06]"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="w-4 h-4 text-warn shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-text-primary">
            This may already be recorded — nothing has been saved yet.
          </p>
          <ul className="mt-2 space-y-1.5">
            {duplicates.map((d) => (
              <li
                key={`${d.payment_number}-${d.order_id}`}
                className="text-[12px] text-text-secondary"
              >
                <span className="font-medium text-text-primary">
                  {d.same_order ? "This order" : d.order_number}
                </span>
                {" — "}
                <span className="font-mono">{money(Number(d.amount_ngn))}</span>
                {" on "}
                {formatDate(d.recorded_at)}
                {d.reference ? ` · ref “${d.reference}”` : ""}
                {d.bank_name ? ` · ${d.bank_name}` : ""}
                <span className="text-text-faint"> ({WHY[d.matched_on]})</span>
              </li>
            ))}
          </ul>
          <p className="text-[12px] text-text-faint mt-2">
            Use the transfer&apos;s own transaction reference (not the account
            name). Record anyway only if this is a different transfer.
          </p>
          <div className="flex gap-2 mt-3">
            <Button
              variant="primary"
              size="sm"
              onClick={onConfirm}
              disabled={saving}
            >
              {saving ? "Saving…" : "Record anyway"}
            </Button>
            <Button variant="ghost" size="sm" onClick={onCancel}>
              Go back
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
