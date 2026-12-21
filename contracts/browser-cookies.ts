export type BrowserCookieSameSite = 'unspecified' | 'no_restriction' | 'lax' | 'strict';

export interface BrowserCookieItem {
  id: string;
  name: string;
  domain: string;
  site: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  hostOnly: boolean;
  session: boolean;
  sameSite: BrowserCookieSameSite;
  /** Epoch milliseconds for persistent cookies; null for session cookies. */
  expiresAt: number | null;
}

export interface BrowserCookieSiteGroup {
  site: string;
  cookieCount: number;
  sessionCount: number;
  persistentCount: number;
  secureCount: number;
  cookies: BrowserCookieItem[];
}

export interface BrowserCookiesQuery {
  query?: string;
  activeUrl?: string;
}

export interface BrowserCookiesSnapshot {
  ok: true;
  totalCookies: number;
  totalSites: number;
  activeHost: string | null;
  sites: BrowserCookieSiteGroup[];
}

export interface BrowserCookieDeleteItemTarget {
  name: string;
  domain: string;
  path: string;
  secure?: boolean;
  hostOnly?: boolean;
}

export interface BrowserCookieDeleteRequest {
  site: string;
  cookie?: BrowserCookieDeleteItemTarget;
}

export interface BrowserCookiesDeleteResult {
  ok: true;
  removedCount: number;
  snapshot: BrowserCookiesSnapshot;
}

/**
 * Normalize a cookie domain into a canonical site group key without leading or
 * trailing dots (for example `.Example.com` and `example.com` both become
 * `example.com`; `[::1]` becomes `::1`).
 */
export function normalizeCookieSite(domain: string | undefined | null): string {
  const raw = String(domain ?? '').trim().toLowerCase();
  if (!raw) return '';
  const unwrapped = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  return unwrapped.replace(/^\.+/u, '').replace(/\.+$/u, '');
}

/**
 * Extract the normalized hostname from an HTTP(S) page URL so the browser
 * toolbar can scope cookie inspection to the currently loaded site.
 */
export function extractHttpHost(url: string | undefined | null): string | null {
  const value = String(url ?? '').trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = normalizeCookieSite(parsed.hostname);
    return host || null;
  } catch {
    return null;
  }
}

export function summarizeCookieSiteGroup(site: string, cookies: BrowserCookieItem[]): BrowserCookieSiteGroup {
  let sessionCount = 0;
  let secureCount = 0;
  for (const cookie of cookies) {
    if (cookie.session) sessionCount += 1;
    if (cookie.secure) secureCount += 1;
  }
  return {
    site,
    cookieCount: cookies.length,
    sessionCount,
    persistentCount: cookies.length - sessionCount,
    secureCount,
    cookies,
  };
}

/**
 * Filter site groups to cookies that apply to a specific page hostname:
 * exact-site cookies plus ancestor domain cookies (`!hostOnly`).
 */
export function filterCookiesForActiveHost(
  sites: readonly BrowserCookieSiteGroup[],
  activeHost: string | null | undefined,
): BrowserCookieSiteGroup[] {
  const host = normalizeCookieSite(activeHost);
  if (!host) return [...sites];
  const matched: BrowserCookieSiteGroup[] = [];
  for (const group of sites) {
    if (group.site === host) {
      matched.push(group);
      continue;
    }
    if (host.endsWith(`.${group.site}`)) {
      const applicable = group.cookies.filter(cookie => !cookie.hostOnly);
      if (applicable.length > 0) matched.push(summarizeCookieSiteGroup(group.site, applicable));
    }
  }
  return matched.sort((left, right) => {
    if (left.site === host && right.site !== host) return -1;
    if (right.site === host && left.site !== host) return 1;
    return left.site.localeCompare(right.site);
  });
}

/**
 * Filter site groups by a user search query against site domain, raw cookie
 * domain, cookie name, or cookie path.
 */
export function filterCookieSitesByQuery(
  sites: readonly BrowserCookieSiteGroup[],
  query: string | undefined | null,
): BrowserCookieSiteGroup[] {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [...sites];
  const out: BrowserCookieSiteGroup[] = [];
  for (const group of sites) {
    if (group.site.includes(needle)) {
      out.push(group);
      continue;
    }
    const matchingCookies = group.cookies.filter(cookie =>
      cookie.name.toLowerCase().includes(needle)
      || cookie.domain.toLowerCase().includes(needle)
      || cookie.path.toLowerCase().includes(needle),
    );
    if (matchingCookies.length > 0) {
      out.push(summarizeCookieSiteGroup(group.site, matchingCookies));
    }
  }
  return out;
}
