// Headless Screen Companion voice host running inside the existing main window renderer.
//
// Preserves full Tier-1 WebRTC/WebSocket realtime voice (PetRealtimeClient) and Tier-2
// dictation fallback (DictationPipeline) for the native macOS floating companion capsule
// without spawning an auxiliary Electron BrowserWindow or extra renderer process.
// Prewarming prepares a local offer only. Audio capture starts exclusively on a voice request.

import type {
  PetLiveVoiceState,
  PetRealtimeAnswer,
  PetRealtimeAudioFrame,
  PetRealtimeControl,
  PetRealtimeOffer,
  PetVoiceEvent,
} from '../../../contracts/desktop-pet-voice';
import { PetRealtimeClient, type RealtimeVoiceOptions, type RealtimeConnectTimings } from '../pets/realtime-client';
import { extract12BandLogSpectrum } from '../quick-input-helpers';
import { DictationPipeline, type PipelineTransport } from './voice-pipeline';

export type CompanionVoiceCommand = {
  action: 'prewarm' | 'start' | 'stop' | 'toggleMute' | 'setMuted' | 'pttStart' | 'pttEnd' | 'doubleTap' | 'interrupt';
  muted?: boolean;
  sessionId?: string;
  autoVoice?: boolean;
  reserveAfterStop?: boolean;
};

export type CompanionVoiceTelemetry = {
  connectTimings?: RealtimeConnectTimings;
  phase: 'inactive' | 'connecting' | 'active' | 'dictating' | 'error';
  muted: boolean;
  activity?: 'idle' | 'listening' | 'speaking';
  audioLevel?: number;
  bars?: number[];
  transcript?: string;
  dictationText?: string;
  error?: string;
};

export interface ScreenCompanionVoiceBridge {
  realtimeAvailability(): Promise<{ available: boolean; reason?: string }>;
  realtimeState(): Promise<PetLiveVoiceState>;
  negotiateRealtime(payload: PetRealtimeOffer): Promise<PetRealtimeAnswer>;
  endRealtime(payload: { requestId: string; generation?: number }): Promise<PetLiveVoiceState>;
  realtimeControl(payload: PetRealtimeControl): Promise<PetLiveVoiceState>;
  realtimeAudio?(payload: PetRealtimeAudioFrame): Promise<unknown>;
  appendReviewAudio?(payload: {
    sessionId?: string;
    pcm16Base64: string;
    sampleRate: number;
    channels: number;
    direction?: 'uplink' | 'downlink';
  }): Promise<unknown>;
  sendTelemetry(payload: CompanionVoiceTelemetry): Promise<unknown>;
  onRealtimeEvent(cb: (event: PetVoiceEvent) => void): () => void;
  onRealtimeSessionUpdate(cb: (payload: { session?: Record<string, unknown> } | Record<string, unknown>) => void): () => void;
  onCommand(cb: (command: CompanionVoiceCommand) => void): () => void;
}

export interface ScreenCompanionDictationBridge {
  config(operationId?: string): Promise<{ source?: string; enabled?: boolean }>;
  micPermission?(operationId?: string): Promise<{ granted?: boolean; status?: string }>;
  transcribe: PipelineTransport['transcribe'];
  cancel?(operationId: string): Promise<unknown>;
}

export interface ScreenCompanionVoiceHostDeps {
  bridge: ScreenCompanionVoiceBridge;
  dictation?: ScreenCompanionDictationBridge;
  createRealtimeClient?: (options: RealtimeVoiceOptions) => Pick<
    PetRealtimeClient,
    'start' | 'stop' | 'microphone' | 'interrupt' | 'dispose' | 'applyState' | 'audio' | 'speechStarted' | 'sendSessionUpdate' | 'snapshot' | 'reservePeer'
  >;
  createDictationPipeline?: (options: ConstructorParameters<typeof DictationPipeline>[0]) => Pick<
    DictationPipeline,
    'start' | 'stop' | 'cancel'
  >;
  requestMediaStream?: () => Promise<MediaStream>;
  now?: () => number;
  telemetryIntervalMs?: number;
}

const DEFAULT_TELEMETRY_INTERVAL_MS = 65;

