import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { PetRealtimeAnswer, PetVoiceEvent } from '../../contracts/desktop-pet-voice';
import { pcm16Wav } from '../../shared/voice-audio';
import { VOICE_AUDIO_MAX_MS } from '../../shared/voice-input';
import type { DesktopPetRealtime } from '../pets/realtime';
import type { VoiceService } from '../services/voice/service';
import type { NativeCompanionVoiceTelemetry } from './quick-input';

// WebContents IDs are positive int32s. The host lease cannot be claimed by a renderer.
export const NATIVE_VOICE_OWNER = Number.MAX_SAFE_INTEGER;
export interface VoiceCommand {
  action: 'prewarm' | 'start' | 'stop' | 'toggleMute' | 'setMuted' | 'pttStart' | 'pttEnd' | 'doubleTap' | 'interrupt';
  muted?: boolean;
  sessionId?: string;
  reserveAfterStop?: boolean;
}
interface Dependencies {
  executable: string;
  openChannel?(receive: (row: Row) => void, failed: (error: Error) => void): VoiceChannel | undefined;
  realtime: DesktopPetRealtime;
  voice: Pick<VoiceService, 'attachOwner' | 'cancel' | 'microphone' | 'config' | 'start' | 'audio' | 'stop' | 'transcribe'>;
  visible(): boolean;
  telemetry(value: NativeCompanionVoiceTelemetry): void;
  submit(text: string): void;
  review(session: string, audio: string, direction: 'uplink' | 'downlink'): void;
  timings(session: string, measurements: Record<string, unknown>, engine: {sdpPostMs: number; sidebandConnectMs: number}): void;
  log(message: string): void;
}
type Row = Record<string, unknown>;

export interface VoiceChannel { send(row: Row): void; close(): void }

export class VoicePeer {
  private readonly child?: ChildProcessWithoutNullStreams;
  private readonly channel?: VoiceChannel;
  private readonly waiting = new Map<string, (error?: Error, value?: Row) => void>();
  private closed = false;
  offer?: Promise<Row>;
  constructor(deps: Pick<Dependencies, 'openChannel'> & { executable?: string }, message: (row: Row) => void, failure: (error: Error) => void) {
    const failed = (error: Error) => {
      if (this.closed) return;
      this.close();
      failure(error);
    };
    const receive = (row: Row) => {
      if (this.closed) return;
      if (row.type === 'error') return failed(new Error(String(row.message)));
      const pending = this.waiting.get(String(row.type));
      if (pending) pending(undefined, row);
      else message(row);
    };
    this.channel = deps.openChannel?.(receive, failed);
    if (this.channel) return;
    if (!deps.executable) throw new Error('Screen capture process unavailable');
    const child = this.child = spawn(deps.executable, [], { stdio: 'pipe' });
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stderr.resume();
    child.once('exit', () => failed(new Error('Native voice peer exited')));
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.closed) return;
      try {
        receive(JSON.parse(line) as Row);
      } catch { failed(new Error('Invalid voice peer event')); }
    });
  }
  send(row: Row): void {
    if (this.closed) return;
    if (this.channel) return this.channel.send(row);
    if (!this.child) return;
    if (this.child.stdin.writableLength > 1024 * 1024) this.child.kill();
    else this.child.stdin.write(JSON.stringify(row) + '\n');
  }
  request(row: Row, type: string): Promise<Row> {
    if (this.closed) return Promise.reject(new Error('Native voice peer closed'));
    if (this.waiting.has(type)) return Promise.reject(new Error('Native voice request already pending'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.waiting.get(type)?.(new Error('Voice peer timed out: ' + type)), 15000);
      this.waiting.set(type, (error, value) => {
        clearTimeout(timer);
        this.waiting.delete(type);
        if (error) reject(error);
        else resolve(value!);
      });
      this.send(row);
    });
  }
  prepare(): Promise<Row> { return this.offer ??= this.request({ action: 'prepare' }, 'offer'); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const finish of this.waiting.values()) finish(new Error('Voice session cancelled'));
    if (this.channel) return this.channel.close();
    if (!this.child) return;
    this.child.stdin.end();
    if (this.child.exitCode === null && !this.child.signalCode) {
      const timer = setTimeout(() => this.child?.kill('SIGKILL'), 1200);
      this.child.once('close', () => clearTimeout(timer));
      timer.unref();
    }
  }
}

