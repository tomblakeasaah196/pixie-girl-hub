/**
 * The ONE way the admin app hands a file (PDF, CSV, XLSX, QR…) to the person
 * holding the phone.
 *
 * Why this exists — the "blob: link" incident. Every download used to do
 * `URL.createObjectURL(blob)` + `<a download>`. On desktop and Android that
 * saves the file. On an iPhone/iPad (and above all the installed PWA) it
 * instead OPENS the file in a viewer whose address is
 * `blob:https://hub…/<random-uuid>`. That address only means something
 * inside that one browser tab on that one phone. Staff copied it into
 * WhatsApp, WhatsApp linked the `https://hub…/<uuid>` part, and the customer
 * who tapped it landed on the staff sign-in page — "the app is telling
 * people to login to make payment".
 *
 * So on Apple mobile devices a file is never shown at a blob: URL. It goes
 * to the native share sheet as the FILE itself — "Save to Files", Print,
 * Mail, or straight into a WhatsApp chat as a real PDF the customer can open
 * anywhere. Everywhere else the classic download is kept (it never puts a
 * blob: URL in front of anyone).
 *
 * The share sheet needs a fresh tap (browsers only allow it inside a user
 * gesture, and a PDF render spends that gesture). When the gesture has
 * expired we raise the "file ready" sheet (components/ui/FileReadySheet,
 * mounted once in App) whose button is that fresh tap.
 */

/** Fired when a file is ready but the share sheet needs one more tap. */
export const FILE_READY_EVENT = "pgh:file-ready";

export type FileReadyDetail = {
  file: File;
  title?: string;
  text?: string;
  url?: string;
};

/**
 * iPhone / iPad — including iPadOS, which reports itself as a Mac
 * ("MacIntel") but has a touch screen. Real Macs download blobs normally.
 */
export function isAppleMobile(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPad|iPhone|iPod/.test(ua)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  json: "application/json",
  txt: "text/plain",
  zip: "application/zip",
};

function mimeFor(blob: Blob, filename: string): string {
  // Strip parameters ("text/csv;charset=utf-8") — iOS's share sheet matches
  // on the bare type and refuses some files that carry them.
  const declared = (blob.type || "").split(";")[0].trim();
  if (declared && declared !== "application/octet-stream") return declared;
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] || declared || "application/octet-stream";
}

/** Wrap bytes as a named File (what the share sheet transports). */
export function toFile(blob: Blob, filename: string): File {
  return new File([blob], filename, { type: mimeFor(blob, filename) });
}

function canShareFile(file: File): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function" &&
    navigator.canShare({ files: [file] })
  );
}

/**
 * Classic desktop/Android save. The object URL is revoked on a delay, not
 * immediately: some browsers read it asynchronously after the click, and
 * revoking straight away produced empty/failed downloads.
 */
export function anchorDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

/**
 * Share a file through the native share sheet. If the browser refuses
 * because the original tap has expired (the usual case after rendering a
 * PDF), the "file ready" sheet asks for one more tap instead of failing.
 *
 * Resolves `true` when the file was handed to the share sheet or the
 * file-ready sheet, `false` when this device can't share files at all —
 * the caller then decides the fallback (a link, a plain download).
 */
export async function shareFile(detail: FileReadyDetail): Promise<boolean> {
  if (!canShareFile(detail.file)) return false;
  try {
    await navigator.share({
      files: [detail.file],
      ...(detail.title ? { title: detail.title } : {}),
      ...(detail.text ? { text: detail.text } : {}),
      ...(detail.url ? { url: detail.url } : {}),
    });
  } catch (err) {
    // Closing the sheet is a choice, not a failure.
    if (isAbort(err)) return true;
    window.dispatchEvent(
      new CustomEvent<FileReadyDetail>(FILE_READY_EVENT, { detail }),
    );
  }
  return true;
}

/**
 * Save bytes as a file — the replacement for every hand-rolled
 * createObjectURL + `<a download>` in the app. See the file header for why
 * Apple mobile devices get the share sheet instead.
 */
export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  if (isAppleMobile()) {
    const file = toFile(blob, filename);
    if (await shareFile({ file, title: filename })) return;
    // Very old iOS (no file sharing): nothing better exists than the
    // download — the stray-link page catches anything copied from it.
  }
  anchorDownload(blob, filename);
}
