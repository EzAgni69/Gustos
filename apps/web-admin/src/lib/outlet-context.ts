const OUTLET_ID_KEY = "gusto_selected_outlet_id";

/**
 * Reads the persisted outlet ID from localStorage.
 * Returns null during SSR (when window is not defined).
 */
export function getPersistedOutletId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  return localStorage.getItem(OUTLET_ID_KEY);
}

/**
 * Writes the given outlet ID to localStorage.
 * No-ops during SSR (when window is not defined).
 */
export function setPersistedOutletId(id: string): void {
  if (typeof window === "undefined") {
    return;
  }
  localStorage.setItem(OUTLET_ID_KEY, id);
}

/** The page to open after signing in. Only our own pages: a link must not send people to another site. */
export function pageAfterLogin(search: string): string {
  const next = new URLSearchParams(search).get("next") ?? "";
  return /^\/(?![/\\])/.test(next) && !next.startsWith("/login") ? next : "/";
}

/** Keeps the login for a day. "Secure" only over https: a browser drops such a cookie on a plain http address. */
export function startSession(token: string): void {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `gusto_token=${token}; path=/; max-age=86400; SameSite=Strict${secure}`;
}

let leaving = false;

/**
 * Signs out in this browser. The remembered branch goes too: the next person may work elsewhere.
 * `expired`: the login ran out, so signing in again leads back to the same page.
 */
export function endSession({ expired = false }: { expired?: boolean } = {}): void {
  if (typeof window === "undefined" || leaving) return; // every open request gets the same refusal
  document.cookie = "gusto_token=; path=/; expires=Thu, 01 Jan 1970 00:00:01 GMT;";
  localStorage.removeItem(OUTLET_ID_KEY);
  if (window.location.pathname.startsWith("/login")) return;
  leaving = true;
  const { pathname, search } = window.location;
  const back = pathname + search;
  window.location.href = expired && back !== "/" ? `/login?next=${encodeURIComponent(back)}` : "/login";
}
