import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckCircle2, Clock, Loader2, Lock } from "lucide-react";
import { previewQuotePay, createQuotePayCheckout } from "@/lib/storefront";
import { usePageSlots, withSlots } from "@/lib/site-config";
import { formatCurrency } from "@/lib/money";
import { Section, ErrorState } from "@/components/parts";

/**
 * The quotation pay page. Every quote pay link the backend hands out
 * (brand-urls.js quotePayUrl → `${base}/quote/${token}`) points here: staff
 * "Copy pay link" on a quote, and the gateway's return after payment. The
 * API (`/api/public/quote/:token`) existed, but this page didn't, so every
 * quote link a customer was sent ended on a 404 (or on the staff sign-in
 * when the link fell back to the hub).
 *
 * A quote is paid IN FULL, in its own currency. There's no amount box (no
 * order exists yet, so there's no balance to part-pay). The webhook converts
 * the quote into an order on confirmation. The gateway returns the customer
 * here, so the page re-reads the quote: once it's converted it says "paid".
 */

export const Route = createFileRoute("/quote/$token")({
  component: QuotePayPage,
});

const DEFAULTS = {
  loading: "Loading your quote…",
  eyebrow: "Quotation",
  quotePrefix: "Quote ",
  totalLabel: "Total",
  validUntil: "Valid until {date}",
  termsLabel: "Payment terms",
  payCta: "Pay {amount}",
  paying: "Redirecting to secure payment…",
  payError: "Couldn't start payment — please try again.",
  secureNote: "Secured checkout · you're never charged twice on a retry.",
  paidHeading: "Paid — thank you",
  paidBody:
    "We've received payment for this quote and your order is being prepared. We'll be in touch with the next steps.",
  closedHeading: "This quote can no longer be paid online",
  closedBody:
    "It may have expired or been updated. Please reply to whoever sent it and ask for an updated quote or payment link.",
};

function useQuoteCopy() {
  return withSlots(DEFAULTS, usePageSlots("quote_pay"));
}

const ngn = (v: string | number | null | undefined) =>
  `₦${Number(v || 0).toLocaleString()}`;

function QuotePayPage() {
  const { token } = Route.useParams();
  const s = useQuoteCopy();
  const q = useQuery({
    queryKey: ["quote-pay", token],
    queryFn: () => previewQuotePay(token),
  });

  const pay = useMutation({
    mutationFn: () => createQuotePayCheckout(token),
    onSuccess: (res) => {
      window.location.href = res.checkout_url;
    },
  });

  if (q.isLoading)
    return (
      <Section>
        <p className="text-body text-muted-foreground">{s.loading}</p>
      </Section>
    );
  if (q.isError || !q.data)
    return (
      <Section>
        <ErrorState onRetry={() => q.refetch()} />
      </Section>
    );

  const data = q.data;
  // A USD quote is charged in dollars at the rate locked on the quote; show
  // that (the checkout charges the server's exact figure).
  const rate = Number(data.display_fx_rate) || 0;
  const usd = data.display_currency === "USD" && rate > 0;
  const total = usd
    ? formatCurrency(Math.round((Number(data.total_ngn) / rate) * 100) / 100, "USD")
    : ngn(data.total_ngn);
  const paid = !!data.converted_sales_order_id || data.status === "converted";

  return (
    <Section className="max-w-lg">
      <p className="text-caption">{s.eyebrow}</p>
      <h1 className="mt-2 text-h3 font-display">
        {s.quotePrefix}
        {data.quotation_number}
      </h1>

      {paid ? (
        <div className="mt-6 rounded-md border border-border bg-secondary/40 p-5 text-center">
          <CheckCircle2 className="mx-auto text-gold" size={40} />
          <p className="mt-3 text-body font-display text-lg">{s.paidHeading}</p>
          <p className="mt-1 text-body-sm text-muted-foreground">{s.paidBody}</p>
        </div>
      ) : !data.payable ? (
        <div className="mt-6 rounded-md border border-border bg-secondary/40 p-5 text-center">
          <Clock className="mx-auto text-muted-foreground" size={36} />
          <p className="mt-3 text-body font-display text-lg">{s.closedHeading}</p>
          <p className="mt-1 text-body-sm text-muted-foreground">{s.closedBody}</p>
        </div>
      ) : (
        <div className="mt-6 space-y-6">
          <dl className="rounded-md border border-border p-4 space-y-2 text-body-sm">
            <div className="flex justify-between text-body font-medium">
              <dt>{s.totalLabel}</dt>
              <dd className="font-mono tabular-nums">{total}</dd>
            </div>
            {data.valid_until && (
              <div className="flex justify-between">
                <dt className="text-muted-foreground">
                  {s.validUntil.replace(
                    "{date}",
                    new Date(data.valid_until).toLocaleDateString(),
                  )}
                </dt>
              </div>
            )}
            {data.payment_terms && (
              <div className="border-t border-border pt-2">
                <dt className="text-caption text-muted-foreground">
                  {s.termsLabel}
                </dt>
                <dd className="mt-0.5 whitespace-pre-line">
                  {data.payment_terms}
                </dd>
              </div>
            )}
          </dl>

          {pay.isError && (
            <p className="text-body-sm text-destructive">
              {(pay.error as { userMessage?: string })?.userMessage ||
                s.payError}
            </p>
          )}

          <button
            type="button"
            disabled={pay.isPending}
            onClick={() => pay.mutate()}
            className="flex w-full items-center justify-center gap-2 rounded-full bg-primary py-3.5 text-body text-primary-foreground disabled:opacity-50"
          >
            {pay.isPending ? (
              <>
                <Loader2 size={16} className="animate-spin" /> {s.paying}
              </>
            ) : (
              <>
                <Lock size={16} /> {s.payCta.replace("{amount}", total)}
              </>
            )}
          </button>

          <p className="text-center text-caption text-muted-foreground">
            {s.secureNote}
          </p>
        </div>
      )}
    </Section>
  );
}
