import { randomUUID } from 'node:crypto';
import type { ClientEvent } from '../engine/protocol';
import {
  isBailianTokenPlanKey,
  type ScreenRealtimeTier0Route,
} from '../pets/realtime-source';
import { VoicePeer, type VoiceChannel } from './native-companion-voice';
import {
  computePcm16Rms,
  isScreenContextRevisionStale,
  normalizeCompanionVoiceSpeed,
  schedulePostActionFrameRefresh,
  ScreenMicrophoneActivityTracker,
  type ScreenRealtimeCommonDependencies,
  type ScreenRealtimeSession,
  type ScreenRealtimeVoiceCommand,
  type ScreenVideoFramePacket,
} from './screen-realtime-session';
import type { ScreenCommands } from './screen-commands';
import {
  createScreenCommandsWithToolBridge,
  formatOpenAiRealtimeScreenTools,
  formatQwenFunctionCallOutputs,
  type ScreenFrameDimensions,
  type ScreenToolBridge,
} from './screen-tool-bridge';
import type { VoiceReview } from './screen-voice-review';

type Row = Record<string, unknown>;

/**
 * DashScope and QwenCloud `Qwen-Omni-Realtime` enforce a strict `< 256 KB`
 * ceiling on Base64-encoded JPEG frames in `input_image_buffer.append`.
 */
export const MAX_QWEN_OMNI_IMAGE_BASE64_BYTES = 256 * 1024;
export const QWEN_OMNI_DEFAULT_VOICE = 'Tina';

const MAX_TEXT_INPUT_UTF8_BYTES = 8192;
const SILENT_PRIME_PCM16_16KHZ_20MS_BASE64 = Buffer.alloc(640).toString('base64');
const BARGE_IN_RMS_THRESHOLD = 0.035;
const BARGE_IN_SUSTAIN_MS = 180;

const JPEG_RECOMPRESS_STEPS: ReadonlyArray<{ scale: number; quality: number }> = [
  { scale: 1.0, quality: 72 },
  { scale: 1.0, quality: 54 },
  { scale: 0.75, quality: 56 },
  { scale: 0.75, quality: 40 },
  { scale: 0.5, quality: 42 },
];

export type JpegReencoder = (
  jpegBytes: Buffer,
  step: { scale: number; quality: number; width: number; height: number },
) => Buffer | null | undefined;

export interface QwenOmniEngineStartRequest {
  sessionId: string;
  requestId: string;
  modelProviderId: string;
  voice?: string;
  workspaceId?: string;
  recommendedModel?: string;
  instructions?: string;
  signal: AbortSignal;
}

export interface QwenOmniEngineStartResponse {
  engineSessionId: string;
  callId: string;
  protocol: string;
}

export type QwenOmniRealtimeEngineMethod =
  | 'session/realtimeAppendAudio'
  | 'session/realtimeAppendVideo'
  | 'session/realtimeAppendText'
  | 'session/realtimeUpdate'
  | 'session/realtimeInterrupt'
  | 'session/realtimeStop';

