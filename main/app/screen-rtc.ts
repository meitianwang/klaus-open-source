import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { VoicePeer, type VoiceChannel, type VoiceCommand } from './native-companion-voice';
import type { NativeCompanionVoiceTelemetry } from './quick-input';
import { ScreenCommands, type InputBoundary, type ScreenCommandExecuteResult } from './screen-commands';
import type { CompactDslActionDescriptor } from '../services/computer-use/streaming-dsl-executor';
import { screenPeerEvent, reconnectDelayMs } from './screen-peer';
import { VoiceReview } from './screen-voice-review';

type Row = Record<string, unknown>;
const NTP_EPOCH_MS = 2_208_988_800_000;
const FIRST_COMMAND_MS = 7000;
const VOICE_FRAME_INTERVAL_MS = 750;
const VOICE_FRAME_TAIL_MS = 2200;
const DEFAULT_RESERVE_TTL_MS = 55_000;
const MAX_RESERVE_TTL_MS = 300_000;
const RESERVE_SAFETY_MARGIN_MS = 4_000;
export const DEFAULT_SCREEN_RTC_SAY_BASE_WPM = 180;

export function normalizeCompanionVoiceSpeed(speed?: number): number {
  return typeof speed === 'number' && Number.isFinite(speed)
    ? Math.max(0.8, Math.min(1.5, Math.round(speed * 20) / 20))
    : 1.0;
}

export function sayRateWpmForVoiceSpeed(speed?: number): number {
  return Math.round(DEFAULT_SCREEN_RTC_SAY_BASE_WPM * normalizeCompanionVoiceSpeed(speed));
}

export type NegotiateScreenOfferResult = string | {
  sdp: string;
  cacheExpiresAtMs?: number;
};

interface ResolvedAnswer {
  sdp: string;
  cacheExpiresAtMs?: number;
  ttlMs: number;
}

interface Submission {
  id: string;
  text: string;
  signal: AbortSignal;
}

interface Dependencies {
  openChannel(receive: (row: Row) => void, failed: (error: Error) => void): VoiceChannel | undefined;
  negotiate(session: string, offer: string, reserve: boolean, signal: AbortSignal): Promise<NegotiateScreenOfferResult>;
  subscribe(session: string, send: (ticket: string) => Promise<boolean>): () => void;
  refreshVideo?(session: string): Promise<void>;
  execute(session: string, action: CompactDslActionDescriptor, signal: AbortSignal): Promise<ScreenCommandExecuteResult>;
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

function computeReservationTtlMs(cacheExpiresAtMs?: number): number {
  if (typeof cacheExpiresAtMs === 'number' && Number.isFinite(cacheExpiresAtMs)) {
    const remaining = cacheExpiresAtMs - Date.now() - RESERVE_SAFETY_MARGIN_MS;
    return Math.max(0, Math.min(MAX_RESERVE_TTL_MS, Math.round(remaining)));
  }
  return DEFAULT_RESERVE_TTL_MS;
}

class ScreenCall {
  readonly abort = new AbortController();
  readonly createdAtMs = performance.now();
  readonly contextRevision: number;
  readonly peer: VoicePeer;
  readonly commands: ScreenCommands;
  readonly answer: Promise<ResolvedAnswer>;
  readonly review: VoiceReview;
  activation?: Promise<ScreenCall>;
  activatedAtMs?: number;
  private firstCommandLogged = false;
  hasStartedCommand = false;
  withdrawClaim?: () => void;
  private video?: Promise<void>;
  private priming = false;
  unsubscribe?: () => void;
  expiry?: NodeJS.Timeout;
  // 0x100bdac64: preparation has its own RPC deadline; only a ticket can expire.
  expiresAtEpochMs?: number;
  watchdog?: NodeJS.Timeout;
  microphone = false;
  changingMicrophone = false;
  submitted = false;
  private input?: InputBoundary;
  private lastLabel?: string;
  private quietTimer?: NodeJS.Timeout;
  private refreshTimer?: NodeJS.Timeout;
  private lastFrameAt = 0;
  private voiceRefreshAfter = 0;
  private awaitingVoiceFrame = false;
  private voicedUntil = 0;
  private meterAt = 0;
  private readonly bars = Array<number>(12).fill(0);
  private created = false;
  private pendingError?: string;
  private pendingRequest?: Submission;
  private ready?: () => void;

