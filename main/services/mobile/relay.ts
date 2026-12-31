import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import { parseRetryAfter } from '../retry-after';
export { parseRetryAfter } from '../retry-after';
import type { FriendMessage } from '../../../shared/friends';
import { errorMessage, object, string, type JsonObject } from '../service-types';
import { MOBILE_BODY_LIMIT, MOBILE_FEATURES, type MobileAccount } from './protocol';
import { localMachineIdentities, mobileDeviceId, readDefaultMobileDeviceName, readMobileMachineIdentifier, relayURL, type MobileSettings } from './settings';
import { responseText, sendSocket, stopSocket, type SocketWriteObservation } from './transport';
import { MobilePushOutbox, type MobilePushNotice } from './push';
import { diagnosticFrame, MobileLoadDiagnostics, type DiagnosticMetadata } from './load-diagnostics';

const FRAME_LIMIT = 36 * 1024 * 1024;
/** Soft ceiling on the shared relay socket buffer so bulk streams cannot bury interactive frames. */
const DEFAULT_OUTBOUND_HIGH_WATER_BYTES = 128 * 1024;
/** Deficit round-robin quantum granted per client lane pass. */
const DEFAULT_OUTBOUND_QUANTUM_BYTES = 64 * 1024;
/** Per-client queued outbound thresholds that pause and resume the local loopback producer. */
const DEFAULT_LOCAL_BACKPRESSURE_HIGH_BYTES = 512 * 1024;
const DEFAULT_LOCAL_BACKPRESSURE_LOW_BYTES = 256 * 1024;
/** Reconnect backoff grows from here and is never capped above the ceiling. */
const RECONNECT_BACKOFF_INITIAL_MS = 5_000;
const RECONNECT_BACKOFF_CAP_MS = 30_000;
/** Readiness poll while the signed-in account has not been enrolled yet. */
const ACCOUNT_READY_RETRY_MS = 1_000;
/** Enrolment failures poll at the readiness rate at most this many times before joining the backoff ladder. */
const ENROLL_FAST_POLLS = 3;
/** Extra spread added on top of a server-specified retry deadline. */
const RETRY_AFTER_JITTER_MS = 30_000;
/** Close code sent when another desktop socket replaces this bridge slot. */
const RELAY_CLOSE_DESKTOP_REPLACED = 4000;
/** Cooldown floor when a duplicate desktop claims the same bridge, avoiding rapid slot ping-pong. */
const RELAY_REPLACED_BACKOFF_INITIAL_MS = 60_000;
const RELAY_REPLACED_BACKOFF_CAP_MS = 300_000;
/** Upper bound on waiting for a graceful WebSocket close handshake during an endpoint switch. */
const RELAY_ENDPOINT_SWITCH_CLOSE_TIMEOUT_MS = 2_000;
const RETRYABLE_LOOPBACK_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const LOOPBACK_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function walkErrorChain(error: unknown, visit: (record: Record<string, unknown>) => boolean): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (visit(record)) return true;
    current = record.cause;
  }
  return false;
}

function errorCauseCode(error: unknown): string | undefined {
  let found: string | undefined;
  walkErrorChain(error, record => {
    if (typeof record.code === 'string' && record.code.trim()) {
      found = record.code.trim();
      return true;
    }
    return false;
  });
  return found;
}

export function isRetryableLoopbackSocketError(error: unknown): boolean {
  return walkErrorChain(error, record => {
    const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
    if (code && RETRYABLE_LOOPBACK_SOCKET_CODES.has(code)) return true;
    const name = typeof record.name === 'string' ? record.name : '';
    const message = typeof record.message === 'string' ? record.message : '';
    return name === 'SocketError' && /other side closed|socket hang up/iu.test(message);
  });
}

export function isLoopbackTimeoutError(error: unknown): boolean {
  return walkErrorChain(error, record => {
    const name = typeof record.name === 'string' ? record.name : '';
    if (name === 'TimeoutError') return true;
    const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
    return code !== '' && LOOPBACK_TIMEOUT_CODES.has(code);
  });
}

/** Default routine device keepalive interval; stays well within the 45s server online TTL even at max jitter. */
export const DEFAULT_HEARTBEAT_MS = 20_000;
/** Bounded symmetric jitter ratio (±12.5%, i.e. ±2.5s at 20s) to decorrelate devices behind a shared NAT. */
export const HEARTBEAT_JITTER_RATIO = 0.125;
/** Periodic full registration sync interval while routine keepalives use the lightweight heartbeat endpoint. */
export const DEFAULT_FULL_REGISTER_INTERVAL_MS = 5 * 60_000;
/** Ceiling on draining writers after the relay is told to stop. */
const SHUTDOWN_DRAIN_MS = 5_000;

/**
 * Computes a jittered keepalive delay within `±HEARTBEAT_JITTER_RATIO` of `intervalMs`.
 * Accepts an injectable RNG for deterministic testing.
 */
export function jitterHeartbeatDelay(
  intervalMs: number,
  random: () => number = Math.random,
): number {
  const base = Math.max(1, Math.round(intervalMs));
  const sample = random();
  const clamped = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const spread = base * HEARTBEAT_JITTER_RATIO;
  return Math.max(1, Math.round(base + (clamped * 2 - 1) * spread));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => stableStringify(item)).join(',') + ']';
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return '{' + entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',') + '}';
}

function normalizeRelayTarget(value: string): string {
  const normalized = relayURL(value);
  const parsed = new URL(normalized);
  const path = parsed.pathname.replace(/\/+$/u, '');
  return path ? `${parsed.origin}${path}` : parsed.origin;
}

