import type { PetLiveVoiceState, PetRealtimeAnswer, PetRealtimeAudioFrame, PetRealtimeControl, PetRealtimeOffer, PetRealtimeOptions, PetRealtimeProtocol, PetTranscriptSource, PetVoiceEvent, PetVoiceTranscript } from '../../contracts/desktop-pet-voice';
import type { ClientEvent } from '../engine/protocol';
import type { Json } from '../ipc/contract';
import { ChannelRegistry, IpcHandlerError } from '../ipc/registry';

export type PetRealtimeAvailability = Pick<PetRealtimeOptions, 'available' | 'reason'> & Partial<PetRealtimeOptions> & { voice?: string };
export interface RealtimeVideoFrame {
  streamId: string;
  seq: number;
  capturedAtMs: number;
  imageBase64: string;
  keyframe: boolean;
}
export interface PreparedPetRealtime {
  sessionId: string; engineId: string; modelProviderId?: string; authMode?: string;
  protocol?: PetRealtimeProtocol; transcriptSource?: PetTranscriptSource; voice?: string;
  instructions?: string;
}
export interface ActiveDelegatedVoiceTurn {
  turnId?: string;
  bidiTurnId?: string;
  utterance?: string;
  queuedAtMs?: number;
}

const DELEGATED_TURN_FALLBACK_WINDOW_MS = 2500;

/**
 * Decide whether an incoming `conversation.item.input_audio_transcription.completed`
 * event belongs to a NEW user voice turn (and should preempt stale queued desktop
 * actions) or is the late final transcription of the CURRENTLY executing delegated
 * turn (which must NOT interrupt its own `batch_actions`).
 */
export function shouldPreemptDelegatedVoiceTurn(
  active: ActiveDelegatedVoiceTurn | undefined,
  completedBidiTurnId: string | undefined,
  completedTranscript: string,
  nowMs = Date.now(),
): boolean {
  if (!active) return true;
  if (completedBidiTurnId && active.bidiTurnId) {
    return completedBidiTurnId !== active.bidiTurnId;
  }
  if (active.queuedAtMs !== undefined && nowMs - active.queuedAtMs > DELEGATED_TURN_FALLBACK_WINDOW_MS) {
    return true;
  }
  const compactNew = completedTranscript.replace(/\s+/g, '');
  const compactActive = (active.utterance ?? '').replace(/\s+/g, '');
  // Only suppress when the late final transcript equals or strictly extends (ends with)
  // the delegated fragment — never suppress short interjections like "停" or "好" whose
  // text happens to match the tail of a longer active utterance (D1-FIX-10).
  if (
    compactNew
    && compactActive
    && (compactNew === compactActive || compactNew.endsWith(compactActive))
  ) {
    return false;
  }
  return true;
}