  constructor(
    readonly id: string,
    readonly reserved: boolean,
    private readonly deps: Dependencies,
    private readonly terminate: (failed: boolean, terminal?: boolean) => void,
    private readonly reconnect: (cause: string) => void,
    speak: (text: string) => void,
  ) {
    this.contextRevision = deps.contextRevision?.(id) ?? 0;
    this.review = deps.review(id);
    this.commands = new ScreenCommands({
      label: (text, final) => {
        if (final) {
          this.clearWatchdog();
          if (this.input && !this.microphone) this.input.labelsOnly = true;
        }
        // A second command may refine a label. Acknowledge duplicate labels
        // without restarting speech or animating the same text twice.
        if (final && this.input && !this.microphone && this.lastLabel === text) return;
        deps.trace(final ? 'label' : 'delta', text ? { textBytes: Buffer.byteLength(text, 'utf8') } : undefined);
        // A later utterance may have the same answer as an expired bubble.
        if (final && this.microphone && this.lastLabel === text && !this.submitted) deps.label('');
        this.lastLabel = final ? text : undefined;
        deps.label(text);
        if (final) {
          if (text.trim()) deps.onAssistantReply?.(this.id, text);
          this.update();
          speak(text);
          this.submitted = false;
          if (!this.microphone && !this.changingMicrophone) {
            this.endVideo();
          }
        }
      },
      inkText: text => {
        this.clearWatchdog();
        deps.trace('ink-reply', { textBytes: Buffer.byteLength(text, 'utf8') });
        if (text.trim()) deps.onAssistantReply?.(this.id, text);
        this.submitted = false;
        this.update();
        speak(text);
        if (!this.microphone && !this.changingMicrophone) {
          this.endVideo();
        }
      },
      send: payload => this.peer.send({ action: 'send', payload }),
      hangup: () => this.terminate(false),
      execute: async (action, signal) => {
        const outcome = await deps.execute(id, action, signal);
        if (action.kind !== 'guide' && action.kind !== 'canvas' && this.deps.refreshVideo && !this.abort.signal.aborted) {
          void this.deps.refreshVideo(this.id).catch(() => {});
          for (const delayMs of [220, 620]) {
            const timer = setTimeout(() => {
              if (!this.abort.signal.aborted && this.video && this.deps.current()) {
                void this.deps.refreshVideo?.(this.id).catch(() => {});
              }
            }, delayMs);
            timer.unref?.();
          }
        }
        return outcome;
      },
      inspect: async () => {
        if (this.deps.refreshVideo) {
          await this.deps.refreshVideo(this.id);
        }
        if (!this.video && this.deps.current()) {
          await this.prepareVideo(true);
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
          ...(entry.textBytes !== undefined ? { textBytes: entry.textBytes } : {}),
        });
      },
    });
    this.peer = new VoicePeer({ openChannel: deps.openChannel }, row => this.receive(row), error => {
      deps.trace('peer-failed', { reason: this.pendingError ?? 'transport', messageBytes: Buffer.byteLength(error.message) });
      this.connectionFailed();
    });
    this.answer = this.negotiate();
  }

  private connectionFailed(): void {
    // Let the activation promise own the one permitted recovery attempt.
    if (!this.created && this.reserved && this.activation) this.close();
    else if (this.created) this.reconnect(this.pendingError ?? 'transport');
    else this.terminate(true);
  }

  resumableInput(): { request: Submission; labelsOnly: boolean } | undefined {
    if (!this.pendingRequest || this.pendingRequest.signal.aborted || this.hasStartedCommand || !this.submitted) return;
    return { request: this.pendingRequest, labelsOnly: this.input?.labelsOnly === true };
  }

  private receivePeerStatus(event: Row): void {
    const { disposition, diagnostic } = screenPeerEvent(event, this.input, id => this.commands.lookupSentEvent(id));
    this.deps.trace(event.type === 'error' ? 'peer-error' : 'session-closed', {
      ...diagnostic, ready: this.created, pending: this.submitted, deferred: this.pendingError ?? 'none',
    });
    if (event.type === 'error' && diagnostic.warn) {
      this.deps.trace('peer-error-warn', {
        level: 'warn',
        code: diagnostic.code,
        errorType: diagnostic.errorType,
        reason: diagnostic.reason,
        correlated: diagnostic.correlated,
        ...(diagnostic.correlatedEventType ? { correlatedEventType: diagnostic.correlatedEventType } : {}),
        ...(diagnostic.commandSeq !== undefined ? { commandSeq: diagnostic.commandSeq } : {}),
        ...(diagnostic.commandType ? { commandType: diagnostic.commandType } : {}),
        messageBytes: diagnostic.messageBytes,
      });
    }
    switch (disposition) {
      case 'continue': return;
      case 'defer': this.pendingError = diagnostic.code; return;
      case 'close': return this.terminate(false);
      case 'denied':
        this.terminate(true, true);
        this.deps.onInputIssue?.(disposition);
        return;
      case 'protocol':
        if (this.pendingError && event.type === 'session.closed') return this.reconnect(this.pendingError);
        return this.terminate(true, true);
      case 'reconnect':
        if (!this.created) return this.connectionFailed();
        return this.reconnect(this.pendingError ?? diagnostic.reason);
      case 'resync':
        if (!this.created) return this.connectionFailed();
        return this.reconnect(diagnostic.code);
      case 'conflict':
      case 'reject':
      case 'limit':
        if (diagnostic.correlated && !diagnostic.matches) return;
        this.clearWatchdog();
        this.pendingRequest = undefined;
        this.submitted = false;
        this.input = undefined;
        if (disposition === 'conflict') {
          // 0x10036e99c -> 0x10036ea38: leave the stale stream. A rejected
          // task must not be replayed as an unacknowledged submission.
          if (this.created && this.microphone) this.reconnect(diagnostic.code);
          else this.terminate(false);
          this.deps.onInputIssue?.(disposition);
          return;
        }
        this.commands.beginInput();
        if (!this.microphone) this.endVideo();
        this.update();
        this.deps.onInputIssue?.(disposition);
        return;
    }
  }

