import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@/stores/auth";
import { useBusinessStore, useBusinesses, type Business } from "@/stores/business";
import { toast } from "@/stores/toast";
import { brandOf, isAppLink, withoutBrand } from "@/lib/brand-link";

type User = ReturnType<typeof useAuthStore.getState>["user"];

/**
 * May this user work in this business? It must be a real business, and the
 * user its CEO or one of its people — the same rule the API's brand-context
 * middleware applies, so a link can never switch someone into a 403.
 */
export function canUseBusiness(
  key: string,
  user: User,
  businesses: Business[],
): boolean {
  if (!user || !businesses.some((b) => b.key === key)) return false;
  return user.isCeo || (user.availableBusinesses ?? []).includes(key);
}

/**
 * Switch the active business — when allowed — and refetch everything under
 * it (every query key carries the business). Returns true when it switched.
 * Silent: the caller decides whether to tell the user.
 */
export function useSwitchBusiness() {
  const qc = useQueryClient();
  const businesses = useBusinesses();
  return useCallback(
    (key: string | null | undefined): boolean => {
      if (!key) return false;
      const { activeKey, setActive } = useBusinessStore.getState();
      if (key === activeKey) return false;
      if (!canUseBusiness(key, useAuthStore.getState().user, businesses)) return false;
      setActive(key);
      qc.invalidateQueries();
      return true;
    },
    [qc, businesses],
  );
}

/**
 * Open a notification's link under the business it belongs to.
 *
 * The business is switched BEFORE navigating, so the page's first fetch goes
 * out under the right X-Brand-Context and never flashes an error or an empty
 * state. `business` is the notification's own column; a link that carries
 * `?brand=` (a push, a pasted link) names it too. The tag is stripped before
 * navigating — it is an instruction, not page state.
 */
export function useOpenBusinessLink() {
  const navigate = useNavigate();
  const switchBusiness = useSwitchBusiness();
  const businesses = useBusinesses();
  return useCallback(
    (url: string | null | undefined, business?: string | null) => {
      const target = isAppLink(url) ? url : "/notifications";
      const key = business || brandOf(target);
      if (key && key !== useBusinessStore.getState().activeKey) {
        const name = businesses.find((b) => b.key === key)?.name ?? key;
        if (switchBusiness(key)) {
          toast.info(`Switched to ${name}`);
        } else if (!businesses.some((b) => b.key === key)) {
          // Unknown business on the link — open it under the current one.
        } else {
          toast.info(`This is for ${name}, which you can't open.`);
          navigate("/notifications");
          return;
        }
      }
      navigate(withoutBrand(target));
    },
    [navigate, switchBusiness, businesses],
  );
}
