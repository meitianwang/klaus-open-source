/**
 * Server-controlled feature gates (desktop host).
 *
 * The server owns eligibility (allowlist / rollout bucketing in
 * src/feature-gates.ts); this service only consumes the RESOLVED
 * key→boolean map from `GET /api/client/config` and keeps it fresh:
 *
 *   - boot: synchronous read of the local cache, then a network refresh;
 *   - every REFRESH_INTERVAL_MS afterwards, and on every account change;
 *   - failure keeps the last good cache (the Codex rule: a flaky control
 *     plane must not flip features off on an established install);
 *   - no cache and no network (fresh offline install) resolves to the
 *     compiled CLIENT_DEFAULTS, which is fail-closed for gated features:
 *     a shipped-but-gated feature stays hidden until the server says so.
 *
 * Consumers: the team-collaboration IPC surface (hard refusal) and the
 * renderer sidebar entry (visibility), via `featureGates:snapshot` and the
 * `feature-gates:updated` push.
 */

import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { writePrivateJson } from './account-files';
import { resolveTrustedRelayOrigin } from './relay-endpoint';
import type { Json } from '../ipc/contract';

/** Features this client build knows, with the value used until the server
 *  answers. Gated features ship `false` here on purpose (fail-closed). */
export const CLIENT_DEFAULTS: Readonly<Record<string, boolean>> = {
  teamCollaboration: false,
  adaptiveThreadTitles: false,
};

export const FEATURE_GATE_REFRESH_MS = 15 * 60 * 1000;
const FIRST_REFRESH_DELAY_MS = 5 * 1000;

interface GateCache {
  features?: Record<string, boolean>;
  relayUrl?: string;
  accountId?: string | null;
  serverUrl?: string | null;
  fetchedAt?: number;
}

export interface FeatureGatesDeps {
  configRoot: string;
  /** `account.clientConfig()` — resolves `{ok:true, config}` or `{ok:false}`. */
  clientConfig(): Promise<Json>;
  /** Current account id, or null for guest/signed-out. The cache is bound to
   *  it because the server resolves gates per user. */
  accountId(): string | null;
  /** Active control-plane server origin so cached endpoints never cross sites or regions. */
  serverUrl?(): string;
  push(features: Record<string, boolean>): void;
  onChanged?(features: Record<string, boolean>): void;
  /** Called when the normalized effective relay origin changes after a config refresh. */
  onRelayUrlChanged?(relayOrigin: string | undefined): void;
  log(message: string): void;
  refreshIntervalMs?: number;
  firstRefreshDelayMs?: number;
}

function cachePath(configRoot: string): string {
  return join(configRoot, 'feature-gates.json');
}

function readCache(configRoot: string): GateCache | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(cachePath(configRoot), 'utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return value as GateCache;
  } catch {
    // Absent, unreadable or malformed: all mean "no cached gates", never an exception.
    return undefined;
  }
}

function booleanMap(value: unknown): Record<string, boolean> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'boolean') result[key] = entry;
  }
  return result;
}

function normalizeServerKey(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\/+$/u, '').toLowerCase();
  return trimmed || null;
}

function extractRelayUrl(endpoints: unknown): string | undefined {
  if (endpoints === null || typeof endpoints !== 'object' || Array.isArray(endpoints)) return undefined;
  const raw = (endpoints as Record<string, unknown>).relayUrl;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function normalizeStandaloneRelayOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return undefined;
  if (parsed.protocol === 'https:') return parsed.origin;
  if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.origin;
  }
  return undefined;
}

export class FeatureGatesService {
  private serverFeatures: Record<string, boolean> | undefined;
  private serverRelayUrl: string | undefined;
  private boundServerKey: string | null = null;
  private timer?: NodeJS.Timeout;
  private firstTimer?: NodeJS.Timeout;
  private closed = false;
  private refreshing?: Promise<void>;
  private refreshPending = false;

  constructor(private readonly deps: FeatureGatesDeps) {
    // Boot from cache synchronously so the very first snapshot the renderer
    // asks for already reflects the last known server answer. The cache is
    // bound to the account and control-plane server that fetched it: another
    // user's rollout or another region's endpoint must never bleed across.
    const cache = readCache(deps.configRoot);
    const currentServerKey = deps.serverUrl ? normalizeServerKey(deps.serverUrl()) : null;
    const serverMatches = !deps.serverUrl || (cache?.serverUrl ?? null) === currentServerKey;
    if (cache && (cache.accountId ?? null) === deps.accountId() && serverMatches) {
      this.serverFeatures = booleanMap(cache.features);
      this.serverRelayUrl = typeof cache.relayUrl === 'string' && cache.relayUrl.trim() ? cache.relayUrl.trim() : undefined;
      this.boundServerKey = currentServerKey;
    }
  }

