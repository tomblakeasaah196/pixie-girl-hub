/**
 * Proof of payment — the fence and the rules around a payment's bank slip.
 *
 * Three things have to hold, and none of them are obvious from the happy
 * path:
 *
 *   1. A document id is only readable THROUGH the payment it hangs off.
 *      Sales/invoicing grants are much broader than `documents`, so if the
 *      download path trusted the id alone, any payment route would become a
 *      back door into the whole file registry.
 *   2. Only an evidence-shaped file gets in (photo, screenshot, PDF) and only
 *      so many per payment — this is an evidence slot, not a file dump.
 *   3. The reference type is fixed vocabulary; a typo must fail loudly rather
 *      than quietly filing the slip somewhere nothing will ever look.
 */

"use strict";

jest.mock("../../../src/shared/documents/documents.repo");
jest.mock("../../../src/shared/documents/documents.service");
jest.mock("../../../src/services/storage.service");
jest.mock("../../../src/services/media-compression.service", () => ({
  compressUpload: jest.fn(async (file) => ({
    buffer: file.buffer,
    mime_type: file.mimetype,
    filename: file.originalname,
  })),
}));

const repo = require("../../../src/shared/documents/documents.repo");
const documents = require("../../../src/shared/documents/documents.service");
const storage = require("../../../src/services/storage.service");
const proofs = require("../../../src/shared/documents/payment-proof.service");
const { NotFoundError, AppError } = require("../../../src/utils/errors");

const BRAND = "faitlynhair";
const USER = { user_id: "33333333-3333-3333-3333-333333333333" };
const PAYMENT_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_PAYMENT_ID = "99999999-9999-9999-9999-999999999999";
const DOC_ID = "22222222-2222-2222-2222-222222222222";

const slip = (over = {}) => ({
  document_id: DOC_ID,
  document_number: "DOC-0007",
  business: BRAND,
  document_type: "payment_proof",
  title: "Proof — PAY-0001",
  file_path: `${BRAND}/documents/DOC-0007.jpg`,
  file_size_bytes: 1024,
  mime_type: "image/jpeg",
  reference_type: "sales_order_payment",
  reference_id: PAYMENT_ID,
  uploaded_by: USER.user_id,
  is_deleted: false,
  created_at: "2026-11-05T10:52:00.000Z",
  ...over,
});

const upload = (over = {}) => ({
  buffer: Buffer.from("not really a jpeg, but bytes all the same"),
  mimetype: "image/jpeg",
  originalname: "transfer.jpg",
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  storage.publicUrl.mockImplementation((key) => `/media/${key}`);
  repo.listByReference.mockResolvedValue([]);
  repo.listByReferenceWithUploader.mockResolvedValue([]);
});

describe("what may be attached", () => {
  it("files a photo against the payment through the Documents gateway", async () => {
    documents.store.mockResolvedValue(slip());
    const out = await proofs.attach({
      brand: BRAND,
      user: USER,
      reference_type: proofs.REF_ORDER_PAYMENT,
      reference_id: PAYMENT_ID,
      file: upload(),
      title: "Proof — PAY-0001",
    });

    expect(documents.store).toHaveBeenCalledWith(
      expect.objectContaining({
        brand: BRAND,
        user_id: USER.user_id,
        document_type: "payment_proof",
        reference_type: "sales_order_payment",
        reference_id: PAYMENT_ID,
      }),
    );
    expect(out).toMatchObject({
      document_id: DOC_ID,
      is_image: true,
      url: `/media/${BRAND}/documents/DOC-0007.jpg`,
    });
  });

  it("marks a PDF as not-an-image so the UI downloads it instead of previewing", async () => {
    documents.store.mockResolvedValue(
      slip({ mime_type: "application/pdf", file_path: "x/DOC-0007.pdf" }),
    );
    const out = await proofs.attach({
      brand: BRAND,
      user: USER,
      reference_type: proofs.REF_ORDER_PAYMENT,
      reference_id: PAYMENT_ID,
      file: upload({ mimetype: "application/pdf", originalname: "r.pdf" }),
    });
    expect(out.is_image).toBe(false);
  });

  it("refuses a file type that isn't evidence", async () => {
    await expect(
      proofs.attach({
        brand: BRAND,
        user: USER,
        reference_type: proofs.REF_ORDER_PAYMENT,
        reference_id: PAYMENT_ID,
        file: upload({ mimetype: "video/mp4", originalname: "clip.mp4" }),
      }),
    ).rejects.toThrow(AppError);
    expect(documents.store).not.toHaveBeenCalled();
  });

  it("refuses an empty file", async () => {
    await expect(
      proofs.attach({
        brand: BRAND,
        user: USER,
        reference_type: proofs.REF_ORDER_PAYMENT,
        reference_id: PAYMENT_ID,
        file: upload({ buffer: Buffer.alloc(0) }),
      }),
    ).rejects.toThrow(/required/i);
    expect(documents.store).not.toHaveBeenCalled();
  });

  it("caps how many files one payment can carry", async () => {
    repo.listByReference.mockResolvedValue(
      Array.from({ length: proofs.MAX_PER_PAYMENT }, () => slip()),
    );
    await expect(
      proofs.attach({
        brand: BRAND,
        user: USER,
        reference_type: proofs.REF_ORDER_PAYMENT,
        reference_id: PAYMENT_ID,
        file: upload(),
      }),
    ).rejects.toThrow(/already has/i);
    expect(documents.store).not.toHaveBeenCalled();
  });

  it("rejects an unknown reference type rather than filing it nowhere", async () => {
    await expect(
      proofs.attach({
        brand: BRAND,
        user: USER,
        reference_type: "expense",
        reference_id: PAYMENT_ID,
        file: upload(),
      }),
    ).rejects.toThrow(/reference type/i);
    expect(documents.store).not.toHaveBeenCalled();
  });
});

