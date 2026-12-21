import type { Cookie, CookiesGetFilter } from 'electron';
import {
  extractHttpHost,
  filterCookieSitesByQuery,
  normalizeCookieSite,
  summarizeCookieSiteGroup,
  type BrowserCookieDeleteItemTarget,
  type BrowserCookieDeleteRequest,
  type BrowserCookieItem,
  type BrowserCookieSameSite,
  type BrowserCookiesDeleteResult,
  type BrowserCookiesQuery,
  type BrowserCookiesSnapshot,
  type BrowserCookieSiteGroup,
} from '../../contracts/browser-cookies';
import { BrowserError, object, string, type BrowserObject } from './types';

export interface BrowserCookieBackend {
  get(filter: CookiesGetFilter): Promise<Cookie[]>;
  remove(url: string, name: string): Promise<void>;
  flushStore(): Promise<void>;
}

const MAX_DOMAIN_LENGTH = 512;
const MAX_COOKIE_NAME_LENGTH = 512;
const MAX_COOKIE_PATH_LENGTH = 1024;
const MAX_QUERY_LENGTH = 512;
const VALID_SAME_SITE = new Set<BrowserCookieSameSite>(['unspecified', 'no_restriction', 'lax', 'strict']);

export function normalizeCookiePath(path: string | undefined | null): string {
  const raw = typeof path === 'string' ? path.trim() : '';
  if (!raw) return '/';
  const prefixed = raw.startsWith('/') ? raw : `/${raw}`;
  return prefixed.length > MAX_COOKIE_PATH_LENGTH ? prefixed.slice(0, MAX_COOKIE_PATH_LENGTH) : prefixed;
}

export function normalizeCookieUrlHost(domain: string | undefined | null): string {
  const site = normalizeCookieSite(domain);
  if (!site) return '';
  return site.includes(':') ? `[${site}]` : site;
}

/**
 * Construct a valid HTTP or HTTPS URL for Electron's `session.cookies.remove(url, name)`.
 * Leading dots on domain cookies are stripped before building the origin, `secure`
 * selects `https://` vs `http://`, and `pathname` assignment preserves literal `?` or `#`
 * bytes inside an unusual cookie path rather than truncating the path at a query delimiter.
 */
export function buildCookieRemovalUrl(cookie: {
  domain?: string | null;
  path?: string | null;
  secure?: boolean | null;
}): string {
  const urlHost = normalizeCookieUrlHost(cookie.domain);
  if (!urlHost || urlHost.length > MAX_DOMAIN_LENGTH) {
    throw new BrowserError('invalid_request', 'Cookie domain is invalid.');
  }
  const scheme = cookie.secure === true ? 'https' : 'http';
  const normalizedPath = normalizeCookiePath(cookie.path);
  let parsed: URL;
  try {
    parsed = new URL(`${scheme}://${urlHost}/`);
    parsed.pathname = normalizedPath;
  } catch {
    throw new BrowserError('invalid_request', 'Cookie domain or path cannot form a valid URL.');
  }
  return parsed.toString();
}

function normalizeSameSite(value: unknown): BrowserCookieSameSite {
  return typeof value === 'string' && VALID_SAME_SITE.has(value as BrowserCookieSameSite)
    ? (value as BrowserCookieSameSite)
    : 'unspecified';
}

function cookieIdentityKey(cookie: {
  site: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  name: string;
  secure: boolean;
}): string {
  return JSON.stringify([cookie.site, cookie.domain, cookie.hostOnly, cookie.path, cookie.name, cookie.secure]);
}

/**
 * Project an Electron cookie into read-only metadata.
 * Raw cookie `value` is deliberately excluded and never copied, logged, or serialized.
 */
