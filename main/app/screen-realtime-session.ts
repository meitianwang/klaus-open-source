import type { spawn } from 'node:child_process';
import type { CompanionVoiceSpeakerTarget } from './companion-voice-sync';
import type { VoiceChannel, VoiceCommand } from './native-companion-voice';
import type { NativeCompanionVoiceTelemetry } from './quick-input';
import type { ScreenCommandExecuteResult } from './screen-commands';
import type { VoiceReview } from './screen-voice-review';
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
