import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { ComputerUseBackend, NativeRequest } from '../services/computer-use/types';
import { deadline, object } from '../services/computer-use/types';
import type { ComputerUsePasswordStore } from '../services/computer-use/policy';

export interface ComputerUseHelperCommand { executable: string; args?: string[]; env?: NodeJS.ProcessEnv }
export interface VirtualInputKeyEvent {
  keyCode: number;
  text: string;
  modifiers: string[];
  isRepeat: boolean;
  atMs: number;
}
export interface CompanionGestureEvent {
  gesture: 'ptt-start' | 'ptt-end' | 'double-tap';
  atMs: number;
}
export interface NativeOverlayActionEvent {
  surface: 'companionIsland' | 'confirmPill' | 'permissionGuide' | 'receiptCard' | 'notes' | 'diagnostics' | 'canvas' | 'guide';
  action: string;
  inputFocused?: boolean;
  companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
  requestId?: string;
  method?: string;
  permission?: string;
  path?: string;
  text?: string;
  form?: 'collapsed' | 'expanded';
  xRatio?: number;
  yRatio?: number;
  anchor?: 'left' | 'center' | 'right';
}
export interface DeltaFrameDirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface DeltaFrameEvent {
  streamId: string;
  seq: number;
  isKeyframe: boolean;
  atMs: number;
  capturedAtMs: number;
  captureLatencyMs: number;
  width: number;
  height: number;
  displayId: number;
  windowId: number;
  dropped: number;
  suppressedStatic: number;
  foregroundPid?: number;
  lumaDelta: number;
  dirtyRects: DeltaFrameDirtyRect[];
  secureInputProtected: boolean;
  redactedCount: number;
  mimeType: string;
  imageBytes: number;
  videoTicket?: string;
  imageBase64?: string;
}
export interface ForegroundChangedEvent {
  pid: number;
  secureInputActive?: boolean;
  path?: string;
  appName: string;
  bundleId: string;
  windowTitle: string;
  windowId: number;
  atMs: number;
}

export function parseForegroundChangedLine(line: string): ForegroundChangedEvent | null {
  if (!line.includes('"event":"foregroundChanged"') && !line.includes('"event": "foregroundChanged"')) {
    return null;
  }
  try {
    const parsed = object(JSON.parse(line), 'foregroundChanged event');
    if (parsed.event !== 'foregroundChanged' || typeof parsed.pid !== 'number') return null;
    return {
      pid: parsed.pid,
      ...(parsed.secureInputActive === true ? { secureInputActive: true } : {}),
      ...(typeof parsed.path === 'string' ? { path: parsed.path } : {}),
      appName: typeof parsed.appName === 'string' ? parsed.appName : '',
      bundleId: typeof parsed.bundleId === 'string' ? parsed.bundleId : '',
      windowTitle: typeof parsed.windowTitle === 'string' ? parsed.windowTitle : '',
      windowId: typeof parsed.windowId === 'number' ? parsed.windowId : 0,
      atMs: typeof parsed.atMs === 'number' ? parsed.atMs : Date.now(),
    };
  } catch {
    return null;
  }
}

export function parseDeltaFrameLine(line: string): DeltaFrameEvent | null {
  if (!line.includes('"event":"deltaFrame"') && !line.includes('"event": "deltaFrame"')) {
    return null;
  }
  try {
    const parsed = object(JSON.parse(line), 'deltaFrame event');
    if (parsed.event !== 'deltaFrame' || typeof parsed.seq !== 'number') return null;
    const rawRects = Array.isArray(parsed.dirtyRects) ? parsed.dirtyRects : [];
    const dirtyRects: DeltaFrameDirtyRect[] = [];
    for (const item of rawRects) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const r = item as Record<string, unknown>;
        if (typeof r.x === 'number' && typeof r.y === 'number' && typeof r.width === 'number' && typeof r.height === 'number') {
          dirtyRects.push({ x: r.x, y: r.y, width: r.width, height: r.height });
        }
      }
    }
    return {
      streamId: typeof parsed.streamId === 'string' ? parsed.streamId : '',
      seq: parsed.seq,
      isKeyframe: parsed.isKeyframe === true,
      atMs: typeof parsed.atMs === 'number' ? parsed.atMs : Date.now(),
      capturedAtMs: typeof parsed.capturedAtMs === 'number' ? parsed.capturedAtMs : Date.now(),
      captureLatencyMs: typeof parsed.captureLatencyMs === 'number' ? parsed.captureLatencyMs : 0,
      width: typeof parsed.width === 'number' ? parsed.width : 0,
      height: typeof parsed.height === 'number' ? parsed.height : 0,
      displayId: typeof parsed.displayId === 'number' ? parsed.displayId : 0,
      windowId: typeof parsed.windowId === 'number' ? parsed.windowId : 0,
      dropped: typeof parsed.dropped === 'number' ? parsed.dropped : 0,
      foregroundPid: typeof parsed.foregroundPid === 'number' && parsed.foregroundPid > 0 ? parsed.foregroundPid : undefined,
      suppressedStatic: typeof parsed.suppressedStatic === 'number' ? parsed.suppressedStatic : 0,
      lumaDelta: typeof parsed.lumaDelta === 'number' ? parsed.lumaDelta : 0,
      dirtyRects,
      secureInputProtected: parsed.secureInputProtected === true,
      redactedCount: typeof parsed.redactedCount === 'number' ? parsed.redactedCount : 0,
      mimeType: typeof parsed.mimeType === 'string' ? parsed.mimeType : 'image/jpeg',
      imageBytes: typeof parsed.imageBytes === 'number' ? parsed.imageBytes : 0,
      ...(parsed.secureInputProtected !== true && typeof parsed.videoTicket === 'string' ? { videoTicket: parsed.videoTicket } : {}),
      ...(parsed.secureInputProtected !== true && typeof parsed.imageBase64 === 'string' ? { imageBase64: parsed.imageBase64 } : {}),
    };
  } catch { /* fall through */ }
  return null;
}

