import { useState } from "react";
import {
  Download,
  Send,
  CreditCard,
  XCircle,
  Plus,
  X,
  Package,
  UserCheck,
  ShieldAlert,
  Link2,
  Share2,
  Undo2,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Drawer } from "@/components/ui/Drawer";
import { Card, Pill, MoneyText, Button } from "@/components/ui/primitives";
import {
  ErrorState,
  ConfirmDialog,
  Select,
  NumberField,
} from "@/components/ui/controls";
import { FormGrid, Field, TextInput } from "@/components/ui/Form";
import { usePaymentSettings, useOrder } from "@/pages/sales/hooks";
import { ApplyCouponPanel } from "@/pages/sales/ApplyCouponPanel";
import {
  DuplicatePaymentWarning,
  duplicatesFromError,
  type DuplicatePayment,
} from "@/pages/sales/DuplicatePaymentWarning";
import { useAuthStore } from "@/stores/auth";
import { useToastStore } from "@/components/notifications/NotificationToast";
import { toastReport } from "@/lib/error-report";
import { saveFileFromUrl } from "@/lib/api";
import { shareFile, toFile } from "@/lib/save-file";
import { formatDateTime, formatDate, money } from "@/lib/format";
import { invoiceDocumentUrl } from "@/lib/public-documents";
import {
  useInvoice,
  useInvoicePdf,
  useSendInvoice,
  useRecordPayment,
  useVoidInvoice,
  useInvoiceReceipts,
  useIssueReceipt,
  useInvoiceReminders,
  useCancelReminder,
  useInvoiceDelivery,
} from "./hooks";
import { INVOICE_STATUS, REMINDER_STATUS, SEND_VIA_OPTIONS } from "./constants";
import { RefundDrawer } from "./RefundDrawer";
import { DeliveryPanel } from "./DeliveryPanel";
import { ReceiptRow } from "./ReceiptRow";
import {
  PaymentProofs,
  ProofBadge,
  ProofPicker,
} from "@/components/payments/PaymentProofs";
import type { InvoiceSendInput } from "./types";

const RECEIPT_PAYMENT_METHODS = [
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "cash", label: "Cash" },
  { value: "pos_card", label: "POS Card" },
  { value: "paystack", label: "Paystack" },
  { value: "opay", label: "OPay" },
  { value: "other", label: "Other" },
];

