import { readStoredAuth } from './auth';
import { currentDesktopEdition } from './desktop-edition';
import { withSettingsDb, withSettingsTransaction } from './settings';
import { object, string } from './service-types';
import type { DesktopEdition } from '../../shared/desktop-edition';
import {
  OFFICIAL_REGION_URLS,
  detectDefaultServerRegion,
  isOfficialCloudServerUrl,
  isServerRegion,
  officialServerUrlForRegion,
  regionFromServerUrl,
  scopedCloudAccountId,
  systemRegionLocaleSignals,
  type CloudRegionStatus,
  type RegionLocaleSignals,
  type ServerRegion,
} from '../../shared/cloud-region';

const REGION_KEY = 'server_region';
const REGION_MANUAL_KEY = 'server_region_manual';

export interface CloudRegionStoreOptions {
  readonly configRoot: string;
  readonly edition?: DesktopEdition;
  readonly explicitServerUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly localeSignals?: () => RegionLocaleSignals;
  /** Test hook overriding one or both region base URLs while keeping dual-region switching active. */
  readonly regionUrls?: Partial<Readonly<Record<ServerRegion, string>>>;
}

function normalizeUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, '');
}

function readRegionRows(configRoot: string): { region: ServerRegion | null; manual: boolean } {
  try {
    return withSettingsDb(configRoot, db => {
      const get = (key: string): string =>
        string((db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined)?.value).trim();
      const rawRegion = get(REGION_KEY);
      const rawManual = get(REGION_MANUAL_KEY).toLowerCase();
      return {
        region: isServerRegion(rawRegion) ? rawRegion : null,
        manual: rawManual === '1' || rawManual === 'true',
      };
    });
  } catch {
    return { region: null, manual: false };
  }
}

function writeRegionRows(configRoot: string, region: ServerRegion, manual?: boolean): void {
  withSettingsTransaction(configRoot, db => {
    const put = (key: string, value: string): void => {
      db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    };
    put(REGION_KEY, region);
    if (manual !== undefined) {
      put(REGION_MANUAL_KEY, manual ? '1' : '0');
    }
  });
}

export class CloudRegionStore {
  private readonly configRoot: string;
  private readonly edition: DesktopEdition;
  private readonly urls: Readonly<Record<ServerRegion, string>>;
  private readonly lockedServerUrl: string | null;
  private readonly localeSignals: () => RegionLocaleSignals;
  private readonly envPinnedEdition: ServerRegion | null;
  private cachedRegion?: ServerRegion;

  constructor(options: CloudRegionStoreOptions) {
    this.configRoot = options.configRoot;
    const env = options.env ?? process.env;
    this.edition = options.edition ?? currentDesktopEdition(env);
    this.urls = options.regionUrls
      ? Object.freeze({
          domestic: normalizeUrl(options.regionUrls.domestic ?? OFFICIAL_REGION_URLS.domestic),
          international: normalizeUrl(options.regionUrls.international ?? OFFICIAL_REGION_URLS.international),
        })
      : OFFICIAL_REGION_URLS;
    this.localeSignals = options.localeSignals ?? systemRegionLocaleSignals;
    const rawEnvEdition = (env.KLAUS_DESKTOP_EDITION ?? '').trim();
    this.envPinnedEdition = !options.localeSignals && isServerRegion(rawEnvEdition) ? rawEnvEdition : null;

    const configured = (options.explicitServerUrl ?? env.KLAUS_SERVER_URL ?? '').trim();
    if (options.regionUrls) {
      this.lockedServerUrl = null;
    } else if (configured) {
      const matched = regionFromServerUrl(configured);
      this.lockedServerUrl = matched ? null : normalizeUrl(configured);
      if (matched) this.cachedRegion = matched;
    } else if (!isOfficialCloudServerUrl(this.edition.serverUrl)) {
      this.lockedServerUrl = normalizeUrl(this.edition.serverUrl);
    } else {
      this.lockedServerUrl = null;
    }
  }

  get switchable(): boolean {
    return this.lockedServerUrl === null;
  }

