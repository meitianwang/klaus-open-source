import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../ipc/contract';
import { VoicePeer } from './native-companion-voice';
import type { ScreenRealtimeTier0Route } from '../pets/realtime-source';
import {
  isScreenContextRevisionStale,
  normalizeCompanionVoiceSpeed,
  schedulePostActionFrameRefresh,
  ScreenMicrophoneActivityTracker,
  type ScreenRealtimeCommonDependencies,
  type ScreenRealtimeSession,
  type ScreenRealtimeVoiceCommand,
  type ScreenVideoFramePacket,
} from './screen-realtime-session';
import {
  createScreenCommandsWithToolBridge,
  formatGeminiLiveScreenFunctionDeclarations,
  formatGeminiToolResponse,
  type GeminiLiveFunctionDeclaration,
  type GeminiLiveToolResponseEnvelope,
  type ScreenFrameDimensions,
  type ScreenToolBridge,
  type ScreenToolResultReceipt,
} from './screen-tool-bridge';
import type { VoiceReview } from './screen-voice-review';

export type { ScreenVideoFramePacket };

export const DEFAULT_GEMINI_DEVELOPER_LIVE_MODEL = 'gemini-4-live';
export const FALLBACK_GEMINI_LIVE_MODEL = 'gemini-3.8-live';
export const VERTEX_GEMINI_LIVE_MODEL = 'gemini-3.8-live';

const RESERVATION_TTL_MS = 55_000;
const MAX_SUBMIT_TEXT_BYTES = 8_192;

export interface GeminiLiveSetupEnvelope {
  systemInstruction: string;
  tools: Array<{ functionDeclarations: GeminiLiveFunctionDeclaration[] }>;
  model: string;
  fallbackModel?: string;
  voice?: string;
}

export interface ScreenGeminiLiveStartRequest {
  sessionId: string;
  requestId: string;
  route: ScreenRealtimeTier0Route;
  model: string;
  fallbackModel?: string;
  voice?: string;
  reasoningEffort?: 'low' | 'medium' | 'xhigh';
  setup: GeminiLiveSetupEnvelope;
}

export interface ScreenGeminiLiveTransportConnection {
  readonly requestId: string;
  readonly callId?: string;
  appendAudio(audioBase64: string): Promise<void>;
  appendVideo(frame: ScreenVideoFramePacket): Promise<void>;
  appendText(input: {
    text: string;
    imageBase64?: string;
    imageMimeType?: string;
  }): Promise<void>;
  sendToolResponse(envelope: GeminiLiveToolResponseEnvelope): Promise<void>;
  interrupt(): Promise<void>;
  stop(): Promise<void>;
}

export interface EngineRealtimeEventEnvelope {
  type: string;
  method?: string;
  reason?: string;
  params?: unknown;
}

export interface ScreenGeminiLiveTransport {
  prewarm?(route: ScreenRealtimeTier0Route): Promise<void>;
  observeEngine?(event: EngineRealtimeEventEnvelope): void;
  start(
    request: ScreenGeminiLiveStartRequest,
    onEvent: (event: Row) => void,
    signal: AbortSignal,
  ): Promise<ScreenGeminiLiveTransportConnection>;
}

export interface ScreenGeminiLiveDependencies extends ScreenRealtimeCommonDependencies {
  resolveRoute(): ScreenRealtimeTier0Route;
  buildScreenContext(sessionId: string): string;
  reasoningEffort?(): 'low' | 'medium' | 'xhigh';
  voice?(): string | undefined;
  transport: ScreenGeminiLiveTransport;
  subscribeFrames(
    sessionId: string,
    send: (frame: ScreenVideoFramePacket) => Promise<boolean>,
  ): () => void;
}

const GEMINI_SCREEN_TOOL_GUIDANCE = [
  'Screen tool contract:',
  '- All screen coordinates (x, y, to_x, to_y, points) use normalized integers in [0, 1000] across the current captured frame (0,0 = top-left, 1000,1000 = bottom-right).',
  '- Prefer screen_annotate (ink / label / clear) when highlighting or pointing out UI elements; use screen_pointer, screen_keyboard, and screen_session (open_app / focus_app) only when the user asks you to operate the screen.',
  '- Call screen_confirm only before irreversible payments, credential deletion, or destructive data wipes.',
].join('\n');