  private async negotiate(): Promise<ResolvedAnswer> {
    const t0 = performance.now();
    this.deps.trace(this.reserved ? 'reserve' : 'connect');
    const offer = await this.peer.request({ action: 'prepare', screen: true }, 'offer');
    this.abort.signal.throwIfAborted();
    if (typeof offer.sdp !== 'string') throw new Error('Screen offer unavailable');
    const offerMs = Math.round(performance.now() - t0);
    this.deps.trace('offer', { offerMs, reserved: this.reserved });
    const negStart = performance.now();
    const rawAnswer = await this.deps.negotiate(this.id, offer.sdp, this.reserved, this.abort.signal);
    this.abort.signal.throwIfAborted();
    const sdp = typeof rawAnswer === 'string' ? rawAnswer : rawAnswer.sdp;
    const cacheExpiresAtMs = typeof rawAnswer === 'string' ? undefined : rawAnswer.cacheExpiresAtMs;
    const ttlMs = computeReservationTtlMs(cacheExpiresAtMs);
    if (this.reserved) this.expiresAtEpochMs = Date.now() + ttlMs;
    this.deps.trace('answer', {
      negotiateMs: Math.round(performance.now() - negStart),
      totalHandshakeMs: Math.round(performance.now() - t0),
      reserved: this.reserved,
      ...(this.reserved ? { ttlMs, serverExpiryHeader: cacheExpiresAtMs !== undefined } : {}),
    });
    return { sdp, cacheExpiresAtMs, ttlMs };
  }

  ticketExpired(): boolean {
    return this.expiresAtEpochMs !== undefined && Date.now() >= this.expiresAtEpochMs;
  }

