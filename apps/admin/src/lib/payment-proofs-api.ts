/**
 * Proof of payment — typed client + TanStack hooks.
 *
 * The bank slip, transfer screenshot or teller receipt filed against a
 * payment. Mirrors the two backend route families, which are the same shape
 * under different parents:
 *
 *   /sales/orders/:orderId/payments/:paymentId/proofs
 *   /invoicing/invoices/:invoiceId/payments/:applicationId/proofs
 *
 * Both end up at the SAME file when the invoice is order-backed — the server
 * hangs the proof off the sales order payment, so a slip uploaded on the
 * invoice screen is the slip the order screen shows. Callers pick a scope and
 * never build a path by hand.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useBusinessStore } from "@/stores/business";

/** Which payment the proofs hang off, and under which module's permission. */
export type ProofScope =
  | { kind: "order"; orderId: string; paymentId: string }
  | { kind: "invoice"; invoiceId: string; applicationId: string };

export interface PaymentProof {
  document_id: string;
  document_number: string;
  title: string | null;
  mime_type: string;
  file_size_bytes: number;
  /** Images preview inline; anything else (a PDF) is download-only. */
  is_image: boolean;
  /** Static /media path — fine for an <img>, not for saving a PDF. */
  url: string;
  uploaded_by: string | null;
  uploaded_by_name: string | null;
  created_at: string;
}

/** What a file input should offer. Mirrors the server's allow-list exactly,
 *  so a file the Hub would reject is never pickable in the first place. */
export const PROOF_ACCEPT =
  "image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf,image/*";

/** Matches MAX_UPLOAD_BYTES on the server — checked client-side so a
 *  mis-picked video is refused instantly instead of after a long upload. */
export const PROOF_MAX_BYTES = 25 * 1024 * 1024;

export function proofTooLarge(file: File): boolean {
  return file.size > PROOF_MAX_BYTES;
}

export function prettyFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function basePath(scope: ProofScope): string {
  return scope.kind === "order"
    ? `/sales/orders/${scope.orderId}/payments/${scope.paymentId}/proofs`
    : `/invoicing/invoices/${scope.invoiceId}/payments/${scope.applicationId}/proofs`;
}

/** Stable, scope-shaped query key so one payment's proofs invalidate alone. */
function scopeKey(scope: ProofScope): string[] {
  return scope.kind === "order"
    ? ["order", scope.orderId, scope.paymentId]
    : ["invoice", scope.invoiceId, scope.applicationId];
}

export function listPaymentProofs(scope: ProofScope) {
  return api.get<PaymentProof[]>(basePath(scope));
}

export function uploadPaymentProof(scope: ProofScope, file: File) {
  const fd = new FormData();
  fd.append("file", file);
  return api.postForm<PaymentProof>(basePath(scope), fd);
}

export function deletePaymentProof(scope: ProofScope, documentId: string) {
  return api.delete<void>(`${basePath(scope)}/${documentId}`);
}

/**
 * Save a proof to the device. Goes through api.download (not the /media URL)
 * so the bytes arrive authenticated and, on an iPhone, through the share
 * sheet rather than a blob: URL nobody else can open — see lib/save-file.
 */
export function downloadPaymentProof(scope: ProofScope, proof: PaymentProof) {
  return api.download(
    `${basePath(scope)}/${proof.document_id}/download`,
    proof.title || proof.document_number || "payment-proof",
  );
}

function useBiz() {
  return useBusinessStore((s) => s.activeKey);
}

export function usePaymentProofs(
  scope: ProofScope,
  opts: { enabled?: boolean } = {},
) {
  const biz = useBiz();
  return useQuery({
    queryKey: ["payment-proofs", biz, ...scopeKey(scope)],
    queryFn: () => listPaymentProofs(scope),
    enabled: opts.enabled ?? true,
  });
}

/**
 * Attach a file to a payment that is already recorded. Invalidates the parent
 * record too, because its payments ledger carries the `proof_count` badge.
 */
export function useUploadPaymentProof(scope: ProofScope) {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (file: File) => uploadPaymentProof(scope, file),
    onSuccess: () => invalidate(qc, biz, scope),
  });
}

export function useDeletePaymentProof(scope: ProofScope) {
  const qc = useQueryClient();
  const biz = useBiz();
  return useMutation({
    mutationFn: (documentId: string) => deletePaymentProof(scope, documentId),
    onSuccess: () => invalidate(qc, biz, scope),
  });
}

function invalidate(
  qc: ReturnType<typeof useQueryClient>,
  biz: string,
  scope: ProofScope,
) {
  qc.invalidateQueries({
    queryKey: ["payment-proofs", biz, ...scopeKey(scope)],
  });
  if (scope.kind === "order") {
    qc.invalidateQueries({ queryKey: ["sales-orders", biz] });
  } else {
    qc.invalidateQueries({
      queryKey: ["invoices", biz, "detail", scope.invoiceId],
    });
  }
}