export function sanitizeCookieItem(raw: Cookie): BrowserCookieItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.slice(0, MAX_COOKIE_NAME_LENGTH) : '';
  const rawDomain = typeof raw.domain === 'string' ? raw.domain.trim().toLowerCase().slice(0, MAX_DOMAIN_LENGTH) : '';
  const site = normalizeCookieSite(rawDomain);
  if (!site || !name) return null;
  const path = normalizeCookiePath(raw.path);
  const secure = raw.secure === true;
  const httpOnly = raw.httpOnly === true;
  const hostOnly = raw.hostOnly === true || (!rawDomain.startsWith('.') && raw.hostOnly !== false);
  const hasExpiry = typeof raw.expirationDate === 'number' && Number.isFinite(raw.expirationDate) && raw.expirationDate > 0;
  const session = raw.session === true || !hasExpiry;
  const expiresAt = session ? null : Math.round(raw.expirationDate! * 1000);
  const domain = rawDomain || site;
  return {
    id: cookieIdentityKey({ site, domain, hostOnly, path, name, secure }),
    name,
    domain,
    site,
    path,
    secure,
    httpOnly,
    hostOnly,
    session,
    sameSite: normalizeSameSite(raw.sameSite),
    expiresAt,
  };
}

export function parseBrowserCookiesQuery(fields: BrowserObject = {}): BrowserCookiesQuery {
  if (fields.query !== undefined && typeof fields.query !== 'string') {
    throw new BrowserError('invalid_request', 'query must be a string.');
  }
  if (fields.activeUrl !== undefined && fields.activeUrl !== null && typeof fields.activeUrl !== 'string') {
    throw new BrowserError('invalid_request', 'activeUrl must be a string.');
  }
  const query = typeof fields.query === 'string' ? fields.query.trim() : '';
  if (query.length > MAX_QUERY_LENGTH) {
    throw new BrowserError('invalid_request', 'Cookie search query is too long.');
  }
  const activeUrl = typeof fields.activeUrl === 'string' ? fields.activeUrl.trim().slice(0, 4096) : undefined;
  return {
    ...(query ? { query } : {}),
    ...(activeUrl ? { activeUrl } : {}),
  };
}

export function parseBrowserCookieDeleteRequest(fields: BrowserObject = {}): BrowserCookieDeleteRequest {
  const rawSite = string(fields.site, 'site');
  const site = normalizeCookieSite(rawSite);
  if (!site || site.length > MAX_DOMAIN_LENGTH) {
    throw new BrowserError('invalid_request', 'A valid cookie site is required.');
  }
  if (fields.cookie === undefined || fields.cookie === null) {
    return { site };
  }
  const cookieObj = object(fields.cookie);
  const name = string(cookieObj.name, 'cookie.name');
  if (name.length > MAX_COOKIE_NAME_LENGTH) {
    throw new BrowserError('invalid_request', 'cookie.name is too long.');
  }
  const domain = string(cookieObj.domain, 'cookie.domain').trim().toLowerCase();
  if (!domain || domain.length > MAX_DOMAIN_LENGTH || normalizeCookieSite(domain) !== site) {
    throw new BrowserError('invalid_request', 'cookie.domain must belong to the requested site.');
  }
  const path = cookieObj.path === undefined ? '/' : normalizeCookiePath(string(cookieObj.path, 'cookie.path'));
  if (cookieObj.secure !== undefined && typeof cookieObj.secure !== 'boolean') {
    throw new BrowserError('invalid_request', 'cookie.secure must be a boolean.');
  }
  if (cookieObj.hostOnly !== undefined && typeof cookieObj.hostOnly !== 'boolean') {
    throw new BrowserError('invalid_request', 'cookie.hostOnly must be a boolean.');
  }
  const cookie: BrowserCookieDeleteItemTarget = {
    name,
    domain,
    path,
    ...(typeof cookieObj.secure === 'boolean' ? { secure: cookieObj.secure } : {}),
    ...(typeof cookieObj.hostOnly === 'boolean' ? { hostOnly: cookieObj.hostOnly } : {}),
  };
  return { site, cookie };
}

