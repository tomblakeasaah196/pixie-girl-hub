/**
 * Proof of payment — the bank slip behind a recorded payment.
 *
 * Two pieces, both used from the invoice screen and the order screen:
 *
 *   <ProofPicker>  the optional file field inside a Record Payment form. The
 *                  file rides along with the payment, so one tap books the
 *                  money and files the evidence in the same commit.
 *   <PaymentProofs> the strip under a payment in the ledger: thumbnails that
 *                  open full-screen, PDFs that download, an "Add proof"
 *                  button for the attach-later case, and remove.
 *
 * Visibility follows the payment: anyone who can view the order/invoice can
 * open its proofs. Attaching and removing take the module's write grants, so
 * the buttons are hidden from staff who don't hold them (the API enforces it
 * regardless).
 */

import { useRef, useState } from "react";
import {
  FileText,
  ImageIcon,
  Loader2,
  Paperclip,
  Plus,
  Trash2,
  XCircle,
} from "lucide-react";
import { Lightbox } from "@/components/ui/Lightbox";
import { Button } from "@/components/ui/primitives";
import {
  downloadPaymentProof,
  prettyFileSize,
  PROOF_ACCEPT,
  proofTooLarge,
  useDeletePaymentProof,
  usePaymentProofs,
  useUploadPaymentProof,
  type PaymentProof,
  type ProofScope,
} from "@/lib/payment-proofs-api";

/* ── Picker: the optional file field in a Record Payment form ───────── */

export function ProofPicker({
  file,
  onChange,
  onError,
}: {
  file: File | null;
  onChange: (f: File | null) => void;
  /** Surfaced by the parent form next to its other validation copy. */
  onError?: (message: string | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  function pick(f: File | null) {
    if (f && proofTooLarge(f)) {
      onError?.(
        `That file is ${prettyFileSize(f.size)} — proofs must be 25 MB or smaller. Try a screenshot instead of a video.`,
      );
      return;
    }
    onError?.(null);
    onChange(f);
  }

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <input
        ref={inputRef}
        type="file"
        accept={PROOF_ACCEPT}
        className="hidden"
        onChange={(ev) => pick(ev.target.files?.[0] ?? null)}
      />
      <Button
        type="button"
        size="sm"
        variant="secondary"
        icon={<Paperclip className="w-3.5 h-3.5" />}
        onClick={() => inputRef.current?.click()}
      >
        {file ? "Change file" : "Attach proof"}
      </Button>
      {file ? (
        <>
          <span className="text-[12px] text-text-muted truncate min-w-0 max-w-[200px]">
            {file.name}
          </span>
          <button
            type="button"
            onClick={() => {
              onError?.(null);
              onChange(null);
              if (inputRef.current) inputRef.current.value = "";
            }}
            className="text-text-faint hover:text-danger shrink-0"
            aria-label="Remove the attached proof"
          >
            <XCircle className="w-4 h-4" />
          </button>
        </>
      ) : (
        <span className="text-[11px] text-text-faint">
          Optional — photo, screenshot or PDF
        </span>
      )}
    </div>
  );
}

/* ── Strip: the proofs on an already-recorded payment ───────────────── */

export function PaymentProofs({
  scope,
  /** How many are filed, from the payments ledger. Lets the strip stay silent
   *  (and skip its request) on the payments that have none. */
  count,
  canAttach = false,
  canDelete = false,
}: {
  scope: ProofScope;
  count?: number;
  canAttach?: boolean;
  canDelete?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<PaymentProof | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const hasSome = (count ?? 0) > 0;
  // Nothing filed and no right to file anything: render nothing at all rather
  // than a dead "0 proofs" row on every payment in the ledger.
  const shouldLoad = hasSome || open;
  const { data: proofs, isLoading } = usePaymentProofs(scope, {
    enabled: shouldLoad,
  });
  const upload = useUploadPaymentProof(scope);
  const remove = useDeletePaymentProof(scope);

  if (!hasSome && !canAttach) return null;

  async function onPick(f: File | null) {
    if (!f) return;
    if (proofTooLarge(f)) {
      setError(
        "That file is over 25 MB — proofs must be smaller. Try a screenshot instead of a video.",
      );
      return;
    }
    setError(null);
    setOpen(true);
    try {
      await upload.mutateAsync(f);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "That file didn't upload. Check the connection and try again.",
      );
    } finally {
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="mt-1.5 pt-1.5 border-t border-line/60">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-text-faint">
          {hasSome
            ? `Proof of payment · ${count}`
            : "No proof of payment attached"}
        </span>
        {canAttach && (
          <>
            <input
              ref={inputRef}
              type="file"
              accept={PROOF_ACCEPT}
              className="hidden"
              onChange={(ev) => void onPick(ev.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              disabled={upload.isPending}
              onClick={() => inputRef.current?.click()}
              className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline disabled:opacity-50"
            >
              {upload.isPending ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Plus className="w-3 h-3" />
              )}
              {upload.isPending ? "Uploading…" : "Add proof"}
            </button>
          </>
        )}
      </div>

      {error && <p className="text-[11px] text-danger mt-1">{error}</p>}

      {shouldLoad && isLoading && (
        <div className="mt-1.5 h-12 rounded-lg bg-text-primary/[0.04] animate-pulse" />
      )}

      {!!proofs?.length && (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {proofs.map((p) => (
            <ProofChip
              key={p.document_id}
              proof={p}
              onOpen={() =>
                p.is_image ? setViewing(p) : void downloadPaymentProof(scope, p)
              }
              onRemove={
                canDelete
                  ? () => void remove.mutateAsync(p.document_id).catch(() => {})
                  : undefined
              }
            />
          ))}
        </div>
      )}

      {viewing && (
        <Lightbox
          url={viewing.url}
          name={viewing.title}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  );
}

function ProofChip({
  proof,
  onOpen,
  onRemove,
}: {
  proof: PaymentProof;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  return (
    <div className="group relative">
      <button
        type="button"
        onClick={onOpen}
        title={
          proof.uploaded_by_name
            ? `${proof.title ?? "Proof"} — uploaded by ${proof.uploaded_by_name}`
            : (proof.title ?? "Proof")
        }
        className="flex items-center gap-2 pl-1 pr-2.5 py-1 rounded-lg bg-text-primary/[0.04] border border-line hover:border-accent/50 transition-colors max-w-[190px]"
      >
        {proof.is_image ? (
          <img
            src={proof.url}
            alt=""
            loading="lazy"
            className="w-8 h-8 rounded-md object-cover shrink-0"
          />
        ) : (
          <span className="w-8 h-8 rounded-md grid place-items-center bg-text-primary/[0.06] shrink-0">
            <FileText className="w-4 h-4 text-text-muted" />
          </span>
        )}
        <span className="min-w-0 text-left">
          <span className="block text-[11.5px] text-text-primary truncate">
            {proof.is_image ? "Screenshot" : "PDF receipt"}
          </span>
          <span className="block text-[10px] text-text-faint truncate">
            {proof.uploaded_by_name ?? proof.document_number}
          </span>
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label="Remove this proof"
          className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full grid place-items-center bg-surface border border-line text-text-faint opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-danger transition-opacity"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}

/** Tiny inline badge for a payment row header — "has evidence" at a glance. */
export function ProofBadge({ count }: { count?: number }) {
  if (!count) return null;
  return (
    <span
      className="inline-flex items-center gap-1 text-[10px] text-text-muted"
      title={`${count} proof of payment ${count === 1 ? "file" : "files"} attached`}
    >
      <ImageIcon className="w-3 h-3" />
      {count}
    </span>
  );
}