  async connect(): Promise<void> {
    clearTimeout(this.expiry);
    const activateStart = performance.now();
    this.activatedAtMs = activateStart;
    this.firstCommandLogged = false;
    this.deps.trace('activate', {
      warmHit: this.reserved,
      reserveAgeMs: Math.round(activateStart - this.createdAtMs),
    });
    // 0x100bdac64 / 0x100bdb078: withdrawing a waiter cannot cancel
    // the independent preparation task, or claim its answer on a later show.
    const { sdp } = this.reserved && this.expiresAtEpochMs === undefined
      ? await new Promise<ResolvedAnswer>((resolve, reject) => {
          this.withdrawClaim = () => reject(new Error('Screen reservation released'));
          this.answer.then(resolve, reject);
        })
      : await this.answer;
    this.withdrawClaim = undefined;
    this.abort.signal.throwIfAborted();
    if (this.ticketExpired()) throw new Error('Screen reservation expired');
    await this.peer.request({ action: 'answer', sdp }, 'connected');
    this.abort.signal.throwIfAborted();
    this.deps.trace('channel', { dtlsMs: Math.round(performance.now() - activateStart) });
    if (!this.created) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Screen service did not respond')), 8000);
      this.ready = () => { clearTimeout(timer); resolve(); };
    });
    this.abort.signal.throwIfAborted();
    this.deps.trace('connected', {
      warmHit: this.reserved,
      connectMs: Math.round(performance.now() - activateStart),
    });
    this.update();
  }

  update(thinking = false): void {
    this.deps.telemetry({ phase: 'active', muted: !this.microphone, activity: thinking ? 'thinking' : this.microphone ? 'listening' : 'idle' });
  }

  private receiveMicrophone(pcm: Buffer): void {
    this.review.audio(pcm);
    const now = performance.now();
    let energy = 0;
    for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
      const sample = pcm.readInt16LE(offset) / 32768;
      energy += sample * sample;
    }
    const rms = Math.sqrt(energy / Math.max(1, pcm.length / 2));
    if (rms >= 0.004) {
      if (now >= this.voicedUntil) this.commands.resetReviewGateOnUserSpeech();
      this.voicedUntil = now + VOICE_FRAME_TAIL_MS;
    }
    if (now >= this.meterAt && !this.submitted) {
      this.meterAt = now + 100;
      const audioLevel = Math.min(1, rms * 12);
      this.bars.shift();
      this.bars.push(audioLevel);
      this.deps.telemetry({ phase: 'active', muted: false, activity: 'listening', bars: [...this.bars], audioLevel });
    }
    // An unchanged desktop can leave speech waiting for a current picture.
    // Request a fresh, policy-checked capture during speech and its short tail.
    if (!this.submitted && now < this.voicedUntil && now >= this.voiceRefreshAfter
        && now - this.lastFrameAt >= 650 && this.deps.current()) {
      this.voiceRefreshAfter = now + VOICE_FRAME_INTERVAL_MS;
      // Restart only if a previous in-stream request failed to produce a
      // usable frame, including on systems without single-sample capture.
      if (this.deps.refreshVideo && !this.awaitingVoiceFrame) {
        this.awaitingVoiceFrame = true;
        void this.deps.refreshVideo(this.id).catch(() => this.deps.trace('voice-refresh-failed'));
      } else {
        this.awaitingVoiceFrame = false;
        this.watchVideo();
      }
    }
  }

  private receive(row: Row): void {
    if (this.abort.signal.aborted) return;
    if (row.type === 'audioStats' && typeof row.outputStarts === 'number') {
      this.deps.trace('playback', { starts: row.outputStarts, pulls: Number(row.playoutPulls), allocated: row.playbackAllocated === true });
    }
    if (row.type === 'audio' && row.direction === 'uplink' && typeof row.audio === 'string' && this.microphone) {
      this.receiveMicrophone(Buffer.from(row.audio, 'base64'));
    }
    if (row.type === 'audioStats' && typeof row.packetsSent === 'number' && this.microphone) {
      this.deps.trace('audio-sent', { packets: row.packetsSent });
    }
    if (row.type !== 'peer' || !row.payload || typeof row.payload !== 'object') return;
    const event = row.payload as Row;
    if (event.type === 'session.created') {
      this.created = true;
      this.ready?.();
    } else if (event.type === 'error' || event.type === 'session.closed') {
      this.receivePeerStatus(event);
    } else if (event.type === 'input.accepted' && this.microphone && !this.submitted) {
      if (this.input) {
        if (event.client_event_id === this.input.eventId || event.submission_id === this.input.submissionId) return;
        this.input = undefined;
        this.commands.beginInput();
      }
      this.commands.acceptSpokenInput(typeof event.submission_id === 'string' ? event.submission_id : undefined);
    } else if (event.type === 'input.accepted' && this.input && !this.input.accepted
        && event.client_event_id === this.input.eventId
        && (event.submission_id == null || event.submission_id === this.input.submissionId)) {
      this.deps.trace('accepted');
      this.input.accepted = true;
    } else if (event.type === 'computer.commands' && (this.submitted || this.microphone || this.input?.labelsOnly)) {
      if (!this.deps.current()) return this.terminate(false);
      if (!this.firstCommandLogged) {
        this.firstCommandLogged = true;
        this.deps.trace('first-command-rx', {
          batchSeq: typeof event.batch_seq === 'number' ? event.batch_seq : -1,
          ...(this.activatedAtMs !== undefined ? { sinceActivateMs: Math.round(performance.now() - this.activatedAtMs) } : {}),
        });
      }
      this.commands.handle(event);
    }
  }

  // Explicit entry can prime the encoder once. If a real input arrives during
  // that frame it takes over the subscription, otherwise release it at once.
  async prepareVideo(once = false, beforeFrame?: () => Promise<void>): Promise<void> {
    if (!once) this.priming = false;
    if (this.video) return this.video;
    this.priming = once;
    this.video = this.startVideo(beforeFrame);
    try { await this.video; }
    finally { if (this.priming) this.endVideo(); }
  }

  // RTP padding can advance packetsSent even with no video. Require a sent
  // frame as well before completing a submission or ending the entry capture.
  private async startVideo(beforeFrame?: () => Promise<void>): Promise<void> {
    const signal = this.abort.signal;
    const videoStart = performance.now();
    const before = await this.stats();
    signal.throwIfAborted();
    const deadline = performance.now() + 6000;
    // Some encoders discard the first frame during start-up. For a static
    // display, request another policy-checked keyframe instead of waiting for
    // an unrelated change or replaying a previously approved buffer.
    for (let attempt = 0; attempt < 3; attempt++) {
      let acceptedAt = 0;
      this.watchVideo(() => { if (!acceptedAt) acceptedAt = performance.now(); }, beforeFrame);
      while (performance.now() < deadline) {
        await delay(35, undefined, { signal });
        if (!acceptedAt) continue;
        const sent = await this.stats();
        if (sent.frames > before.frames && sent.packets > before.packets) {
          this.deps.trace('video-sent', { frameMs: Math.round(performance.now() - videoStart), attempt: attempt + 1 });
          return;
        }
        if (performance.now() - acceptedAt > 460) break;
      }
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      if (performance.now() >= deadline) break;
    }
    throw new Error('No authorized screen frame reached the connection');
  }

  private watchVideo(onFrame?: () => void, beforeFrame?: () => Promise<void>): void {
    this.unsubscribe?.();
    let primed = false;
    this.unsubscribe = this.deps.subscribe(this.id, async ticket => {
      if (this.abort.signal.aborted || (this.priming && primed) || !this.deps.current()) return false;
      if (beforeFrame) {
        await beforeFrame();
        beforeFrame = undefined;
        if (!this.deps.current() || this.abort.signal.aborted) return false;
      }
      const result = await this.peer.request({ action: 'video', ticket }, 'frame');
      if (result.accepted !== true) return false;
      primed = true;
      this.lastFrameAt = performance.now();
      this.awaitingVoiceFrame = false;
      onFrame?.();
      return true;
    });
  }

  async stats(): Promise<{ frames: number; packets: number }> {
    const row = await this.peer.request({ action: 'statistics' }, 'statistics');
    this.deps.trace('rtp', { audioUp: Number(row.audioUp), audioDown: Number(row.audioDown), microphoneTrack: row.microphoneTrack === true, videoPackets: Number(row.videoPackets), videoFrames: Number(row.videoFrames) });
    return { frames: Number(row.videoFrames), packets: Number(row.videoPackets) };
  }

  endVideo(): void {
    this.priming = false;
    this.awaitingVoiceFrame = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.video = undefined;
  }

  private clearFirstCommand(): void {
    clearTimeout(this.quietTimer);
    clearTimeout(this.refreshTimer);
  }

  clearWatchdog(): void {
    this.clearFirstCommand();
    clearTimeout(this.watchdog);
    this.watchdog = undefined;
  }

  async submit(request: Submission, recover?: () => void): Promise<void> {
    const { signal } = request;
    signal.throwIfAborted();
    // A microphone session may still be sending pictures for the previous
    // utterance. Fence typed input with a new capture, including on silence.
    if (this.microphone && !this.changingMicrophone) this.endVideo();
    const reused = (!!this.input || this.microphone) && !this.video;
    // Fence at the beginning of the authorized capture, not at the later RTP
    // statistics callback. The first picture can predate that callback.
    const boundary: InputBoundary = {
      submissionId: request.id, eventId: randomUUID(), accepted: false, labelsOnly: !recover,
      afterNtpMs: Date.now() + NTP_EPOCH_MS,
      requirePicture: reused, pictureReady: false,
      onProgress: () => this.clearFirstCommand(),
      onReady: () => {
        this.hasStartedCommand = true;
        this.pendingRequest = undefined;
      },
    };
    this.commands.beginInput(boundary);
    this.clearWatchdog();
    this.lastLabel = undefined;
    this.firstCommandLogged = false;
    this.activatedAtMs = performance.now();
    this.input = boundary;
    this.pendingRequest = request;
    this.hasStartedCommand = false;
    this.submitted = true;
    this.update(true);
    // On a reused data channel, a new picture alone can prompt a response to
    // the previous question. Queue the new text just before handing the first
    // authorized ticket to the encoder. Retrying the codec must not resend it.
    let delivery: Promise<void> | undefined;
    const send = () => {
      delivery ??= this.sendInput(request, boundary, recover);
      return delivery;
    };
    await this.prepareVideo(false, reused ? send : undefined);
    boundary.pictureReady = true;
    await send();
  }

  private async sendInput({ id, text, signal }: Submission, boundary: InputBoundary, recover?: () => void): Promise<void> {
    signal.throwIfAborted();
    this.abort.signal.throwIfAborted();
    if (!this.deps.current() || this.input !== boundary) throw new Error('Screen session closed');
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      this.deps.trace('watchdog-timeout');
      this.terminate(true);
    }, 30000);
    // A static display may produce no dirty frames after the encoder's startup
    // burst. Request one new policy-checked picture, never replay cached pixels.
    this.refreshTimer = setTimeout(() => {
      if (boundary.pictureReady && !this.changingMicrophone && this.deps.current()
          && performance.now() - this.lastFrameAt > 1100) {
        this.deps.trace('refresh');
        this.watchVideo();
      }
    }, 1200);
    this.quietTimer = setTimeout(() => {
      if (this.microphone || this.changingMicrophone) return;
      if (recover && boundary.accepted && !signal.aborted && this.deps.current()) recover();
      else this.terminate(true);
    }, FIRST_COMMAND_MS);
    await this.peer.request({ action: 'send', payload: {
      type: 'input.text.append', event_id: boundary.eventId, submission_id: id, source: 'typed', text,
    } }, 'submitted');
    this.abort.signal.throwIfAborted();
    this.deps.trace('submitted', { textBytes: Buffer.byteLength(text, 'utf8') });
  }

  enterVoice(): void {
    this.voicedUntil = 0;
    this.voiceRefreshAfter = 0;
    this.firstCommandLogged = false;
    this.bars.fill(0);
    if (this.submitted) return;
    this.input = undefined;
    this.commands.beginInput();
  }

  interruptBargeIn(): void {
    this.commands.interruptPendingForNewInput();
    this.update();
  }

  noteAnnotationDismissed(id?: string): void {
    this.commands.noteAnnotationDismissed(id);
  }

  noteAnnotationWindowChanged(id?: string): void {
    this.commands.noteAnnotationWindowChanged(id);
  }

  close(): void {
    this.abort.abort();
    this.withdrawClaim?.();
    this.withdrawClaim = undefined;
    this.pendingRequest = undefined;
    this.ready?.();
    this.clearWatchdog();
    this.input = undefined;
    this.lastLabel = undefined;
    clearTimeout(this.expiry);
    this.commands.close();
    this.review.close();
    this.endVideo();
    this.peer.close();
  }
}

