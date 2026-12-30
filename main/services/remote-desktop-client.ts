import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import type { TLSSocket } from 'node:tls';
import WebSocket from 'ws';
import { parseRetryAfter } from './retry-after';
import type { AttachmentService } from './attachments';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import {
  DESKTOP_DIRECT_HEAD_START_MS,
  DESKTOP_DIRECT_UPGRADE_INTERVAL_MS,
  DESKTOP_REMOTE_CHUNK_BYTES,
  DESKTOP_REMOTE_FRAME_LIMIT,
  DESKTOP_REMOTE_PROTOCOL_VERSION,
  DESKTOP_REMOTE_REQUEST_LIMIT,
  DESKTOP_RESUME_PROBE_BUDGET_MS,
  desktopRemoteChannelAllowed,
  desktopRemoteEventAllowed,
  desktopRemoteJson,
  parseDesktopDirectAdvertisement,
  type DesktopDirectAdvertisement,
  type DesktopDirectEndpoint,
  type DesktopRouteKind,
} from '../../contracts/desktop-remote';
import {
  DESKTOP_OPERATION_TTL_MS,
  DESKTOP_TRANSPORT_FEATURES,
  desktopOperationId,
  desktopOperationSequence,
  desktopRemoteCoalescableRead,
  desktopRemotePolicy,
  desktopRemotePriority,
  type DesktopRemotePolicy,
  type DesktopRemotePriority,
} from '../../contracts/desktop-remote-policy';
import { DesktopResponseChunks, DESKTOP_RESPONSE_CHUNK_TYPE } from './mobile/desktop-wire';
import { DIRECT_DESKTOP_WS_PATH } from './mobile/direct-server';
import { isSamePhysicalMachinePeer, localMachineIdentities, mobileDeviceId, readMobileMachineIdentifier, relayURL } from './mobile/settings';
import { responseText, socketBytes, stopSocket } from './mobile/transport';
import type { MobileAccount } from './mobile/protocol';
import { RemoteDeviceCacheStore, type CachedRemoteDeviceRow } from './remote-device-cache';
import { object, string, type JsonObject } from './service-types';

export interface RemoteDesktopClientDeps {
  configRoot: string;
  serverURL: string | (() => string);
  relayURL?: string | (() => string);
  scopeAccount?: (accountId: string) => string;
  account(): MobileAccount | undefined;
  enabled(): boolean;
  push(channel: string, value: Json): void;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  machineIdentifier?: () => Promise<string | undefined>;
  authorizationExpired?(): void;
  attachments?: Pick<AttachmentService, 'uploadPath'>;
  cache?: RemoteDeviceCacheStore;
  requestTimeoutMs?: number;
  retryDelaysMs?: number[];
  offlinePollIntervalMs?: number;
  directHeadStartMs?: number;
  directUpgradeIntervalMs?: number;
  resumeProbeBudgetMs?: number;
  prewarmLimit?: number;
}

interface Host extends CachedRemoteDeviceRow {
  relayId: string;
}

interface Identity {
  requestId: string;
  sequence: number;
  fingerprint: string;
  channel: string;
  policy: DesktopRemotePolicy;
  priority: DesktopRemotePriority;
  createdAt: number;
  detached?: boolean;
  recover: boolean;
  completed: boolean;
  bytes: number;
  value?: Json;
  error?: Error;
  instanceId?: string;
  nativeEpoch?: string;
}

interface Pending {
  requestId: string;
  fingerprint: string;
  frame: string;
  bytes: number;
  sent: boolean;
  identity: Identity;
  sentSocket?: WebSocket;
  timer: NodeJS.Timeout;
  resolve(value: Json): void;
  reject(error: Error): void;
  promise: Promise<Json>;
}

interface SendJob {
  pending: Pending;
  socket: WebSocket;
  offset: number;
  encoded?: Buffer;
}

interface Connection {
  hostId: string;
  hostMeta: Host;
  account: MobileAccount;
  clientId: string;
  controller: AbortController;
  sequence: number;
  retiredCustom: Map<string, { fingerprint: string }>;
  identities: Map<string, Identity>;
  recoveries: Map<string, string>;
  resultBytes: number;
  receipts: Map<string, number>;
  pending: Map<string, Pending>;
  pendingBytes: number;
  controlBytes: number;
  jobs: Map<string, SendJob>;
  pumping: boolean;
  responses?: DesktopResponseChunks;
  socket?: WebSocket;
  ready: boolean;
  features: JsonObject;
  routeKind: DesktopRouteKind | null;
  rttMs: number | null;
  lastInboundAt: number;
  wakeRetry?: (options?: { forceProbe?: boolean; discovered?: boolean }) => void;
  relayRetryAt?: number;
  relayOffline?: boolean;
  relayOfflineLastSeenAt?: number | null;
  failedOfflineDirectKey?: string;
  nativeResetEpoch?: string;
  nativeResetPending?: boolean;
  nativeEpoch?: string;
  nativeSequence?: number;
  terminals: Set<string>;
  retiring?: boolean;
  instanceId?: string;
  task?: Promise<void>;
  status?: string;
}

interface DialedTransport {
  socket: WebSocket;
  routeKind: DesktopRouteKind;
  rttMs: number;
  readyFrame: JsonObject;
  responses: DesktopResponseChunks;
}

const DEFAULT_OFFLINE_POLL_INTERVAL_MS = 60_000;

const PRIORITY_RANK: Record<DesktopRemotePriority, number> = {
  critical: 0,
  interactive: 1,
  background: 2,
};

function directAdvertisementKey(directAd: DesktopDirectAdvertisement | null): string | undefined {
  if (!directAd || directAd.endpoints.length === 0) return undefined;
  return JSON.stringify([
    directAd.certSha256,
    directAd.endpoints.slice(0, 4).map(ep => [ep.kind, ep.host, ep.port]),
  ]);
}

const fail = (code: string, message: string): IpcHandlerError => new IpcHandlerError(code, message);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const done = (): void => { signal.removeEventListener('abort', aborted); };
    const aborted = (): void => { done(); reject(signal.reason); };
    signal.addEventListener('abort', aborted, { once: true });
    void promise.then(value => { done(); resolve(value); }, error => { done(); reject(error); });
    if (signal.aborted) aborted();
  });
}

const sameAccount = (a: MobileAccount | undefined, b: MobileAccount | undefined): boolean =>
  !!a && !!b && a.token === b.token && a.userId === b.userId;

