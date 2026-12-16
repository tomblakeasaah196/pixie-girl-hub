import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  clearSessionLock,
  getAccessToken,
  refreshAccessToken,
  setAccessToken,
} from "@/lib/api";
import {
  logout as apiLogout,
  fetchMyPermissions,
  type AuthUser,
} from "@/lib/auth-api";
import { useBusinessStore } from "@/stores/business";

/**
 * Auth/session (canon §5).
 *
 *  - The access token lives in memory only (lib/api.ts) — NEVER persisted.
 *  - The refresh token is an httpOnly cookie owned by the backend.
 *  - We DO persist a lightweight, non-sensitive user PROFILE so a reload
 *    can show the shell instantly while `bootstrap()` silently exchanges
 *    the refresh cookie for a fresh access token. If that exchange fails,
 *    the profile is dropped and the guard routes to /login.
 */
export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  /** Resolved permission keys "module:action" — drives permission-aware UI. */
  permissions: string[];
  /**
   * `${module}:${action}` → 'all' | 'team' | 'own'. The MOST PERMISSIVE scope
   * the user holds across their roles (mirrors the middleware's rule so the
   * UI and API agree). Absent key ⇒ no grant ⇒ treat as no access.
   * CEOs get an empty map because they short-circuit on the `*` permission.
   */
  permissionScopes: Record<string, "all" | "team" | "own">;
  permittedBusinesses: string[]; // "*" = all
  // Raw backend fields (kept for entity-selection + brand scoping).
  isCeo: boolean;
  availableBusinesses: string[];
  defaultBusinessKey: string | null;
  /** True when the user holds the factory_manager role — triggers Chinese UI default. */
  isFactoryManager: boolean;
  avatarUrl?: string | null;
  /** Whether the account has completed one-time email verification. */
  emailVerified: boolean;
}

type SessionStatus = "unknown" | "authed" | "anon";

interface AuthState {
  user: User | null;
  status: SessionStatus;
  /**
   * True once `loadPermissions()` has resolved (or short-circuited for a CEO)
   * this session. Route/nav gating waits for this so it never flashes a
   * "denied" screen in the window between login and grants arriving.
   */
  permissionsLoaded: boolean;
  /**
   * True when the last `loadPermissions()` FAILED and left a non-CEO with no
   * grants at all. The route guard then shows "couldn't load — retry", never
   * "No access": an empty list we failed to fetch is not a denial.
   */
  permissionsError: boolean;
  setSession: (u: AuthUser) => void;
  signOut: () => Promise<void>;
  /** Restore a session on app boot using the refresh cookie. Idempotent. */
  bootstrap: () => Promise<void>;
  /** Fetch resolved permission grants from /auth/me/permissions and store them. */
  loadPermissions: () => Promise<void>;
  can: (module: string, action: string) => boolean;
  /**
   * Most permissive record scope the user holds for module × action, or
   * `null` if they hold no grant at all. CEO returns 'all'. Use this to
   * gate ops-only surfaces ("everyone else's data") — a scope of 'own'
   * means the user only sees their own rows and Ops tabs should hide.
   */
  scopeFor: (module: string, action: string) => "all" | "team" | "own" | null;
  patchUser: (
    partial: Partial<Pick<User, "name" | "email" | "avatarUrl">>,
  ) => void;
  /** Flip the account to verified after a successful email activation. */
  markEmailVerified: () => void;
}

