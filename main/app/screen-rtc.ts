import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { VoicePeer, type VoiceChannel, type VoiceCommand } from './native-companion-voice';
import type { NativeCompanionVoiceTelemetry } from './quick-input';
import { ScreenCommands, type InputBoundary } from './screen-commands';
import type { CompactDslActionDescriptor } from '../services/computer-use/streaming-dsl-executor';
import { VoiceReview } from './screen-voice-review';

type Row = Record<string, unknown>;
const NTP_EPOCH_MS = 2_208_988_800_000;
const FIRST_COMMAND_MS = 7000;
const VOICE_FRAME_INTERVAL_MS = 750;
const VOICE_FRAME_TAIL_MS = 2200;

interface Submission {
  id: string;
  text: string;
  signal: AbortSignal;
}

interface Dependencies {
  openChannel(receive: (row: Row) => void, failed: (error: Error) => void): VoiceChannel | undefined;
  negotiate(session: string, offer: string, reserve: boolean, signal: AbortSignal): Promise<string>;
  subscribe(session: string, send: (ticket: string) => Promise<boolean>): () => void;
  refreshVideo?(session: string): Promise<void>;
  execute(session: string, action: CompactDslActionDescriptor, signal: AbortSignal): Promise<boolean>;
  microphone(): Promise<boolean>;
  microphoneUnavailable?(): void;
  review(session: string): VoiceReview;
  label(text: string): void;
  telemetry(value: NativeCompanionVoiceTelemetry): void;
  current(): boolean;
  trace(name: string, values?: Record<string, number | boolean>): void;
}

class ScreenCall {
  readonly abort = new AbortController();
  readonly peer: VoicePeer;
  readonly commands: ScreenCommands;
  readonly answer: Promise<string>;
  readonly review: VoiceReview;
  activation?: Promise<ScreenCall>;
  private video?: Promise<void>;
  private priming = false;
  unsubscribe?: () => void;
  expiry?: NodeJS.Timeout;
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
  private ready?: () => void;