export class ScreenRtc {
  private call?: ScreenCall;
  private recovery?: {
    id: string;
    attempt: number;
    audio: boolean;
    input?: ReturnType<ScreenCall['resumableInput']>;
    timer?: NodeJS.Timeout;
  };
  private reader?: ChildProcess;
  private generation = 0;
  private wantsMicrophone = false;
  private submission = 0;
  speaker = false;
  voiceSpeed = 1.0;
  constructor(private readonly deps: Dependencies) {}
  get busy(): boolean { return !!this.call || !!this.recovery; }
  get active(): boolean { return !!this.call?.activation || !!this.recovery; }

  // 0x100bdac64: a prepared slot, including preparation in flight, belongs
  // to the reservation, not to a completed or hidden call.
  stopActive(): void {
    const call = this.call;
    if (call?.withdrawClaim && call.expiresAtEpochMs === undefined && !this.recovery) {
      ++this.generation;
      this.wantsMicrophone = false;
      call.activation = undefined;
      call.withdrawClaim();
      call.withdrawClaim = undefined;
      this.deps.telemetry({ phase: 'inactive', muted: true, activity: 'idle' });
    } else if (this.active) return this.stop();
    if (call) this.deps.trace('reservation-retained', { preparing: call.expiresAtEpochMs === undefined });
  }
  canConfirm(id: string): boolean { return this.call?.id === id && this.call.microphone && this.call.review.available; }