interface Call {
  peer: VoicePeer;
  requestId: string;
  answer?: PetRealtimeAnswer;
  socket?: boolean;
  muted: boolean;
  speaking: boolean;
  thinking?: boolean;
  ptt: boolean;
  active: boolean;
  transcript?: string;
  speechSince?: number;
  lastLevel?: number;
  pendingSpeechUntil?: number;
  network?: { packets: number; delay: number; unhealthy: number; healthy: number; slow: boolean };
  dictation?: { streaming: boolean; source: string; frames: ArrayBuffer[]; finishing?: boolean };
}

export class NativeCompanionVoice {
  private call?: Call;
  private readAloud = false;
  get speakerEnabled(): boolean { return this.readAloud; }
  setSpeakerEnabled(enabled: boolean): void {
    this.readAloud = enabled;
    const call = this.call;
    if (!call?.answer || call.dictation) return;
    call.peer.send({ action: 'silence', value: !enabled });
    void this.deps.realtime.control(this.id, {
      requestId: call.requestId, generation: call.answer.generation, action: 'speaker', muted: !enabled,
    }).catch(error => this.deps.log(String(error)));
  }
  canConfirm(sessionId: string): boolean {
    const call = this.call;
    return Boolean(call?.active && !call.muted && call.answer?.sessionId === sessionId);
  }
  private warm?: VoicePeer;
  private expiration?: NodeJS.Timeout;
  private closing?: Promise<void>;
  private revision = 0;
  private readonly id = NATIVE_VOICE_OWNER;
  constructor(private readonly deps: Dependencies) {
    deps.voice.attachOwner(this.id);
  }
  busy(): boolean { return !!this.call || !!this.closing; }
  hasActiveRealtimeCall(): boolean { return Boolean(this.call && !this.call.dictation); }
  async reconnectForVoicePreferenceChange(fallbackSessionId?: string): Promise<boolean> {
    const call = this.call;
    if (!call || call.dictation) {
      if (this.warm) {
        clearTimeout(this.expiration);
        this.warm.close();
        this.warm = undefined;
      }
      return false;
    }
    const wasMuted = call.muted;
    const wasPtt = call.ptt;
    const targetSessionId = call.answer?.sessionId ?? fallbackSessionId;
    await this.stop(false);
    if (this.call || !this.deps.visible()) return false;
    clearTimeout(this.expiration);
    const next: Call = {
      peer: this.createPeer(),
      requestId: randomUUID(),
      muted: wasMuted,
      ptt: wasPtt,
      speaking: false,
      active: false,
    };
    this.warm = undefined;
    this.call = next;
    this.deps.telemetry({ phase: 'connecting', muted: wasMuted });
    void this.start(next, targetSessionId).catch(error => this.fail(next.peer, error));
    return true;
  }
  private createPeer(): VoicePeer {
    const peer = new VoicePeer(this.deps, row => {
      const call = this.call;
      if (call?.peer === peer) this.message(call, row);
    }, error => this.fail(peer, error));
    return peer;
  }
  private fail(peer: VoicePeer, error: unknown): void {
    if (this.warm === peer) {
      this.warm = undefined;
      peer.close();
      this.deps.log('Voice prewarm failed: ' + String(error));
    } else if (this.call?.peer === peer) {
      void this.stop();
      this.deps.telemetry({ phase: 'error', muted: true, error: String(error) });
    }
  }
  private reserve(): void {
    if (this.call || this.warm || !this.deps.visible()) return;
    const peer = this.warm = this.createPeer();
    void peer.prepare().catch(error => this.fail(peer, error));
    clearTimeout(this.expiration);
    this.expiration = setTimeout(() => {
      if (this.warm === peer) { this.warm = undefined; peer.close(); }
    }, 30000);
    this.expiration.unref();
  }
  stop(reserve = false): Promise<void> {
    const revision = ++this.revision;
    clearTimeout(this.expiration);
    this.warm?.close();
    this.warm = undefined;
    const call = this.call;
    if (!call) return this.closing ?? Promise.resolve();
    this.call = undefined;
    call.peer.close();
    this.deps.telemetry({ phase: 'inactive', muted: false, activity: 'idle', audioLevel: 0 });
    const release = Promise.all([
      this.deps.voice.cancel(this.id, { operationId: call.requestId }),
      this.deps.realtime.release(this.id),
    ]);
    this.closing = release.then(() => {}, error => this.deps.log(String(error))).finally(() => {
      this.closing = undefined;
      if (reserve && revision === this.revision && !call.socket && !call.dictation) {
        this.expiration = setTimeout(() => {
          if (revision === this.revision) this.reserve();
        }, 250);
        this.expiration.unref();
      }
    });
    return this.closing;
  }
  command(command: VoiceCommand): void {
    const call = this.call;
    if (command.action === 'stop') { void this.stop(command.reserveAfterStop); return; }
    if (command.action === 'prewarm') { this.reserve(); return; }
    if (command.action === 'interrupt') { if (call?.answer) this.interrupt(call); return; }
    if (command.action === 'pttEnd') {
      if (!call && this.closing) this.revision++;
      if (call?.ptt) {
        call.ptt = false;
        if (!call.active) void this.stop();
        else if (call.dictation) void this.finishDictation(call).catch(e => this.fail(call.peer, e));
        else this.mute(call, true);
      }
      return;
    }
    if (call) {
      if (call.dictation) {
        if (command.action === 'toggleMute') void this.finishDictation(call).catch(e => this.fail(call.peer, e));
        else if (command.action === 'setMuted' && command.muted) void this.stop();
        return;
      }
      if (command.action === 'pttStart' && call.muted) call.ptt = true;
      this.mute(call, command.action === 'toggleMute' ? !call.muted : command.muted === true);
      return;
    }
    if (!this.deps.visible() || (command.action === 'setMuted' && command.muted)) return;
    if (this.closing) {
      const revision = this.revision;
      void this.closing.then(() => { if (revision === this.revision && this.deps.visible()) this.command(command); });
      return;
    }
    clearTimeout(this.expiration);
    const next: Call = { peer: this.warm ?? this.createPeer(), requestId: randomUUID(), muted: false,
      ptt: command.action === 'pttStart', speaking: false, active: false };
    this.warm = undefined;
    this.call = next;
    this.deps.telemetry({ phase: 'connecting', muted: false });
    void this.start(next, command.sessionId).catch(error => this.fail(next.peer, error));
  }
  private async start(call: Call, targetSessionId?: string): Promise<void> {
    const { peer, requestId } = call;
    const { realtime, voice } = this.deps;
    const started = Date.now();
    const current = () => {
      if (call !== this.call || !this.deps.visible()) throw new Error('Voice panel dismissed');
    };
    const availability = await realtime.state(this.id, targetSessionId);
    current();
    const permission = await voice.microphone(this.id, { operationId: requestId });
    current();
    if (!permission.ok) throw new Error('Microphone permission required');
    const getUserMediaMs = Date.now() - started;
    const startDictation = async (reason?: string): Promise<void> => {
      current();
      if (call.muted) throw new Error(reason || 'Voice input muted');
      const config = await voice.config(this.id, { operationId: requestId });
      current();
      if (!config.sourceAvailable) throw new Error(reason || 'Voice input unavailable');
      call.dictation = { streaming: !!config.streaming, source: String(config.source), frames: [] };
      if (config.streaming) {
        const result = await voice.start(this.id, { operationId: requestId, source: call.dictation.source, ...(targetSessionId ? { chatSessionId: targetSessionId } : {}) });
        current();
        if (!result.ok) throw new Error(String(result.error));
      }
      if (call.muted) throw new Error('Voice input muted');
      await call.peer.request({ action: 'activate', socket: true, speakerMuted: true }, 'active');
      current();
      call.active = true;
      this.deps.telemetry({ phase: 'dictating', muted: false, activity: 'listening' });
    };
    if (!availability.available) return startDictation(availability.unavailableReason);
    call.socket = availability.transport === 'websocket';
    const prepare = Date.now();
    const reused = !call.socket && !!peer.offer;
    const offer = call.socket ? undefined : await peer.prepare();
    current();
    const prepareOfferMs = Date.now() - prepare;
    let answer: PetRealtimeAnswer;
    try {
      answer = await realtime.negotiate(this.id, {
        requestId, targetSessionId, offerSdp: offer?.sdp as string | undefined,
        microphoneMuted: call.muted, speakerMuted: !this.readAloud,
      });
    } catch (error) {
      current();
      if (realtime.reserved() || (error as { code?: string })?.code === 'VOICE_BUSY') throw error;
      peer.close();
      call.peer = this.createPeer();
      return startDictation(String(error));
    }
    current();
    call.answer = answer;
    const ice = Date.now();
    if (!call.socket) await peer.request({ action: 'answer', sdp: answer.answerSdp }, 'connected');
    current();
    const control = Date.now();
    await realtime.control(this.id, { requestId, generation: answer.generation, action: 'connected' });
    current();
    const device = Date.now();
    await peer.request({ action: 'activate', socket: call.socket, muted: call.muted, speakerMuted: !this.readAloud }, 'active');
    current();
    call.active = true;
    this.mute(call, call.muted);
    const transport = realtime.connectionTimingsFor(this.id, requestId);
    if (transport) this.deps.timings(answer.sessionId, {
      getUserMediaMs: getUserMediaMs + Date.now() - device,
      prepareOfferMs, iceConnectMs: control - ice, connectedControlMs: device - control,
      totalMs: Date.now() - started, reusedReservedPeer: reused, reusedOffer: reused,
    }, transport);
  }
  private mute(call: Call, muted: boolean): void {
    call.muted = muted;
    if (muted) {
      call.pendingSpeechUntil = undefined;
      call.speechSince = undefined;
      call.lastLevel = undefined;
    }
    if (!call.active || !call.answer) return;
    call.peer.send({ action: 'mute', muted });
    void this.deps.realtime.control(this.id, { requestId: call.requestId, generation: call.answer.generation, action: 'microphone', muted })
      .catch(error => this.fail(call.peer, error));
  }
  private interrupt(call: Call): void {
    if (!call.answer) return;
    call.pendingSpeechUntil = undefined;
    call.speechSince = undefined;
    call.peer.send({ action: 'silence', value: true });
    if (!call.socket && this.readAloud) call.peer.send({ action: 'send', payload: { type: 'output_audio_buffer.clear' } });
    void this.deps.realtime.control(this.id, { action: 'interrupt', requestId: call.requestId, generation: call.answer.generation })
      .catch(error => this.deps.log(String(error)));
  }
  update(session: Row): void {
    if (this.call?.active && !this.call.socket && this.call.answer) this.call.peer.send({ action: 'send', payload: { type: 'session.update', session } });
  }
  event(event: PetVoiceEvent): void {
    const call = this.call;
    if (!call || call.dictation) return;
    if (event.type === 'state') {
      const { phase, activity, error } = event.state;
      if (phase === 'stopping' || (phase === 'inactive' && call.answer)) {
        if (phase === 'stopping' && !call.answer) return;
        call.peer.close();
        this.call = undefined;
        this.deps.telemetry({ phase: error ? 'error' : 'inactive', muted: false, error });
        return;
      }
      if (phase !== 'active') return;
      const last = event.state.transcript.at(-1);
      call.transcript = last?.role === 'assistant' ? last.text : undefined;
      call.thinking = activity === 'thinking';
      if (activity === 'thinking' || call.muted) {
        call.pendingSpeechUntil = undefined;
        call.speechSince = undefined;
      }
      const speaking = activity === 'speaking';
      if (this.readAloud && speaking && !call.speaking) call.peer.send({ action: 'silence', value: false });
      call.speaking = speaking;
      this.deps.telemetry({ phase, muted: call.muted, transcript: call.transcript, activity: this.displayActivity(call), slowConnection: call.network?.slow, error });
    } else if (this.readAloud && event.type === 'audio') call.peer.send({ action: 'play', audio: event.audio });
    else if (event.type === 'speech_started' && call.speaking && !call.muted) {
      const now = Date.now();
      if (call.lastLevel && now-call.lastLevel < 100 && call.speechSince && now-call.speechSince >= 180) this.interrupt(call);
      else call.pendingSpeechUntil = now + 600;
    }
  }
  private displayActivity(call: Call): NativeCompanionVoiceTelemetry['activity'] {
    if (call.thinking) return 'thinking';
    if (call.speaking && this.readAloud) return 'speaking';
    return call.muted ? 'idle' : 'listening';
  }
  private message(call: Call, row: Row): void {
    const { answer, dictation, peer } = call;
    if (row.type === 'peer' && answer && row.payload && typeof row.payload === 'object') {
      this.deps.realtime.observePeer(this.id, call.requestId, row.payload as Row);
      return;
    }
    if (row.type === 'audioStats') {
      const packets = row.packetsSent, delay = row.totalPacketSendDelay;
      if (typeof packets === 'number' && typeof delay === 'number') {
        const last = call.network;
        // WebRTC reports cumulative seconds. Compare per-packet deltas and
        // require consecutive samples on both edges to avoid status flicker.
        if (!last || packets < last.packets || delay < last.delay) {
          call.network = { packets, delay, unhealthy: 0, healthy: 0, slow: false };
        } else if (packets > last.packets) {
          const congested = (delay - last.delay) / (packets - last.packets) >= 0.15;
          const unhealthy = congested ? last.unhealthy + 1 : 0;
          const healthy = congested ? 0 : last.healthy + 1;
          call.network = { packets, delay, unhealthy, healthy, slow: unhealthy >= 2 || (last.slow && healthy < 2) };
        }
      }
      const metrics = Object.fromEntries(Object.entries(row).filter(([, value]) => Number.isFinite(value)));
      this.deps.log('Native audio stats ' + JSON.stringify(metrics));
      return;
    }
    if (!call.active || row.type !== 'audio' || typeof row.audio !== 'string') return;
    const direction = row.direction === 'uplink' ? 'uplink' : 'downlink';
    const pcm = Buffer.from(row.audio, 'base64');
    if (direction === 'uplink' && call.muted) return;
    if (dictation) {
      if (dictation.finishing) return;
      if (dictation.streaming) {
        void this.deps.voice.audio(this.id, { sessionId: call.requestId, data: row.audio }).then(result => {
          if (!result.ok) this.fail(peer, result.error);
        }).catch(error => this.fail(peer, error));
      } else {
        dictation.frames.push(Uint8Array.from(pcm).buffer);
        if (dictation.frames.length * 50 >= VOICE_AUDIO_MAX_MS) void this.finishDictation(call).catch(error => this.fail(peer, error));
      }
    } else if (answer) {
      if (call.socket) {
        void this.deps.realtime.audio(this.id, { requestId: call.requestId, generation: answer.generation, audio: row.audio })
          .catch(error => this.fail(peer, error));
      } else this.deps.review(answer.sessionId, row.audio, direction);
    }
    if (direction === 'downlink' && !call.speaking) return;
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
    let energy = 0;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]! / 32768;
      energy += sample * sample;
    }
    const level = Math.sqrt(energy / samples.length);
    if (direction === 'uplink') {
      const now = Date.now();
      if (level < .035 || !call.lastLevel || now - call.lastLevel > 100) call.speechSince = undefined;
      call.lastLevel = now;
      if (level >= .035) call.speechSince ??= now;
      if (call.speechSince && now - call.speechSince >= 180 && now < (call.pendingSpeechUntil ?? 0)) this.interrupt(call);
      if (this.readAloud && call.speaking && !call.socket) return;
    }
    // Evaluate logarithmically spaced frequency bins on the displayed track only.
    const rate = call.socket || dictation ? 16000 : 48000;
    const bars = Array.from({ length: 12 }, (_, index) => {
      const coefficient = 2 * Math.cos(2 * Math.PI * 100 * 2 ** (index / 2) / rate);
      let previous = 0, older = 0;
      for (const sample of samples) {
        const next = sample + coefficient * previous - older;
        older = previous;
        previous = next;
      }
      const power = previous ** 2 + older ** 2 - coefficient * previous * older;
      return Math.min(1, Math.log1p(Math.sqrt(Math.max(0, power)) / samples.length) / 8);
    });
    this.deps.telemetry({ phase: dictation ? 'dictating' : 'active', muted: call.muted, transcript: call.transcript,
      activity: this.displayActivity(call), slowConnection: call.network?.slow, audioLevel: level, bars });
  }
  private async finishDictation(call: Call): Promise<void> {
    const dictation = call.dictation;
    if (!dictation || dictation.finishing) return;
    dictation.finishing = true;
    call.peer.close();
    if (dictation.streaming) {
      const result = await this.deps.voice.stop(this.id, { sessionId: call.requestId });
      if (!result.ok) this.fail(call.peer, result.error);
      return;
    }
    const result = await this.deps.voice.transcribe(this.id, { operationId: call.requestId, source: dictation.source,
      data: Buffer.from(pcm16Wav(dictation.frames)).toString('base64'), mimeType: 'audio/wav', durationMs: dictation.frames.length * 50 });
    if (call !== this.call) return;
    if (!result.ok) throw new Error(String(result.error));
    this.dictationEvent({ type: 'final', sessionId: call.requestId, text: result.text });
  }
  dictationEvent(event: Row): void {
    const call = this.call;
    if (!call?.dictation || call.requestId !== event.sessionId) return;
    if (event.type === 'error') return this.fail(call.peer, event.code);
    if (event.type === 'partial' && typeof event.text === 'string') {
      call.transcript = event.text;
      this.deps.telemetry({ phase: 'dictating', muted: false, transcript: event.text });
    }
    if (event.type === 'final') {
      call.peer.close();
      this.call = undefined;
      this.deps.telemetry({ phase: 'inactive', muted: false });
      if (typeof event.text === 'string' && event.text.trim() && this.deps.visible()) this.deps.submit(event.text);
    }
  }
}
