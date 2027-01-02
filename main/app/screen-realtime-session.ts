import { spawn, type ChildProcess } from 'node:child_process';
import type { CompanionVoiceSpeakerTarget } from './companion-voice-sync';
import type { VoiceChannel, VoiceCommand } from './native-companion-voice';
import type { NativeCompanionVoiceTelemetry } from './quick-input';
import type { ScreenCommandExecuteResult } from './screen-commands';
import type { VoiceReview } from './screen-voice-review';
import { isKnownUnavailableLocalVoice, sanitizeCompanionVoiceName } from '../services/computer-use/local-voices';
import type { CompactDslActionDescriptor } from '../services/computer-use/streaming-dsl-executor';

export const SCREEN_REALTIME_PROTOCOLS = [
  'screen-rtc',
  'gemini-live',
  'qwen-omni-realtime',
] as const;

export type ScreenRealtimeProtocol = (typeof SCREEN_REALTIME_PROTOCOLS)[number];

export type ScreenRealtimeVoiceCommand = VoiceCommand & {
  primeFrame?: boolean;
};

export interface ScreenVideoFramePacket {
  streamId: string;
  seq: number;
  width: number;
  height: number;
  capturedAtMs: number;
  mimeType: 'image/jpeg';
  imageBase64: string;
  keyframe: boolean;
  displayBounds?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface ScreenRealtimeCommonDependencies {
  openChannel(
    receive: (row: Record<string, unknown>) => void,
    failed: (error: Error) => void,
  ): VoiceChannel | undefined;
  subscribe?(session: string, send: (ticket: string) => Promise<boolean>): () => void;
  subscribeFrames?(session: string, send: (frame: ScreenVideoFramePacket) => Promise<boolean>): () => void;
  refreshVideo?(session: string): Promise<void>;
  execute(
    session: string,
    action: CompactDslActionDescriptor,
    signal: AbortSignal,
  ): Promise<ScreenCommandExecuteResult>;
  microphone(): Promise<boolean>;
  microphoneUnavailable?(): void;
  review(session: string): VoiceReview;
  label(text: string): void;
  telemetry(value: NativeCompanionVoiceTelemetry): void;
  current(): boolean;
  trace(name: string, values?: Record<string, string | number | boolean>): void;
  onInterrupted?(session: string): void;
  onReconnectWait?(seconds: number, attempt: number): void;
  onInputIssue?(kind: 'reject' | 'limit' | 'conflict' | 'denied'): void;
  onCallEnded?(session: string, failed: boolean, wasActive: boolean): void;
  spawnSay?: typeof spawn;
  isVoiceUnavailable?(voiceName: string): boolean;
  onAssistantReply?(session: string, text: string): void;
  contextRevision?(session: string): number;
}

/**
 * Protocol-neutral live screen collaboration session contract shared across
 * WebRTC (`screen-rtc`) and full-duplex multimodal WebSocket transports
 * (`gemini-live`, `qwen-omni-realtime`).
 */
export interface ScreenRealtimeSession extends CompanionVoiceSpeakerTarget {
  readonly protocol: ScreenRealtimeProtocol;
  readonly busy: boolean;
  readonly active: boolean;
  speaker: boolean;
  voiceSpeed: number;
  voiceName?: string;
  reserve(sessionId: string): void;
  activate(sessionId: string): Promise<unknown>;
  submit(sessionId: string, text: string, signal: AbortSignal, submissionId?: string): Promise<void>;
  command(sessionId: string, command: ScreenRealtimeVoiceCommand): Promise<void>;
  interrupt(): void;
  disconnect(failed?: boolean): void;
  stop(failed?: boolean): void;
  stopActive(): void;
  updateContext(sessionId?: string): void;
  hasValidReservation(sessionId?: string): boolean;
  canConfirm(sessionId: string): boolean;
  setSpeaker(value: boolean): void;
  setVoiceSpeed(speed: number): void;
  setVoiceName?(voiceName: string): void;
  noteAnnotationDismissed(id?: string): void;
  noteAnnotationWindowChanged(id?: string): void;
}

export const DEFAULT_SCREEN_RTC_SAY_BASE_WPM = 180;
export const SCREEN_SPEECH_RMS_THRESHOLD = 0.004;
export const SCREEN_VOICE_FRAME_INTERVAL_MS = 750;
export const SCREEN_VOICE_FRAME_TAIL_MS = 2200;
export const SCREEN_VOICE_MIN_FRAME_GAP_MS = 650;
export const SCREEN_METER_INTERVAL_MS = 100;
export const SCREEN_ACTION_FOLLOWUP_FRAME_DELAYS_MS = [0, 220, 620] as const;

export function normalizeCompanionVoiceSpeed(speed?: number): number {
  return typeof speed === 'number' && Number.isFinite(speed)
    ? Math.max(0.8, Math.min(1.5, Math.round(speed * 20) / 20))
    : 1.0;
}

export function sayRateWpmForVoiceSpeed(speed?: number): number {
  return Math.round(DEFAULT_SCREEN_RTC_SAY_BASE_WPM * normalizeCompanionVoiceSpeed(speed));
}

export function buildSayArgs(rateWpm: number, voiceName?: string): string[] {
  const safeVoice = sanitizeCompanionVoiceName(voiceName);
  return safeVoice
    ? ['-v', safeVoice, '-r', String(rateWpm)]
    : ['-r', String(rateWpm)];
}

export interface LocalSaySpeechReaderOptions {
  spawnSay?: typeof spawn;
  isVoiceUnavailable?: (voiceName: string) => boolean;
  onUnavailableBinary?: () => void;
}

/**
 * Shared macOS `/usr/bin/say` speech synthesis player for Screen Companion
 * live screen sessions (`ScreenRtc`) and Tier 2 text-turn fallback replies.
 *
 * Switching `voiceName` kills only the active `say` child process so live RTC
 * sessions never disconnect or lose prewarmed reservations. If a configured
 * `-v <voiceName>` is unavailable or exits non-zero, playback automatically
 * falls back to system default (`['-r', String(rateWpm)]`).
 */
export class LocalSaySpeechReader implements CompanionVoiceSpeakerTarget {
  speaker = false;
  voiceSpeed = 1.0;
  voiceName = '';
  private reader?: ChildProcess;
  private readonly killedReaders = new WeakSet<ChildProcess>();
  private readonly failedVoiceNames = new Set<string>();