export interface ScreenQwenOmniDependencies extends ScreenRealtimeCommonDependencies {
  openChannel(
    receive: (row: Row) => void,
    failed: (error: Error) => void,
  ): VoiceChannel | undefined;
  executable?: string;
  subscribeFrames(
    session: string,
    send: (frame: ScreenVideoFramePacket) => Promise<boolean>,
  ): () => void;
  resolveRoute(): ScreenRealtimeTier0Route;
  buildInstructions?(session: string): string | undefined;
  startEngineSession(request: QwenOmniEngineStartRequest): Promise<QwenOmniEngineStartResponse>;
  requestEngine(
    method: QwenOmniRealtimeEngineMethod,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  reencodeJpeg?: JpegReencoder;
  onUserTranscript?(session: string, text: string): void;
}

function asObject(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isValidJpegBuffer(bytes: Buffer): boolean {
  return (
    bytes.length >= 5
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[2] === 0xff
    && bytes[bytes.length - 2] === 0xff
    && bytes[bytes.length - 1] === 0xd9
  );
}

/**
 * Ensures a captured JPEG frame fits strictly below `maxBase64Bytes` (`256 KB`).
 * If the incoming frame exceeds the limit, progressively downscales and lowers
 * JPEG quality via `reencodeJpeg`. Returns `null` if the frame is invalid or
 * still exceeds the limit so oversized frames never reach the WebSocket.
 */
export function fitQwenOmniFrameBudget(
  frame: ScreenVideoFramePacket,
  maxBase64Bytes: number = MAX_QWEN_OMNI_IMAGE_BASE64_BYTES,
  reencodeJpeg?: JpegReencoder,
): { frame: ScreenVideoFramePacket; recompressed: boolean } | null {
  if (!frame.imageBase64 || typeof frame.imageBase64 !== 'string') {
    return null;
  }
  let rawBytes: Buffer;
  try {
    rawBytes = Buffer.from(frame.imageBase64, 'base64');
  } catch {
    return null;
  }
  if (!isValidJpegBuffer(rawBytes)) {
    return null;
  }
  if (frame.imageBase64.length < maxBase64Bytes) {
    return { frame, recompressed: false };
  }
  if (!reencodeJpeg) {
    return null;
  }
  for (const step of JPEG_RECOMPRESS_STEPS) {
    const targetWidth = Math.max(1, Math.round(frame.width * step.scale));
    const targetHeight = Math.max(1, Math.round(frame.height * step.scale));
    const candidate = reencodeJpeg(rawBytes, {
      scale: step.scale,
      quality: step.quality,
      width: targetWidth,
      height: targetHeight,
    });
    if (!candidate || !isValidJpegBuffer(candidate)) {
      continue;
    }
    const encoded = candidate.toString('base64');
    if (encoded.length > 0 && encoded.length < maxBase64Bytes) {
      return {
        frame: {
          ...frame,
          width: targetWidth,
          height: targetHeight,
          imageBase64: encoded,
        },
        recompressed: true,
      };
    }
  }
  return null;
}

export function assertValidQwenOmniRoute(
  route: ScreenRealtimeTier0Route,
): ScreenRealtimeTier0Route & { modelProviderId: string } {
  if (
    !route.active
    || route.tier !== 'tier0'
    || route.protocol !== 'qwen-omni-realtime'
  ) {
    throw new Error(
      `Qwen-Omni screen session is not active for current route (${route.fallbackReason ?? 'inactive'})`,
    );
  }
  if (isBailianTokenPlanKey(route.workspaceId)) {
    throw new Error('Bailian Token Plan credentials cannot connect to qwen-omni-realtime');
  }
  const modelProviderId = typeof route.modelProviderId === 'string' ? route.modelProviderId.trim() : '';
  if (!modelProviderId) {
    throw new Error('Qwen-Omni screen session requires a pay-as-you-go custom provider ID');
  }
  return {
    ...route,
    modelProviderId,
  };
}

class QwenOmniCall {
  readonly abort = new AbortController();
  readonly requestId = randomUUID();
  readonly peer: VoicePeer;
  readonly commands: ScreenCommands;
  readonly bridge: ScreenToolBridge;
  readonly review: VoiceReview;
  readonly micActivity: ScreenMicrophoneActivityTracker;

  contextRevision: number;
  engineSessionId?: string;
  callId?: string;
  negotiatedModel?: string;
  activation?: Promise<QwenOmniCall>;
  engineReady = false;
  peerActivated = false;
  microphone = false;
  changingMicrophone = false;
  submitted = false;
  assistantSpeaking = false;

  private unsubscribeFrames?: () => void;
  private latestFrameSize?: ScreenFrameDimensions;
  private pendingFrame?: ScreenVideoFramePacket;
  private flushingFrame = false;
  private inFlightAudioCount = 0;
  private sentFirstAudio = false;
  private speechBargeInSince?: number;
  private lastUplinkSampleAt?: number;

  private readonly callNamesByCallId = new Map<string, string>();
  private readonly callIdByItemId = new Map<string, string>();
  private readonly completedCallIds = new Set<string>();
  private readonly activeToolCallIds = new Set<string>();
  private pendingToolCount = 0;
  private toolExecutionChain: Promise<void> = Promise.resolve();
  private currentResponseHasToolLabel = false;
  private currentSpokenTranscript = '';
  private lastLabel?: string;

  constructor(
    readonly id: string,
    readonly route: ScreenRealtimeTier0Route & { modelProviderId: string },
    private readonly deps: ScreenQwenOmniDependencies,
    private readonly getSpeakerEnabled: () => boolean,
    private readonly terminate: (failed: boolean) => void,
  ) {
    this.contextRevision = deps.contextRevision?.(id) ?? 0;
    this.review = deps.review(id);
    const { commands, bridge } = createScreenCommandsWithToolBridge(
      {
        label: (text, final) => {
          this.currentResponseHasToolLabel = true;
          if (final && this.microphone && this.lastLabel === text && !this.submitted) {
            deps.label('');
          }
          this.lastLabel = final ? text : undefined;
          deps.label(text);
          deps.trace(
            final ? 'label' : 'delta',
            text ? { textBytes: Buffer.byteLength(text, 'utf8') } : undefined,
          );
          if (final) {
            if (text.trim()) deps.onAssistantReply?.(this.id, text);
            this.submitted = false;
            this.publishTelemetry();
            if (!this.microphone && !this.changingMicrophone) {
              this.stopVideoSubscription();
            }
          }
        },
        inkText: text => {
          this.currentResponseHasToolLabel = true;
          deps.trace('ink-reply', { textBytes: Buffer.byteLength(text, 'utf8') });
          if (text.trim()) deps.onAssistantReply?.(this.id, text);
          this.submitted = false;
          this.publishTelemetry();
          if (!this.microphone && !this.changingMicrophone) {
            this.stopVideoSubscription();
          }
        },
        hangup: () => this.terminate(false),
        execute: async (action, signal) => {
          const outcome = await deps.execute(this.id, action, signal);
          schedulePostActionFrameRefresh({
            sessionId: this.id,
            action,
            signal: this.abort.signal,
            refreshVideo: this.deps.refreshVideo,
            isVideoActive: () => Boolean(this.unsubscribeFrames),
            isCurrent: () => this.deps.current(),
          });
          return outcome;
        },
        inspect: async () => {
          if (this.deps.refreshVideo) {
            await this.deps.refreshVideo(this.id);
          }
          if (!this.unsubscribeFrames && this.deps.current()) {
            this.startVideoSubscription();
          }
        },
        trace: entry => {
          deps.trace('command', {
            batchSeq: entry.batchSeq,
            type: entry.type,
            op: entry.op,
            status: entry.status,
            ...(entry.code ? { code: entry.code } : {}),
            ...(entry.reason ? { reason: entry.reason } : {}),
            ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
            reviewBlocked: entry.reviewBlocked,
            heldMods: entry.heldModifiersCount,
            heldButtons: entry.heldButtonsCount,
          });
        },
      },
      {
        coordinateSpace: 'normalized_1000',
        getFrameSize: () => this.latestFrameSize,
      },
    );
    this.commands = commands;
    this.bridge = bridge;

    this.micActivity = new ScreenMicrophoneActivityTracker({
      review: this.review,
      onSpeechStart: () => {
        this.commands.resetReviewGateOnUserSpeech();
      },
      telemetry: value => this.deps.telemetry(value),
      refreshVideo: this.deps.refreshVideo
        ? () => this.deps.refreshVideo!(this.id)
        : undefined,
      onRefreshFailed: () => {
        this.micActivity.clearPendingRefresh();
      },
      onFallbackWatchVideo: () => {
        if (!this.unsubscribeFrames && this.deps.current()) {
          this.startVideoSubscription();
        }
      },
    });

    this.peer = new VoicePeer(
      { openChannel: deps.openChannel, executable: deps.executable },
      row => this.onPeerRow(row),
      error => {
        if (this.abort.signal.aborted) return;
        this.deps.trace('peer-error', { message: String(error).slice(0, 160) });
        this.terminate(true);
      },
    );
  }

  publishTelemetry(): void {
    if (this.abort.signal.aborted) return;
    if (!this.engineReady) {
      this.deps.telemetry({ phase: 'connecting', muted: !this.microphone });
      return;
    }
    if (!this.microphone && !this.submitted && !this.assistantSpeaking) {
      this.deps.telemetry({ phase: 'inactive', muted: true, activity: 'idle' });
      return;
    }
    const activity =
      this.assistantSpeaking && this.getSpeakerEnabled()
        ? 'speaking'
        : this.submitted || this.pendingToolCount > 0
          ? 'thinking'
          : this.microphone
            ? 'listening'
            : 'idle';
    this.deps.telemetry({
      phase: 'active',
      muted: !this.microphone,
      activity,
    });
  }

  async connect(): Promise<void> {
    const { signal } = this.abort;
    const instructions = this.deps.buildInstructions?.(this.id);
    const started = await this.deps.startEngineSession({
      sessionId: this.id,
      requestId: this.requestId,
      modelProviderId: this.route.modelProviderId,
      voice: QWEN_OMNI_DEFAULT_VOICE,
      ...(this.route.workspaceId ? { workspaceId: this.route.workspaceId } : {}),
      ...(this.route.recommendedModel ? { recommendedModel: this.route.recommendedModel } : {}),
      ...(instructions ? { instructions } : {}),
      signal,
    });
    signal.throwIfAborted();
    if (started.protocol !== 'qwen-omni-realtime') {
      throw new Error(`Unexpected realtime protocol: ${started.protocol}`);
    }
    this.engineSessionId = started.engineSessionId;
    this.callId = started.callId;
    this.negotiatedModel = this.route.recommendedModel;
    this.engineReady = true;

    // Register unified normalized_1000 screen tools (`enable_search: false` enforced).
    await this.deps.requestEngine('session/realtimeUpdate', {
      sessionId: this.engineSessionId,
      requestId: this.requestId,
      session: {
        tools: formatOpenAiRealtimeScreenTools(),
        tool_choice: 'auto',
        enable_search: false,
        ...(instructions ? { instructions } : {}),
      },
    });
    signal.throwIfAborted();
    this.publishTelemetry();
    void this.flushPendingFrame();
  }

  async ensurePeerActivated(muted: boolean): Promise<void> {
    if (this.peerActivated) {
      this.peer.send({ action: 'mute', muted });
      this.peer.send({ action: 'silence', value: !this.getSpeakerEnabled() });
      return;
    }
    await this.peer.request(
      {
        action: 'activate',
        socket: true,
        muted,
        speakerMuted: !this.getSpeakerEnabled(),
      },
      'active',
    );
    this.abort.signal.throwIfAborted();
    this.peerActivated = true;
  }

  async ensureFirstAudioPrimed(): Promise<void> {
    if (this.sentFirstAudio || !this.engineSessionId || this.abort.signal.aborted) {
      return;
    }
    await this.sendUplinkAudioBase64(SILENT_PRIME_PCM16_16KHZ_20MS_BASE64);
  }

  private async sendUplinkAudioBase64(audioBase64: string): Promise<void> {
    if (!this.engineSessionId || this.abort.signal.aborted) return;
    this.inFlightAudioCount += 1;
    try {
      await this.deps.requestEngine('session/realtimeAppendAudio', {
        sessionId: this.engineSessionId,
        requestId: this.requestId,
        audioBase64,
      });
      this.sentFirstAudio = true;
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.deps.trace('audio-append-failed', { message: String(error).slice(0, 160) });
      }
    } finally {
      this.inFlightAudioCount = Math.max(0, this.inFlightAudioCount - 1);
      if (this.inFlightAudioCount === 0 && !this.abort.signal.aborted) {
        void this.flushPendingFrame();
      }
    }
  }

  startVideoSubscription(onFirstDelivered?: () => void): void {
    if (this.unsubscribeFrames) return;
    let firstFired = false;
    this.unsubscribeFrames = this.deps.subscribeFrames(this.id, async incomingFrame => {
      if (this.abort.signal.aborted || !this.deps.current()) {
        return false;
      }
      if (incomingFrame.width > 0 && incomingFrame.height > 0) {
        this.latestFrameSize = {
          width: incomingFrame.width,
          height: incomingFrame.height,
        };
      }
      const fitted = fitQwenOmniFrameBudget(
        incomingFrame,
        MAX_QWEN_OMNI_IMAGE_BASE64_BYTES,
        this.deps.reencodeJpeg,
      );
      if (!fitted) {
        this.deps.trace('frame-oversize-dropped', {
          seq: incomingFrame.seq,
          base64Bytes: incomingFrame.imageBase64?.length ?? 0,
        });
        return false;
      }
      if (fitted.recompressed) {
        this.deps.trace('frame-recompressed', {
          seq: incomingFrame.seq,
          fromBytes: incomingFrame.imageBase64.length,
          toBytes: fitted.frame.imageBase64.length,
        });
      }

      // Single latest-only slot: newer frames overwrite older queued frames while
      // 16kHz uplink audio is draining or before the first audio frame is sent.
      this.pendingFrame = fitted.frame;
      if (!this.engineReady || !this.sentFirstAudio || this.inFlightAudioCount > 0) {
        return true;
      }
      const delivered = await this.flushPendingFrame();
      if (delivered && !firstFired) {
        firstFired = true;
        onFirstDelivered?.();
      }
      return delivered;
    });
  }

  stopVideoSubscription(): void {
    this.pendingFrame = undefined;
    this.micActivity.clearPendingRefresh();
    this.unsubscribeFrames?.();
    this.unsubscribeFrames = undefined;
  }

  async flushPendingFrame(): Promise<boolean> {
    if (
      this.flushingFrame
      || this.abort.signal.aborted
      || !this.engineReady
      || !this.engineSessionId
      || !this.sentFirstAudio
      || this.inFlightAudioCount > 0
      || !this.pendingFrame
    ) {
      return false;
    }
    this.flushingFrame = true;
    try {
      while (
        !this.abort.signal.aborted
        && this.inFlightAudioCount === 0
        && this.pendingFrame
      ) {
        const nextFrame = this.pendingFrame;
        this.pendingFrame = undefined;
        await this.deps.requestEngine('session/realtimeAppendVideo', {
          sessionId: this.engineSessionId,
          requestId: this.requestId,
          streamId: nextFrame.streamId,
          seq: nextFrame.seq,
          capturedAtMs: nextFrame.capturedAtMs,
          keyframe: nextFrame.keyframe,
          imageBase64: nextFrame.imageBase64,
        });
        this.micActivity.noteFrameDelivered(performance.now());
      }
      return true;
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.deps.trace('video-append-failed', { message: String(error).slice(0, 160) });
      }
      return false;
    } finally {
      this.flushingFrame = false;
    }
  }

