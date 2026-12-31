import { chmod, lstat, mkdir, mkdtemp, rename, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DownloadSchedule } from './schedule';
import { artifactId, prunePartials, transferArtifact } from './transfer';
import { UPDATE_APPLICATION, parseReleaseEnvelope, resolvePolicyFeedUrl, updateUrl, type UpdatePolicy, type VerifiedRelease } from './policy';
import { verifyMinisignFile } from './minisign';
import { isServerRegion, type ServerRegion } from '../../shared/cloud-region';

/** Why an attempt failed, so the interface can name the real problem. */
export type UpdateFailure = 'check-unavailable' | 'check-rejected' | 'download-failed' | 'install-failed' | 'unsupported';
/** Installation milestones the platform installer reports as it reaches them. */
export type UpdateInstallPhase = 'preparing' | 'installing' | 'restarting';
/**
 * Transfer counters for the running operation. `percent` spans the whole
 * operation: the download owns 0-60 and installation owns 60-100, so one bar
 * advances across both phases instead of restarting at zero.
 */
export type UpdateProgress = {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
  installing: boolean;
};
export interface UpdateStatus {
  supported: boolean;
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  currentVersion: string;
  availableVersion: string | null;
  error: string | null;
  errorKind: UpdateFailure | null;
  /** True when a person asked for this attempt; only those get a result notice. */
  explicit: boolean;
  progress: UpdateProgress | null;
  /** Epoch milliseconds when the verified download entered `downloaded` state. */
  downloadedAt?: number | null;
  /** True when the verified download is ready to auto-install on normal quit. */
  installOnQuit?: boolean;
}
export interface InstallResult { ok: boolean; error?: string; started?: boolean; cancelled?: boolean }
export interface PendingUpdate { proof: VerifiedRelease; file: string }
export interface UpdateInstaller {
  /** Pre-verifies and stages a verified download in the background before announcing readiness. */
  prepare?(update: PendingUpdate, signal: AbortSignal): Promise<void>;
  /** Clears any cached staging metadata when the pending download is discarded. */
  clearPrepared?(): void;
  /** Only called by the explicit install channel, after fresh metadata and file verification. */
  install(update: PendingUpdate, signal: AbortSignal, onPhase?: (phase: UpdateInstallPhase) => void): Promise<void>;
  /** Hands off a verified download during normal app quit without relaunching or blocking exit. */
  installOnQuit?(update: PendingUpdate, signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}
export interface UpdateServiceOptions {
  currentVersion: string;
  cacheRoot: string;
  policy?: UpdatePolicy;
  initialRegion?: ServerRegion;
  unavailableReason?: string;
  installer: UpdateInstaller;
  emit: (status: UpdateStatus) => void;
  /** Read on each check so toggling the preference takes effect without restarting. */
  autoDownload?: () => boolean;
  /** Optional pre-install gate (for example confirming interruption of active local sessions). */
  confirmInstall?: (update: PendingUpdate, signal: AbortSignal) => Promise<boolean>;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
  /** Short ceiling for the pre-install withdrawal check so offline installs do not stall. */
  installCheckTimeoutMs?: number;
  downloadTimeoutMs?: number;
  /** Startup delay before the initial background check (defaults to 5 seconds). */
  firstCheckDelayMs?: number;
  /** Background check interval while not in `downloaded` state (defaults to 15 minutes). */
  checkIntervalMs?: number;
  /** Background check interval while in `downloaded` state (defaults to 4–6 hours jittered). */
  downloadedCheckIntervalMs?: number;
  /** Maximum time allowed for quit-time auto-install verification and handoff. */
  quitInstallTimeoutMs?: number;
  /** Minimum interval before retrying quit-time auto-install for the same release digest. */
  quitInstallRetryCooldownMs?: number;
  /** Progress push interval; a finished transfer always pushes immediately. */
  progressIntervalMs?: number;
  /** Injectable clock so progress pacing is testable without real waiting. */
  now?: () => number;
  random?: () => number;
}

export const DEFAULT_CHECK_INTERVAL_MS = 15 * 60_000;
export const DOWNLOADED_CHECK_INTERVAL_MIN_MS = 4 * 60 * 60_000;
export const DOWNLOADED_CHECK_INTERVAL_MAX_MS = 6 * 60 * 60_000;
export const QUIT_INSTALL_TIMEOUT_MS = 5_000;
export const QUIT_INSTALL_RETRY_COOLDOWN_MS = 24 * 60 * 60_000;
const DOWNLOADED_AT_FILENAME = 'downloaded-at.json';
const QUIT_INSTALL_ATTEMPT_FILENAME = 'quit-install-attempt.json';
const PROGRESS_INTERVAL_MS = 200;
/** Exponential smoothing weight: keeps the reported speed readable, not jittery. */
const SPEED_SMOOTHING_ALPHA = 0.3;
/** Share of the bar the download owns; installation fills the remainder. */
const DOWNLOAD_PROGRESS_CEILING = 60;
const INSTALL_PHASE_PERCENT: Record<UpdateInstallPhase, number> = { preparing: 72, installing: 88, restarting: 97 };

/** Maps a thrown failure onto the phase that produced it. */
export function classifyUpdateFailure(message: string, phase: 'check' | 'download' | 'install'): UpdateFailure {
  if (phase === 'install') return 'install-failed';
  if (phase === 'download') return 'download-failed';
  // A feed that answered but failed its signature, identity or lifetime checks is
  // a rejected offer, not an unreachable service.
  const rejected = /signature|envelope|metadata|mismatch|expired|lifetime|proof|incomplete|newer compatible|not accepted|size limit|filename|Unsupported installed/i;
  return rejected.test(message) ? 'check-rejected' : 'check-unavailable';
}

function isArtifactTrustFailure(message: string): boolean {
  return /signature|Authenticode|signed by|another desktop edition|checksum|corrupt|tamper|not a regular file|size mismatch|grew during verification|Squirrel\.Mac accepts only/i.test(message);
}

/** Exactly one operation owns the status, its download and its abort controller. */
export class UpdateService {
  private status: UpdateStatus;
  private controller?: AbortController;
  private operation?: Promise<void>;
  private pending?: PendingUpdate;
  private directory?: string;
  private downloadedAt: number | null = null;
  private disposed = false;
  private handingOff = false;
  private started = false;
  private quitInstallAttempted = false;
  private scheduledCheckDelayMs: number | null = null;
  private first?: NodeJS.Timeout;
  private cadence?: NodeJS.Timeout;
  private queuedInstall?: NodeJS.Immediate;
  private releaseQueuedSignal?: () => void;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly progressIntervalMs: number;
  private lastProgressAt?: number;
  private lastProgressBytes?: number;
  private smoothedBytesPerSecond?: number;
  private lastEmittedProgressAt?: number;
  private schedule?: DownloadSchedule;
  private checking?: { explicit: boolean; download: boolean; automaticNow: boolean; ready: Promise<void> };
  private automaticTransfer = false;
  private cleanup?: Promise<void>;
  private activeRegion?: ServerRegion;