function verifyPinnedPeerCertificate(socket: WebSocket, expectedSha256: string): boolean {
  try {
    const tlsSocket = (socket as unknown as { _socket?: TLSSocket })._socket;
    const cert = tlsSocket && typeof tlsSocket.getPeerX509Certificate === 'function'
      ? tlsSocket.getPeerX509Certificate()
      : undefined;
    if (!cert?.raw || !/^[0-9a-f]{64}$/u.test(expectedSha256)) return false;
    const actual = createHash('sha256').update(cert.raw).digest();
    const expected = Buffer.from(expectedSha256, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Account-authenticated multi-path peer supervisor with local SQLite caching and priority multiplexing. */
export class RemoteDesktopClient {
  private readonly cache: RemoteDeviceCacheStore;
  private readonly ownsCache: boolean;
  private readonly stopped = new AbortController();
  private readonly connections = new Map<string, Connection>();
  private readonly knownHosts = new Map<string, Host>();
  private readonly inFlightReads = new Map<string, Promise<Json>>();
  private readonly admissionPromises = new Map<string, { fingerprint: string; promise: Promise<Json> }>();
  private readonly admissions = new Map<string, AbortController>();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly media = new Map<string, { hostId: string; remoteRoot: string; localRoot: string; initialPath: string; directory: boolean }>();
  private readonly backgroundWatchHosts = new Set<string>();
  private accountWatch?: NodeJS.Timeout;
  private inFlightDiscovery?: { account: MobileAccount; server: string; promise: Promise<Host[]> };
  private discoveryCooldown?: { account: MobileAccount; server: string; until: number };
  private lastAccountId: string | null = null;
  private lastServerURL: string;
  private closing?: Promise<void>;

  constructor(private readonly deps: RemoteDesktopClientDeps) {
    this.lastServerURL = this.resolveServerURL();
    this.cache = deps.cache ?? new RemoteDeviceCacheStore(deps.configRoot, deps.scopeAccount);
    this.ownsCache = !deps.cache;
  }

  private resolveServerURL(): string {
    return relayURL(typeof this.deps.serverURL === 'function' ? this.deps.serverURL() : this.deps.serverURL);
  }

  private resolveRelayURL(): string {
    const raw = this.deps.relayURL;
    if (raw === undefined) return this.resolveServerURL();
    return relayURL(typeof raw === 'function' ? raw() : raw);
  }

  private overlayHostState(row: CachedRemoteDeviceRow, connectedSet?: ReadonlySet<string>): JsonObject {
    const live = this.connections.get(row.id);
    const { relayId: _relayId, ...publicRow } = row as Host;
    return {
      ...publicRow,
      connected: connectedSet ? connectedSet.has(row.id) : false,
      status: live?.ready ? 'online' : (live?.status ?? row.status),
      routeKind: live?.ready ? live.routeKind : (row.routeKind ?? null),
      rttMs: live?.ready ? live.rttMs : (row.rttMs ?? null),
    };
  }

  private pushDevicesChanged(account: MobileAccount): void {
    if (!sameAccount(account, this.deps.account()) || !this.deps.enabled()) return;
    const connectedSet = this.cache.readConnectedHosts(account.userId);
    const source = this.knownHosts.size > 0
      ? [...this.knownHosts.values()]
      : this.cache.readDevices(account.userId);
    this.deps.push('remote-desktop:devices-changed', {
      accountId: account.userId,
      hosts: source.map(row => this.overlayHostState(row, connectedSet)),
    });
  }

  private ensureHostConnected(account: MobileAccount, hostId: string): void {
    const connected = this.cache.readConnectedHosts(account.userId);
    if (connected.has(hostId)) return;
    this.cache.setHostConnected(account.userId, hostId, true);
    this.pushDevicesChanged(account);
  }

  cachedBootstrap(): JsonObject {
    this.refreshAccount();
    const account = this.deps.account();
    const enabled = this.deps.enabled();
    if (!account?.token || !account.userId) {
      return { accountLinked: false, accountId: null, enabled, connectedHostIds: [], devices: [], activeSessions: {}, archivedSessions: {}, projectsByHost: {} };
    }
    const snapshot = this.cache.readBootstrapSnapshot(account.userId);
    const connectedSet = this.cache.readConnectedHosts(account.userId);
    const devices = Array.isArray(snapshot.devices)
      ? (snapshot.devices as CachedRemoteDeviceRow[]).map(row => this.overlayHostState(row, connectedSet))
      : [];
    const filterByConnected = <T>(record: Record<string, T>): Record<string, T> => {
      const filtered: Record<string, T> = {};
      for (const [hostId, value] of Object.entries(record)) {
        if (connectedSet.has(hostId)) filtered[hostId] = value;
      }
      return filtered;
    };
    return {
      ...snapshot,
      connectedHostIds: [...connectedSet],
      activeSessions: filterByConnected((snapshot.activeSessions as Record<string, Json[]>) ?? {}),
      archivedSessions: filterByConnected((snapshot.archivedSessions as Record<string, Json[]>) ?? {}),
      projectsByHost: filterByConnected((snapshot.projectsByHost as Record<string, JsonObject>) ?? {}),
      accountLinked: true,
      accountId: account.userId,
      enabled,
      devices,
    };
  }

  cachedRead(payload: JsonObject): JsonObject {
    this.refreshAccount();
    const account = this.deps.account();
    const hostId = string(payload.hostId);
    const channel = string(payload.channel);
    if (!account?.userId || !identifier(hostId)) return { hit: false, found: false, value: null };
    if (channel === 'session:history' || channel === 'session:history-page') {
      const rawArgs = payload.args;
      const argSessionId = Array.isArray(rawArgs)
        ? string(typeof rawArgs[0] === 'string' ? rawArgs[0] : object(rawArgs[0]).sessionId)
        : string(object(rawArgs).sessionId);
      const sessionId = argSessionId || string(payload.sessionId);
      const record = sessionId ? this.cache.readSessionHistoryRecord(account.userId, hostId, sessionId) : null;
      return { hit: record !== null, found: record !== null, value: record?.value ?? null, updatedAt: record?.updatedAt ?? 0 };
    }
    if (channel === 'projects:list' || channel === 'workspaces:list') {
      const snapshot = this.cache.readHostProjects(account.userId, hostId);
      if (!snapshot) return { hit: false, found: false, value: null };
      return {
        hit: true,
        found: true,
        updatedAt: snapshot.updatedAt,
        value: channel === 'projects:list'
          ? { roots: snapshot.projects, homeDir: snapshot.homeDir }
          : { workspaces: snapshot.workspaces },
      };
    }
    if (channel === 'git:branches' || channel === 'worktree:status') {
      const rawArgs = payload.args;
      const argWorkdir = Array.isArray(rawArgs)
        ? string(typeof rawArgs[0] === 'string' ? rawArgs[0] : object(rawArgs[0]).workdir)
        : string(object(rawArgs).workdir);
      const workdir = argWorkdir || string(payload.workdir);
      const snapshot = workdir ? this.cache.readHostGitState(account.userId, hostId, workdir) : null;
      const value = channel === 'git:branches' ? snapshot?.branches ?? null : snapshot?.worktree ?? null;
      return { hit: value !== null, found: value !== null, value, updatedAt: snapshot?.updatedAt ?? 0 };
    }
    return { hit: false, found: false, value: null };
  }

  async hosts(payload: JsonObject = {}): Promise<JsonObject> {
    this.refreshAccount();
    this.stopped.signal.throwIfAborted();
    if (payload.requestId !== undefined && !identifier(payload.requestId)) {
      throw fail('invalid_remote_request', 'The discovery request ID is invalid.');
    }
    const key = typeof payload.requestId === 'string' ? `catalog:${payload.requestId}` : undefined;
    const controller = new AbortController();
    if (key) {
      if (this.admissions.has(key)) throw fail('remote_request_mismatch', 'This discovery request is already pending.');
      this.admissions.set(key, controller);
    }
    try {
      const account = this.deps.account();
      const enabled = this.deps.enabled();
      if (!account?.token || !account.userId) return { accountLinked: false, accountId: null, enabled, hosts: [] };
      if (!enabled) return { accountLinked: true, accountId: account.userId, enabled: false, hosts: [] };
      if (payload.preferCache === true && payload.force !== true) {
        const cached = this.cache.readDevices(account.userId);
        if (cached.length > 0) {
          const connectedSet = this.cache.readConnectedHosts(account.userId);
          this.refreshHostsInBackground({ ...account });
          return {
            accountLinked: true,
            accountId: account.userId,
            enabled: true,
            cached: true,
            hosts: cached.map(row => this.overlayHostState(row, connectedSet)),
          };
        }
      }
      const rows = await this.discover({ ...account }, controller.signal, !key);
      const connectedSet = this.cache.readConnectedHosts(account.userId);
      return {
        accountLinked: true,
        accountId: account.userId,
        enabled: true,
        cached: false,
        hosts: rows.map(row => this.overlayHostState(row, connectedSet)),
      };
    } finally {
      if (key && this.admissions.get(key) === controller) this.admissions.delete(key);
    }
  }

  private refreshHostsInBackground(account: MobileAccount): void {
    void this.track(
      this.discover(account, this.stopped.signal, true)
        .then(rows => {
          if (!sameAccount(account, this.deps.account()) || !this.deps.enabled()) return;
          const connectedSet = this.cache.readConnectedHosts(account.userId);
          this.deps.push('remote-desktop:devices-changed', {
            accountId: account.userId,
            hosts: rows.map(row => this.overlayHostState(row, connectedSet)),
          });
        })
        .catch(() => {}),
    );
  }

  /**
   * Maintain background peer connections for hosts with active Bot Workers
   * without adding those hosts to the user's sidebar connected-hosts list.
   */
  setBackgroundWatchHosts(hostIds: readonly string[]): void {
    const next = new Set<string>();
    for (const raw of hostIds) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (id && id !== 'local' && identifier(id)) next.add(id);
    }
    const removed: string[] = [];
    for (const prev of this.backgroundWatchHosts) {
      if (!next.has(prev)) removed.push(prev);
    }
    this.backgroundWatchHosts.clear();
    for (const id of next) this.backgroundWatchHosts.add(id);

    if (this.stopped.signal.aborted || !this.deps.enabled()) return;
    const account = this.deps.account();
    if (!account?.token || !account.userId) return;
    const connectedSet = this.cache.readConnectedHosts(account.userId);

    for (const hostId of removed) {
      if (connectedSet.has(hostId)) continue;
      const conn = this.connections.get(hostId);
      if (!conn) continue;
      if (conn.pending.size === 0 && conn.jobs.size === 0 && conn.terminals.size === 0) {
        this.retire(conn, fail('remote_disconnected', 'Background watch ended for this computer.'));
      }
    }

    const missingDiscovery: string[] = [];
    for (const hostId of this.backgroundWatchHosts) {
      if (this.connections.has(hostId)) continue;
      const known = this.knownHosts.get(hostId);
      if (known && known.status === 'online' && known.features.desktopSessions === 1) {
        this.ensureSupervisedConnection(account, known);
      } else {
        missingDiscovery.push(hostId);
      }
    }
    if (missingDiscovery.length > 0) {
      void this.track(
        this.discover(account, this.stopped.signal, false)
          .then(rows => {
            if (this.stopped.signal.aborted || !sameAccount(account, this.deps.account()) || !this.deps.enabled()) return;
            for (const row of rows) {
              if (!this.backgroundWatchHosts.has(row.id) || this.connections.has(row.id)) continue;
              if (row.status === 'online' && row.features.desktopSessions === 1) {
                this.ensureSupervisedConnection(account, row);
              }
            }
          })
          .catch(() => {}),
      );
    }
  }

  hostConnectionStatus(hostId: string): 'online' | 'reconnecting' | 'offline' {
    const conn = this.connections.get(hostId);
    if (!conn) return 'offline';
    if (conn.ready) return 'online';
    if (conn.status === 'online' || conn.status === 'reconnecting' || conn.status === 'offline') {
      return conn.status;
    }
    return 'reconnecting';
  }

  knownHostName(hostId: string): string | null {
    const known = this.knownHosts.get(hostId)?.name;
    if (known && known.trim()) return known.trim();
    const connName = this.connections.get(hostId)?.hostMeta?.name;
    if (connName && connName.trim()) return connName.trim();
    const account = this.deps.account();
    if (account?.userId) {
      const cached = this.cache.readDevices(account.userId).find(row => row.id === hostId)?.name;
      if (cached && cached.trim()) return cached.trim();
    }
    return null;
  }

  /** Computers explicitly connected on this machine or watched by active Bot Workers maintain background peer links. */
  private prewarmEligibleHosts(account: MobileAccount, rows: readonly Host[]): void {
    const limit = this.deps.prewarmLimit ?? 3;
    if (this.stopped.signal.aborted || !this.deps.enabled()) return;
    const connectedSet = this.cache.readConnectedHosts(account.userId);
    for (const host of rows) {
      if (
        this.backgroundWatchHosts.has(host.id)
        && host.status === 'online'
        && host.features.desktopSessions === 1
        && !this.connections.has(host.id)
      ) {
        this.ensureSupervisedConnection(account, host);
      }
    }
    if (limit <= 0 || connectedSet.size === 0) return;
    const candidates = rows.filter(
      host => connectedSet.has(host.id) && host.status === 'online' && host.features.desktopSessions === 1 && !this.connections.has(host.id),
    );
    let started = this.connections.size;
    for (const host of candidates) {
      if (started >= limit) break;
      this.ensureSupervisedConnection(account, host);
      started++;
    }
  }

  private ensureSupervisedConnection(account: MobileAccount, host: Host): Connection {
    let connection = this.connections.get(host.id);
    if (connection) {
      connection.hostMeta = host;
      return connection;
    }
    connection = {
      hostId: host.id,
      hostMeta: host,
      account: { ...account },
      clientId: randomUUID(),
      controller: new AbortController(),
      sequence: 0,
      retiredCustom: new Map(),
      identities: new Map(),
      recoveries: new Map(),
      receipts: new Map(),
      resultBytes: 0,
      pending: new Map(),
      pendingBytes: 0,
      controlBytes: 0,
      jobs: new Map(),
      pumping: false,
      features: {},
      ready: false,
      routeKind: null,
      rttMs: null,
      lastInboundAt: Date.now(),
      terminals: new Set(),
    };
    this.connections.set(host.id, connection);
    // Authentication changes are pushed. Check external changes only while connected.
    if (!this.accountWatch) {
      this.accountWatch = setInterval(() => this.refreshAccount(), 5000);
      this.accountWatch.unref();
    }
    const current = connection;
    current.task = this.supervise(current, host);
    void this.track(current.task);
    return current;
  }

  async reconnect(payload: JsonObject = {}): Promise<JsonObject> {
    const account = this.requireAccount();
    const hostId = string(payload.hostId);
    if (hostId && !identifier(hostId)) throw fail('invalid_remote_request', 'The computer identifier is invalid.');
    if (hostId && payload.connect !== false) {
      this.ensureHostConnected(account, hostId);
    }
    const targets = hostId ? [hostId] : [...this.connections.keys()];
    for (const id of targets) {
      const existing = this.connections.get(id);
      if (existing) {
        existing.wakeRetry?.({ forceProbe: true });
        if (existing.socket) {
          try { existing.socket.terminate(); } catch { /* Socket already closed. */ }
        }
      } else if (hostId) {
        const rows = await this.discover(account, this.stopped.signal, false);
        const found = rows.find(row => row.id === hostId);
        if (!found) throw fail('remote_host_not_found', 'The computer is not available on this account.');
        this.ensureSupervisedConnection(account, found);
      }
    }
    return { ok: true };
  }

  /** Probe every live socket on OS wake and immediately recycle half-open dead transports. */
  onSystemResume(): void {
    if (this.stopped.signal.aborted || !this.deps.enabled()) return;
    const budgetMs = Math.min(2500, Math.max(250, this.deps.resumeProbeBudgetMs ?? DESKTOP_RESUME_PROBE_BUDGET_MS));
    for (const connection of this.connections.values()) {
      connection.wakeRetry?.({ forceProbe: true });
      const socket = connection.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) continue;
      const beforeInbound = connection.lastInboundAt;
      try {
        socket.ping();
        socket.send(JSON.stringify({ type: 'desktop_ping', ts: Date.now() }));
      } catch {
        socket.terminate();
        continue;
      }
      const probeTimer = setTimeout(() => {
        if (connection.socket === socket && connection.lastInboundAt <= beforeInbound) {
          connection.wakeRetry?.({ forceProbe: true });
          socket.terminate();
        }
      }, budgetMs);
      probeTimer.unref();
    }
  }

  invoke(payload: JsonObject): Promise<Json> {
    const hostId = payload.hostId;
    const channel = payload.channel;
    const explicitId = payload.requestId;
    const explicitPriority = payload.priority === 'critical' || payload.priority === 'interactive' || payload.priority === 'background'
      ? payload.priority
      : undefined;
    let args: Json[];
    try {
      args = JSON.parse(JSON.stringify(payload.args)) as Json[];
    } catch {
      return Promise.reject(fail('invalid_remote_request', 'The remote desktop arguments are invalid.'));
    }
    if (!identifier(hostId) || typeof channel !== 'string' || !desktopRemoteChannelAllowed(channel)
      || (explicitId !== undefined && !identifier(explicitId)) || !Array.isArray(args) || args.length > 16 || !desktopRemoteJson(args)) {
      return Promise.reject(fail('invalid_remote_request', 'The remote desktop request is invalid.'));
    }
    const intent = JSON.stringify({ channel, args });
    const fingerprint = createHash('sha256').update(intent).digest('hex');
    const policy = desktopRemotePolicy(channel, args);
    const priority = desktopRemotePriority(channel, args, explicitPriority);
    if (Buffer.byteLength(intent) > DESKTOP_REMOTE_REQUEST_LIMIT - 512) {
      return Promise.reject(fail('remote_request_too_large', 'The remote desktop request is too large.'));
    }

    const coalesceKey = explicitId === undefined && desktopRemoteCoalescableRead(channel)
      ? `${hostId}:${fingerprint}`
      : undefined;
    if (coalesceKey) {
      const shared = this.inFlightReads.get(coalesceKey);
      if (shared) return shared;
    }

    const admissionKey = typeof explicitId === 'string' ? `${hostId}:${explicitId}` : undefined;
    const admission = new AbortController();
    if (admissionKey) {
      if (this.admissions.has(admissionKey)) {
        const existing = this.admissionPromises.get(admissionKey);
        if (existing?.fingerprint === fingerprint) {
          const current = this.connections.get(hostId)?.pending.get(String(explicitId));
          if (current) current.identity.detached = false;
          return existing.promise;
        }
        return Promise.reject(fail('desktop_request_mismatch', 'This request ID is already pending with different arguments.'));
      }
      this.admissions.set(admissionKey, admission);
    }

    const operation = this.track((async () => {
      try {
        const account = this.requireAccount();
        admission.signal.throwIfAborted();
        if (
          channel === 'session:new'
          || channel === 'device-projects:add'
          || channel === 'device-projects:register-target'
          || channel === 'device-projects:clone'
        ) {
          this.ensureHostConnected(account, hostId);
        }
        let connection = this.connections.get(hostId);
        if (!connection) {
          let host = this.knownHosts.get(hostId);
          if (!host || host.status !== 'online') {
            const rows = await this.discover(account, admission.signal, false);
            host = rows.find(row => row.id === hostId);
          }
          if (!host) throw fail('remote_host_not_found', 'The computer is not available on this account.');
          if (host.status !== 'online' && !parseDesktopDirectAdvertisement(host.features.desktopDirect)) {
            throw fail('remote_host_offline', 'The remote computer is offline or reconnecting.');
          }
          if (host.features.desktopSessions !== 1) {
            throw fail('remote_desktop_unsupported', 'Update the remote computer to create and control desktop conversations.');
          }
          if (policy !== 'read' && host.features.desktopControlSafety !== 1) {
            throw fail('remote_control_update_required', 'Update the remote computer before starting or controlling conversations. Its read-only history remains available.');
          }
          this.checkAccount(account);
          connection = this.ensureSupervisedConnection(account, host);
        }
        admission.signal.throwIfAborted();
        this.checkAccount(connection.account);
        if (policy !== 'read' && connection.ready && (connection.features.resultReceipts !== 1 || connection.features.controlPriority !== 1)) {
          throw fail('remote_control_update_required', 'Update the remote computer before starting or controlling conversations. Its read-only history remains available.');
        }
        this.pruneIdentities(connection);
        if (payload.newOperation === true) {
          const priorId = connection.recoveries.get(fingerprint);
          const prior = priorId ? connection.identities.get(priorId) : undefined;
          if (prior) {
            prior.recover = false;
            prior.completed = true;
            prior.error = fail('remote_operation_abandoned', 'A fresh operation was explicitly requested.');
            connection.recoveries.delete(fingerprint);
          }
        }
        const recoveryId = policy !== 'read' && explicitId === undefined && payload.newOperation !== true
          ? connection.recoveries.get(fingerprint)
          : undefined;
        const requestId = explicitId ?? recoveryId ?? desktopOperationId(connection.clientId, ++connection.sequence);
        const retired = connection.retiredCustom.get(requestId);
        if (retired) {
          throw fail(
            retired.fingerprint === fingerprint ? 'remote_result_expired' : 'desktop_request_mismatch',
            'This operation was already confirmed and cannot be submitted again.',
          );
        }
        let identity = connection.identities.get(requestId);
        if (identity && identity.fingerprint !== fingerprint) {
          throw fail('desktop_request_mismatch', 'This request ID was already used with different arguments.');
        }
        if (identity?.completed) {
          if (this.nativeChannel(identity.channel) && identity.nativeEpoch !== connection.nativeEpoch) {
            throw fail('native_owner_replaced', 'The previous terminal belongs to an expired transport; reopen it before retrying.');
          }
          if (identity.instanceId && identity.instanceId !== connection.instanceId) {
            throw fail('remote_outcome_unknown', 'The remote computer restarted. Inspect its conversation before starting a fresh operation.');
          }
          if (identity.recover) {
            identity.detached = false;
            identity.recover = false;
            connection.recoveries.delete(fingerprint);
          }
          if (identity.error) throw identity.error;
          return this.localMediaValue(hostId, JSON.stringify({ channel }), identity.value ?? null);
        }
        const previous = connection.pending.get(requestId);
        if (previous) {
          previous.identity.detached = false;
          return previous.promise;
        }
        const activePeers = [...connection.pending.values()].filter(row => (row.identity.policy === 'control') === (policy === 'control'));
        if (activePeers.length >= (policy === 'control' ? 16 : 64)
          || (policy === 'control'
            ? connection.controlBytes + Buffer.byteLength(intent) + 512 > 1024 * 1024
            : connection.pendingBytes + Buffer.byteLength(intent) + 512 > 128 * 1024 * 1024)) {
          throw fail('remote_queue_full', 'Too many pending remote desktop requests.');
        }
        if (!identity) {
          if (policy !== 'read' && explicitId !== undefined && desktopOperationSequence(connection.clientId, String(explicitId)) === undefined && connection.retiredCustom.size >= 4096) {
            throw fail('remote_identity_capacity', 'The assigned operation identity ledger is full; use a fresh generated operation identity.');
          }
          const oldSequence = desktopOperationSequence(connection.clientId, requestId);
          if (oldSequence !== undefined && oldSequence <= connection.sequence && requestId !== desktopOperationId(connection.clientId, connection.sequence)) {
            throw fail('remote_result_expired', 'This operation was already confirmed; its retained result expired. Inspect the conversation instead of replaying it.');
          }
          const unresolved = [...connection.identities.values()].filter(value => !value.completed && value.policy !== 'read');
          if (policy !== 'read' && unresolved.filter(value => (value.policy === 'control') === (policy === 'control')).length >= (policy === 'control' ? 32 : 64)) {
            throw fail('remote_queue_full', 'Resolve the unconfirmed operations before starting more work.');
          }
          identity = {
            requestId,
            sequence: oldSequence ?? ++connection.sequence,
            fingerprint,
            channel,
            policy,
            priority,
            createdAt: Date.now(),
            recover: false,
            completed: false,
            bytes: 0,
          };
          connection.identities.set(requestId, identity);
        }
        const frame = JSON.stringify({ type: 'desktop_invoke', requestId, channel, args, operationSeq: identity.sequence, priority });
        const bytes = Buffer.byteLength(frame);
        const peers = [...connection.pending.values()].filter(row => (row.identity.policy === 'control') === (policy === 'control'));
        if (peers.length >= (policy === 'control' ? 16 : 64)
          || (policy === 'control' ? connection.controlBytes + bytes > 1024 * 1024 : connection.pendingBytes + bytes > 128 * 1024 * 1024)) {
          throw fail('remote_queue_full', 'Too many pending remote desktop requests.');
        }
        let resolve!: (value: Json) => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<Json>((yes, no) => { resolve = yes; reject = no; });
        const current = connection;
        const timer = setTimeout(() => this.expire(current, requestId), this.deps.requestTimeoutMs ?? 60_000);
        timer.unref();
        current.pending.set(requestId, { requestId, fingerprint, frame, bytes, sent: false, identity, timer, resolve, reject, promise });
        if (policy === 'control') current.controlBytes += bytes;
        else current.pendingBytes += bytes;
        if (!current.ready) current.wakeRetry?.({ forceProbe: true });
        this.flush(current);
        const value = await promise;
        this.recordReadCache(account.userId, hostId, channel, args, value);
        return value;
      } finally {
        if (admissionKey && this.admissions.get(admissionKey) === admission) {
          this.admissions.delete(admissionKey);
          this.admissionPromises.delete(admissionKey);
        }
        if (coalesceKey) this.inFlightReads.delete(coalesceKey);
      }
    })());

    if (admissionKey) this.admissionPromises.set(admissionKey, { fingerprint, promise: operation });
    if (coalesceKey) this.inFlightReads.set(coalesceKey, operation);
    return operation;
  }

  private recordReadCache(userId: string, hostId: string, channel: string, args: readonly Json[], value: Json): void {
    if (!userId || !hostId) return;
    if ((channel === 'session:list' || channel === 'session:list-archived') && Array.isArray(value)) {
      this.cache.writeHostSessions(userId, hostId, channel, value);
      return;
    }
    if (channel === 'session:history' && value && typeof value === 'object') {
      const sessionId = string(object(args[0]).sessionId);
      if (sessionId) this.cache.writeSessionHistory(userId, hostId, sessionId, value);
      return;
    }
    if (channel === 'session:history-page' && value && typeof value === 'object') {
      const argObj = object(args[0]);
      const sessionId = string(argObj.sessionId);
      const cursor = string(argObj.cursor);
      const itemsView = string(argObj.itemsView);
      if (sessionId && !cursor && (!itemsView || itemsView === 'full')) {
        this.cache.writeSessionHistory(userId, hostId, sessionId, value);
      }
      return;
    }
    if (channel === 'projects:list' && value && typeof value === 'object') {
      const roots = Array.isArray(object(value).roots) ? (object(value).roots as Json[]) : [];
      this.cache.writeHostProjects(userId, hostId, { projects: roots });
      return;
    }
    if (channel === 'workspaces:list' && value && typeof value === 'object') {
      const workspaces = Array.isArray(object(value).workspaces) ? (object(value).workspaces as Json[]) : [];
      this.cache.writeHostProjects(userId, hostId, { workspaces });
      return;
    }
    if (channel === 'device-projects:context' && value && typeof value === 'object') {
      const row = object(value);
      const projects = Array.isArray(row.projects) ? (row.projects as Json[]) : undefined;
      const workspaces = Array.isArray(row.workspaces) ? (row.workspaces as Json[]) : undefined;
      const homeDir = typeof row.homeDir === 'string' ? row.homeDir : undefined;
      this.cache.writeHostProjects(userId, hostId, { projects, workspaces, homeDir });
      return;
    }
    if ((channel === 'git:branches' || channel === 'worktree:status') && value && typeof value === 'object') {
      const argObj = object(args[0]);
      const workdir = string(argObj.workdir || argObj.dir || argObj.path);
      if (workdir) {
        this.cache.writeHostGitState(
          userId,
          hostId,
          workdir,
          channel === 'git:branches' ? { branches: value } : { worktree: value },
        );
      }
    }
  }

  /** Cancellation is explicit for reads; admitted mutations keep their recoverable outcome. */
  cancel(payload: JsonObject): JsonObject {
    if ((payload.hostId !== null && !identifier(payload.hostId)) || !identifier(payload.requestId)) {
      throw fail('invalid_remote_request', 'The cancellation request is invalid.');
    }
    const key = payload.hostId === null ? `catalog:${payload.requestId}` : `${payload.hostId}:${payload.requestId}`;
    this.admissions.get(key)?.abort(fail('remote_request_cancelled', 'The remote request was cancelled.'));
    if (payload.hostId === null) return { ok: true };
    const connection = this.connections.get(payload.hostId);
    const pending = connection?.pending.get(payload.requestId);
    if (!connection || !pending) return { ok: true };
    if (pending.identity.policy !== 'read' && pending.sent) {
      return { ok: false, error: 'Inspect the unconfirmed operation before retrying.', code: 'remote_outcome_unknown' };
    }
    this.cancelWire(connection, pending.requestId);
    this.finish(connection, pending.requestId, undefined, fail('remote_request_cancelled', 'The remote request was cancelled.'), false);
    return { ok: true };
  }

  private cancelWire(connection: Connection, requestId: string): void {
    connection.responses?.drop(requestId);
    if (connection.features.readCancellation === 1 && connection.socket?.readyState === WebSocket.OPEN) {
      try { connection.socket.send(JSON.stringify({ type: 'desktop_cancel', requestId })); }
      catch { connection.socket.terminate(); }
    }
  }

  private expire(connection: Connection, requestId: string): void {
    const pending = connection.pending.get(requestId);
    if (!pending) return;
    if (!pending.sent || pending.identity.policy === 'read') this.cancelWire(connection, requestId);
    if (pending.sent && pending.identity.policy !== 'read') {
      pending.identity.recover = true;
      connection.recoveries.set(pending.fingerprint, requestId);
    }
    this.finish(
      connection,
      requestId,
      undefined,
      fail(
        'remote_request_timeout',
        pending.sent && pending.identity.policy !== 'read'
          ? 'The remote computer did not confirm this operation. Retry to recover its original result; it will not be submitted again.'
          : 'The remote request timed out before confirmation.',
      ),
      false,
    );
  }

  private pruneIdentities(connection: Connection): void {
    for (const [id, row] of connection.identities) {
      if (!connection.pending.has(id) && row.completed && !row.recover) {
        if (Date.now() - row.createdAt <= DESKTOP_OPERATION_TTL_MS && connection.identities.size <= 256 && connection.resultBytes <= 16 * 1024 * 1024) {
          continue;
        }
        connection.identities.delete(id);
        connection.resultBytes -= row.bytes;
        if (row.policy !== 'read' && desktopOperationSequence(connection.clientId, id) === undefined) {
          connection.retiredCustom.set(id, { fingerprint: row.fingerprint });
        }
        if (connection.recoveries.get(row.fingerprint) === id) connection.recoveries.delete(row.fingerprint);
      }
    }
  }

  /** A renderer replacement releases only its transient remote native owners. */
  releaseNative(): JsonObject {
    for (const connection of this.connections.values()) {
      for (const pending of [...connection.pending.values()]) {
        if (this.nativeChannel(pending.identity.channel)) {
          this.cancelWire(connection, pending.requestId);
          pending.identity.recover = false;
          connection.recoveries.delete(pending.fingerprint);
          this.finish(connection, pending.requestId, undefined, fail('native_owner_replaced', 'The source window released its remote native resources.'), false);
        } else if (pending.sent && pending.identity.policy !== 'read') {
          pending.identity.detached = true;
          pending.identity.recover = true;
          connection.recoveries.set(pending.fingerprint, pending.requestId);
        }
      }
      for (const identity of connection.identities.values()) {
        if (this.nativeChannel(identity.channel)) {
          connection.resultBytes -= identity.bytes;
          identity.bytes = 0;
          identity.value = undefined;
          identity.completed = true;
          identity.recover = false;
          identity.error = fail('native_owner_replaced', 'The source window released its remote native resources.');
          connection.recoveries.delete(identity.fingerprint);
        }
      }
      connection.terminals.clear();
      const epoch = connection.nativeEpoch;
      connection.nativeEpoch = undefined;
      connection.nativeSequence = 0;
      if (connection.nativeResetPending) continue;
      connection.nativeResetPending = true;
      connection.nativeResetEpoch = epoch;
      const socket = connection.socket;
      if (socket?.readyState === WebSocket.OPEN) this.sendNativeReset(connection);
    }
    return { ok: true };
  }

  private sendNativeReset(connection: Connection): void {
    const socket = connection.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    const epoch = connection.nativeResetEpoch ?? connection.nativeEpoch;
    connection.nativeEpoch = undefined;
    connection.nativeSequence = 0;
    if (connection.features.nativeReset === 1) {
      socket.send(JSON.stringify({ type: 'desktop_native_reset', nativeEpoch: epoch }));
    } else {
      socket.send(JSON.stringify({ type: 'desktop_disconnect' }), () => {
        connection.nativeResetPending = false;
        connection.nativeResetEpoch = undefined;
        if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'source window replaced');
      });
    }
  }

  private nativeChannel(channel: string): boolean {
    return channel.startsWith('terminal:') || channel.startsWith('engine:workspaceFileSearch');
  }

  disconnect(input?: string | { hostId?: string; forget?: boolean }): JsonObject {
    const hostId = typeof input === 'string' ? input : string(input?.hostId) || undefined;
    const forget = typeof input === 'object' && input !== null && Boolean(hostId) && input.forget !== false;
    for (const connection of [...this.connections.values()]) {
      if (!hostId || connection.hostId === hostId) {
        this.retire(connection, fail('remote_disconnected', 'The remote desktop connection was closed.'));
      }
    }
    if (forget && hostId) {
      const account = this.deps.account();
      if (account?.userId) {
        this.cache.clearHostData(account.userId, hostId);
        this.pushDevicesChanged(account);
      }
    }
    return { ok: true };
  }

  refreshAccount(): void {
    const current = this.deps.account();
    const currentId = current?.token && current.userId ? current.userId : null;
    const currentServerURL = this.resolveServerURL();
    const serverChanged = currentServerURL !== this.lastServerURL;
    if (serverChanged || (this.lastAccountId && this.lastAccountId !== currentId)) {
      this.knownHosts.clear();
      this.inFlightReads.clear();
      this.inFlightDiscovery = undefined;
    }
    this.lastAccountId = currentId;
    this.lastServerURL = currentServerURL;
    for (const connection of [...this.connections.values()]) {
      if (serverChanged || !this.deps.enabled() || !sameAccount(connection.account, current)) {
        this.retire(connection, fail('account_changed', 'The account or remote access setting changed.'));
      }
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    clearInterval(this.accountWatch);
    for (const controller of this.admissions.values()) {
      controller.abort(fail('remote_client_closed', 'Remote desktop communication is closed.'));
    }
    this.admissions.clear();
    this.inFlightReads.clear();
    this.stopped.abort(fail('remote_client_closed', 'Remote desktop communication is closed.'));
    this.disconnect();
    return (this.closing = (async () => {
      while (this.jobs.size) await Promise.allSettled([...this.jobs]);
      if (this.ownsCache) this.cache.close();
    })());
  }

  private requireAccount(): MobileAccount {
    this.refreshAccount();
    this.stopped.signal.throwIfAborted();
    const account = this.deps.account();
    if (!account?.token || !account.userId) throw fail('account_required', 'Sign in to use another computer.');
    if (!this.deps.enabled()) throw fail('remote_desktop_disabled', 'Remote access is disabled on this computer.');
    return { ...account };
  }

  private checkAccount(account: MobileAccount): void {
    this.stopped.signal.throwIfAborted();
    if (!this.deps.enabled() || !sameAccount(account, this.deps.account())) {
      throw fail('account_changed', 'The account or remote access setting changed.');
    }
  }

  private track<T>(job: Promise<T>): Promise<T> {
    this.jobs.add(job);
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
    return job;
  }

  private async discover(account: MobileAccount, signal: AbortSignal, coalesce = false): Promise<Host[]> {
    const server = this.resolveServerURL();
    const cooldown = this.discoveryCooldown;
    if (cooldown && cooldown.server === server && sameAccount(cooldown.account, account) && cooldown.until > Date.now()) {
      throw fail('remote_discovery_failed', 'Device discovery is temporarily rate limited.');
    }
    if (coalesce && this.inFlightDiscovery?.server === server && sameAccount(this.inFlightDiscovery.account, account)) {
      return abortable(this.inFlightDiscovery.promise, signal);
    }
    const task = this.discoverUncoalesced(account, coalesce ? this.stopped.signal : signal);
    if (coalesce) {
      const holder = { account: { ...account }, server, promise: task };
      this.inFlightDiscovery = holder;
      const clear = () => {
        if (this.inFlightDiscovery === holder) this.inFlightDiscovery = undefined;
      };
      void task.then(clear, clear);
    }
    return coalesce ? abortable(task, signal) : task;
  }

  private async discoverUncoalesced(account: MobileAccount, signal: AbortSignal): Promise<Host[]> {
    this.checkAccount(account);
    const cancelled = new AbortController();
    const combined = AbortSignal.any([signal, this.stopped.signal, cancelled.signal, AbortSignal.timeout(this.deps.requestTimeoutMs ?? 30_000)]);
    const watcher = setInterval(() => {
      try { this.checkAccount(account); } catch (error) { cancelled.abort(error); }
    }, 50);
    watcher.unref();
    try {
      const platform = this.deps.platform ?? process.platform;
      const readMachine = this.deps.machineIdentifier ?? (() => readMobileMachineIdentifier(platform));
      const localId = await abortable(
        mobileDeviceId(this.deps.configRoot, account.userId, platform, readMachine),
        combined,
      );
      const machineId = await abortable(readMachine().catch(() => undefined), combined);
      const localMachine = localMachineIdentities(account.userId, platform, machineId);
      combined.throwIfAborted();
      this.checkAccount(account);
      const server = this.resolveServerURL();
      const response = await abortable((this.deps.fetch ?? fetch)(server + '/api/mobile/devices', {
        headers: { authorization: 'Bearer ' + account.token, 'x-klaus-device-id': localId, accept: 'application/json' },
        redirect: 'error',
        signal: combined,
      }), combined);
      this.checkAccount(account);
      if (server !== this.resolveServerURL()) throw fail('account_changed', 'The account server changed.');
      if (response.status === 401) {
        void response.body?.cancel();
        this.deps.authorizationExpired?.();
        throw fail('account_unauthorized', 'Account authorization expired. Sign in again.');
      }
      if (!response.ok || response.redirected) {
        void response.body?.cancel();
        const until = parseRetryAfter(response.headers.get('retry-after')) ?? (response.status === 429 ? Date.now() + 60_000 : undefined);
        if (until) this.discoveryCooldown = { account: { ...account }, server, until };
        // Carry the status: a policy gateway refusing the account domain and an
        // account server failing internally both land here, and only the status
        // tells them apart.
        throw fail('remote_discovery_failed', `Could not load the computers on your account (HTTP ${response.status}).`);
      }
      const raw = object(JSON.parse(await abortable(responseText(response, 512 * 1024), combined)));
      combined.throwIfAborted();
      this.checkAccount(account);
      if (!Array.isArray(raw.devices) || raw.devices.length > 64) {
        throw fail('invalid_remote_response', 'The account returned an invalid device list.');
      }
      const result: Host[] = [];
      const seen = new Set<string>();
      for (const entry of raw.devices) {
        const row = object(entry);
        const id = string(row.id) || string(row.deviceId);
        if (!identifier(id) || seen.has(id)) continue;
        const features = object(row.features);
        if (isSamePhysicalMachinePeer(id, features, localId, localMachine)) continue;
        seen.add(id);
        if (!desktopRemoteJson(features)) continue;
        const name = typeof row.name === 'string' ? row.name : '';
        const relayId = typeof row.relayId === 'string' ? row.relayId : '';
        const previous = this.knownHosts.get(id);
        const host: Host = {
          id,
          name: name.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim().slice(0, 120) || 'Klaus Desktop',
          status: ['online', 'reconnecting', 'offline'].includes(string(row.status)) ? string(row.status) : 'offline',
          features,
          platform: typeof row.platform === 'string' ? row.platform.slice(0, 32) : null,
          appVersion: typeof row.appVersion === 'string' ? row.appVersion.slice(0, 64) : null,
          lastSeenAt: typeof row.lastSeenAt === 'number' && Number.isFinite(row.lastSeenAt) ? row.lastSeenAt : null,
          relayId: /^[A-Za-z0-9_-]{12,128}$/u.test(relayId) ? relayId : '',
          routeKind: previous?.routeKind ?? null,
          rttMs: previous?.rttMs ?? null,
        };
        this.knownHosts.set(id, host);
        const activeConnection = this.connections.get(id);
        if (activeConnection) {
          activeConnection.hostMeta = host;
          if (!activeConnection.ready) {
            const directKey = directAdvertisementKey(parseDesktopDirectAdvertisement(host.features.desktopDirect));
            const directBecameAvailable = Boolean(directKey && directKey !== activeConnection.failedOfflineDirectKey);
            const relayBecameReachable = host.status !== 'offline' && (
              !activeConnection.relayOffline
              || activeConnection.relayOfflineLastSeenAt == null
              || (host.lastSeenAt !== null && host.lastSeenAt > activeConnection.relayOfflineLastSeenAt)
            );
            if (directBecameAvailable || relayBecameReachable) {
              activeConnection.wakeRetry?.({ discovered: true });
            }
          }
        }
        result.push(host);
      }
      this.cache.writeDevices(account.userId, result.map(({ relayId: _r, ...cached }) => cached));
      this.cache.pruneMissingHosts(account.userId, seen);
      this.prewarmEligibleHosts(account, result);
      return result;
    } finally {
      clearInterval(watcher);
    }
  }

  private async supervise(connection: Connection, initial: Host): Promise<void> {
    let host = initial;
    let attempt = 0;
    const signal = AbortSignal.any([this.stopped.signal, connection.controller.signal]);
    while (!signal.aborted) {
      let readyAt: number | undefined;
      try {
        this.checkAccount(connection.account);
        const rawDirectAd = parseDesktopDirectAdvertisement(host.features.desktopDirect);
        const directKey = directAdvertisementKey(rawDirectAd);
        if (!host.relayId && !rawDirectAd) {
          throw fail('invalid_remote_response', 'The account returned an invalid computer address.');
        }
        const hostOffline = host.status === 'offline';
        const relaySuppressed = hostOffline || Boolean(connection.relayOffline);
        const directSuppressed = hostOffline && Boolean(directKey && connection.failedOfflineDirectKey === directKey);
        const effectiveDirectAd = directSuppressed ? null : rawDirectAd;
        const allowRelay = !relaySuppressed && Boolean(host.relayId);
        const canDialNow = Boolean((effectiveDirectAd && effectiveDirectAd.endpoints.length > 0) || allowRelay);
        if (canDialNow) {
          this.status(connection, attempt ? 'reconnecting' : 'connecting');
          try {
            const dialed = await this.raceTransport(connection, host, effectiveDirectAd, allowRelay, signal);
            connection.relayOffline = false;
            connection.relayOfflineLastSeenAt = undefined;
            connection.failedOfflineDirectKey = undefined;
            readyAt = performance.now();
            await this.runActiveTransport(connection, host, dialed, signal);
          } catch (dialError) {
            if (hostOffline && directKey) {
              connection.failedOfflineDirectKey = directKey;
            }
            throw dialError;
          }
        } else {
          this.status(connection, 'offline');
        }
      } catch (error) {
        if (signal.aborted) break;
        const nextState = host.status === 'offline' || connection.relayOffline ? 'offline' : 'reconnecting';
        this.status(connection, nextState, error instanceof Error ? error.message : 'The remote connection failed.');
      }
      if (signal.aborted) break;
      if (readyAt !== undefined && performance.now() - readyAt >= 15_000) attempt = 0;
      connection.ready = false;
      connection.routeKind = null;
      const waitingForPresence = host.status === 'offline' || Boolean(connection.relayOffline);
      this.status(connection, waitingForPresence ? 'offline' : 'reconnecting');

      let backoff: number;
      if (waitingForPresence) {
        const pollBase = this.deps.offlinePollIntervalMs ?? DEFAULT_OFFLINE_POLL_INTERVAL_MS;
        backoff = this.deps.offlinePollIntervalMs !== undefined
          ? pollBase
          : pollBase * (0.85 + Math.random() * 0.15);
      } else {
        const delays = this.deps.retryDelaysMs ?? [500, 1500, 4000, 12_000, 30_000];
        const base = delays[Math.min(attempt++, delays.length - 1)] ?? 30_000;
        backoff = this.deps.retryDelaysMs ? base : base * (0.75 + Math.random() * 0.25);
      }
      const serverWait = (connection.relayRetryAt ?? 0) - Date.now();
      const delayMs = Math.min(2_147_483_647, Math.max(backoff, serverWait));

      let wakeReason: { forceProbe?: boolean; discovered?: boolean } | undefined;
      await new Promise<void>(resolve => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          if (connection.wakeRetry === wake) connection.wakeRetry = undefined;
          resolve();
        };
        const wake = (options?: { forceProbe?: boolean; discovered?: boolean }): void => {
          if ((connection.relayRetryAt ?? 0) <= Date.now()) {
            wakeReason = options ?? { forceProbe: true };
            done();
          }
        };
        connection.wakeRetry = wake;
        const timer = setTimeout(done, delayMs);
        timer.unref();
        signal.addEventListener('abort', done, { once: true });
      });
      if (signal.aborted) break;

      if (wakeReason?.forceProbe) {
        connection.failedOfflineDirectKey = undefined;
      }

      try {
        const freshHostFromWake = wakeReason?.discovered ? this.knownHosts.get(connection.hostId) : undefined;
        const rows = freshHostFromWake
          ? [freshHostFromWake]
          : await this.discover(connection.account, signal, !wakeReason?.forceProbe);
        const fresh = rows.find(row => row.id === connection.hostId);
        if (!fresh || fresh.features.desktopSessions !== 1) {
          this.retire(connection, fail('remote_host_not_found', 'The remote computer is no longer available on this account.'));
          break;
        }
        const prevLastSeenAt = host.lastSeenAt;
        host = fresh;
        connection.hostMeta = fresh;
        if (fresh.lastSeenAt !== null && prevLastSeenAt !== null && fresh.lastSeenAt > prevLastSeenAt) {
          connection.failedOfflineDirectKey = undefined;
        }
        if (connection.relayOffline) {
          if (fresh.status === 'offline') {
            connection.relayOffline = false;
            connection.relayOfflineLastSeenAt = undefined;
          } else if (
            wakeReason?.forceProbe
            || connection.relayOfflineLastSeenAt === null
            || connection.relayOfflineLastSeenAt === undefined
            || (fresh.lastSeenAt !== null && fresh.lastSeenAt > connection.relayOfflineLastSeenAt)
          ) {
            connection.relayOffline = false;
            connection.relayOfflineLastSeenAt = undefined;
            attempt = 0;
          }
        } else if (waitingForPresence && fresh.status !== 'offline') {
          attempt = 0;
        }
      } catch (error) {
        if (error instanceof IpcHandlerError && error.code === 'account_unauthorized') {
          this.retire(connection, error);
          break;
        }
        if (!signal.aborted) {
          this.status(connection, waitingForPresence ? 'offline' : 'reconnecting', error instanceof Error ? error.message : 'Device discovery failed.');
        }
      }
    }
  }

  /** Race pinned direct LAN/VPN TLS sockets (500ms head-start) against the authenticated cloud relay. */
  private async raceTransport(
    connection: Connection,
    host: Host,
    directAd: DesktopDirectAdvertisement | null,
    allowRelay: boolean,
    signal: AbortSignal,
  ): Promise<DialedTransport> {
    const raceAbort = new AbortController();
    const combined = AbortSignal.any([signal, raceAbort.signal]);
    const candidates: Array<Promise<DialedTransport>> = [];
    let relayStarted = false;
    let headStartTimer: NodeJS.Timeout | undefined;
    let negotiationTail: Promise<void> = Promise.resolve();
    let winnerChosen = false;

    const acquireNegotiationSlot = async (): Promise<{ allow: boolean; release(won: boolean): void }> => {
      const prev = negotiationTail;
      let finishSlot!: () => void;
      negotiationTail = new Promise<void>(r => { finishSlot = r; });
      await prev;
      if (winnerChosen || combined.aborted) {
        finishSlot();
        return { allow: false, release: () => {} };
      }
      let released = false;
      return {
        allow: true,
        release(won: boolean): void {
          if (released) return;
          released = true;
          if (won) winnerChosen = true;
          finishSlot();
        },
      };
    };

    const startRelay = (): Promise<DialedTransport> | null => {
      if (!allowRelay || relayStarted || !host.relayId || (connection.relayRetryAt ?? 0) > Date.now()) return null;
      relayStarted = true;
      const url = new URL(this.resolveRelayURL() + '/api/mobile/relay/' + encodeURIComponent(host.relayId) + '/ws');
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      return this.dialCandidate(connection, url, 'relay', undefined, combined, undefined, acquireNegotiationSlot);
    };

    try {
      if (directAd && directAd.endpoints.length > 0) {
        for (const endpoint of directAd.endpoints.slice(0, 4)) {
          candidates.push(this.dialDirectEndpoint(connection, host.id, endpoint, directAd.certSha256, combined, acquireNegotiationSlot));
        }
        if (allowRelay && host.relayId) {
          const headStartMs = this.deps.directHeadStartMs ?? DESKTOP_DIRECT_HEAD_START_MS;
          let triggerRelayNow: (() => void) | undefined;
          const delayedRelay = new Promise<DialedTransport>((resolve, reject) => {
            const launch = (): void => {
              if (headStartTimer) {
                clearTimeout(headStartTimer);
                headStartTimer = undefined;
              }
              const p = startRelay();
              if (p) p.then(resolve, reject);
              else reject(fail('remote_relay_unavailable', 'Relay address unavailable.'));
            };
            triggerRelayNow = launch;
            headStartTimer = setTimeout(launch, headStartMs);
            headStartTimer.unref();
            combined.addEventListener('abort', () => {
              if (headStartTimer) clearTimeout(headStartTimer);
              reject(combined.reason ?? new Error('Aborted'));
            }, { once: true });
          });
          const directOnly = [...candidates];
          candidates.push(delayedRelay);
          if (directOnly.length > 0) {
            void Promise.allSettled(directOnly).then(outcomes => {
              if (outcomes.every(item => item.status === 'rejected') && !relayStarted && !combined.aborted) {
                triggerRelayNow?.();
              }
            });
          }
        }
      } else {
        const relayPromise = startRelay();
        if (relayPromise) candidates.push(relayPromise);
      }

      if (!candidates.length) {
        throw fail('invalid_remote_response', 'No reachable route was advertised by the remote computer.');
      }

      const winner = await Promise.any(candidates);
      raceAbort.abort('route_selected');
      return winner;
    } catch (error) {
      raceAbort.abort('dial_failed');
      if (error instanceof AggregateError && error.errors.length > 0) {
        const authFailure = error.errors.find(err => err instanceof IpcHandlerError && err.code === 'account_unauthorized');
        if (authFailure) throw authFailure;
        throw error.errors[0];
      }
      throw error;
    } finally {
      if (headStartTimer) clearTimeout(headStartTimer);
    }
  }

  private dialDirectEndpoint(
    connection: Connection,
    targetDeviceId: string,
    endpoint: DesktopDirectEndpoint,
    expectedCertSha256: string,
    signal: AbortSignal,
    acquireNegotiationSlot?: () => Promise<{ allow: boolean; release(won: boolean): void }>,
  ): Promise<DialedTransport> {
    const url = new URL(`wss://${endpoint.host}:${endpoint.port}${DIRECT_DESKTOP_WS_PATH}`);
    return this.dialCandidate(connection, url, endpoint.kind, { expectedCertSha256, targetDeviceId }, signal, 3000, acquireNegotiationSlot);
  }

  private dialCandidate(
    connection: Connection,
    url: URL,
    routeKind: DesktopRouteKind,
    directSecurity: { expectedCertSha256: string; targetDeviceId: string } | undefined,
    signal: AbortSignal,
    timeoutOverrideMs?: number,
    acquireNegotiationSlot?: () => Promise<{ allow: boolean; release(won: boolean): void }>,
  ): Promise<DialedTransport> {
    return new Promise<DialedTransport>((resolve, reject) => {
      const startedAt = performance.now();
      const timeoutMs = timeoutOverrideMs ?? this.deps.requestTimeoutMs ?? 30_000;
      const socket = new WebSocket(url, {
        headers: {
          authorization: 'Bearer ' + connection.account.token,
          ...(directSecurity ? { 'x-klaus-target-device-id': directSecurity.targetDeviceId } : {}),
        },
        maxPayload: DESKTOP_REMOTE_FRAME_LIMIT,
        perMessageDeflate: false,
        followRedirects: false,
        handshakeTimeout: timeoutMs,
        ...(directSecurity ? { rejectUnauthorized: false, checkServerIdentity: () => undefined } : {}),
      });
      const responses = new DesktopResponseChunks();
      let settled = false;
      let won = false;
      let releaseSlot: ((won: boolean) => void) | undefined;

      const cleanup = (): void => {
        clearTimeout(negotiation);
        signal.removeEventListener('abort', onAbort);
        releaseSlot?.(won);
        releaseSlot = undefined;
      };
      const failDial = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try { socket.terminate(); } catch { /* Ignore close error. */ }
        reject(error);
      };
      const onAbort = (): void => {
        if (!won) failDial(signal.reason instanceof Error ? signal.reason : new Error('Dial cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const negotiation = setTimeout(() => failDial(fail('remote_handshake_timeout', 'The remote handshake timed out.')), timeoutMs);
      negotiation.unref();

      socket.once('open', () => {
        if (signal.aborted || settled) { socket.terminate(); return; }
        if (directSecurity && !verifyPinnedPeerCertificate(socket, directSecurity.expectedCertSha256)) {
          failDial(fail('pinned_certificate_mismatch', 'The direct peer certificate did not match its account registration.'));
          return;
        }
        void (async () => {
          if (acquireNegotiationSlot) {
            const slot = await acquireNegotiationSlot();
            if (!slot.allow || signal.aborted || settled || socket.readyState !== WebSocket.OPEN) {
              slot.release(false);
              failDial(new Error('Superseded by winning route'));
              return;
            }
            releaseSlot = slot.release;
          }
          try {
            socket.send(JSON.stringify({
              type: 'desktop_connect',
              protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
              clientId: connection.clientId,
              nativeEpoch: connection.nativeEpoch,
              nativeSequence: connection.nativeSequence ?? 0,
              transportFeatures: DESKTOP_TRANSPORT_FEATURES,
              resultAcks: [...connection.receipts].map(([requestId, operationSeq]) => ({ requestId, operationSeq })),
            }));
          } catch (error) {
            failDial(error instanceof Error ? error : new Error('Failed to send handshake'));
          }
        })();
      });

      const onInitialMessage = (data: WebSocket.RawData): void => {
        if (settled) return;
        try {
          this.checkAccount(connection.account);
          const bytes = socketBytes(data);
          if (bytes.length > DESKTOP_REMOTE_FRAME_LIMIT) throw fail('remote_frame_too_large', 'The remote computer sent too much data.');
          let frame = object(JSON.parse(bytes.toString()));
          if (frame.type === DESKTOP_RESPONSE_CHUNK_TYPE) {
            const assembled = responses.receive(frame);
            if (!assembled) return;
            frame = assembled;
          }
          // Ignore legacy mobile hello frames if an older peer sends one ahead of desktop_ready.
          if (frame.type === 'hello' || frame.type === 'sessions_changed') return;
          if (frame.type !== 'desktop_ready') {
            throw fail('invalid_remote_response', 'Expected desktop_ready handshake frame.');
          }
          if (frame.protocolVersion !== DESKTOP_REMOTE_PROTOCOL_VERSION || frame.clientId !== connection.clientId || !identifier(frame.instanceId)) {
            throw fail('invalid_remote_response', 'The remote computer returned invalid connection metadata.');
          }
          settled = true;
          won = true;
          socket.off('message', onInitialMessage);
          socket.off('error', onInitialError);
          cleanup();
          const rttMs = Math.max(1, Math.round(performance.now() - startedAt));
          resolve({ socket, routeKind, rttMs, readyFrame: frame, responses });
        } catch (error) {
          failDial(error instanceof Error ? error : fail('invalid_remote_response', 'Handshake failed.'));
        }
      };

      const onInitialError = (error: Error): void => failDial(error);
      socket.on('message', onInitialMessage);
      socket.once('error', onInitialError);
      socket.once('unexpected-response', (_req, response) => {
        if (settled || signal.aborted) {
          response.destroy();
          return;
        }
        const statusCode = response.statusCode ?? 0;
        if (!directSecurity) {
          connection.relayRetryAt = parseRetryAfter(response.headers['retry-after'] ?? null)
            ?? (statusCode === 429 ? Date.now() + 60_000 : undefined);
        }
        if (statusCode === 401 && !directSecurity) {
          response.destroy();
          this.deps.authorizationExpired?.();
          this.retire(connection, fail('account_unauthorized', 'Account authorization expired. Sign in again.'));
          failDial(fail('account_unauthorized', 'Account authorization expired. Sign in again.'));
          return;
        }
        if (!directSecurity && (statusCode === 404 || statusCode === 503)) {
          const chunks: Buffer[] = [];
          let total = 0;
          let finished = false;
          const finishOfflineCheck = (): void => {
            if (finished) return;
            finished = true;
            clearTimeout(bodyDeadline);
            try { response.destroy(); } catch { /* Ignore close error. */ }
            if (settled || signal.aborted) return;
            let errorType = '';
            if (total > 0) {
              try {
                const parsed = object(JSON.parse(Buffer.concat(chunks, total).toString('utf8')));
                errorType = string(object(parsed.error).type);
              } catch { /* Non-JSON rejection body. */ }
            }
            const transientServiceFault = statusCode === 503
              && ['authorization_unavailable', 'relay_slow', 'relay_stopped'].includes(errorType);
            if (!transientServiceFault) {
              connection.relayOffline = true;
              connection.relayOfflineLastSeenAt = connection.hostMeta.lastSeenAt;
            }
            failDial(fail(
              !transientServiceFault ? 'remote_host_offline' : 'remote_unexpected_status',
              `Unexpected HTTP status ${statusCode}`,
            ));
          };
          const bodyDeadline = setTimeout(finishOfflineCheck, 250);
          bodyDeadline.unref();
          response.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            const remaining = 2048 - total;
            if (remaining > 0) {
              const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
              chunks.push(slice);
              total += slice.length;
            }
            if (total >= 2048) finishOfflineCheck();
          });
          response.once('end', finishOfflineCheck);
          response.once('close', finishOfflineCheck);
          response.once('error', finishOfflineCheck);
          return;
        }
        response.destroy();
        failDial(fail('remote_unexpected_status', `Unexpected HTTP status ${statusCode}`));
      });
      socket.once('close', () => failDial(fail('remote_socket_closed', 'Socket closed during handshake.')));
      if (signal.aborted) onAbort();
    });
  }

  private applyReadyFrame(connection: Connection, frame: JsonObject, socket: WebSocket, responses: DesktopResponseChunks, routeKind: DesktopRouteKind, rttMs: number): void {
    if (connection.instanceId && connection.instanceId !== frame.instanceId) {
      for (const pending of [...connection.pending.values()]) {
        if (pending.sent) {
          this.finish(connection, pending.requestId, undefined, fail('remote_outcome_unknown', 'The remote computer restarted before confirming this request. Check its conversation before retrying.'));
        } else {
          pending.identity.instanceId = undefined;
          pending.identity.nativeEpoch = undefined;
          pending.sentSocket = undefined;
          connection.jobs.delete(pending.requestId);
        }
      }
      for (const identity of connection.identities.values()) {
        if (identity.recover && !identity.completed) {
          identity.completed = true;
          identity.error = fail('remote_outcome_unknown', 'The remote computer restarted. Inspect its conversation before explicitly starting a fresh operation.');
        }
      }
    }
    if (frame.nativeEpoch !== undefined && frame.nativeEpoch !== null && !identifier(frame.nativeEpoch)) {
      throw fail('invalid_remote_response', 'The remote native owner metadata is invalid.');
    }
    const nativeEpoch = typeof frame.nativeEpoch === 'string' ? frame.nativeEpoch : undefined;
    if (connection.nativeEpoch !== nativeEpoch) {
      for (const id of connection.terminals) {
        this.deps.push('remote-desktop:event', { hostId: connection.hostId, channel: 'terminal:exit', args: [{ id, error: 'The remote terminal connection expired.' }] });
      }
      connection.terminals.clear();
      connection.nativeEpoch = nativeEpoch;
      connection.nativeSequence = 0;
    }
    if (frame.directEndpoints) {
      const updatedDirect = parseDesktopDirectAdvertisement(frame.directEndpoints);
      if (updatedDirect) connection.hostMeta.features = { ...connection.hostMeta.features, desktopDirect: updatedDirect as unknown as JsonObject };
    }
    connection.socket = socket;
    connection.responses = responses;
    connection.instanceId = String(frame.instanceId);
    connection.features = object(frame.transportFeatures);
    connection.routeKind = routeKind;
    connection.rttMs = rttMs;
    connection.lastInboundAt = Date.now();
    connection.ready = true;
    if (connection.features.resultReceipts !== 1 || connection.features.controlPriority !== 1) {
      for (const pending of [...connection.pending.values()]) {
        if (pending.identity.policy !== 'read') {
          this.finish(connection, pending.requestId, undefined, fail('remote_control_update_required', 'Update the remote computer before starting or controlling conversations. Its read-only history remains available.'));
        }
      }
    }
    if (connection.nativeResetPending) this.sendNativeReset(connection);
    this.status(connection, 'online');
    this.flush(connection);
  }

  private runActiveTransport(connection: Connection, host: Host, initial: DialedTransport, signal: AbortSignal): Promise<void> {
    return new Promise<void>(resolve => {
      let activeSocket = initial.socket;
      const attachSocketListeners = (dialed: DialedTransport): (() => void) => {
        const { socket, responses } = dialed;
        activeSocket = socket;
        this.applyReadyFrame(connection, dialed.readyFrame, socket, responses, dialed.routeKind, dialed.rttMs);

        let awaitingPong = false;
        const heartbeat = setInterval(() => {
          if (connection.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (awaitingPong) { socket.terminate(); return; }
          awaitingPong = true;
          socket.ping();
        }, 20_000);
        heartbeat.unref();

        const onPong = (): void => {
          awaitingPong = false;
          connection.lastInboundAt = Date.now();
        };
        const onMessage = (data: WebSocket.RawData): void => {
          if (signal.aborted || connection.socket !== socket) return;
          connection.lastInboundAt = Date.now();
          awaitingPong = false;
          try {
            this.checkAccount(connection.account);
            const bytes = socketBytes(data);
            if (bytes.length > DESKTOP_REMOTE_FRAME_LIMIT) throw fail('remote_frame_too_large', 'The remote computer sent too much data.');
            let frame = object(JSON.parse(bytes.toString()));
            if (frame.type === DESKTOP_RESPONSE_CHUNK_TYPE) {
              if (!connection.ready || connection.features.responseChunks !== 1) throw fail('invalid_remote_response', 'Segmented responses were not negotiated.');
              if (typeof frame.requestId === 'string' && !connection.pending.has(frame.requestId) && !connection.identities.get(frame.requestId)?.recover) {
                responses.drop(frame.requestId);
                return;
              }
              const assembled = responses.receive(frame);
              if (!assembled) return;
              frame = assembled;
            }
            if (frame.type === 'desktop_pong' || frame.type === 'hello' || frame.type === 'sessions_changed') {
              return;
            }
            if (frame.type === 'desktop_native_released') {
              if (connection.features.nativeReset !== 1) throw fail('invalid_remote_response', 'Native reset was not negotiated.');
              connection.nativeResetPending = false;
              connection.nativeResetEpoch = undefined;
              connection.nativeEpoch = undefined;
              connection.nativeSequence = 0;
              connection.terminals.clear();
            } else if (frame.type === 'desktop_native_ready') {
              if (!identifier(frame.nativeEpoch) || frame.instanceId !== connection.instanceId) {
                throw fail('invalid_remote_response', 'The remote native owner belongs to a different transport.');
              }
              connection.nativeResetPending = false;
              connection.nativeResetEpoch = undefined;
              if (connection.nativeEpoch !== frame.nativeEpoch) connection.nativeSequence = 0;
              connection.nativeEpoch = frame.nativeEpoch;
              for (const pending of connection.pending.values()) {
                if (this.nativeChannel(pending.identity.channel) && !pending.identity.nativeEpoch) {
                  pending.identity.nativeEpoch = frame.nativeEpoch;
                }
              }
            } else if (frame.type === 'desktop_result') {
              if (!identifier(frame.requestId) || typeof frame.ok !== 'boolean' || !desktopRemoteJson(frame)) {
                throw fail('invalid_remote_response', 'The remote computer returned an invalid result.');
              }
              const identity = connection.identities.get(frame.requestId);
              if (connection.features.resultReceipts === 1 && identity && frame.operationSeq !== identity.sequence) {
                throw fail('invalid_remote_response', 'The remote result belongs to a different operation sequence.');
              }
              if (frame.ok) {
                this.finish(connection, frame.requestId, frame.value ?? null);
              } else {
                const error = object(frame.error);
                this.finish(connection, frame.requestId, undefined, fail(string(error.code, 'remote_request_failed'), string(error.message, 'The remote request failed.')));
              }
              if (connection.features.resultReceipts === 1 && typeof frame.operationSeq === 'number' && Number.isSafeInteger(frame.operationSeq) && frame.operationSeq > 0) {
                connection.receipts.set(frame.requestId, frame.operationSeq);
                while (connection.receipts.size > 512) connection.receipts.delete(connection.receipts.keys().next().value!);
                socket.send(JSON.stringify({ type: 'desktop_result_ack', requestId: frame.requestId, operationSeq: frame.operationSeq }));
              }
            } else if (frame.type === 'desktop_native_event') {
              if (connection.features.nativeReset === 1 && (connection.nativeResetPending || frame.nativeEpoch !== connection.nativeEpoch)) return;
              if (!connection.ready || !['terminal:data', 'terminal:exit'].includes(string(frame.channel))
                || !Array.isArray(frame.args) || !desktopRemoteJson(frame.args)
                || typeof frame.sequence !== 'number' || !Number.isSafeInteger(frame.sequence) || frame.sequence < 1) {
                throw fail('invalid_remote_response', 'The remote computer returned an invalid native event.');
              }
              const previous = connection.nativeSequence ?? 0;
              if (frame.sequence > previous + 1) throw fail('remote_terminal_gap', 'Remote terminal output requires replay.');
              if (frame.sequence === previous + 1) {
                if (frame.channel === 'terminal:exit') connection.terminals.delete(string(object(frame.args[0]).id));
                this.deps.push('remote-desktop:event', { hostId: connection.hostId, channel: frame.channel!, args: frame.args });
                connection.nativeSequence = frame.sequence;
              }
              socket.send(JSON.stringify({ type: 'desktop_native_ack', sequence: connection.nativeSequence ?? 0 }));
            } else if (frame.type === 'desktop_event') {
              if (!connection.ready || !desktopRemoteEventAllowed(string(frame.channel)) || !Array.isArray(frame.args) || !desktopRemoteJson(frame.args)) {
                throw fail('invalid_remote_response', 'The remote computer returned an invalid event.');
              }
              this.deps.push('remote-desktop:event', { hostId: connection.hostId, channel: frame.channel!, args: frame.args });
            } else if (frame.type === 'error' && identifier(frame.requestId)) {
              this.finish(connection, frame.requestId, undefined, fail(string(frame.code, 'remote_request_failed'), string(frame.message, 'The remote request failed.')));
            }
          } catch (error) {
            this.status(connection, 'reconnecting', error instanceof Error ? error.message : 'Invalid remote response.');
            socket.terminate();
          }
        };
        const onClose = (): void => {
          clearInterval(heartbeat);
          if (connection.socket === socket) {
            connection.socket = undefined;
            connection.ready = false;
            finishSession();
          }
        };
        socket.on('pong', onPong);
        socket.on('message', onMessage);
        socket.on('error', () => {});
        socket.once('close', onClose);
        return () => {
          clearInterval(heartbeat);
          socket.off('pong', onPong);
          socket.off('message', onMessage);
          socket.off('close', onClose);
        };
      };

      let detachCurrent = attachSocketListeners(initial);
      let upgradeTimer: NodeJS.Timeout | undefined;
      let upgrading = false;

      const scheduleDirectUpgrade = (): void => {
        const intervalMs = this.deps.directUpgradeIntervalMs ?? DESKTOP_DIRECT_UPGRADE_INTERVAL_MS;
        if (intervalMs <= 0) return;
        upgradeTimer = setInterval(() => {
          if (upgrading || signal.aborted || !connection.ready || connection.routeKind !== 'relay') return;
          const latestMeta = this.knownHosts.get(host.id) ?? connection.hostMeta;
          const directAd = parseDesktopDirectAdvertisement(latestMeta.features.desktopDirect ?? connection.hostMeta.features.desktopDirect ?? host.features.desktopDirect);
          if (!directAd?.endpoints.length) return;
          upgrading = true;
          const probeAbort = new AbortController();
          const probeSignal = AbortSignal.any([signal, probeAbort.signal]);
          void Promise.any(
            directAd.endpoints.slice(0, 4).map(ep => this.dialDirectEndpoint(connection, host.id, ep, directAd.certSha256, probeSignal)),
          ).then(promoted => {
            probeAbort.abort('upgraded');
            if (signal.aborted || !connection.ready || connection.routeKind !== 'relay') {
              promoted.socket.terminate();
              return;
            }
            const oldSocket = activeSocket;
            detachCurrent();
            detachCurrent = attachSocketListeners(promoted);
            try { oldSocket.close(1000, 'promoted to direct transport'); } catch { oldSocket.terminate(); }
          }, () => {
            probeAbort.abort('probe_failed');
          }).finally(() => {
            upgrading = false;
          });
        }, intervalMs);
        upgradeTimer.unref();
      };
      scheduleDirectUpgrade();

      const onAbort = (): void => {
        const socket = activeSocket;
        if (!connection.retiring || socket.readyState !== WebSocket.OPEN) {
          socket.terminate();
          return;
        }
        const deadline = setTimeout(() => socket.terminate(), 1000);
        deadline.unref();
        socket.send(JSON.stringify({ type: 'desktop_disconnect' }), () => {
          if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'desktop disconnected');
        });
        socket.once('close', () => clearTimeout(deadline));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      let done = false;
      const finishSession = (): void => {
        if (done) return;
        done = true;
        if (upgradeTimer) clearInterval(upgradeTimer);
        signal.removeEventListener('abort', onAbort);
        detachCurrent();
        resolve();
      };
    });
  }

  private flush(connection: Connection): void {
    const socket = connection.socket;
    if (!connection.ready || socket?.readyState !== WebSocket.OPEN) return;
    for (const pending of connection.pending.values()) {
      if (pending.sentSocket !== socket && !connection.jobs.has(pending.requestId)) {
        connection.jobs.set(pending.requestId, { pending, socket, offset: 0 });
      }
    }
    if (connection.pumping) return;
    connection.pumping = true;
    this.track((async () => {
      while (!connection.controller.signal.aborted) {
        const available = [...connection.jobs.values()].filter(
          job => job.socket === connection.socket && connection.pending.get(job.pending.requestId) === job.pending,
        );
        if (!available.length) break;
        available.sort((left, right) => {
          const rankDiff = PRIORITY_RANK[left.pending.identity.priority] - PRIORITY_RANK[right.pending.identity.priority];
          if (rankDiff !== 0) return rankDiff;
          const leftSmall = left.pending.bytes <= DESKTOP_REMOTE_CHUNK_BYTES ? 0 : 1;
          const rightSmall = right.pending.bytes <= DESKTOP_REMOTE_CHUNK_BYTES ? 0 : 1;
          return leftSmall - rightSmall;
        });
        const job = available[0]!;
        const pending = job.pending;
        const currentSocket = job.socket;
        if (!connection.ready || currentSocket.readyState !== WebSocket.OPEN) break;
        if (connection.pending.get(pending.requestId) !== pending) {
          connection.jobs.delete(pending.requestId);
          continue;
        }
        const encoded = (job.encoded ??= Buffer.from(pending.frame));
        const count = Math.ceil(encoded.length / DESKTOP_REMOTE_CHUNK_BYTES);
        const final = encoded.length <= DESKTOP_REMOTE_CHUNK_BYTES || job.offset + DESKTOP_REMOTE_CHUNK_BYTES >= encoded.length;
        const frame = encoded.length <= DESKTOP_REMOTE_CHUNK_BYTES
          ? pending.frame
          : JSON.stringify({
              type: 'desktop_invoke_chunk',
              requestId: pending.requestId,
              index: Math.floor(job.offset / DESKTOP_REMOTE_CHUNK_BYTES),
              count,
              data: encoded.subarray(job.offset, job.offset + DESKTOP_REMOTE_CHUNK_BYTES).toString('base64'),
            });
        pending.identity.instanceId ??= connection.instanceId;
        pending.identity.nativeEpoch ??= connection.nativeEpoch;
        if (final) pending.sent = true;
        try {
          await new Promise<void>((resolve, reject) => currentSocket.send(frame, error => (error ? reject(error) : resolve())));
        } catch (error) {
          if (connection.socket === currentSocket) currentSocket.terminate();
          throw error;
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        job.offset += DESKTOP_REMOTE_CHUNK_BYTES;
        if (final) {
          pending.sentSocket = currentSocket;
          connection.jobs.delete(pending.requestId);
        }
      }
    })().catch(() => {}).finally(() => {
      connection.pumping = false;
      for (const [id, job] of connection.jobs) {
        if (job.socket !== connection.socket || connection.pending.get(id) !== job.pending) connection.jobs.delete(id);
      }
      if (connection.ready && [...connection.pending.values()].some(pending => pending.sentSocket !== connection.socket)) {
        this.flush(connection);
      }
    }));
  }

  async uploadPath(payload: JsonObject): Promise<Json> {
    if (!this.deps.attachments) throw fail('remote_upload_unavailable', 'Local attachment upload is unavailable.');
    const account = this.requireAccount();
    const uploaded = object(await this.deps.attachments.uploadPath({ path: payload.path! }));
    if (uploaded.ok === false || typeof uploaded.path !== 'string') return uploaded;
    if (Number(uploaded.size) > 45 * 1024 * 1024) throw fail('remote_upload_too_large', 'The attachment exceeds the remote upload limit.');
    const bytes = await readFile(uploaded.path);
    this.checkAccount(account);
    if (bytes.length !== uploaded.size) throw fail('remote_upload_changed', 'The local attachment changed while uploading.');
    const remote = object(await this.invoke({
      hostId: payload.hostId!,
      channel: 'chat:upload',
      args: [{ name: uploaded.name!, type: uploaded.type!, buffer: { __klausBinary: bytes.toString('base64') } }],
    }));
    return { ok: true, ...remote };
  }

  private localMediaValue(hostId: string, request: string, value: Json): Json {
    const channel = object(JSON.parse(request)).channel;
    if (!['artifacts:file-url', 'artifacts:inline-visualization-url'].includes(string(channel))) return value;
    const row = object(value);
    if (typeof row.url !== 'string') return value;
    let url: URL;
    try { url = new URL(row.url); } catch { throw fail('invalid_remote_media', 'The remote computer returned an invalid media capability.'); }
    if (url.protocol !== 'klaus-media:' || !['file', 'preview', 'widget'].includes(url.hostname)
      || url.search || url.hash || url.port || url.username || url.password) {
      throw fail('invalid_remote_media', 'The remote computer returned an unsupported media capability.');
    }
    const [remoteToken, ...parts] = url.pathname.slice(1).split('/');
    if (!remoteToken || !/^[a-f0-9]{48}$/u.test(remoteToken)) {
      throw fail('invalid_remote_media', 'The remote computer returned an invalid media capability.');
    }
    const directory = url.hostname !== 'file';
    const remoteRoot = directory ? `klaus-media://${url.hostname}/${remoteToken}/` : url.href;
    const token = randomBytes(24).toString('hex');
    const localRoot = `klaus-media://remote/${token}/`;
    const initialPath = directory ? parts.join('/') : 'file';
    while (this.media.size >= 4096) this.media.delete(this.media.keys().next().value!);
    this.media.set(token, { hostId, remoteRoot, localRoot, initialPath, directory });
    return { ...row, url: localRoot + initialPath };
  }

  private remoteArtifactFailureStatus(errorText: string): number {
    if (errorText === 'file not found' || errorText === 'not a file') return 404;
    if (/busy/i.test(errorText)) return 423;
    if (/outside .*scope|outside session workspace|invalid path|invalid filePath|invalid sessionId|denied|forbidden|revoked/i.test(errorText)) return 403;
    return 503;
  }

  async grantMedia(hostId: string, filePath: string, sessionId: string): Promise<string> {
    if (!filePath || filePath.length > 8192 || filePath.includes('\0') || !sessionId || sessionId.length > 4096) {
      throw Object.assign(new Error('The image is unavailable or outside this conversation'), { code: 'EACCES' });
    }
    if (!identifier(hostId)) throw new Error('The remote computer is unavailable');
    this.requireAccount();
    const grant = object(await this.invoke({ hostId, channel: 'artifacts:file-url', args: [{ filePath, sessionId }] }));
    if (grant.ok === true && typeof grant.url === 'string') return grant.url;
    const detail = string(grant.error) || 'The image could not be read';
    const status = this.remoteArtifactFailureStatus(detail);
    const code = status === 404 ? 'ENOENT' : status === 423 ? 'DIRECTORY_BUSY' : status === 403 ? 'EACCES' : undefined;
    throw code ? Object.assign(new Error(detail), { code }) : new Error(detail);
  }

  async mediaResponse(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.protocol !== 'klaus-media:') return null;
    if (url.hostname === 'remote-source') {
      try {
        const parts = url.pathname.slice(1).split('/');
        const hostId = decodeURIComponent(parts[0] ?? '');
        const path = decodeURIComponent(parts[1] ?? '');
        const sessionId = url.searchParams.get('s');
        const cacheToken = url.searchParams.get('v');
        if (parts.length !== 2 || !identifier(hostId) || !path || path.length > 8192 || path.includes('\0')
          || !sessionId || sessionId.length > 4096
          || [...url.searchParams.keys()].some(key => key !== 's' && key !== 'v')
          || url.searchParams.getAll('s').length !== 1 || url.searchParams.getAll('v').length > 1
          || (cacheToken !== null && (!cacheToken || cacheToken.length > 128 || cacheToken.includes('\0')))
          || url.hash || url.port || url.username || url.password
          || !['GET', 'HEAD'].includes(request.method)) {
          return new Response(null, { status: 404 });
        }
        this.requireAccount();
        const grant = object(await this.invoke({ hostId, channel: 'artifacts:file-url', args: [{ filePath: path, sessionId }] }));
        if (grant.ok !== true || typeof grant.url !== 'string') {
          return new Response(null, { status: this.remoteArtifactFailureStatus(string(grant.error)) });
        }
        return await this.mediaResponse(new Request(grant.url, { method: request.method, headers: request.headers }));
      } catch (error) {
        const code = error instanceof IpcHandlerError ? error.code : '';
        return new Response(null, {
          status: ['account_required', 'account_changed', 'account_unauthorized'].includes(code) ? 401
            : ['FORBIDDEN', 'remote_channel_forbidden'].includes(code) ? 403
            : 503,
        });
      }
    }
    if (url.hostname !== 'remote') return null;
    const [token, ...parts] = url.pathname.slice(1).split('/');
    const grant = this.media.get(token ?? '');
    if (!grant || (!grant.directory && url.search) || url.search.length > 2048 || url.hash || url.port || url.username || url.password || !['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 404 });
    }
    const suffix = parts.join('/');
    if (!suffix || (!grant.directory && suffix !== grant.initialPath)) return new Response(null, { status: 403 });
    const remoteUrl = grant.directory ? grant.remoteRoot + suffix + url.search : grant.remoteRoot;
    const headers: JsonObject = {};
    for (const key of ['origin', 'range']) {
      const value = request.headers.get(key);
      if (value) headers[key] = value;
    }
    try {
      const account = this.requireAccount();
      const read = async (method: string, requestHeaders: JsonObject): Promise<JsonObject> => {
        request.signal.throwIfAborted();
        this.checkAccount(account);
        const result = object(await this.invoke({ hostId: grant.hostId, channel: 'artifacts:remote-resource', args: [{ url: remoteUrl, method, headers: requestHeaders }] }));
        request.signal.throwIfAborted();
        this.checkAccount(account);
        return result;
      };
      const head = await read('HEAD', headers);
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(object(head.headers))) {
        if (typeof value === 'string') responseHeaders.set(key, value.replaceAll(grant.remoteRoot, grant.localRoot));
      }
      const status = Number(head.status);
      const length = Number(responseHeaders.get('content-length'));
      if (request.method === 'HEAD' || ![200, 206].includes(status) || length === 0) {
        return new Response(null, { status, headers: responseHeaders });
      }
      if (Number.isSafeInteger(length) && length > 8 * 1024 * 1024 && responseHeaders.get('accept-ranges') === 'bytes') {
        const range = responseHeaders.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/u);
        const start = range ? Number(range[1]) : 0;
        const total = range ? Number(range[3]) : length;
        const end = start + length - 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(total) || end >= total) {
          throw fail('invalid_remote_media', 'The remote media range metadata is invalid.');
        }
        let offset = start;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          pull: async controller => {
            if (cancelled) return;
            try {
              const last = Math.min(end, offset + 8 * 1024 * 1024 - 1);
              const result = await read('GET', { ...headers, range: `bytes=${offset}-${last}` });
              if (cancelled) return;
              const bytes = Buffer.from(string(result.data), 'base64');
              const meta = object(result.headers);
              if (result.status !== 206 || meta['content-range'] !== `bytes ${offset}-${last}/${total}` || bytes.length !== last - offset + 1) {
                throw fail('remote_media_changed', 'The remote media changed while it was streaming.');
              }
              offset = last + 1;
              controller.enqueue(bytes);
              if (offset > end) controller.close();
            } catch (error) {
              cancelled = true;
              controller.error(error);
            }
          },
          cancel: () => { cancelled = true; },
        }, { highWaterMark: 0 });
        return new Response(body, { status, headers: responseHeaders });
      }
      const result = await read('GET', headers);
      const bytes = Buffer.from(string(result.data), 'base64');
      if (Number(result.status) !== status) throw fail('remote_media_changed', 'The remote media became unavailable.');
      return new Response(bytes, { status, headers: responseHeaders });
    } catch {
      return new Response(null, { status: 503 });
    }
  }

  private finish(connection: Connection, requestId: string, value?: Json, error?: Error, result = true): void {
    const pending = connection.pending.get(requestId);
    const identity = connection.identities.get(requestId);
    if (!pending && (!identity || !identity.recover)) return;
    if (pending) {
      connection.pending.delete(requestId);
      connection.jobs.delete(requestId);
      clearTimeout(pending.timer);
      if (pending.identity.policy === 'control') connection.controlBytes -= pending.bytes;
      else connection.pendingBytes -= pending.bytes;
    }
    if (identity && result) {
      identity.completed = true;
      identity.value = value;
      identity.error = error;
      identity.bytes = identity.policy === 'read' || value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
      if (identity.bytes + connection.resultBytes > 16 * 1024 * 1024) {
        identity.value = undefined;
        identity.error = fail('remote_result_expired', 'The operation was confirmed, but its full result exceeds the recovery cache. Inspect the conversation instead of replaying it.');
        identity.bytes = 0;
      }
      connection.resultBytes += identity.bytes;
      if (pending && identity.recover && !identity.detached) {
        identity.recover = false;
        connection.recoveries.delete(identity.fingerprint);
      }
      if (identity.policy !== 'read' && error instanceof IpcHandlerError
        && ['desktop_result_not_retained', 'desktop_operation_confirmed', 'desktop_response_too_large', 'desktop_response_requires_update'].includes(error.code)) {
        identity.recover = true;
        connection.recoveries.set(identity.fingerprint, requestId);
      }
      if (identity.policy === 'read') connection.identities.delete(requestId);
    } else if (identity && !identity.recover) {
      connection.identities.delete(requestId);
    }
    if (!pending) {
      this.pruneIdentities(connection);
      return;
    }
    if (!error) {
      const request = object(JSON.parse(pending.frame));
      const row = object(value);
      if (request.channel === 'terminal:start' && row.ok === true && typeof row.id === 'string') connection.terminals.add(row.id);
      if (request.channel === 'terminal:kill' && row.ok === true) connection.terminals.delete(string(object((request.args as Json[] | undefined)?.[0]).id));
    }
    if (error) {
      pending.reject(error);
    } else {
      try {
        pending.resolve(this.localMediaValue(connection.hostId, pending.frame, value ?? null));
      } catch (err) {
        pending.reject(err instanceof Error ? err : fail('invalid_remote_media', 'Invalid remote media capability.'));
      }
    }
    this.pruneIdentities(connection);
  }

  private status(connection: Connection, status: string, error?: string): void {
    const routeKind = status === 'online' ? connection.routeKind : null;
    const rttMs = status === 'online' ? connection.rttMs : null;
    if (connection.status === status && !error && connection.hostMeta.routeKind === routeKind && connection.hostMeta.rttMs === rttMs) {
      return;
    }
    connection.status = status;
    connection.hostMeta.status = status === 'online' ? 'online' : status;
    connection.hostMeta.routeKind = routeKind;
    connection.hostMeta.rttMs = rttMs;
    this.cache.updateDeviceRoute(connection.account.userId, connection.hostId, { status, routeKind, rttMs });
    this.deps.push('remote-desktop:status', {
      hostId: connection.hostId,
      status,
      routeKind,
      rttMs,
      ...(error ? { error } : {}),
    });
  }

  private retire(connection: Connection, error: Error): void {
    connection.retiring = true;
    connection.controller.abort(error);
    connection.jobs.clear();
    this.connections.delete(connection.hostId);
    if (!this.connections.size) {
      clearInterval(this.accountWatch);
      this.accountWatch = undefined;
    }
    for (const [token, grant] of this.media) {
      if (grant.hostId === connection.hostId) this.media.delete(token);
    }
    for (const pending of [...connection.pending.values()]) {
      this.finish(connection, pending.requestId, undefined, error);
    }
    if (connection.socket) void this.track(stopSocket(connection.socket));
    this.status(connection, 'offline', error.message);
  }
}