  private onPeerRow(row: Row): void {
    if (this.abort.signal.aborted || row.type !== 'audio' || typeof row.audio !== 'string') {
      return;
    }
    const direction = row.direction === 'downlink' ? 'downlink' : 'uplink';
    if (direction !== 'uplink' || !this.microphone) return;

    const pcm = Buffer.from(row.audio, 'base64');
    this.micActivity.ingestPcm16(pcm, {
      submitted: this.submitted,
      current: this.deps.current(),
    });

    // Local sustained uplink speech barge-in while downlink assistant audio plays.
    const now = Date.now();
    const rms = computePcm16Rms(pcm);
    if (
      rms < BARGE_IN_RMS_THRESHOLD
      || !this.lastUplinkSampleAt
      || now - this.lastUplinkSampleAt > 120
    ) {
      this.speechBargeInSince = undefined;
    }
    this.lastUplinkSampleAt = now;
    if (rms >= BARGE_IN_RMS_THRESHOLD) {
      this.speechBargeInSince ??= now;
      if (
        (this.assistantSpeaking || this.activeToolCallIds.size > 0)
        && now - this.speechBargeInSince >= BARGE_IN_SUSTAIN_MS
      ) {
        this.speechBargeInSince = undefined;
        this.interrupt(true);
      }
    }

    void this.sendUplinkAudioBase64(row.audio);
  }

