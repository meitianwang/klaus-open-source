import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { deadline, string } from './types';
import type { ComputerUseHelperCommand } from '../../native/computer-use';

export type UserYieldInputSource = 'mouse' | 'pointer' | 'keyboard' | 'click' | 'wheel';

export interface UserYieldWatchDependencies {
  command?: ComputerUseHelperCommand;
  available(): boolean;
  log(message: string): void;
  /** Physical non-self input arrived while unlocked control was active. */
  onPhysicalInput(sessionId: string, turnId: string, source: UserYieldInputSource): void;
  /** The idle fallback fired; attributed UI surfaces should reconcile. */
  onIdleStop?(sessionId: string): void;
  /** Pointer displacement threshold in pixels to ignore desk/sensor jitter. */
  moveThresholdPx?: number;
  /** Startup grace window in milliseconds to ignore click-release tails. */
  graceMs?: number;
  /** Keep listening after reporting physical input so soft-yield quiet periods can extend or escalate. */
  continuous?: boolean;
}

export const USER_YIELD_WATCH_STARTED_MARKER = 'klaus-user-yield-watch-started';
export const USER_YIELD_DEFAULT_MOVE_THRESHOLD_PX = 24;
export const USER_YIELD_DEFAULT_GRACE_MS = 300;
const IDLE_STOP_MS = 15 * 60 * 1000;

interface Active {
  sessionId: string;
  turnId: string;
  child: ChildProcessWithoutNullStreams;
  settled: boolean;
  started: boolean;
  idle?: NodeJS.Timeout;
  startTimer?: NodeJS.Timeout;
  finished: Promise<void>;
}

function normalizeSource(value: unknown): UserYieldInputSource {
  if (value === 'keyboard' || value === 'wheel' || value === 'click' || value === 'pointer') return value;
  return 'mouse';
}

/**
 * Host-owned watcher for unlocked collaborative screen control: when the person
 * presses a non-Escape key, clicks, scrolls, or moves the pointer beyond the
 * jitter threshold (24 px by default), the native helper emits one framed
 * `physicalInput` event and stops. Self-injected events carry the helper's
 * platform stamp (`0x4b4c4155` on macOS, `0x4b435541` on Windows) and never
 * trigger a yield. Best-effort by design: missing OS listener permissions
 * degrade cleanly with a log line and never block Computer Use.
 */
export class ComputerUseUserYieldWatcher {
  private active?: Active;
  private closing = false;
  constructor(private readonly deps: UserYieldWatchDependencies) {}

  get watching(): boolean {
    const active = this.active;
    return !!active && !active.settled;
  }

