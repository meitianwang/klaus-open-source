import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, type WriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface PowerSuspendSource {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  removeListener(event: 'suspend' | 'resume', listener: () => void): unknown;
}

export interface HostResponsivenessOptions {
  intervalMs?: number;
  thresholdMs?: number;
  powerMonitor?: PowerSuspendSource;
  /** Minimum unexpected wall-clock jump (beyond intervalMs) treated as inferred sleep when OS events are missed. */
  sleepJumpThresholdMs?: number;
  now?: () => number;
  wallNow?: () => number;
  cpuUsage?: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
  rssBytes?: () => number;
}

/**
 * Measure host stalls independently of RPC response time, without recording user content.
 * Intervals that span OS suspend/resume (or large wall-clock jumps with low CPU) are
 * recorded as `host-sleep` rather than `host-responsiveness` event-loop stalls.
 */
export function monitorHostResponsiveness(
  log: Pick<DesktopLog, 'write'>,
  intervalOrOptions: number | HostResponsivenessOptions = 10_000,
  thresholdMsArg = 250,
): () => void {
  const options: HostResponsivenessOptions = typeof intervalOrOptions === 'number'
    ? { intervalMs: intervalOrOptions, thresholdMs: thresholdMsArg }
    : intervalOrOptions;
  const intervalMs = options.intervalMs ?? 10_000;
  const thresholdMs = options.thresholdMs ?? 250;
  const sleepJumpThresholdMs = options.sleepJumpThresholdMs ?? 30_000;
  const monoNow = options.now ?? (() => performance.now());
  const wallNow = options.wallNow ?? (() => Date.now());
  const readCpu = options.cpuUsage ?? (previous => process.cpuUsage(previous));
  const readRss = options.rssBytes ?? (() => process.memoryUsage().rss);

  const delay = monitorEventLoopDelay({ resolution: 20 });
  let cpu = readCpu(), sampledAt = monoNow(), sampledWallAt = wallNow();
  let suspended = false;
  let suspendedAtMono: number | null = null;
  let suspendedAtWall: number | null = null;
  let intervalSpannedSleep = false;
  let intervalSleepMs = 0;

  const safeWrite = (kind: string, payload: Record<string, unknown>): void => {
    try { log.write(kind, JSON.stringify(payload)); }
    catch { /* Diagnostics cannot stall normal work. */ }
  };

  const onSuspend = (): void => {
    if (suspended) return;
    suspended = true;
    suspendedAtMono = monoNow();
    suspendedAtWall = wallNow();
    intervalSpannedSleep = true;
    safeWrite('host-sleep', { event: 'suspend', category: 'system-sleep' });
  };

  const onResume = (): void => {
    const monoAt = monoNow(), wallAt = wallNow();
    const sleepMs = suspended
      ? Math.max(
        0,
        suspendedAtWall !== null ? wallAt - suspendedAtWall : 0,
        suspendedAtMono !== null ? monoAt - suspendedAtMono : 0,
      )
      : 0;
    suspended = false;
    suspendedAtMono = null;
    suspendedAtWall = null;
    intervalSpannedSleep = true;
    intervalSleepMs += sleepMs;
    delay.reset();
    safeWrite('host-sleep', { event: 'resume', category: 'system-sleep', sleepMs });
  };

  options.powerMonitor?.on('suspend', onSuspend);
  options.powerMonitor?.on('resume', onResume);

  delay.enable();
  const timer = setInterval(() => {
    const monoAt = monoNow(), wallAt = wallNow();
    const elapsedMs = Math.max(0, monoAt - sampledAt);
    const wallElapsedMs = Math.max(0, wallAt - sampledWallAt);
    const maxDelayMs = Math.max(delay.max / 1e6, elapsedMs - intervalMs);
    const usage = readCpu(cpu);
    cpu = readCpu();
    sampledAt = monoAt;
    sampledWallAt = wallAt;
    const cpuMs = (usage.user + usage.system) / 1000;
    const rssBytes = readRss();

    const activeSleepMs = suspended
      ? Math.max(
        0,
        suspendedAtWall !== null ? wallAt - suspendedAtWall : 0,
        suspendedAtMono !== null ? monoAt - suspendedAtMono : 0,
      )
      : 0;
    if (suspended) {
      suspendedAtMono = monoAt;
      suspendedAtWall = wallAt;
    }
    const recordedSleepMs = intervalSleepMs + activeSleepMs;
    const wallOverageMs = Math.max(0, wallElapsedMs - intervalMs);
    const inferredSleep = !suspended && !intervalSpannedSleep
      && wallOverageMs >= sleepJumpThresholdMs
      && cpuMs < Math.max(5_000, wallOverageMs * 0.25);

    if (suspended || intervalSpannedSleep || inferredSleep) {
      const sleepMs = recordedSleepMs > 0 ? recordedSleepMs : wallOverageMs;
      if (sleepMs >= thresholdMs || maxDelayMs >= thresholdMs) {
        safeWrite('host-sleep', {
          event: 'interval',
          category: 'system-sleep',
          reason: suspended || intervalSpannedSleep ? 'power-suspend' : 'clock-jump',
          sleepMs,
          elapsedMs,
          wallElapsedMs,
          maxDelayMs,
          cpuMs,
          rssBytes,
        });
      }
    } else if (maxDelayMs >= thresholdMs) {
      safeWrite('host-responsiveness', {
        category: 'event-loop-stall',
        maxDelayMs,
        meanDelayMs: delay.mean / 1e6,
        elapsedMs,
        cpuMs,
        rssBytes,
      });
    }

    intervalSpannedSleep = suspended;
    intervalSleepMs = 0;
    delay.reset();
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    delay.disable();
    options.powerMonitor?.removeListener('suspend', onSuspend);
    options.powerMonitor?.removeListener('resume', onResume);
  };
}

export interface DesktopLogOptions {
  maxSegmentBytes?: number;
  maxSegments?: number;
  maxBufferedBytes?: number;
  highWaterMarkBytes?: number;
}

/** Bounded asynchronous logging with runtime segment rotation and backpressure. */
export class DesktopLog {
  private stream: WriteStream;
  private readonly path: string;
  private readonly options: Required<DesktopLogOptions>;
  private pending: Array<{ text: string; bytes: number }> = [];
  private pendingBytes = 0;
  private writtenBytes: number;
  private dropped = 0;
  private draining = false;
  private rotating = false;
  private failed = false;
  private closing = false;
  private closed?: Promise<void>;
  private finishClose?: () => void;

  constructor(configRoot: string, filename: 'electron-host.log' | 'cursor-diagnostics.log' = 'electron-host.log', options: DesktopLogOptions = {}) {
    this.options = { maxSegmentBytes: 10 * 1024 * 1024, maxSegments: 5, maxBufferedBytes: 256 * 1024,
      highWaterMarkBytes: 64 * 1024, ...options };
    if (Object.values(this.options).some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error('Invalid diagnostic log budget');
    mkdirSync(configRoot, { recursive: true, mode: 0o700 });
    this.path = join(configRoot, filename);
    this.writtenBytes = existsSync(this.path) ? statSync(this.path).size : 0;
    if (this.writtenBytes > this.options.maxSegmentBytes) {
      rmSync(this.segment(this.options.maxSegments - 1), { force: true });
      for (let index = this.options.maxSegments - 1; index > 0; index--) {
        try { renameSync(this.segment(index - 1), this.segment(index)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      this.writtenBytes = 0;
    }
    this.stream = this.openStream();
  }

  private segment(index: number): string {
    return index === 0 ? this.path : `${this.path}.previous${index === 1 ? '' : `.${index}`}`;
  }

  private openStream(): WriteStream {
    const stream = createWriteStream(this.path, { flags: 'a', mode: 0o600, highWaterMark: this.options.highWaterMarkBytes });
    stream.on('error', error => this.fail(error));
    return stream;
  }

  private fail(error: Error): void {
    if (!this.failed) console.error(`[desktop] diagnostic log: ${error.message}`);
    this.failed = true;
    this.pending = []; this.pendingBytes = 0; this.draining = false;
    this.completeClose();
  }

  write(kind: string, detail: string): void {
    if (this.failed || this.closing) return;
    if (this.pendingBytes + this.stream.writableLength > this.options.maxBufferedBytes) { this.dropped++; return; }
    const text = `${JSON.stringify({ at: new Date().toISOString(), kind, detail, ...(this.dropped ? { dropped: this.dropped } : {}) })}\n`;
    this.dropped = 0;
    const bytes = Buffer.byteLength(text);
    this.pending.push({ text, bytes }); this.pendingBytes += bytes;
    this.flush();
  }

  private flush(): void {
    if (this.failed) { this.completeClose(); return; }
    if (this.draining || this.rotating) return;
    while (this.pending.length) {
      const row = this.pending[0]!;
      if (this.writtenBytes > 0 && this.writtenBytes + row.bytes > this.options.maxSegmentBytes) {
        this.rotating = true;
        void this.rotate().then(() => { this.rotating = false; this.flush(); }, error => {
          this.rotating = false; this.fail(error instanceof Error ? error : new Error(String(error)));
        });
        return;
      }
      this.pending.shift(); this.pendingBytes -= row.bytes;
      this.writtenBytes += row.bytes;
      if (!this.stream.write(row.text)) {
        this.draining = true;
        this.stream.once('drain', () => { this.draining = false; this.flush(); });
        return;
      }
    }
    this.completeClose();
  }

  private endStream(stream: WriteStream): Promise<void> {
    if (stream.closed) return Promise.resolve();
    return new Promise(resolve => {
      stream.once('close', resolve);
      if (!stream.destroyed && !stream.writableEnded) stream.end();
    });
  }

  private async rotate(): Promise<void> {
    await this.endStream(this.stream);
    if (this.failed) return;
    await rm(this.segment(this.options.maxSegments - 1), { force: true });
    for (let index = this.options.maxSegments - 1; index > 0; index--) {
      try { await rename(this.segment(index - 1), this.segment(index)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    this.writtenBytes = 0;
    this.stream = this.openStream();
  }

  private completeClose(): void {
    if (!this.closing || this.rotating || this.draining || this.pending.length) return;
    void this.endStream(this.stream).then(() => this.finishClose?.());
  }

  close(): Promise<void> {
    if (this.closed) return this.closed;
    this.closing = true;
    this.closed = new Promise(resolve => { this.finishClose = resolve; });
    this.flush();
    return this.closed;
  }
}
