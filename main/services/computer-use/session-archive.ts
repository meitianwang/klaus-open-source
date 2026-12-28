import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appendPrivateJsonLine, ensurePrivateDirectory, ensurePrivateFileMode } from './private-file';
import { evaluatePrivacyProtection } from './privacy-guard';

export const DEFAULT_ARCHIVE_RETENTION_MINUTES = 60;
export const DEFAULT_ARCHIVE_MAX_MB = 250;
export const MIN_ARCHIVE_RETENTION_MINUTES = 10;
export const MAX_ARCHIVE_RETENTION_MINUTES = 1440;
export const MIN_ARCHIVE_MAX_MB = 25;
export const MAX_ARCHIVE_MAX_MB = 2048;

export interface SessionArchiveConfig {
  enabled: boolean;
  directory: string;
  retentionMinutes: number;
  maxMb: number;
}

export interface SessionArchiveRecordFrameInput {
  sessionId: string;
  turnId?: string;
  source: 'desktop' | 'app';
  appName?: string;
  bundleId?: string;
  windowTitle?: string;
  /** Already privacy-masked JPEG/PNG base64 data from the native helper. */
  imageBase64?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  redactedWindowCount?: number;
  sensitive?: boolean;
}

export interface SessionArchiveRecordEventInput {
  sessionId: string;
  turnId?: string;
  toolName: string;
  actionSummary: string;
  status: 'ok' | 'error' | 'paused' | 'refused';
  redactedInput?: boolean;
  durationMs?: number;
}

export interface ArchivedSessionSummary {
  sessionId: string;
  directory: string;
  updatedAt: string;
  sizeBytes: number;
  frameCount: number;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'session';
}

function clampConfig(defaultDir: string, raw?: Partial<SessionArchiveConfig>): SessionArchiveConfig {
  const num = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
  const dir = typeof raw?.directory === 'string' && raw.directory.trim()
    ? resolve(raw.directory.trim())
    : defaultDir;
  return {
    enabled: raw?.enabled === true,
    directory: dir,
    retentionMinutes: num(raw?.retentionMinutes, DEFAULT_ARCHIVE_RETENTION_MINUTES, MIN_ARCHIVE_RETENTION_MINUTES, MAX_ARCHIVE_RETENTION_MINUTES),
    maxMb: num(raw?.maxMb, DEFAULT_ARCHIVE_MAX_MB, MIN_ARCHIVE_MAX_MB, MAX_ARCHIVE_MAX_MB),
  };
}

function directoryStats(dir: string): { sizeBytes: number; latestMs: number; frameCount: number } {
  let sizeBytes = 0;
  let latestMs = 0;
  let frameCount = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isFile()) {
        const st = statSync(full);
        sizeBytes += st.size;
        if (st.mtimeMs > latestMs) latestMs = st.mtimeMs;
        if (/\.(?:jpg|jpeg|png)$/i.test(entry.name)) frameCount++;
      }
    }
  } catch {
    // Ignore vanished entries during concurrent pruning.
  }
  return { sizeBytes, latestMs, frameCount };
}

export interface SessionArchiveVideoRecorder {
  start(outputPath: string, options: { width: number; height: number; fps: number }): Promise<unknown>;
  appendFrame(): Promise<unknown>;
  appendAudio?(pcmBase64: string, options?: { sampleRate?: number; channels?: number; direction?: 'uplink' | 'downlink' }): Promise<unknown>;
  stop(): Promise<unknown>;
}

/**
 * Opt-in (default OFF) Computer Use session review archive.
 * Persists privacy-filtered observation keyframes and optional hardware-encoded
 * MP4 review segments alongside a synchronized action timeline, enforcing
 * rolling age and disk-space quotas.
 */
export class ComputerUseSessionArchive {
  private readonly defaultDir: string;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;
  private readonly videoRecorder?: SessionArchiveVideoRecorder;
  private readonly resolveFps?: () => number;
  private config: SessionArchiveConfig;
  private frameSequence = new Map<string, number>();
  private lastTouchedMs = new Map<string, number>();
  private activeVideoSessionId: string | undefined;

  constructor(configRoot: string, options?: {
    initialConfig?: Partial<SessionArchiveConfig>;
    now?: () => number;
    log?: (message: string) => void;
    videoRecorder?: SessionArchiveVideoRecorder;
    resolveFps?: () => number;
  }) {
    this.defaultDir = join(configRoot, 'computer-use-archives');
    this.videoRecorder = options?.videoRecorder;
    this.resolveFps = options?.resolveFps;
    this.now = options?.now ?? (() => Date.now());
    this.log = options?.log;
    this.config = clampConfig(this.defaultDir, options?.initialConfig);
  }

  getConfig(): SessionArchiveConfig {
    return { ...this.config };
  }