/** Turn a raw role key like "chief_stylist" into "Chief Stylist". */
function humanizeRole(name: string): string {
  return name
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Map the backend AuthUser onto the shell's User shape. */
export function toUser(u: AuthUser): User {
  const roleNames = u.role_names ?? [];
  return {
    id: u.user_id,
    // The header chip is the user's OWN view, so it prefers their personal
    // alias. Everywhere the user is shown to others reads the canonical name
    // of record (display_name), which self-service editing never changes.
    name: u.preferred_name || u.display_name || u.email.split("@")[0],
    email: u.email,
    // Prefer the most specific identity we have: CEO / Factory Manager keep
    // their well-known labels; otherwise show a named RBAC role, then fall
    // back to the HR job title (e.g. "Chief Stylist") so staff aren't all
    // flattened to "Team Member". Only accounts with neither land there.
    role: u.is_ceo
      ? "CEO · Owner"
      : roleNames.includes("factory_manager")
        ? "Factory Manager"
        : roleNames.length > 0
          ? humanizeRole(roleNames[0])
          : u.job_title && u.job_title.trim()
            ? u.job_title.trim()
            : "Team Member",
    // Until the permissions module lands, a CEO/super-admin gets "*"
    // (full access); everyone else relies on server-side enforcement.
    permissions: u.is_ceo ? ["*"] : [],
    permissionScopes: {},
    permittedBusinesses: u.is_ceo ? ["*"] : u.available_businesses,
    isCeo: u.is_ceo,
    availableBusinesses: u.available_businesses,
    defaultBusinessKey: u.default_business_key,
    isFactoryManager: roleNames.includes("factory_manager"),
    avatarUrl: u.avatar_url ?? null,
    emailVerified: !!u.email_verified,
  };
}

/**
 * The business to put a non-CEO in when `activeKey` is one they may not work
 * in — their home business if they hold it, else their first — or null when
 * `activeKey` is fine. CEOs (every business) and profiles with no business
 * list (nothing to check against) are never moved. Mirrors the API's
 * brand-context rule, which refuses every call under a business the user
 * isn't granted.
 */
export function correctedBusinessKey(
  user: Pick<User, "isCeo" | "availableBusinesses" | "defaultBusinessKey">,
  activeKey: string | null | undefined,
): string | null {
  if (user.isCeo) return null;
  const allowed = user.availableBusinesses ?? [];
  if (allowed.length === 0) return null;
  if (activeKey && allowed.includes(activeKey)) return null;
  return user.defaultBusinessKey && allowed.includes(user.defaultBusinessKey)
    ? user.defaultBusinessKey
    : allowed[0];
}

/**
 * The business to open right after a sign-in. Everyone starts in their home
 * business — but only if they may work there (a home business they hold no
 * grant for used to strand them on refused calls), else their first granted
 * one. CEOs have no grants list (they see every business), so they fall back
 * to whatever is already active rather than leaving X-Brand-Context unset.
 */
export function signInBusinessKey(
  user: Pick<User, "isCeo" | "availableBusinesses" | "defaultBusinessKey">,
  activeKey: string | null | undefined,
): string | null {
  const allowed = user.availableBusinesses ?? [];
  if (user.isCeo || allowed.length === 0) {
    return user.defaultBusinessKey ?? allowed[0] ?? activeKey ?? null;
  }
  return user.defaultBusinessKey && allowed.includes(user.defaultBusinessKey)
    ? user.defaultBusinessKey
    : allowed[0];
}

let bootstrapPromise: Promise<void> | null = null;

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      status: "unknown",
      permissionsLoaded: false,
      permissionsError: false,
      setSession: (u) => {
        const user = toUser(u);
        // The fresh profile carries no grants yet (toUser leaves them empty
        // until loadPermissions resolves). Mark them unresolved, or the route
        // guard reads "loaded + empty" and shows "No access" on every module.
        set({
          user,
          status: "authed",
          permissionsLoaded: false,
          permissionsError: false,
        });
        // A fresh password/PIN check just succeeded — any prior lock
        // (refresh-cookie-only revival is disabled while it's set) is over.
        clearSessionLock();

        // Ensure the business context is set immediately after login
        // so X-Brand-Context is present on the very first API call — and
        // that it is a business this user may work in (see signInBusinessKey).
        const { activeKey, setActive } = useBusinessStore.getState();
        const defaultKey = signInBusinessKey(user, activeKey);
        if (defaultKey) {
          setActive(defaultKey);
        }

        // Fire-and-forget: load real permission grants after login.
        get()
          .loadPermissions()
          .catch(() => {
            /* non-fatal */
          });
      },
      signOut: async () => {
        await apiLogout();
        clearSessionLock();
        set({
          user: null,
          status: "anon",
          permissionsLoaded: false,
          permissionsError: false,
        });
      },
      loadPermissions: async () => {
        const user = get().user;
        if (!user) return;
        // CEO already has ["*"] — no need to fetch; grants are "resolved".
        if (user.isCeo) {
          set({ permissionsLoaded: true, permissionsError: false });
          return;
        }
        // A device can hold a business this user may not work in (an older
        // build's switcher offered every business to everyone; a shared
        // phone keeps the last person's). Under it EVERY call — this one
        // included — is refused with BRAND_ACCESS_DENIED, so move back to a
        // business they can use before asking for anything.
        const { activeKey, setActive } = useBusinessStore.getState();
        const corrected = correctedBusinessKey(user, activeKey);
        if (corrected) setActive(corrected);
        try {
          const grants = await fetchMyPermissions();
          // CEO synthetic grant from backend: [{module:"*",action:"*"}]
          const isSuperGrant = grants.some((g) => g.module === "*");
          const permissions = isSuperGrant
            ? ["*"]
            : grants.map((g) => `${g.module}:${g.action}`);
          // Fold same-key grants down to the MOST permissive scope the user
          // holds (mirrors the backend rbac middleware's rule); the UI reads
          // scope via `scopeFor(module, action)`.
          const scoreScope = (s: string) =>
            s === "all" ? 3 : s === "team" ? 2 : s === "own" ? 1 : 0;
          const permissionScopes: Record<string, "all" | "team" | "own"> = {};
          if (!isSuperGrant) {
            for (const g of grants) {
              const key = `${g.module}:${g.action}`;
              const nextScope = (g.record_scope || "own") as
                | "all"
                | "team"
                | "own";
              const cur = permissionScopes[key];
              if (!cur || scoreScope(nextScope) > scoreScope(cur))
                permissionScopes[key] = nextScope;
            }
          }
          // Re-read: a sign-in may have replaced the profile while we waited.
          const latest = get().user;
          if (!latest || latest.id !== user.id) return;
          set({
            user: { ...latest, permissions, permissionScopes },
            permissionsLoaded: true,
            permissionsError: false,
          });
        } catch {
          // Keep whatever permissions the user already has and mark resolved
          // so the UI stops waiting (nav/guard fall back to the grants in
          // hand; the API still enforces every call). If that leaves them
          // with NO grants, the failure is ours, not theirs: flag it so the
          // guard offers a retry instead of a misleading "No access".
          const latest = get().user;
          set({
            permissionsLoaded: true,
            permissionsError:
              !!latest && !latest.isCeo && latest.permissions.length === 0,
          });
        }
      },
      bootstrap: async () => {
        if (bootstrapPromise) return bootstrapPromise;
        bootstrapPromise = (async () => {
          // Already hold a live access token (e.g. just logged in).
          if (getAccessToken()) {
            set({ status: "authed" });
            return;
          }
          // A persisted profile means we were signed in — try to revive
          // the session from the refresh cookie.
          if (get().user) {
            const ok = await refreshAccessToken();
            if (ok) {
              set({ status: "authed" });
              // Reload permissions after session revival.
              get()
                .loadPermissions()
                .catch(() => {
                  /* non-fatal */
                });
              return;
            }
            setAccessToken(null);
            set({ user: null, status: "anon" });
            return;
          }
          set({ status: "anon" });
        })();
        try {
          await bootstrapPromise;
        } finally {
          bootstrapPromise = null;
        }
      },
      can: (module, action) => {
        const p = get().user?.permissions ?? [];
        return (
          p.includes("*") ||
          p.includes(`${module}:*`) ||
          p.includes(`${module}:${action}`)
        );
      },
      scopeFor: (module, action) => {
        const u = get().user;
        if (!u) return null;
        if (u.isCeo || u.permissions.includes("*")) return "all";
        return u.permissionScopes[`${module}:${action}`] ?? null;
      },
      patchUser: (partial) => {
        const u = get().user;
        if (u) set({ user: { ...u, ...partial } });
      },
      markEmailVerified: () => {
        const u = get().user;
        if (u && !u.emailVerified) set({ user: { ...u, emailVerified: true } });
      },
    }),
    {
      name: "pgh-auth",
      // Persist ONLY the non-sensitive profile — never the token/status.
      partialize: (s) => ({ user: s.user }),
    },
  ),
);