  hasValidReservation(id?: string): boolean {
    if (!this.call || this.call.abort.signal.aborted) return false;
    if (id && this.call.id !== id) return false;
    if (this.call.activation) return true;
    return !this.call.ticketExpired() && !this.isCallContextStale(this.call);
  }

  private isCallContextStale(call: ScreenCall): boolean {
    return (this.deps.contextRevision?.(call.id) ?? 0) !== call.contextRevision;
  }

  setSpeaker(value: boolean): void {
    this.speaker = value;
    if (!value) this.reader?.kill();
  }

  setVoiceSpeed(speed: number): void {
    this.voiceSpeed = normalizeCompanionVoiceSpeed(speed);
  }

  speakText(text: string): void {
    if (!this.speaker || !text || this.call?.review.pending()) return;
    this.reader?.kill();
    const rateWpm = sayRateWpmForVoiceSpeed(this.voiceSpeed);
    const spawnFn = this.deps.spawnSay ?? spawn;
    const reader = this.reader = spawnFn('/usr/bin/say', ['-r', String(rateWpm)], { stdio: ['pipe', 'ignore', 'ignore'] });
    reader.on('error', () => this.setSpeaker(false));
    reader.stdin?.on('error', () => {});
    reader.stdin?.end(text);
  }

  private create(id: string, reserve: boolean): ScreenCall {
    const call = new ScreenCall(id, reserve, this.deps, (failed, terminal) => {
      if (this.call !== call) return;
      if (failed && this.recovery && !terminal) call.close();
      else this.stop(failed && !!call.activation);
    }, cause => this.reconnect(call, cause), text => this.speakText(text));
    this.call = call;
    return call;
  }

