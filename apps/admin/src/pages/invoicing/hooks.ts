import {
  useQuery,
  useMutation,
  useQueryClient,
  keepPreviousData,
} from "@tanstack/react-query";
import { useBusinessStore } from "@/stores/business";
import * as invoicingApi from "./api";
import type {
  InvoiceCreateInput,
  InvoiceSendInput,
  PaymentApplyInput,
  CreditNoteCreateInput,
  ReceiptIssueInput,
  RefundInput,
} from "./types";

function useBiz() {
  return useBusinessStore((s) => s.activeKey);
}

// ── Invoices ────────────────────────────────────────────────

/**
 * The invoice list. `enabled` exists for surfaces that mount long before they
 * need data — the messaging invoice picker lives inside every open thread, and
 * without this it would pull a page of invoices on each one.
 */
export function useInvoices(
  params: invoicingApi.InvoiceListParams = {},
  opts: { enabled?: boolean } = {},
) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["invoices", biz, params],
    queryFn: () => invoicingApi.listInvoices(params),
    placeholderData: keepPreviousData,
    enabled: opts.enabled ?? true,
  });
}

export function useInvoice(id: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["invoices", biz, "detail", id],
    queryFn: () => invoicingApi.getInvoice(id!),
    enabled: !!id,
  });
}

export function useCreateInvoice() {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (input: InvoiceCreateInput) =>
      invoicingApi.createInvoice(input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoices", biz] }),
  });
}

export function useInvoicePdf(id: string) {
  return useMutation({
    mutationFn: () => invoicingApi.invoicePdf(id),
  });
}

export function useSendInvoice(id: string) {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (input: InvoiceSendInput = {}) =>
      invoicingApi.sendInvoice(id, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices", biz, "detail", id] });
      qc.invalidateQueries({ queryKey: ["invoices", biz, "delivery", id] });
      qc.invalidateQueries({ queryKey: ["invoices", biz] });
    },
  });
}

export function useInvoiceDelivery(invoiceId: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["invoices", biz, "delivery", invoiceId],
    queryFn: () => invoicingApi.getInvoiceDelivery(invoiceId!),
    enabled: !!invoiceId,
  });
}

export function useRecordPayment(id: string) {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (input: PaymentApplyInput) =>
      invoicingApi.recordPayment(id, input),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices", biz, "detail", id] });
      qc.invalidateQueries({ queryKey: ["invoices", biz] });
      qc.invalidateQueries({ queryKey: ["ar-ageing", biz] });
      // An order-backed invoice records its payment on the order itself, so
      // the order's status/balance moved in the same commit — refresh Sales.
      qc.invalidateQueries({ queryKey: ["sales-orders", biz] });
      qc.invalidateQueries({ queryKey: ["sales-kpis", biz] });
    },
  });
}

export function useVoidInvoice() {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (id: string) => invoicingApi.voidInvoice(id),
    onSuccess: (_data, id) => {
      qc.invalidateQueries({ queryKey: ["invoices", biz, "detail", id] });
      qc.invalidateQueries({ queryKey: ["invoices", biz] });
      qc.invalidateQueries({ queryKey: ["ar-ageing", biz] });
    },
  });
}

export function useInvoiceReceipts(invoiceId: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["invoices", biz, "receipts", invoiceId],
    queryFn: () => invoicingApi.listInvoiceReceipts(invoiceId!),
    enabled: !!invoiceId,
  });
}

export function useInvoiceReminders(invoiceId: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["invoices", biz, "reminders", invoiceId],
    queryFn: () => invoicingApi.listReminders(invoiceId!),
    enabled: !!invoiceId,
  });
}

export function useCancelReminder(invoiceId: string) {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (reminderId: string) =>
      invoicingApi.cancelReminder(invoiceId, reminderId),
    onSuccess: () =>
      qc.invalidateQueries({
        queryKey: ["invoices", biz, "reminders", invoiceId],
      }),
  });
}

export function useReceiptDelivery(receiptId: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["invoices", biz, "receipt-delivery", receiptId],
    queryFn: () => invoicingApi.getReceiptDelivery(receiptId!),
    enabled: !!receiptId,
  });
}

export function useSendReceipt(invoiceId: string | null) {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: ({
      receiptId,
      sent_via,
    }: {
      receiptId: string;
      sent_via?: string;
    }) => invoicingApi.sendReceipt(receiptId, { sent_via }),
    onSuccess: (_data, { receiptId }) => {
      qc.invalidateQueries({
        queryKey: ["invoices", biz, "receipts", invoiceId],
      });
      qc.invalidateQueries({
        queryKey: ["invoices", biz, "receipt-delivery", receiptId],
      });
    },
  });
}

// ── Refunds ─────────────────────────────────────────────────

export function useRefunds(
  params: invoicingApi.RefundListParams = {},
  opts: { enabled?: boolean } = {},
) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["refunds", biz, params],
    queryFn: () => invoicingApi.listRefunds(params),
    placeholderData: keepPreviousData,
    enabled: opts.enabled ?? true,
  });
}

export function useRefund(id: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["refunds", biz, "detail", id],
    queryFn: () => invoicingApi.getRefund(id!),
    enabled: !!id,
  });
}

/** What can still go back on an invoice — re-read every time it's opened. */
export function useRefundQuote(invoiceId: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["refunds", biz, "quote", invoiceId],
    queryFn: () => invoicingApi.getRefundQuote(invoiceId!),
    enabled: !!invoiceId,
    staleTime: 0,
  });
}

/**
 * Record a refund. It moves money on the order, the invoice and the books, so
 * every screen that shows any of them refreshes.
 */
export function useRecordRefund() {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (input: RefundInput) => invoicingApi.recordRefund(input),
    onSuccess: () => {
      for (const key of [
        "refunds",
        "credit-notes",
        "invoices",
        "ar-ageing",
        "sales-orders",
      ])
        qc.invalidateQueries({ queryKey: [key, biz] });
    },
  });
}

// ── Credit notes (legacy) ───────────────────────────────────

export function useCreditNotes(params: invoicingApi.CreditNoteListParams = {}) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["credit-notes", biz, params],
    queryFn: () => invoicingApi.listCreditNotes(params),
    placeholderData: keepPreviousData,
  });
}

export function useCreditNote(id: string | null) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["credit-notes", biz, "detail", id],
    queryFn: () => invoicingApi.getCreditNote(id!),
    enabled: !!id,
  });
}

export function useCreateCreditNote() {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (input: CreditNoteCreateInput) =>
      invoicingApi.createCreditNote(input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["credit-notes", biz] }),
  });
}

export function useIssueCreditNote() {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (id: string) => invoicingApi.issueCreditNote(id),
    onSuccess: (_data, id) => {
      qc.invalidateQueries({ queryKey: ["credit-notes", biz, "detail", id] });
      qc.invalidateQueries({ queryKey: ["credit-notes", biz] });
      qc.invalidateQueries({ queryKey: ["invoices", biz] });
      qc.invalidateQueries({ queryKey: ["ar-ageing", biz] });
    },
  });
}

// ── Receipts ────────────────────────────────────────────────

export function useIssueReceipt() {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (input: ReceiptIssueInput) => invoicingApi.issueReceipt(input),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoices", biz] }),
  });
}

// ── AR ageing ───────────────────────────────────────────────

export function useArAgeing(as_of?: string) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["ar-ageing", biz, as_of],
    queryFn: () => invoicingApi.getArAgeing(as_of),
  });
}
