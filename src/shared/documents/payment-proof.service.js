/**
 * Payment proofs — the bank slip, transfer screenshot or teller receipt that
 * backs a payment (V2.2 §6.13 Documents gateway).
 *
 * WHY THIS EXISTS. A staff-recorded payment is a claim: someone types an
 * amount and a bank reference and the Hub books the cash, moves the order and
 * posts the journal. Until the bank-statement import catches up, the only
 * evidence that the money actually landed is whatever the customer sent —
 * usually a screenshot on the salesperson's phone. Attaching it to the payment
 * turns that claim into something a manager, an auditor or a dispute can read
 * back months later.
 *
 * WHERE A PROOF HANGS. Always off the row that represents the MONEY, never the
 * screen it was entered from:
 *
 *   sales_order_payment   → sales_order_payments.payment_id  (the real receipt)
 *   invoice_payment       → invoice_payments.application_id  (standalone
 *                           invoices only — these have no order behind them)
 *
 * An order-backed invoice applies its payment through the sales order, so its
 * proof lands on the sales_order_payment. That is deliberate: upload the slip
 * from the invoice screen and it is there on the order screen too, because
 * both are looking at the same payment.
 *
 * Files go through documents.store() like every other file in the platform —
 * hashed, numbered, archived in shared.documents, audited. This module only
 * decides WHAT may be attached, WHERE it hangs and that a document handed back
 * really belongs to the payment being asked about (so a payment id can never
 * be used to fish an unrelated document out of the registry).
 */

"use strict";

const crypto = require("crypto");
const documents = require("./documents.service");
const repo = require("./documents.repo");
const storage = require("../../services/storage.service");
const { compressUpload } = require("../../services/media-compression.service");
const { AppError, NotFoundError } = require("../../utils/errors");

/** document_type stamped on every proof — groups them under the `finance`
 *  category chip in Documents and makes the whole set greppable. */
const DOCUMENT_TYPE = "payment_proof";

/** reference_type values. Exported so the modules can't drift from them. */
const REF_ORDER_PAYMENT = "sales_order_payment";
const REF_INVOICE_PAYMENT = "invoice_payment";
const REFERENCE_TYPES = new Set([REF_ORDER_PAYMENT, REF_INVOICE_PAYMENT]);

/**
 * What a proof may be. Phone photo, screenshot or a bank's PDF receipt —
 * nothing else. The allow-list is deliberately narrow: this is an evidence
 * slot, not a file dump, and a payment row should never carry an executable
 * or an archive. HEIC is accepted because that is what an iPhone produces;
 * compressUpload() decodes it to JPEG on the way in so it renders everywhere.
 */
const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

/** A payment has one slip, maybe a couple. The cap stops a mis-wired client
 *  (or a frustrated retry loop) burying the payment under files. */
const MAX_PER_PAYMENT = 10;

/**
 * Upload ceiling for a single proof, in bytes. Deliberately far below the
 * platform-wide MEDIA_MAX_FILE_SIZE_MB (200 MB): a transfer screenshot is a
 * couple of megabytes and a bank's PDF receipt less, so a 25 MB wall rejects
 * a mis-picked video at the edge instead of buffering it into memory first.
 * Enforced by multer on the routes; the figure lives here so sales and
 * invoicing can't drift apart.
 */
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function assertReference(reference_type) {
  if (!REFERENCE_TYPES.has(reference_type))
    throw new AppError(
      "INVALID_REFERENCE",
      `Unknown payment reference type: ${reference_type}`,
      400,
    );
}

/**
 * Reject what we can't store or render BEFORE spending a transaction on it.
 * The message is written for the person holding the phone, not the log.
 */
function assertAcceptable(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0)
    throw new AppError("NO_FILE", "A proof file is required.", 400, {
      user_message: "That file looked empty — pick the slip again.",
    });
  const mime = String(file.mimetype || "").toLowerCase();
  if (!ALLOWED_MIME.has(mime))
    throw new AppError("UNSUPPORTED_FILE", `proof mime ${mime}`, 415, {
      user_message:
        "Attach a photo, screenshot or PDF of the payment — other file types aren't accepted here.",
    });
}

/** The shape the payment screens render: enough to show, open and account for
 *  a proof without a second round-trip to the Documents module. */
function present(doc) {
  return {
    document_id: doc.document_id,
    document_number: doc.document_number,
    title: doc.title,
    mime_type: doc.mime_type,
    file_size_bytes: doc.file_size_bytes,
    is_image: String(doc.mime_type || "").startsWith("image/"),
    // Images preview inline straight from /media; a PDF goes through the
    // module's own authenticated download route (see the module controllers).
    url: storage.publicUrl(doc.file_path),
    uploaded_by: doc.uploaded_by,
    uploaded_by_name: doc.uploaded_by_name || null,
    created_at: doc.created_at,
  };
}