export class ScreenCompanionVoiceHost {
  private readonly deps: ScreenCompanionVoiceHostDeps;
  private realtimeClient: ReturnType<NonNullable<ScreenCompanionVoiceHostDeps['createRealtimeClient']>> | null = null;
  private realtimeState: PetLiveVoiceState = {
    generation: 0,
    available: false,
    phase: 'inactive',
    activity: 'inactive',
    microphoneMuted: false,
    speakerMuted: false,
    transcript: [],
  };
  private activeSessionId: string | undefined;
  private dictationActive = false;
  private dictationPipeline: Pick<DictationPipeline, 'start' | 'stop' | 'cancel'> | null = null;
  private dictationStream: MediaStream | null = null;
  private dictationOperationId: string | null = null;
  private pttUnmutedRealtime = false;
  private pttStartedDictation = false;
  private reserveTimer?: ReturnType<typeof setTimeout>;
  private voiceRevision = 0;
  private speechSince?: number;
  private lastLevelAt = 0;
  private pendingSpeechUntil = 0;
  private lastAudioLevel = 0;
  private lastBars12: number[] = Array(12).fill(0);
  private lastNoiseFloor = 12;
  private lastLevelSentAt = 0;
  private disposed = false;
  private readonly unsubs: Array<() => void> = [];

  constructor(deps: ScreenCompanionVoiceHostDeps) {
    this.deps = deps;
    this.unsubs.push(
      deps.bridge.onRealtimeEvent(event => this.handleRealtimeEvent(event)),
      deps.bridge.onRealtimeSessionUpdate(payload => this.handleSessionUpdate(payload)),
      deps.bridge.onCommand(command => {
        void this.handleCommand(command);
      }),
    );
  }

  snapshot(): {
    phase: CompanionVoiceTelemetry['phase'];
    muted: boolean;
    activity: 'idle' | 'listening' | 'speaking';
    realtimePhase: PetLiveVoiceState['phase'];
    dictationActive: boolean;
  } {
    const phase: CompanionVoiceTelemetry['phase'] = this.dictationActive
      ? 'dictating'
      : this.realtimeState.phase === 'active'
        ? 'active'
        : this.realtimeState.phase === 'connecting'
          ? 'connecting'
          : 'inactive';
    const activity: 'idle' | 'listening' | 'speaking' = this.dictationActive
      ? 'listening'
      : this.realtimeState.activity === 'speaking'
        ? 'speaking'
        : this.realtimeState.phase === 'active' && !this.realtimeState.microphoneMuted
          ? 'listening'
          : 'idle';
    return {
      phase,
      muted: this.realtimeState.phase === 'active' || this.realtimeState.phase === 'connecting'
        ? Boolean(this.realtimeState.microphoneMuted)
        : !this.dictationActive,
      activity,
      realtimePhase: this.realtimeState.phase,
      dictationActive: this.dictationActive,
    };
  }