  /** Start, re-attribute, or refresh the watch for one active session turn. Never throws. */
  ensure(sessionId: string, turnId: string): void {
    try { string(sessionId, 'sessionId'); string(turnId, 'turnId'); } catch { return; }
    if (this.closing) return;
    const active = this.active;
    if (active && !active.settled) {
      active.sessionId = sessionId;
      active.turnId = turnId;
      this.armIdle(active);
      return;
    }
    const command = this.deps.command;
    if (!this.deps.available() || !command) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command.executable, command.args ?? [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: command.env ?? process.env,
      });
    } catch (error) {
      this.deps.log(`user-yield watcher failed to spawn: ${String(error)}`);
      return;
    }
    let resolveFinished!: () => void;
    const finished = new Promise<void>(resolve => { resolveFinished = resolve; });
    const current: Active = { sessionId, turnId, child, settled: false, started: false, finished };
    this.active = current;
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += String(chunk);
      if (stdout.length > 256 * 1024) { stdout = ''; child.kill('SIGKILL'); return; }
      let newline = stdout.indexOf('\n');
      while (newline >= 0) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        newline = stdout.indexOf('\n');
        if (line) this.frame(current, line);
      }
    });
    let stderrTail = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrTail.length < 64 * 1024) stderrTail += String(chunk);
      if (!current.started && stderrTail.includes(USER_YIELD_WATCH_STARTED_MARKER)) {
        current.started = true;
        if (current.startTimer) { clearTimeout(current.startTimer); current.startTimer = undefined; }
      }
    });
    child.once('error', () => { /* close settles the watcher */ });
    child.once('close', () => {
      current.settled = true;
      if (current.idle) clearTimeout(current.idle);
      if (current.startTimer) clearTimeout(current.startTimer);
      if (this.active === current) this.active = undefined;
      resolveFinished();
    });
    current.startTimer = setTimeout(() => {
      if (!current.started && !current.settled) {
        this.deps.log('user-yield watcher did not arm in time');
        child.kill('SIGKILL');
      }
    }, 10_000);
    current.startTimer.unref?.();
    child.stdin.on('error', () => { /* a broken pipe settles through close */ });
    const moveThresholdPx = Math.max(4, Math.min(256, Math.round(this.deps.moveThresholdPx ?? USER_YIELD_DEFAULT_MOVE_THRESHOLD_PX)));
    const graceMs = Math.max(0, Math.min(5000, Math.round(this.deps.graceMs ?? USER_YIELD_DEFAULT_GRACE_MS)));
    const continuous = this.deps.continuous === true;
    child.stdin.write(JSON.stringify({
      resourceId: randomUUID(),
      operationId: randomUUID(),
      generation: 1,
      sequence: 1,
      method: 'watchUserYield',
      args: { moveThresholdPx, graceMs, ...(continuous ? { continuous: true } : {}) },
    }) + '\n');
    this.armIdle(current);
  }

  /** Graceful framed stop; kills the child if it does not settle within the deadline. */
  async stop(): Promise<void> {
    const active = this.active;
    if (!active) return;
    if (active.idle) { clearTimeout(active.idle); active.idle = undefined; }
    if (active.settled) { if (this.active === active) this.active = undefined; return; }
    if (active.child.stdin.writable) active.child.stdin.write('{"stop":true}\n');
    const settled = await deadline(active.finished, 5000);
    if (!settled) active.child.kill('SIGKILL');
    if (this.active === active) this.active = undefined;
  }

  /** Stop only when the watch belongs to this session; reports whether it did. */
  stopFor(sessionId: string): boolean {
    const active = this.active;
    if (!active || active.settled || active.sessionId !== sessionId) return false;
    void this.stop();
    return true;
  }

  async close(deadlineMs = 5000): Promise<{ complete: boolean }> {
    this.closing = true;
    await this.stop();
    const active = this.active;
    return { complete: !active || active.settled || deadlineMs <= 0 };
  }

  private armIdle(active: Active): void {
    if (active.idle) clearTimeout(active.idle);
    active.idle = setTimeout(() => {
      this.deps.log('user-yield watcher idle stop');
      this.deps.onIdleStop?.(active.sessionId);
      void this.stop();
    }, IDLE_STOP_MS);
    active.idle.unref?.();
  }

  private frame(active: Active, line: string): void {
    let frame: { event?: unknown; reason?: unknown; source?: unknown };
    try {
      const value: unknown = JSON.parse(line);
      frame = value && typeof value === 'object' && !Array.isArray(value)
        ? value as { event?: unknown; reason?: unknown; source?: unknown }
        : {};
    } catch {
      this.deps.log(`user-yield watcher sent a malformed frame: ${line.slice(0, 200)}`);
      return;
    }
    const reason = typeof frame.reason === 'string' && frame.reason ? `: ${frame.reason.slice(0, 512)}` : '';
    switch (frame.event) {
      case 'physicalInput':
        if (this.active === active && !active.settled) {
          this.deps.onPhysicalInput(active.sessionId, active.turnId, normalizeSource(frame.source));
        }
        break;
      case 'tapDisabled':
        this.deps.log(`user-yield watch input tap was re-armed${reason}`);
        break;
      case 'unavailable':
        this.deps.log(`user-yield watch is unavailable${reason}`);
        break;
      case 'stopped':
        break;
      default:
        this.deps.log(`user-yield watcher sent an unknown frame: ${String(frame.event).slice(0, 64)}`);
    }
  }
}