  constructor(readonly id: string, readonly reserved: boolean, private readonly deps: Dependencies,
    private readonly terminate: (failed: boolean) => void, speak: (text: string) => void) {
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
        deps.trace(final ? 'label' : 'delta');
        // A later utterance may have the same answer as an expired bubble.
        if (final && this.microphone && this.lastLabel === text && !this.submitted) deps.label('');
        this.lastLabel = final ? text : undefined;
        deps.label(text);
        if (final) {
          this.update();
          speak(text);
          this.submitted = false;
          if (!this.microphone && !this.changingMicrophone) {
            this.endVideo();
          }
        }
      },
      send: payload => this.peer.send({ action: 'send', payload }),
      hangup: () => this.terminate(false),
      execute: (action, signal) => deps.execute(id, action, signal),
    });
    this.peer = new VoicePeer({ openChannel: deps.openChannel }, row => this.receive(row), () => this.connectionFailed());
    this.answer = this.negotiate();
  }

  private connectionFailed(): void {
    // Let the activation promise own the one permitted recovery attempt.
    if (!this.created && this.reserved && this.activation) this.close();
    else this.terminate(true);
  }

  private async negotiate(): Promise<string> {
    this.deps.trace(this.reserved ? 'reserve' : 'connect');
    const offer = await this.peer.request({ action: 'prepare', screen: true }, 'offer');
    this.abort.signal.throwIfAborted();
    if (typeof offer.sdp !== 'string') throw new Error('Screen offer unavailable');
    this.deps.trace('offer');
    const answer = await this.deps.negotiate(this.id, offer.sdp, this.reserved, this.abort.signal);
    this.abort.signal.throwIfAborted();
    this.deps.trace('answer');
    return answer;
  }

  async connect(): Promise<void> {
    clearTimeout(this.expiry);
    const sdp = await this.answer;
    this.abort.signal.throwIfAborted();
    await this.peer.request({ action: 'answer', sdp }, 'connected');
    this.abort.signal.throwIfAborted();
    this.deps.trace('channel');
    if (!this.created) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Screen service did not respond')), 8000);
      this.ready = () => { clearTimeout(timer); resolve(); };
    });
    this.abort.signal.throwIfAborted();
    this.deps.trace('connected');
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
    if (rms >= 0.004) this.voicedUntil = now + VOICE_FRAME_TAIL_MS;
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
      this.connectionFailed();
    } else if (event.type === 'input.accepted' && this.input && !this.input.accepted
        && event.client_event_id === this.input.eventId
        && (event.submission_id == null || event.submission_id === this.input.submissionId)) {
      this.deps.trace('accepted');
      this.input.accepted = true;
    } else if (event.type === 'computer.commands' && (this.submitted || this.microphone || this.input?.labelsOnly)) {
      if (!this.deps.current()) return this.terminate(false);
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
          this.deps.trace('video-sent');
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
    };
    this.commands.beginInput(boundary);
    this.clearWatchdog();
    this.lastLabel = undefined;
    this.input = boundary;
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
    this.watchdog = setTimeout(() => this.terminate(true), 30000);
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
    this.deps.trace('submitted');
  }

  enterVoice(): void {
    this.voicedUntil = 0;
    this.voiceRefreshAfter = 0;
    this.bars.fill(0);
    if (this.submitted) return;
    this.input = undefined;
    this.commands.beginInput();
  }

  close(): void {
    this.abort.abort();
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
  private reader?: ChildProcess;
  private generation = 0;
  private wantsMicrophone = false;
  private submission = 0;
  speaker = false;
  constructor(private readonly deps: Dependencies) {}
  get busy(): boolean { return !!this.call; }
  canConfirm(id: string): boolean { return this.call?.id === id && this.call.microphone && this.call.review.available; }

  setSpeaker(value: boolean): void {
    this.speaker = value;
    if (!value) this.reader?.kill();
  }

  private read(text: string): void {
    if (!this.speaker || !text || this.call?.review.pending()) return;
    this.reader?.kill();
    const reader = this.reader = spawn('/usr/bin/say', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    reader.on('error', () => this.setSpeaker(false));
    reader.stdin?.on('error', () => {});
    reader.stdin?.end(text);
  }

  private create(id: string, reserve: boolean): ScreenCall {
    const call = new ScreenCall(id, reserve, this.deps, failed => {
      if (this.call !== call) return;
      this.stop(failed && !!call.activation);
    }, text => this.read(text));
    this.call = call;
    return call;
  }

  reserve(id: string): void {
    if (this.call) return;
    let call: ScreenCall;
    try { call = this.create(id, true); }
    catch { return; }
    call.expiry = setTimeout(() => { if (this.call === call && !call.activation) this.stop(); }, 20000);
    void call.answer.catch(() => { if (this.call === call && !call.activation) this.stop(); });
  }

  async activate(id: string): Promise<ScreenCall> {
    if (this.call && this.call.id !== id) this.stop();
    const call = this.call ?? this.create(id, false);
    if (!call.activation) {
      this.deps.telemetry({ phase: 'connecting', muted: true });
      call.activation = call.connect().then(() => call).catch(error => {
        if (this.call !== call || !call.reserved || !this.deps.current()) throw error;
        this.call = undefined;
        call.close();
        this.deps.trace('reservation-refused');
        return this.activate(id);
      });
    }
    try {
      const connected = await call.activation;
      connected.abort.signal.throwIfAborted();
      return connected;
    } catch {
      if (this.call === call) this.stop(true);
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
    if (this.call?.submitted && !this.wantsMicrophone) this.stop();
    const submission = ++this.submission;
    const call = await this.activate(id);
    if (submission !== this.submission) throw new Error('Screen input superseded');
    const request = { id: submissionId, text, signal };
    try { await call.submit(request, () => { void this.recover(call, request); }); }
    catch {
      if (this.call === call) this.stop(!signal.aborted);
      throw new Error('Screen input unavailable');
    }
  }

  async command(id: string, command: VoiceCommand & { primeFrame?: boolean }): Promise<void> {
    if (command.action === 'stop' || command.action === 'interrupt') return this.stop();
    if (command.action === 'prewarm') {
      const call = await this.activate(id);
      if (command.primeFrame && this.deps.current()) await call.prepareVideo(true);
      return;
    }
    const enable = command.action === 'toggleMute' ? !this.wantsMicrophone
      : command.action !== 'pttEnd' && command.muted !== true;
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
      if (result.enabled !== enable) throw new Error('Microphone unavailable');
      call.microphone = enable;
      this.deps.trace('microphone', { enabled: enable });
      if (enable) {
        call.enterVoice();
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

  stop(failed = false): void {
    ++this.generation;
    this.wantsMicrophone = false;
    this.reader?.kill();
    const call = this.call;
    this.call = undefined;
    call?.close();
    if (call?.activation) this.deps.telemetry({ phase: failed ? 'error' : 'inactive', muted: true, activity: 'idle' });
  }
}
