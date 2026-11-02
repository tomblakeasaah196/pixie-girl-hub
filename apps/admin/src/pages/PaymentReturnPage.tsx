import { CheckCircle2 } from "lucide-react";

/**
 * Where a buyer lands when a payment gateway (or the public order form) sends
 * them back to the HUB rather than to the shop:
 *
 *   /pay/callback?ref=…        a checkout minted with no pay page to return
 *                              to (payment-link.service openCheckout's last
 *                              resort; older links already in the wild)
 *   /checkout/thank-you?ref=…  the order form at /o/<slug> when it was served
 *                              from the hub (it returns to its own host)
 *
 * Neither path existed in this app, so a customer who had JUST PAID was shown
 * the staff sign-in page. Public by design. The payment itself is confirmed
 * by the gateway's webhook, never by this page, so it doesn't claim success.
 * It explains what happens next, whether they paid or backed out.
 */
export function PaymentReturnPage() {
  return (
    <div className="h-[100dvh] overflow-y-auto overscroll-contain bg-bg text-text-primary px-4 py-10">
      <div className="max-w-[460px] mx-auto">
        <div className="glass rounded-2xl p-5 sm:p-6 space-y-4">
          <span className="grid place-items-center w-11 h-11 rounded-xl bg-success/10 text-success">
            <CheckCircle2 className="w-5 h-5" />
          </span>
          <h1 className="font-display text-[22px] leading-tight">
            Thank you
          </h1>
          <p className="text-[13px] text-text-muted leading-relaxed">
            If your payment went through, we&apos;ll send you a confirmation
            shortly. There&apos;s nothing else you need to do, and you
            don&apos;t need an account.
          </p>
          <p className="text-[13px] text-text-muted leading-relaxed">
            If you left the checkout before paying, open the payment link you
            were sent and try again. You can safely close this page.
          </p>
        </div>
      </div>
    </div>
  );
}