  /** Resolved gates for the current account: server values over defaults. */
  snapshot(): { features: Record<string, boolean> } {
    return { features: { ...CLIENT_DEFAULTS, ...this.serverFeatures } };
  }

  enabled(feature: string): boolean {
    return this.snapshot().features[feature] === true;
  }

  /** Raw `endpoints.relayUrl` advertised by the current control-plane server, if any. */
  relayUrl(): string | undefined {
    if (this.deps.serverUrl && this.boundServerKey !== normalizeServerKey(this.deps.serverUrl())) {
      return undefined;
    }
    return this.serverRelayUrl;
  }

  private effectiveRelayOrigin(serverUrl: string | undefined, rawRelayUrl: string | undefined): string | undefined {
    if (typeof serverUrl === 'string' && serverUrl.trim()) {
      return resolveTrustedRelayOrigin(serverUrl, rawRelayUrl);
    }
    return normalizeStandaloneRelayOrigin(rawRelayUrl);
  }

  start(): void {
    if (this.closed || this.timer) return;
    this.firstTimer = setTimeout(() => { void this.refresh(); }, this.deps.firstRefreshDelayMs ?? FIRST_REFRESH_DELAY_MS);
    this.firstTimer.unref?.();
    this.timer = setInterval(() => { void this.refresh(); }, this.deps.refreshIntervalMs ?? FEATURE_GATE_REFRESH_MS);
    this.timer.unref();
  }

  /** Account or region change: drop the previous answers synchronously (fail-closed
   *  until the new pull lands) and re-pull so neither gates nor relay endpoints
   *  can bleed across accounts or service regions. */
  async accountChanged(): Promise<void> {
    this.serverFeatures = undefined;
    this.serverRelayUrl = undefined;
    this.boundServerKey = null;
    this.deps.push(this.snapshot().features);
    this.deps.onChanged?.(this.snapshot().features);
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    if (this.refreshing) {
      this.refreshPending = true;
      await this.refreshing;
      return;
    }
    // Collapse concurrent refreshes while re-running if account or region changed mid-flight.
    this.refreshing = (async () => {
      try {
        do {
          this.refreshPending = false;
          if (this.closed) return;
          const accountId = this.deps.accountId();
          const rawServerUrl = this.deps.serverUrl ? this.deps.serverUrl() : undefined;
          const serverKey = this.deps.serverUrl ? normalizeServerKey(rawServerUrl) : null;
          try {
            const resolved = await this.deps.clientConfig();
            if (this.closed) return;
            const currentRawServerUrl = this.deps.serverUrl ? this.deps.serverUrl() : undefined;
            const currentServerKey = this.deps.serverUrl ? normalizeServerKey(currentRawServerUrl) : null;
            if (this.deps.accountId() !== accountId || currentServerKey !== serverKey) {
              continue;
            }
            const record = resolved as { ok?: unknown; config?: unknown };
            if (record?.ok !== true) { this.deps.log('client config unavailable; keeping last known gates'); continue; }
            const config = record.config as { features?: unknown; endpoints?: unknown } | undefined;
            const features = booleanMap(config?.features);
            if (!features) { this.deps.log('client config carried no feature map; keeping last known gates'); continue; }
            const previous = JSON.stringify(this.snapshot().features);
            const previousRawRelayUrl = this.deps.serverUrl && this.boundServerKey !== currentServerKey
              ? undefined
              : this.serverRelayUrl;
            const previousRelayOrigin = this.effectiveRelayOrigin(currentRawServerUrl, previousRawRelayUrl);
            const relayUrl = extractRelayUrl(config?.endpoints);
            this.serverFeatures = features;
            this.serverRelayUrl = relayUrl;
            this.boundServerKey = serverKey;
            writePrivateJson(cachePath(this.deps.configRoot), {
              features,
              ...(relayUrl ? { relayUrl } : {}),
              accountId,
              ...(this.deps.serverUrl ? { serverUrl: serverKey } : {}),
              fetchedAt: Date.now(),
            } satisfies GateCache);
            const nextRelayOrigin = this.effectiveRelayOrigin(currentRawServerUrl, relayUrl);
            if (JSON.stringify(this.snapshot().features) !== previous) {
              const snapshot = this.snapshot().features;
              this.deps.push(snapshot);
              this.deps.onChanged?.(snapshot);
            }
            if (nextRelayOrigin !== previousRelayOrigin) {
              this.deps.onRelayUrlChanged?.(nextRelayOrigin);
            }
          } catch (error) {
            this.deps.log(`feature gate refresh failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        } while (this.refreshPending && !this.closed);
      } finally {
        this.refreshing = undefined;
      }
    })();
    await this.refreshing;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
  }
}