/**
 * Every proof on one payment, newest first.
 * Callers MUST have already checked that the user may see that payment.
 */
async function list({ client, brand, reference_type, reference_id }) {
  assertReference(reference_type);
  const rows = await repo.listByReferenceWithUploader({
    client,
    brand,
    reference_type,
    reference_id,
  });
  return rows.map(present);
}

/**
 * Validate and compress a proof ONCE, and fingerprint it exactly the way
 * documents.store() will (sha256 of the stored bytes). Lets the record-payment
 * path check "has this very screenshot already been filed against another
 * payment?" before booking any money, then hand the same prepared file to
 * attach() without compressing it twice.
 */
async function prepare(file) {
  assertAcceptable(file);
  const shrunk = await compressUpload(file);
  const content_hash = crypto
    .createHash("sha256")
    .update(shrunk.buffer)
    .digest("hex");
  return { shrunk, content_hash };
}

/** Order-payment ids that already carry this exact proof file. */
async function paymentsWithSameFile({ client, brand, prepared }) {
  if (!prepared || !prepared.content_hash) return [];
  return repo.findReferenceIdsByHash({
    client,
    brand,
    content_hash: prepared.content_hash,
    reference_type: REF_ORDER_PAYMENT,
  });
}

/**
 * Attach a file to a payment.
 *
 * Pass `client` to run inside the caller's transaction — that is how the
 * record-payment path attaches a slip in the SAME commit that books the money,
 * so a payment can never exist with a proof that half-saved. Pass `prepared`
 * (from prepare()) to reuse an already-compressed file.
 */
async function attach({
  client,
  brand,
  user,
  request_id,
  reference_type,
  reference_id,
  file,
  prepared = null,
  title,
}) {
  assertReference(reference_type);
  if (!prepared) assertAcceptable(file);

  const existing = await repo.listByReference({
    client,
    brand,
    reference_type,
    reference_id,
  });
  if (existing.length >= MAX_PER_PAYMENT)
    throw new AppError(
      "TOO_MANY_PROOFS",
      `payment already has ${existing.length} proofs`,
      409,
      {
        user_message: `This payment already has ${MAX_PER_PAYMENT} files attached — remove one before adding another.`,
      },
    );

  // Phone photos are large and often HEIC. Compress and convert so the slip
  // renders in every browser and doesn't cost a megabyte to open on data.
  const shrunk = prepared ? prepared.shrunk : await compressUpload(file);
  const doc = await documents.store({
    client,
    brand,
    user_id: user && user.user_id,
    buffer: shrunk.buffer,
    filename: shrunk.filename,
    mime_type: shrunk.mime_type,
    document_type: DOCUMENT_TYPE,
    title: title || shrunk.filename || "Payment proof",
    reference_type,
    reference_id,
    tags: ["payment proof"],
    request_id,
  });
  // store() dedupes an identical file against the same reference, so
  // re-uploading the same screenshot returns the first one rather than a copy.
  return present(doc);
}

/**
 * Fetch one proof's bytes, proving first that it hangs off THIS payment.
 * Without that check a `documents` id from anywhere could be read through a
 * sales/invoicing grant, which is exactly the fence this module exists to keep.
 */
async function download({ brand, reference_type, reference_id, document_id }) {
  assertReference(reference_type);
  const doc = await repo.findById({ brand, id: document_id });
  if (
    !doc ||
    doc.is_deleted ||
    doc.reference_type !== reference_type ||
    doc.reference_id !== reference_id
  )
    throw new NotFoundError("Payment proof");
  return documents.download({ brand, id: document_id });
}

/**
 * Remove a proof (soft delete — shared.documents is an archive, nothing is
 * ever really erased). Same ownership check as download.
 */
async function remove({
  brand,
  user,
  request_id,
  reference_type,
  reference_id,
  document_id,
}) {
  assertReference(reference_type);
  const doc = await repo.findById({ brand, id: document_id });
  if (
    !doc ||
    doc.is_deleted ||
    doc.reference_type !== reference_type ||
    doc.reference_id !== reference_id
  )
    throw new NotFoundError("Payment proof");
  await documents.remove({ brand, user, request_id, id: document_id });
}

module.exports = {
  DOCUMENT_TYPE,
  REF_ORDER_PAYMENT,
  REF_INVOICE_PAYMENT,
  ALLOWED_MIME,
  MAX_PER_PAYMENT,
  MAX_UPLOAD_BYTES,
  list,
  prepare,
  paymentsWithSameFile,
  attach,
  download,
  remove,
};