export function hasLocalVertexAdcOrOAuth(
  row?: Record<string, unknown>,
  options?: {
    env?: NodeJS.ProcessEnv;
    fileExists?: (path: string) => boolean;
    platform?: NodeJS.Platform;
    homeDir?: string;
  },
): boolean {
  if (row?.hasVertexOAuthOrAdc === true || row?.authScheme === 'bearer') {
    return true;
  }
  const env = options?.env ?? process.env;
  if (
    (typeof env.VERTEX_ACCESS_TOKEN === 'string' && env.VERTEX_ACCESS_TOKEN.trim().length > 0)
    || (typeof env.GOOGLE_CLOUD_ACCESS_TOKEN === 'string'
      && env.GOOGLE_CLOUD_ACCESS_TOKEN.trim().length > 0)
  ) {
    return true;
  }
  const checkExists = options?.fileExists ?? existsSync;
  const explicitAdc =
    typeof env.GOOGLE_APPLICATION_CREDENTIALS === 'string'
      ? env.GOOGLE_APPLICATION_CREDENTIALS.trim()
      : '';
  if (explicitAdc) {
    try {
      if (checkExists(explicitAdc)) return true;
    } catch {
      // Ignore inaccessible path probes.
    }
  }
  const platform = options?.platform ?? process.platform;
  const defaultAdc =
    platform === 'win32'
      ? env.APPDATA
        ? join(env.APPDATA, 'gcloud', 'application_default_credentials.json')
        : ''
      : join(
          options?.homeDir ?? homedir(),
          '.config',
          'gcloud',
          'application_default_credentials.json',
        );
  if (!defaultAdc) return false;
  try {
    return checkExists(defaultAdc);
  } catch {
    return false;
  }
}

function isModelFallbackEligibleError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  if (!msg) return false;
  if (
    (msg.includes('api key not valid')
      || msg.includes('api_key_invalid')
      || msg.includes('unauthenticated')
      || msg.includes('401'))
    && !msg.includes('model')
  ) {
    return false;
  }
  return (
    msg.includes('not found')
    || msg.includes('not supported')
    || msg.includes('unsupported')
    || msg.includes('unavailable')
    || msg.includes('invalid model')
    || msg.includes('404')
    || msg.includes('400')
    || msg.includes('gemini-4-live')
    || msg.includes('setup rejected')
    || msg.includes('setup closed')
  );
}

function selectGeminiModelsForRoute(route: ScreenRealtimeTier0Route): {
  primaryModel: string;
  fallbackModel?: string;
} {
  if (route.variant === 'vertex-ai') {
    return { primaryModel: VERTEX_GEMINI_LIVE_MODEL };
  }
  const primaryModel = route.recommendedModel?.trim() || DEFAULT_GEMINI_DEVELOPER_LIVE_MODEL;
  return {
    primaryModel,
    ...(primaryModel === DEFAULT_GEMINI_DEVELOPER_LIVE_MODEL
      ? { fallbackModel: FALLBACK_GEMINI_LIVE_MODEL }
      : {}),
  };
}

class GeminiLiveCall {
  readonly abort = new AbortController();
  readonly review: VoiceReview;
  readonly commands;
  readonly bridge: ScreenToolBridge;
  readonly peer: VoicePeer;
  readonly contextRevision: number;
  private readonly micActivity: ScreenMicrophoneActivityTracker;
  private connection?: ScreenGeminiLiveTransportConnection;
  private unsubscribeVideo?: () => void;
  private latestFrameSize: ScreenFrameDimensions = { width: 1024, height: 640 };
  private latestFrame?: ScreenVideoFramePacket;
  private turnCaption = '';
  private lastFinalLabel?: string;
  private playbackSilenced = true;
  private readonly activeToolCallIds = new Set<string>();
  private toolQueue: Promise<void> = Promise.resolve();
  private closed = false;

  activation?: Promise<GeminiLiveCall>;
  negotiatedModel?: string;
  fallbackUsed = false;
  microphone = false;
  changingMicrophone = false;
  submitted = false;

