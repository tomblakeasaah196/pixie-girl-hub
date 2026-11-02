import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { FileText, Link2Off, Loader2, ExternalLink } from "lucide-react";
import { api } from "@/lib/api";

/**
 * A bare `https://hub…/<uuid>` — no module, no route, just an id.
 *
 * Two very different things arrive looking like this:
 *   1. An invoice or receipt id pasted onto the hub root. We look it up and
 *      send a customer straight to their document (staff to the drawer).
 *   2. The tail of a `blob:https://hub…/<uuid>` address. That is what an
 *      iPhone shows while it displays a downloaded PDF, and WhatsApp links
 *      the `https://…` part when someone pastes it. The uuid was made up by
 *      that one phone's browser, so it can't be looked up anywhere.
 *
 * Case 2 is how a customer ended up on the staff sign-in page with "the app
 * is telling people to login to make payment". So a signed-out visitor at a
 * bare uuid never sees the sign-in. They see this page: what happened, that
 * it isn't their fault, and what to ask for. A signed-in staff member gets
 * the same lookup, plus the right way to send a customer a document.
 *
 * Downloads no longer produce blob: viewers on iPhone (lib/save-file), so
 * this page is the safety net for links already out there, and for any we
 * haven't thought of.
 */

type Resolved = { kind: "invoice" | "receipt" | null; url?: string };

export function StrayLinkPage({
  id,
  staff = false,
}: {
  id: string;
  /** Signed-in staff: invoices open in the Invoicing drawer, and the
   *  "dead link" copy speaks to the sender rather than the customer. */
  staff?: boolean;
}) {
  const navigate = useNavigate();
  const [state, setState] = useState<"checking" | "dead" | "receipt">(
    "checking",
  );
  const [receiptUrl, setReceiptUrl] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      let res: Resolved = { kind: null };
      try {
        res = await api.get<Resolved>(
          `/documents/resolve/${encodeURIComponent(id)}`,
          "public",
        );
      } catch {
        // Lookup unavailable — explaining is still better than a sign-in.
      }
      if (!live) return;
      if (res.kind === "invoice") {
        if (staff) {
          navigate(`/invoicing?invoice=${id}`, { replace: true });
        } else if (res.url) {
          // A top-level navigation: the destination is a PDF the backend
          // streams, not a React route.
          window.location.replace(res.url);
        }
        return;
      }
      if (res.kind === "receipt" && res.url) {
        if (!staff) {
          window.location.replace(res.url);
          return;
        }
        // Staff opening the customer's receipt link would be recorded as the
        // customer opening it, so offer the link rather than following it.
        setReceiptUrl(res.url);
        setState("receipt");
        return;
      }
      setState("dead");
    })();
    return () => {
      live = false;
    };
  }, [id, staff, navigate]);

  return (
    <div className="h-[100dvh] overflow-y-auto overscroll-contain bg-bg text-text-primary px-4 py-10">
      <div className="max-w-[460px] mx-auto">
        <div className="glass rounded-2xl p-5 sm:p-6">
          {state === "checking" && (
            <div className="grid place-items-center py-14 text-center">
              <Loader2 className="w-6 h-6 animate-spin text-accent-glow" />
              <p className="mt-3 text-[12.5px] text-text-muted">
                Opening your link…
              </p>
            </div>
          )}

          {state === "receipt" && receiptUrl && (
            <div className="text-center py-6 space-y-3">
              <FileText className="w-8 h-8 text-accent-glow mx-auto" />
              <h1 className="font-display text-[20px]">This is a receipt</h1>
              <p className="text-[12.5px] text-text-muted">
                This is a customer&apos;s receipt link. Opening it here would
                mark it as opened by the customer.
              </p>
              <a
                href={receiptUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-[12.5px] text-accent-glow hover:underline"
              >
                Open it anyway <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          )}

          {state === "dead" && !staff && (
            <div className="py-4 space-y-4">
              <span className="grid place-items-center w-11 h-11 rounded-xl bg-accent/10 text-accent-glow">
                <Link2Off className="w-5 h-5" />
              </span>
              <h1 className="font-display text-[22px] leading-tight">
                This link only works on the phone it came from
              </h1>
              <p className="text-[13px] text-text-muted leading-relaxed">
                The link you were sent pointed to a document that was open on
                someone else&apos;s phone. Links like that can&apos;t be opened
                anywhere else. Nothing is wrong on your side, and you
                don&apos;t need an account.
              </p>
              <p className="text-[13px] text-text-muted leading-relaxed">
                Please reply to whoever sent it and ask them to send your
                invoice or payment link again. They can send the PDF itself
                or your customer link, and either one will open on any phone.
              </p>
            </div>
          )}

          {state === "dead" && staff && (
            <div className="py-4 space-y-4">
              <span className="grid place-items-center w-11 h-11 rounded-xl bg-accent/10 text-accent-glow">
                <Link2Off className="w-5 h-5" />
              </span>
              <h1 className="font-display text-[22px] leading-tight">
                This was a temporary file link
              </h1>
              <p className="text-[13px] text-text-muted leading-relaxed">
                This address came from a file preview on a phone (it started
                with <span className="font-mono text-[12px]">blob:</span>). It
                only works on the phone that made it, so a customer who taps
                it sees nothing useful.
              </p>
              <p className="text-[13px] text-text-muted leading-relaxed">
                To send a customer their invoice, open it in Invoicing and use{" "}
                <strong className="text-text-primary">Copy customer link</strong>{" "}
                or <strong className="text-text-primary">Share</strong>. For
                payment, use <strong className="text-text-primary">Pay Link</strong>{" "}
                on the order.
              </p>
              <Link
                to="/invoicing"
                className="inline-flex items-center gap-1.5 text-[12.5px] text-accent-glow hover:underline"
              >
                Go to Invoicing
              </Link>
            </div>
          )}
        </div>

        {!staff && state === "dead" && (
          <p className="text-center text-[11px] text-text-faint mt-4">
            Work here?{" "}
            <Link to="/login" className="underline hover:text-text-muted">
              Staff sign in
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}
