import { app, safeStorage, session, type Session } from 'electron';
import type http from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ALL_BUILTIN_MODEL_SOURCES,
  DUAL_SITE_MODEL_SOURCES,
  effectiveUseProxyForSource,
  isNetworkProxyMode,
  isNetworkProxyProtocol,
  normalizeBypassList,
  normalizeNetworkProxyConfig,
  normalizeProxyPort,
  type LocalProxyCandidate,
  type NetworkProxyConfig,
  type NetworkProxyProtocol,
  type NetworkProxySnapshot,
  type NetworkProxyTestResult,
  type NetworkProxyUpdatePatch,
  type ProxySourceReachability,
  type SystemProxyDetection,
} from '../../contracts/network-proxy-settings';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import { detectSystemProxy, toElectronProxyConfig, type ExecCommand } from '../app/system-proxy';
import {
  probeHttpThroughProxy,
  ProxyTunnelAgent,
  scanLocalProxyPorts,
  type ResolvedProxyEndpoint,
} from './proxy-tunnel';
import { object, SerialMutations, type EngineRequest, type JsonObject } from './service-types';

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(encrypted: Buffer): string;
}

const electronSecretCipher: SecretCipher = {
  isAvailable(): boolean {
    try {
      return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  },
  encrypt(plain: string): Buffer {
    return safeStorage.encryptString(plain);
  },
  decrypt(encrypted: Buffer): string {
    return safeStorage.decryptString(encrypted);
  },
};

const SOURCE_PROBE_URLS: Record<string, string> = {
  subscription: 'https://api.anthropic.com/v1/messages',
  codex: 'https://chatgpt.com/backend-api/codex/models',
  antigravity: 'https://cloudcode-pa.googleapis.com/',
  cursor: 'https://api2.cursor.sh/',
  trae: 'https://api.trae.cn/',
  kiro: 'https://codewhisperer.us-east-1.amazonaws.com/',
  bailian: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models',
  kimi: 'https://api.moonshot.ai/v1/models',
  minimax: 'https://api.minimax.io/v1/models',
  zhipu: 'https://api.z.ai/api/paas/v4/models',
  workbuddy: 'https://www.codebuddy.ai/',
};

const DEFAULT_TRACE_URLS = [
  'https://cloudflare.com/cdn-cgi/trace',
  'https://1.1.1.1/cdn-cgi/trace',
];

export interface NetworkProxyServiceDeps {
  configRoot: string;
  request: EngineRequest;
  sourceStatus?: (source: string) => Promise<Json>;
  platform?: NodeJS.Platform;
  exec?: ExecCommand;
  env?: NodeJS.ProcessEnv;
  probeLoopback?: (host: string, port: number) => Promise<boolean>;
  cipher?: SecretCipher;
  traceUrls?: readonly string[];
  sourceProbeUrls?: Record<string, string>;
  browserSessions?: () => Session[];
  defaultSession?: () => Session | undefined;
  createPartitionSession?: (partition: string) => Session | undefined;
  log?: (kind: string, detail: string) => void;
}

function isInternationalStatus(source: string, status: JsonObject): boolean {
  const region = typeof status.region === 'string' ? status.region.trim().toLowerCase() : '';
  if (region === 'intl' || region === 'international' || region === 'global' || region === 'overseas' || region === 'sg' || region === 'us') {
    return true;
  }
  const site = typeof status.site === 'string' ? status.site.trim().toLowerCase() : '';
  if (site === 'intl' || site === 'international' || site === 'global') return true;
  for (const field of ['apiBase', 'baseUrl', 'endpoint', 'host']) {
    const raw = typeof status[field] === 'string' ? (status[field] as string).toLowerCase() : '';
    if (!raw) continue;
    if (
      raw.includes('-intl.') ||
      raw.includes('moonshot.ai') ||
      raw.includes('minimax.io') ||
      raw.includes('api.z.ai') ||
      raw.includes('codebuddy.ai')
    ) {
      return true;
    }
  }
  return false;
}

function isSignedInStatus(status: JsonObject): boolean {
  if (status.needsLogin === true || status.needsReimport === true) return false;
  return status.loggedIn === true || status.logged_in === true || status.authenticated === true;
}

function parseCloudflareTrace(body: string): { ip?: string; country?: string } {
  let ip: string | undefined;
  let country: string | undefined;
  for (const rawLine of body.split(/\r?\n/u)) {
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    const val = rawLine.slice(eq + 1).trim();
    if (key === 'ip' && val) ip = val;
    if (key === 'loc' && val && val !== 'XX') country = val;
  }
  return { ...(ip ? { ip } : {}), ...(country ? { country } : {}) };
}

export class NetworkProxyService {
  private readonly mutations = new SerialMutations();
  private readonly secretPath: string;
  private readonly cipher: SecretCipher;
  private cachedPassword: string | undefined;
  private cachedConfig: NetworkProxyConfig = normalizeNetworkProxyConfig(undefined);
  private cachedSystem: SystemProxyDetection = { detected: false, bypass: [], tunActive: false, tunInterfaces: [] };
  private cachedInternationalSources = new Set<string>();
  private activeAppProxyCredentials: { host: string; port: number; username: string; password: string } | null = null;
  private appLoginBound = false;
  private readonly loginAttemptCounts = new Map<string, number>();
  private subscriptionPartition?: Session;
  private channelPartition?: Session;
  private systemWatchTimer?: NodeJS.Timeout;
  private pollingSystem = false;

  constructor(private readonly deps: NetworkProxyServiceDeps) {
    this.secretPath = join(deps.configRoot, 'network-proxy-auth.bin');
    this.cipher = deps.cipher ?? electronSecretCipher;
    this.cachedPassword = this.readEncryptedPassword();
  }

  private readEncryptedPassword(): string | undefined {
    try {
      if (!existsSync(this.secretPath) || !this.cipher.isAvailable()) return undefined;
      const bytes = readFileSync(this.secretPath);
      if (!bytes.length) return undefined;
      const plain = this.cipher.decrypt(bytes);
      return plain || undefined;
    } catch (error) {
      this.deps.log?.('network-proxy', `Could not read stored proxy password: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private writeEncryptedPassword(password: string | null): boolean {
    try {
      if (!password) {
        rmSync(this.secretPath, { force: true });
        this.cachedPassword = undefined;
        return false;
      }
      this.cachedPassword = password;
      if (this.cipher.isAvailable()) {
        mkdirSync(dirname(this.secretPath), { recursive: true });
        writeFileSync(this.secretPath, this.cipher.encrypt(password), { mode: 0o600 });
      }
      return true;
    } catch (error) {
      this.deps.log?.('network-proxy', `Could not persist proxy password: ${error instanceof Error ? error.message : String(error)}`);
      return Boolean(password);
    }
  }

  private async readConfigFromEngine(): Promise<{ config: NetworkProxyConfig; version?: string }> {
    try {
      const reply = object(await this.deps.request('config/read', {}));
      // `config/read` and `config/batchWrite` answer with `wire::ConfigResult`,
      // whose stored TOML map lives under `values` (`reply.values.desktop.networkProxy`).
      const rootValues = object(reply.values);
      const desktop = object(rootValues.desktop);
      const normalized = normalizeNetworkProxyConfig(desktop.networkProxy);
      if (this.cachedPassword) normalized.hasPassword = true;
      this.cachedConfig = normalized;
      return {
        config: normalized,
        ...(typeof reply.version === 'string' ? { version: reply.version } : {}),
      };
    } catch {
      const fallback = { ...this.cachedConfig, hasPassword: Boolean(this.cachedPassword || this.cachedConfig.hasPassword) };
      return { config: fallback };
    }
  }

  private async inspectSourceStates(): Promise<{
    connectedSources: Record<string, boolean>;
    internationalSources: string[];
  }> {
    const connectedSources: Record<string, boolean> = {};
    const international: string[] = [];
    if (!this.deps.sourceStatus) {
      for (const source of ALL_BUILTIN_MODEL_SOURCES) connectedSources[source] = false;
      return { connectedSources, internationalSources: international };
    }
    const dualSiteSet = new Set<string>(DUAL_SITE_MODEL_SOURCES);
    await Promise.all(
      ALL_BUILTIN_MODEL_SOURCES.map(async source => {
        try {
          const status = object(await this.deps.sourceStatus!(source));
          const signedIn = isSignedInStatus(status);
          connectedSources[source] = signedIn;
          if (signedIn && dualSiteSet.has(source) && isInternationalStatus(source, status)) {
            international.push(source);
          }
        } catch {
          connectedSources[source] = false;
        }
      }),
    );
    international.sort();
    this.cachedInternationalSources = new Set(international);
    return { connectedSources, internationalSources: international };
  }

  resolveEffectiveEndpoint(
    config: NetworkProxyConfig = this.cachedConfig,
    system: SystemProxyDetection = this.cachedSystem,
    passwordOverride?: string,
  ): ResolvedProxyEndpoint | null {
    if (config.mode === 'direct') return null;
    if (config.mode === 'system') {
      if (!system.detected || !system.protocol || !system.host || !system.port) return null;
      return {
        protocol: system.protocol,
        host: system.host,
        port: system.port,
      };
    }
    const host = config.host.trim();
    if (!host || !config.port) return null;
    const password = passwordOverride !== undefined ? passwordOverride : this.cachedPassword;
    return {
      protocol: config.protocol,
      host,
      port: config.port,
      ...(config.authEnabled && config.username
        ? { username: config.username, ...(password ? { password } : {}) }
        : {}),
    };
  }

  private bindAppProxyAuth(
    endpoint: ResolvedProxyEndpoint | null,
  ): void {
    this.loginAttemptCounts.clear();
    this.activeAppProxyCredentials =
      endpoint && endpoint.username
        ? {
            host: endpoint.host.toLowerCase(),
            port: endpoint.port,
            username: endpoint.username,
            password: endpoint.password ?? '',
          }
        : null;
    if (this.appLoginBound || typeof app?.on !== 'function') return;
    this.appLoginBound = true;
    app.on('login', (event, _webContents, details, authInfo, callback) => {
      if (!authInfo.isProxy || !this.activeAppProxyCredentials) return;
      const creds = this.activeAppProxyCredentials;
      if (authInfo.host && authInfo.host.toLowerCase() !== creds.host) return;
      if (authInfo.port && authInfo.port !== creds.port) return;
      const key = `${details.url}|${creds.host}:${creds.port}|${creds.username}`;
      const attempts = this.loginAttemptCounts.get(key) ?? 0;
      if (attempts >= 2) return;
      this.loginAttemptCounts.set(key, attempts + 1);
      event.preventDefault();
      callback(creds.username, creds.password);
    });
  }

  private getDefaultSession(): Session | undefined {
    if (this.deps.defaultSession) return this.deps.defaultSession();
    try {
      return session?.defaultSession;
    } catch {
      return undefined;
    }
  }

  private getOrCreatePartition(kind: 'subscription' | 'channel'): Session | undefined {
    const current = kind === 'subscription' ? this.subscriptionPartition : this.channelPartition;
    if (current) return current;
    const name = kind === 'subscription' ? 'network-proxy-subscriptions' : 'network-proxy-channels';
    try {
      const created = this.deps.createPartitionSession
        ? this.deps.createPartitionSession(name)
        : typeof session?.fromPartition === 'function'
          ? session.fromPartition(name, { cache: false })
          : undefined;
      if (kind === 'subscription') this.subscriptionPartition = created;
      else this.channelPartition = created;
      return created;
    } catch {
      return undefined;
    }
  }

  private async applyToSession(
    sess: Session | undefined,
    mode: NetworkProxyConfig['mode'],
    enabled: boolean,
    endpoint: ResolvedProxyEndpoint | null,
    extraBypass: readonly string[],
  ): Promise<void> {
    if (!sess || typeof sess.setProxy !== 'function') return;
    if (!enabled || mode === 'direct') {
      await sess.setProxy({ mode: 'direct' });
      return;
    }
    const fallbackMode = mode === 'system' ? 'system' : 'direct';
    const proxyConfig = toElectronProxyConfig(
      endpoint ? { protocol: endpoint.protocol, host: endpoint.host, port: endpoint.port } : null,
      extraBypass,
      fallbackMode,
    );
    await sess.setProxy(proxyConfig);
  }

  async applyHostRuntime(
    config: NetworkProxyConfig = this.cachedConfig,
    system: SystemProxyDetection = this.cachedSystem,
  ): Promise<void> {
    const endpoint = this.resolveEffectiveEndpoint(config, system);
    this.bindAppProxyAuth(endpoint);
    const bypass = config.mode === 'system' ? [...system.bypass, ...config.bypass] : config.bypass;

    const browserTargets = [
      this.getDefaultSession(),
      ...(this.deps.browserSessions?.() ?? []),
    ];
    await Promise.all(
      browserTargets.map(sess =>
        this.applyToSession(sess, config.mode, config.browserAndSearch, endpoint, bypass).catch(err => {
          this.deps.log?.('network-proxy', `Browser session proxy update failed: ${err instanceof Error ? err.message : String(err)}`);
        }),
      ),
    );

    const subProxied =
      effectiveUseProxyForSource(config, 'subscription', this.cachedInternationalSources) ||
      effectiveUseProxyForSource(config, 'codex', this.cachedInternationalSources);
    await this.applyToSession(this.getOrCreatePartition('subscription'), config.mode, subProxied, endpoint, bypass).catch(() => {});
    await this.applyToSession(this.getOrCreatePartition('channel'), config.mode, config.channels, endpoint, bypass).catch(() => {});
  }

  /** Fetch helper for overseas subscription OAuth & usage endpoints. */
  subscriptionFetch = (url: string, init: RequestInit = {}): Promise<Response> => {
    const sess = this.getOrCreatePartition('subscription') ?? this.getDefaultSession();
    if (sess && typeof sess.fetch === 'function') {
      return sess.fetch(url, { ...init, credentials: 'omit' });
    }
    return fetch(url, init);
  };

  /** Fetch helper for external messaging channels (Telegram & Discord). */
  externalChannelFetch: typeof fetch = (input, init) => {
    if (!this.cachedConfig.channels || this.cachedConfig.mode === 'direct') {
      return fetch(input, init);
    }
    const sess = this.getOrCreatePartition('channel');
    if (sess && typeof sess.fetch === 'function') {
      return sess.fetch(String(input), { ...(init ?? {}), credentials: 'omit' });
    }
    return fetch(input, init);
  };

  /** Optional WebSocket tunnel agent for Discord Gateway when `channels` proxy is enabled. */
  externalChannelWsAgent = (): http.Agent | undefined => {
    if (!this.cachedConfig.channels || this.cachedConfig.mode === 'direct') return undefined;
    const endpoint = this.resolveEffectiveEndpoint();
    if (!endpoint) return undefined;
    return new ProxyTunnelAgent(endpoint) as unknown as http.Agent;
  };

  private readSystemProxy(): Promise<SystemProxyDetection> {
    return detectSystemProxy(this.deps.platform, this.deps.exec, {
      env: this.deps.env ?? (this.deps.exec ? {} : process.env),
      ...(this.deps.probeLoopback ? { probeLoopback: this.deps.probeLoopback } : {}),
    });
  }

  startSystemWatcher(intervalMs = 15_000): void {
    if (this.systemWatchTimer) return;
    this.systemWatchTimer = setInterval(() => {
      if (this.pollingSystem || this.cachedConfig.mode !== 'system') return;
      this.pollingSystem = true;
      void this.readSystemProxy()
        .then(async nextSystem => {
          const prevUrl = this.cachedSystem.detected ? (this.cachedSystem.proxyUrl ?? '') : '';
          const nextUrl = nextSystem.detected ? (nextSystem.proxyUrl ?? '') : '';
          const bypassChanged = nextSystem.bypass.join('\n') !== this.cachedSystem.bypass.join('\n');
          const tunChanged = nextSystem.tunActive !== this.cachedSystem.tunActive;
          if (nextUrl !== prevUrl || bypassChanged || tunChanged) {
            this.cachedSystem = nextSystem;
            await this.applyHostRuntime(this.cachedConfig, nextSystem);
            if (nextUrl !== prevUrl || bypassChanged) {
              await this.pushEngineRuntime(this.cachedConfig, nextSystem, [...this.cachedInternationalSources]);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          this.pollingSystem = false;
        });
    }, intervalMs);
    this.systemWatchTimer.unref?.();
  }

  close(): void {
    if (this.systemWatchTimer) {
      clearInterval(this.systemWatchTimer);
      this.systemWatchTimer = undefined;
    }
  }

  private async pushEngineRuntime(
    config: NetworkProxyConfig,
    system: SystemProxyDetection,
    internationalSources: string[],
    options: { password?: string; clearPassword?: boolean } = {},
  ): Promise<void> {
    const rpcParams: JsonObject = {
      systemProxyUrl: system.detected && system.proxyUrl ? system.proxyUrl : null,
      systemBypass: system.bypass,
      internationalSources,
    };
    if (options.clearPassword) {
      rpcParams.password = '';
    } else if (options.password !== undefined) {
      rpcParams.password = options.password;
    } else if (config.authEnabled && this.cachedPassword) {
      rpcParams.password = this.cachedPassword;
    }
    try {
      await this.deps.request('engine/configureNetworkProxy', rpcParams);
    } catch (error) {
      this.deps.log?.(
        'network-proxy',
        `Engine proxy sync skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async syncToEngine(options: { password?: string; clearPassword?: boolean } = {}): Promise<void> {
    const system = await this.readSystemProxy();
    this.cachedSystem = system;
    const [{ config }, sourceState] = await Promise.all([
      this.readConfigFromEngine(),
      this.inspectSourceStates(),
    ]);
    await this.applyHostRuntime(config, system);
    await this.pushEngineRuntime(config, system, sourceState.internationalSources, options);
  }

  async getSnapshot(): Promise<NetworkProxySnapshot> {
    const [system, { config }, sourceState] = await Promise.all([
      this.readSystemProxy(),
      this.readConfigFromEngine(),
      this.inspectSourceStates(),
    ]);
    this.cachedSystem = system;
    await this.applyHostRuntime(config, system);
    return {
      ok: true,
      config,
      system,
      connectedSources: sourceState.connectedSources,
      internationalSources: sourceState.internationalSources,
    };
  }

  async detectSystem(): Promise<{ ok: true; system: SystemProxyDetection }> {
    const system = await this.readSystemProxy();
    this.cachedSystem = system;
    if (this.cachedConfig.mode === 'system') {
      await this.syncToEngine();
    }
    return { ok: true, system };
  }

  async scanLocal(): Promise<{ ok: true; candidates: LocalProxyCandidate[] }> {
    const candidates = await scanLocalProxyPorts();
    return { ok: true, candidates };
  }

  async updateConfig(patch: NetworkProxyUpdatePatch): Promise<NetworkProxySnapshot> {
    return this.mutations.run(async () => {
      const { config: current, version } = await this.readConfigFromEngine();
      const nextMode = patch.mode !== undefined ? patch.mode : current.mode;
      if (!isNetworkProxyMode(nextMode)) {
        throw new IpcHandlerError('BAD_REQUEST', 'Invalid network proxy mode');
      }
      const nextProtocol = patch.protocol !== undefined ? patch.protocol : current.protocol;
      if (!isNetworkProxyProtocol(nextProtocol)) {
        throw new IpcHandlerError('BAD_REQUEST', 'Invalid network proxy protocol');
      }
      const nextHost =
        patch.host !== undefined ? String(patch.host).trim() || '127.0.0.1' : current.host;
      let nextPort = current.port;
      if (Object.hasOwn(patch, 'port')) {
        if (patch.port === null || (typeof patch.port === 'string' && !(patch.port as string).trim())) {
          nextPort = null;
        } else {
          const parsedPort = normalizeProxyPort(patch.port);
          if (parsedPort === null) {
            throw new IpcHandlerError('BAD_REQUEST', 'Proxy port must be an integer between 1 and 65535');
          }
          nextPort = parsedPort;
        }
      }

      let hasPassword = current.hasPassword;
      let passwordForEngine: string | undefined;
      let clearPassword = false;
      if (patch.clearPassword === true) {
        this.writeEncryptedPassword(null);
        hasPassword = false;
        clearPassword = true;
      } else if (typeof patch.password === 'string' && patch.password.length > 0) {
        hasPassword = this.writeEncryptedPassword(patch.password);
        passwordForEngine = patch.password;
      }

      let mergedSourceOverrides: Record<string, unknown> = current.sourceOverrides;
      if (patch.sourceOverrides !== undefined && typeof patch.sourceOverrides === 'object' && !Array.isArray(patch.sourceOverrides)) {
        const incoming = patch.sourceOverrides as Record<string, boolean | null>;
        if (Object.values(incoming).some(val => val === null)) {
          const nextMap: Record<string, boolean> = { ...current.sourceOverrides };
          for (const [k, v] of Object.entries(incoming)) {
            const normKey = k.trim().toLowerCase();
            if (v === null) delete nextMap[normKey];
            else if (typeof v === 'boolean') nextMap[normKey] = v;
          }
          mergedSourceOverrides = nextMap;
        } else {
          mergedSourceOverrides = incoming;
        }
      }

      const nextConfig = normalizeNetworkProxyConfig({
        mode: nextMode,
        protocol: nextProtocol,
        host: nextHost,
        port: nextPort,
        authEnabled: patch.authEnabled !== undefined ? Boolean(patch.authEnabled) : current.authEnabled,
        username: patch.username !== undefined ? String(patch.username).trim() : current.username,
        hasPassword,
        bypass: patch.bypass !== undefined ? normalizeBypassList(patch.bypass) : current.bypass,
        sourceOverrides: mergedSourceOverrides,
        browserAndSearch:
          patch.browserAndSearch !== undefined ? Boolean(patch.browserAndSearch) : current.browserAndSearch,
        channels: patch.channels !== undefined ? Boolean(patch.channels) : current.channels,
        terminal: patch.terminal !== undefined ? Boolean(patch.terminal) : current.terminal,
      });

      const writeEdits = [
        {
          keyPath: 'desktop.networkProxy',
          value: nextConfig as unknown as Json,
          mergeStrategy: 'replace',
        },
      ];
      let writeReply: JsonObject;
      try {
        writeReply = object(
          await this.deps.request('config/batchWrite', {
            edits: writeEdits,
            ...(version ? { expectedVersion: version } : {}),
          }),
        );
      } catch (err) {
        const fresh = await this.readConfigFromEngine();
        writeReply = object(
          await this.deps.request('config/batchWrite', {
            edits: writeEdits,
            ...(fresh.version ? { expectedVersion: fresh.version } : {}),
          }),
        );
      }

      const writtenDesktop = object(object(writeReply.values).desktop);
      const persisted =
        writtenDesktop.networkProxy !== undefined
          ? normalizeNetworkProxyConfig(writtenDesktop.networkProxy)
          : nextConfig;
      if (this.cachedPassword || hasPassword) persisted.hasPassword = true;
      this.cachedConfig = persisted;

      const [system, sourceState] = await Promise.all([
        this.readSystemProxy(),
        this.inspectSourceStates(),
      ]);
      this.cachedSystem = system;
      await this.applyHostRuntime(persisted, system);
      await this.pushEngineRuntime(persisted, system, sourceState.internationalSources, {
        ...(passwordForEngine !== undefined ? { password: passwordForEngine } : {}),
        ...(clearPassword ? { clearPassword: true } : {}),
      });
      return {
        ok: true,
        config: persisted,
        system,
        connectedSources: sourceState.connectedSources,
        internationalSources: sourceState.internationalSources,
      };
    });
  }

  async testConnection(candidate?: Partial<NetworkProxyUpdatePatch>): Promise<{ ok: true; result: NetworkProxyTestResult }> {
    const [system, { config: saved }, sourceState] = await Promise.all([
      this.readSystemProxy(),
      this.readConfigFromEngine(),
      this.inspectSourceStates(),
    ]);
    this.cachedSystem = system;

    const merged = normalizeNetworkProxyConfig({
      ...saved,
      ...(candidate ?? {}),
      ...(candidate?.port !== undefined ? { port: normalizeProxyPort(candidate.port) } : {}),
    });
    const candidatePassword =
      typeof candidate?.password === 'string' && candidate.password.length > 0
        ? candidate.password
        : this.cachedPassword;

    if (merged.mode === 'manual' && (!merged.host.trim() || !merged.port)) {
      return {
        ok: true,
        result: {
          ok: false,
          effectiveProxyUrl: null,
          error: 'Enter proxy host and port before testing.',
          sources: [],
        },
      };
    }

    const endpoint = this.resolveEffectiveEndpoint(merged, system, candidatePassword);
    const effectiveProxyUrl = endpoint ? `${endpoint.protocol}://${endpoint.host}:${endpoint.port}` : null;

    const traceUrls = this.deps.traceUrls ?? DEFAULT_TRACE_URLS;
    let traceStatus = 0;
    let traceBody = '';
    let latencyMs: number | undefined;
    let lastError: string | undefined;

    for (const url of traceUrls) {
      try {
        const res = await probeHttpThroughProxy(url, endpoint, { method: 'GET', timeoutMs: 6000 });
        if (res.status >= 200 && res.status < 500) {
          traceStatus = res.status;
          traceBody = res.body;
          latencyMs = res.latencyMs;
          break;
        }
        lastError = `HTTP ${res.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    if (!traceStatus) {
      return {
        ok: true,
        result: {
          ok: false,
          effectiveProxyUrl,
          ...(lastError ? { error: lastError } : {}),
          sources: [],
        },
      };
    }

    const { ip: exitIp, country: exitCountry } = parseCloudflareTrace(traceBody);
    const probeMap = this.deps.sourceProbeUrls ?? SOURCE_PROBE_URLS;
    const activeProxiedSources = ALL_BUILTIN_MODEL_SOURCES.filter(
      source =>
        sourceState.connectedSources[source] === true &&
        effectiveUseProxyForSource(merged, source, sourceState.internationalSources) &&
        Boolean(probeMap[source]),
    );

    const sources: ProxySourceReachability[] = await Promise.all(
      activeProxiedSources.map(async (source): Promise<ProxySourceReachability> => {
        const targetUrl = probeMap[source]!;
        try {
          const res = await probeHttpThroughProxy(targetUrl, endpoint, { method: 'HEAD', timeoutMs: 5000 });
          return {
            source,
            ok: res.status > 0 && res.status < 500,
            latencyMs: res.latencyMs,
            status: res.status,
          };
        } catch (error) {
          return {
            source,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );

    return {
      ok: true,
      result: {
        ok: true,
        effectiveProxyUrl,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(exitIp ? { exitIp } : {}),
        ...(exitCountry ? { exitCountry } : {}),
        sources,
      },
    };
  }
}