  async pushUpdatedInstructions(): Promise<void> {
    if (!this.engineReady || !this.engineSessionId || this.abort.signal.aborted) return;
    const nextRev = this.deps.contextRevision?.(this.id) ?? 0;
    if (nextRev === this.contextRevision) return;
    this.contextRevision = nextRev;
    const instructions = this.deps.buildInstructions?.(this.id);
    if (!instructions) return;
    await this.deps
      .requestEngine('session/realtimeUpdate', {
        sessionId: this.engineSessionId,
        requestId: this.requestId,
        session: { instructions },
      })
      .catch(error => {
        if (!this.abort.signal.aborted) {
          this.deps.trace('context-update-failed', { message: String(error).slice(0, 160) });
        }
      });
  }

  async submitText(text: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.engineSessionId) {
      throw new Error('Qwen-Omni engine session unavailable');
    }
    await this.ensurePeerActivated(!this.microphone);
    await this.ensureFirstAudioPrimed();
    if (!this.unsubscribeFrames && this.deps.current()) {
      this.startVideoSubscription();
    }
    if (this.deps.refreshVideo && this.deps.current()) {
      await this.deps.refreshVideo(this.id).catch(() => {});
    }
    await this.flushPendingFrame();
    signal.throwIfAborted();

    this.submitted = true;
    this.currentResponseHasToolLabel = false;
    this.currentSpokenTranscript = '';
    this.commands.beginInput();
    this.publishTelemetry();