  constructor(
    readonly id: string,
    private readonly deps: ScreenGeminiLiveDependencies,
    private readonly getSpeaker: () => boolean,
    private readonly onTerminated: (failed: boolean) => void,
  ) {
    this.contextRevision = deps.contextRevision?.(id) ?? 0;
    this.review = deps.review(id);
    const { commands, bridge } = createScreenCommandsWithToolBridge(
      {
        label: (text, final) => {
          this.publishLabel(text, final);
        },
        inkText: text => {
          deps.trace('gemini-ink-reply', { textBytes: Buffer.byteLength(text, 'utf8') });
          if (text.trim()) deps.onAssistantReply?.(this.id, text);
          this.submitted = false;
          this.update();
          if (!this.microphone && !this.changingMicrophone) {
            this.endVideo();
          }
        },
        send: () => {
          // Tool receipts return over formatGeminiToolResponse + sendToolResponse.
        },
        hangup: () => this.onTerminated(false),
        execute: async (action, signal) => {
          const outcome = await deps.execute(this.id, action, signal);
          schedulePostActionFrameRefresh({
            sessionId: this.id,
            action,
            signal: this.abort.signal,
            refreshVideo: deps.refreshVideo,
            isVideoActive: () => Boolean(this.unsubscribeVideo),
            isCurrent: () => deps.current(),
          });
          return outcome;
        },
        inspect: async () => {
          if (deps.refreshVideo) {
            await deps.refreshVideo(this.id);
          }
          if (!this.unsubscribeVideo && deps.current()) {
            this.startVideo();
          }
        },
        trace: entry => {
          deps.trace('gemini-command', {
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
      onSpeechStart: () => this.commands.resetReviewGateOnUserSpeech(),
      telemetry: value => deps.telemetry(value),
      ...(deps.refreshVideo ? { refreshVideo: () => deps.refreshVideo!(this.id) } : {}),
      onRefreshFailed: () => deps.trace('gemini-voice-refresh-failed'),
      onFallbackWatchVideo: () => this.startVideo(),
    });

    this.peer = new VoicePeer(
      { openChannel: deps.openChannel },
      row => this.receivePeerRow(row),
      error => {
        if (this.closed || this.abort.signal.aborted) return;
        deps.trace('gemini-peer-failed', {
          messageBytes: Buffer.byteLength(error.message, 'utf8'),
        });
        this.onTerminated(true);
      },
    );
  }

  private publishLabel(text: string, final: boolean): void {
    if (final && !this.microphone && this.lastFinalLabel === text) return;
    if (final && this.microphone && this.lastFinalLabel === text && !this.submitted) {
      this.deps.label('');
    }
    this.lastFinalLabel = final ? text : undefined;
    this.deps.label(text);
    if (final) {
      if (text.trim()) this.deps.onAssistantReply?.(this.id, text);
      this.submitted = false;
      this.update();
      if (!this.microphone && !this.changingMicrophone) {
        this.endVideo();
      }
    }
  }

  async connect(): Promise<void> {
    const t0 = performance.now();
    const route = this.deps.resolveRoute();
    if (!route.active || route.protocol !== 'gemini-live') {
      throw new Error(
        `Gemini Live route inactive (${route.fallbackReason ?? 'unsupported-route'})`,
      );
    }

    await this.peer.request(
      {
        action: 'activate',
        socket: true,
        muted: true,
        speakerMuted: !this.getSpeaker(),
      },
      'active',
    );
    this.playbackSilenced = !this.getSpeaker();
    this.abort.signal.throwIfAborted();

    const screenContext = this.deps.buildScreenContext(this.id);
    const systemInstruction = [screenContext.trim(), GEMINI_SCREEN_TOOL_GUIDANCE]
      .filter(Boolean)
      .join('\n\n');
    const functionDeclarations = formatGeminiLiveScreenFunctionDeclarations();
    const { primaryModel, fallbackModel } = selectGeminiModelsForRoute(route);
    const voice = this.deps.voice?.();
    const reasoningEffort = this.deps.reasoningEffort?.();

    const attemptStart = async (
      model: string,
      candidateFallback?: string,
    ): Promise<ScreenGeminiLiveTransportConnection> => {
      const requestId = randomUUID();
      const setup: GeminiLiveSetupEnvelope = {
        systemInstruction,
        tools: [{ functionDeclarations }],
        model,
        ...(candidateFallback ? { fallbackModel: candidateFallback } : {}),
        ...(voice ? { voice } : {}),
      };
      return this.deps.transport.start(
        {
          sessionId: this.id,
          requestId,
          route,
          model,
          ...(candidateFallback ? { fallbackModel: candidateFallback } : {}),
          ...(voice ? { voice } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          setup,
        },
        event => this.receiveEngineEvent(event),
        this.abort.signal,
      );
    };

    try {
      this.connection = await attemptStart(primaryModel, fallbackModel);
      if (!this.negotiatedModel) this.negotiatedModel = primaryModel;
    } catch (error) {
      if (
        !this.abort.signal.aborted
        && fallbackModel
        && fallbackModel !== primaryModel
        && isModelFallbackEligibleError(error)
      ) {
        this.deps.trace('gemini-model-fallback', {
          from: primaryModel,
          to: fallbackModel,
        });
        this.connection = await attemptStart(fallbackModel, undefined);
        this.negotiatedModel = fallbackModel;
        this.fallbackUsed = true;
      } else {
        throw error;
      }
    }

    this.abort.signal.throwIfAborted();
    this.deps.trace('gemini-connected', {
      variant: route.variant ?? 'gemini-developer-api',
      model: this.negotiatedModel ?? primaryModel,
      fallbackUsed: this.fallbackUsed,
      connectMs: Math.round(performance.now() - t0),
    });
    this.update();
  }

  startVideo(): void {
    if (this.unsubscribeVideo || this.closed || this.abort.signal.aborted) return;
    this.unsubscribeVideo = this.deps.subscribeFrames(this.id, async frame => {
      if (this.closed || this.abort.signal.aborted || !this.connection) return false;
      if (frame.width >= 1 && frame.height >= 1) {
        this.latestFrameSize = {
          width: Math.floor(frame.width),
          height: Math.floor(frame.height),
        };
      }
      this.latestFrame = frame;
      this.micActivity.noteFrameDelivered();
      try {
        await this.connection.appendVideo(frame);
        return true;
      } catch {
        return false;
      }
    });
  }

  async prepareVideo(refresh = false): Promise<void> {
    this.startVideo();
    if (refresh && this.deps.refreshVideo) {
      await this.deps.refreshVideo(this.id);
    }
  }

  endVideo(): void {
    const off = this.unsubscribeVideo;
    this.unsubscribeVideo = undefined;
    off?.();
  }

  syncSpeaker(enabled: boolean): void {
    if (this.closed || this.abort.signal.aborted) return;
    this.playbackSilenced = !enabled;
    this.peer.send({ action: 'silence', value: !enabled });
  }

  setMicrophoneMuted(muted: boolean): void {
    if (this.closed || this.abort.signal.aborted) return;
    this.peer.send({ action: 'mute', muted });
  }

  update(thinking = false): void {
    this.deps.telemetry({
      phase: 'active',
      muted: !this.microphone,
      activity: thinking ? 'thinking' : this.microphone ? 'listening' : 'idle',
    });
  }

  async submitText(text: string, _submissionId: string, signal: AbortSignal): Promise<void> {
    if (!this.connection) throw new Error('Gemini Live connection unavailable');
    signal.throwIfAborted();
    this.interruptBargeIn(false);
    await this.prepareVideo(true);
    signal.throwIfAborted();

    this.submitted = true;
    this.turnCaption = '';
    this.commands.interruptPendingForNewInput({ clearCommittedText: true });
    this.commands.beginInput();
    this.update(true);

    const freshFrame =
      this.latestFrame && Date.now() - this.latestFrame.capturedAtMs <= 2_500
        ? this.latestFrame
        : undefined;
    await this.connection.appendText({
      text,
      ...(freshFrame
        ? {
            imageBase64: freshFrame.imageBase64,
            imageMimeType: freshFrame.mimeType,
          }
        : {}),
    });
  }

  private cancelInFlightToolCalls(): void {
    if (this.activeToolCallIds.size === 0) return;
    const ids = [...this.activeToolCallIds];
    this.activeToolCallIds.clear();
    this.bridge.cancelToolCalls(ids);
  }

  interruptBargeIn(notifyRemote = true): void {
    this.turnCaption = '';
    this.playbackSilenced = true;
    this.peer.send({ action: 'silence', value: true });
    this.cancelInFlightToolCalls();
    this.commands.interruptPendingForNewInput();
    this.deps.onInterrupted?.(this.id);
    if (notifyRemote && this.connection) {
      void this.connection.interrupt().catch(() => {});
    }
    this.submitted = false;
    this.update(false);
  }

  private receivePeerRow(row: Row): void {
    if (this.closed || this.abort.signal.aborted) return;
    if (
      row.type === 'audio'
      && row.direction === 'uplink'
      && typeof row.audio === 'string'
      && row.audio.length > 0
      && this.microphone
    ) {
      const pcm = Buffer.from(row.audio, 'base64');
      this.micActivity.ingestPcm16(pcm, {
        submitted: this.submitted,
        current: this.deps.current(),
      });
      if (this.connection) {
        void this.connection.appendAudio(row.audio).catch(() => {});
      }
    }
  }

  private receiveEngineEvent(event: Row): void {
    if (this.closed || this.abort.signal.aborted) return;
    const kind = typeof event.type === 'string' ? event.type : '';
    switch (kind) {
      case 'started': {
        if (typeof event.model === 'string' && event.model.trim()) {
          this.negotiatedModel = event.model.trim();
        }
        if (event.fallbackUsed === true) {
          this.fallbackUsed = true;
        }
        break;
      }

      case 'gemini.tool_call': {
        const rawCalls = Array.isArray(event.functionCalls) ? event.functionCalls : [];
        if (rawCalls.length === 0) break;
        if (this.microphone && !this.submitted) {
          this.commands.acceptSpokenInput();
        }
        this.toolQueue = this.toolQueue
          .then(() => this.handleToolCalls(rawCalls))
          .catch(error => {
            this.deps.trace('gemini-tool-batch-error', {
              message: error instanceof Error ? error.message : String(error),
            });
          });
        break;
      }

      case 'gemini.tool_call_cancellation': {
        const ids = Array.isArray(event.ids)
          ? event.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        if (ids.length > 0) {
          for (const id of ids) this.activeToolCallIds.delete(id);
          this.bridge.cancelToolCalls(ids);
        }
        break;
      }

      case 'response.audio.delta': {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (!delta) break;
        if (this.getSpeaker() && !this.review.pending()) {
          if (this.playbackSilenced) {
            this.playbackSilenced = false;
            this.peer.send({ action: 'silence', value: false });
          }
          this.peer.send({ action: 'play', audio: delta });
          this.deps.telemetry({
            phase: 'active',
            muted: !this.microphone,
            activity: 'speaking',
          });
        }
        break;
      }

      case 'response.output_audio_transcript.delta':
      case 'response.output_text.delta': {
        const delta = typeof event.delta === 'string' ? event.delta : '';
        if (!delta) break;
        this.turnCaption += delta;
        this.publishLabel(this.turnCaption, false);
        break;
      }

      case 'gemini.turn_complete': {
        const serverTranscript =
          typeof event.transcript === 'string' && event.transcript.trim()
            ? event.transcript
            : this.turnCaption;
        this.turnCaption = '';
        if (serverTranscript.trim()) {
          this.publishLabel(serverTranscript, true);
        } else {
          this.submitted = false;
          this.update(false);
          if (!this.microphone && !this.changingMicrophone) {
            this.endVideo();
          }
        }
        break;
      }

      case 'interrupted': {
        this.turnCaption = '';
        this.playbackSilenced = true;
        this.peer.send({ action: 'silence', value: true });
        this.cancelInFlightToolCalls();
        this.commands.interruptPendingForNewInput();
        this.deps.onInterrupted?.(this.id);
        this.submitted = false;
        this.update(false);
        break;
      }

      case 'error': {
        const errObj =
          event.error && typeof event.error === 'object'
            ? (event.error as Row)
            : undefined;
        this.deps.trace('gemini-session-error', {
          message: typeof errObj?.message === 'string' ? errObj.message : 'session_error',
        });
        this.onTerminated(true);
        break;
      }

      case 'session.closed': {
        const code = typeof event.code === 'number' ? event.code : 1000;
        const abnormal = code !== 1000 && code !== 1001;
        this.onTerminated(abnormal);
        break;
      }

      default:
        break;
    }
  }

  private async handleToolCalls(rawCalls: unknown[]): Promise<void> {
    if (this.closed || this.abort.signal.aborted || !this.connection) return;
    const receipts: ScreenToolResultReceipt[] = [];
    for (const raw of rawCalls) {
      if (this.closed || this.abort.signal.aborted) return;
      if (!raw || typeof raw !== 'object') continue;
      const call = raw as Row;
      const id =
        typeof call.id === 'string' && call.id.trim()
          ? call.id.trim()
          : `gemini_call_${randomUUID()}`;
      const name = typeof call.name === 'string' ? call.name.trim() : '';
      if (!name) continue;
      const args =
        call.args && typeof call.args === 'object' && !Array.isArray(call.args)
          ? (call.args as Record<string, unknown>)
          : {};
      this.activeToolCallIds.add(id);
      const receipt = await this.bridge.executeToolCall({
        id,
        name,
        args,
      });
      this.activeToolCallIds.delete(id);
      receipts.push(receipt);
    }
    if (receipts.length > 0 && !this.closed && !this.abort.signal.aborted && this.connection) {
      const responseEnvelope = formatGeminiToolResponse(receipts);
      await this.connection.sendToolResponse(responseEnvelope);
    }
  }

  noteAnnotationDismissed(requestId?: string): void {
    this.commands.noteAnnotationDismissed(requestId);
  }

  noteAnnotationWindowChanged(requestId?: string): void {
    this.commands.noteAnnotationWindowChanged(requestId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.turnCaption = '';
    this.lastFinalLabel = undefined;
    this.endVideo();
    this.activeToolCallIds.clear();
    this.bridge.close();
    this.commands.close();
    this.review.close();
    this.peer.close();
    const conn = this.connection;
    this.connection = undefined;
    if (conn) {
      void conn.stop().catch(() => {});
    }
  }
}

export class ScreenGeminiLive implements ScreenRealtimeSession {
  readonly protocol = 'gemini-live' as const;
  private call?: GeminiLiveCall;
  private reservation?: {
    id: string;
    contextRevision: number;
    expiresAtEpochMs: number;
    timer?: NodeJS.Timeout;
  };
  private generation = 0;
  private wantsMicrophone = false;
  private submission = 0;
  speaker = false;
  voiceSpeed = 1.0;

  constructor(private readonly deps: ScreenGeminiLiveDependencies) {}

  get busy(): boolean {
    return Boolean(this.call);
  }

  get active(): boolean {
    return Boolean(this.call?.activation);
  }

  get currentModel(): string | undefined {
    return this.call?.negotiatedModel;
  }

  get usedModelFallback(): boolean {
    return this.call?.fallbackUsed === true;
  }

  canConfirm(id: string): boolean {
    return (
      this.call?.id === id
      && this.call.microphone
      && this.call.review.available
    );
  }

  hasValidReservation(id?: string): boolean {
    if (this.call && !this.call.abort.signal.aborted) {
      if (id && this.call.id !== id) return false;
      return true;
    }
    if (!this.reservation) return false;
    if (id && this.reservation.id !== id) return false;
    if (Date.now() >= this.reservation.expiresAtEpochMs) return false;
    return !isScreenContextRevisionStale(
      this.reservation.id,
      this.reservation.contextRevision,
      this.deps.contextRevision,
    );
  }

  private clearReservation(): void {
    if (!this.reservation) return;
    clearTimeout(this.reservation.timer);
    this.reservation = undefined;
  }

  reserve(id: string): void {
    if (this.call) {
      if (this.call.id !== id && !this.call.activation) {
        this.stop();
      } else {
        return;
      }
    }
    if (this.hasValidReservation(id)) return;
    this.clearReservation();

    const route = this.deps.resolveRoute();
    if (!route.active || route.protocol !== 'gemini-live') return;

    const timer = setTimeout(() => {
      if (this.reservation?.id === id) {
        this.clearReservation();
      }
    }, RESERVATION_TTL_MS);
    timer.unref?.();

    this.reservation = {
      id,
      contextRevision: this.deps.contextRevision?.(id) ?? 0,
      expiresAtEpochMs: Date.now() + RESERVATION_TTL_MS,
      timer,
    };

    if (this.deps.transport.prewarm) {
      void this.deps.transport.prewarm(route).catch(() => {});
    }
  }

  updateContext(id?: string): void {
    if (this.reservation && (!id || this.reservation.id === id)) {
      if (
        isScreenContextRevisionStale(
          this.reservation.id,
          this.reservation.contextRevision,
          this.deps.contextRevision,
        )
      ) {
        this.deps.trace('gemini-reservation-context-invalidated');
        this.clearReservation();
      }
    }
    if (
      this.call
      && !this.call.activation
      && (!id || this.call.id === id)
      && isScreenContextRevisionStale(
        this.call.id,
        this.call.contextRevision,
        this.deps.contextRevision,
      )
    ) {
      this.stop();
    }
  }

  setSpeaker(value: boolean): void {
    this.speaker = value;
    this.call?.syncSpeaker(value);
  }

  setVoiceSpeed(speed: number): void {
    this.voiceSpeed = normalizeCompanionVoiceSpeed(speed);
  }

  async activate(id: string): Promise<GeminiLiveCall> {
    if (this.call && this.call.id !== id) {
      this.stop();
    }
    this.clearReservation();

    const call =
      this.call
      ?? (this.call = new GeminiLiveCall(
        id,
        this.deps,
        () => this.speaker,
        failed => {
          if (this.call === call) {
            this.stop(failed && Boolean(call.activation));
          }
        },
      ));

    let activation = call.activation;
    if (!activation) {
      this.deps.telemetry({ phase: 'connecting', muted: true });
      activation = call.connect().then(() => call);
      call.activation = activation;
    }

    try {
      const connected = await activation;
      connected.abort.signal.throwIfAborted();
      return connected;
    } catch {
      if (this.call === call && call.activation === activation) {
        this.stop(true);
      }
      throw new Error('Screen connection unavailable');
    }
  }

  async submit(
    id: string,
    text: string,
    signal: AbortSignal,
    submissionId: string = randomUUID(),
  ): Promise<void> {
    signal.throwIfAborted();
    if (Buffer.byteLength(text, 'utf8') > MAX_SUBMIT_TEXT_BYTES) {
      throw new Error('Screen input too long');
    }
    const submission = ++this.submission;
    const call = await this.activate(id);
    if (submission !== this.submission) {
      throw new Error('Screen input superseded');
    }
    try {
      await call.submitText(text, submissionId, signal);
    } catch {
      if (this.call === call) this.stop(!signal.aborted);
      throw new Error('Screen input unavailable');
    }
  }

  interrupt(): void {
    this.call?.interruptBargeIn(true);
  }

  async command(id: string, command: ScreenRealtimeVoiceCommand): Promise<void> {
    if (command.action === 'stop') {
      this.stopActive();
      return;
    }
    if (command.action === 'interrupt') {
      this.interrupt();
      return;
    }
    if (command.action === 'prewarm') {
      const call = await this.activate(id);
      if (command.primeFrame && this.deps.current()) {
        await call.prepareVideo(true);
      }
      return;
    }

    const enable =
      command.action === 'toggleMute'
        ? !this.wantsMicrophone
        : command.action !== 'pttEnd' && command.muted !== true;
    if (enable === this.wantsMicrophone) return;
    this.wantsMicrophone = enable;
    const generation = ++this.generation;

    if (this.call?.changingMicrophone) {
      this.stop();
      return;
    }
    if (!enable && !this.call?.microphone) return;

    const cmdStart = performance.now();
    const call = await this.activate(id);
    if (generation !== this.generation || call.microphone === enable) return;

    try {
      call.changingMicrophone = true;
      if (enable) {
        const granted = await this.deps.microphone();
        if (generation !== this.generation) return;
        if (!granted) {
          this.wantsMicrophone = false;
          this.deps.trace('gemini-microphone-unavailable');
          call.update(call.submitted);
          this.deps.microphoneUnavailable?.();
          return;
        }
        await call.prepareVideo(true);
      }
      if (generation !== this.generation || this.call !== call || !this.deps.current()) return;

      call.setMicrophoneMuted(!enable);
      call.microphone = enable;
      this.deps.trace('gemini-microphone', {
        enabled: enable,
        ...(enable ? { openMicMs: Math.round(performance.now() - cmdStart) } : {}),
      });
      if (enable) {
        void call.review.probe();
      } else {
        call.review.close();
        if (!call.submitted) call.endVideo();
      }
      call.update();
    } catch {
      if (this.call === call) this.stop(true);
    } finally {
      call.changingMicrophone = false;
    }
  }

  stopActive(): void {
    if (this.active) {
      this.stop();
    }
  }

  disconnect(failed = false): void {
    this.stop(failed);
  }

  stop(failed = false): void {
    ++this.generation;
    this.wantsMicrophone = false;
    this.clearReservation();
    const call = this.call;
    this.call = undefined;
    const wasActive = Boolean(call?.activation);
    call?.close();
    if (wasActive) {
      this.deps.telemetry({
        phase: failed ? 'error' : 'inactive',
        muted: true,
        activity: 'idle',
      });
    }
    if (call?.id) {
      this.deps.onCallEnded?.(call.id, failed, wasActive);
    }
  }

  noteAnnotationDismissed(id?: string): void {
    this.call?.noteAnnotationDismissed(id);
  }

  noteAnnotationWindowChanged(id?: string): void {
    this.call?.noteAnnotationWindowChanged(id);
  }

  observeEngine(event: EngineRealtimeEventEnvelope): void {
    this.deps.transport.observeEngine?.(event);
  }
}

export interface EngineRpcClientLike {
  requestWithTimeout(
    method: string,
    params: Json,
    timeoutMs: number,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface EngineGeminiLiveTransportDeps {
  followHistory(sessionId: string): Promise<unknown>;
  resolveEngineSessionId(sessionId: string): string | undefined;
  isCompanionSession(sessionId: string): boolean;
  client(): Promise<EngineRpcClientLike>;
}

type Row = Record<string, unknown>;

function routeAuthParams(route: ScreenRealtimeTier0Route): {
  authMode?: string;
  modelProviderId?: string;
} {
  if (route.modelProviderId) {
    return { modelProviderId: route.modelProviderId };
  }
  return {
    authMode: route.source && route.source !== 'custom' ? route.source : 'gemini',
  };
}

function asRow(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

export function createEngineGeminiLiveTransport(
  deps: EngineGeminiLiveTransportDeps,
): ScreenGeminiLiveTransport {
  const listeners = new Map<
    string,
    {
      engineSessionId: string;
      requestId: string;
      onEvent: (event: Row) => void;
    }
  >();

  return {
    async prewarm(route: ScreenRealtimeTier0Route): Promise<void> {
      if (!route.active || route.protocol !== 'gemini-live') return;
      const client = await deps.client();
      await client.requestWithTimeout(
        'session/realtimePrewarm',
        {
          protocol: 'gemini-live',
          ...routeAuthParams(route),
        },
        10_000,
      );
    },

    observeEngine(event: EngineRealtimeEventEnvelope): void {
      if (listeners.size === 0) return;
      if (event.type === 'streamClosed') {
        const snapshot = [...listeners.values()];
        listeners.clear();
        for (const entry of snapshot) {
          entry.onEvent({
            type: 'error',
            error: {
              message: event.reason || 'The conversation engine disconnected',
            },
          });
        }
        return;
      }
      if (event.type !== 'productEvent' || event.method !== 'session/realtimeEvent') {
        return;
      }
      const envelope = asRow(event.params);
      if (!envelope) return;
      const engineSessionId =
        typeof envelope.sessionId === 'string' ? envelope.sessionId : '';
      const requestId =
        typeof envelope.requestId === 'string' ? envelope.requestId : '';
      if (!engineSessionId || !requestId) return;
      const entry = listeners.get(`${engineSessionId}:${requestId}`);
      if (!entry) return;
      const payload = asRow(envelope.event);
      if (payload) {
        entry.onEvent(payload);
      }
    },

    async start(
      request: ScreenGeminiLiveStartRequest,
      onEvent: (event: Row) => void,
      signal: AbortSignal,
    ): Promise<ScreenGeminiLiveTransportConnection> {
      await deps.followHistory(request.sessionId);
      const engineId = deps.resolveEngineSessionId(request.sessionId);
      if (!engineId || !deps.isCompanionSession(request.sessionId)) {
        throw new Error('Screen session unavailable');
      }
      const client = await deps.client();
      signal.throwIfAborted();

      const key = `${engineId}:${request.requestId}`;
      listeners.set(key, {
        engineSessionId: engineId,
        requestId: request.requestId,
        onEvent,
      });

      let callId: string | undefined;
      try {
        const answer = asRow(
          await client.requestWithTimeout(
            'session/realtimeStart',
            {
              protocol: 'gemini-live',
              ...routeAuthParams(request.route),
              requestId: request.requestId,
              sessionId: engineId,
              ...(request.voice ? { voice: request.voice } : {}),
              ...(request.reasoningEffort
                ? { reasoningEffort: request.reasoningEffort }
                : {}),
              instructions: JSON.stringify({
                klausGeminiLiveSetup: request.setup,
              }),
            },
            35_000,
            { signal },
          ),
        );
        if (answer?.protocol !== 'gemini-live') {
          throw new Error('Gemini Live transport unavailable');
        }
        callId = typeof answer.callId === 'string' ? answer.callId : undefined;
      } catch (error) {
        listeners.delete(key);
        throw error;
      }

      let stopped = false;
      return {
        requestId: request.requestId,
        ...(callId ? { callId } : {}),
        async appendAudio(audioBase64: string): Promise<void> {
          if (stopped) return;
          await client.requestWithTimeout(
            'session/realtimeAppendAudio',
            {
              sessionId: engineId,
              requestId: request.requestId,
              audio: audioBase64,
            },
            5_000,
          );
        },
        async appendVideo(frame: ScreenVideoFramePacket): Promise<void> {
          if (stopped) return;
          await client.requestWithTimeout(
            'session/realtimeAppendVideo',
            {
              sessionId: engineId,
              requestId: request.requestId,
              streamId: frame.streamId,
              seq: frame.seq,
              width: frame.width,
              height: frame.height,
              capturedAtMs: frame.capturedAtMs,
              mimeType: frame.mimeType,
              imageBase64: frame.imageBase64,
              keyframe: frame.keyframe,
            },
            5_000,
          );
        },
        async appendText(input: {
          text: string;
          imageBase64?: string;
          imageMimeType?: string;
        }): Promise<void> {
          if (stopped) return;
          await client.requestWithTimeout(
            'session/realtimeAppendText',
            {
              sessionId: engineId,
              requestId: request.requestId,
              text: input.text,
              ...(input.imageBase64 ? { imageBase64: input.imageBase64 } : {}),
              ...(input.imageMimeType ? { imageMimeType: input.imageMimeType } : {}),
            },
            10_000,
          );
        },
        async sendToolResponse(envelope: GeminiLiveToolResponseEnvelope): Promise<void> {
          if (stopped) return;
          await client.requestWithTimeout(
            'session/realtimeUpdate',
            {
              sessionId: engineId,
              requestId: request.requestId,
              session: envelope as unknown as Json,
            },
            10_000,
          );
        },
        async interrupt(): Promise<void> {
          if (stopped) return;
          await client.requestWithTimeout(
            'session/realtimeInterrupt',
            {
              sessionId: engineId,
              requestId: request.requestId,
            },
            5_000,
          );
        },
        async stop(): Promise<void> {
          if (stopped) return;
          stopped = true;
          listeners.delete(key);
          await client
            .requestWithTimeout(
              'session/realtimeStop',
              {
                sessionId: engineId,
                requestId: request.requestId,
              },
              5_000,
            )
            .catch(() => {});
        },
      };
    },
  };
}