export function InvoiceDetail({
  invoiceId,
  onClose,
}: {
  invoiceId: string | null;
  onClose: () => void;
}) {
  const { data: invoice, isLoading, isError, refetch } = useInvoice(invoiceId);
  const pdf = useInvoicePdf(invoiceId ?? "");
  const sendInvoice = useSendInvoice(invoiceId ?? "");
  const recordPayment = useRecordPayment(invoiceId ?? "");
  const voidInvoice = useVoidInvoice();
  const { data: receipts } = useInvoiceReceipts(invoiceId);
  const issueReceipt = useIssueReceipt();
  const { data: reminders } = useInvoiceReminders(invoiceId);
  const cancelReminder = useCancelReminder(invoiceId ?? "");
  const { data: delivery, isLoading: deliveryLoading } =
    useInvoiceDelivery(invoiceId);
  const { data: paymentSettings } = usePaymentSettings();
  const navigate = useNavigate();
  // Optional bank slip for the payment being recorded. It travels with the
  // payment itself (one request, one commit) rather than being uploaded
  // afterwards, so a saved payment is never left without its evidence.
  const [payProof, setPayProof] = useState<File | null>(null);
  const can = useAuthStore((st) => st.can);
  const canAttachProof = can("invoicing", "edit");
  const canDeleteProof = can("invoicing", "delete");

  const toast = useToastStore();
  const fireToast = (
    title: string,
    body: string,
    priority: "normal" | "high" = "normal",
  ) => {
    if (priority === "high") {
      toastReport(
        "Invoicing → Invoice",
        title,
        body || "Something went wrong.",
      );
      return;
    }
    toast.add({
      notification_id: crypto.randomUUID(),
      user_id: "",
      business: null,
      type: "invoicing",
      priority,
      title,
      body,
      reference_type: null,
      reference_id: null,
      action_url: null,
      is_read: false,
      read_at: null,
      created_at: new Date().toISOString(),
    });
  };

  const [showSendForm, setShowSendForm] = useState(false);
  const [sentVia, setSentVia] =
    useState<NonNullable<InvoiceSendInput["sent_via"]>>("email");
  const [showPayForm, setShowPayForm] = useState(false);
  const [payAmount, setPayAmount] = useState("");
  const [payNotes, setPayNotes] = useState("");
  const [payBankRef, setPayBankRef] = useState("");
  const [payBankName, setPayBankName] = useState("");
  const [payError, setPayError] = useState<string | null>(null);
  // Possible duplicates (API 409) awaiting "Record anyway", and one
  // idempotency key per submission — see the order drawer for the why.
  const [payDuplicates, setPayDuplicates] = useState<
    DuplicatePayment[] | null
  >(null);
  const [payKey, setPayKey] = useState(() => crypto.randomUUID());
  const [showReceiptForm, setShowReceiptForm] = useState(false);
  const [receiptAmount, setReceiptAmount] = useState("");
  const [receiptMethod, setReceiptMethod] = useState("bank_transfer");
  const [confirmVoid, setConfirmVoid] = useState(false);
  const [showRefund, setShowRefund] = useState(false);

  const handleDownloadPdf = async () => {
    try {
      const res = await pdf.mutateAsync();
      await saveFileFromUrl(
        res.url,
        `${invoice?.invoice_number ?? "invoice"}.pdf`,
      );
    } catch (err) {
      fireToast(
        "PDF Failed",
        err instanceof Error
          ? err.message
          : "Failed to generate the invoice PDF.",
        "high",
      );
    }
  };

  // The customer-facing link for THIS invoice — the same canonical document
  // URL the email/WhatsApp delivery carries (lib/public-documents is the one
  // place that builds it).
  const publicLink = invoice ? invoiceDocumentUrl(invoice.invoice_id) : null;

  const handleCopyLink = async () => {
    if (!publicLink) return;
    try {
      await navigator.clipboard.writeText(publicLink);
      fireToast(
        "Customer link copied",
        "Paste it anywhere — it opens the branded invoice on any phone.",
      );
    } catch {
      // Clipboard API blocked (insecure context / permissions) — the prompt
      // is the honest fallback (select-all + copy).
      window.prompt("Copy the invoice link:", publicLink);
    }
  };

  const handleShareInvoice = async () => {
    if (!invoice || !publicLink) return;
    const title = `Invoice ${invoice.invoice_number}`;
    try {
      if (typeof navigator.share === "function") {
        // Share the actual PDF FILE (or the canonical link when the device
        // can't share files). Never a blob: URL — a file payload can't be
        // scoped to this browser session. shareFile raises the "file ready"
        // sheet when rendering the PDF outlasted the tap (iPhone), instead
        // of failing.
        if (typeof navigator.canShare === "function") {
          const { url } = await pdf.mutateAsync();
          const res = await fetch(url, { credentials: "include" });
          if (res.ok) {
            const file = toFile(
              await res.blob(),
              `${invoice.invoice_number || "invoice"}.pdf`,
            );
            if (await shareFile({ file, title, text: title, url: publicLink }))
              return;
          }
        }
        await navigator.share({ title, url: publicLink });
        return;
      }
      // Desktop without a share sheet — copying is the same outcome.
      await handleCopyLink();
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      // The link-only share lost its tap too — the copy is the honest
      // fallback (it never needs a gesture-bound sheet).
      if (err instanceof Error && err.name === "NotAllowedError") {
        await handleCopyLink();
        return;
      }
      fireToast(
        "Share failed",
        err instanceof Error
          ? `${err.message} — use Copy link instead.`
          : "This device can't share — use Copy link instead.",
        "high",
      );
    }
  };

  const handleSend = async () => {
    try {
      await sendInvoice.mutateAsync({ sent_via: sentVia });
      setShowSendForm(false);
      fireToast("Invoice Sent", `Sent via ${sentVia.replace(/_/g, " ")}.`);
    } catch (err) {
      fireToast(
        "Send Failed",
        err instanceof Error ? err.message : "Failed to send the invoice.",
        "high",
      );
    }
  };

  // An order-backed invoice doesn't hold the money — its order does. The
  // payment is sent to that order, which books the cash, moves the order's
  // status and mirrors the balance straight back onto this invoice in the same
  // commit. That's why the same evidence rule applies here as on the order
  // drawer (bank name, plus the reference OR a receipt screenshot): it's the
  // same staff-recorded payment, entered from the other screen — including the
  // possible-duplicate warning with "Record anyway".
  const handleRecordPayment = async (confirmDuplicate = false) => {
    if (!payAmount || !invoice) return;
    setPayError(null);
    const ref = payBankRef.trim();
    if (isOrderBacked && !payBankName.trim()) {
      setPayError("Enter the bank the money went into (e.g. Access Bank).");
      return;
    }
    if (isOrderBacked && !ref && !payProof) {
      setPayError(
        "Enter the transfer's reference, or attach a screenshot of the customer's receipt.",
      );
      return;
    }
    try {
      await recordPayment.mutateAsync({
        amount_applied_ngn: Number(payAmount),
        notes: payNotes || undefined,
        proof: payProof,
        ...(isOrderBacked
          ? {
              manual_bank_transaction_id: ref || undefined,
              manual_bank_name: payBankName.trim(),
              client_idempotency_key: `manual:${invoice.order_id}:${payKey}`,
              confirm_duplicate: confirmDuplicate || undefined,
            }
          : {}),
      });
      setShowPayForm(false);
      setPayAmount("");
      setPayNotes("");
      setPayBankRef("");
      setPayBankName("");
      setPayProof(null);
      setPayDuplicates(null);
      setPayKey(crypto.randomUUID());
      fireToast(
        "Payment Recorded",
        isOrderBacked
          ? `₦${Number(payAmount).toLocaleString()} accepted — order ${invoice.order_number ?? ""} and this invoice both updated, logged under your name.`
          : `₦${Number(payAmount).toLocaleString()} applied to the invoice.`,
      );
    } catch (err) {
      const dupes = duplicatesFromError(err);
      if (dupes) {
        setPayDuplicates(dupes);
        return;
      }
      setPayDuplicates(null);
      const msg =
        err instanceof Error ? err.message : "Failed to record the payment.";
      setPayError(msg);
      fireToast("Payment Failed", msg, "high");
    }
  };

  const handleVoid = async () => {
    if (!invoiceId) return;
    try {
      await voidInvoice.mutateAsync(invoiceId);
      setConfirmVoid(false);
      fireToast("Invoice Voided", "The invoice has been voided.");
    } catch (err) {
      setConfirmVoid(false);
      fireToast(
        "Void Failed",
        err instanceof Error ? err.message : "Failed to void the invoice.",
        "high",
      );
    }
  };

  const handleIssueReceipt = async () => {
    if (!invoice || !receiptAmount) return;
    try {
      await issueReceipt.mutateAsync({
        invoice_id: invoice.invoice_id,
        contact_id: invoice.contact_id,
        amount_ngn: Number(receiptAmount),
        payment_method: receiptMethod,
      });
      setShowReceiptForm(false);
      setReceiptAmount("");
      fireToast("Receipt Issued", "The receipt has been issued.");
    } catch (err) {
      fireToast(
        "Receipt Failed",
        err instanceof Error ? err.message : "Failed to issue the receipt.",
        "high",
      );
    }
  };

  const handleCancelReminder = async (reminderId: string) => {
    try {
      await cancelReminder.mutateAsync(reminderId);
      fireToast("Reminder Cancelled", "The scheduled reminder was cancelled.");
    } catch {
      fireToast("Cancel Failed", "Failed to cancel the reminder.", "high");
    }
  };

  const statusMeta = invoice ? INVOICE_STATUS[invoice.status] : null;
  const canSend = !!invoice && !["void", "refunded"].includes(invoice.status);
  const canPay =
    !!invoice &&
    !["void", "refunded"].includes(invoice.status) &&
    Number(invoice.balance_due_ngn) > 0;
  const isOrderBacked = !!invoice?.order_id;
  // A discount code applies to the ORDER, not the invoice — so it is offered
  // only on an order-backed invoice, and the order is what tells us whether a
  // code is already on it. Cached: the order screen reads the same key.
  const canEditSales = useAuthStore((s) => s.can)("sales", "edit");
  const { data: backingOrder } = useOrder(invoice?.order_id ?? null);
  // Manual entry is the same business-level switch the order drawer honours —
  // an order-backed invoice records through the order, so the same gate applies.
  const manualAllowed =
    paymentSettings?.allow_staff_recorded_manual_payments === true;
  const canRecordHere = canPay && (!isOrderBacked || manualAllowed);
  const canVoid =
    !!invoice && invoice.status !== "void" && invoice.status !== "paid";
  // Refund: only once money has been paid on it (the order's paid figure for
  // an order-backed invoice — it carries any overpayment).
  const canRefundPerm = useAuthStore((s) => s.can)("invoicing", "approve");
  const paidOnIt = Number(
    (isOrderBacked ? backingOrder?.amount_paid_ngn : null) ??
      invoice?.amount_paid_ngn ??
      0,
  );
  const canRefund =
    canRefundPerm &&
    !!invoice &&
    !["draft", "void", "refunded"].includes(invoice.status) &&
    paidOnIt > 0;

  return (
    <>
      <Drawer
        open={!!invoiceId}
        onClose={onClose}
        title={invoice?.invoice_number ?? "Invoice"}
        subtitle={
          statusMeta && <Pill tone={statusMeta.tone}>{statusMeta.label}</Pill>
        }
        wide
      >
        {isLoading && (
          <div className="space-y-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className="h-12 rounded-xl bg-text-primary/[0.04] animate-pulse"
              />
            ))}
          </div>
        )}
        {isError && <ErrorState onRetry={() => refetch()} />}
        {invoice && (
          <div className="space-y-5">
            {/* Top actions */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                icon={<Download className="w-3.5 h-3.5" />}
                onClick={handleDownloadPdf}
                disabled={pdf.isPending}
              >
                {pdf.isPending ? "Generating…" : "Download PDF"}
              </Button>
              {/* The customer-facing link, one tap from anywhere. This is
                  the link the "corrupted link" incident was about — surfacing
                  the canonical URL here means staff never copy a PDF's
                  transient blob: URL or a dead storefront path again. */}
              <Button
                variant="secondary"
                size="sm"
                icon={<Link2 className="w-3.5 h-3.5" />}
                onClick={handleCopyLink}
              >
                Copy customer link
              </Button>
              {typeof navigator !== "undefined" &&
                typeof navigator.share === "function" && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Share2 className="w-3.5 h-3.5" />}
                    onClick={handleShareInvoice}
                  >
                    Share
                  </Button>
                )}
            </div>

            {/* Source order — the invoice used to name no order at all, leaving
                staff with no way back. Mirrors the invoice strip on the order
                drawer, so the two documents cross-link both ways. */}
            {invoice.order_id && (
              <div className="flex items-center justify-between gap-3 p-3 rounded-[11px] bg-accent/[0.06] border border-accent/20">
                <div className="flex items-center gap-2 min-w-0">
                  <Package className="w-4 h-4 text-accent-glow shrink-0" />
                  <div className="min-w-0">
                    <button
                      type="button"
                      className="text-[13px] font-semibold hover:text-accent hover:underline"
                      onClick={() =>
                        navigate(`/sales?tab=orders&order=${invoice.order_id}`)
                      }
                    >
                      Order{" "}
                      {invoice.order_number ?? invoice.order_id.slice(0, 8)}
                    </button>
                    {invoice.order_status && (
                      <div className="text-[11px] text-text-faint capitalize">
                        {invoice.order_status.replace(/_/g, " ")} — payments
                        recorded here post to this order too
                      </div>
                    )}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    navigate(`/sales?tab=orders&order=${invoice.order_id}`)
                  }
                >
                  View Order
                </Button>
              </div>
            )}

            {/* Balance ribbon */}
            {canPay && (
              <div className="flex items-center justify-between p-4 rounded-[12px] bg-warn/[0.08] border border-warn/20">
                <div>
                  <div className="text-[11px] uppercase font-bold text-warn tracking-wide">
                    Balance Due
                  </div>
                  <MoneyText
                    ngn={Number(invoice.balance_due_ngn)}
                    className="text-[22px] text-warn"
                  />
                </div>
                {canRecordHere && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<CreditCard className="w-3.5 h-3.5" />}
                    onClick={() => {
                      setPayError(null);
                      setPayAmount(String(invoice.balance_due_ngn));
                      setShowPayForm(!showPayForm);
                    }}
                  >
                    Record Payment
                  </Button>
                )}
              </div>
            )}

            {/* Manual entry is a business-level switch. Say so rather than
                hiding the button and leaving staff hunting for it. */}
            {canPay && isOrderBacked && !manualAllowed && (
              <div className="flex items-start gap-2 p-3 rounded-[11px] bg-text-primary/[0.03] border border-line text-[12px] text-text-muted">
                <ShieldAlert className="w-3.5 h-3.5 mt-[1px] shrink-0 text-warn" />
                <span>
                  Recording a payment by hand is switched off for this business
                  — payments must arrive through a gateway. A manager can turn
                  it on under{" "}
                  <button
                    type="button"
                    className="text-accent hover:underline"
                    onClick={() => navigate("/sales?tab=payments")}
                  >
                    Sales → Payments
                  </button>
                  .
                </span>
              </div>
            )}

            {/* Discount code — the same waiver the order screen offers,
                surfaced here because this is the other place staff are
                looking at a balance and taking money against it. Invoice-only
                (non-order) invoices have no order to discount, so it stays
                hidden for them. */}
            {isOrderBacked && canPay && canEditSales && invoice?.order_id && (
              <ApplyCouponPanel
                orderId={invoice.order_id}
                appliedCode={backingOrder?.coupon_code}
                onApplied={(res) =>
                  fireToast(
                    "Discount Applied",
                    `${res.quote.coupon_code} took ${money(
                      Number(res.quote.discount_ngn),
                    )} off ${res.quote.order_number}. This invoice has been revised.`,
                  )
                }
                onError={(msg) =>
                  fireToast("Discount Not Applied", msg, "high")
                }
              />
            )}

            {/* Record payment form */}
            {showPayForm && (
              <Card className="p-4">
                <div className="micro mb-3">Record Payment</div>
                <FormGrid>
                  <Field label="Amount (NGN)">
                    <NumberField
                      value={payAmount}
                      onChange={(v) => {
                        setPayAmount(v);
                        setPayDuplicates(null);
                      }}
                      placeholder="0.00"
                      suffix="NGN"
                    />
                  </Field>
                  {isOrderBacked && (
                    <>
                      <Field
                        label="Transaction reference"
                        hint="from the receipt — or attach a screenshot below"
                      >
                        <TextInput
                          value={payBankRef}
                          onChange={(e) => {
                            setPayBankRef(e.target.value);
                            setPayDuplicates(null);
                          }}
                          placeholder="e.g. 000013261209145501234567"
                        />
                      </Field>
                      <Field label="Bank the money went into">
                        <TextInput
                          value={payBankName}
                          onChange={(e) => {
                            setPayBankName(e.target.value);
                            setPayDuplicates(null);
                          }}
                          placeholder="e.g. Access Bank"
                        />
                      </Field>
                    </>
                  )}
                  <Field label="Notes" hint="optional">
                    <input
                      value={payNotes}
                      onChange={(e) => setPayNotes(e.target.value)}
                      placeholder="Payment note"
                      className="w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary text-[13px] outline-none focus:border-accent/50"
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore=""
                      data-form-type="other"
                    />
                  </Field>
                  <Field
                    label="Proof of payment"
                    hint={
                      isOrderBacked && !payBankRef.trim()
                        ? "required without a reference"
                        : "optional"
                    }
                  >
                    <ProofPicker
                      file={payProof}
                      onChange={(f) => {
                        setPayProof(f);
                        setPayDuplicates(null);
                      }}
                      onError={setPayError}
                    />
                  </Field>
                </FormGrid>
                {payError && (
                  <p className="text-[12px] text-danger mt-3">{payError}</p>
                )}
                {payDuplicates && (
                  <DuplicatePaymentWarning
                    duplicates={payDuplicates}
                    saving={recordPayment.isPending}
                    onConfirm={() => handleRecordPayment(true)}
                    onCancel={() => setPayDuplicates(null)}
                  />
                )}
                <div className="flex items-start gap-1.5 text-[11px] text-text-faint mt-3">
                  <UserCheck className="w-3.5 h-3.5 mt-[1px] shrink-0" />
                  {isOrderBacked ? (
                    <>
                      Recorded under your name against order{" "}
                      {invoice.order_number ?? "this order"} — the order, this
                      invoice and the accounts all update together.
                    </>
                  ) : (
                    <>Recorded under your name with the time you accepted it.</>
                  )}
                </div>
                <div className="flex gap-2 mt-4">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => handleRecordPayment()}
                    disabled={
                      recordPayment.isPending || !payAmount || !!payDuplicates
                    }
                  >
                    {recordPayment.isPending ? "Saving…" : "Save Payment"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setShowPayForm(false);
                      setPayError(null);
                      setPayProof(null);
                      setPayDuplicates(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </Card>
            )}

            {/* Invoice info */}
            <Card className="p-4">
              <FormGrid>
                <div>
                  <div className="micro">Customer</div>
                  <div className="text-[14px] font-semibold mt-1">
                    {invoice.contact_name ?? invoice.contact_id.slice(0, 8)}
                  </div>
                </div>
                <div>
                  <div className="micro">Issue Date</div>
                  <div className="text-[13px] mt-1">
                    {formatDate(invoice.issue_date)}
                  </div>
                </div>
                <div>
                  <div className="micro">Due Date</div>
                  <div className="text-[13px] mt-1">
                    {formatDate(invoice.due_date)}
                  </div>
                </div>
                <div>
                  <div className="micro">Payment Terms</div>
                  <div className="text-[13px] mt-1">
                    {invoice.payment_terms || "—"}
                  </div>
                </div>
              </FormGrid>
            </Card>

            {/* Delivery — sent / opened tracking + resend (the whole "did she
                get it?" story lives here, not buried in a side field). */}
            <DeliveryPanel
              delivery={delivery}
              isLoading={deliveryLoading}
              resendSlot={
                canSend ? (
                  showSendForm ? (
                    <div className="flex items-center gap-2">
                      <Select
                        value={sentVia}
                        onChange={setSentVia}
                        options={
                          SEND_VIA_OPTIONS as unknown as {
                            value: NonNullable<InvoiceSendInput["sent_via"]>;
                            label: string;
                          }[]
                        }
                        className="w-[140px]"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<Send className="w-3.5 h-3.5" />}
                        onClick={handleSend}
                        disabled={sendInvoice.isPending}
                      >
                        {sendInvoice.isPending ? "Sending…" : "Confirm"}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowSendForm(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<Send className="w-3.5 h-3.5" />}
                      onClick={() => setShowSendForm(true)}
                    >
                      {invoice.sent_at ? "Resend" : "Send Invoice"}
                    </Button>
                  )
                ) : null
              }
            />

            {/* Lines */}
            {invoice.lines && invoice.lines.length > 0 && (
              <Card className="p-4">
                <div className="micro mb-3">Items</div>
                <div className="space-y-2">
                  {invoice.lines.map((l) => (
                    <div
                      key={l.invoice_line_id}
                      className="flex items-center justify-between text-[13px]"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="font-semibold truncate">
                          {l.description}
                        </div>
                        {l.sku_snapshot && (
                          <div className="text-[11px] text-text-faint">
                            {l.sku_snapshot}
                          </div>
                        )}
                      </div>
                      <div className="text-text-muted mx-3">
                        ×{Number(l.quantity)}
                      </div>
                      <MoneyText ngn={Number(l.line_total_ngn)} />
                    </div>
                  ))}
                  <div className="h-px bg-line my-2" />
                  <div className="flex justify-between text-[13px]">
                    <span className="text-text-muted">Subtotal</span>
                    <MoneyText ngn={Number(invoice.subtotal_ngn)} />
                  </div>
                  {Number(invoice.discount_amount_ngn) > 0 && (
                    <div className="flex justify-between text-[13px]">
                      <span className="text-text-muted">Discount</span>
                      <span className="text-success">
                        −<MoneyText ngn={Number(invoice.discount_amount_ngn)} />
                      </span>
                    </div>
                  )}
                  {Number(invoice.tax_amount_ngn) > 0 && (
                    <div className="flex justify-between text-[13px]">
                      <span className="text-text-muted">Tax</span>
                      <MoneyText ngn={Number(invoice.tax_amount_ngn)} />
                    </div>
                  )}
                  {Number(invoice.shipping_fee_ngn) > 0 && (
                    <div className="flex justify-between text-[13px]">
                      <span className="text-text-muted">Shipping</span>
                      <MoneyText ngn={Number(invoice.shipping_fee_ngn)} />
                    </div>
                  )}
                  {Number(invoice.wht_amount_ngn) > 0 && (
                    <div className="flex justify-between text-[13px]">
                      <span className="text-text-muted">Withholding Tax</span>
                      <span className="text-success">
                        −<MoneyText ngn={Number(invoice.wht_amount_ngn)} />
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between text-[15px] font-semibold pt-1">
                    <span>Total</span>
                    <MoneyText ngn={Number(invoice.total_ngn)} />
                  </div>
                  <div className="flex justify-between text-[12px] text-text-muted">
                    <span>Paid to date</span>
                    <MoneyText ngn={Number(invoice.amount_paid_ngn)} />
                  </div>
                </div>
              </Card>
            )}

            {/* Payments ledger — names whoever accepted each payment and when,
                the same permanent trail the order drawer shows. */}
            {invoice.payments && invoice.payments.length > 0 && (
              <Card className="p-4">
                <div className="micro mb-3">Payments</div>
                <div className="space-y-2">
                  {invoice.payments.map((p) => (
                    <div
                      key={p.application_id}
                      className="text-[13px] p-2.5 rounded-lg bg-text-primary/[0.02]"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-semibold flex items-center gap-2 flex-wrap">
                            <MoneyText ngn={Number(p.amount_applied_ngn)} />
                            {p.payment_path === "staff_recorded" && (
                              <Pill tone="info">Staff recorded</Pill>
                            )}
                            <ProofBadge count={p.proof_count} />
                          </div>
                          {p.payment_method && (
                            <div className="text-[11px] text-text-faint capitalize">
                              {p.payment_method.replace(/_/g, " ")}
                              {p.manual_bank_name
                                ? ` · ${p.manual_bank_name}`
                                : ""}
                              {p.payment_number ? ` · ${p.payment_number}` : ""}
                            </div>
                          )}
                        </div>
                        <div className="text-[10px] text-text-faint shrink-0">
                          {formatDate(p.applied_at)}
                        </div>
                      </div>
                      <div className="mt-1.5 pt-1.5 border-t border-line/60 text-[11px] text-text-muted flex items-start gap-1.5">
                        <UserCheck className="w-3 h-3 mt-[2px] shrink-0 text-text-faint" />
                        <span>
                          {p.applied_by_name ? (
                            <>
                              {/* A gateway took the money but a person tied it
                                  to the order (POS reconciliation) — say
                                  "matched", not "accepted". */}
                              {p.payment_number &&
                              p.payment_path !== "staff_recorded"
                                ? "Matched to the order by "
                                : "Accepted by "}
                              <span className="font-semibold text-text-primary">
                                {p.applied_by_name}
                              </span>
                            </>
                          ) : (
                            "Captured automatically by the payment gateway"
                          )}{" "}
                          · {formatDateTime(p.applied_at)}
                          {p.manual_bank_transaction_id && (
                            <>
                              {" "}
                              · ref{" "}
                              <span className="font-mono">
                                {p.manual_bank_transaction_id}
                              </span>
                            </>
                          )}
                        </span>
                      </div>
                      {p.notes && (
                        <div className="mt-1 text-[11px] text-text-faint">
                          {p.notes}
                        </div>
                      )}
                      {/* The slip behind this payment — attach one now if it
                          was recorded without, open it any time after. */}
                      <PaymentProofs
                        scope={{
                          kind: "invoice",
                          invoiceId: invoice.invoice_id,
                          applicationId: p.application_id,
                        }}
                        count={p.proof_count}
                        canAttach={canAttachProof}
                        canDelete={canDeleteProof}
                      />
                    </div>
                  ))}
                </div>
              </Card>
            )}

            {/* Receipts */}
            <Card className="p-4">
              <div className="flex items-center justify-between mb-3">
                <div className="micro">Receipts</div>
                {/* Paid invoices issue their receipt automatically; only offer a
                    manual receipt while a balance is still outstanding. */}
                {!["paid", "void", "refunded"].includes(invoice.status) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<Plus className="w-3.5 h-3.5" />}
                    onClick={() => setShowReceiptForm(!showReceiptForm)}
                  >
                    Issue Receipt
                  </Button>
                )}
              </div>
              {showReceiptForm && (
                <div className="mb-3 p-3 rounded-[11px] bg-text-primary/[0.03] border border-line">
                  <FormGrid>
                    <Field label="Amount (NGN)">
                      <NumberField
                        value={receiptAmount}
                        onChange={setReceiptAmount}
                        placeholder="0.00"
                        suffix="NGN"
                      />
                    </Field>
                    <Field label="Method">
                      <Select
                        value={receiptMethod}
                        onChange={setReceiptMethod}
                        options={RECEIPT_PAYMENT_METHODS}
                      />
                    </Field>
                  </FormGrid>
                  <div className="flex gap-2 mt-3">
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleIssueReceipt}
                      disabled={issueReceipt.isPending || !receiptAmount}
                    >
                      {issueReceipt.isPending ? "Issuing…" : "Issue"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowReceiptForm(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
              {receipts && receipts.length > 0 ? (
                <div className="space-y-2">
                  {receipts.map((r) => (
                    <ReceiptRow
                      key={r.receipt_id}
                      receipt={r}
                      invoiceId={invoiceId}
                      fireToast={fireToast}
                    />
                  ))}
                </div>
              ) : (
                !showReceiptForm && (
                  <div className="text-[12px] text-text-faint">
                    No receipts issued yet.
                  </div>
                )
              )}
            </Card>

            {/* Reminders — never shown for a settled invoice (nothing to chase). */}
            {reminders &&
              reminders.length > 0 &&
              !["paid", "void", "refunded"].includes(invoice.status) && (
                <Card className="p-4">
                  <div className="micro mb-3">Reminders</div>
                  <div className="space-y-2">
                    {reminders.map((r) => {
                      const meta = REMINDER_STATUS[r.status];
                      return (
                        <div
                          key={r.reminder_id}
                          className="flex items-center justify-between text-[13px] p-2 rounded-lg bg-text-primary/[0.02]"
                        >
                          <div>
                            <div className="font-semibold capitalize">
                              {r.reminder_type.replace(/_/g, " ")} · {r.channel}
                            </div>
                            <div className="text-[11px] text-text-faint">
                              {formatDateTime(r.scheduled_for)}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            {meta && <Pill tone={meta.tone}>{meta.label}</Pill>}
                            {r.status === "scheduled" && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleCancelReminder(r.reminder_id)
                                }
                                className="p-1.5 rounded-lg text-text-faint hover:text-danger hover:bg-danger/10"
                                aria-label="Cancel reminder"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Card>
              )}

            {/* Actions */}
            <div className="flex flex-wrap gap-2">
              {canRefund && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Undo2 className="w-3.5 h-3.5" />}
                  onClick={() => setShowRefund(true)}
                >
                  Refund
                </Button>
              )}
              {canVoid && (
                <Button
                  variant="danger"
                  size="sm"
                  icon={<XCircle className="w-3.5 h-3.5" />}
                  onClick={() => setConfirmVoid(true)}
                >
                  Void Invoice
                </Button>
              )}
            </div>
          </div>
        )}
      </Drawer>

      <ConfirmDialog
        open={confirmVoid}
        onClose={() => setConfirmVoid(false)}
        onConfirm={handleVoid}
        title="Void Invoice"
        message="Are you sure you want to void this invoice? This action cannot be undone."
        confirmLabel="Void Invoice"
        busy={voidInvoice.isPending}
      />

      <RefundDrawer
        open={showRefund}
        onClose={() => setShowRefund(false)}
        invoiceId={invoice?.invoice_id ?? null}
      />
    </>
  );
}