  // 0x1004e4d00 / 0x1004e870c: one reconnect owner, fenced against stop,
  // superseding input, revoked capture and a changed session. An input that
  // may have reached the peer must never execute a desktop action twice.
  private reconnect(call: ScreenCall, cause: string): void {
    if (this.call !== call) return;
    if (this.recovery) { call.close(); return; }
    const input = call.resumableInput();
    if (!this.deps.current() || call.review.pending() || (!this.wantsMicrophone && !input)) {
      this.stop(cause !== 'expired' && cause !== 'server_closed');
      return;
    }
    const state: NonNullable<ScreenRtc['recovery']> = { id: call.id, attempt: 0, audio: this.wantsMicrophone, input };
    this.recovery = state;
    this.call = undefined;
    ++this.generation;
    this.reader?.kill();
    call.close();
    this.deps.onInterrupted?.(state.id);
    const schedule = () => {
      if (this.recovery !== state) return;
      if (!this.deps.current() || (!state.audio && state.input?.request.signal.aborted)) return this.stop();
      this.deps.telemetry({ phase: 'connecting', muted: true });
      const waitMs = reconnectDelayMs(++state.attempt);
      this.deps.trace('reconnect', { cause, attempt: state.attempt, waitMs, audio: state.audio, pending: !!state.input });
      this.deps.onReconnectWait?.(Math.ceil(waitMs / 1000), state.attempt);
      state.timer = setTimeout(() => { void resume(); }, waitMs);
      state.timer.unref?.();
    };
    const resume = async () => {
      if (this.recovery !== state) return;
      if (!this.deps.current() || (!state.audio && state.input?.request.signal.aborted)) return this.stop();
      try {
        this.deps.onReconnectWait?.(0, state.attempt);
        const next = await this.activate(state.id);
        if (this.recovery !== state || next !== this.call) return;
        if (state.audio) {
          this.wantsMicrophone = false;
          await this.command(state.id, { action: 'start' });
        }
        if (this.recovery !== state || next !== this.call) return;
        const pending = state.input;
        if (pending && !pending.request.signal.aborted) {
          // 0x1004e92f8 / 0x1004e9458: retry only an unstarted submission,
          // with the same submission ID and a fresh peer, frame and receipt.
          await next.submit(pending.request, pending.labelsOnly ? undefined : () => void this.recover(next, pending.request));
        }
        next.abort.signal.throwIfAborted();
        if (this.recovery !== state) return;
        this.recovery = undefined;
        this.deps.trace('reconnected', { audio: next.microphone, pending: !!pending, attempt: state.attempt });
      } catch {
        if (this.recovery !== state) return;
        // The new peer can emit updates before its send acknowledgement.
        if (state.input && this.call?.hasStartedCommand) state.input = undefined;
        this.call?.close();
        this.call = undefined;
        if (!state.input && !state.audio) return this.stop(true);
        this.wantsMicrophone = state.audio;
        schedule();
      }
    };
    schedule();
  }

  reserve(id: string): void {
    if (this.recovery) return;
    if (this.call) {
      if (!this.call.activation && (this.call.id !== id || this.call.ticketExpired() || this.isCallContextStale(this.call))) {
        this.stop();
      } else {
        return;
      }
    }
    let call: ScreenCall;
    try { call = this.create(id, true); }
    catch { return; }
    const armExpiry = (ttlMs: number) => {
      clearTimeout(call.expiry);
      call.expiry = setTimeout(() => {
        if (this.call === call && !call.activation) {
          this.deps.trace('reservation-expired', { ttlMs });
          this.stop();
        }
      }, ttlMs);
      call.expiry.unref?.();
    };
    void call.answer.then(resolved => {
      if (this.call === call && !call.activation) {
        armExpiry(Math.max(0, (call.expiresAtEpochMs ?? Date.now() + resolved.ttlMs) - Date.now()));
      }
    }).catch(() => {
      if (this.call === call && !call.activation) this.stop();
    });
  }

  async activate(id: string): Promise<ScreenCall> {
    if (this.call && this.call.id !== id) this.stop();
    if (this.call && !this.call.activation && (this.call.ticketExpired() || this.isCallContextStale(this.call))) {
      this.deps.trace('reservation-stale-replaced');
      this.stop();
    }
    const call = this.call ?? this.create(id, false);
    let activation = call.activation;
    if (!activation) {
      this.deps.telemetry({ phase: 'connecting', muted: true });
      activation = call.connect().then(() => call).catch(error => {
        if (this.call !== call || call.activation !== activation || !call.reserved || !this.deps.current()) throw error;
        this.call = undefined;
        call.close();
        this.deps.trace('reservation-refused');
        return this.activate(id);
      });
      call.activation = activation;
    }
    try {
      const connected = await activation;
      connected.abort.signal.throwIfAborted();
      return connected;
    } catch {
      if (this.call === call && call.activation === activation && !this.recovery) this.stop(true);
      throw new Error('Screen connection unavailable');
    }
  }

