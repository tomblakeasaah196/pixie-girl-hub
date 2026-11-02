import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, Share2, X } from "lucide-react";
import { Button, IconButton } from "@/components/ui/primitives";
import {
  FILE_READY_EVENT,
  anchorDownload,
  type FileReadyDetail,
} from "@/lib/save-file";

/**
 * "Your file is ready", one tap from the share sheet.
 *
 * iPhones only open the share sheet inside a fresh tap, and rendering a PDF
 * on the server outlasts the tap that asked for it. Rather than fall back to
 * opening the file at a `blob:` address (the link staff then copied to a
 * customer, which showed them the sign-in page), lib/save-file raises this
 * sheet. Its button is the new tap. Mounted once in App so it also works
 * on the public pages (e.g. a candidate saving their offer packet).
 */
export function FileReadySheet() {
  const [pending, setPending] = useState<FileReadyDetail | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const onReady = (e: Event) => {
      const detail = (e as CustomEvent<FileReadyDetail>).detail;
      if (!detail?.file) return;
      setFailed(false);
      setPending(detail);
    };
    window.addEventListener(FILE_READY_EVENT, onReady);
    return () => window.removeEventListener(FILE_READY_EVENT, onReady);
  }, []);

  useEffect(() => {
    if (!pending) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPending(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pending]);

  if (!pending) return null;

  const close = () => setPending(null);

  const share = async () => {
    try {
      await navigator.share({
        files: [pending.file],
        ...(pending.title ? { title: pending.title } : {}),
        ...(pending.text ? { text: pending.text } : {}),
        ...(pending.url ? { url: pending.url } : {}),
      });
      close();
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      // The share sheet itself is unavailable. Say so, and offer the plain
      // download with the warning that matters.
      setFailed(true);
    }
  };

  const download = () => {
    anchorDownload(pending.file, pending.file.name);
    close();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[130] flex items-end sm:items-center justify-center bg-black/50 p-4"
      onClick={close}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-ready-title"
        className="w-full max-w-sm rounded-[16px] glass shadow-glass p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <span className="grid place-items-center w-9 h-9 rounded-[10px] bg-accent/10 text-accent-glow shrink-0">
            <FileText className="w-4 h-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3
              id="file-ready-title"
              className="font-display text-lg leading-tight"
            >
              Your file is ready
            </h3>
            <div className="mt-0.5 text-[12px] text-text-muted truncate">
              {pending.file.name}
            </div>
          </div>
          <IconButton aria-label="Close" onClick={close}>
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        <p className="text-[12px] text-text-muted leading-relaxed">
          {failed
            ? "This phone couldn't open the share menu. You can still open the file here, but don't copy the address it opens at — that link only works on this phone."
            : "Save it to Files, print it, or send the file straight into a chat. Send the file itself, not a copied link to it."}
        </p>

        <div className="flex flex-col gap-2">
          {!failed && (
            <Button
              variant="primary"
              icon={<Share2 className="w-4 h-4" />}
              onClick={share}
              autoFocus
            >
              Save or share
            </Button>
          )}
          {failed && (
            <Button variant="primary" onClick={download} autoFocus>
              Open file
            </Button>
          )}
          <Button variant="ghost" onClick={close}>
            Close
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