  private ensureRealtimeClient() {
    if (this.realtimeClient) return this.realtimeClient;
    const factory = this.deps.createRealtimeClient ?? (opts => new PetRealtimeClient(opts));
    this.realtimeClient = factory({
      enablePeerReservation: true,
      onTimings: connectTimings => this.pushTelemetry({ force: true, connectTimings }),
      acceptBargeIn: () => {
        const now = (this.deps.now ?? Date.now)();
        if (this.speechSince !== undefined && now - this.lastLevelAt < 100 && now - this.speechSince >= 180) {
          this.speechSince = undefined;
          this.pendingSpeechUntil = 0;
          return true;
        }
        this.pendingSpeechUntil = now + 600;
        return false;
      },
      onReviewAudioChunk: chunk => {
        void this.deps.bridge.appendReviewAudio?.({
          ...chunk,
          sessionId: this.activeSessionId,
        })?.catch(() => {});
      },
      transport: {
        state: () => this.deps.bridge.realtimeState(),
        negotiate: value => this.deps.bridge.negotiateRealtime(value),
        end: value => this.deps.bridge.endRealtime(value),
        control: value => this.deps.bridge.realtimeControl(value),
        appendAudio: this.deps.bridge.realtimeAudio
          ? value => this.deps.bridge.realtimeAudio!(value)
          : undefined,
      },
      state: next => {
        this.realtimeState = next;
        if (next.phase !== 'active' || next.microphoneMuted || next.activity === 'thinking') {
          this.speechSince = undefined;
          this.pendingSpeechUntil = 0;
        }
        if (next.phase === 'inactive') {
          this.lastAudioLevel = 0;
          this.lastBars12 = Array(12).fill(0);
          this.pttUnmutedRealtime = false;
        }
        this.pushTelemetry({ force: true });
      },
      error: failure => {
        const msg = failure.message || String(failure);
        this.pushTelemetry({ force: true, error: msg });
      },
      level: value => {
        this.lastAudioLevel = Math.max(0, Math.min(1, value));
        const now = (this.deps.now ?? Date.now)();
        if (now - this.lastLevelAt > 100) this.speechSince = undefined;
        this.lastLevelAt = now;
        if (value < 0.035 || this.realtimeState.microphoneMuted) this.speechSince = undefined;
        else this.speechSince ??= now;
        if (now < this.pendingSpeechUntil && this.speechSince !== undefined && now - this.speechSince >= 180) {
          this.pendingSpeechUntil = 0;
          this.speechSince = undefined;
          void this.realtimeClient?.interrupt(true).catch(() => {});
        }
        this.pushTelemetry({ force: false });
      },
      inputBins: bins => {
        if (this.realtimeState.activity !== 'speaking') {
          const spec = extract12BandLogSpectrum(bins, {
            preset: 'balanced',
            prevBands: this.lastBars12,
            noiseFloor: this.lastNoiseFloor,
          });
          this.lastBars12 = spec.bands;
          this.lastNoiseFloor = spec.nextNoiseFloor;
          this.pushTelemetry({ force: false });
        }
      },
      outputBins: bins => {
        const spec = extract12BandLogSpectrum(bins, {
          preset: 'balanced',
          prevBands: this.lastBars12,
          noiseFloor: this.lastNoiseFloor,
        });
        this.lastBars12 = spec.bands;
        this.lastNoiseFloor = spec.nextNoiseFloor;
        this.pushTelemetry({ force: false });
      },
      onSpeechStarted: () => {
        if (this.realtimeState.activity === 'speaking' || this.realtimeClient?.snapshot().activity === 'speaking') {
          void this.realtimeClient?.interrupt().catch(() => {});
        }
      },
    });
    return this.realtimeClient;
  }

  private handleRealtimeEvent(event: PetVoiceEvent): void {
    if (this.disposed || !event || typeof event !== 'object') return;
    const client = this.realtimeClient;
    if (!client) return;
    if (event.type === 'state' && event.state) {
      client.applyState(event.state);
    } else if (event.type === 'audio' && typeof event.audio === 'string') {
      client.audio({ generation: event.generation, audio: event.audio });
    } else if (event.type === 'speech_started') {
      client.speechStarted(event.generation);
    }
  }

  private handleSessionUpdate(payload: { session?: Record<string, unknown> } | Record<string, unknown>): void {
    if (this.disposed || !payload || typeof payload !== 'object') return;
    const patch = 'session' in payload && payload.session && typeof payload.session === 'object'
      ? payload.session as Record<string, unknown>
      : payload as Record<string, unknown>;
    this.realtimeClient?.sendSessionUpdate(patch);
  }

  async handleCommand(command: CompanionVoiceCommand): Promise<void> {
    if (this.disposed || !command) return;
    clearTimeout(this.reserveTimer);
    if (command.sessionId) this.activeSessionId = command.sessionId;
    switch (command.action) {
      case 'prewarm':
        // Local SDP/ICE only. Never acquire audio tracks or start a call on show.
        if (this.realtimeState.phase === 'inactive' && !this.dictationActive) this.ensureRealtimeClient().reservePeer();
        return;
      case 'start':
      case 'doubleTap':
        await this.startVoice(command.sessionId);
        return;
      case 'stop':
        await this.stopVoice(command.reserveAfterStop === true);
        return;
      case 'toggleMute':
        await this.toggleMute(command.sessionId);
        return;
      case 'setMuted':
        await this.setMuted(Boolean(command.muted), command.sessionId);
        return;
      case 'pttStart':
        await this.startPushToTalk(command.sessionId);
        return;
      case 'pttEnd':
        await this.endPushToTalk();
        return;
      case 'interrupt':
        await this.realtimeClient?.interrupt().catch(() => {});
        return;
    }
  }

