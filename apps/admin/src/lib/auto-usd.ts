import { useUsdPricing, type UsdRounding } from "@/lib/catalogue";

/**
 * Dollar prices follow the Naira price (owner, Nov 2026 — migration 000401):
 * the server sets every $ price to ₦ ÷ the approved rate under its rounding
 * the moment the ₦ price is saved. These mirror it for the admin's read-only
 * $ boxes (AutoUsdField); the server's figure is always the one stored.
 */

/** ₦ → $ the way the server does it (shared.usd_round / the rate tool). */
export function usdFromNgn(
  ngn: string | number | null | undefined,
  rate: number,
  rounding: UsdRounding,
): number | null {
  if (ngn === null || ngn === undefined || String(ngn).trim() === "") return null;
  const n = Number(ngn);
  if (!Number.isFinite(n) || !(rate > 0)) return null;
  if (n === 0) return 0; // ₦0 is $0 under every rounding
  if (rounding === "whole") return Math.round(n / rate);
  if (rounding === "ninety_nine") return Math.floor(n / rate) + 0.99;
  // Integer kobo ÷ rate → nearest cent (avoids 0.1 + 0.2 style drift).
  return Math.round(Math.round(n * 100) / rate) / 100;
}

/** The approved rate + rounding, or null when $ prices are still typed. */
export function useAutoUsd(): { rate: number; rounding: UsdRounding } | null {
  const q = useUsdPricing();
  const rate = Number(q.data?.config?.usd_fx_rate);
  if (!q.data || !(rate > 0)) return null;
  return { rate, rounding: q.data.config?.usd_rounding ?? "exact" };
}
