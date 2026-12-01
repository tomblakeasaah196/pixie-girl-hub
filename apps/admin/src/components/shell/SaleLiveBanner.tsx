import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Percent } from "lucide-react";
import { api } from "@/lib/api";
import { useAuthStore } from "@/stores/auth";
import { useBusinessStore } from "@/stores/business";
import { formatDateTime, money } from "@/lib/format";

/**
 * Hub-wide staff banner while a site-wide sale (Catalogue → Temporary
 * discount) is live: what is off, until when, and how bundles are treated —
 * so everyone at the till, on WhatsApp or on a call quotes the sale price.
 * Readable by any signed-in staff member; renders nothing when no sale runs.
 */
interface LiveSale {
  discount_type: "percentage" | "amount";
  value: number;
  ends_at: string;
  bundle_mode: "none" | "same" | "own";
  bundle_discount_type: "percentage" | "amount" | null;
  bundle_value: number | null;
  service_mode?: "none" | "same" | "own";
  service_discount_type?: "percentage" | "amount" | null;
  service_value?: number | null;
}

const off = (type: "percentage" | "amount", value: number) =>
  type === "percentage" ? `${value}% off` : `${money(value)} off`;

export function SaleLiveBanner() {
  const status = useAuthStore((s) => s.status);
  const can = useAuthStore((s) => s.can);
  const brand = useBusinessStore((s) => s.activeKey);
  const { data } = useQuery({
    queryKey: ["catalogue", "temporary-discount", brand, "live"],
    queryFn: () => api.get<LiveSale | null>("/catalogue/temporary-discount/live"),
    enabled: status === "authed",
    refetchInterval: 60_000,
    staleTime: 30_000,
    retry: false,
  });
  if (status !== "authed" || !data) return null;
  if (new Date(data.ends_at).getTime() <= Date.now()) return null;

  const bundles =
    data.bundle_mode === "same"
      ? `bundles ${off(data.discount_type, data.value)} each`
      : data.bundle_mode === "own" && data.bundle_discount_type && data.bundle_value
        ? `bundles ${off(data.bundle_discount_type, data.bundle_value)} each`
        : "bundles at their usual price";
  const services =
    data.service_mode === "same"
      ? `services ${off(data.discount_type, data.value)}`
      : data.service_mode === "own" && data.service_discount_type && data.service_value
        ? `services ${off(data.service_discount_type, data.service_value)}`
        : "services at their usual price";
  const onServices = data.service_mode === "same" || data.service_mode === "own";

  return (
    <div className="mx-auto w-full max-w-[var(--content-max)] px-[34px] max-md:px-4 pt-3">
      <div
        role="status"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-accent/30 bg-accent/10 px-4 py-2.5"
      >
        <Percent className="w-4 h-4 text-accent-glow shrink-0" />
        <p className="text-[12.5px] text-text-muted flex-1 min-w-0">
          <span className="font-semibold text-text-primary">
            Sale live: {off(data.discount_type, data.value)}{" "}
            {onServices ? "everything" : "all products"}
          </span>{" "}
          (website + POS, ₦ and $) · {bundles} · {services} · ends {formatDateTime(data.ends_at)}
        </p>
        {can("sales", "view") && (
          <Link
            to={`/sales?tab=sale-events`}
            className="shrink-0 text-[12px] font-semibold text-accent-glow hover:underline"
          >
            See results
          </Link>
        )}
      </div>
    </div>
  );
}