  private regionFromKnownUrl(rawUrl: unknown): ServerRegion | null {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
    const normalized = normalizeUrl(rawUrl);
    if (normalized === this.urls.domestic) return 'domestic';
    if (normalized === this.urls.international) return 'international';
    return regionFromServerUrl(normalized);
  }

  region(): ServerRegion {
    if (this.cachedRegion) return this.cachedRegion;
    const resolved = this.resolveRegion();
    this.cachedRegion = resolved;
    return resolved;
  }

  private resolveRegion(): ServerRegion {
    if (this.lockedServerUrl) {
      return this.regionFromKnownUrl(this.lockedServerUrl)
        ?? this.regionFromKnownUrl(this.edition.serverUrl)
        ?? 'domestic';
    }

    const rows = readRegionRows(this.configRoot);
    const storedAuth = object(readStoredAuth(this.configRoot));
    const hasSignedInToken = Boolean(string(storedAuth.token).trim() && string(object(storedAuth.user).id).trim());

    // Rule 1: Existing signed-in accounts never lose their bound cloud service.
    if (hasSignedInToken) {
      const authRegion = isServerRegion(storedAuth.region)
        ? storedAuth.region
        : this.regionFromKnownUrl(storedAuth.serverUrl);
      const pinned: ServerRegion = authRegion
        ?? rows.region
        ?? (this.edition.id === 'international' ? 'international' : 'domestic');
      if (rows.region !== pinned) {
        try { writeRegionRows(this.configRoot, pinned); } catch { /* Read-only probes retain the in-memory resolution. */ }
      }
      return pinned;
    }

    // Rule 2: Explicit user selection wins when unsigned-in.
    if (rows.manual && rows.region) {
      return rows.region;
    }

    // Rule 3: Preserve a pre-seeded region row (for example from profile migration).
    if (rows.region) {
      return rows.region;
    }

    // Rule 4: The transitional international bridge defaults to international;
    // unified builds infer from system region/timezone/language signals unless an
    // explicit KLAUS_DESKTOP_EDITION environment variable pinned the edition.
    if (this.edition.id === 'international') {
      return 'international';
    }
    if (this.envPinnedEdition) {
      return this.envPinnedEdition;
    }
    return detectDefaultServerRegion(this.localeSignals());
  }

  status(): CloudRegionStatus {
    const rows = readRegionRows(this.configRoot);
    return {
      region: this.region(),
      manual: rows.manual,
      switchable: this.switchable,
    };
  }

  serverUrl(): string {
    if (this.lockedServerUrl) return this.lockedServerUrl;
    return this.urls[this.region()];
  }

  /**
   * Public HTTPS website origin for documentation, updates, and legal links.
   * When a local HTTP loopback server overrides `serverUrl` in development or
   * tests, `siteUrl` falls back to the official HTTPS site for the active region
   * (or `edition.serverUrl` for custom enterprise editions).
   */
  siteUrl(): string {
    const active = this.serverUrl();
    try {
      const parsed = new URL(active);
      if (parsed.protocol === 'https:' && parsed.pathname === '/' && !parsed.search && !parsed.hash) {
        return parsed.origin;
      }
    } catch {
      // Fall back below.
    }
    if (!isOfficialCloudServerUrl(this.edition.serverUrl)) {
      return this.edition.serverUrl;
    }
    return officialServerUrlForRegion(this.region());
  }

  setRegion(next: ServerRegion, manual = true): CloudRegionStatus {
    if (!isServerRegion(next)) {
      throw new Error(`Invalid cloud service region: ${String(next)}`);
    }
    if (!this.switchable) {
      return this.status();
    }
    writeRegionRows(this.configRoot, next, manual);
    this.cachedRegion = next;
    return { region: next, manual, switchable: true };
  }

  pinSignedInRegion(region: ServerRegion = this.region()): void {
    if (!this.switchable) return;
    writeRegionRows(this.configRoot, region);
    this.cachedRegion = region;
  }

  scopeAccountId(accountId: string): string {
    return scopedCloudAccountId(accountId, this.region(), this.lockedServerUrl);
  }
}