    await this.deps.requestEngine('session/realtimeAppendText', {
      sessionId: this.engineSessionId,
      requestId: this.requestId,
      text,
    });
    this.deps.trace('submitted', { textBytes: Buffer.byteLength(text, 'utf8') });
  }

  handleRealtimeEvent(data: Row): void {
    if (this.abort.signal.aborted) return;
    const kind = asString(data.type);
    if (!kind) return;

    if (kind === 'started') {
      const model = asString(data.model);
      if (model) this.negotiatedModel = model;
      this.engineReady = true;
      this.publishTelemetry();
      void this.flushPendingFrame();
      return;
    }

    if (kind === 'input_audio_buffer.speech_started') {
      if (this.assistantSpeaking || this.activeToolCallIds.size > 0) {
        this.interrupt(false);
      }
      this.assistantSpeaking = false;
      this.publishTelemetry();
      return;
    }

    if (kind === 'conversation.item.input_audio_transcription.completed') {
      const transcript = asString(data.transcript).trim();
      if (transcript) {
        this.deps.onUserTranscript?.(this.id, transcript);
      }
      return;
    }

    if (kind === 'response.created') {
      this.currentResponseHasToolLabel = false;
      this.currentSpokenTranscript = '';
      this.commands.beginInput();
      this.publishTelemetry();
      return;
    }

    if (kind === 'response.audio.delta' || kind === 'response.output_audio.delta') {
      const delta = asString(data.delta);
      if (!delta) return;
      const wasSpeaking = this.assistantSpeaking;
      this.assistantSpeaking = true;
      if (!wasSpeaking) {
        this.publishTelemetry();
        if (this.getSpeakerEnabled() && this.peerActivated) {
          this.peer.send({ action: 'silence', value: false });
        }
      }
      if (this.getSpeakerEnabled() && this.peerActivated) {
        this.peer.send({ action: 'play', audio: delta });
      }
      return;
    }

    if (
      kind === 'response.audio_transcript.delta'
      || kind === 'response.output_audio_transcript.delta'
    ) {
      const delta = asString(data.delta);
      if (!delta) return;
      this.currentSpokenTranscript += delta;
      if (!this.currentResponseHasToolLabel) {
        this.deps.label(this.currentSpokenTranscript);
      }
      return;
    }

    if (
      kind === 'response.audio_transcript.done'
      || kind === 'response.output_audio_transcript.done'
    ) {
      const finalTranscript = (asString(data.transcript) || this.currentSpokenTranscript).trim();
      if (finalTranscript && !this.currentResponseHasToolLabel) {
        this.lastLabel = finalTranscript;
        this.deps.label(finalTranscript);
        this.deps.onAssistantReply?.(this.id, finalTranscript);
      }
      return;
    }

    if (kind === 'response.output_item.added') {
      const item = asObject(data.item);
      if (item && asString(item.type) === 'function_call') {
        const itemId = asString(item.id);
        const callId = asString(item.call_id) || itemId;
        const name = asString(item.name);
        if (itemId && callId) this.callIdByItemId.set(itemId, callId);
        if (callId && name) {
          this.callNamesByCallId.set(callId, name);
          this.activeToolCallIds.add(callId);
        }
      }
      return;
    }

    if (kind === 'response.function_call_arguments.delta') {
      const itemId = asString(data.item_id);
      const callId =
        asString(data.call_id) || (itemId ? this.callIdByItemId.get(itemId) : '') || itemId;
      const name = asString(data.name) || (callId ? this.callNamesByCallId.get(callId) : '') || '';
      const delta = asString(data.delta);
      if (callId && name && delta) {
        this.activeToolCallIds.add(callId);
        this.bridge.appendStreamingArgumentsDelta(callId, name, delta);
      }
      return;
    }

    if (kind === 'response.function_call_arguments.done') {
      const itemId = asString(data.item_id);
      const callId =
        asString(data.call_id)
        || (itemId ? this.callIdByItemId.get(itemId) : '')
        || itemId
        || randomUUID();
      const name = asString(data.name) || this.callNamesByCallId.get(callId) || '';
      const argsText = typeof data.arguments === 'string' ? data.arguments : undefined;
      if (name) {
        this.enqueueCompletedToolCall(callId, name, argsText);
      }
      return;
    }

    if (kind === 'response.output_item.done') {
      const item = asObject(data.item);
      if (item && asString(item.type) === 'function_call') {
        const itemId = asString(item.id);
        const callId =
          asString(item.call_id)
          || (itemId ? this.callIdByItemId.get(itemId) : '')
          || itemId
          || randomUUID();
        const name = asString(item.name) || this.callNamesByCallId.get(callId) || '';
        const argsText = typeof item.arguments === 'string' ? item.arguments : undefined;
        if (name) {
          this.enqueueCompletedToolCall(callId, name, argsText);
        }
      }
      return;
    }

    if (
      kind === 'response.audio.done'
      || kind === 'response.output_audio.done'
      || kind === 'response.done'
    ) {
      if (kind === 'response.done') {
        this.submitted = false;
        if (!this.microphone && !this.changingMicrophone && this.pendingToolCount === 0) {
          this.stopVideoSubscription();
        }
      }
      this.assistantSpeaking = false;
      this.publishTelemetry();
      return;
    }

    if (kind === 'error') {
      const errObj = asObject(data.error);
      const message = asString(errObj?.message) || asString(data.message) || 'Qwen-Omni error';
      this.deps.trace('remote-error', { message: message.slice(0, 160) });
      this.terminate(true);
      return;
    }

    if (kind === 'closed') {
      const failed = asString(data.reason) === 'error';
      this.terminate(failed);
    }
  }

  private enqueueCompletedToolCall(
    callId: string,
    name: string,
    rawArgs: string | undefined,
  ): void {
    if (this.completedCallIds.has(callId) || this.abort.signal.aborted) {
      return;
    }
    this.completedCallIds.add(callId);
    this.activeToolCallIds.add(callId);
    this.pendingToolCount += 1;
    this.publishTelemetry();

    this.toolExecutionChain = this.toolExecutionChain
      .then(async () => {
        if (this.abort.signal.aborted || !this.activeToolCallIds.has(callId)) {
          return;
        }
        const receipt = await this.bridge.executeToolCall({
          id: callId,
          name,
          args: rawArgs,
        });
        if (this.abort.signal.aborted || !this.engineSessionId) {
          return;
        }
        this.activeToolCallIds.delete(callId);
        const triggerResponse = this.pendingToolCount <= 1 && receipt.commandType !== 'computer.hangup';
        const envelope = formatQwenFunctionCallOutputs([receipt], { triggerResponse });
        await this.deps.requestEngine('session/realtimeUpdate', {
          sessionId: this.engineSessionId,
          requestId: this.requestId,
          session: envelope as unknown as Record<string, unknown>,
        });
      })
      .catch(error => {
        if (!this.abort.signal.aborted) {
          this.deps.trace('tool-call-failed', {
            callId,
            name,
            message: String(error).slice(0, 160),
          });
        }
      })
      .finally(() => {
        this.activeToolCallIds.delete(callId);
        this.pendingToolCount = Math.max(0, this.pendingToolCount - 1);
        this.publishTelemetry();
      });
  }

  interrupt(sendEngineInterrupt: boolean): void {
    this.assistantSpeaking = false;
    this.submitted = false;
    if (this.peerActivated) {
      this.peer.send({ action: 'silence', value: true });
    }
    if (this.activeToolCallIds.size > 0) {
      const ids = [...this.activeToolCallIds];
      this.activeToolCallIds.clear();
      this.bridge.cancelToolCalls(ids);
    }
    this.commands.interruptPendingForNewInput();
    this.deps.onInterrupted?.(this.id);
    this.publishTelemetry();
    if (sendEngineInterrupt && this.engineSessionId && !this.abort.signal.aborted) {
      void this.deps
        .requestEngine('session/realtimeInterrupt', {
          sessionId: this.engineSessionId,
          requestId: this.requestId,
        })
        .catch(() => {});
    }
  }

  close(): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    const engineId = this.engineSessionId;
    const reqId = this.requestId;
    this.stopVideoSubscription();
    this.activeToolCallIds.clear();
    this.bridge.close();
    this.commands.close();
    this.review.close();
    this.peer.close();
    if (engineId) {
      void this.deps
        .requestEngine('session/realtimeStop', {
          sessionId: engineId,
          requestId: reqId,
        })
        .catch(() => {});
    }
  }
}

