import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DEFAULT_HOTKEY_DAEMON_LABEL = 'ai.klaus.desktop.hotkey-daemon';

export interface HotkeyDaemonLaunchAgentOptions {
  label?: string;
  hostExecutable?: string;
  helperExecutable: string;
  socketPath: string;
  tokenFilePath: string;
  stateDir: string;
  hotkey?: string;
  runAtLoad?: boolean;
  /** Target LaunchAgents directory; callers in tests MUST pass an isolated temp directory. */
  launchAgentsDir?: string;
}

export interface HotkeyWakeupIntent {
  hotkey: string;
  atMs: number;
  coldStart: boolean;
  daemonPid?: number;
  consumed?: boolean;
  consumedHotkeyCount?: number;
}

export interface HotkeyDaemonStatus {
  running: boolean;
  authenticated: boolean;
  pid: number | null;
  uid: number | null;
  hostAttached: boolean;
  secureInputActive: boolean;
  secureInputDegraded: boolean;
  listenerActive: boolean;
  listenerConsuming?: boolean;
  osHotkeyCount?: number;
  consumedHotkeyCount?: number;
  listenerBackend: string;
  listenerDegradedReason: string;
  pendingWakeups: number;
  rejectedAuthCount: number;
  hostCrashRecoveries: number;
  restartCount: number;
  circuitBreakerTripped: boolean;
  degradedReason: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates a compliant macOS LaunchAgent XML property list for the standalone
 * Screen Companion hotkey daemon. Never mutates disk by itself.
 */
export function generateHotkeyDaemonLaunchAgentPlist(options: HotkeyDaemonLaunchAgentOptions): string {
  const label = options.label?.trim() || DEFAULT_HOTKEY_DAEMON_LABEL;
  const hotkey = options.hotkey?.trim() || 'Alt+Space';
  const programArgs = [
    options.helperExecutable,
    '--hotkey-daemon',
    '--socket',
    options.socketPath,
    '--token-file',
    options.tokenFilePath,
    '--state-dir',
    options.stateDir,
    '--hotkey',
    hotkey,
    ...(options.hostExecutable ? ['--host-executable', options.hostExecutable] : []),
  ];
  const argsXml = programArgs.map(arg => `    <string>${escapeXml(arg)}</string>`).join('\n');
  const runAtLoad = options.runAtLoad !== false ? '<true/>' : '<false/>';

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  ${runAtLoad}
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
    <key>Crashed</key>
    <true/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ThrottleInterval</key>
  <integer>2</integer>
</dict>
</plist>
`;
}

export function launchAgentPlistPath(options: { label?: string; launchAgentsDir?: string }): string {
  const label = options.label?.trim() || DEFAULT_HOTKEY_DAEMON_LABEL;
  const dir = options.launchAgentsDir ?? join(homedir(), 'Library', 'LaunchAgents');
  return join(dir, `${label}.plist`);
}

/**
 * Validates a LaunchAgent plist file via macOS `plutil -lint` when available.
 */
export function validateLaunchAgentPlistFile(plistPath: string): { valid: boolean; output: string } {
  if (process.platform !== 'darwin') {
    const content = readFileSync(plistPath, 'utf8');
    return { valid: content.includes('<plist version="1.0">') && content.includes('<key>Label</key>'), output: 'non-darwin structural check' };
  }
  try {
    const out = execFileSync('/usr/bin/plutil', ['-lint', plistPath], { encoding: 'utf8', timeout: 3000 });
    return { valid: out.includes(': OK'), output: out.trim() };
  } catch (err) {
    return { valid: false, output: err instanceof Error ? err.message : String(err) };
  }
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const missing: string[] = [];
  let cursor = abs;
  while (cursor && !existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(cursor.slice(parent.length).replace(/^\/+/, ''));
    cursor = parent;
  }
  let base = cursor;
  if (existsSync(cursor)) {
    try {
      base = realpathSync(cursor);
    } catch {
      base = cursor;
    }
  }
  return resolve(base, ...missing);
}

function isInsideOrEqualDir(candidatePath: string, protectedDir: string): boolean {
  const normCandidate = canonicalizePath(candidatePath);
  const normProtected = canonicalizePath(protectedDir);
  const rel = relative(normProtected, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Writes the LaunchAgent plist into the specified directory (isolated temp dir
 * in tests, or user's LaunchAgents dir only when explicitly opted in).
 */
export function installHotkeyDaemonLaunchAgent(
  options: HotkeyDaemonLaunchAgentOptions & { allowRealLaunchAgentsDir?: boolean },
): { plistPath: string; valid: boolean; lintOutput: string } {
  const realDir = resolve(homedir(), 'Library', 'LaunchAgents');
  const rawTargetDir = options.launchAgentsDir ?? realDir;
  if (rawTargetDir.split(/[\\/]+/).includes('..')) {
    throw new Error('Refusing path traversal ("..") in LaunchAgents target directory');
  }
  const targetDir = resolve(rawTargetDir);
  if (isInsideOrEqualDir(targetDir, realDir) && options.allowRealLaunchAgentsDir !== true) {
    throw new Error('Refusing to write into real ~/Library/LaunchAgents without explicit user opt-in');
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const plistPath = launchAgentPlistPath({ label: options.label, launchAgentsDir: targetDir });
  if (!isInsideOrEqualDir(plistPath, targetDir)) {
    throw new Error('Refusing LaunchAgent plist path escaping target directory');
  }
  const xml = generateHotkeyDaemonLaunchAgentPlist(options);
  writeFileSync(plistPath, xml, { encoding: 'utf8', mode: 0o600 });
  const lint = validateLaunchAgentPlistFile(plistPath);
  return { plistPath, valid: lint.valid, lintOutput: lint.output };
}

export function uninstallHotkeyDaemonLaunchAgent(
  options: { label?: string; launchAgentsDir?: string; allowRealLaunchAgentsDir?: boolean },
): { removed: boolean; plistPath: string } {
  const realDir = resolve(homedir(), 'Library', 'LaunchAgents');
  const rawTargetDir = options.launchAgentsDir ?? realDir;
  if (rawTargetDir.split(/[\\/]+/).includes('..')) {
    throw new Error('Refusing path traversal ("..") in LaunchAgents target directory');
  }
  const targetDir = resolve(rawTargetDir);
  if (isInsideOrEqualDir(targetDir, realDir) && options.allowRealLaunchAgentsDir !== true) {
    throw new Error('Refusing to mutate real ~/Library/LaunchAgents without explicit user opt-in');
  }
  const plistPath = launchAgentPlistPath({ label: options.label, launchAgentsDir: targetDir });
  if (!isInsideOrEqualDir(plistPath, targetDir)) {
    throw new Error('Refusing LaunchAgent plist path escaping target directory');
  }
  if (existsSync(plistPath)) {
    unlinkSync(plistPath);
    return { removed: true, plistPath };
  }
  return { removed: false, plistPath };
}

export interface HotkeyDaemonSupervisorOptions {
  helperExecutable: string;
  /** Only the installed app supplies a background launch target. */
  hostExecutable?: string;
  language?: 'zh' | 'en';
  stateDir: string;
  socketPath?: string;
  hotkey?: string;
  autoRestart?: boolean;
  heartbeatIntervalMs?: number;
  /** Exponential backoff schedule (ms) applied before each crash recovery respawn. */
  backoffScheduleMs?: readonly number[];
  /** Sliding time window (ms) for crash-loop circuit breaker (default 60_000 ms). */
  restartWindowMs?: number;
  /** Maximum automatic restarts permitted within `restartWindowMs` before tripping circuit breaker (default 5). */
  maxRestartsInWindow?: number;
  onHotkeyTriggered?(event: { hotkey: string; atMs: number; coldStart: boolean; consumed?: boolean; consumedHotkeyCount?: number }): void | Promise<void>;
  onRecoveredFromCrash?(info: { previousPid: number | null; newPid: number | null; restartCount: number; backoffMs: number }): void;
  onCircuitBreakerTripped?(info: { restartCount: number; windowRestarts: number; reason: string }): void;
  onBorrowedRecoveryNeeded?(): Promise<void> | void;
  log?(kind: string, message: string): void;
}

interface PendingRpc {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Supervises the standalone native hotkey daemon over an authenticated private
 * Unix domain socket (`0600` + peer UID + per-session random bearer token),
 * providing cold-start wakeup replay, SecureInput degradation checks, and
 * automatic crash recovery with zero orphan processes.
 */
export class HotkeyDaemonSupervisor {
  readonly stateDir: string;
  readonly socketPath: string;
  readonly tokenFilePath: string;
  private token = '';
  private compatible = true;
  private child: ChildProcess | null = null;
  private socket: Socket | null = null;
  private buffer = '';
  private readonly pending = new Map<string, PendingRpc>();
  private stopping = false;
  private restarting = false;
  private restartCount = 0;
  private readonly restartTimestamps: number[] = [];
  private circuitBreakerTripped = false;
  private degradedReason = '';
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryResolve: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastStatus: HotkeyDaemonStatus = {
    running: false,
    authenticated: false,
    pid: null,
    uid: null,
    hostAttached: false,
    secureInputActive: false,
    secureInputDegraded: false,
    listenerActive: false,
    listenerConsuming: false,
    listenerBackend: 'uninitialized',
    listenerDegradedReason: '',
    pendingWakeups: 0,
    rejectedAuthCount: 0,
    hostCrashRecoveries: 0,
    restartCount: 0,
    circuitBreakerTripped: false,
    degradedReason: '',
  };

  constructor(private readonly options: HotkeyDaemonSupervisorOptions) {
    this.stateDir = options.stateDir;
    this.socketPath = options.socketPath ?? join(this.stateDir, 'hotkey-daemon.sock');
    this.tokenFilePath = join(this.stateDir, 'hotkey-daemon.token');
  }

  get currentPid(): number | null {
    return this.child?.pid ?? this.lastStatus.pid;
  }

  get currentToken(): string {
    return this.token;
  }

  status(): HotkeyDaemonStatus {
    return {
      ...this.lastStatus,
      restartCount: this.restartCount,
      circuitBreakerTripped: this.circuitBreakerTripped,
      degradedReason: this.degradedReason,
    };
  }

  /** Manually resets a tripped crash-loop circuit breaker so `start()` can re-arm supervision. */
  resetCircuitBreaker(): void {
    this.circuitBreakerTripped = false;
    this.degradedReason = '';
    this.restartTimestamps.length = 0;
    this.lastStatus.circuitBreakerTripped = false;
    this.lastStatus.degradedReason = '';
  }

  matches(hotkey: string, language: string): boolean {
    return this.options.hotkey === hotkey && this.options.language === language;
  }

  private async reconnect(attach: boolean) {
    if (!this.options.hostExecutable) return;
    const socket = lstatSync(this.socketPath, { throwIfNoEntry: false });
    if (!socket) return;
    const token = lstatSync(this.tokenFilePath);
    if (!socket.isSocket() || !token.isFile() || token.nlink !== 1 || [socket, token].some(file =>
      file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0)) throw new Error('Unsafe hotkey daemon credentials');
    this.token = readFileSync(this.tokenFilePath, 'utf8').trim();
    try {
      const hello = await this.connectAuthenticated(attach);
      this.markConnected(hello);
      return hello;
    } catch (error) {
      // Authentication failures and timeouts must leave a live daemon intact.
      if (!['ECONNREFUSED', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return undefined;
    }
  }

  async stopParked(): Promise<void> {
    this.stopping = true;
    if (await this.reconnect(false)) await this.stop();
  }

  private rotateToken(): void {
    this.token = randomBytes(32).toString('hex');
    const temporary = this.tokenFilePath + '.' + randomUUID();
    writeFileSync(temporary, this.token + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, this.tokenFilePath);
  }

  async start(): Promise<{ pid: number; pendingWakeups: HotkeyWakeupIntent[]; secureInputActive: boolean }> {
    if (this.socket && !this.socket.destroyed) return { pid: this.currentPid!, pendingWakeups: [], secureInputActive: this.lastStatus.secureInputActive };
    this.stopping = false;
    this.circuitBreakerTripped = false;
    this.degradedReason = '';
    this.lastStatus.circuitBreakerTripped = false;
    this.lastStatus.degradedReason = '';
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    for (const path of new Set([this.stateDir, dirname(this.socketPath)])) {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new Error('Unsafe hotkey daemon directory');
      if ((stat.mode & 0o077) !== 0) throw new Error('Hotkey daemon directory must be private');
    }
    const hello = await this.reconnect(true);
    if (hello) {
      if (this.compatible) {
        this.startHeartbeat();
        return hello;
      }
      await this.stop();
      this.stopping = false;
    }
    this.rotateToken();

    try {
      const handshake = await this.spawnAndConnect();
      this.startHeartbeat();
      return handshake;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private async spawnAndConnect(): Promise<{ pid: number; pendingWakeups: HotkeyWakeupIntent[]; secureInputActive: boolean }> {
    if (existsSync(this.socketPath)) {
      const st = lstatSync(this.socketPath);
      if (st.isSymbolicLink() || !st.isSocket()) {
        throw new Error('Refusing to unlink non-socket or symlink at hotkey daemon socket path');
      }
      try { unlinkSync(this.socketPath); } catch { /* ignore stale socket */ }
    }
    const args = [
      '--hotkey-daemon',
      '--socket',
      this.socketPath,
      '--token-file',
      this.tokenFilePath,
      '--state-dir',
      this.stateDir,
      '--hotkey',
      this.options.hotkey ?? 'Alt+Space',
      '--language', this.options.language ?? 'en',
      ...(this.options.hostExecutable ? ['--host-executable', this.options.hostExecutable] : []),
    ];
    const child = spawn(this.options.helperExecutable, args, {
      detached: !!this.options.hostExecutable,
      stdio: 'ignore',
      windowsHide: true,
    });
    this.child = child;
    const spawnedPid = child.pid ?? 0;

    child.once('error', error => this.options.log?.('hotkey-daemon', error.message));
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.teardownSocket(new Error(`Hotkey daemon exited (code=${code}, signal=${signal})`));
      this.lastStatus.running = false;
      this.lastStatus.authenticated = false;
      this.lastStatus.hostAttached = false;
      if (this.lastStatus.pid === spawnedPid && !this.stopping && this.options.autoRestart !== false) {
        void this.recoverFromCrash(spawnedPid || null);
      }
    });

    // Wait for Unix domain socket readiness (up to 3s).
    const deadlineAt = Date.now() + 3000;
    while (!existsSync(this.socketPath)) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Hotkey daemon exited before creating its Unix domain socket');
      }
      if (Date.now() > deadlineAt) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        throw new Error('Timed out waiting for hotkey daemon socket');
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    const handshake = await this.connectAuthenticated(true);
    this.markConnected(handshake);
    return handshake;
  }

  private markConnected(handshake: { pid: number; secureInputActive: boolean }): void {
    this.lastStatus.running = true;
    this.lastStatus.authenticated = true;
    this.lastStatus.pid = handshake.pid;
    this.lastStatus.hostAttached = true;
    this.lastStatus.secureInputActive = handshake.secureInputActive;
    this.lastStatus.secureInputDegraded = handshake.secureInputActive;
  }

  private async recoverFromCrash(previousPid: number | null): Promise<void> {
    if (this.restarting || this.stopping || this.circuitBreakerTripped) return;
    this.restarting = true;
    try {
      const now = Date.now();
      const windowMs = Math.max(1000, this.options.restartWindowMs ?? 60_000);
      const maxRestarts = Math.max(1, this.options.maxRestartsInWindow ?? 5);
      while (this.restartTimestamps.length > 0 && now - this.restartTimestamps[0]! > windowMs) {
        this.restartTimestamps.shift();
      }
      if (this.restartTimestamps.length >= maxRestarts) {
        this.circuitBreakerTripped = true;
        this.degradedReason = 'crash_loop_circuit_open';
        this.lastStatus.circuitBreakerTripped = true;
        this.lastStatus.degradedReason = this.degradedReason;
        this.lastStatus.running = false;
        this.options.log?.(
          'hotkey-daemon-circuit-open',
          `Circuit breaker tripped after ${this.restartTimestamps.length} restarts within ${windowMs} ms`,
        );
        await this.options.onBorrowedRecoveryNeeded?.();
        this.options.onCircuitBreakerTripped?.({
          restartCount: this.restartCount,
          windowRestarts: this.restartTimestamps.length,
          reason: this.degradedReason,
        });
        return;
      }

      const schedule = this.options.backoffScheduleMs?.length
        ? this.options.backoffScheduleMs
        : [250, 500, 1000, 2000, 4000];
      const attemptIndex = this.restartTimestamps.length;
      const backoffMs = schedule[Math.min(attemptIndex, schedule.length - 1)] ?? 250;
      this.restartTimestamps.push(now);

      this.options.log?.(
        'hotkey-daemon-crash',
        `Recovering crashed hotkey daemon pid=${previousPid ?? 'unknown'} backoffMs=${backoffMs} windowCount=${this.restartTimestamps.length}/${maxRestarts}`,
      );
      await this.options.onBorrowedRecoveryNeeded?.();

      if (backoffMs > 0) {
        await new Promise<void>(resolve => {
          this.recoveryResolve = resolve;
          this.recoveryTimer = setTimeout(() => {
            this.recoveryTimer = null;
            this.recoveryResolve = null;
            resolve();
          }, backoffMs);
        });
      }
      if (this.stopping || this.circuitBreakerTripped) return;

      if (existsSync(this.socketPath)) {
        try {
          const st = lstatSync(this.socketPath);
          if (!st.isSymbolicLink() && st.isSocket()) unlinkSync(this.socketPath);
        } catch { /* best effort */ }
      }
      this.rotateToken();
      this.restartCount += 1;
      const handshake = await this.spawnAndConnect();
      this.options.onRecoveredFromCrash?.({
        previousPid,
        newPid: handshake.pid,
        restartCount: this.restartCount,
        backoffMs,
      });
    } catch (err) {
      this.options.log?.('hotkey-daemon-recover-error', err instanceof Error ? err.message : String(err));
    } finally {
      this.restarting = false;
    }
  }

  /** Connects a client socket with `token` (used both for host session and auth-rejection verification). */
  connectRawClient(token: string, attachHost = true): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const sock = createConnection(this.socketPath);
      let buf = '';
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Hotkey daemon auth timed out'));
      }, 2500);
      sock.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
      sock.on('data', chunk => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          const line = buf.slice(0, nl);
          sock.end();
          try {
            resolve(JSON.parse(line) as Record<string, unknown>);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });
      sock.once('connect', () => {
        sock.write(`${JSON.stringify({ method: 'auth', token, attachHost })}\n`);
      });
    });
  }

  private connectAuthenticated(attachHost: boolean): Promise<{ pid: number; pendingWakeups: HotkeyWakeupIntent[]; secureInputActive: boolean }> {
    return new Promise((resolve, reject) => {
      const sock = createConnection(this.socketPath);
      let handshaked = false;
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('Hotkey daemon authenticated handshake timed out'));
      }, 3000);

      sock.once('error', err => {
        if (!handshaked) {
          clearTimeout(timer);
          reject(err);
        }
      });

      sock.on('data', chunk => {
        this.buffer += chunk.toString('utf8');
        while (true) {
          const nl = this.buffer.indexOf('\n');
          if (nl === -1) break;
          const line = this.buffer.slice(0, nl);
          this.buffer = this.buffer.slice(nl + 1);
          if (!line.trim()) continue;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (!handshaked) {
            clearTimeout(timer);
            handshaked = true;
            if (parsed.ok !== true || parsed.authenticated !== true) {
              sock.destroy();
              reject(new Error(typeof parsed.error === 'string' ? parsed.error : 'Hotkey daemon authentication failed'));
              return;
            }
            this.compatible = parsed.hotkey === (this.options.hotkey ?? 'Alt+Space')
              && parsed.hostExecutable === (this.options.hostExecutable ?? '')
              && parsed.language === (this.options.language ?? 'en');
            this.socket = sock;
            const pendingWakeups = Array.isArray(parsed.pendingWakeups)
              ? (parsed.pendingWakeups as HotkeyWakeupIntent[])
              : [];
            if (typeof parsed.uid === 'number') this.lastStatus.uid = parsed.uid;
            this.lastStatus.listenerActive = parsed.listenerActive === true;
            this.lastStatus.listenerConsuming = parsed.listenerConsuming === true;
            if (typeof parsed.listenerBackend === 'string') this.lastStatus.listenerBackend = parsed.listenerBackend;
            if (typeof parsed.listenerDegradedReason === 'string') this.lastStatus.listenerDegradedReason = parsed.listenerDegradedReason;
            resolve({
              pid: typeof parsed.pid === 'number' ? parsed.pid : (this.child?.pid ?? 0),
              pendingWakeups,
              secureInputActive: parsed.secureInputActive === true,
            });
            if (!attachHost || !this.compatible) continue;
            for (const intent of pendingWakeups) {
              if (!this.options.onHotkeyTriggered || parsed.secureInputActive || Date.now() - intent.atMs > 15000) {
                void this.send('panelReady').catch(() => {});
                continue;
              }
              void Promise.resolve().then(() => this.options.onHotkeyTriggered?.({
                hotkey: intent.hotkey, atMs: intent.atMs, coldStart: true,
                consumed: intent.consumed === true, consumedHotkeyCount: intent.consumedHotkeyCount,
              })).finally(() => {
                if (this.socket === sock) return this.send('panelReady');
                return undefined;
              }).catch(error => this.options.log?.('hotkey-handoff', String(error)));
            }
            continue;
          }
          if (parsed.event === 'hotkeyTriggered' && typeof parsed.hotkey === 'string') {
            void Promise.resolve(this.options.onHotkeyTriggered?.({
              hotkey: parsed.hotkey,
              atMs: typeof parsed.atMs === 'number' ? parsed.atMs : Date.now(),
              coldStart: false,
              consumed: parsed.consumed === true,
              consumedHotkeyCount: typeof parsed.consumedHotkeyCount === 'number' ? parsed.consumedHotkeyCount : 0,
            })).catch(error => this.options.log?.('hotkey-trigger', String(error)));
            continue;
          }
          if (typeof parsed.id === 'string') {
            const waiter = this.pending.get(parsed.id);
            if (waiter) {
              this.pending.delete(parsed.id);
              clearTimeout(waiter.timer);
              if (parsed.ok === true) waiter.resolve(parsed);
              else waiter.reject(new Error(typeof parsed.error === 'string' ? parsed.error : 'Hotkey daemon request failed'));
            }
          }
        }
      });

      sock.once('close', () => {
        if (this.socket !== sock) return;
        this.socket = null;
        this.rejectAllPending(new Error('Hotkey daemon socket closed'));
        if (!this.child && !this.stopping && this.options.autoRestart !== false) {
          this.lastStatus.running = false;
          void this.recoverFromCrash(this.lastStatus.pid);
        }
      });

      sock.once('connect', () => {
        this.buffer = '';
        sock.write(`${JSON.stringify({ method: 'auth', token: this.token, attachHost })}\n`);
      });
    });
  }

  private rejectAllPending(error: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }

  private teardownSocket(error: Error): void {
    this.rejectAllPending(error);
    if (this.socket) {
      try { this.socket.destroy(); } catch { /* ignore */ }
      this.socket = null;
    }
    this.buffer = '';
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const interval = Math.max(500, this.options.heartbeatIntervalMs ?? 5000);
    this.heartbeatTimer = setInterval(() => {
      if (this.stopping || !this.socket) return;
      void this.heartbeat().catch(() => {});
    }, interval);
    this.heartbeatTimer.unref?.();
  }

  async send(method: string, extra: Record<string, unknown> = {}, timeoutMs = 3000): Promise<Record<string, unknown>> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error('Hotkey daemon is not connected');
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Hotkey daemon ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(`${JSON.stringify({ id, method, ...extra })}\n`);
    });
  }

  async heartbeat(): Promise<HotkeyDaemonStatus> {
    const res = await this.send('heartbeat');
    this.lastStatus = {
      running: true,
      authenticated: true,
      pid: typeof res.pid === 'number' ? res.pid : this.lastStatus.pid,
      uid: typeof res.uid === 'number' ? res.uid : this.lastStatus.uid,
      hostAttached: res.hostAttached === true,
      secureInputActive: res.secureInputActive === true,
      secureInputDegraded: res.secureInputDegraded === true,
      listenerActive: res.listenerActive === true,
      listenerConsuming: res.listenerConsuming === true,
      osHotkeyCount: typeof res.osHotkeyCount === 'number' ? res.osHotkeyCount : undefined,
      consumedHotkeyCount: typeof res.consumedHotkeyCount === 'number' ? res.consumedHotkeyCount : undefined,
      listenerBackend: typeof res.listenerBackend === 'string' ? res.listenerBackend : this.lastStatus.listenerBackend,
      listenerDegradedReason: typeof res.listenerDegradedReason === 'string' ? res.listenerDegradedReason : this.lastStatus.listenerDegradedReason,
      pendingWakeups: typeof res.pendingWakeups === 'number' ? res.pendingWakeups : 0,
      rejectedAuthCount: typeof res.rejectedAuthCount === 'number' ? res.rejectedAuthCount : 0,
      hostCrashRecoveries: typeof res.hostCrashRecoveries === 'number' ? res.hostCrashRecoveries : 0,
      restartCount: this.restartCount,
      circuitBreakerTripped: this.circuitBreakerTripped,
      degradedReason: this.degradedReason,
    };
    return this.status();
  }

  async detachHost(): Promise<void> {
    await this.send('detachHost');
    this.lastStatus.hostAttached = false;
  }

  async attachHost(): Promise<HotkeyWakeupIntent[]> {
    const res = await this.send('attachHost');
    this.lastStatus.hostAttached = true;
    return Array.isArray(res.pendingWakeups) ? (res.pendingWakeups as HotkeyWakeupIntent[]) : [];
  }

  async simulateHotkey(options?: { hotkey?: string; simulateSecureInput?: boolean; simulateConsumed?: boolean }): Promise<Record<string, unknown>> {
    return this.send('simulateHotkey', {
      ...(options?.hotkey ? { hotkey: options.hotkey } : {}),
      ...(options?.simulateSecureInput ? { simulateSecureInput: true } : {}),
      ...(typeof options?.simulateConsumed === 'boolean' ? { simulateConsumed: options.simulateConsumed } : {}),
    });
  }

  async setSuppressed(suppressed: boolean): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    await this.send('setSuppressed', { suppressed });
  }

  /** Keep only an explicitly configured packaged listener alive across host exit. */
  async park(): Promise<void> {
    if (!this.options.hostExecutable || !this.socket || !this.lastStatus.listenerActive) return this.stop();
    this.stopping = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    try { await this.detachHost(); } catch { return this.stop(); }
    this.lastStatus.authenticated = false;
    this.teardownSocket(new Error('Host detached'));
    this.child?.unref();
    this.child = null;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.recoveryResolve) {
      const wake = this.recoveryResolve;
      this.recoveryResolve = null;
      wake();
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const child = this.child;
    if (this.socket && !this.socket.destroyed) {
      try {
        await this.send('shutdown', {}, 1500);
      } catch {
        // Fall through to SIGTERM cleanup.
      }
    }
    this.teardownSocket(new Error('Hotkey daemon stopped'));
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 1200);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    this.child = null;
    if (!child && this.lastStatus.authenticated) {
      // An adopted process is not our child. Wait for its own unlink before
      // a new listener can claim the path.
      const until = Date.now() + 1500;
      while (existsSync(this.socketPath) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
      if (existsSync(this.socketPath)) throw new Error('Background listener did not finish shutdown');
    }
    try {
      if (existsSync(this.socketPath) && lstatSync(this.socketPath).isSocket()) {
        unlinkSync(this.socketPath);
      }
    } catch { /* ignore */ }
    try { if (existsSync(this.tokenFilePath)) rmSync(this.tokenFilePath, { force: true }); } catch { /* ignore */ }
    this.lastStatus.running = false;
    this.lastStatus.authenticated = false;
    this.lastStatus.hostAttached = false;
  }
}