  constructor(private readonly options: LocalSaySpeechReaderOptions = {}) {}

  setSpeaker(value: boolean): void {
    this.speaker = value;
    if (!value) this.stopReading();
  }

  setVoiceSpeed(speed: number): void {
    this.voiceSpeed = normalizeCompanionVoiceSpeed(speed);
  }

  setVoiceName(voiceName: string): void {
    const next = sanitizeCompanionVoiceName(voiceName);
    if (this.voiceName === next) return;
    this.voiceName = next;
    this.stopReading();
  }

  stopReading(): void {
    const current = this.reader;
    if (!current) return;
    this.reader = undefined;
    this.killedReaders.add(current);
    current.kill();
  }

  speak(text: string): void {
    if (!this.speaker || !text) return;
    this.stopReading();
    const rateWpm = sayRateWpmForVoiceSpeed(this.voiceSpeed);
    const spawnFn = this.options.spawnSay ?? spawn;
    const safeVoice = sanitizeCompanionVoiceName(this.voiceName);
    const checkUnavailable = this.options.isVoiceUnavailable ?? isKnownUnavailableLocalVoice;
    const selectedVoice = safeVoice && !this.failedVoiceNames.has(safeVoice) && !checkUnavailable(safeVoice)
      ? safeVoice
      : '';
    this.spawnUtterance(spawnFn, text, rateWpm, selectedVoice);
  }

  private spawnUtterance(
    spawnFn: typeof spawn,
    text: string,
    rateWpm: number,
    voiceName: string,
  ): void {
    const args = buildSayArgs(rateWpm, voiceName);
    const child = this.reader = spawnFn('/usr/bin/say', args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {
      if (this.reader === child) this.reader = undefined;
      this.setSpeaker(false);
      this.options.onUnavailableBinary?.();
    });
    if (voiceName) {
      let retried = false;
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (retried || this.killedReaders.has(child)) return;
        if (code !== null && code !== 0 && !signal) {
          retried = true;
          this.failedVoiceNames.add(voiceName);
          if (this.reader === child && this.speaker) {
            this.reader = undefined;
            this.spawnUtterance(spawnFn, text, rateWpm, '');
          }
        } else if (this.reader === child) {
          this.reader = undefined;
        }
      };
      child.once?.('exit', onExit);
      child.once?.('close', onExit);
    } else {
      const clearIfCurrent = () => {
        if (this.reader === child) this.reader = undefined;
      };
      child.once?.('exit', clearIfCurrent);
      child.once?.('close', clearIfCurrent);
    }
    child.stdin?.on('error', () => {});
    child.stdin?.end(text);
  }
}

export function isScreenContextRevisionStale(
  sessionId: string,
  capturedRevision: number,
  contextRevision?: (sessionId: string) => number,
): boolean {
  return (contextRevision?.(sessionId) ?? 0) !== capturedRevision;
}

export function isVisualOnlyScreenAction(
  action: Pick<CompactDslActionDescriptor, 'kind'>,
): boolean {
  return action.kind === 'guide' || action.kind === 'canvas';
}

/**
 * Triggers the standard `0 / 220 / 620ms` three-frame post-action capture burst
 * after any non-annotation desktop action so the model sees immediate UI response
 * and short transition settle frames.
 */