export interface PetRealtimeDependencies {
  owns(ownerId: number): boolean;
  visible(ownerId: number): boolean;
  beforeStart?(ownerId: number): void;
  resumeOnStopFailure?: boolean;
  availability(ownerId: number, sessionId?: string): Promise<PetRealtimeAvailability>;
  prepare(ownerId: number, targetSessionId: string | undefined, signal: AbortSignal, availability: PetRealtimeAvailability): Promise<PreparedPetRealtime>;
  request(method: string, params: Record<string, Json>, signal?: AbortSignal): Promise<Json>;
  emit(ownerId: number, event: PetVoiceEvent): void;
  onEngineEvent?(event: { kind: string; sessionId?: string; turnId?: string; handoffId?: string; text?: string; payload?: Record<string, unknown> }): void;
  onInterrupt?(sessionId?: string): void;
  onMicrophoneChange?(message: 'Audio input active.' | 'Audio input inactive.'): void;
  onPhaseChange?(phase: PetLiveVoiceState['phase']): void;
  onAfterStopPrewarm?(info: { authMode?: string; modelProviderId?: string }): void;
  onAudioChunk?(chunk: { sessionId: string; pcm16Base64: string; sampleRate: number; channels: number; direction: 'uplink' | 'downlink' }): void;
  log?(message: string): void;
}
interface Call {
  ownerId: number; requestId: string; generation: number; abort: AbortController;
  connectTimings?: { sdpPostMs: number; sidebandConnectMs: number };
  offerSignature: string;
  finalTranscriptIds: Set<string>;
  tasks: Map<string, { turnId: string; owned: boolean }>;
  speechInterruptEligibleUntil?: number;
  sessionId?: string; engineId?: string; authMode?: string; modelProviderId?: string; ready: boolean; engineReady: boolean; websocket: boolean; video?: boolean; starting?: Promise<PetRealtimeAnswer>;
  engineFailure?: Error;
  engineReadyPromise: Promise<void>;
  resolveEngineReady(): void;
  rejectEngineReady(error: Error): void;
}
const AVAILABILITY_REUSE_TTL_MS = 30_000;
const ENGINE_READY_TIMEOUT_MS = 15_000;
function createEngineReadyWaiter(onError: (error: Error) => void): Pick<Call, 'engineReadyPromise' | 'resolveEngineReady' | 'rejectEngineReady'> {
  let settled = false;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const engineReadyPromise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  // Prevent unhandled rejection when a call tears down before control('connected') awaits it.
  void engineReadyPromise.catch(() => {});
  return {
    engineReadyPromise,
    resolveEngineReady: () => { if (!settled) { settled = true; resolve(); } },
    rejectEngineReady: (error: Error) => { if (!settled) { settled = true; onError(error); reject(error); } },
  };
}
function waitForEngineReady(call: Call, timeoutMs: number): Promise<void> {
  if (call.engineReady) return Promise.resolve();
  if (call.engineFailure) return Promise.reject(call.engineFailure);
  if (call.abort.signal.aborted) {
    return Promise.reject(new IpcHandlerError('VOICE_EXPIRED', 'The realtime call changed'));
  }
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (cb: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      call.abort.signal.removeEventListener('abort', onAbort);
      cb();
    };
    const onAbort = (): void => {
      finish(() => reject(call.engineFailure ?? new IpcHandlerError('VOICE_EXPIRED', 'The realtime call changed')));
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error('The engine did not confirm the realtime task connection.')));
    }, timeoutMs);
    call.abort.signal.addEventListener('abort', onAbort, { once: true });
    void call.engineReadyPromise.then(
      () => finish(resolve),
      error => finish(() => reject(error instanceof Error ? error : new Error(failure(error)))),
    );
  });
}
const channels = ['desktop-pet:realtime-state', 'desktop-pet:negotiate-realtime', 'desktop-pet:end-realtime', 'desktop-pet:realtime-control', 'desktop-pet:realtime-audio'] as const;
const companionChannels = [
  'screen-companion:realtime-state',
  'screen-companion:negotiate-realtime',
  'screen-companion:end-realtime',
  'screen-companion:realtime-control',
  'screen-companion:realtime-audio',
] as const;
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
function failure(value: unknown): string { return value instanceof Error ? value.message : String(value); }