  configure(patch: Partial<SessionArchiveConfig>): SessionArchiveConfig {
    this.config = clampConfig(this.defaultDir, { ...this.config, ...patch });
    return this.getConfig();
  }

  private sessionDir(sessionId: string): string {
    return join(this.config.directory, sanitizeSegment(sessionId));
  }

  /**
   * Archive an observation frame if review recording is enabled.
   * Protected apps (password managers, terminals, private browsing) or
   * explicitly sensitive inputs never write raw frame pixels to disk.
   */
  recordFrame(input: SessionArchiveRecordFrameInput): { saved: boolean; redacted: boolean; filePath?: string } {
    if (!this.config.enabled) return { saved: false, redacted: false };
    const privacy = evaluatePrivacyProtection({
      name: input.appName,
      bundleId: input.bundleId,
      windowTitle: input.windowTitle,
    });
    const dir = this.sessionDir(input.sessionId);
    ensurePrivateDirectory(this.config.directory);
    ensurePrivateDirectory(dir);

    const timelinePath = join(dir, 'timeline.jsonl');
    const at = new Date(this.now()).toISOString();

    if (input.sensitive || privacy) {
      appendPrivateJsonLine(dir, timelinePath, `${JSON.stringify({
        kind: 'frame_redacted',
        at,
        turnId: input.turnId,
        source: input.source,
        reason: privacy ? privacy.category : 'sensitive_input',
      })}\n`, 4 * 1024 * 1024);
      return { saved: false, redacted: true };
    }

    if (!input.imageBase64) return { saved: false, redacted: false };

    const seq = (this.frameSequence.get(input.sessionId) ?? 0) + 1;
    this.frameSequence.set(input.sessionId, seq);
    const ext = input.mimeType === 'image/png' ? 'png' : 'jpg';
    const fileName = `frame-${String(seq).padStart(5, '0')}.${ext}`;
    const filePath = join(dir, fileName);

    try {
      const bytes = Buffer.from(input.imageBase64, 'base64');
      this.lastTouchedMs.set(sanitizeSegment(input.sessionId), this.now());
      // When a hardware video segment recorder is active, stream directly to MP4
      // instead of scattering per-frame JPEG files across disk.
      if (this.videoRecorder) {
        appendPrivateJsonLine(dir, timelinePath, `${JSON.stringify({
          kind: 'frame',
          at,
          seq,
          turnId: input.turnId,
          source: input.source,
          videoSegment: true,
          width: input.width,
          height: input.height,
          bytes: bytes.length,
          redactedWindowCount: input.redactedWindowCount ?? 0,
        })}\n`, 4 * 1024 * 1024);
        if (this.activeVideoSessionId === input.sessionId) {
          void this.appendVideoFrame(input.sessionId);
        } else if (!this.activeVideoSessionId) {
          void this.startVideoSegment(input.sessionId).then(path => {
            if (path) void this.appendVideoFrame(input.sessionId);
          });
        }
        return { saved: true, redacted: false };
      }
      writeFileSync(filePath, bytes, { mode: 0o600 });
      ensurePrivateFileMode(filePath);
      appendPrivateJsonLine(dir, timelinePath, `${JSON.stringify({
        kind: 'frame',
        at,
        seq,
        turnId: input.turnId,
        source: input.source,
        file: fileName,
        width: input.width,
        height: input.height,
        bytes: bytes.length,
        redactedWindowCount: input.redactedWindowCount ?? 0,
      })}\n`, 4 * 1024 * 1024);
      return { saved: true, redacted: false, filePath };
    } catch (error) {
      this.log?.(`session-archive write failed: ${error instanceof Error ? error.message : String(error)}`);
      return { saved: false, redacted: false };
    }
  }