export function parseOverlayActionLine(line: string): NativeOverlayActionEvent | null {
  if (!line.includes('"event":"overlayAction"') && !line.includes('"event": "overlayAction"')) {
    return null;
  }
  try {
    const parsed = object(JSON.parse(line), 'overlayAction event');
    if (
      parsed.event === 'overlayAction'
      && (parsed.surface === 'companionIsland' || parsed.surface === 'confirmPill' || parsed.surface === 'permissionGuide' || parsed.surface === 'receiptCard'
        || parsed.surface === 'notes' || parsed.surface === 'diagnostics' || parsed.surface === 'canvas' || parsed.surface === 'guide')
      && typeof parsed.action === 'string'
    ) {
      return {
        surface: parsed.surface,
        action: parsed.action,
        ...(typeof parsed.inputFocused === 'boolean' ? { inputFocused: parsed.inputFocused } : {}),
        ...(parsed.companionModelSpeed === 'fast' || parsed.companionModelSpeed === 'balanced' || parsed.companionModelSpeed === 'deliberate'
          ? { companionModelSpeed: parsed.companionModelSpeed } : {}),
        ...(typeof parsed.requestId === 'string' ? { requestId: parsed.requestId } : {}),
        ...(typeof parsed.method === 'string' ? { method: parsed.method } : {}),
        ...(typeof parsed.permission === 'string' ? { permission: parsed.permission } : {}),
        ...(typeof parsed.path === 'string' ? { path: parsed.path } : {}),
        ...(typeof parsed.text === 'string' ? { text: parsed.text } : {}),
        ...(parsed.form === 'collapsed' || parsed.form === 'expanded' ? { form: parsed.form } : {}),
        ...(typeof parsed.xRatio === 'number' && Number.isFinite(parsed.xRatio) ? { xRatio: parsed.xRatio } : {}),
        ...(typeof parsed.yRatio === 'number' && Number.isFinite(parsed.yRatio) ? { yRatio: parsed.yRatio } : {}),
        ...(parsed.anchor === 'left' || parsed.anchor === 'center' || parsed.anchor === 'right' ? { anchor: parsed.anchor } : {}),
      };
    }
  } catch { /* fall through */ }
  return null;
}

export function parseCompanionGestureLine(line: string): CompanionGestureEvent | null {
  if (!line.includes('"event":"companionGesture"') && !line.includes('"event": "companionGesture"')) {
    return null;
  }
  try {
    const parsed = object(JSON.parse(line), 'companionGesture event');
    const rawGesture = typeof parsed.gesture === 'string' ? parsed.gesture : parsed.kind;
    if (
      parsed.event === 'companionGesture'
      && (rawGesture === 'ptt-start' || rawGesture === 'ptt-end' || rawGesture === 'double-tap')
    ) {
      return {
        gesture: rawGesture,
        atMs: typeof parsed.atMs === 'number' ? parsed.atMs : Date.now(),
      };
    }
  } catch { /* fall through */ }
  return null;
}

export const PERSISTENT_SESSION_METHODS: readonly string[] = [
  'resolve',
  'listApps',
  'activate',
  'state',
  'appshot',
  'action',
  'desktopState',
  'desktopAction',
  'batchExecute',
  'triggerSymbolicHotKey',
  'borrowSymbolicHotKey',
  'restoreSymbolicHotKey',
  'axState',
  'releaseAxAssertions',
  'setCursorIsolation',
  'setVirtualInputRouting',
  'setCompanionGestureTap',
  'startReviewRecording',
  'appendReviewFrame',
  'appendReviewAudio',
  'stopReviewRecording',
  'startDeltaFrameStream',
  'updateDeltaFrameStream',
  'stopDeltaFrameStream',
  'deltaFrameStreamStatus',
  'systemSettingsWindowBounds',
  'foregroundWindow',
  'windowFrame',
  'setForegroundWatch',
  'evaluatePrivacyRedaction',
  'invalidateCapture',
  'setExcludedWindowIds',
  'overlayStatus',
  'overlayCompanionIsland',
  'overlayReceiptCard',
  'overlayPointer',
  'overlayGuide',
  'overlayConfirmPill',
  'overlayPermissionGuide',
  'overlayUtility',
  'overlaySnapshot',
  'overlayCloseAll',
];
interface Queued {
  request: NativeRequest | (Omit<NativeRequest, 'method'> & { method: 'capabilities' | 'loginPasswordPresence' | 'promptLoginPassword' | 'deleteLoginPassword' }); signal: AbortSignal;
  resolve(value: unknown): void; reject(error: Error): void; abort(): void;
}