/** Window-owned audio lifecycle; the engine owns transport, transcripts and task delegation. */
export class DesktopPetRealtime {
  private value: PetLiveVoiceState = { transport: 'webrtc', available: false, phase: 'inactive', generation: 0, microphoneMuted: false, speakerMuted: false, activity: 'inactive', transcript: [] };
  private call: Call | undefined;
  private lastOwner: number | undefined;
  private stopping: Promise<void> | undefined;
  private availabilityRevision = 0;
  private lastAvailability: { value: PetRealtimeAvailability; sessionId?: string; fetchedAtMs: number } | undefined;
  private closed = false;
  private lastPublishedPhase: PetLiveVoiceState['phase'] = 'inactive';
  private postStopPrewarms = 0;
  constructor(private readonly deps: PetRealtimeDependencies) {}
  connectionTimingsFor(ownerId: number, requestId: string) {
    const call = this.call;
    return call && call.ownerId === ownerId && call.requestId === requestId ? call.connectTimings : undefined;
  }
  snapshot(): PetLiveVoiceState { return structuredClone(this.value); }
  reserved(): boolean { return this.value.phase !== 'inactive'; }
  activeOwnerId(): number | undefined { return this.call?.ownerId; }
  lastOwnerId(): number | undefined { return this.lastOwner; }
  postStopPrewarmCount(): number { return this.postStopPrewarms; }
  private owner(id: number, visible = true): void {
    if (this.closed || !this.deps.owns(id) || visible && !this.deps.visible(id) || this.call && this.call.ownerId !== id) throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'The caller does not own this voice session');
  }
  private current(call: Call): void {
    this.owner(call.ownerId);
    if (this.call !== call || call.abort.signal.aborted) throw new IpcHandlerError('VOICE_EXPIRED', 'The realtime call changed');
  }
  private publish(): void {
    if (this.value.phase !== this.lastPublishedPhase) {
      this.lastPublishedPhase = this.value.phase;
      try { this.deps.onPhaseChange?.(this.value.phase); } catch { /* ignore observer failures */ }
    }
    if (this.lastOwner !== undefined && this.deps.owns(this.lastOwner)) this.deps.emit(this.lastOwner, { type: 'state', generation: this.value.generation, state: this.snapshot() });
  }
  private applyAvailability(value: PetRealtimeAvailability): void {
    this.value.available = value.available; this.value.unavailableReason = value.reason;
    this.value.sourceId = value.sourceId; this.value.protocol = value.protocol;
    this.value.transport = value.protocol === 'qoder' || value.protocol === 'multimodal' ? 'websocket' : 'webrtc';
    this.value.transcriptSource = value.transcriptSource; this.value.voices = value.voices;
    this.value.defaultVoice = value.defaultVoice; this.value.voice = value.voice;
    this.value.targetSessionId = value.targetSessionId;
  }
  async state(ownerId: number, sessionId?: string): Promise<PetLiveVoiceState> {
    this.owner(ownerId, false);
    this.lastOwner = ownerId;
    if (!this.call) {
      const revision = ++this.availabilityRevision;
      const availability = await this.deps.availability(ownerId, sessionId); this.owner(ownerId, false);
      if (!this.call && revision === this.availabilityRevision) {
        this.applyAvailability(availability);
        this.lastAvailability = { value: availability, sessionId, fetchedAtMs: Date.now() };
      }
    }
    return this.snapshot();
  }
  async refreshAvailability(): Promise<void> {
    this.lastAvailability = undefined;
    if (this.lastOwner === undefined || !this.deps.owns(this.lastOwner) || this.closed) return;
    await this.state(this.lastOwner); this.publish();
  }
  negotiate(ownerId: number, offer: PetRealtimeOffer): Promise<PetRealtimeAnswer> {
    this.owner(ownerId);
    if (!offer || !/^[\w-]{1,128}$/u.test(offer.requestId) || offer.offerSdp !== undefined && (typeof offer.offerSdp !== 'string' || offer.offerSdp.length > 128 * 1024 || !offer.offerSdp.startsWith('v=0')) || offer.targetSessionId !== undefined && (typeof offer.targetSessionId !== 'string' || !offer.targetSessionId || offer.targetSessionId.length > 512) || typeof offer.microphoneMuted !== 'boolean' || typeof offer.speakerMuted !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'Invalid realtime offer');
    if (this.call) {
      if (this.call.requestId === offer.requestId && this.call.offerSignature === JSON.stringify(offer) && this.call.starting) return this.call.starting;
      throw new IpcHandlerError('VOICE_BUSY', 'A realtime call is already active');
    }
    this.deps.beforeStart?.(ownerId);
    let call!: Call;
    call = { ownerId, requestId: offer.requestId, offerSignature: JSON.stringify(offer), generation: this.value.generation + 1, abort: new AbortController(), finalTranscriptIds: new Set(), tasks: new Map(), ready: false, engineReady: false, websocket: false, ...createEngineReadyWaiter(error => { call.engineFailure = error; }) };
    this.call = call; this.lastOwner = ownerId; this.availabilityRevision++;
    this.value = { ...this.value, transport: this.value.transport ?? 'webrtc', generation: call.generation, phase: 'connecting', microphoneMuted: offer.microphoneMuted, speakerMuted: offer.speakerMuted, activity: 'inactive', canInterrupt: false, transcript: [] }; delete this.value.error; this.publish();
    const starting = this.begin(call, offer); call.starting = starting; return starting;
  }
  private reusableAvailability(targetSessionId: string | undefined): PetRealtimeAvailability | undefined {
    const cached = this.lastAvailability;
    if (!cached || !cached.value.available) return undefined;
    if (Date.now() - cached.fetchedAtMs > AVAILABILITY_REUSE_TTL_MS) return undefined;
    const matchesTarget = cached.sessionId === targetSessionId
      || (targetSessionId !== undefined && cached.value.targetSessionId === targetSessionId);
    return matchesTarget ? cached.value : undefined;
  }
  private async begin(call: Call, offer: PetRealtimeOffer): Promise<PetRealtimeAnswer> {
    try {
      await this.stopping; this.current(call);
      const cached = this.reusableAvailability(offer.targetSessionId);
      const availability = cached ?? await this.deps.availability(call.ownerId, offer.targetSessionId); this.current(call);
      if (!cached) {
        this.lastAvailability = { value: availability, sessionId: offer.targetSessionId, fetchedAtMs: Date.now() };
      }
      this.applyAvailability(availability);
      if (!availability.available) { this.value.available = false; this.value.unavailableReason = availability.reason; throw new IpcHandlerError('REALTIME_UNAVAILABLE', availability.reason || 'The configured source does not support realtime voice'); }
      const prepared = await this.deps.prepare(call.ownerId, offer.targetSessionId, call.abort.signal, availability); this.current(call);
      call.sessionId = prepared.sessionId; call.engineId = prepared.engineId; call.authMode = prepared.authMode; call.modelProviderId = prepared.modelProviderId; this.value.sessionId = call.sessionId;
      const websocket = this.value.transport === 'websocket';
      call.websocket = websocket; this.value.transport = websocket ? 'websocket' : 'webrtc';
      if (!websocket && !offer.offerSdp) throw new IpcHandlerError('BAD_REQUEST', 'The selected realtime source requires a WebRTC offer');
      const result = object(await this.deps.request('session/realtimeStart', { sessionId: call.engineId, requestId: call.requestId, ...(websocket ? {} : { offerSdp: offer.offerSdp! }), flushTranscriptTailOnSessionEnd: true, ...(prepared.modelProviderId ? { modelProviderId: prepared.modelProviderId } : {}), ...(prepared.authMode ? { authMode: prepared.authMode } : {}), ...(prepared.protocol ? { protocol: prepared.protocol } : {}), ...(prepared.voice ? { voice: prepared.voice } : {}), ...(prepared.instructions ? { instructions: prepared.instructions } : {}) }, call.abort.signal));
      if (this.call !== call || call.abort.signal.aborted) {
        await this.deps.request('session/realtimeStop', { sessionId: call.engineId, requestId: call.requestId }).catch(error => this.deps.log?.(failure(error)));
        throw new IpcHandlerError('VOICE_EXPIRED', 'The realtime call was cancelled during negotiation');
      }
      this.current(call);
      if (!text(result.callId) || !websocket && !text(result.answerSdp).startsWith('v=0')) throw new Error('The engine returned an invalid realtime answer');
      this.value.protocol = ['v1', 'frameless', 'public', 'qoder', 'multimodal'].includes(text(result.protocol)) ? result.protocol as PetRealtimeProtocol : prepared.protocol ?? availability.protocol ?? 'public';
      this.value.transcriptSource = ['engine', 'peer'].includes(text(result.transcriptSource)) ? result.transcriptSource as PetTranscriptSource : prepared.transcriptSource ?? availability.transcriptSource ?? 'peer';
      call.ready = true; this.value.available = true; delete this.value.unavailableReason; this.publish();
      return { requestId: call.requestId, sessionId: call.sessionId!, ...(websocket ? {} : { answerSdp: text(result.answerSdp) }), generation: call.generation, protocol: this.value.protocol, transcriptSource: this.value.transcriptSource };
    } catch (error) {
      this.lastAvailability = undefined;
      if (this.call === call) { this.value.error = failure(error); await this.stopInternal(call); }
      throw error;
    }
  }
  private active(ownerId: number, requestId: string, generation: number): Call {
    this.owner(ownerId);
    const call = this.call;
    if (!call || call.requestId !== requestId || call.generation !== generation || !call.ready) throw new IpcHandlerError('VOICE_EXPIRED', 'The realtime call generation changed');
    return call;
  }
  async control(ownerId: number, value: PetRealtimeControl): Promise<PetLiveVoiceState> {
    const call = this.active(ownerId, value.requestId, value.generation);
    if (value.action === 'connected') {
      try {
        if (!call.engineReady) {
          await waitForEngineReady(call, ENGINE_READY_TIMEOUT_MS);
        }
        this.current(call); this.value.phase = 'active'; this.value.activity = call.tasks.size ? 'thinking' : this.value.microphoneMuted ? 'muted' : 'listening';
      } catch (error) { if (this.call === call) { this.value.error = failure(error); await this.stopInternal(call); } throw error; }
    }
    else if (value.action === 'microphone' || value.action === 'speaker') {
      if (typeof value.muted !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'A mute state is required');
      if (value.action === 'microphone') {
        const changed = this.value.microphoneMuted !== value.muted;
        this.value.microphoneMuted = value.muted;
        this.value.activity = call.tasks.size ? 'thinking' : value.muted ? 'muted' : 'listening';
        if (changed) this.deps.onMicrophoneChange?.(value.muted ? 'Audio input inactive.' : 'Audio input active.');
      }
      else this.value.speakerMuted = value.muted;
    } else if (value.action === 'interrupt') {
      this.deps.onInterrupt?.(call.sessionId);
      const hasOwnedTask = [...call.tasks.values()].some(task => task.owned);
      const recentlySpeaking = call.speechInterruptEligibleUntil !== undefined && Date.now() <= call.speechInterruptEligibleUntil;
      const canInterruptSpeech = (this.value.activity === 'speaking' || recentlySpeaking) && call.tasks.size === 0;
      if (this.value.protocol !== 'public' && !call.websocket && !hasOwnedTask && !canInterruptSpeech) {
        throw new IpcHandlerError('VOICE_TASK_UNAVAILABLE', 'No task owned by this voice call is available to stop');
      }
      call.speechInterruptEligibleUntil = undefined;
      await this.deps.request('session/realtimeInterrupt', { sessionId: call.engineId!, requestId: call.requestId }); this.current(call);
      if (canInterruptSpeech) {
        this.value.activity = this.value.microphoneMuted ? 'muted' : 'listening';
      }
    } else throw new IpcHandlerError('BAD_REQUEST', 'Unknown realtime control');
    this.publish(); return this.snapshot();
  }
  /** One encoded microphone frame from the window on an engine-mediated call. */
  async audio(ownerId: number, value: PetRealtimeAudioFrame): Promise<null> {
    const call = this.active(ownerId, value.requestId, value.generation);
    if (!call.websocket) throw new IpcHandlerError('BAD_REQUEST', 'The realtime transport does not accept window audio');
    if (typeof value.audio !== 'string' || !value.audio || value.audio.length > 256 * 1024) throw new IpcHandlerError('BAD_REQUEST', 'Invalid realtime audio frame');
    if (call.sessionId) {
      try {
        this.deps.onAudioChunk?.({ sessionId: call.sessionId, pcm16Base64: value.audio, sampleRate: 16000, channels: 1, direction: 'uplink' });
      } catch { /* ignore observer errors */ }
    }
    await this.deps.request('session/realtimeAppendAudio', { sessionId: call.engineId!, requestId: call.requestId, audioBase64: value.audio });
    return null;
  }
  acceptsVideo(sessionId: string): boolean {
    const call = this.call;
    return !!call?.video && call.sessionId === sessionId && this.value.phase === 'active'
      && !call.abort.signal.aborted && this.deps.owns(call.ownerId) && this.deps.visible(call.ownerId);
  }
  async appendVideo(sessionId: string, frame: RealtimeVideoFrame): Promise<void> {
    const call = this.call;
    if (!call?.engineId || !this.acceptsVideo(sessionId)) return;
    await this.deps.request('session/realtimeAppendVideo', {
      ...frame, sessionId: call.engineId, requestId: call.requestId,
    }, call.abort.signal);
  }
  /** Push live session instructions or voice speed updates mid-call without reconnecting. */
  async updateSession(sessionPatch: Record<string, unknown>): Promise<boolean> {
    const call = this.call;
    if (!call || !call.ready || !call.engineId) return false;
    try {
      if (call.websocket) {
        await this.deps.request('session/realtimeUpdate', {
          sessionId: call.engineId,
          requestId: call.requestId,
          session: sessionPatch as Record<string, string | number | boolean | null>,
        });
      }
      return true;
    } catch {
      return false;
    }
  }
  /** Cancels any in-flight streaming companion DSL actions on the engine side (e.g. Esc / preempt / disconnect). */
  async cancelCompanionDsl(_reason = 'emergency_stop'): Promise<boolean> {
    const call = this.call;
    if (!call || !call.engineId) return false;
    try {
      await this.deps.request('session/realtimeInterrupt', {
        sessionId: call.engineId,
        requestId: call.requestId,
      });
      return true;
    } catch {
      return false;
    }
  }
  private transcript(item: PetVoiceTranscript): boolean {
    const index = this.value.transcript.findIndex(previous => previous.id === item.id);
    if (index < 0 && this.call?.finalTranscriptIds.has(item.id)) return false;
    if (index >= 0 && this.value.transcript[index]!.final && !item.final) return false;
    if (index >= 0 && JSON.stringify(this.value.transcript[index]) === JSON.stringify(item)) return false;
    if (index < 0) this.value.transcript.push(item); else this.value.transcript[index] = item;
    if (item.final) this.call?.finalTranscriptIds.add(item.id);
    if (this.value.transcript.length > 300) this.value.transcript.splice(0, this.value.transcript.length - 300);
    return true;
  }
  observeEngine(event: ClientEvent): void {
    const call = this.call;
    if (!call) return;
    if (event.type === 'streamClosed') {
      const message = 'The conversation engine disconnected';
      this.value.error = message;
      call.rejectEngineReady(new Error(message));
      void this.stopInternal(call).catch(error => this.deps.log?.(failure(error)));
      return;
    }
    if (event.type !== 'productEvent' || event.method !== 'session/realtimeEvent') return;
    const envelope = object(event.params);
    if (envelope.sessionId !== call.engineId || envelope.requestId !== call.requestId) return;
    this.receive(call, object(envelope.event));
  }
  observePeer(ownerId: number, requestId: string, data: Record<string, unknown>): void {
    const call = this.call;
    if (!call || call.ownerId !== ownerId || call.requestId !== requestId || call.abort.signal.aborted
      || this.value.transcriptSource !== 'peer' || call.websocket) return;
    // Only media and transcript events may originate from the remote data channel.
    if (!/^(?:input_audio_buffer\.speech_(?:started|stopped)|response\.(?:created|done|(?:audio|output_audio|audio_transcript|output_audio_transcript|text|output_text)\.(?:delta|done))|conversation\.item\.input_audio_transcription\.(?:delta|completed))$/.test(text(data.type))) return;
    this.receive(call, data, true);
  }
  private receive(call: Call, data: Record<string, unknown>, peer = false): void {
    const kind = text(data.type), item = object(data.item), previousActivity = this.value.activity, previousCanInterrupt = this.value.canInterrupt;
    if (kind === 'started') {
      const timings = object(data.connectTimings);
      if (typeof timings.sdpPostMs === 'number' && typeof timings.sidebandConnectMs === 'number') {
        call.connectTimings = { sdpPostMs: timings.sdpPostMs, sidebandConnectMs: timings.sidebandConnectMs };
      }
      call.video = this.value.protocol === 'multimodal' && call.websocket && data.videoCodec === 'jpeg-splice-v1';
      call.engineReady = true;
      call.resolveEngineReady();
      return;
    }
    if (kind) {
      const eventText = text(data.transcript) || text(data.text) || undefined;
      try {
        this.deps.onEngineEvent?.({
          kind,
          sessionId: call.sessionId,
          turnId: text(data.turnId) || undefined,
          handoffId: text(data.handoffId) || undefined,
          ...(eventText ? { text: eventText } : {}),
          payload: data,
        });
      } catch { /* ignore observer failures */ }
    }
    let changed = false;
    if (kind === 'input_audio_buffer.speech_started') {
      if (previousActivity === 'speaking' && call.tasks.size === 0) {
        call.speechInterruptEligibleUntil = Date.now() + 2500;
      }
      this.value.activity = 'listening';
      this.deps.emit(call.ownerId, { type: 'speech_started', generation: call.generation });
    }
    else if (kind === 'input_audio_buffer.speech_stopped') this.value.activity = 'recognizing';
    else if (kind === 'response.created') { call.speechInterruptEligibleUntil = undefined; this.value.activity = 'thinking'; }
    else if (['response.audio.delta', 'response.output_audio.delta', 'conversation.output_audio.delta', 'output_audio.delta'].includes(kind)) { call.speechInterruptEligibleUntil = undefined; this.value.activity = 'speaking'; }
    else if (kind === 'response.done' || kind === 'response.audio.done' || kind === 'response.output_audio.done') {
      call.speechInterruptEligibleUntil = undefined;
      this.value.activity = call.tasks.size ? 'thinking' : this.value.microphoneMuted ? 'muted' : 'listening';
    }
    if (call.websocket && !this.value.speakerMuted && (kind === 'response.audio.delta' || kind === 'response.output_audio.delta')) {
      const audio = text(data.delta);
      if (audio) {
        if (call.sessionId) {
          try {
            this.deps.onAudioChunk?.({ sessionId: call.sessionId, pcm16Base64: audio, sampleRate: 24000, channels: 1, direction: 'downlink' });
          } catch { /* ignore observer errors */ }
        }
        this.deps.emit(call.ownerId, { type: 'audio', generation: call.generation, audio, ...(text(data.response_id) ? { responseId: text(data.response_id) } : {}) });
      }
    }
    if (kind === 'task.queued' || kind === 'task.started') {
      const handoffId = text(data.handoffId), turnId = text(data.turnId);
      if (handoffId && turnId) { call.tasks.set(handoffId, { turnId, owned: data.owned === true }); this.value.activity = 'thinking'; }
    } else if (kind === 'task.superseded') {
      const handoffId = text(data.handoffId), turnId = text(data.turnId);
      if (handoffId && call.tasks.get(handoffId)?.turnId === turnId) {
        call.tasks.delete(handoffId);
        this.value.activity = call.tasks.size ? 'thinking' : this.value.microphoneMuted ? 'muted' : 'listening';
      }
    } else if (kind === 'task.event') {
      const handoffId = text(data.handoffId), turnId = text(data.turnId), task = object(data.event);
      if (handoffId && call.tasks.get(handoffId)?.turnId === turnId && (task.result !== undefined || task.error !== undefined)) {
        call.tasks.delete(handoffId);
        this.value.activity = call.tasks.size ? 'thinking' : this.value.microphoneMuted ? 'muted' : 'listening';
      }
    }
    this.value.canInterrupt = [...call.tasks.values()].some(task => task.owned);
    if (call.tasks.size && ['input_audio_buffer.speech_started', 'input_audio_buffer.speech_stopped'].includes(kind)) this.value.activity = 'thinking';
    const userFinal = kind === 'conversation.item.input_audio_transcription.completed';
    const assistantFinal = ['response.audio_transcript.done', 'response.output_audio_transcript.done', 'response.text.done', 'response.output_text.done'].includes(kind);
    const userDelta = kind === 'conversation.item.input_audio_transcription.delta';
    const assistantDelta = ['response.audio_transcript.delta', 'response.output_audio_transcript.delta', 'response.text.delta', 'response.output_text.delta'].includes(kind);
    if (assistantDelta && !call.tasks.size) {
      call.speechInterruptEligibleUntil = undefined;
      this.value.activity = 'speaking';
    } else if (assistantFinal) {
      call.speechInterruptEligibleUntil = undefined;
      this.value.activity = call.tasks.size ? 'thinking' : this.value.microphoneMuted ? 'muted' : 'listening';
    } else if ((userDelta || userFinal) && this.value.activity === 'speaking' && !call.tasks.size) {
      this.value.activity = this.value.microphoneMuted ? 'muted' : 'listening';
    }
    if ((peer || this.value.transcriptSource === 'engine') && (userDelta || assistantDelta)) {
      const id = text(data.item_id) || text(item.id), delta = text(data.delta);
      const previous = this.value.transcript.find(entry => entry.id === id);
      if (id && delta && !previous?.final) changed = this.transcript({ id, role: userDelta ? 'user' : 'assistant', text: (previous?.text ?? '') + delta, final: false });
    }
    if (userFinal || assistantFinal) {
      const id = text(data.item_id) || text(item.id), content = text(data.transcript) || text(data.text);
      if (id && content) changed = this.transcript({ id, role: userFinal ? 'user' : 'assistant', text: content, final: true });
    }
    if (kind === 'error') {
      const message = text(object(data.error).message) || 'The realtime source reported an error';
      changed ||= this.value.error !== message;
      this.value.error = message;
      if (!call.engineReady) call.rejectEngineReady(new Error(message));
    }
    if (kind === 'session.closed' || kind === 'closed') {
      if (!call.engineReady) {
        call.rejectEngineReady(new Error(this.value.error || 'The realtime connection closed before it became ready'));
      }
      void this.stopInternal(call).catch(error => this.deps.log?.(failure(error)));
      return;
    }
    if (changed || previousActivity !== this.value.activity || previousCanInterrupt !== this.value.canInterrupt) this.publish();
  }
  async action(ownerId: number, action: 'stop' | 'microphone' | 'speaker', muted = false): Promise<PetLiveVoiceState> {
    this.owner(ownerId, false);
    const call = this.call; if (!call) return this.state(ownerId);
    if (action === 'stop') return this.end(ownerId, { requestId: call.requestId, generation: call.generation });
    return this.control(ownerId, { requestId: call.requestId, generation: call.generation, action, muted });
  }
  async end(ownerId: number, value: { requestId: string; generation?: number }): Promise<PetLiveVoiceState> {
    this.owner(ownerId, false);
    const call = this.call;
    if (call && (value.requestId !== call.requestId || value.generation !== undefined && value.generation !== call.generation)) throw new IpcHandlerError('VOICE_EXPIRED', 'The realtime call generation changed');
    if (call) await this.stopInternal(call, true); else await this.stopping;
    return this.snapshot();
  }
  private stopInternal(call: Call, allowResume = false, retryOwnerRelease = false): Promise<void> {
    if (this.call !== call) return this.stopping ?? Promise.resolve();
    if (this.stopping) return this.stopping;
    const previousPhase = this.value.phase, previousActivity = this.value.activity;
    const resumable = allowResume && this.deps.resumeOnStopFailure && previousPhase === 'active';
    if (!resumable) call.abort.abort();
    this.value.phase = 'stopping'; this.value.activity = 'inactive'; this.publish();
    const stopping = (async () => {
      try {
        if (call.engineId) await this.deps.request('session/realtimeStop', { sessionId: call.engineId, requestId: call.requestId });
        if (this.call === call) { call.abort.abort(); this.call = undefined; this.value.phase = 'inactive'; this.value.generation = Math.max(this.value.generation, call.generation + 1); this.publish(); }
        if (call.engineId && !this.closed) {
          this.postStopPrewarms += 1;
          try {
            this.deps.onAfterStopPrewarm?.({
              ...(call.authMode ? { authMode: call.authMode } : {}),
              ...(call.modelProviderId ? { modelProviderId: call.modelProviderId } : {}),
            });
          } catch { /* ignore prewarm observer failures */ }
        }
      } catch (error) {
        if (this.call === call) {
          if (resumable) {
            this.value.phase = previousPhase;
            this.value.activity = previousActivity;
          } else if (retryOwnerRelease && this.deps.resumeOnStopFailure && this.deps.owns(call.ownerId)) {
            // A live chat owner can retry the failed close, but never resume capture.
            // Bound the hold even if the owner disappears without another release.
            setTimeout(() => {
              if (this.call === call && !this.stopping) {
                void this.stopInternal(call).catch(error => this.deps.log?.(failure(error)));
              }
            }, 250).unref();
          } else if (!allowResume) {
            // Forced teardown (window close, owner unregister, engine crash)
            // must always release the audio lease so future calls never hit VOICE_BUSY.
            call.abort.abort();
            this.call = undefined;
            this.value.phase = 'inactive';
            this.value.activity = 'inactive';
            this.value.generation = Math.max(this.value.generation, call.generation + 1);
          }
          this.value.error = 'The realtime call did not finish closing: ' + failure(error);
          this.publish();
        }
        throw error;
      }
    })().finally(() => { if (this.stopping === stopping) this.stopping = undefined; });
    this.stopping = stopping; return stopping;
  }
  /** Append live context (or an optional pre-captured screen frame) to the active realtime call. */
  async appendContext(
    content: string,
    options?: { role?: 'system' | 'user' | 'assistant'; imageBase64?: string; imageMimeType?: string },
  ): Promise<boolean> {
    const call = this.call;
    if (!call || !call.engineId || this.value.phase !== 'active' || call.abort.signal.aborted) return false;
    const trimmed = content.trim();
    if (!trimmed) return false;
    try {
      await this.deps.request('session/realtimeAppendText', {
        sessionId: call.engineId,
        requestId: call.requestId,
        role: options?.role ?? 'system',
        text: trimmed.slice(0, 4000),
        ...(options?.imageBase64 && options?.imageMimeType
          ? { imageBase64: options.imageBase64, imageMimeType: options.imageMimeType }
          : {}),
      });
      return true;
    } catch (error) {
      this.deps.log?.(`append-context: ${failure(error)}`);
      return false;
    }
  }
  async release(ownerId: number): Promise<void> {
    const call = this.call;
    if (call?.ownerId === ownerId) await this.stopInternal(call, false, !call.abort.signal.aborted);
    else await this.stopping;
  }
  async releaseActive(): Promise<void> { const call = this.call; if (call) await this.stopInternal(call); else await this.stopping; }
  async releaseSession(sessionId: string): Promise<void> { const call = this.call; if (call?.sessionId === sessionId) await this.stopInternal(call); }
  async close(): Promise<void> { if (this.closed) return; const call = this.call; if (call) await this.stopInternal(call); else await this.stopping; this.closed = true; }
}

