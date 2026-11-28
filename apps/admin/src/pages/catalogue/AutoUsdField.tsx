import { NumberField } from "@/components/ui/controls";
import { useUsdPricing } from "@/lib/catalogue";
import { useAutoUsd, usdFromNgn } from "@/lib/auto-usd";

/**
 * Dollar prices follow the Naira price (owner, Nov 2026 — migration 000401):
 * the server sets every $ price to ₦ ÷ the approved rate the moment the ₦
 * price is saved, so the $ box is no longer typed. It shows what the server
 * will store, read-only. Until a rate is approved (Catalogue → Config → USD
 * pricing) the box stays editable, exactly as before.
 *
 * Care & Accessories screens keep their own editable $ boxes — those prices
 * are separately authored and the server leaves them alone.
 */

export function AutoUsdField({
  ngn,
  value,
  onChange,
  placeholder,
  className,
  disabled = false,
  compact = false,
  suffix = "$",
}: {
  /** The ₦ price this $ follows (the form's current, unsaved value). */
  ngn: string | number | null | undefined;
  /** The typed $ value — used only while no rate is approved. */
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  className?: string;
  /** Locks the typed box (no rate yet) — e.g. the user can't edit prices. */
  disabled?: boolean;
  /** Table cells: no caption under the box (the tooltip still explains). */
  compact?: boolean;
  suffix?: string;
}) {
  const pricing = useUsdPricing();
  const auto = useAutoUsd();

  if (!auto) {
    return (
      <NumberField
        value={value}
        onChange={onChange}
        suffix={suffix}
        placeholder={placeholder}
        className={className}
        disabled={disabled || pricing.isLoading}
      />
    );
  }

  const usd = usdFromNgn(ngn, auto.rate, auto.rounding);
  const shown =
    usd === null ? "" : auto.rounding === "whole" ? String(usd) : usd.toFixed(2);
  const why = `Automatic: the Naira price ÷ ₦${auto.rate.toLocaleString()}/$1. Change the Naira price to change it.`;
  return (
    <div title={why}>
      <NumberField
        value={shown}
        onChange={() => {}}
        suffix={suffix}
        placeholder={placeholder ?? "auto"}
        className={className}
        disabled
      />
      {!compact && (
        <p className="mt-1 text-[10.5px] text-text-faint">
          auto · ₦ ÷ {auto.rate.toLocaleString()}
        </p>
      )}
    </div>
  );
}
