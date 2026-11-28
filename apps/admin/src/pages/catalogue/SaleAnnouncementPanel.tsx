import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Mail, RefreshCw, Send, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { useAuthStore } from "@/stores/auth";
import {
  useDraftSaleAnnouncement,
  useSaleAnnouncement,
  useSendSaleAnnouncement,
} from "@/lib/catalogue";

/**
 * "Tell your customers?" — shown right after a sale is set up (and from the
 * open sale's panel until it has been sent). Praxis drafts a short, warm
 * announcement straight away; the owner reads it, edits it, and decides
 * whether to send it to every customer with an email address. Nothing is
 * ever sent automatically. The email goes out through Marketing → Email
 * campaigns, which adds the brand header, a "Shop the sale" button, the
 * unsubscribe link and skips anyone who has unsubscribed.
 */
const PROVIDER: Record<string, string> = {
  gemini: "Drafted by Praxis (Gemini)",
  deepseek: "Drafted by Praxis (DeepSeek)",
  template: "A ready-made draft (AI unavailable right now)",
};

export function SaleAnnouncementPanel({
  discountId,
  onDone,
}: {
  discountId: string;
  onDone?: () => void;
}) {
  const can = useAuthStore((s) => s.can);
  const canSend = can("email_campaigns", "approve");
  const status = useSaleAnnouncement(discountId);
  const draft = useDraftSaleAnnouncement();
  const send = useSendSaleAnnouncement();
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [confirming, setConfirming] = useState(false);
  const started = useRef(false);

  // Draft as soon as the panel opens — the owner should find a message ready.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    draft.mutate(discountId, {
      onSuccess: (d) => {
        setSubject(d.subject);
        setBody(d.body);
      },
    });
  }, [discountId, draft]);

  const already = status.data?.status === "sending" || status.data?.status === "sent";
  const recipients = status.data?.recipients ?? null;
  const valid = subject.trim().length >= 3 && body.trim().length >= 20;

  if (send.isSuccess || already) {
    const n = send.data?.recipients ?? status.data?.sent_to ?? 0;
    return (
      <div className="rounded-[11px] border border-success/40 bg-success/10 p-4 space-y-2">
        <p className="flex items-center gap-2 text-[13px] text-text-primary">
          <CheckCircle2 className="w-4 h-4 text-success" />
          Your sale announcement is going out to {n.toLocaleString()} customer{n === 1 ? "" : "s"}.
        </p>
        <p className="text-[12px] text-text-muted">
          It sends in batches within the next few minutes. Opens and clicks show
          in Marketing → Email campaigns.
        </p>
        {onDone && (
          <Button size="sm" variant="ghost" onClick={onDone}>
            Done
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-[11px] border border-line p-4 space-y-3">
      <div className="flex items-start gap-2">
        <Mail className="w-4 h-4 text-accent-glow mt-0.5 shrink-0" />
        <div>
          <h4 className="text-[13.5px] font-semibold text-text-primary">
            Tell your customers?
          </h4>
          <p className="text-[12px] text-text-muted">
            Read it, change anything you like, then send — or skip it. Nothing
            goes out unless you press send.
          </p>
        </div>
      </div>

      {draft.isPending && !body ? (
        <div className="flex items-center gap-2 py-6 justify-center text-[12.5px] text-text-faint">
          <Sparkles className="w-4 h-4 animate-pulse" />
          Praxis is writing your announcement…
        </div>
      ) : (
        <>
          <div>
            <label className="micro block mb-1" htmlFor="sale-ann-subject">
              Subject
            </label>
            <input
              id="sale-ann-subject"
              value={subject}
              maxLength={150}
              onChange={(e) => {
                setSubject(e.target.value);
                setConfirming(false);
              }}
              className="w-full h-[42px] px-[13px] rounded-[11px] bg-text-primary/[0.04] border border-line text-text-primary outline-none focus:border-accent/50"
            />
          </div>
          <div>
            <label className="micro block mb-1" htmlFor="sale-ann-body">
              Message
            </label>
            <textarea
              id="sale-ann-body"
              value={body}
              rows={9}
              maxLength={4000}
              onChange={(e) => {
                setBody(e.target.value);
                setConfirming(false);
              }}
              className="w-full px-[13px] py-2.5 rounded-[11px] bg-text-primary/[0.04] border border-line text-[13px] leading-relaxed text-text-primary outline-none focus:border-accent/50"
            />
            <p className="text-[11px] text-text-faint mt-1">
              {"{{first_name}}"} becomes each customer’s first name. A “Shop the sale”
              button and an unsubscribe link are added under your message.
              {draft.data ? ` ${PROVIDER[draft.data.provider] ?? ""}.` : ""}
            </p>
          </div>
        </>
      )}

      {draft.isError && (
        <p className="text-[11.5px] text-danger">
          Couldn’t draft the message. Write your own, or try again.
        </p>
      )}
      {send.isError && (
        <p className="text-[11.5px] text-danger">
          {send.error instanceof Error ? send.error.message : "Couldn’t send the announcement."}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          icon={<RefreshCw className={draft.isPending ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />}
          disabled={draft.isPending}
          onClick={() =>
            draft.mutate(discountId, {
              onSuccess: (d) => {
                setSubject(d.subject);
                setBody(d.body);
                setConfirming(false);
              },
            })
          }
        >
          Rewrite
        </Button>
        {canSend ? (
          confirming ? (
            <>
              <span className="text-[12px] text-text-muted">
                Send to {recipients == null ? "every customer with an email" : `${recipients.toLocaleString()} customers`}?
              </span>
              <Button
                size="sm"
                variant="primary"
                icon={send.isPending ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                disabled={send.isPending || !valid}
                onClick={() => send.mutate({ discountId, subject: subject.trim(), body: body.trim() })}
              >
                {send.isPending ? "Sending…" : "Yes, send it"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Back
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="primary"
              icon={<Send className="w-3.5 h-3.5" />}
              disabled={!valid || recipients === 0}
              onClick={() => setConfirming(true)}
            >
              {recipients == null
                ? "Send to customers"
                : `Send to ${recipients.toLocaleString()} customer${recipients === 1 ? "" : "s"}`}
            </Button>
          )
        ) : (
          <span className="text-[11.5px] text-text-faint">
            Sending needs Marketing approval — ask the CEO or a marketing manager.
          </span>
        )}
        {onDone && !confirming && (
          <Button size="sm" variant="ghost" onClick={onDone}>
            Not now
          </Button>
        )}
      </div>
      {recipients === 0 && (
        <p className="text-[11.5px] text-text-faint">
          No customers with an email address can receive this yet.
        </p>
      )}
    </div>
  );
}
