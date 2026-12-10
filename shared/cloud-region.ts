// Cloud service region definitions and locale-based default detection.
// Keep this module free of Node and Electron imports so both main and renderer
// code (as well as contract vector tests) can share one set of rules.

export type ServerRegion = 'domestic' | 'international';

export const SERVER_REGIONS: readonly ServerRegion[] = Object.freeze(['domestic', 'international']);

export const OFFICIAL_REGION_URLS: Readonly<Record<ServerRegion, string>> = Object.freeze({
  domestic: 'https://klaus-ai.cn',
  international: 'https://klaus-ai.site',
});

const MAINLAND_CHINA_TIMEZONES = new Set([
  'asia/shanghai',
  'asia/chongqing',
  'asia/harbin',
  'asia/urumqi',
  'asia/kashgar',
  'prc',
]);

export interface RegionLocaleSignals {
  readonly locale?: string | null;
  readonly regionCode?: string | null;
  readonly timeZone?: string | null;
  readonly preferredLanguages?: readonly string[] | null;
}

export interface CloudRegionStatus {
  readonly region: ServerRegion;
  readonly manual: boolean;
  readonly switchable: boolean;
}

export function isServerRegion(value: unknown): value is ServerRegion {
  return value === 'domestic' || value === 'international';
}

export function officialServerUrlForRegion(region: ServerRegion): string {
  return OFFICIAL_REGION_URLS[region];
}

export function regionFromServerUrl(rawUrl: unknown): ServerRegion | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'klaus-ai.cn' || host.endsWith('.klaus-ai.cn')) return 'domestic';
  if (host === 'klaus-ai.site' || host.endsWith('.klaus-ai.site')) return 'international';
  return null;
}

export function isOfficialCloudServerUrl(rawUrl: unknown): boolean {
  return regionFromServerUrl(rawUrl) !== null;
}

/**
 * Extract an explicit ISO 3166 country/region subtag from a BCP-47 or POSIX
 * locale tag without synthesizing one from script maximization.
 */
export function extractLocaleRegionCode(locale: string | null | undefined): string | null {
  if (typeof locale !== 'string') return null;
  const cleaned = locale.trim().replace(/\..*$/u, '').replace(/@.*$/u, '').replace(/_/gu, '-');
  if (!cleaned) return null;
  try {
    const parsed = new Intl.Locale(cleaned);
    if (parsed.region) return parsed.region.toUpperCase();
  } catch {
    // Fall back to subtag scanning when Intl.Locale rejects a non-standard tag.
  }
  const parts = cleaned.split('-').filter(Boolean);
  for (let index = 1; index < parts.length; index++) {
    const subtag = parts[index]!;
    if (/^(?:[A-Za-z]{2}|\d{3})$/u.test(subtag) && !/^[A-Za-z]{4}$/u.test(subtag)) {
      return subtag.toUpperCase();
    }
  }
  return null;
}

function isSimplifiedChineseTag(tag: string | null | undefined): boolean {
  if (typeof tag !== 'string') return false;
  const lower = tag.trim().toLowerCase().replace(/_/gu, '-');
  if (!lower.startsWith('zh')) return false;
  if (lower.includes('hant') || lower.includes('-hk') || lower.includes('-tw') || lower.includes('-mo')) {
    return false;
  }
  return true;
}

/**
 * Choose the initial service region for an unsigned-in installation that has
 * not manually selected a region yet:
 *   1. Explicit region code `CN` / `CHN` -> `domestic`; any other explicit
 *      region code (`US`, `SG`, `HK`, `TW`, `JP`, `GB`, ...) -> `international`.
 *   2. When no region code is present, Mainland China IANA timezones or a
 *      Simplified Chinese primary language fall back to `domestic`; everything
 *      else defaults to `international`.
 */
export function detectDefaultServerRegion(signals?: RegionLocaleSignals): ServerRegion {
  const explicitCode = (typeof signals?.regionCode === 'string' && signals.regionCode.trim()
    ? signals.regionCode.trim().toUpperCase()
    : null) ?? extractLocaleRegionCode(signals?.locale);
  if (explicitCode) {
    return explicitCode === 'CN' || explicitCode === 'CHN' ? 'domestic' : 'international';
  }

  const timeZone = typeof signals?.timeZone === 'string' ? signals.timeZone.trim().toLowerCase() : '';
  if (timeZone && MAINLAND_CHINA_TIMEZONES.has(timeZone)) {
    return 'domestic';
  }

  const languages = signals?.preferredLanguages?.length
    ? signals.preferredLanguages
    : (typeof signals?.locale === 'string' && signals.locale.trim() ? [signals.locale] : []);
  const primary = languages.find(entry => typeof entry === 'string' && entry.trim());
  if (isSimplifiedChineseTag(primary)) {
    return 'domestic';
  }

  return 'international';
}

export function systemRegionLocaleSignals(): RegionLocaleSignals {
  let resolvedLocale: string | null = null;
  let timeZone: string | null = null;
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions();
    resolvedLocale = typeof resolved.locale === 'string' ? resolved.locale : null;
    timeZone = typeof resolved.timeZone === 'string' ? resolved.timeZone : null;
  } catch {
    // Keep empty signals when Intl resolution is unavailable.
  }
  return { locale: resolvedLocale, timeZone };
}

/**
 * Scope a cloud account identifier in local SQLite caches so records from two
 * cloud deployments never collide, while existing domestic rows keep their
 * unprefixed `<userId>` keys without requiring a migration.
 */
export function scopedCloudAccountId(
  accountId: string,
  region: ServerRegion,
  customOrigin?: string | null,
): string {
  const trimmed = accountId.trim();
  if (!trimmed) return '';
  if (customOrigin && !isOfficialCloudServerUrl(customOrigin)) {
    const prefix = `custom:${customOrigin.trim().replace(/\/+$/u, '').toLowerCase()}:`;
    return trimmed.startsWith(prefix) ? trimmed : prefix + trimmed;
  }
  if (region === 'domestic') return trimmed;
  return trimmed.startsWith('international:') ? trimmed : `international:${trimmed}`;
}