export class ScreenQwenOmni implements ScreenRealtimeSession {
  readonly protocol = 'qwen-omni-realtime' as const;
  private call?: QwenOmniCall;
  private reservedSessionId?: string;
  private reservedContextRevision?: number;
  private generation = 0;
  private wantsMicrophone = false;
  private submission = 0;
  speaker = true;
  voiceSpeed = 1.0;

  constructor(private readonly deps: ScreenQwenOmniDependencies) {}

  get busy(): boolean {
    return Boolean(this.call);
  }

  get active(): boolean {
    return Boolean(this.call?.activation);
  }

  reserve(sessionId: string): void {
    try {
      assertValidQwenOmniRoute(this.deps.resolveRoute());
    } catch {
      return;
    }
    if (this.call && this.call.id !== sessionId) {
      this.stop();
    }
    this.reservedSessionId = sessionId;
    this.reservedContextRevision = this.deps.contextRevision?.(sessionId) ?? 0;
  }

  hasValidReservation(sessionId?: string): boolean {
    if (this.call && !this.call.abort.signal.aborted) {
      return !sessionId || this.call.id === sessionId;
    }
    if (!this.reservedSessionId) return false;
    if (sessionId && this.reservedSessionId !== sessionId) return false;
    try {
      assertValidQwenOmniRoute(this.deps.resolveRoute());
    } catch {
      return false;
    }
    return !isScreenContextRevisionStale(
      this.reservedSessionId,
      this.reservedContextRevision ?? 0,
      this.deps.contextRevision,
    );
  }