export function schedulePostActionFrameRefresh(options: {
  sessionId: string;
  action: Pick<CompactDslActionDescriptor, 'kind'>;
  signal: AbortSignal;
  refreshVideo?: (sessionId: string) => Promise<void>;
  isVideoActive: () => boolean;
  isCurrent: () => boolean;
}): void {
  const { sessionId, action, signal, refreshVideo, isVideoActive, isCurrent } = options;
  if (isVisualOnlyScreenAction(action) || !refreshVideo || signal.aborted) return;
  for (const delayMs of SCREEN_ACTION_FOLLOWUP_FRAME_DELAYS_MS) {
    if (delayMs === 0) {
      void refreshVideo(sessionId).catch(() => {});
      continue;
    }
    const timer = setTimeout(() => {
      if (!signal.aborted && isVideoActive() && isCurrent()) {
        void refreshVideo(sessionId).catch(() => {});
      }
    }, delayMs);
    timer.unref?.();
  }
}

export function computePcm16Rms(pcm: Buffer): number {
  let energy = 0;
  for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
    const sample = pcm.readInt16LE(offset) / 32768;
    energy += sample * sample;
  }
  return Math.sqrt(energy / Math.max(1, Math.floor(pcm.length / 2)));
}

export interface ScreenMicrophoneActivityTrackerDeps {
  review: Pick<VoiceReview, 'audio'>;
  onSpeechStart(): void;
  telemetry(value: NativeCompanionVoiceTelemetry): void;
  refreshVideo?(): Promise<void>;
  onRefreshFailed?(): void;
  onFallbackWatchVideo?(): void;
}

/**
 * Tracks uplink microphone PCM16 energy across live screen transports:
 * - forwards audio into `VoiceReview` for spoken confirmation verdicts,
 * - unlocks a denied confirmation gate (`onSpeechStart`) when a fresh utterance begins,
 * - drives the 12-bar floating-island waveform telemetry every 100ms, and
 * - schedules `750ms` keepalive screen captures during speech and its `2200ms` tail.
 */
export class ScreenMicrophoneActivityTracker {
  private lastFrameAt = 0;
  private voiceRefreshAfter = 0;
  private awaitingVoiceFrame = false;
  private voicedUntil = 0;
  private meterAt = 0;
  private readonly bars = Array<number>(12).fill(0);

  constructor(private readonly deps: ScreenMicrophoneActivityTrackerDeps) {}

  get lastFrameAtMs(): number {
    return this.lastFrameAt;
  }

  noteFrameDelivered(nowMs: number = performance.now()): void {
    this.lastFrameAt = nowMs;
    this.awaitingVoiceFrame = false;
  }

  clearPendingRefresh(): void {
    this.awaitingVoiceFrame = false;
  }

  resetVoiceTurn(): void {
    this.voicedUntil = 0;
    this.voiceRefreshAfter = 0;
    this.bars.fill(0);
  }

  ingestPcm16(
    pcm: Buffer,
    state: { submitted: boolean; current: boolean; nowMs?: number },
  ): void {
    this.deps.review.audio(pcm);
    const now = state.nowMs ?? performance.now();
    const rms = computePcm16Rms(pcm);
    if (rms >= SCREEN_SPEECH_RMS_THRESHOLD) {
      if (now >= this.voicedUntil) {
        this.deps.onSpeechStart();
      }
      this.voicedUntil = now + SCREEN_VOICE_FRAME_TAIL_MS;
    }
    if (now >= this.meterAt && !state.submitted) {
      this.meterAt = now + SCREEN_METER_INTERVAL_MS;
      const audioLevel = Math.min(1, rms * 12);
      this.bars.shift();
      this.bars.push(audioLevel);
      this.deps.telemetry({
        phase: 'active',
        muted: false,
        activity: 'listening',
        bars: [...this.bars],
        audioLevel,
      });
    }
    // An unchanged desktop can leave speech waiting for a current picture.
    // Request a fresh, policy-checked capture during speech and its short tail.
    if (
      !state.submitted
      && now < this.voicedUntil
      && now >= this.voiceRefreshAfter
      && now - this.lastFrameAt >= SCREEN_VOICE_MIN_FRAME_GAP_MS
      && state.current
    ) {
      this.voiceRefreshAfter = now + SCREEN_VOICE_FRAME_INTERVAL_MS;
      // Restart only if a previous in-stream request failed to produce a
      // usable frame, including on systems without single-sample capture.
      if (this.deps.refreshVideo && !this.awaitingVoiceFrame) {
        this.awaitingVoiceFrame = true;
        void this.deps.refreshVideo().catch(() => {
          this.deps.onRefreshFailed?.();
        });
      } else {
        this.awaitingVoiceFrame = false;
        this.deps.onFallbackWatchVideo?.();
      }
    }
  }
}