  // A receipt acknowledges transport only. Replace a silent peer once, before
  // any command has started. The replacement can only return a label.
  private async recover(previous: ScreenCall, request: Submission): Promise<void> {
    if (this.call !== previous || this.wantsMicrophone || previous.review.pending()) return;
    const submission = this.submission;
    this.deps.trace('recover');
    this.stop();
    let replacement: ScreenCall | undefined;
    const timeout = setTimeout(() => {
      if (this.call === replacement && this.submission === submission) this.stop(true);
    }, 9000);
    try {
      replacement = this.create(previous.id, false);
      await this.activate(previous.id);
      if (this.call !== replacement || this.wantsMicrophone || this.submission !== submission) return;
      await replacement.submit(request);
    } catch {
      if (this.call === replacement && this.submission === submission) this.stop(true);
    } finally { clearTimeout(timeout); }
  }

  async submit(id: string, text: string, signal: AbortSignal, submissionId: string = randomUUID()): Promise<void> {
    signal.throwIfAborted();
    this.reader?.kill();
    if (Buffer.byteLength(text, 'utf8') > 8192) throw new Error('Screen input too long');
    if (this.recovery || (this.call?.submitted && !this.wantsMicrophone)) this.stop();
    const submission = ++this.submission;
    const call = await this.activate(id);
    if (submission !== this.submission) throw new Error('Screen input superseded');
    const request = { id: submissionId, text, signal };
    try { await call.submit(request, () => { void this.recover(call, request); }); }
    catch {
      if (this.recovery?.input?.request === request) return;
      if (this.call === call) this.stop(!signal.aborted);
      throw new Error('Screen input unavailable');
    }
  }

  interrupt(): void {
    this.reader?.kill();
    this.call?.interruptBargeIn();
  }

  async command(id: string, command: VoiceCommand & { primeFrame?: boolean }): Promise<void> {
    if (command.action === 'stop') return this.stopActive();
    if (command.action === 'interrupt') {
      this.interrupt();
      return;
    }
    if (command.action === 'prewarm') {
      if (this.recovery) return;
      const call = await this.activate(id);
      if (command.primeFrame && this.deps.current()) await call.prepareVideo(true);
      return;
    }
    const enable = command.action === 'toggleMute' ? !this.wantsMicrophone
      : command.action !== 'pttEnd' && command.muted !== true;
    if (this.recovery && !enable) return this.stop();
    if (enable === this.wantsMicrophone) return;
    this.wantsMicrophone = enable;
    const generation = ++this.generation;
    if (this.call?.changingMicrophone) {
      // A release during device attachment must revoke the in-flight route,
      // even if the device has not acknowledged the first request yet.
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
          this.deps.trace('microphone-unavailable');
          call.update(call.submitted);
          this.deps.microphoneUnavailable?.();
          return;
        }
        await call.prepareVideo();
      }
      if (generation !== this.generation || this.call !== call || !this.deps.current()) return;
      const result = await call.peer.request({ action: 'microphone', enabled: enable }, 'microphone');
      if (generation !== this.generation || call !== this.call || call.abort.signal.aborted) return;
      if (result.enabled !== enable) throw new Error('Microphone unavailable');
      call.microphone = enable;
      this.deps.trace('microphone', {
        enabled: enable,
        ...(enable ? { openMicMs: Math.round(performance.now() - cmdStart), warmHit: call.reserved } : {}),
      });
      if (enable) {
        call.enterVoice();
        void call.review.probe();
      } else {
        call.review.close();
        if (!call.submitted) call.endVideo();
      }
      call.update();
    } catch {
      if (this.recovery && this.call === call) throw new Error('Microphone reconnect failed');
      if (this.call === call) this.stop(true);
    } finally {
      call.changingMicrophone = false;
    }
  }

  stop(failed = false): void {
    ++this.generation;
    this.wantsMicrophone = false;
    this.reader?.kill();
    const call = this.call;
    this.call = undefined;
    const recovery = this.recovery;
    this.recovery = undefined;
    clearTimeout(recovery?.timer);
    if (recovery) this.deps.onReconnectWait?.(0, recovery.attempt);
    const wasActive = !!call?.activation || !!recovery;
    call?.close();
    if (wasActive) this.deps.telemetry({ phase: failed ? 'error' : 'inactive', muted: true, activity: 'idle' });
    const session = call?.id ?? recovery?.id;
    if (session) this.deps.onCallEnded?.(session, failed, wasActive);
  }

  noteAnnotationDismissed(id?: string): void {
    this.call?.noteAnnotationDismissed(id);
  }

  noteAnnotationWindowChanged(id?: string): void {
    this.call?.noteAnnotationWindowChanged(id);
  }
}
