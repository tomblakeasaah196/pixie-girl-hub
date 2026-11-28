import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useBrand } from "@/lib/catalogue";

/**
 * Sales → Sale Events — how each site-wide sale (Catalogue → Temporary
 * discount) performed. Drives src/modules/sales/sale-events.*.
 *
 * Money follows the house rules: cash collected = captured/authorised
 * payments on the sale's orders; order value is never called revenue;
 * savings were recorded on each order when it was placed.
 */

export interface SaleEventHeadline {
  orders: number;
  units: number;
  cash_collected_ngn: number;
  order_value_ngn: number;
  average_order_ngn: number;
  savings_ngn: number;
}

export interface SaleEvent {
  discount_id: string;
  discount_type: "percentage" | "amount";
  value: number;
  status: "scheduled" | "active" | "ended" | "undone";
  version: number;
  period_start: string;
  period_end: string;
  started_at: string | null;
  ended_at: string | null;
  end_reason: "expired" | "manual" | null;
  bundle_mode: "none" | "same" | "own";
  bundle_discount_type: "percentage" | "amount" | null;
  bundle_value: number | null;
  items_on_sale: number;
  kept_edits: number;
  below_floor_count: number;
  /** null for a scheduled sale, or one cancelled before it started. */
  headline?: SaleEventHeadline | null;
  cash_vs_before_pct?: number | null;
}

export interface SaleEventReport {
  sale: SaleEvent;
  report: null | {
    window: { from: string; to: string; days: number };
    before_window: { from: string; to: string };
    headline: SaleEventHeadline;
    before: SaleEventHeadline;
    deltas: {
      cash_collected_pct: number | null;
      orders_pct: number | null;
      units_pct: number | null;
      average_order_pct: number | null;
    };
    series: {
      day: number;
      date: string;
      before_date: string | null;
      orders: number;
      cash_collected_ngn: number;
      order_value_ngn: number;
      before_orders: number;
      before_cash_collected_ngn: number;
    }[];
    top_products: {
      item_id: string;
      kind: "styled" | "product";
      name: string;
      units: number;
      value_ngn: number;
      savings_ngn: number;
    }[];
    top_bundles: {
      bundle_id: string;
      name: string | null;
      orders: number;
      units: number;
      value_ngn: number;
    }[];
  };
}

export function useSaleEvents() {
  const brand = useBrand();
  return useQuery<SaleEvent[]>({
    queryKey: ["sales", "sale-events", brand],
    queryFn: () => api.get<SaleEvent[]>("/sales/sale-events"),
    // A live sale's numbers move with every order.
    refetchInterval: 60_000,
  });
}

export function useSaleEventReport(id: string | null) {
  const brand = useBrand();
  return useQuery<SaleEventReport>({
    queryKey: ["sales", "sale-events", brand, id],
    queryFn: () => api.get<SaleEventReport>(`/sales/sale-events/${id}`),
    enabled: !!id,
    refetchInterval: 60_000,
  });
}