  constructor(private readonly options: UpdateServiceOptions) {
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.progressIntervalMs = options.progressIntervalMs ?? PROGRESS_INTERVAL_MS;
    this.activeRegion = options.initialRegion;
    this.status = {
      supported: Boolean(options.policy),
      state: options.unavailableReason ? 'error' : 'idle',
      currentVersion: options.currentVersion,
      availableVersion: null,
      error: options.unavailableReason ?? null,
      errorKind: options.unavailableReason ? 'unsupported' : null,
      explicit: false,
      progress: null,
    };
  }
  snapshot(): UpdateStatus { return { ...this.status, progress: this.status.progress ? { ...this.status.progress } : null }; }
  getScheduledCheckDelayMs(): number | null { return this.scheduledCheckDelayMs; }
  private nextCheckDelayMs(): number {
    if (this.status.state === 'downloaded') {
      if (this.options.downloadedCheckIntervalMs !== undefined) {
        return Math.max(1, this.options.downloadedCheckIntervalMs);
      }
      const span = DOWNLOADED_CHECK_INTERVAL_MAX_MS - DOWNLOADED_CHECK_INTERVAL_MIN_MS;
      const sample = Math.max(0, Math.min(0.999999, this.random()));
      return DOWNLOADED_CHECK_INTERVAL_MIN_MS + Math.floor(sample * span);
    }
    return Math.max(1, this.options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
  }
  private scheduleNextCheck(): void {
    if (!this.started || !this.status.supported || this.disposed || this.handingOff || this.first) return;
    if (this.cadence) clearTimeout(this.cadence);
    const delay = this.nextCheckDelayMs();
    this.scheduledCheckDelayMs = delay;
    this.cadence = setTimeout(() => {
      this.cadence = undefined;
      this.scheduledCheckDelayMs = null;
      void this.check();
    }, delay);
    this.cadence.unref();
  }
  private publish(
    state: UpdateStatus['state'],
    error: string | null = null,
    version = this.status.availableVersion,
    extra: { errorKind?: UpdateFailure | null; progress?: UpdateProgress | null } = {},
  ): void {
    if (this.disposed) return;
    const previousState = this.status.state;
    const downloadedAt = state === 'downloaded' || state === 'installing'
      ? (this.downloadedAt ?? this.now())
      : undefined;
    const installOnQuit = state === 'downloaded' && this.status.supported && Boolean(this.options.installer.installOnQuit);
    // A phase change clears stale transfer counters unless the caller supplies
    // the ones belonging to the new phase.
    this.status = {
      supported: this.status.supported,
      state,
      currentVersion: this.status.currentVersion,
      availableVersion: version,
      error,
      errorKind: extra.errorKind ?? (error ? this.status.errorKind : null),
      explicit: this.status.explicit,
      progress: extra.progress ?? null,
      ...(downloadedAt !== undefined ? { downloadedAt } : {}),
      ...(installOnQuit ? { installOnQuit: true } : {}),
    };
    this.options.emit(this.snapshot());
    if ((previousState === 'downloaded') !== (state === 'downloaded') && !this.controller) {
      this.scheduleNextCheck();
    }
  }
  /** Resets pacing so a new transfer never inherits the previous one's speed. */
  private resetProgressClock(): void {
    this.lastProgressAt = undefined; this.lastProgressBytes = undefined;
    this.smoothedBytesPerSecond = undefined; this.lastEmittedProgressAt = undefined;
  }
  private smoothedSpeed(transferred: number, at: number): number {
    const previousAt = this.lastProgressAt, previousBytes = this.lastProgressBytes;
    this.lastProgressAt = at; this.lastProgressBytes = transferred;
    if (previousAt === undefined || previousBytes === undefined) return this.smoothedBytesPerSecond ?? 0;
    const elapsed = at - previousAt, delta = transferred - previousBytes;
    if (elapsed <= 0 || delta < 0) return this.smoothedBytesPerSecond ?? 0;
    const instant = delta / elapsed * 1000, previous = this.smoothedBytesPerSecond;
    this.smoothedBytesPerSecond = previous === undefined ? instant : previous * (1 - SPEED_SMOOTHING_ALPHA) + instant * SPEED_SMOOTHING_ALPHA;
    return this.smoothedBytesPerSecond;
  }
  /**
   * Every chunk reaches disk, but only a throttled subset becomes an event, so a
   * fast link cannot flood the renderer while a slow one still shows movement.
   */
  private publishDownloadProgress(transferred: number, total: number): void {
    if (this.disposed || this.status.state !== 'downloading') return;
    const at = this.now();
    const speed = this.smoothedSpeed(transferred, at);
    const ratio = total > 0 ? Math.max(0, Math.min(1, transferred / total)) : 0;
    const complete = ratio >= 1;
    if (!complete && this.lastEmittedProgressAt !== undefined && at - this.lastEmittedProgressAt < this.progressIntervalMs) return;
    this.lastEmittedProgressAt = at;
    this.publish('downloading', null, this.status.availableVersion, {
      progress: { percent: ratio * DOWNLOAD_PROGRESS_CEILING, bytesPerSecond: speed, transferred, total, installing: false },
    });
  }
  private publishInstallPhase(phase: UpdateInstallPhase, total: number): void {
    if (this.disposed || this.handingOff) return;
    this.publish('installing', null, this.status.availableVersion, {
      progress: { percent: INSTALL_PHASE_PERCENT[phase], bytesPerSecond: 0, transferred: total, total, installing: true },
    });
  }
  start(): void {
    if (!this.status.supported || this.started || this.disposed) return;
    this.started = true;
    this.schedule = new DownloadSchedule(this.options.cacheRoot, this.now, this.random);
    // One immediate startup check followed by a state-aware cadence: 15 minutes
    // normally so new releases reach running clients quickly, slowing to 4–6 hours
    // while a verified update is already downloaded to reduce origin traffic.
    // Unref'd so timers never keep the process alive on their own.
    this.first = setTimeout(() => { this.first = undefined; void this.check(); }, this.options.firstCheckDelayMs ?? 5_000);
    this.first.unref();
  }
  private async request(url: string, signal: AbortSignal, limit: number): Promise<Buffer | undefined> {
    const policy = this.options.policy!;
    updateUrl(url, policy);
    const response = await this.fetcher(url, { signal, redirect: 'manual', headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache' } });
    if (response.status === 204) return undefined;
    if (response.status !== 200) { await response.body?.cancel(); throw new Error(`Update request failed (HTTP ${response.status})`); }
    if (response.headers.get('content-encoding') && response.headers.get('content-encoding') !== 'identity') { await response.body?.cancel(); throw new Error('Encoded update responses are not accepted'); }
    const declared = response.headers.get('content-length');
    if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) { await response.body?.cancel(); throw new Error('Update response exceeds its size limit'); }
    if (!response.body) throw new Error('Update response has no body');
    const chunks: Uint8Array[] = []; let size = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        signal.throwIfAborted();
        const value = await reader.read();
        if (value.done) break;
        size += value.value.length;
        if (size > limit) throw new Error('Update response exceeds its size limit');
        chunks.push(value.value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    return Buffer.concat(chunks);
  }
  currentFeedUrl(): string {
    return resolvePolicyFeedUrl(this.options.policy!, this.activeRegion);
  }
  setRegion(region: ServerRegion): void {
    if (!isServerRegion(region) || this.disposed || this.handingOff) return;
    const previousFeed = this.options.policy ? this.currentFeedUrl() : '';
    this.activeRegion = region;
    const nextFeed = this.options.policy ? this.currentFeedUrl() : '';
    if (!this.status.supported || previousFeed === nextFeed) return;
    if (this.status.state === 'installing') return;
    this.clearQueuedInstall();
    this.controller?.abort(new Error('Update region changed'));
    this.pending = undefined;
    this.directory = undefined;
    this.downloadedAt = null;
    this.options.installer.clearPrepared?.();
    if (this.status.state !== 'idle' || this.status.error !== null || this.status.availableVersion !== null) {
      this.publish('idle', null, null);
    }
  }
  private async offer(signal: AbortSignal, timeoutMs?: number): Promise<VerifiedRelease | undefined> {
    const timeout = AbortSignal.timeout(timeoutMs ?? this.options.requestTimeoutMs ?? 30_000);
    const bytes = await this.request(this.currentFeedUrl(), AbortSignal.any([signal, timeout]), 128 * 1024);
    return bytes ? parseReleaseEnvelope(JSON.parse(bytes.toString('utf8')), this.options.policy!) : undefined;
  }
  private artifactFileName(proof: VerifiedRelease): string {
    return proof.release.artifact.kind === 'mac-zip' ? 'update.zip' : 'update.exe';
  }
  private async writeEnvelopeMetadata(directory: string, proof: VerifiedRelease): Promise<void> {
    const metadataPath = join(directory, 'envelope.json');
    await chmod(metadataPath, 0o600).catch(() => {});
    await rm(metadataPath, { force: true }).catch(() => {});
    await writeFile(metadataPath, JSON.stringify({ payload: proof.payload, signature: proof.signature }), { mode: 0o400 });
    await chmod(metadataPath, 0o400).catch(() => {});
  }
  private async writeDownloadedAt(directory: string, at: number): Promise<void> {
    const path = join(directory, DOWNLOADED_AT_FILENAME);
    await chmod(path, 0o600).catch(() => {});
    await writeFile(path, JSON.stringify({ downloadedAt: at }), { mode: 0o600 }).catch(() => {});
  }
  private async readDownloadedAt(directory: string, fallbackMs: number): Promise<number> {
    try {
      const raw = await readFile(join(directory, DOWNLOADED_AT_FILENAME), 'utf8');
      const parsed = JSON.parse(raw) as { downloadedAt?: unknown };
      if (typeof parsed?.downloadedAt === 'number' && Number.isFinite(parsed.downloadedAt) && parsed.downloadedAt > 0) {
        return parsed.downloadedAt;
      }
    } catch { /* Fall back to file modification timestamp when migrating older caches. */ }
    return Number.isFinite(fallbackMs) && fallbackMs > 0 ? fallbackMs : this.now();
  }
  private quitInstallAttemptPath(): string {
    return join(this.options.cacheRoot, QUIT_INSTALL_ATTEMPT_FILENAME);
  }
  private async readQuitInstallAttempt(): Promise<{ digest: string; attemptedAt: number } | undefined> {
    try {
      const raw = await readFile(this.quitInstallAttemptPath(), 'utf8');
      const parsed = JSON.parse(raw) as { digest?: unknown; attemptedAt?: unknown };
      if (
        typeof parsed?.digest === 'string' && parsed.digest
        && typeof parsed?.attemptedAt === 'number' && Number.isFinite(parsed.attemptedAt)
      ) {
        return { digest: parsed.digest, attemptedAt: parsed.attemptedAt };
      }
    } catch { /* Missing or unreadable marker means no prior attempt is recorded. */ }
    return undefined;
  }
  private async writeQuitInstallAttempt(digest: string, attemptedAt: number): Promise<void> {
    await mkdir(this.options.cacheRoot, { recursive: true, mode: 0o700 }).catch(() => {});
    await writeFile(this.quitInstallAttemptPath(), JSON.stringify({ digest, attemptedAt }), { mode: 0o600 }).catch(() => {});
  }
  private async clearQuitInstallAttempt(): Promise<void> {
    await rm(this.quitInstallAttemptPath(), { force: true }).catch(() => {});
  }
  private async removeDownloadDirectory(directory: string): Promise<void> {
    await chmod(directory, 0o700).catch(() => {});
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) await chmod(join(directory, entry.name), entry.isDirectory() ? 0o700 : 0o600).catch(() => {});
    }
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  private async pruneStaleDownloads(): Promise<void> {
    const root = await lstat(this.options.cacheRoot).catch(() => undefined);
    if (!root || !root.isDirectory() || root.isSymbolicLink()) return;
    const entries = await readdir(this.options.cacheRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.name.startsWith('download-')) continue;
      const target = join(this.options.cacheRoot, entry.name);
      if (target === this.directory) continue;
      if (entry.isSymbolicLink()) { await rm(target, { force: true }).catch(() => {}); continue; }
      if (entry.isDirectory()) await this.removeDownloadDirectory(target);
    }
  }
  private async adoptDiskCache(proof: VerifiedRelease, signal: AbortSignal): Promise<boolean> {
    const root = await lstat(this.options.cacheRoot).catch(() => undefined);
    if (!root || !root.isDirectory() || root.isSymbolicLink()) return false;
    await chmod(this.options.cacheRoot, 0o700).catch(() => {});
    const entries = await readdir(this.options.cacheRoot, { withFileTypes: true }).catch(() => []);
    const expectedName = this.artifactFileName(proof);
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!entry.name.startsWith('download-') || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidateDir = join(this.options.cacheRoot, entry.name);
      const dirStat = await lstat(candidateDir).catch(() => undefined);
      if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      const file = join(candidateDir, expectedName);
      const fileStat = await lstat(file).catch(() => undefined);
      if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size !== proof.release.artifact.size) continue;
      try {
        await chmod(candidateDir, 0o700).catch(() => {});
        await this.verify({ proof, file }, signal);
        await chmod(file, 0o400).catch(() => {});
        await this.writeEnvelopeMetadata(candidateDir, proof);
        await this.options.installer.prepare?.({ proof, file }, signal);
      } catch {
        signal.throwIfAborted();
        continue;
      }
      this.directory = candidateDir;
      this.pending = { proof, file };
      this.downloadedAt = await this.readDownloadedAt(candidateDir, fileStat.mtimeMs);
      await this.pruneStaleDownloads();
      return true;
    }
    return false;
  }
  private async adoptOfflineDiskCache(signal: AbortSignal): Promise<PendingUpdate | undefined> {
    const policy = this.options.policy;
    if (!policy) return undefined;
    const root = await lstat(this.options.cacheRoot).catch(() => undefined);
    if (!root || !root.isDirectory() || root.isSymbolicLink()) return undefined;
    const entries = await readdir(this.options.cacheRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!entry.name.startsWith('download-') || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const candidateDir = join(this.options.cacheRoot, entry.name);
      const metadataPath = join(candidateDir, 'envelope.json');
      const metaStat = await lstat(metadataPath).catch(() => undefined);
      if (!metaStat || !metaStat.isFile() || metaStat.isSymbolicLink() || metaStat.size <= 0 || metaStat.size > 128 * 1024) continue;
      let proof: VerifiedRelease;
      try {
        const raw = await readFile(metadataPath, 'utf8');
        proof = parseReleaseEnvelope(JSON.parse(raw), policy, this.now());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/newer compatible version|expired/i.test(message)) {
          await this.removeDownloadDirectory(candidateDir);
        }
        continue;
      }
      const file = join(candidateDir, this.artifactFileName(proof));
      const fileStat = await lstat(file).catch(() => undefined);
      if (!fileStat || !fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.size !== proof.release.artifact.size) continue;
      const adopted: PendingUpdate = { proof, file };
      try {
        await this.verify(adopted, signal);
        await chmod(file, 0o400).catch(() => {});
        await this.options.installer.prepare?.(adopted, signal);
      } catch {
        signal.throwIfAborted();
        continue;
      }
      this.directory = candidateDir;
      this.pending = adopted;
      this.downloadedAt = await this.readDownloadedAt(candidateDir, fileStat.mtimeMs);
      await this.pruneStaleDownloads();
      return adopted;
    }
    return undefined;
  }
  private async clearPending(): Promise<void> {
    this.pending = undefined;
    this.downloadedAt = null;
    this.options.installer.clearPrepared?.();
    const directory = this.directory; this.directory = undefined;
    if (directory) await this.removeDownloadDirectory(directory);
    await this.clearQuitInstallAttempt();
  }
  /**
   * Returns after the feed response; transfer progress continues on
   * updater:status pushes. `explicit` marks a person-initiated attempt, which is
   * the only kind allowed to produce a visible result notice; `download` starts
   * transferring a found release even when automatic downloads are turned off.
   */
  async check(options: { explicit?: boolean; download?: boolean; automaticNow?: boolean } = {}): Promise<UpdateStatus> {
    if (this.cleanup) await this.cleanup;
    if (this.checking && (options.explicit || options.download || options.automaticNow) && !this.controller?.signal.aborted) {
      this.checking.explicit ||= options.explicit === true;
      this.checking.download ||= options.download === true;
      this.checking.automaticNow ||= options.automaticNow === true;
      this.status.explicit = this.checking.explicit;
      await this.checking.ready;
      return this.snapshot();
    }
    if (!this.status.supported || this.disposed || this.controller || this.handingOff || this.queuedInstall) return this.snapshot();
    const controller = new AbortController(); this.controller = controller;
    const explicit = options.explicit === true;
    const silentBackgroundCheck = !explicit && !options.download;
    const previous = this.snapshot();
    let checked!: () => void;
    const responseReady = new Promise<void>(resolve => { checked = resolve; });
    const intent = this.checking = { explicit, download: options.download === true, automaticNow: options.automaticNow === true, ready: responseReady };
    const feed = this.currentFeedUrl();
    this.operation = (async () => {
      let partial: string | undefined;
      let id: string | undefined;
      let verifying = false;
      let discardedBytes = false;
      let phase: 'check' | 'download' = 'check';
      let feedReached = false;
      let activeDownloadDir: string | undefined;
      try {
        this.status = { ...this.status, explicit };
        if (!silentBackgroundCheck) this.publish('checking');
        const proof = await this.offer(controller.signal);
        controller.signal.throwIfAborted();
        feedReached = true;
        if (!proof) {
          await this.discardTransfer();
          await this.clearPending();
          await this.pruneStaleDownloads();
          if (!silentBackgroundCheck || this.status.state !== 'idle' || this.status.error !== null || this.status.availableVersion !== null) {
            this.publish('idle', null, null);
          }
          return;
        }
        if (this.pending?.proof.digest === proof.digest) {
          // A later timer must not download the same large installer again.
          // Recheck the private cache and preserve the explicit install choice.
          try {
            await this.verify(this.pending, controller.signal);
            await this.options.installer.prepare?.(this.pending, controller.signal);
            if (!silentBackgroundCheck || this.status.state !== 'downloaded' || this.status.availableVersion !== proof.release.version || this.status.error !== null) {
              this.publish('downloaded', null, proof.release.version);
            }
            return;
          } catch (error) {
            controller.signal.throwIfAborted();
            const message = error instanceof Error ? error.message : String(error);
            if (isArtifactTrustFailure(message) && !(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT')) {
              throw error;
            }
            await this.clearPending();
          }
        }
        if (this.pending && artifactId(this.pending.proof.release) !== artifactId(proof.release)) await this.clearPending();
        if (this.pending) {
          // A renewed envelope or mirror may still authorize the same bytes. Revalidate
          // the file under the new proof before pruning any obsolete downloads.
          this.pending = undefined;
          this.directory = undefined;
          this.options.installer.clearPrepared?.();
        }
        if (await this.adoptDiskCache(proof, controller.signal)) {
          await this.discardTransfer();
          if (!silentBackgroundCheck || this.status.state !== 'downloaded' || this.status.availableVersion !== proof.release.version || this.status.error !== null) {
            this.publish('downloaded', null, proof.release.version);
          }
          return;
        }
        await this.pruneStaleDownloads();
        const rootPath = this.options.cacheRoot;
        await mkdir(rootPath, { recursive: true, mode: 0o700 });
        const root = await lstat(rootPath);
        if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Update cache must be a private directory');
        await chmod(rootPath, 0o700);
        const key = artifactId(proof.release);
        const partialName = `partial-${key}`;
        await prunePartials(rootPath, partialName);
        const migration = proof.release.application !== (this.options.policy!.application ?? UPDATE_APPLICATION);
        const automatic = () => this.options.autoDownload?.() ?? true;
        const candidate = join(rootPath, partialName);
        const due = !this.schedule || intent.explicit || intent.download || intent.automaticNow ||
          (automatic() && await this.schedule.ready(proof.release, key, migration, candidate));
        controller.signal.throwIfAborted();
        if (!intent.download && (!automatic() || (!intent.explicit && !intent.automaticNow && !due))) {
          if (!silentBackgroundCheck || this.status.state !== 'available' || this.status.availableVersion !== proof.release.version || this.status.error !== null) {
            this.publish('available', null, proof.release.version);
          }
          return;
        }
        this.checking = undefined;
        this.automaticTransfer = !intent.download;
        partial = candidate;
        id = key;
        const total = proof.release.artifact.size;
        this.resetProgressClock();
        phase = 'download';
        // The signed artifact size is known before the first byte, so the
        // interface can show a real total immediately instead of an unknown one.
        this.publish('downloading', null, proof.release.version, {
          progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total, installing: false },
        });
        checked();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.options.downloadTimeoutMs ?? 20 * 60_000)]);
        await transferArtifact({
          file: partial, artifact: proof.release.artifact, policy: this.options.policy!, fetcher: this.fetcher, signal,
          progress: transferred => {
            if (!transferred) {
              discardedBytes = true;
              this.resetProgressClock();
            }
            this.publishDownloadProgress(transferred, total);
          },
        });
        controller.signal.throwIfAborted();
        verifying = true;
        await this.verify({ proof, file: partial }, controller.signal);
        controller.signal.throwIfAborted();
        this.automaticTransfer = false;
        activeDownloadDir = await mkdtemp(join(rootPath, 'download-'));
        const file = join(activeDownloadDir, this.artifactFileName(proof));
        await rename(partial, file);
        partial = undefined;
        await chmod(file, 0o400);
        await this.writeEnvelopeMetadata(activeDownloadDir, proof);
        const downloadedAt = this.now();
        await this.writeDownloadedAt(activeDownloadDir, downloadedAt);
        const completedDir = activeDownloadDir;
        activeDownloadDir = undefined;
        this.directory = completedDir;
        this.pending = { proof, file };
        this.downloadedAt = downloadedAt;
        await this.clearQuitInstallAttempt();
        controller.signal.throwIfAborted();
        await this.options.installer.prepare?.({ proof, file }, controller.signal);
        controller.signal.throwIfAborted();
        await this.schedule?.clear().catch(() => {});
        controller.signal.throwIfAborted();
        this.publish('downloaded', null, proof.release.version);
      } catch (error) {
        if (partial) {
          const stat = await lstat(partial).catch(() => undefined);
          if (!stat?.size || !stat.isFile() || stat.nlink !== 1 || (verifying && !controller.signal.aborted)) {
            await rm(partial, { force: true }).catch(() => {});
          }
        }
        if (id && !controller.signal.aborted) await this.schedule?.failed(id, verifying || discardedBytes).catch(() => {});
        if (activeDownloadDir) {
          await this.removeDownloadDirectory(activeDownloadDir);
          activeDownloadDir = undefined;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (controller.signal.aborted && feed !== this.currentFeedUrl()) return;
        if (this.automaticTransfer && controller.signal.aborted && this.options.autoDownload?.() === false && !this.pending) {
          this.publish('available', null, this.status.availableVersion);
          return;
        }
        const errorKind = classifyUpdateFailure(message, phase);
        if (!feedReached && errorKind === 'check-unavailable') {
          if (!intent.explicit && !this.disposed && !controller.signal.aborted) {
            // A background poll that cannot reach the release feed (for example right
            // after waking from sleep before networking reconnects) leaves any verified
            // cache and prior status intact instead of sticking an error on Settings.
            if (!this.pending) {
              const adopted = await this.adoptOfflineDiskCache(controller.signal).catch(() => undefined);
              if (adopted) {
                this.publish('downloaded', null, adopted.proof.release.version);
                return;
              }
            }
            if (previous.state === 'downloaded' && this.pending) {
              if (this.status.state !== 'downloaded') this.publish('downloaded', null, previous.availableVersion);
            } else if (this.pending) {
              this.publish('downloaded', null, this.pending.proof.release.version);
            } else if (previous.state === 'available' && previous.availableVersion) {
              if (this.status.state !== 'available') this.publish('available', null, previous.availableVersion);
            } else if (previous.state === 'error' && previous.explicit) {
              this.status = { ...previous };
              if (!silentBackgroundCheck) this.options.emit(this.snapshot());
            } else if (this.status.state !== 'idle' || this.status.error !== null || this.status.availableVersion !== null) {
              this.publish('idle', null, null);
            }
            return;
          }
          this.publish('error', message, this.status.availableVersion, { errorKind });
          return;
        }
        if (!controller.signal.aborted || !this.pending || isArtifactTrustFailure(message) || errorKind === 'check-rejected') {
          await this.clearPending();
        }
        this.publish('error', message, this.status.availableVersion, { errorKind });
      } finally {
        this.checking = undefined;
        this.automaticTransfer = false;
        checked();
        if (this.controller === controller) this.controller = undefined;
        this.scheduleNextCheck();
      }
    })();
    await responseReady;
    return this.snapshot();
  }
  private async verify(update: PendingUpdate, signal: AbortSignal): Promise<void> {
    const stat = await lstat(update.file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Update cache file is not a regular file');
    await verifyMinisignFile(update.file, update.proof.release.artifact.signature, this.options.policy!.key, update.proof.release.artifact, signal);
  }
  /** Hand off a model-initiated install before shutdown drains that calling tool. */
  requestInstall(signal?: AbortSignal): { ok: boolean; error?: string; accepted?: true; phase?: 'verification-pending' } {
    if (signal?.aborted) return { ok: false, error: 'update_request_cancelled' };
    if (!this.status.supported) return { ok: false, error: this.status.error ?? 'updates_unavailable' };
    if (this.disposed || this.controller || this.handingOff || this.queuedInstall) return { ok: false, error: 'update_operation_in_progress' };
    if (!this.pending) return { ok: false, error: 'no_update_downloaded' };
    this.queuedInstall = setImmediate(() => {
      this.queuedInstall = undefined;
      this.releaseQueuedSignal?.(); this.releaseQueuedSignal = undefined;
      void this.install().then(result => {
        if (result.cancelled) return;
        if (!result.ok) this.publish('error', result.error ?? 'update_install_interrupted', this.status.availableVersion, { errorKind: 'install-failed' });
      }).catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        this.publish('error', message, this.status.availableVersion, { errorKind: 'install-failed' });
      });
    });
    if (signal) {
      const cancelQueued = (): void => this.clearQueuedInstall();
      signal.addEventListener('abort', cancelQueued, { once: true });
      this.releaseQueuedSignal = () => signal.removeEventListener('abort', cancelQueued);
    }
    return { ok: true, accepted: true, phase: 'verification-pending' };
  }
  private clearQueuedInstall(): void {
    if (this.queuedInstall) clearImmediate(this.queuedInstall);
    this.queuedInstall = undefined;
    this.releaseQueuedSignal?.(); this.releaseQueuedSignal = undefined;
  }
  async install(): Promise<InstallResult> {
    if (!this.status.supported) return { ok: false, error: this.status.error ?? 'updates_unavailable' };
    if (this.disposed || this.controller || this.handingOff || this.queuedInstall) return { ok: false, error: 'update_operation_in_progress' };
    const update = this.pending;
    if (!update) return { ok: false, error: 'no_update_downloaded' };
    const controller = new AbortController(); this.controller = controller;
    const total = update.proof.release.artifact.size;
    let result: InstallResult = { ok: false, error: 'update_install_interrupted' };
    this.operation = (async () => {
      let invalidateCache = false;
      try {
        if (this.options.confirmInstall) {
          const confirmed = await this.options.confirmInstall(update, controller.signal);
          if (!confirmed || controller.signal.aborted) {
            result = { ok: false, cancelled: true };
            return;
          }
        }
        // Installation is always a person's decision, so its notices are explicit.
        this.status = { ...this.status, explicit: true };
        // When reachable, a withdrawn feed or replaced digest blocks cached installation.
        // When offline or transiently unreachable, allow the already-verified local
        // package to proceed as long as its signed release envelope has not expired.
        try {
          const fresh = await this.offer(controller.signal, this.options.installCheckTimeoutMs ?? 3_000);
          if (!fresh || fresh.digest !== update.proof.digest) {
            invalidateCache = true;
            throw new Error('Downloaded update is no longer the current signed release');
          }
        } catch (feedError) {
          controller.signal.throwIfAborted();
          const feedMessage = feedError instanceof Error ? feedError.message : String(feedError);
          if (
            feedMessage === 'Downloaded update is no longer the current signed release'
            || classifyUpdateFailure(feedMessage, 'check') === 'check-rejected'
          ) {
            invalidateCache = true;
            throw feedError;
          }
          const expiresAt = Date.parse(update.proof.release.expiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
            invalidateCache = true;
            throw new Error('Downloaded update release has expired');
          }
        }
        try {
          await this.verify(update, controller.signal);
        } catch (verifyError) {
          if (!controller.signal.aborted) invalidateCache = true;
          throw verifyError;
        }
        // Re-verification passed: the bar leaves the download range and the
        // interface can explain that work is saved and a restart is coming.
        this.publishInstallPhase('preparing', total);
        await this.options.installer.install(update, controller.signal, phase => {
          this.publishInstallPhase(phase, total);
        });
        await this.clearQuitInstallAttempt();
        this.handingOff = true;
        result = { ok: true, started: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (invalidateCache || isArtifactTrustFailure(message)) {
          await this.clearPending();
        }
        this.publish('error', message, this.status.availableVersion, { errorKind: 'install-failed' });
        result = { ok: false, error: message };
      } finally { if (this.controller === controller) this.controller = undefined; }
    })();
    await this.operation;
    return result;
  }
  private async discardTransfer(): Promise<void> {
    const root = await lstat(this.options.cacheRoot).catch(() => undefined);
    if (!root?.isDirectory()) return;
    await prunePartials(this.options.cacheRoot);
    await this.schedule?.clear();
  }
  async disableAutomaticDownload(): Promise<void> {
    if (this.automaticTransfer) return this.cancel();
    if (this.checking) await this.checking.ready;
    if (!this.controller) await this.cleanupTransfer();
  }
  private cleanupTransfer(): Promise<void> {
    return this.cleanup ??= this.discardTransfer().finally(() => { this.cleanup = undefined; });
  }
  /** Shutdown preserves recoverable bytes; an explicit cancellation discards them. */
  async cancel(): Promise<void> {
    this.clearQueuedInstall();
    this.controller?.abort(new Error('Update operation cancelled'));
    await this.operation;
    if (!this.disposed) await this.cleanupTransfer();
    if (!this.handingOff && !this.pending) await this.clearPending();
  }
  hasPendingUpdateForQuit(): boolean {
    return Boolean(
      this.status.supported
      && !this.disposed
      && !this.handingOff
      && !this.quitInstallAttempted
      && this.pending
      && this.options.installer.installOnQuit,
    );
  }
  /** Stops background checks without discarding a verified download awaiting quit-time install. */
  async pauseForQuitInstall(): Promise<void> {
    this.started = false;
    clearTimeout(this.first);
    clearTimeout(this.cadence);
    this.first = undefined;
    this.cadence = undefined;
    this.scheduledCheckDelayMs = null;
    this.clearQueuedInstall();
    if (this.controller) {
      this.controller.abort(new Error('Application is quitting'));
      await this.operation;
    }
  }
  /**
   * Automatically hands off an already-downloaded, verified update during normal app quit.
   *
   * Never blocks on network requests, never pops modal error dialogs, bounds execution time,
   * and records a per-digest attempt marker so a blocked unsigned Windows installer cannot
   * trigger repeated popup loops across consecutive quits.
   */
  async installOnQuit(): Promise<InstallResult> {
    if (!this.status.supported) return { ok: false, error: this.status.error ?? 'updates_unavailable' };
    if (this.disposed || this.handingOff || this.quitInstallAttempted || this.controller || this.queuedInstall) {
      return { ok: false, error: 'update_operation_in_progress' };
    }
    const update = this.pending;
    if (!update) return { ok: false, error: 'no_update_downloaded' };
    if (!this.options.installer.installOnQuit) return { ok: false, error: 'quit_install_unsupported' };

    const expiresAt = Date.parse(update.proof.release.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
      await this.clearPending();
      return { ok: false, error: 'Downloaded update release has expired' };
    }

    const cooldownMs = this.options.quitInstallRetryCooldownMs ?? QUIT_INSTALL_RETRY_COOLDOWN_MS;
    const previousAttempt = await this.readQuitInstallAttempt();
    if (
      previousAttempt
      && previousAttempt.digest === update.proof.digest
      && cooldownMs > 0
      && this.now() - previousAttempt.attemptedAt < cooldownMs
    ) {
      return { ok: false, error: 'quit_install_cooldown' };
    }

    this.quitInstallAttempted = true;
    const controller = new AbortController();
    this.controller = controller;
    const timeoutMs = Math.max(100, this.options.quitInstallTimeoutMs ?? QUIT_INSTALL_TIMEOUT_MS);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    try {
      await this.verify(update, signal);
      signal.throwIfAborted();
      await this.writeQuitInstallAttempt(update.proof.digest, this.now());
      await this.options.installer.installOnQuit(update, signal);
      this.handingOff = true;
      return { ok: true, started: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isArtifactTrustFailure(message)) {
        await this.clearPending();
      }
      return { ok: false, error: message };
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    clearTimeout(this.first); clearTimeout(this.cadence);
    this.first = undefined; this.cadence = undefined;
    this.scheduledCheckDelayMs = null;
    await this.cancel();
    await this.options.installer.dispose();
  }
}