  canConfirm(sessionId: string): boolean {
    return Boolean(
      this.call
      && this.call.id === sessionId
      && this.call.microphone
      && this.call.review.available,
    );
  }

  setSpeaker(value: boolean): void {
    this.speaker = value;
    if (this.call?.peerActivated) {
      this.call.peer.send({ action: 'silence', value: !value });
      this.call.publishTelemetry();
    }
  }

  setVoiceSpeed(speed: number): void {
    this.voiceSpeed = normalizeCompanionVoiceSpeed(speed);
  }

  noteAnnotationDismissed(id?: string): void {
    this.call?.commands.noteAnnotationDismissed(id);
  }

  noteAnnotationWindowChanged(id?: string): void {
    this.call?.commands.noteAnnotationWindowChanged(id);
  }

  updateContext(sessionId?: string): void {
    if (this.call && !this.call.abort.signal.aborted) {
      if (sessionId && this.call.id !== sessionId) return;
      void this.call.pushUpdatedInstructions();
      return;
    }
    if (
      this.reservedSessionId
      && (!sessionId || this.reservedSessionId === sessionId)
      && isScreenContextRevisionStale(
        this.reservedSessionId,
        this.reservedContextRevision ?? 0,
        this.deps.contextRevision,
      )
    ) {
      this.reservedSessionId = undefined;
      this.reservedContextRevision = undefined;
    }
  }

