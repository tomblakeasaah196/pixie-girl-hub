# Proof of payment

**What staff asked for (Nov 2026):** "On recording payments can we add an
option to upload proof of payments like receipts? Then view it at any time?"

A staff-recorded payment is a *claim*. Someone types an amount and a bank
reference, and the Hub immediately books the cash, moves the order, draws the
stock and posts the journal. Until the bank-statement import catches up, the
only evidence the money actually landed is the screenshot the customer sent to
the salesperson's phone. This feature puts that screenshot on the payment.

## What staff do

**While recording the payment** — the Record Payment form (order page's
**Payments** card, or the invoice drawer) has a **Proof of payment** field:
**Attach proof** → pick the photo, screenshot or PDF → **Save Payment**. The
money and the file are written in the **same transaction**, so a saved payment
is never left half-evidenced.

**Afterwards** — open the order or invoice → **Payments** card → the payment's
row → **Add proof**. This is also the only way to evidence the payments
recorded before this feature existed.

**Viewing** — each payment row shows its files. A screenshot opens full-screen
(Lightbox); a PDF downloads through the authenticated route, which on an
iPhone means the share sheet rather than a `blob:` URL (see
`lib/save-file.ts`). Every file names whoever uploaded it. A payment with no
file says so in as many words — "No proof of payment attached" — so a gap is
visible rather than merely absent.

Optional everywhere, by decision: a staff member taking cash at the salon, or
recording a transfer from a phone with no screenshot to hand, must never be
blocked from booking real money.

## Where a proof hangs — the one subtle decision

Always off the row that represents the **money**, never the screen it was
entered from:

| reference_type | reference_id | When |
| --- | --- | --- |
| `sales_order_payment` | `sales_order_payments.payment_id` | Any payment on an order — including one recorded from the invoice screen |
| `invoice_payment` | `invoice_payments.application_id` | A standalone invoice only (no order behind it) |

An order-backed invoice does not hold the money; its order does, and
`invoicing.service.recordPayment` delegates to `sales.service.addPayment`. So
a slip uploaded from the invoice screen is filed against the **order's**
payment — and therefore shows on the order screen too. One payment, one piece
of evidence, two views of it. Get this wrong and the evidence silently splits:
a slip visible on the invoice, and a payment on the order that looks
unevidenced. `tests/unit/invoicing/payment-proof-routing.test.js` pins it.

The invoice screen still *addresses* a payment by its `application_id` (what
its Payments ledger renders); the service resolves that to the reference above.

## Storage

Files go through the Documents gateway (`shared/documents/documents.service`
`store()`), like every other file in the platform — SHA-256 hashed, numbered,
registered in `shared.documents`, audited, soft-deleted only. **No new table.**
`shared.documents` already carries `reference_type` / `reference_id`,
`uploaded_by`, size, mime and `created_at`, which is the whole of what a proof
needs.

Consequences worth knowing:

- A proof is `document_type = 'payment_proof'`, auto-tagged **finance**, so it
  appears in Documents (`/documents`) alongside invoices and receipts. Anyone
  with the `documents` grant can see it there — the same as expense receipts.
- `store()` dedupes an identical file against the same reference, so
  re-uploading the same screenshot returns the first one instead of a copy.
- Images preview from the static `/media/<key>` path; the bytes are also
  served by an authenticated per-module download route, which is what the
  "save" action uses.

## The fence

The proof routes live under the **sales** and **invoicing** permissions, which
are granted far more widely than `documents`. If a route trusted a document id
on its own, a payment endpoint would become a back door into the whole file
registry. So:

- every entry point resolves the payment **through its parent** — the order's
  own payments ledger, or an application row looked up scoped to its invoice;
- `download` and `remove` additionally assert that the document's
  `reference_type` / `reference_id` match the payment being asked about.

A mismatch is a flat `NotFoundError`, never "forbidden", so probing an id tells
the caller nothing. Covered by `tests/unit/sales/payment-proof-fence.test.js`
and `tests/unit/documents/payment-proof.test.js`.

**Who sees what.** Viewing follows the payment: anyone who can view the
order/invoice can open its proofs (`sales:view` / `invoicing:view`) — a
salesperson chasing their own order needs to confirm the customer really paid,
and the record scope that already decides who sees the order decides this too.
Attaching takes `:edit`, removing takes `:delete`; the UI hides the controls
and the API enforces regardless.

## Limits

| Rule | Value | Why |
| --- | --- | --- |
| Accepted types | JPEG, PNG, WebP, HEIC/HEIF, PDF | An evidence slot, not a file dump — never an executable or archive on a payment row |
| Max size | 25 MB (`MAX_UPLOAD_BYTES`) | Far below the 200 MB platform ceiling; a slip is ~2 MB, so a mis-picked video is rejected at the edge instead of being buffered into memory |
| Max per payment | 10 (`MAX_PER_PAYMENT`) | Stops a retry loop burying the payment under files |

HEIC is accepted because that is what an iPhone produces; `compressUpload()`
decodes it to JPEG on the way in so it renders everywhere.

## API

Two families, identical in shape:

```
GET    /sales/orders/:id/payments/:paymentId/proofs
POST   /sales/orders/:id/payments/:paymentId/proofs            (multipart "file")
GET    /sales/orders/:id/payments/:paymentId/proofs/:docId/download
DELETE /sales/orders/:id/payments/:paymentId/proofs/:docId

GET    /invoicing/invoices/:id/payments/:applicationId/proofs
POST   /invoicing/invoices/:id/payments/:applicationId/proofs  (multipart "file")
GET    /invoicing/invoices/:id/payments/:applicationId/proofs/:docId/download
DELETE /invoicing/invoices/:id/payments/:applicationId/proofs/:docId
```

The two **record-payment** endpoints also accept a `file` part:

```
POST /sales/orders/:id/payments                 JSON, or multipart with "file"
POST /invoicing/invoices/:id/payments           JSON, or multipart with "file"
```

`multer` is a no-op on a JSON body, so every existing caller (gateway
webhooks, POS reconciliation, the pay-link flow) is untouched. The file is
read from `req.file`, never from the body — the Zod validators are `.strict()`
and would reject an unknown field. A file that fails to store **fails the whole
payment** rather than silently dropping the evidence; staff retry without it.

Both payment ledgers gained a `proof_count` on each row, so the badge renders
without a request per payment.

**The retry.** Manual payments dedupe on the bank's transaction reference. If
a staff member's first Save Payment times out and they tap it again with the
same reference and the same screenshot, the second call resolves to the
payment the first one already wrote. The proof is therefore filed **before**
`addPayment`'s idempotency early-return, so the retry still leaves the slip on
the payment; `store()`'s content-hash dedupe stops that piling up copies.
Pinned by `tests/unit/sales/payment-proof-on-record.test.js`.

## Code map

| Concern | File |
| --- | --- |
| What may be attached, where it hangs, the ownership fence | `src/shared/documents/payment-proof.service.js` |
| Uploader-named listing | `documents.repo.listByReferenceWithUploader` |
| Order payments: attach-on-record + the four operations | `src/modules/sales/sales.service.js` |
| Invoice payments: the routing decision | `src/modules/invoicing/invoicing.service.js` (`resolveInvoicePaymentRef`) |
| `proof_count` | `sales.repo.listPayments`, `invoicing.repo.findById` |
| Client + hooks | `apps/admin/src/lib/payment-proofs-api.ts` |
| Picker, strip, badge | `apps/admin/src/components/payments/PaymentProofs.tsx` |