  private async startVoice(sessionId?: string): Promise<void> {
    if (this.realtimeState.phase === 'active' || this.realtimeState.phase === 'connecting') {
      if (this.realtimeState.microphoneMuted && this.realtimeClient) {
        await this.realtimeClient.microphone(false).catch(err => {
          this.pushTelemetry({ force: true, error: String(err?.message || err) });
        });
      }
      return;
    }
    if (this.dictationActive) return;

    const revision = ++this.voiceRevision;
    let tier1Available = false;
    try {
      const avail = await this.deps.bridge.realtimeAvailability();
      tier1Available = Boolean(avail?.available);
    } catch {
      tier1Available = false;
    }

    if (this.disposed || revision !== this.voiceRevision) return;
    if (tier1Available) {
      const client = this.ensureRealtimeClient();
      try {
        await client.start(sessionId ?? this.activeSessionId);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.deps.dictation) {
          this.pushTelemetry({ force: true, error: msg });
          return;
        }
        // Fall through to Tier-2 dictation if Tier-1 realtime fails.
      }
    }

    if (!this.disposed && revision === this.voiceRevision) await this.startDictation();
  }

  private async stopVoice(reserveAfterStop: boolean): Promise<void> {
    const revision = ++this.voiceRevision;
    this.pttUnmutedRealtime = false;
    this.pttStartedDictation = false;
    if (this.dictationActive) {
      await this.cancelDictation();
    }
    if (this.realtimeClient) {
      try {
        await this.realtimeClient.stop(true);
      } catch {
        // A failed sideband close is retried by the client on the next start.
      }
      if (this.disposed || revision !== this.voiceRevision) return;
      if (reserveAfterStop && this.realtimeState.transport !== 'websocket') {
        clearTimeout(this.reserveTimer);
        this.reserveTimer = setTimeout(() => {
          if (!this.disposed && revision === this.voiceRevision && !this.dictationActive && this.realtimeState.phase === 'inactive') {
            this.realtimeClient?.reservePeer();
          }
        }, 250);
      }
    }
    this.realtimeState = {
      ...this.realtimeState,
      phase: 'inactive',
      activity: 'inactive',
      microphoneMuted: false,
    };
    this.lastAudioLevel = 0;
    this.lastBars12 = Array(12).fill(0);
    this.pushTelemetry({ force: true });
  }

  private async toggleMute(sessionId?: string): Promise<void> {
    if (this.realtimeState.phase === 'active' || this.realtimeState.phase === 'connecting') {
      const client = this.realtimeClient;
      if (!client) return;
      const nextMuted = !this.realtimeState.microphoneMuted;
      try {
        await client.microphone(nextMuted);
      } catch (err) {
        this.pushTelemetry({ force: true, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    if (this.dictationActive) {
      await this.finishDictation();
      return;
    }
    await this.startVoice(sessionId);
  }

  private async setMuted(muted: boolean, sessionId?: string): Promise<void> {
    if (this.realtimeState.phase === 'active' || this.realtimeState.phase === 'connecting') {
      const client = this.realtimeClient;
      if (!client) return;
      try {
        await client.microphone(muted);
      } catch (err) {
        this.pushTelemetry({ force: true, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    if (!muted) {
      await this.startVoice(sessionId);
    } else if (this.dictationActive) {
      await this.cancelDictation();
    }
  }

  private async startPushToTalk(sessionId?: string): Promise<void> {
    if (this.realtimeState.phase === 'active') {
      if (this.realtimeState.microphoneMuted && this.realtimeClient) {
        this.pttUnmutedRealtime = true;
        await this.realtimeClient.microphone(false).catch(() => {});
      }
      return;
    }
    if (this.dictationActive) return;

    let tier1Available = false;
    try {
      const avail = await this.deps.bridge.realtimeAvailability();
      tier1Available = Boolean(avail?.available);
    } catch {
      tier1Available = false;
    }
    if (tier1Available) {
      await this.startVoice(sessionId);
      return;
    }
    this.pttStartedDictation = true;
    await this.startDictation();
  }

  private async endPushToTalk(): Promise<void> {
    if (this.pttStartedDictation) {
      this.pttStartedDictation = false;
      if (this.dictationActive) {
        await this.finishDictation();
      } else if (this.dictationOperationId !== null) {
        await this.cancelDictation();
      }
      return;
    }
    if (this.pttUnmutedRealtime && this.realtimeState.phase === 'active' && this.realtimeClient) {
      this.pttUnmutedRealtime = false;
      await this.realtimeClient.microphone(true).catch(() => {});
    }
  }

  private async startDictation(): Promise<void> {
    if (!this.deps.dictation || this.dictationActive || this.dictationOperationId !== null) return;
    const operationId = `companion-dict-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.dictationOperationId = operationId;
    const isStale = (): boolean => this.disposed || this.dictationOperationId !== operationId;
    try {
      const perm = await this.deps.dictation.micPermission?.(operationId);
      if (isStale()) return;
      if (perm && perm.granted === false) {
        this.dictationOperationId = null;
        this.pushTelemetry({ force: true, error: 'Microphone permission denied' });
        return;
      }
      const cfg = await this.deps.dictation.config(operationId).catch(() => ({ source: 'system' }));
      if (isStale()) return;
      const source = typeof cfg?.source === 'string' && cfg.source ? cfg.source : 'system';
      const stream = this.deps.requestMediaStream
        ? await this.deps.requestMediaStream()
        : await navigator.mediaDevices.getUserMedia({ audio: true });
      if (isStale()) {
        this.releaseDictationStream(stream);
        return;
      }
      this.dictationStream = stream;
      const factory = this.deps.createDictationPipeline ?? (opts => new DictationPipeline(opts));
      const pipeline = factory({
        transport: {
          transcribe: this.deps.dictation.transcribe,
          cancel: id => this.deps.dictation?.cancel?.(id) ?? Promise.resolve(null),
        },
        source: source as ConstructorParameters<typeof DictationPipeline>[0]['source'],
        operationId,
        context: '',
        livePartials: true,
        hooks: {
          partial: text => {
            if (!this.dictationActive || this.dictationOperationId !== operationId) return;
            const trimmed = (text || '').trim();
            if (trimmed) {
              this.pushTelemetry({ force: true, transcript: trimmed });
            }
          },
          final: result => {
            if (this.dictationOperationId !== operationId) return;
            const trimmed = (result?.text || '').trim();
            this.cleanupDictationLocal();
            this.pushTelemetry({
              force: true,
              ...(trimmed ? { dictationText: trimmed } : {}),
            });
          },
          empty: () => {
            if (this.dictationOperationId !== operationId) return;
            this.cleanupDictationLocal();
            this.pushTelemetry({ force: true });
          },
          error: code => {
            if (this.dictationOperationId !== operationId) return;
            this.cleanupDictationLocal();
            this.pushTelemetry({ force: true, error: String(code) });
          },
        },
      });
      this.dictationPipeline = pipeline;
      this.dictationActive = true;
      await pipeline.start(stream);
      if (isStale()) {
        await pipeline.cancel().catch(() => {});
        this.releaseDictationStream(stream);
        return;
      }
      this.pushTelemetry({ force: true });
    } catch (err) {
      if (isStale()) return;
      this.cleanupDictationLocal();
      this.pushTelemetry({ force: true, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async finishDictation(): Promise<void> {
    const pipeline = this.dictationPipeline;
    if (!pipeline || !this.dictationActive) return;
    try {
      await pipeline.stop();
    } catch (err) {
      this.cleanupDictationLocal();
      this.pushTelemetry({ force: true, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async cancelDictation(): Promise<void> {
    const pipeline = this.dictationPipeline;
    const opId = this.dictationOperationId;
    this.cleanupDictationLocal();
    if (pipeline) {
      try { await pipeline.cancel(); } catch {}
    } else if (opId) {
      try { await this.deps.dictation?.cancel?.(opId); } catch {}
    }
  }

  private cleanupDictationLocal(): void {
    this.dictationActive = false;
    this.dictationPipeline = null;
    this.dictationOperationId = null;
    if (this.dictationStream) {
      this.releaseDictationStream(this.dictationStream);
      this.dictationStream = null;
    }
  }

  private releaseDictationStream(stream: MediaStream): void {
    try {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
    } catch {}
  }

  private pushTelemetry(opts: { force: boolean; connectTimings?: RealtimeConnectTimings; transcript?: string; dictationText?: string; error?: string }): void {
    if (this.disposed) return;
    const now = (this.deps.now ?? Date.now)();
    const interval = this.deps.telemetryIntervalMs ?? DEFAULT_TELEMETRY_INTERVAL_MS;
    if (!opts.force && now - this.lastLevelSentAt < interval) return;
    this.lastLevelSentAt = now;

    const snap = this.snapshot();
    const latestTranscript = opts.transcript
      ?? [...this.realtimeState.transcript].reverse().find(item => item.text?.trim())?.text?.trim();
    const payload: CompanionVoiceTelemetry = {
      ...(opts.connectTimings ? { connectTimings: opts.connectTimings } : {}),
      phase: opts.error && snap.phase === 'inactive' ? 'error' : snap.phase,
      muted: snap.muted,
      activity: snap.activity,
      audioLevel: Number(this.lastAudioLevel.toFixed(3)),
      bars: this.lastBars12.map(v => Number(Math.max(0, Math.min(1, v)).toFixed(3))),
      ...(latestTranscript ? { transcript: latestTranscript } : {}),
      ...(opts.dictationText ? { dictationText: opts.dictationText } : {}),
      ...(opts.error ? { error: opts.error } : {}),
    };
    void this.deps.bridge.sendTelemetry(payload).catch(() => {});
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.reserveTimer);
    for (const unsub of this.unsubs.splice(0)) {
      try { unsub(); } catch {}
    }
    await this.cancelDictation();
    const client = this.realtimeClient;
    this.realtimeClient = null;
    if (client) {
      await client.dispose().catch(() => {});
    }
  }
}

export function mountScreenCompanionVoiceHost(): ScreenCompanionVoiceHost | undefined {
  const k = (window as unknown as {
    klaus?: {
      computerUse?: {
        companionRealtimeAvailability?: ScreenCompanionVoiceBridge['realtimeAvailability'];
        companionVoice?: Omit<ScreenCompanionVoiceBridge, 'realtimeAvailability'>;
      };
      voice?: {
        config?: ScreenCompanionDictationBridge['config'];
        micPermission?: ScreenCompanionDictationBridge['micPermission'];
        transcribe?: ScreenCompanionDictationBridge['transcribe'];
        sessionCancel?: ScreenCompanionDictationBridge['cancel'];
      };
    };
  }).klaus;
  const cv = k?.computerUse?.companionVoice;
  const avail = k?.computerUse?.companionRealtimeAvailability;
  if (!cv || !avail) return undefined;
  return new ScreenCompanionVoiceHost({
    bridge: {
      realtimeAvailability: avail,
      realtimeState: cv.realtimeState,
      negotiateRealtime: cv.negotiateRealtime,
      endRealtime: cv.endRealtime,
      realtimeControl: cv.realtimeControl,
      realtimeAudio: cv.realtimeAudio,
      appendReviewAudio: cv.appendReviewAudio,
      sendTelemetry: cv.sendTelemetry,
      onRealtimeEvent: cv.onRealtimeEvent as ScreenCompanionVoiceBridge['onRealtimeEvent'],
      onRealtimeSessionUpdate: cv.onRealtimeSessionUpdate as ScreenCompanionVoiceBridge['onRealtimeSessionUpdate'],
      onCommand: cv.onCommand,
    },
    dictation: k?.voice?.config && k?.voice?.transcribe
      ? {
          config: k.voice.config,
          micPermission: k.voice.micPermission,
          transcribe: k.voice.transcribe,
          cancel: k.voice.sessionCancel,
        }
      : undefined,
  });
}