  async activate(sessionId: string): Promise<QwenOmniCall> {
    const validRoute = assertValidQwenOmniRoute(this.deps.resolveRoute());
    if (this.call && (this.call.id !== sessionId || this.call.abort.signal.aborted)) {
      this.stop();
    }
    const call =
      this.call
      ?? new QwenOmniCall(
        sessionId,
        validRoute,
        this.deps,
        () => this.speaker,
        failed => {
          if (this.call === call) {
            this.stop(failed);
          }
        },
      );
    this.call = call;
    this.reservedSessionId = sessionId;
    this.reservedContextRevision = call.contextRevision;

    let activation = call.activation;
    if (!activation) {
      this.deps.telemetry({ phase: 'connecting', muted: !this.wantsMicrophone });
      activation = call.connect().then(() => call);
      call.activation = activation;
    }
    try {
      const connected = await activation;
      connected.abort.signal.throwIfAborted();
      return connected;
    } catch (error) {
      if (this.call === call && call.activation === activation) {
        this.stop(true);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async submit(
    sessionId: string,
    text: string,
    signal: AbortSignal,
    _submissionId: string = randomUUID(),
  ): Promise<void> {
    signal.throwIfAborted();
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_INPUT_UTF8_BYTES) {
      throw new Error('Screen input too long');
    }
    const currentSubmission = ++this.submission;
    const call = await this.activate(sessionId);
    if (currentSubmission !== this.submission) {
      throw new Error('Screen input superseded');
    }
    try {
      await call.submitText(text, signal);
    } catch (error) {
      if (this.call === call) {
        this.stop(!signal.aborted);
      }
      throw error instanceof Error ? error : new Error('Screen input unavailable');
    }
  }

  interrupt(): void {
    this.call?.interrupt(true);
  }

  async command(sessionId: string, command: ScreenRealtimeVoiceCommand): Promise<void> {
    if (command.action === 'stop') {
      this.stopActive();
      return;
    }
    if (command.action === 'interrupt') {
      this.interrupt();
      return;
    }
    if (command.action === 'prewarm') {
      const call = await this.activate(sessionId);
      if (command.primeFrame && this.deps.current()) {
        await call.ensureFirstAudioPrimed();
        call.startVideoSubscription();
      }
      return;
    }

    const enable =
      command.action === 'toggleMute'
        ? !this.wantsMicrophone
        : command.action !== 'pttEnd' && command.muted !== true;
    if (enable === this.wantsMicrophone && Boolean(this.call?.microphone) === enable) {
      return;
    }
    this.wantsMicrophone = enable;
    const generation = ++this.generation;
    if (this.call?.changingMicrophone) {
      this.stop();
      return;
    }
    if (!enable && !this.call?.microphone) {
      return;
    }

    const cmdStart = performance.now();
    const call = await this.activate(sessionId);
    if (generation !== this.generation || call !== this.call) return;

    try {
      call.changingMicrophone = true;
      if (enable) {
        const granted = await this.deps.microphone();
        if (generation !== this.generation || call !== this.call) return;
        if (!granted) {
          this.wantsMicrophone = false;
          this.deps.trace('microphone-unavailable');
          call.publishTelemetry();
          this.deps.microphoneUnavailable?.();
          return;
        }
        await call.ensurePeerActivated(false);
        if (generation !== this.generation || call !== this.call || !this.deps.current()) return;
        call.microphone = true;
        call.micActivity.resetVoiceTurn();
        call.commands.beginInput();
        call.startVideoSubscription();
        if (this.deps.refreshVideo) {
          void this.deps.refreshVideo(sessionId).catch(() => {});
        }
        void call.review.probe();
      } else {
        call.microphone = false;
        if (call.peerActivated) {
          call.peer.send({ action: 'mute', muted: true });
        }
        call.review.close();
        if (!call.submitted) {
          call.stopVideoSubscription();
        }
      }
      this.deps.trace('microphone', {
        enabled: enable,
        ...(enable ? { openMicMs: Math.round(performance.now() - cmdStart) } : {}),
      });
      call.publishTelemetry();
    } catch {
      if (this.call === call) {
        this.stop(true);
      }
    } finally {
      call.changingMicrophone = false;
    }
  }

  disconnect(failed = false): void {
    this.stop(failed);
  }

  stopActive(): void {
    if (this.active || this.busy) {
      this.stop(false);
    }
  }

  stop(failed = false): void {
    ++this.generation;
    this.wantsMicrophone = false;
    const call = this.call;
    this.call = undefined;
    if (!failed && call) {
      this.reservedSessionId = call.id;
      this.reservedContextRevision = call.contextRevision;
    }
    const wasActive = Boolean(call?.activation);
    call?.close();
    if (call) {
      this.deps.telemetry({ phase: failed ? 'error' : 'inactive', muted: true, activity: 'idle' });
      this.deps.onCallEnded?.(call.id, failed, wasActive);
    }
  }

  observeEngine(event: ClientEvent): void {
    const call = this.call;
    if (!call) return;
    if (event.type === 'streamClosed') {
      this.stop(true);
      return;
    }
    if (event.type !== 'productEvent' || event.method !== 'session/realtimeEvent') {
      return;
    }
    const params = asObject(event.params);
    if (!params) return;
    if (
      params.sessionId !== call.engineSessionId
      || params.requestId !== call.requestId
    ) {
      return;
    }
    const inner = asObject(params.event);
    if (inner) {
      call.handleRealtimeEvent(inner);
    }
  }
}