/** Each child performs one bounded OS operation and owns no client/session state. */
export class NativeComputerUse implements ComputerUseBackend {
  private readonly queue: Queued[] = [];
  private readonly pending = new Set<Promise<unknown>>();
  private readonly controller = new AbortController();
  private active?: { child: ChildProcessWithoutNullStreams; cancel(reason: Error): void };
  private initialized?: Promise<void>;
  private supported = false;
  private error = 'Computer Use native backend has not been initialized';
  private closing = false;
  private lastOwnInputAt = 0;
  private cooldownUntil = 0;
  private passwordSupported = false;
  private audioSupported = false;
  private persistentSessionSupported = false;
  private nativeOverlaySupported = false;
  private excludedWindowIds: number[] = [];
  private persistent?: {
    child: ChildProcessWithoutNullStreams;
    ready: Promise<void>;
    buffer: string;
    stderrBytes: number;
    exited: Promise<void>;
    closed: boolean;
    voice?: { id: string; receive(row: Record<string, unknown>): void; failed(error: Error): void };
    onLine?: (line: string) => void;
    onClose?: (err: Error) => void;
  };
  private retiring?: Promise<void>;
  private permissionSession = false;
  private gestureTapEnabled = false;
  private readonly residentWork = new Set<string>();
  private passwordSequence = 0;
  private readonly passwordResource = randomUUID();
  constructor(private readonly options: {
    command?: ComputerUseHelperCommand;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    autoUnlockEnabled?(): boolean;
    canStartPermissionGuide?(): boolean;
    onVirtualKey?(event: VirtualInputKeyEvent): void;
    onCompanionGesture?(event: CompanionGestureEvent): void;
    onOverlayAction?(event: NativeOverlayActionEvent): void;
    onDeltaFrame?(event: DeltaFrameEvent): void;
    onForegroundChanged?(event: ForegroundChangedEvent): void;
  }) {}
  supportsNativeOverlay(): boolean {
    return this.nativeOverlaySupported && this.persistentSessionSupported && !this.closing;
  }
  readonly loginPassword: ComputerUsePasswordStore = {
    available: () => this.passwordSupported && !this.closing,
    hasPassword: async signal => {
      const result = object(await this.passwordRequest('loginPasswordPresence', signal));
      if (typeof result.hasLoginPassword !== 'boolean') throw new Error('Invalid native login password presence');
      return result.hasLoginPassword;
    },
    prompt: async signal => {
      const operationId = randomUUID(), value = await this.passwordRequest('promptLoginPassword', signal, operationId);
      let result: Record<string, unknown>;
      try {
        result = object(value);
        if (typeof result.cancelled !== 'boolean' || typeof result.stored !== 'boolean' || typeof result.hasLoginPassword !== 'boolean'
          || (result.cancelled && result.stored) || (!result.cancelled && !result.hasLoginPassword)) throw new Error('Invalid native password prompt result');
      } catch {
        if (!await this.discardPassword(operationId)) throw new Error('Invalid password prompt result; removal of any newly saved credential could not be confirmed');
        throw new Error('Invalid native password prompt result');
      }
      return { cancelled: result.cancelled === true, created: result.stored === true, discard: async () => {
        if (result.stored && !await this.discardPassword(operationId)) throw new Error('Removal of the new login password could not be confirmed');
      } };
    },
    remove: async signal => {
      const result = object(await this.passwordRequest('deleteLoginPassword', signal));
      if (result.deleted !== true) throw new Error('Login password deletion was not confirmed');
    },
  };
  private passwordRequest(method: 'loginPasswordPresence' | 'promptLoginPassword' | 'deleteLoginPassword', signal: AbortSignal, operationId = randomUUID()) {
    if (!this.loginPassword.available()) return Promise.reject(new Error('Lock-screen auto-unlock is macOS-only and requires the current native helper'));
    return this.enqueue({ resourceId: this.passwordResource, operationId, generation: 1, sequence: ++this.passwordSequence, method, args: {} }, signal);
  }
  /** Cancellation cleanup is limited to the new item tagged by this operation, including during shutdown. */
  private discardPassword(owner: string): Promise<boolean> {
    const command = this.options.command; if (!command) return Promise.resolve(false);
    const task = new Promise<boolean>(resolve => {
      const operationId = randomUUID(), sequence = ++this.passwordSequence;
      let child: ChildProcessWithoutNullStreams;
      try { child = spawn(command.executable, command.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...(command.env ?? process.env), KLAUS_HOST_PID: String(process.pid) } }); }
      catch { resolve(false); return; }
      let output = '', failed = false;
      const timer = setTimeout(() => { failed = true; child.kill('SIGKILL'); }, 5000);
      child.on('error', () => { failed = true; }); child.stdin.on('error', () => { failed = true; }); child.stderr.resume();
      child.stdout.on('data', chunk => { output += String(chunk); if (output.length > 4096) { failed = true; child.kill('SIGKILL'); } });
      child.once('close', code => {
        clearTimeout(timer);
        try { const reply = object(JSON.parse(output)); resolve(!failed && code === 0 && reply.ok === true && reply.operationId === operationId
          && reply.resourceId === this.passwordResource && reply.generation === 1 && reply.sequence === sequence && object(reply.result).deleted === true); }
        catch { resolve(false); }
      });
      child.stdin.end(JSON.stringify({ resourceId: this.passwordResource, operationId, generation: 1, sequence,
        method: 'discardLoginPassword', args: { owner } }));
    });
    this.pending.add(task); void task.finally(() => this.pending.delete(task)).catch(() => {}); return task;
  }
  availability() { return { available: this.supported && !this.closing, ...(this.error ? { error: this.error } : {}) }; }
  /** System audio capture is an explicit native capability, never a fallback. */
  audioAvailable() { return this.audioSupported && this.supported && !this.closing; }
  initialize(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Computer Use native backend is closed'));
    return this.initialized ??= (async () => {
      const platform = this.options.platform ?? process.platform;
      if (platform !== 'darwin' && platform !== 'win32') { this.error = `Computer Use native backend is not installed for ${platform}`; return; }
      if (!this.options.command) { this.error = 'Computer Use helper is missing'; return; }
      try {
        const response = object(await this.enqueue({ resourceId: randomUUID(), operationId: randomUUID(), generation: 1, sequence: 1,
          method: 'capabilities', args: {} }, this.controller.signal));
        if (response.version !== 1 || response.supported !== true) throw new Error('Computer Use helper protocol is unavailable');
        this.passwordSupported = platform === 'darwin' && response.autoUnlock === true;
        this.audioSupported = platform === 'darwin' && response.audio === true;
        this.persistentSessionSupported = platform === 'darwin' && response.persistentSession === true;
        this.nativeOverlaySupported = platform === 'darwin' && response.nativeOverlay === true;
        this.supported = true; this.error = '';
      } catch (error) { this.error = error instanceof Error ? error.message : 'Computer Use helper failed'; }
    })();
  }
  request(request: NativeRequest, signal: AbortSignal): Promise<unknown> {
    if (!this.supported) return Promise.reject(new Error(this.error));
    return this.enqueue(request, signal);
  }
  private enqueue(request: Queued['request'], signal: AbortSignal): Promise<unknown> {
    if (this.closing || signal.aborted) return Promise.reject(new Error('Computer Use native operation was cancelled'));
    if (this.queue.length >= 32) return Promise.reject(new Error('Computer Use native operation queue is full'));
    let item!: Queued;
    const task = new Promise<unknown>((resolve, reject) => {
      item = { request, signal, resolve, reject, abort: () => {
        const index = this.queue.indexOf(item);
        if (index >= 0) { this.queue.splice(index, 1); signal.removeEventListener('abort', item.abort); reject(new Error('Computer Use queued operation was cancelled')); }
      } };
      this.queue.push(item); signal.addEventListener('abort', item.abort, { once: true });
    });
    this.pending.add(task); void task.finally(() => this.pending.delete(task)).catch(() => {});
    this.pump(); return task;
  }
  /** Update the set of host overlay CGWindowIDs excluded from macOS SCContentFilter captures. */
  setExcludedWindowIds(windowIds: readonly number[]): void {
    const normalized = [...new Set(windowIds.filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b);
    if (
      normalized.length === this.excludedWindowIds.length
      && normalized.every((id, idx) => id === this.excludedWindowIds[idx])
    ) {
      return;
    }
    this.excludedWindowIds = normalized;
    this.pushExcludedWindowIdsToPersistent();
  }
  private pushExcludedWindowIdsToPersistent(): void {
    if (!this.supported || !this.persistentSessionSupported || this.closing) return;
    if (!this.persistent || this.persistent.closed) return;
    void this.request({
      resourceId: this.passwordResource,
      operationId: randomUUID(),
      generation: 1,
      sequence: ++this.passwordSequence,
      method: 'setExcludedWindowIds',
      args: { windowIds: this.excludedWindowIds },
    }, AbortSignal.timeout(2000)).catch(() => {});
  }
  /** Stop any resident capture stream inside the persistent macOS helper (best-effort). */
  invalidateCapture(): void {
    if (!this.persistent || this.persistent.closed || this.closing) return;
    // Serialize with captures so an in-flight observation cannot repopulate a retired pool.
    void this.enqueue({
      resourceId: this.passwordResource, operationId: randomUUID(), generation: 1,
      sequence: ++this.passwordSequence, method: 'invalidateCapture', args: {},
    }, AbortSignal.timeout(5000)).catch(() => {});
  }
  private killPersistent(session: NonNullable<NativeComputerUse['persistent']>, graceful = false): void {
    if (this.persistent === session) this.persistent = undefined;
    if (session.closed) return;
    session.closed = true;
    const child = session.child;
    if (graceful && !child.stdin.destroyed && child.stdin.writable) {
      try {
        child.stdin.end(`${JSON.stringify({
          resourceId: this.passwordResource,
          operationId: randomUUID(),
          generation: 1,
          sequence: ++this.passwordSequence,
          method: 'shutdown',
          args: {},
        })}\n`);
      } catch {
        child.kill('SIGTERM');
      }
    } else {
      child.kill('SIGTERM');
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 500);
    void session.exited.finally(() => clearTimeout(timer));
  }
  openVoiceChannel(receive: (row: Record<string, unknown>) => void, failed: (error: Error) => void) {
    if (this.closing || !this.options.command || !this.supportsNativeOverlay() || this.retiring) return;
    const session = this.ensurePersistentSession(this.options.command);
    if (session.voice) throw new Error('Native microphone already reserved');
    const input = session.child.stdio[3];
    if (!(input instanceof Writable)) return;
    const id = randomUUID();
    session.voice = { id, receive, failed };
    const send = (command: Record<string, unknown>) => {
      if (session.voice?.id !== id || session.closed) return;
      if (input.writableLength > 1024 * 1024) {
        this.killPersistent(session);
        return;
      }
      input.write(JSON.stringify({ id, command }) + '\n');
    };
    void session.ready.catch(error => {
      if (session.voice?.id === id) failed(error);
    });
    return { send, close: () => {
      if (session.voice?.id !== id) return;
      send({ action: 'close' });
      session.voice = undefined;
    } };
  }
  private ensurePersistentSession(command: ComputerUseHelperCommand): NonNullable<NativeComputerUse['persistent']> {
    if (this.persistent && !this.persistent.closed) return this.persistent;
    // The persistent macOS helper serializes RPCs. Share allocator magazines across
    // its short-lived worker threads instead of retaining a separate heap per CPU.
    this.residentWork.clear();
    this.permissionSession = false;
    const spawnEnv = {
      MallocMaxMagazines: '1',
      MallocSpaceEfficient: '1',
      ...(command.env ?? process.env),
      KLAUS_HOST_PID: String(process.pid),
    };
    const child = spawn(command.executable, command.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...spawnEnv, KLAUS_VOICE_PIPES: '1' },
    }) as ChildProcessWithoutNullStreams;
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
    let resolveExited!: () => void;
    const exited = new Promise<void>(res => { resolveExited = res; });
    const session: NonNullable<NativeComputerUse['persistent']> = {
      child,
      ready,
      buffer: '',
      stderrBytes: 0,
      exited,
      closed: false,
    };
    let isReady = false;
    let pendingExcludedSyncOpId: string | undefined;
    const readyTimer = setTimeout(() => {
      if (!isReady) {
        const err = new Error('Computer Use persistent session timed out');
        rejectReady(err);
        this.killPersistent(session, false);
      }
    }, 5000);
    const failSession = (err: Error): void => {
      clearTimeout(readyTimer);
      if (!isReady) rejectReady(err);
      const voice = session.voice;
      session.voice = undefined;
      voice?.failed(err);
      const handler = session.onClose;
      session.onClose = undefined;
      session.onLine = undefined;
      if (this.persistent === session) this.persistent = undefined;
      session.closed = true;
      handler?.(err);
    };
    const voiceInput = child.stdio[3], voiceOutput = child.stdio[4];
    const voiceError = (error: Error) => {
      if (session.closed) return;
      this.killPersistent(session);
      failSession(error);
    };
    if (voiceInput instanceof Writable && voiceOutput instanceof Readable) {
      voiceInput.on('error', voiceError);
      voiceOutput.on('error', voiceError);
      createInterface({ input: voiceOutput }).on('line', line => {
        try {
          const { id, event } = JSON.parse(line);
          if (session.voice && id === session.voice.id) session.voice.receive(event);
        } catch { voiceError(new Error('Invalid native audio event')); }
      });
    }
    child.once('error', err => failSession(err instanceof Error ? err : new Error(String(err))));
    child.stdin.on('error', err => failSession(err instanceof Error ? err : new Error(String(err))));
    child.stderr.on('data', (chunk: Buffer) => {
      session.stderrBytes += chunk.length;
      if (session.stderrBytes > 256 * 1024) {
        this.killPersistent(session, false);
        failSession(new Error('Computer Use native diagnostic output exceeds its byte limit'));
      }
    });
    child.stdout.on('data', (chunk: Buffer) => {
      session.buffer += chunk.toString('utf8');
      if (Buffer.byteLength(session.buffer) > 25 * 1024 * 1024) {
        session.buffer = '';
        this.killPersistent(session, false);
        failSession(new Error('Computer Use native output exceeds its byte limit'));
        return;
      }
      for (;;) {
        const nl = session.buffer.indexOf('\n');
        if (nl < 0) break;
        const line = session.buffer.slice(0, nl);
        session.buffer = session.buffer.slice(nl + 1);
        if (!line) continue;
        if (!isReady) {
          if (pendingExcludedSyncOpId) {
            try {
              const syncAck = object(JSON.parse(line), 'excluded window sync ack');
              if (syncAck.operationId === pendingExcludedSyncOpId) {
                pendingExcludedSyncOpId = undefined;
                isReady = true;
                clearTimeout(readyTimer);
                resolveReady();
                continue;
              }
            } catch { /* fall through */ }
            // Ignore unrelated push events while waiting for the inline handshake sync ack.
            if (parseDeltaFrameLine(line) || parseCompanionGestureLine(line) || parseOverlayActionLine(line) || parseForegroundChangedLine(line)) {
              continue;
            }
            this.killPersistent(session, false);
            failSession(new Error('Computer Use persistent excluded-window handshake failed'));
            return;
          }
          try {
            const ack = object(JSON.parse(line), 'persistent session ack');
            if (ack.ok === true && ack.event === 'sessionReady') {
              // Synchronize explicit host overlay CGWindowIDs BEFORE resolving session.ready so
              // the very first capture/stream RPC after cold start or crash restart never runs
              // with an empty exclusion list (D1-FIX-03).
              if (this.excludedWindowIds.length > 0 && !child.stdin.destroyed && child.stdin.writable) {
                const opId = randomUUID();
                pendingExcludedSyncOpId = opId;
                child.stdin.write(`${JSON.stringify({
                  resourceId: this.passwordResource,
                  operationId: opId,
                  generation: 1,
                  sequence: ++this.passwordSequence,
                  method: 'setExcludedWindowIds',
                  args: { windowIds: this.excludedWindowIds },
                })}\n`);
                continue;
              }
              isReady = true;
              clearTimeout(readyTimer);
              resolveReady();
              continue;
            }
          } catch { /* fall through */ }
          this.killPersistent(session, false);
          failSession(new Error('Computer Use persistent session handshake failed'));
          return;
        }
        // Dispatch asynchronous push events (e.g. VirtualInputRouter physical keystrokes)
        // before matching synchronous RPC responses so they never collide.
        if (line.includes('"event":"virtualKey"') || line.includes('"event": "virtualKey"')) {
          try {
            const parsed = object(JSON.parse(line), 'virtualKey event');
            if (parsed.event === 'virtualKey') {
              this.options.onVirtualKey?.({
                keyCode: typeof parsed.keyCode === 'number' ? parsed.keyCode : 0,
                text: typeof parsed.text === 'string' ? parsed.text : '',
                modifiers: Array.isArray(parsed.modifiers) ? parsed.modifiers.filter((m): m is string => typeof m === 'string') : [],
                isRepeat: parsed.isRepeat === true,
                atMs: typeof parsed.atMs === 'number' ? parsed.atMs : Date.now(),
              });
              continue;
            }
          } catch { /* fall through */ }
        }
        const gestureEvent = parseCompanionGestureLine(line);
        if (gestureEvent) {
          this.options.onCompanionGesture?.(gestureEvent);
          continue;
        }
        const overlayAction = parseOverlayActionLine(line);
        if (overlayAction) {
          this.options.onOverlayAction?.(overlayAction);
          continue;
        }
        const deltaFrame = parseDeltaFrameLine(line);
        if (deltaFrame) {
          this.options.onDeltaFrame?.(deltaFrame);
          continue;
        }
        const foregroundEvent = parseForegroundChangedLine(line);
        if (foregroundEvent) {
          this.options.onForegroundChanged?.(foregroundEvent);
          continue;
        }
        const cb = session.onLine;
        if (cb) {
          session.onLine = undefined;
          cb(line);
        }
      }
    });
    child.once('close', () => {
      clearTimeout(readyTimer);
      resolveExited();
      failSession(new Error('Computer Use helper exited before completing the operation'));
    });
    this.persistent = session;
    try {
      child.stdin.write(`${JSON.stringify({
        resourceId: this.passwordResource,
        operationId: randomUUID(),
        generation: 1,
        sequence: ++this.passwordSequence,
        method: 'sessionLoop',
        args: {},
      })}\n`);
    } catch (err) {
      failSession(err instanceof Error ? err : new Error('Computer Use persistent session failed to start'));
    }
    return session;
  }
  private runOnPersistent(item: Queued, payload: string, command: ComputerUseHelperCommand): void {
    if (item.signal.aborted && !this.closing) {
      item.reject(new Error('Computer Use native operation was cancelled'));
      this.pump();
      return;
    }
    let session: NonNullable<NativeComputerUse['persistent']>;
    try { session = this.ensurePersistentSession(command); }
    catch (error) { item.reject(error instanceof Error ? error : new Error('Computer Use helper failed to spawn')); this.pump(); return; }
    let broken: Error | undefined;
    let settled = false;
    let dispatched = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      item.signal.removeEventListener('abort', abort);
      session.onLine = undefined;
      session.onClose = undefined;
      this.active = undefined;
      fn();
      this.pump();
    };
    const cancel = (reason: Error): void => {
      broken ??= reason;
      if (dispatched || this.closing) {
        this.killPersistent(session, false);
      }
      finish(() => item.reject(broken!));
    };
    this.active = { child: session.child, cancel };
    const abort = () => cancel(new Error('Computer Use native operation was cancelled'));
    item.signal.addEventListener('abort', abort, { once: true });
    const held = (item.request.method === 'action' || item.request.method === 'desktopAction') && typeof item.request.args.duration === 'number'
      ? Math.max(0, Math.min(30, item.request.args.duration)) * 1000
        * (item.request.args.name === 'click' && typeof item.request.args.click_count === 'number' ? Math.max(1, Math.min(5, item.request.args.click_count)) : 1) : 0;
    const budget = Math.max(120_000, 15_000 + held);
    const timer = setTimeout(() => cancel(new Error('Computer Use native operation timed out')),
      Math.max(1, Math.min(185_000, this.options.timeoutMs ?? budget)));

    if (item.signal.aborted || this.closing) { abort(); return; }

    session.onClose = err => { finish(() => item.reject(broken ?? err)); };
    session.onLine = line => {
      try {
        const response = object(JSON.parse(line), 'native response');
        for (const key of ['resourceId', 'operationId', 'generation', 'sequence'] as const) {
          if (response[key] !== item.request[key]) {
            this.killPersistent(session, false);
            throw new Error('Computer Use native response identity mismatch');
          }
        }
        if (typeof response.postedAt === 'number' && Number.isFinite(response.postedAt) && response.postedAt > this.lastOwnInputAt
          && response.postedAt <= Date.now() + 1000) this.lastOwnInputAt = response.postedAt;
        if ((this.options.platform ?? process.platform) === 'darwin' && typeof response.cooldownUntil === 'number'
          && Number.isFinite(response.cooldownUntil) && response.cooldownUntil > this.cooldownUntil
          && response.cooldownUntil <= Date.now() + 2100) this.cooldownUntil = response.cooldownUntil;
        if (broken) throw broken;
        if (response.ok !== true) {
          const error = new Error(typeof response.error === 'string' ? response.error.slice(0, 2048) : 'Computer Use native operation failed');
          if ((item.request.method === 'action' || item.request.method === 'desktopAction') && typeof response.actionStarted === 'boolean') Object.assign(error, { computerUseActionStarted: response.actionStarted });
          throw error;
        }
        this.trackResidentWork(item.request);
        finish(() => item.resolve(response.result));
      } catch (error) {
        finish(() => item.reject(broken ?? (error instanceof Error ? error : new Error('Computer Use native result is invalid'))));
      }
    };

    void session.ready.then(() => {
      if (settled || broken || session.closed) return;
      if (item.signal.aborted && !this.closing) {
        finish(() => item.reject(new Error('Computer Use native operation was cancelled')));
        return;
      }
      try {
        dispatched = true;
        session.child.stdin.write(`${payload}\n`);
      } catch (err) { cancel(err instanceof Error ? err : new Error('Computer Use helper write failed')); }
    }, err => {
      cancel(err instanceof Error ? err : new Error(String(err)));
    });
  }
  private trackResidentWork({ method, args }: Queued['request']): void {
    switch (method) {
      case 'setCompanionGestureTap': this.gestureTapEnabled = args.enabled === true; break;
      case 'startDeltaFrameStream': this.residentWork.add('stream'); break;
      case 'stopDeltaFrameStream': this.residentWork.delete('stream'); break;
      case 'startReviewRecording': this.residentWork.add('recording'); break;
      case 'stopReviewRecording': this.residentWork.delete('recording'); break;
      case 'borrowSymbolicHotKey': this.residentWork.add('key:' + args.symbolicId); break;
      case 'restoreSymbolicHotKey': this.residentWork.delete('key:' + args.symbolicId); break;
      case 'setForegroundWatch':
      case 'setCursorIsolation':
      case 'setVirtualInputRouting':
        if (args.enabled) this.residentWork.add(method);
        else this.residentWork.delete(method);
        break;
      case 'overlayUtility': {
        const key = 'panel:' + args.surface + ':' + (args.id ?? '');
        if (args.visible) this.residentWork.add(key);
        else this.residentWork.delete(key);
        break;
      }
      case 'overlayPermissionGuide': this.permissionSession = args.visible === true; break;
      case 'overlayCloseAll': this.permissionSession = false; break;
      case 'overlayCompanionIsland':
      case 'overlayReceiptCard':
        if (args.visible !== false) this.permissionSession = false;
        break;
    }
  }

  private pump(): void {
    if (this.active || this.closing || this.retiring) return;
    const next = this.queue[0];
    if (next?.request.method === 'overlayPermissionGuide' && next.request.args.visible === true
      && this.options.canStartPermissionGuide) {
      // Keep the request queued (and abortable) until the old renderer has exited.
      // Recheck host ownership after the await, including work started during retirement.
      if (this.residentWork.size || !this.options.canStartPermissionGuide()) {
        this.queue.shift();
        next.signal.removeEventListener('abort', next.abort);
        next.reject(new Error('Permission guide deferred while native control is active'));
        this.pump();
        return;
      }
      if (this.persistent && !this.permissionSession) {
        const prior = this.persistent;
        this.killPersistent(prior, true);
        this.retiring = prior.exited.then(() => {
          this.retiring = undefined;
          if (this.closing) return;
          if (this.gestureTapEnabled && !this.queue.some(item => item.request.method === 'setCompanionGestureTap')) {
            void this.enqueue({ resourceId: this.passwordResource, operationId: randomUUID(),
              generation: 1, sequence: ++this.passwordSequence, method: 'setCompanionGestureTap',
              args: { enabled: true } }, AbortSignal.timeout(2000)).catch(() => {});
          }
          this.pump();
        });
        return;
      }
    }
    const item = this.queue.shift(); if (!item) return;
    item.signal.removeEventListener('abort', item.abort);
    if (item.signal.aborted) { item.reject(new Error('Computer Use operation was cancelled')); this.pump(); return; }
    const command = this.options.command;
    if (!command) { item.reject(new Error('Computer Use helper is missing')); this.pump(); return; }
    // A desktop button release must stay sendable during the interaction cooldown:
    // it ends synthetic input instead of competing with the user.
    const input = item.request.method === 'action'
      || item.request.method === 'batchExecute'
      || (item.request.method === 'desktopAction' && item.request.args.name !== 'mouse_up')
      || (item.request.method === 'activate' && item.request.args.inputAction === true);
    const confirmedGrace = item.request.args.confirmedByUser === true
      && typeof item.request.args.confirmedAtMs === 'number'
      && Number.isFinite(item.request.args.confirmedAtMs)
      && Math.abs(Date.now() - item.request.args.confirmedAtMs) <= 3_000;
    if (input && !confirmedGrace && Date.now() < this.cooldownUntil) {
      const rawApp = item.request.args.app;
      const app = rawApp && typeof rawApp === 'object' && !Array.isArray(rawApp) ? rawApp as Record<string, unknown> : {};
      const label = typeof app.name === 'string' ? app.name : typeof app.input === 'string' ? app.input : 'this app';
      item.reject(new Error(`The user is still interacting with ${label}. Wait 2 seconds and retry.`)); this.pump(); return;
    }
    let payload: string;
    try { payload = JSON.stringify({ ...item.request, args: { ...item.request.args, lastOwnInputAt: this.lastOwnInputAt,
      cooldownUntil: confirmedGrace ? 0 : this.cooldownUntil, autoUnlock: input && this.options.autoUnlockEnabled?.() === true } }); }
    catch (error) { item.reject(error instanceof Error ? error : new Error('Computer Use settings could not be read')); this.pump(); return; }
    if (Buffer.byteLength(payload) > 256 * 1024) { item.reject(new Error('Computer Use native input exceeds its byte limit')); this.pump(); return; }
    if (
      this.persistentSessionSupported
      && PERSISTENT_SESSION_METHODS.includes(item.request.method)
    ) {
      this.runOnPersistent(item, payload, command);
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try { child = spawn(command.executable, command.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...(command.env ?? process.env), KLAUS_HOST_PID: String(process.pid) } }); }
    catch (error) { item.reject(error instanceof Error ? error : new Error('Computer Use helper failed to spawn')); this.pump(); return; }
    let broken: Error | undefined, chunks: Buffer[] = [], size = 0, stderrBytes = 0, killTimer: NodeJS.Timeout | undefined;
    const framed = (this.options.platform ?? process.platform) === 'win32';
    const cancel = (reason: Error) => {
      broken ??= reason;
      if (killTimer) return;
      killTimer = setTimeout(() => child.kill('SIGKILL'), item.request.method === 'promptLoginPassword' ? 5000 : 500);
      // Windows SIGTERM kills immediately. Give the helper a private control
      // frame first so an entered drag can release its own button before exit.
      if (framed && !child.stdin.destroyed && child.stdin.writable) child.stdin.end('{"cancel":true}\n');
      else child.kill('SIGTERM');
    };
    this.active = { child, cancel };
    const abort = () => cancel(new Error('Computer Use native operation was cancelled'));
    item.signal.addEventListener('abort', abort, { once: true });
    const held = (item.request.method === 'action' || item.request.method === 'desktopAction') && typeof item.request.args.duration === 'number'
      ? Math.max(0, Math.min(30, item.request.args.duration)) * 1000
        * (item.request.args.name === 'click' && typeof item.request.args.click_count === 'number' ? Math.max(1, Math.min(5, item.request.args.click_count)) : 1) : 0;
    const budget = item.request.method === 'promptLoginPassword' ? 185_000 : Math.max(120_000, 15_000 + held);
    const timer = setTimeout(() => cancel(new Error('Computer Use native operation timed out')),
      Math.max(1, Math.min(185_000, this.options.timeoutMs ?? budget)));
    child.once('error', error => { broken ??= error; });
    child.stdin.on('error', error => { if (!broken) cancel(error); });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 24 * 1024 * 1024) { chunks = []; cancel(new Error('Computer Use native output exceeds its byte limit')); }
      else chunks.push(chunk);
    });
    // Native diagnostics are drained without forwarding application text to logs.
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length; if (stderrBytes > 64 * 1024) cancel(new Error('Computer Use native diagnostic output exceeds its byte limit'));
    });
    child.once('close', async (code, exitSignal) => {
      clearTimeout(timer); if (killTimer) clearTimeout(killTimer); item.signal.removeEventListener('abort', abort);
      // The entered operation still owns its cleanup, but this process has already exited.
      if (this.active) this.active.cancel = reason => { broken ??= reason; };
      try {
        if (code !== 0 || exitSignal) throw broken ?? new Error('Computer Use helper exited before completing the operation');
        const response = object(JSON.parse(Buffer.concat(chunks).toString('utf8')), 'native response');
        for (const key of ['resourceId', 'operationId', 'generation', 'sequence'] as const) if (response[key] !== item.request[key]) throw new Error('Computer Use native response identity mismatch');
        if (typeof response.postedAt === 'number' && Number.isFinite(response.postedAt) && response.postedAt > this.lastOwnInputAt
          && response.postedAt <= Date.now() + 1000) this.lastOwnInputAt = response.postedAt;
        if ((this.options.platform ?? process.platform) === 'darwin' && typeof response.cooldownUntil === 'number'
          && Number.isFinite(response.cooldownUntil) && response.cooldownUntil > this.cooldownUntil
          && response.cooldownUntil <= Date.now() + 2100) this.cooldownUntil = response.cooldownUntil;
        // A cancelled helper can still report the input it released during
        // cleanup. Preserve that ownership without accepting its cancelled work.
        if (broken) throw broken;
        if (response.ok !== true) {
          const error = new Error(typeof response.error === 'string' ? response.error.slice(0, 2048) : 'Computer Use native operation failed');
          if ((item.request.method === 'action' || item.request.method === 'desktopAction') && typeof response.actionStarted === 'boolean') Object.assign(error, { computerUseActionStarted: response.actionStarted });
          throw error;
        }
        item.resolve(response.result);
      } catch (error) {
        if (item.request.method === 'promptLoginPassword' && !await this.discardPassword(item.request.operationId)) {
          item.reject(new Error('The password operation ended before confirmation; removal of any newly saved credential could not be confirmed'));
        } else item.reject(broken ?? (error instanceof Error ? error : new Error('Computer Use native result is invalid')));
      }
      this.active = undefined;
      this.pump();
    });
    if (item.signal.aborted || this.closing) abort(); else if (framed) child.stdin.write(payload + '\n'); else child.stdin.end(payload);
  }
  async close(deadlineMs = 5000): Promise<{ complete: boolean }> {
    this.closing = true; this.supported = false; this.controller.abort();
    for (const item of this.queue.splice(0)) { item.signal.removeEventListener('abort', item.abort); item.reject(new Error('Computer Use native backend is closed')); }
    this.active?.cancel(new Error('Computer Use native backend is closed'));
    const persistent = this.persistent;
    if (persistent) this.killPersistent(persistent, true);
    const waiters: Promise<unknown>[] = [...this.pending];
    if (persistent) waiters.push(persistent.exited);
    if (this.retiring) waiters.push(this.retiring);
    const complete = await deadline(Promise.allSettled(waiters), deadlineMs);
    return { complete: complete && !this.active && !this.pending.size && !this.persistent };
  }
}