type RelayPowerPhase = 'connecting' | 'connected' | 'disconnected' | 'error';
interface RelayDeps {
  connectionChanged?: () => void;
  friendMessage?: (message: FriendMessage, signal: AbortSignal) => Promise<{ accepted: true; taskId: string; awaitingAuthorization: boolean; threadId?: string }>;
  friendRevoked?: (friendshipId: string) => Promise<void>;
  friendConnected?: () => void;
  friendDisconnected?: () => void;
  configRoot: string;
  serverURL?: string | (() => string);
  relayURL?: string | (() => string);
  account(): MobileAccount | undefined; fetch?: typeof fetch; platform?: NodeJS.Platform;
  machineIdentifier?: () => Promise<string | undefined>; hostname?: string; appVersion?: string;
  heartbeatMs?: number; fullRegisterIntervalMs?: number;
  retryDelaysMs?: number[]; requestTimeoutMs?: number; accountReadyRetryMs?: number;
  replacedBackoffInitialMs?: number;
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  authorizationExpired?: () => void;
  socketHeartbeatMs?: number; socketPongTimeoutMs?: number;
  directAdvertisement?: () => JsonObject | null;
  deviceNameResolved?: (name: string) => void;
  log?: (event: string, fields: JsonObject) => void;
  diagnosticsEnabled?: () => boolean;
  outboundHighWaterBytes?: number;
  outboundQuantumBytes?: number;
  localBackpressureHighBytes?: number;
  localBackpressureLowBytes?: number;
}
interface LocalQueuedFrame { data: string; diagnostic?: DiagnosticMetadata; queuedAt?: number }
interface LocalConnection { socket: WebSocket; queued: LocalQueuedFrame[]; bytes: number; paused: boolean; backpressured: boolean; interactive: boolean; diagnostics: MobileLoadDiagnostics }
interface RelayOutboundItem {
  payload: JsonObject;
  estimatedBytes: number;
  observe?: (event: SocketWriteObservation) => void;
  onDiscard?: () => void;
  clearDiagnostics?: () => void;
}
interface RelayClientLane {
  interactive: boolean;
  deficit: number;
  queuedBytes: number;
  queue: RelayOutboundItem[];
}
export class MobileRelay {
  private readonly abort = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly locals = new Map<string, LocalConnection>();
  private readonly controlOutbound: RelayOutboundItem[] = [];
  private readonly outboundLanes = new Map<string, RelayClientLane>();
  private readonly outboundWakeWaiters: Array<() => void> = [];
  private controlStreakBytes = 0;
  private interactiveLaneCursor = 0;
  private bulkLaneCursor = 0;
  private queuedOutboundCount = 0;
  private outboundPumping = false;
  private socket?: WebSocket;
  private activeRelayTarget?: string;
  private lastDialedRelayTarget?: string;
  private switchingSocket?: WebSocket;
  private backoffWake?: AbortController;
  private endpointSwitchPending = false;
  private readonly requests = new Set<string>();
  private readonly connections = new Set<Promise<void>>();
  private connected = false;
  private friendReady = false;
  private error: string | null = null;
  private stopped = false;
  private powerPhase: RelayPowerPhase = 'connecting';
  private enableFailed = false;
  private everConnected = false;
  private initialPowerTimer?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private identity?: { account: MobileAccount; deviceId: string; machineFingerprint: string | null };
  private heartbeating = false;
  private registration?: { forceFull: boolean; promise: Promise<boolean> };
  private lastFullRegisterAt?: number;
  private lastFullRegisterDigest?: string;
  private outbox?: MobilePushOutbox;
  /** Server-specified earliest retry time, cleared once it is honoured. */
  private retryAt?: number;
  constructor(private readonly config: MobileSettings & { localBaseURL: string }, private readonly deps: RelayDeps) {}
  status(): { connected: boolean; friendReady: boolean; error: string | null } { return { connected: this.connected, friendReady: this.friendReady, error: this.error }; }
  powerStatus(): { status: RelayPowerPhase; enableFailed: boolean } { return { status: this.powerPhase, enableFailed: this.enableFailed }; }
  private powerChanged(phase: RelayPowerPhase): void {
    this.powerPhase = phase;
    if (phase === 'connected') {
      this.everConnected = true; this.enableFailed = false;
      if (this.initialPowerTimer) clearTimeout(this.initialPowerTimer);
    } else if (phase === 'error' && !this.everConnected) this.enableFailed = true;
    this.deps.connectionChanged?.();
  }
  async waitForFriendTransport(signal: AbortSignal): Promise<{ deviceId: string; connected: true }> {
    const waiting = AbortSignal.any([signal, this.abort.signal, AbortSignal.timeout(10_000)]);
    while (this.live()) {
      waiting.throwIfAborted();
      if (this.friendReady && this.connected && this.identity && this.deps.friendMessage) return { deviceId: this.identity.deviceId, connected: true };
      await delay(25, undefined, { signal: waiting });
    }
    throw new Error('Friends transport stopped before registering the current protocol');
  }
  start(): void {
    if (this.initialPowerTimer || this.stopped) return;
    this.initialPowerTimer = setTimeout(() => { if (!this.connected) { this.enableFailed = true; this.deps.connectionChanged?.(); } }, 5000);
    this.initialPowerTimer.unref();
    this.track(this.supervise());
  }
  /** Smoothly switch the active `/desktop` relay tunnel when the resolved relay origin changes. */
  refreshRelayEndpoint(): boolean {
    if (!this.live()) return false;
    let nextTarget: string;
    try {
      nextTarget = normalizeRelayTarget(this.resolveRelayOrigin());
    } catch {
      return false;
    }
    const socket = this.socket;
    if (!socket) {
      if (this.backoffWake && this.lastDialedRelayTarget !== undefined && this.lastDialedRelayTarget !== nextTarget) {
        this.deps.log?.('relay_endpoint_switch', {
          from: this.lastDialedRelayTarget,
          to: nextTarget,
          whileDisconnected: true,
        });
        this.endpointSwitchPending = true;
        this.backoffWake.abort();
        return true;
      }
      return false;
    }
    if (this.activeRelayTarget === nextTarget || this.switchingSocket === socket) {
      return false;
    }
    if (socket.readyState === WebSocket.CLOSED) {
      return false;
    }
    this.switchingSocket = socket;
    this.deps.log?.('relay_endpoint_switch', {
      from: this.activeRelayTarget ?? '',
      to: nextTarget,
    });
    if (socket.readyState === WebSocket.OPEN) {
      const closeGuard = setTimeout(() => {
        if (this.switchingSocket === socket && socket.readyState !== WebSocket.CLOSED) {
          socket.terminate();
        }
      }, RELAY_ENDPOINT_SWITCH_CLOSE_TIMEOUT_MS);
      closeGuard.unref();
      socket.once('close', () => clearTimeout(closeGuard));
      try {
        socket.close(1000, 'relay endpoint changed');
      } catch {
        socket.terminate();
      }
    } else if (socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
    return true;
  }
  resetDiagnostics(): void {
    for (const local of this.locals.values()) {
      local.diagnostics.reset();
      for (const item of local.queued) { item.diagnostic = undefined; item.queuedAt = undefined; }
    }
    for (const item of this.controlOutbound) item.clearDiagnostics?.();
    for (const lane of this.outboundLanes.values()) {
      for (const item of lane.queue) item.clearDiagnostics?.();
    }
  }
  publishNotice(notice: MobilePushNotice): void {
    if (!this.config.enabled || !this.live()) return;
    const account = this.account(); if (!account) return;
    const outbox = this.outbox ??= new MobilePushOutbox(this.deps.configRoot, account.userId,
      event => this.deps.log?.(event, {}));
    this.track(outbox.enqueue(notice).then(() => { if (this.live()) this.sendNotices(); }));
  }
  private sendNotices(): void {
    const socket = this.socket;
    if (!this.config.enabled || !socket || socket.readyState !== WebSocket.OPEN || !this.live()) return;
    for (const event of this.outbox?.notices() ?? []) this.sendRelayFrame(socket, { type: 'push_event', event: { ...event } });
  }
  private estimateRelayPayloadBytes(payload: JsonObject): number {
    if (typeof payload.data === 'string') return Buffer.byteLength(payload.data) + 96;
    if (typeof payload.body === 'string') return Buffer.byteLength(payload.body) + 128;
    return 256;
  }
  private wakeOutboundPump(): void {
    for (const wake of this.outboundWakeWaiters.splice(0)) wake();
  }
  private syncLocalFlow(local: LocalConnection): void {
    if (local.socket.readyState !== WebSocket.OPEN) return;
    if (local.paused || local.backpressured) local.socket.pause();
    else local.socket.resume();
  }
  private discardClientLane(clientId: string): void {
    const lane = this.outboundLanes.get(clientId);
    if (!lane) return;
    this.outboundLanes.delete(clientId);
    this.queuedOutboundCount = Math.max(0, this.queuedOutboundCount - lane.queue.length);
    for (const item of lane.queue.splice(0)) item.onDiscard?.();
    const local = this.locals.get(clientId);
    if (local && local.backpressured) {
      local.backpressured = false;
      this.syncLocalFlow(local);
    }
  }
  private clearAllRelayOutbound(): void {
    for (const item of this.controlOutbound.splice(0)) item.onDiscard?.();
    for (const lane of this.outboundLanes.values()) {
      for (const item of lane.queue.splice(0)) item.onDiscard?.();
    }
    this.outboundLanes.clear();
    this.queuedOutboundCount = 0;
    this.controlStreakBytes = 0;
    this.wakeOutboundPump();
  }
  private dispatchRelayWrite(socket: WebSocket, item: RelayOutboundItem): boolean {
    const sent = sendSocket(socket, item.payload, FRAME_LIMIT, observation => {
      item.observe?.(observation);
      if (observation.phase === 'complete') this.wakeOutboundPump();
    });
    if (!sent) {
      item.onDiscard?.();
      this.wakeOutboundPump();
    }
    return sent;
  }
  private sendRelayFrame(socket: WebSocket, payload: JsonObject, options?: {
    clientId?: string;
    interactive?: boolean;
    observe?: (event: SocketWriteObservation) => void;
    onDiscard?: () => void;
    clearDiagnostics?: () => void;
  }): void {
    if (!this.live() || this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      options?.onDiscard?.();
      return;
    }
    const highWater = this.deps.outboundHighWaterBytes ?? DEFAULT_OUTBOUND_HIGH_WATER_BYTES;
    const estimatedBytes = this.estimateRelayPayloadBytes(payload);
    const clientId = options?.clientId;
    const existingLane = clientId ? this.outboundLanes.get(clientId) : undefined;
    const item: RelayOutboundItem = {
      payload,
      estimatedBytes,
      observe: options?.observe,
      onDiscard: options?.onDiscard,
      clearDiagnostics: options?.clearDiagnostics,
    };
    if (!this.outboundPumping && this.queuedOutboundCount === 0
      && (!existingLane || existingLane.queue.length === 0)
      && socket.bufferedAmount < highWater) {
      this.dispatchRelayWrite(socket, item);
      return;
    }
    if (!clientId) {
      this.controlOutbound.push(item);
      this.queuedOutboundCount++;
    } else {
      const local = this.locals.get(clientId);
      const interactive = Boolean(options?.interactive || local?.interactive);
      let lane = existingLane;
      if (!lane) {
        lane = { interactive, deficit: 0, queuedBytes: 0, queue: [] };
        this.outboundLanes.set(clientId, lane);
      } else if (interactive) {
        lane.interactive = true;
      }
      if (lane.queuedBytes + estimatedBytes > FRAME_LIMIT * 2) {
        options?.onDiscard?.();
        this.discardClientLane(clientId);
        if (local) {
          local.diagnostics.close();
          this.locals.delete(clientId);
          this.trackConnection(stopSocket(local.socket));
        }
        return;
      }
      lane.queue.push(item);
      lane.queuedBytes += estimatedBytes;
      this.queuedOutboundCount++;
      const highBackpressure = this.deps.localBackpressureHighBytes ?? DEFAULT_LOCAL_BACKPRESSURE_HIGH_BYTES;
      if (local && !local.backpressured && lane.queuedBytes >= highBackpressure) {
        local.backpressured = true;
        this.syncLocalFlow(local);
      }
    }
    this.pumpRelayOutbound(socket);
  }
  private pickLaneOutboundItem(interactive: boolean): RelayOutboundItem | undefined {
    const active: Array<[string, RelayClientLane]> = [];
    for (const entry of this.outboundLanes.entries()) {
      if (entry[1].interactive === interactive && entry[1].queue.length > 0) active.push(entry);
    }
    if (!active.length) return undefined;
    const quantum = this.deps.outboundQuantumBytes ?? DEFAULT_OUTBOUND_QUANTUM_BYTES;
    const lowBackpressure = this.deps.localBackpressureLowBytes ?? DEFAULT_LOCAL_BACKPRESSURE_LOW_BYTES;
    const start = (interactive ? this.interactiveLaneCursor : this.bulkLaneCursor) % active.length;
    let chosenIndex = -1;
    for (let offset = 0; offset < active.length; offset++) {
      const idx = (start + offset) % active.length;
      const lane = active[idx]![1];
      if (lane.deficit <= 0) lane.deficit += quantum;
      if (lane.queue[0]!.estimatedBytes <= lane.deficit) {
        chosenIndex = idx;
        break;
      }
    }
    if (chosenIndex < 0) chosenIndex = start;
    const [clientId, lane] = active[chosenIndex]!;
    if (interactive) this.interactiveLaneCursor = chosenIndex + 1;
    else this.bulkLaneCursor = chosenIndex + 1;
    const item = lane.queue.shift()!;
    this.queuedOutboundCount = Math.max(0, this.queuedOutboundCount - 1);
    lane.queuedBytes = Math.max(0, lane.queuedBytes - item.estimatedBytes);
    lane.deficit = lane.queue.length === 0 ? 0 : lane.deficit - item.estimatedBytes;
    const local = this.locals.get(clientId);
    if (local && local.backpressured && lane.queuedBytes <= lowBackpressure) {
      local.backpressured = false;
      this.syncLocalFlow(local);
    }
    if (lane.queue.length === 0 && !local) this.outboundLanes.delete(clientId);
    return item;
  }
  private nextRelayOutboundItem(): RelayOutboundItem | undefined {
    const hasInteractive = [...this.outboundLanes.values()].some(lane => lane.interactive && lane.queue.length > 0);
    if (this.controlOutbound.length > 0 && (!hasInteractive || this.controlStreakBytes < 256 * 1024)) {
      const item = this.controlOutbound.shift()!;
      this.queuedOutboundCount = Math.max(0, this.queuedOutboundCount - 1);
      this.controlStreakBytes += item.estimatedBytes;
      return item;
    }
    const interactive = this.pickLaneOutboundItem(true);
    if (interactive) {
      this.controlStreakBytes = 0;
      return interactive;
    }
    if (this.controlOutbound.length > 0) {
      const item = this.controlOutbound.shift()!;
      this.queuedOutboundCount = Math.max(0, this.queuedOutboundCount - 1);
      this.controlStreakBytes += item.estimatedBytes;
      return item;
    }
    this.controlStreakBytes = 0;
    return this.pickLaneOutboundItem(false);
  }
  private pumpRelayOutbound(socket: WebSocket): void {
    if (this.outboundPumping) return;
    this.outboundPumping = true;
    const highWater = this.deps.outboundHighWaterBytes ?? DEFAULT_OUTBOUND_HIGH_WATER_BYTES;
    this.track((async () => {
      try {
        while (this.live() && this.socket === socket && socket.readyState === WebSocket.OPEN && this.queuedOutboundCount > 0) {
          while (this.live() && this.socket === socket && socket.readyState === WebSocket.OPEN && socket.bufferedAmount >= highWater) {
            await new Promise<void>(resolve => {
              let settled = false;
              const finish = (): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(finish, 10);
              timer.unref();
              this.outboundWakeWaiters.push(finish);
            });
          }
          if (!this.live() || this.socket !== socket || socket.readyState !== WebSocket.OPEN) break;
          const next = this.nextRelayOutboundItem();
          if (!next) break;
          this.dispatchRelayWrite(socket, next);
        }
      } finally {
        this.outboundPumping = false;
        if (this.live() && this.socket === socket && socket.readyState === WebSocket.OPEN && this.queuedOutboundCount > 0) {
          this.pumpRelayOutbound(socket);
        }
      }
    })());
  }
  close(): Promise<void> {
    this.stop();
    return this.closing ??= (async () => {
      const drain = (async () => {
        while (this.jobs.size) await Promise.allSettled([...this.jobs]);
        await Promise.allSettled([...this.connections]);
        await this.outbox?.flush();
      })();
      // A wedged writer must not hold process shutdown open indefinitely.
      await Promise.race([drain, delay(SHUTDOWN_DRAIN_MS).catch(() => undefined)]);
    })();
  }
  private stop(): void {
    const hadFriendTransport = this.friendReady;
    this.stopped = true; this.connected = false; this.friendReady = false; this.abort.abort();
    this.activeRelayTarget = undefined;
    this.switchingSocket = undefined;
    this.endpointSwitchPending = false;
    if (this.initialPowerTimer) clearTimeout(this.initialPowerTimer);
    this.powerChanged('disconnected');
    if (hadFriendTransport) this.connectionEvent('friends_disconnected', this.deps.friendDisconnected);
    this.clearAllRelayOutbound();
    if (this.socket) this.trackConnection(stopSocket(this.socket));
    for (const local of this.locals.values()) { local.diagnostics.close(); this.trackConnection(stopSocket(local.socket)); }
    this.locals.clear();
  }
  private track(promise: Promise<unknown>): void { this.jobs.add(promise); void promise.catch(() => {}).finally(() => this.jobs.delete(promise)); }
  private trackConnection(promise: Promise<void>): void { this.connections.add(promise); void promise.finally(() => this.connections.delete(promise)); }
  private live(): boolean {
    if (this.abort.signal.aborted) return false;
    if (this.identity) {
      const current = this.account();
      if (current?.token !== this.identity.account.token || current.userId !== this.identity.account.userId) { this.stop(); return false; }
    }
    return true;
  }
  private account(): MobileAccount | undefined {
    const current = this.deps.account(); return current?.token && current.userId ? current : undefined;
  }
  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
  private random(): number {
    return this.deps.random ? this.deps.random() : Math.random();
  }
  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms, signal) : delay(ms, undefined, { signal });
  }
  private async sleepBackoff(ms: number): Promise<void> {
    if (!this.live()) return;
    const wake = new AbortController();
    this.backoffWake = wake;
    const signal = AbortSignal.any([this.abort.signal, wake.signal]);
    try {
      await delay(ms, undefined, { signal }).catch(() => {});
    } finally {
      if (this.backoffWake === wake) this.backoffWake = undefined;
    }
  }
  private async supervise(): Promise<void> {
    let attempt = 0;
    let enrollPolls = 0;
    let replacedAttempts = 0;
    while (this.live()) {
      this.endpointSwitchPending = false;
      if (this.retryAt && this.retryAt > this.now()) {
        const wait = this.retryAt - this.now() + Math.floor(this.random() * RETRY_AFTER_JITTER_MS);
        await this.sleep(Math.min(wait, 2_147_483_647), this.abort.signal).catch(() => {});
        continue;
      }
      this.retryAt = undefined;
      let opened = false;
      let replaced = false;
      let endpointSwitched = false;
      // Enrolment and transport failures wait differently: enrolment waits for the
      // account to become ready, a transport failure backs off.
      let phase: 'enroll' | 'connection' = 'enroll';
      this.powerChanged('connecting');
      try {
        if (await this.register(true)) {
          if (!this.heartbeating) { this.heartbeating = true; this.track(this.heartbeat()); }
          phase = 'connection';
          const outcome = await this.connection();
          opened = outcome.stable;
          replaced = outcome.replaced;
          endpointSwitched = outcome.endpointSwitched;
        }
        else if (this.live()) this.powerChanged('error');
      } catch { if (this.live()) { this.error = 'Relay registration failed'; this.powerChanged('error'); } }
      if (!this.live()) break;
      // Only a connection that stayed up for the stability window without being evicted resets the ladder.
      if (opened) { attempt = 0; enrollPolls = 0; replacedAttempts = 0; }
      if (replaced) {
        // Code 4000 means another live desktop claimed the same bridge slot; a fast retry
        // would only evict that desktop and drop every connected phone in a tight loop.
        const base = this.deps.replacedBackoffInitialMs ?? RELAY_REPLACED_BACKOFF_INITIAL_MS;
        const cap = this.deps.replacedBackoffInitialMs !== undefined ? base * 4 : RELAY_REPLACED_BACKOFF_CAP_MS;
        const wait = Math.min(cap, base * 2 ** Math.min(replacedAttempts++, 4));
        await delay(wait * (0.75 + Math.random() * 0.25), undefined, { signal: this.abort.signal }).catch(() => {});
        continue;
      }
      if (endpointSwitched) {
        attempt = 0;
        enrollPolls = 0;
        replacedAttempts = 0;
        continue;
      }
      if (this.deps.retryDelaysMs?.length) {
        // An explicit schedule keeps its order; only the tail repeats.
        await this.sleepBackoff(this.deps.retryDelaysMs[Math.min(attempt++, this.deps.retryDelaysMs.length - 1)] ?? RECONNECT_BACKOFF_CAP_MS);
        if (this.endpointSwitchPending) { attempt = 0; enrollPolls = 0; }
        continue;
      }
      if (phase === 'enroll' && enrollPolls++ < ENROLL_FAST_POLLS) {
        // The account may still be settling; this is a readiness poll, not a backoff.
        await this.sleepBackoff(this.deps.accountReadyRetryMs ?? ACCOUNT_READY_RETRY_MS);
        if (this.endpointSwitchPending) { attempt = 0; enrollPolls = 0; }
        continue;
      }
      // An enrolment the server keeps refusing joins the same ladder as a transport
      // failure, so a long outage cannot turn into a request storm.
      const backoff = Math.min(RECONNECT_BACKOFF_CAP_MS, RECONNECT_BACKOFF_INITIAL_MS * 2 ** Math.min(attempt, 10));
      attempt++;
      // Spread the retry so a fleet that lost the same relay does not return in lockstep.
      await this.sleepBackoff(backoff * (0.5 + Math.random() * 0.5));
      if (this.endpointSwitchPending) { attempt = 0; enrollPolls = 0; }
    }
  }
  private resolveRelayOrigin(): string {
    if (this.config.relayOverride) return relayURL(this.config.relayOverride);
    if (this.deps.relayURL !== undefined) {
      return relayURL(typeof this.deps.relayURL === 'function' ? this.deps.relayURL() : this.deps.relayURL);
    }
    return relayURL(this.config.relayURL);
  }
  private resolveControlOrigin(): string {
    if (this.config.relayOverride) return relayURL(this.config.relayOverride);
    if (this.deps.serverURL !== undefined) {
      return relayURL(typeof this.deps.serverURL === 'function' ? this.deps.serverURL() : this.deps.serverURL);
    }
    return this.resolveRelayOrigin();
  }
  private connection(): Promise<{ stable: boolean; replaced: boolean; endpointSwitched: boolean }> {
    return new Promise(resolve => {
      if (!this.live() || !this.identity) { resolve({ stable: false, replaced: false, endpointSwitched: false }); return; }
      const relayOrigin = this.resolveRelayOrigin();
      const relayTarget = normalizeRelayTarget(relayOrigin);
      const url = new URL(relayOrigin + '/api/mobile/relay/' + encodeURIComponent(this.config.relayId) + '/desktop');
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url, { headers: { authorization: 'Bearer ' + this.identity.account.token, 'x-klaus-device-id': this.identity.deviceId }, maxPayload: FRAME_LIMIT, perMessageDeflate: false, followRedirects: false, handshakeTimeout: this.deps.requestTimeoutMs ?? 30_000 });
      this.socket = socket;
      this.activeRelayTarget = relayTarget;
      this.lastDialedRelayTarget = relayTarget;
      let openedAt: number | undefined;
      let pingTimer: NodeJS.Timeout | undefined, pongTimer: NodeJS.Timeout | undefined, pingPayload: string | undefined;
      const connectionAbort = new AbortController(), relayAbort = (): void => connectionAbort.abort();
      this.abort.signal.addEventListener('abort', relayAbort, { once: true });
      socket.once('unexpected-response', (_request, response) => {
        response.destroy();
        if (!this.live()) return;
        this.retryAt = parseRetryAfter(response.headers['retry-after'] ?? null, this.now())
          ?? (response.statusCode === 429 ? this.now() + 60_000 : undefined);
        if (response.statusCode === 401) {
          this.stop();
          this.deps.authorizationExpired?.();
        } else socket.terminate();
      });
      socket.once('open', () => {
        if (!this.live() || this.switchingSocket === socket) { socket.terminate(); return; }
        openedAt = Date.now(); this.connected = true; this.error = null;
        this.powerChanged('connected');
        this.deps.log?.('relay_open', {});
        sendSocket(socket, { type: 'desktop_hello', protocolVersion: 1, friendsMessaging: this.deps.friendMessage ? 3 : 0, remoteAccessEnabled: this.config.enabled, desktopSecret: this.config.relaySecret, mobileTokenHash: createHash('sha256').update(this.config.token).digest('hex') }, FRAME_LIMIT);
        this.sendNotices();
        pingTimer = setInterval(() => {
          if (!this.live() || this.socket !== socket || socket.readyState !== WebSocket.OPEN || pongTimer) return;
          pingPayload = String(Date.now());
          pongTimer = setTimeout(() => {
            this.deps.log?.('relay_pong_timeout', {}); socket.terminate();
          }, this.deps.socketPongTimeoutMs ?? 60_000);
          pongTimer.unref();
          socket.ping(pingPayload, undefined, (error?: Error) => { if (error) socket.terminate(); });
        }, this.deps.socketHeartbeatMs ?? 10_000);
        pingTimer.unref();
      });
      socket.on('pong', data => {
        if (data.toString() !== pingPayload) return;
        if (pongTimer) clearTimeout(pongTimer); pongTimer = undefined; pingPayload = undefined;
      });
      socket.on('message', bytes => {
        if (!this.live() || this.socket !== socket) return;
        let message: JsonObject; try { message = object(JSON.parse(bytes.toString())); } catch { return; }
        this.message(message, socket, connectionAbort.signal);
      });
      socket.on('error', () => { if (this.live() && this.switchingSocket !== socket) { this.error = 'Relay disconnected'; this.powerChanged('error'); } });
      socket.once('close', code => {
        if (pingTimer) clearInterval(pingTimer); if (pongTimer) clearTimeout(pongTimer);
        const endpointSwitched = this.switchingSocket === socket;
        if (endpointSwitched) this.switchingSocket = undefined;
        this.deps.log?.('relay_closed', { code, connectedMs: openedAt === undefined ? 0 : Date.now() - openedAt, ...(endpointSwitched ? { endpointSwitched: true } : {}) });
        connectionAbort.abort(); this.abort.signal.removeEventListener('abort', relayAbort);
        if (this.socket === socket) {
          const hadFriendTransport = this.friendReady;
          this.socket = undefined; this.activeRelayTarget = undefined; this.connected = false; this.friendReady = false;
          if (!this.stopped && !endpointSwitched) this.error = 'Relay disconnected';
          this.powerChanged(this.stopped ? 'disconnected' : endpointSwitched ? 'connecting' : 'error');
          if (hadFriendTransport) this.connectionEvent('friends_disconnected', this.deps.friendDisconnected);
          this.clearAllRelayOutbound();
          for (const local of this.locals.values()) { local.diagnostics.close(); this.trackConnection(stopSocket(local.socket)); } this.locals.clear();
        }
        const replaced = code === RELAY_CLOSE_DESKTOP_REPLACED;
        resolve({ stable: !replaced && openedAt !== undefined && Date.now() - openedAt >= 60_000, replaced, endpointSwitched });
      });
      if (!this.live()) socket.terminate();
    });
  }
  private message(message: JsonObject, socket: WebSocket, signal: AbortSignal): void {
    const clientId = string(message.clientId);
    switch (message.type) {
      case 'desktop_hello_ack': {
        if (message.friendsMessaging === 3 && message.remoteAccessEnabled === this.config.enabled && this.deps.friendMessage && !this.friendReady) {
          this.friendReady = true; this.connectionEvent('friends_connected', this.deps.friendConnected);
        }
        break;
      }
      case 'friend_revoked': {
        const friendshipId = string(message.friendshipId);
        if (this.friendReady && this.deps.friendRevoked && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(friendshipId)) {
          this.connectionEvent('friends_revoked', () => this.deps.friendRevoked!(friendshipId));
        }
        break;
      }
      case 'friend_message': {
        const requestId = string(message.requestId);
        if (!requestId || requestId.length > 256 || this.requests.has(requestId) || this.requests.size >= 64) return;
        this.requests.add(requestId);
        this.track((async () => {
          try {
            if (!this.deps.friendMessage || !this.friendReady) throw new Error('Friend tasks are unavailable on this desktop');
            const result = await this.deps.friendMessage(object(message.message) as unknown as FriendMessage, signal);
            if (!signal.aborted && this.live()) this.sendRelayFrame(socket, { type: 'friend_message_response', requestId, ...result });
          } catch (error) {
            if (!signal.aborted && this.live()) this.sendRelayFrame(socket, { type: 'friend_message_response', requestId, accepted: false, error: 'The receiving computer could not admit this friend task' });
          } finally { this.requests.delete(requestId); }
        })());
        break;
      }
      case 'push_event_ack': {
        const eventId = string(message.eventId);
        if (eventId && eventId.length <= 512 && this.outbox) this.track(this.outbox.acknowledge(eventId, message.resolved === true));
        break;
      }
      case 'http_request': {
        const id = string(message.requestId); if (!id || id.length > 256 || this.requests.has(id) || this.requests.size >= 64) return;
        this.requests.add(id); this.track(this.forwardHTTP(message, socket, signal).finally(() => this.requests.delete(id))); break;
      }
      case 'mobile_ws_open': if (clientId && clientId.length <= 256) this.openLocal(clientId, socket, signal, message.catalogSync === 1); break;
      case 'mobile_ws_flow': {
        const local = this.locals.get(clientId); if (!local || typeof message.paused !== 'boolean') return;
        local.paused = message.paused;
        local.diagnostics.flow(local.paused);
        this.syncLocalFlow(local);
        break;
      }
      case 'mobile_ws_message': {
        const local = this.locals.get(clientId), data = string(message.data); if (!local || !data) return;
        if (Buffer.byteLength(data) + local.bytes + local.socket.bufferedAmount > MOBILE_BODY_LIMIT * 2) { local.diagnostics.close(); this.locals.delete(clientId); this.trackConnection(stopSocket(local.socket)); return; }
        const observedAt = local.diagnostics.enabled() ? performance.now() : undefined;
        const frame = observedAt === undefined ? undefined : diagnosticFrame(data, true);
        const diagnostic = frame ? local.diagnostics.begin({ ...frame.metadata,
          type: frame.metadata.diagnosticOperation === 'catalog' ? 'catalog_sync' : 'follow_task' }, observedAt) : undefined;
        if (local.paused) local.diagnostics.flow(true);
        if (local.socket.readyState === WebSocket.OPEN) this.writeLocal(local, { data, diagnostic });
        else {
          const queuedAt = diagnostic ? performance.now() : undefined;
          if (diagnostic) local.diagnostics.record(diagnostic, 'bridge_local_queued', { bytes: Buffer.byteLength(data), queueBytes: local.bytes });
          local.queued.push({ data, diagnostic, queuedAt }); local.bytes += Buffer.byteLength(data);
        }
        break;
      }
      case 'mobile_ws_close': {
        this.discardClientLane(clientId);
        const local = this.locals.get(clientId);
        if (local) { local.diagnostics.close(); this.locals.delete(clientId); this.trackConnection(stopSocket(local.socket)); }
        break;
      }
      default: break;
    }
  }
  private connectionEvent(event: string, callback?: () => void | Promise<void>): void {
    // The owning FriendsService drains its reconciliation jobs. Waiting for
    // them here could deadlock stop() against a queued ensureFriendTransport().
    try { void Promise.resolve(callback?.()).catch(() => this.deps.log?.(event + '_failed', {})); }
    catch { this.deps.log?.(event + '_failed', {}); }
  }
  private async forwardHTTP(message: JsonObject, socket: WebSocket, signal: AbortSignal): Promise<void> {
    const requestId = string(message.requestId);
    if (!this.config.enabled) {
      if (!signal.aborted && this.live()) this.sendRelayFrame(socket, { type: 'http_response', requestId, status: 403,
        body: JSON.stringify({ error: { type: 'remote_access_disabled', message: 'Remote access is disabled' } }) });
      return;
    }
    let timeout: AbortSignal | undefined;
    try {
      const path = string(message.path), method = string(message.method) || 'GET';
      const url = new URL(path, this.config.localBaseURL);
      if (!['GET', 'HEAD', 'POST'].includes(method) || !path.startsWith('/api/mobile/') || url.origin !== this.config.localBaseURL || !url.pathname.startsWith('/api/mobile/') || path.includes('\\')) throw new Error('Invalid desktop request');
      const body = typeof message.body === 'string' ? message.body : undefined;
      if (body && Buffer.byteLength(body) > MOBILE_BODY_LIMIT) throw new Error('Desktop request is too large');
      const isIdempotent = method === 'GET' || method === 'HEAD';
      timeout = AbortSignal.timeout(this.deps.requestTimeoutMs ?? 30_000);
      const requestSignal = AbortSignal.any([signal, timeout]);
      const requestFetch = this.deps.fetch ?? fetch;
      const runOnce = async (): Promise<{ status: number; body: string; contentType: string }> => {
        const response = await requestFetch(url, {
          method,
          headers: { authorization: 'Bearer ' + this.config.token, 'content-type': 'application/json' },
          body: method === 'POST' ? body : undefined,
          signal: requestSignal,
          redirect: 'error',
        });
        const text = await responseText(response, MOBILE_BODY_LIMIT);
        return {
          status: response.status,
          body: text,
          contentType: response.headers.get('content-type') || 'application/json; charset=utf-8',
        };
      };
      let reply: { status: number; body: string; contentType: string };
      try {
        reply = await runOnce();
      } catch (firstError) {
        if (!isIdempotent || signal.aborted || timeout.aborted || !this.live() || !isRetryableLoopbackSocketError(firstError)) {
          throw firstError;
        }
        // Retry once on a pooled keep-alive socket reset for idempotent loopback reads only.
        const retryCause = errorCauseCode(firstError);
        this.deps.log?.('relay_http_forward_retry', {
          method,
          path,
          error: errorMessage(firstError),
          ...(retryCause ? { causeCode: retryCause } : {}),
        });
        reply = await runOnce();
      }
      if (!signal.aborted && this.live()) this.sendRelayFrame(socket, { type: 'http_response', requestId, status: reply.status, body: reply.body, contentType: reply.contentType });
    } catch (error) {
      const timedOut = !signal.aborted && (timeout?.aborted === true || isLoopbackTimeoutError(error));
      const causeCode = errorCauseCode(error);
      this.deps.log?.('relay_http_forward_failed', {
        method: string(message.method) || 'GET',
        path: string(message.path),
        error: errorMessage(error),
        ...(causeCode ? { causeCode } : {}),
        timedOut,
      });
      if (!signal.aborted && this.live()) {
        if (timedOut) {
          this.sendRelayFrame(socket, {
            type: 'http_response',
            requestId,
            status: 504,
            body: JSON.stringify({ error: { type: 'desktop_request_timeout', message: 'Desktop request timed out' } }),
            contentType: 'application/json; charset=utf-8',
          });
        } else {
          this.sendRelayFrame(socket, { type: 'error', requestId, code: 'desktop_request_failed', message: 'Desktop request failed' });
        }
      }
    }
  }
  private openLocal(id: string, relay: WebSocket, signal: AbortSignal, catalogSync = false): void {
    if (!this.config.enabled) { if (!signal.aborted && this.live()) this.sendRelayFrame(relay, { type: 'mobile_ws_close', clientId: id, code: 1008, reason: 'Remote access is disabled' }); return; }
    this.discardClientLane(id);
    const old = this.locals.get(id); if (old) { old.diagnostics.close(); this.trackConnection(stopSocket(old.socket)); }
    if (!old && this.locals.size >= 64) return;
    const socket = new WebSocket(this.config.localBaseURL.replace(/^http/u, 'ws') + '/api/mobile/ws', {
      headers: { authorization: 'Bearer ' + this.config.token, ...(catalogSync ? { 'x-klaus-mobile-catalog': '1' } : {}) },
      maxPayload: MOBILE_BODY_LIMIT, perMessageDeflate: false, handshakeTimeout: this.deps.requestTimeoutMs ?? 30_000,
    });
    const local: LocalConnection = { socket, queued: [], bytes: 0, paused: false, backpressured: false, interactive: catalogSync,
      diagnostics: new MobileLoadDiagnostics(event => this.deps.log?.('load_diagnostic', event), undefined,
        { layer: 'outerRelay', enabled: () => this.deps.diagnosticsEnabled?.() === true }) }; this.locals.set(id, local);
    const current = (): boolean => this.live() && !signal.aborted && this.locals.get(id) === local;
    socket.once('open', () => {
      if (!current()) { socket.terminate(); return; }
      this.syncLocalFlow(local);
      for (const item of local.queued) {
        if (socket.bufferedAmount + Buffer.byteLength(item.data) > MOBILE_BODY_LIMIT * 2) { socket.close(1013, 'relay consumer too slow'); break; }
        this.writeLocal(local, item);
      }
      local.queued = []; local.bytes = 0;
    });
    socket.on('message', bytes => {
      if (!current()) return;
      const observedAt = local.diagnostics.enabled() ? performance.now() : undefined;
      const data = bytes.toString();
      let frame = observedAt === undefined ? undefined : diagnosticFrame(data);
      const sample = Boolean(frame && (frame.fields.index === undefined || frame.fields.index === 0 || frame.last));
      local.diagnostics.observeResponse(frame?.metadata, observedAt);
      if (sample && frame) local.diagnostics.record(frame.metadata, 'bridge_response_received', { ...frame.fields, bytes: Buffer.byteLength(data) }, observedAt);
      let writeStartedAt = 0;
      this.sendRelayFrame(relay, { type: 'mobile_ws_message', clientId: id, data }, {
        clientId: id,
        interactive: catalogSync,
        clearDiagnostics: () => { frame = undefined; },
        observe: observation => {
          if (!frame) return;
          const fields = { ...frame.fields, bytes: observation.bytes, bufferedBytes: observation.bufferedBytes };
          if (observation.phase === 'started') {
            writeStartedAt = performance.now();
            if (sample) local.diagnostics.record(frame.metadata, 'bridge_relay_write_started', fields);
          } else {
            const wireBytes = observation.success ? local.diagnostics.wrote(frame.metadata, observation.bytes) : undefined;
            if (sample) local.diagnostics.record(frame.metadata, 'bridge_relay_write_complete',
              { ...fields, wireBytes, durationMs: writeStartedAt > 0 ? performance.now() - writeStartedAt : 0, errorCode: observation.success ? undefined : 'send_failed' });
            if (!observation.success) local.diagnostics.finish(frame.metadata, 'send_failed');
            else if (frame.last && ['task_follow_ready', 'error'].includes(frame.metadata.diagnosticMessage)) local.diagnostics.finish(frame.metadata);
          }
        },
      });
    });
    socket.on('error', () => {
      if (current()) this.sendRelayFrame(relay, { type: 'error', clientId: id, code: 'desktop_ws_failed', message: 'Desktop WebSocket failed' }, { clientId: id, interactive: catalogSync });
    });
    socket.once('close', (code, reason) => {
      if (this.locals.get(id) !== local) return;
      this.locals.delete(id);
      const closeReason = reason.toString().slice(0, 120);
      if (this.live() && !signal.aborted) {
        this.sendRelayFrame(relay, { type: 'mobile_ws_close', clientId: id, code, reason: closeReason }, {
          clientId: id,
          interactive: catalogSync,
          onDiscard: () => local.diagnostics.close(),
          observe: observation => { if (observation.phase === 'complete') local.diagnostics.close(); },
        });
      } else {
        this.discardClientLane(id);
        local.diagnostics.close();
      }
    });
  }
  private writeLocal(local: LocalConnection, item: LocalQueuedFrame): void {
    const startedAt = item.diagnostic ? performance.now() : 0;
    if (item.diagnostic) local.diagnostics.record(item.diagnostic, 'bridge_local_write_started', {
      bytes: Buffer.byteLength(item.data), bufferedBytes: local.socket.bufferedAmount,
      durationMs: item.queuedAt === undefined ? undefined : startedAt - item.queuedAt,
    });
    local.socket.send(item.data, error => {
      if (error) local.socket.terminate();
      if (item.diagnostic) local.diagnostics.record(item.diagnostic, 'bridge_local_write_complete',
        { durationMs: performance.now() - startedAt, errorCode: error ? 'send_failed' : undefined });
      if (error) local.diagnostics.finish(item.diagnostic, 'send_failed');
    });
  }
  private register(forceFull: boolean): Promise<boolean> {
    if (this.retryAt !== undefined) {
      if (this.retryAt > this.now()) return Promise.resolve(false);
      this.retryAt = undefined;
    }
    const existing = this.registration;
    if (existing) {
      if (!forceFull || existing.forceFull) return existing.promise;
      return existing.promise.catch(() => false).then(() => {
        if (!this.live()) return false;
        return this.register(true);
      });
    }
    const entry: { forceFull: boolean; promise: Promise<boolean> } = {
      forceFull,
      promise: Promise.resolve(false),
    };
    entry.promise = this.postRegistration(forceFull).finally(() => {
      if (this.registration === entry) this.registration = undefined;
    });
    this.registration = entry;
    return entry.promise;
  }
  private async postRegistration(forceFull: boolean): Promise<boolean> {
    const account = this.account(); if (!account) { this.stop(); return false; }
    const platform = this.deps.platform ?? process.platform;
    if (!this.identity) {
      const readMachine = this.deps.machineIdentifier ?? (() => readMobileMachineIdentifier(platform));
      const deviceId = await mobileDeviceId(this.deps.configRoot, account.userId, platform, readMachine);
      const machineId = await readMachine().catch(() => undefined);
      const current = this.account();
      if (current?.token !== account.token || current.userId !== account.userId) { this.stop(); return false; }
      const { machineFingerprint } = localMachineIdentities(account.userId, platform, machineId);
      this.identity = { account: { ...account }, deviceId, machineFingerprint };
      this.outbox ??= new MobilePushOutbox(this.deps.configRoot, account.userId, event => this.deps.log?.(event, {}));
      await this.outbox.ready;
    }
    if (!this.live()) return false;
    const deviceId = this.identity.deviceId;
    const machineFingerprint = this.identity.machineFingerprint;
    const controlOrigin = this.resolveControlOrigin();
    const post = async (path: string, body: JsonObject): Promise<{ status: number; body?: JsonObject }> => {
      if (!this.live()) throw new DOMException('Account changed', 'AbortError');
      const response = await (this.deps.fetch ?? fetch)(controlOrigin + '/api/mobile/devices/' + path, { method: 'POST', headers: { authorization: 'Bearer ' + account.token, 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(this.deps.requestTimeoutMs ?? 30_000)]) });
      const now = this.now();
      if (response.ok) {
        this.retryAt = undefined;
      } else {
        const retryAt = parseRetryAfter(response.headers.get('retry-after'), now)
          ?? (response.status === 429 ? now + 60_000 : undefined);
        if (retryAt !== undefined) this.retryAt = retryAt;
      }
      let parsed: JsonObject | undefined;
      if (path === 'register' && response.status >= 200 && response.status < 300) {
        const text = await responseText(response, 32 * 1024).catch(() => '');
        if (text) {
          try {
            const raw: unknown = JSON.parse(text);
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as JsonObject;
          } catch { /* ignore non-JSON register response bodies */ }
        }
      } else {
        await response.body?.cancel();
      }
      if (!this.live()) throw new DOMException('Account changed', 'AbortError');
      return { status: response.status, body: parsed };
    };
    const directAd = this.config.allowDesktopRemoteExecution ? this.deps.directAdvertisement?.() ?? null : null;
    const defaultName = this.deps.hostname ?? readDefaultMobileDeviceName(platform);
    const appVersion = this.deps.appVersion?.trim() || undefined;
    const registerBody: JsonObject = {
      deviceId,
      name: defaultName,
      platform,
      relayId: this.config.relayId,
      relayUrl: this.config.relayOverride || controlOrigin,
      ...(appVersion ? { appVersion } : {}),
      features: {
        ...MOBILE_FEATURES,
        friendsMessaging: this.deps.friendMessage ? 3 : 0,
        desktopSessions: this.config.allowDesktopRemoteExecution ? 1 : 0,
        desktopControlSafety: 1,
        ...(machineFingerprint ? { machineFingerprint } : {}),
        ...(directAd ? { desktopDirect: directAd } : {}),
      },
    };
    const digest = createHash('sha256')
      .update(controlOrigin)
      .update('\0')
      .update(stableStringify(registerBody))
      .digest('hex');

    const sendFullRegister = async (allowLegacyHeartbeatFallback: boolean): Promise<boolean> => {
      const result = await post('register', registerBody);
      let status = result.status;
      if (status >= 200 && status < 300) {
        this.lastFullRegisterAt = this.now();
        this.lastFullRegisterDigest = digest;
        const resolvedName = string(object(result.body?.device).name).trim();
        if (resolvedName) this.deps.deviceNameResolved?.(resolvedName);
      } else if (
        allowLegacyHeartbeatFallback
        && !this.deps.friendMessage
        && !this.retryAt
        && ![401, 403, 429].includes(status)
      ) {
        status = (await post('heartbeat', { deviceId, relayId: this.config.relayId })).status;
      }
      if (status === 401) {
        this.error = 'Account authorization expired';
        this.stop();
        this.deps.authorizationExpired?.();
        return false;
      }
      return this.live() && status >= 200 && status < 300;
    };

    const fullSyncIntervalMs = Math.max(1, this.deps.fullRegisterIntervalMs ?? DEFAULT_FULL_REGISTER_INTERVAL_MS);
    const needsFullRegister = forceFull
      || this.lastFullRegisterAt === undefined
      || this.lastFullRegisterDigest !== digest
      || (this.now() - this.lastFullRegisterAt) >= fullSyncIntervalMs;
    if (needsFullRegister) {
      return sendFullRegister(true);
    }

    const heartbeatResult = await post('heartbeat', { deviceId, relayId: this.config.relayId });
    if (heartbeatResult.status >= 200 && heartbeatResult.status < 300) {
      return this.live();
    }
    if (heartbeatResult.status === 401) {
      this.error = 'Account authorization expired';
      this.stop();
      this.deps.authorizationExpired?.();
      return false;
    }
    if ((heartbeatResult.status === 404 || heartbeatResult.status === 405) && !this.retryAt) {
      // Device record is missing on the server (or endpoint unavailable): immediately re-register.
      this.lastFullRegisterAt = undefined;
      this.lastFullRegisterDigest = undefined;
      return sendFullRegister(false);
    }
    return false;
  }
  private async heartbeat(): Promise<void> {
    const interval = this.deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    let backoff = interval;
    let wait = jitterHeartbeatDelay(interval, () => this.random());
    while (this.live()) {
      await this.sleep(wait, this.abort.signal).catch(() => {});
      if (!this.live()) break;
      // The supervisor owns registration during disconnects, including eviction cooldowns.
      if (!this.connected) {
        backoff = interval;
        wait = jitterHeartbeatDelay(interval, () => this.random());
        continue;
      }
      const registered = await this.register(false).catch(() => false);
      if (registered) {
        backoff = interval;
        wait = jitterHeartbeatDelay(interval, () => this.random());
      } else {
        backoff = Math.min(120_000, Math.round(backoff * (1.5 + this.random() * 0.5)));
        const retryRemaining = this.retryAt !== undefined ? Math.max(0, this.retryAt - this.now()) : 0;
        wait = retryRemaining > 0
          ? Math.min(2_147_483_647, retryRemaining + Math.floor(this.random() * Math.min(RETRY_AFTER_JITTER_MS, Math.max(1, interval))))
          : backoff;
      }
      if (this.live() && this.connected) this.sendNotices();
    }
  }
}