  recordEvent(input: SessionArchiveRecordEventInput): boolean {
    if (!this.config.enabled) return false;
    const dir = this.sessionDir(input.sessionId);
    ensurePrivateDirectory(this.config.directory);
    ensurePrivateDirectory(dir);
    try {
      appendPrivateJsonLine(dir, join(dir, 'timeline.jsonl'), `${JSON.stringify({
        kind: 'action',
        at: new Date(this.now()).toISOString(),
        turnId: input.turnId,
        toolName: input.toolName,
        actionSummary: input.redactedInput ? '[redacted]' : input.actionSummary.slice(0, 160),
        status: input.status,
        redactedInput: input.redactedInput === true,
        durationMs: input.durationMs ?? 0,
      })}\n`, 4 * 1024 * 1024);
      this.lastTouchedMs.set(sanitizeSegment(input.sessionId), this.now());
      return true;
    } catch (error) {
      this.log?.(`session-archive event failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Begin a hardware-encoded MP4 review segment for an active archive session. */
  async startVideoSegment(sessionId: string, options?: { width?: number; height?: number; fps?: number }): Promise<string | undefined> {
    if (!this.config.enabled || !this.videoRecorder) return undefined;
    const safeSession = sanitizeSegment(sessionId);
    const dir = join(this.config.directory, safeSession);
    ensurePrivateDirectory(dir);
    const outputPath = join(dir, `review-${this.now()}.mp4`);
    try {
      const configuredFps = this.resolveFps ? this.resolveFps() : undefined;
      const effectiveFps = Math.max(1, Math.min(30, Math.round(options?.fps ?? configuredFps ?? 5)));
      await this.videoRecorder.start(outputPath, {
        width: options?.width ?? 960,
        height: options?.height ?? 540,
        fps: effectiveFps,
      });
      this.activeVideoSessionId = sessionId;
      this.lastTouchedMs.set(safeSession, this.now());
      return outputPath;
    } catch (error) {
      this.log?.(`session-archive video start failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Append the latest screen frame to the active MP4 review segment if running. */
  async appendVideoFrame(sessionId: string): Promise<boolean> {
    if (!this.config.enabled || !this.videoRecorder || this.activeVideoSessionId !== sessionId) return false;
    try {
      await this.videoRecorder.appendFrame();
      return true;
    } catch {
      return false;
    }
  }

  /** Append live PCM16 audio samples to the active MP4 review segment audio track. */
  async appendVideoAudio(sessionId: string, pcmBase64: string, options?: { sampleRate?: number; channels?: number; direction?: 'uplink' | 'downlink' }): Promise<boolean> {
    if (!this.config.enabled || !this.videoRecorder?.appendAudio || this.activeVideoSessionId !== sessionId || !pcmBase64) return false;
    try {
      await this.videoRecorder.appendAudio(pcmBase64, options);
      return true;
    } catch {
      return false;
    }
  }

  /** Finalize the active MP4 review segment cleanly. */
  async stopVideoSegment(sessionId?: string): Promise<void> {
    if (!this.videoRecorder || !this.activeVideoSessionId) return;
    if (sessionId && this.activeVideoSessionId !== sessionId) return;
    this.activeVideoSessionId = undefined;
    try {
      await this.videoRecorder.stop();
    } catch (error) {
      this.log?.(`session-archive video stop failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  listSessions(): ArchivedSessionSummary[] {
    if (!existsSync(this.config.directory)) return [];
    const results: ArchivedSessionSummary[] = [];
    try {
      for (const entry of readdirSync(this.config.directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = join(this.config.directory, entry.name);
        const stats = directoryStats(full);
        results.push({
          sessionId: entry.name,
          directory: full,
          updatedAt: new Date(this.lastTouchedMs.get(entry.name) ?? stats.latestMs ?? this.now()).toISOString(),
          sizeBytes: stats.sizeBytes,
          frameCount: stats.frameCount,
        });
      }
    } catch {
      return [];
    }
    return results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  /**
   * Enforce rolling retention (age in minutes) and disk budget (maxMb).
   * Protected sessions (currently running/paused) are never deleted.
   */
  prune(protectedSessionIds: ReadonlySet<string> = new Set()): { removedSessions: number; freedBytes: number } {
    if (!existsSync(this.config.directory)) return { removedSessions: 0, freedBytes: 0 };
    const protectedSanitized = new Set([...protectedSessionIds].map(sanitizeSegment));
    const cutoffMs = this.now() - this.config.retentionMinutes * 60 * 1000;
    const maxBytes = this.config.maxMb * 1024 * 1024;

    const sessions = this.listSessions();
    let removedSessions = 0;
    let freedBytes = 0;
    const remaining: ArchivedSessionSummary[] = [];

    // Pass 1: age expiration.
    for (const item of sessions) {
      const ts = Date.parse(item.updatedAt);
      if (!protectedSanitized.has(item.sessionId) && !Number.isNaN(ts) && ts < cutoffMs) {
        try {
          rmSync(item.directory, { recursive: true, force: true });
          removedSessions++;
          freedBytes += item.sizeBytes;
          continue;
        } catch {
          // Keep in remaining if removal failed.
        }
      }
      remaining.push(item);
    }

    // Pass 2: total byte quota (oldest non-protected sessions evicted first).
    let totalBytes = remaining.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (totalBytes > maxBytes) {
      const oldestFirst = remaining.slice().sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
      for (const item of oldestFirst) {
        if (totalBytes <= maxBytes) break;
        if (protectedSanitized.has(item.sessionId)) continue;
        try {
          rmSync(item.directory, { recursive: true, force: true });
          totalBytes -= item.sizeBytes;
          removedSessions++;
          freedBytes += item.sizeBytes;
        } catch {
          // Ignore individual eviction failure.
        }
      }
    }

    return { removedSessions, freedBytes };
  }
}
