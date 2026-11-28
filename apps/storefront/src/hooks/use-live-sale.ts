import { useQuery } from "@tanstack/react-query";
import { getLiveSale, type LiveSale } from "@/lib/storefront";

/**
 * The live site-wide sale (Catalogue → Temporary discount): drives the sale
 * banner + countdown and the "−₦20,000" / "−10%" card badges. Re-checked every
 * minute so a sale that starts or ends while the page is open shows up (the
 * Hub flips prices on the minute). Never throws into the page: an API hiccup
 * simply means no banner.
 */
export function useLiveSale(): LiveSale | null {
  const q = useQuery({
    queryKey: ["live-sale"],
    queryFn: () => getLiveSale(),
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: 1,
  });
  return q.data ?? null;
}