export function registerPetRealtimeHandlers(registry: ChannelRegistry, realtime: DesktopPetRealtime): void {
  for (const channel of channels) registry.register(channel, async context => {
    const value = object(context.args[0]);
    switch (channel) {
      case 'desktop-pet:realtime-state': return await realtime.state(context.senderId) as unknown as Json;
      case 'desktop-pet:negotiate-realtime': return await realtime.negotiate(context.senderId, value as unknown as PetRealtimeOffer) as unknown as Json;
      case 'desktop-pet:end-realtime': return await realtime.end(context.senderId, value as unknown as { requestId: string; generation?: number }) as unknown as Json;
      case 'desktop-pet:realtime-control': return await realtime.control(context.senderId, value as unknown as PetRealtimeControl) as unknown as Json;
      case 'desktop-pet:realtime-audio': return await realtime.audio(context.senderId, value as unknown as PetRealtimeAudioFrame) as unknown as Json;
    }
  }, 'desktop-pet-realtime');
}

export function registerCompanionRealtimeHandlers(registry: ChannelRegistry, realtime: DesktopPetRealtime): void {
  for (const channel of companionChannels) registry.register(channel, async context => {
    const value = object(context.args[0]);
    switch (channel) {
      case 'screen-companion:realtime-state': return await realtime.state(context.senderId) as unknown as Json;
      case 'screen-companion:negotiate-realtime': return await realtime.negotiate(context.senderId, value as unknown as PetRealtimeOffer) as unknown as Json;
      case 'screen-companion:end-realtime': return await realtime.end(context.senderId, value as unknown as { requestId: string; generation?: number }) as unknown as Json;
      case 'screen-companion:realtime-control': return await realtime.control(context.senderId, value as unknown as PetRealtimeControl) as unknown as Json;
      case 'screen-companion:realtime-audio': return await realtime.audio(context.senderId, value as unknown as PetRealtimeAudioFrame) as unknown as Json;
    }
  }, 'screen-companion-realtime');
}
