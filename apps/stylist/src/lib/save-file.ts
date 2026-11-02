/**
 * Save a downloaded file without ever leaving the stylist looking at a
 * `blob:` address. Same lesson as the admin app's lib/save-file: on an
 * iPhone/iPad a blob download opens a viewer at `blob:https://…/<uuid>`,
 * a link that works only on that one phone. Forwarded to a client, it opens
 * as a broken page. On Apple mobile devices the FILE goes to the share sheet
 * (Save to Files, WhatsApp, Mail). Everywhere else it's a normal download.
 */

function isAppleMobile(): boolean {
  if (typeof navigator === "undefined") return false;
  if (/iPad|iPhone|iPod/.test(navigator.userAgent || "")) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function anchorDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  if (
    isAppleMobile() &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function"
  ) {
    const type = (blob.type || "").split(";")[0] || "application/octet-stream";
    const file = new File([blob], filename, { type });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") return;
        // The tap expired during the download: fall through to the plain
        // download rather than failing outright.
      }
    }
  }
  anchorDownload(blob, filename);
}