export async function listBrowserCookies(
  backend: BrowserCookieBackend,
  input: BrowserCookiesQuery = {},
): Promise<BrowserCookiesSnapshot> {
  const rawCookies = await backend.get({});
  const bySite = new Map<string, BrowserCookieItem[]>();
  let totalCookies = 0;
  for (const raw of rawCookies) {
    const item = sanitizeCookieItem(raw);
    if (!item) continue;
    totalCookies += 1;
    let bucket = bySite.get(item.site);
    if (!bucket) {
      bucket = [];
      bySite.set(item.site, bucket);
    }
    bucket.push(item);
  }
  const allSites: BrowserCookieSiteGroup[] = [];
  for (const [site, cookies] of bySite.entries()) {
    cookies.sort((left, right) =>
      left.name.localeCompare(right.name)
      || left.path.localeCompare(right.path)
      || left.domain.localeCompare(right.domain),
    );
    allSites.push(summarizeCookieSiteGroup(site, cookies));
  }
  allSites.sort((left, right) => left.site.localeCompare(right.site));
  const sites = input.query ? filterCookieSitesByQuery(allSites, input.query) : allSites;
  return {
    ok: true,
    totalCookies,
    totalSites: allSites.length,
    activeHost: extractHttpHost(input.activeUrl),
    sites,
  };
}

function matchesSingleCookieTarget(raw: Cookie, site: string, target: BrowserCookieDeleteItemTarget): boolean {
  const rawDomain = typeof raw.domain === 'string' ? raw.domain.trim().toLowerCase() : '';
  if (normalizeCookieSite(rawDomain) !== site) return false;
  if (raw.name !== target.name) return false;
  if ((rawDomain || site) !== target.domain) return false;
  if (normalizeCookiePath(raw.path) !== normalizeCookiePath(target.path)) return false;
  if (target.secure !== undefined && Boolean(raw.secure) !== target.secure) return false;
  if (target.hostOnly !== undefined) {
    const rawHostOnly = raw.hostOnly === true || (!rawDomain.startsWith('.') && raw.hostOnly !== false);
    if (rawHostOnly !== target.hostOnly) return false;
  }
  return true;
}

export async function deleteBrowserCookies(
  backend: BrowserCookieBackend,
  request: BrowserCookieDeleteRequest,
): Promise<BrowserCookiesDeleteResult> {
  const targetSite = normalizeCookieSite(request.site);
  if (!targetSite) throw new BrowserError('invalid_request', 'A valid cookie site is required.');

  const before = await backend.get({});
  const candidates = before.filter(raw => {
    if (!raw || typeof raw.name !== 'string' || !raw.name) return false;
    if (normalizeCookieSite(raw.domain) !== targetSite) return false;
    if (!request.cookie) return true;
    return matchesSingleCookieTarget(raw, targetSite, request.cookie);
  });

  if (candidates.length > 0) {
    const seenRemovals = new Set<string>();
    for (const raw of candidates) {
      const url = buildCookieRemovalUrl({ domain: raw.domain, path: raw.path, secure: raw.secure });
      const key = `${url}\u0000${raw.name}`;
      if (seenRemovals.has(key)) continue;
      seenRemovals.add(key);
      await backend.remove(url, raw.name);
    }

    // Scheme-bound non-secure cookies created over HTTPS can require an HTTPS
    // removal origin on modern Chromium builds if the HTTP origin left them intact.
    const remainingCheck = await backend.get({});
    for (const raw of remainingCheck) {
      if (raw.secure === true) continue;
      if (normalizeCookieSite(raw.domain) !== targetSite) continue;
      if (request.cookie && !matchesSingleCookieTarget(raw, targetSite, request.cookie)) continue;
      const httpsUrl = buildCookieRemovalUrl({ domain: raw.domain, path: raw.path, secure: true });
      const key = `${httpsUrl}\u0000${raw.name}`;
      if (seenRemovals.has(key)) continue;
      seenRemovals.add(key);
      await backend.remove(httpsUrl, raw.name);
    }

    await backend.flushStore();
  }

  const snapshot = await listBrowserCookies(backend);
  const beforeSiteCount = before.filter(raw => normalizeCookieSite(raw.domain) === targetSite).length;
  const afterSiteCount = snapshot.sites.find(group => group.site === targetSite)?.cookieCount ?? 0;
  const removedCount = Math.max(0, beforeSiteCount - afterSiteCount);
  return {
    ok: true,
    removedCount,
    snapshot,
  };
}