describe("the fence: a document is only reachable through its own payment", () => {
  it("downloads a slip that belongs to the payment", async () => {
    repo.findById.mockResolvedValue(slip());
    documents.download.mockResolvedValue({
      buffer: Buffer.from("bytes"),
      mime_type: "image/jpeg",
      filename: "DOC-0007.jpg",
    });

    const out = await proofs.download({
      brand: BRAND,
      reference_type: proofs.REF_ORDER_PAYMENT,
      reference_id: PAYMENT_ID,
      document_id: DOC_ID,
    });
    expect(out.filename).toBe("DOC-0007.jpg");
  });

  it("refuses a document filed against a DIFFERENT payment", async () => {
    repo.findById.mockResolvedValue(slip({ reference_id: OTHER_PAYMENT_ID }));
    await expect(
      proofs.download({
        brand: BRAND,
        reference_type: proofs.REF_ORDER_PAYMENT,
        reference_id: PAYMENT_ID,
        document_id: DOC_ID,
      }),
    ).rejects.toThrow(NotFoundError);
    expect(documents.download).not.toHaveBeenCalled();
  });

  it("refuses a document that isn't a payment proof at all", async () => {
    // An expense receipt, a payslip, anything else in the registry.
    repo.findById.mockResolvedValue(
      slip({ reference_type: "expense", reference_id: PAYMENT_ID }),
    );
    await expect(
      proofs.download({
        brand: BRAND,
        reference_type: proofs.REF_ORDER_PAYMENT,
        reference_id: PAYMENT_ID,
        document_id: DOC_ID,
      }),
    ).rejects.toThrow(NotFoundError);
    expect(documents.download).not.toHaveBeenCalled();
  });

  it("applies the same fence to removal", async () => {
    repo.findById.mockResolvedValue(slip({ reference_id: OTHER_PAYMENT_ID }));
    await expect(
      proofs.remove({
        brand: BRAND,
        user: USER,
        reference_type: proofs.REF_ORDER_PAYMENT,
        reference_id: PAYMENT_ID,
        document_id: DOC_ID,
      }),
    ).rejects.toThrow(NotFoundError);
    expect(documents.remove).not.toHaveBeenCalled();
  });

  it("soft-deletes through the gateway when the slip does belong here", async () => {
    repo.findById.mockResolvedValue(slip());
    documents.remove.mockResolvedValue(undefined);
    await proofs.remove({
      brand: BRAND,
      user: USER,
      reference_type: proofs.REF_ORDER_PAYMENT,
      reference_id: PAYMENT_ID,
      document_id: DOC_ID,
    });
    expect(documents.remove).toHaveBeenCalledWith(
      expect.objectContaining({ brand: BRAND, id: DOC_ID }),
    );
  });
});

describe("listing", () => {
  it("returns the slips with their uploader and a usable url", async () => {
    repo.listByReferenceWithUploader.mockResolvedValue([
      slip({ uploaded_by_name: "Chidinma O." }),
    ]);
    const out = await proofs.list({
      brand: BRAND,
      reference_type: proofs.REF_ORDER_PAYMENT,
      reference_id: PAYMENT_ID,
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      document_id: DOC_ID,
      uploaded_by_name: "Chidinma O.",
      is_image: true,
      url: `/media/${BRAND}/documents/DOC-0007.jpg`,
    });
  });
});
