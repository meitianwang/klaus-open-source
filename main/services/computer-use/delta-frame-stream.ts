import { randomUUID } from 'node:crypto';
import type { DeltaFrameEvent } from '../../native/computer-use';
import type { ComputerUseBackend, Row } from './types';
import { object } from './types';

export interface DeltaFrameRedactionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StartDeltaFrameStreamOptions {
  streamId?: string;
  displayId?: number;
  windowId?: number;
  maxWidth?: number;
  maxHeight?: number;
  activeFps?: number;
  changeThreshold?: number;
  jpegQuality?: number;
  includeImage?: boolean;
  nativeVideo?: boolean;
  simulateSecureInput?: boolean;
  redactRects?: DeltaFrameRedactionRect[];
}

export interface UpdateDeltaFrameStreamOptions {
  paused?: boolean;
  displayId?: number;
  windowId?: number;
  activeFps?: number;
  changeThreshold?: number;
  forceKeyframe?: boolean;
  simulateSecureInput?: boolean;
  redactRects?: DeltaFrameRedactionRect[];
}

export interface DeltaFrameStreamStatus {
  activeResidentStreams?: number;
  captureFps?: number;
  residentSamples?: number;
  active: boolean;
  paused: boolean;
  streamId: string;
  displayId: number;
  windowId: number;
  captureWidth: number;
  captureHeight: number;
  seq: number;
  dropped: number;
  suppressedStatic: number;
  activeFps: number;
  changeThreshold: number;
  lastFrameAtMs: number;
  startedAtMs: number;
  receivedFrames: number;
  duplicateSeqCount: number;
  outOfOrderSeqCount: number;
  rssBytes?: number;
  physFootprintBytes?: number;
}

export type DeltaFrameListener = (frame: DeltaFrameEvent) => void;

/**
 * Coordinates a same-session ScreenCaptureKit delta-frame stream over the
 * persistent native helper, enforcing strict monotonic sequence numbers,
 * zero duplicate frames, pause/resume/retarget control, and cached latest-frame access.
 */
export class DeltaFrameStreamController {
  private readonly resourceId = `delta-stream:${randomUUID()}`;
  private sequence = 0;
  private activeStreamId: string | null = null;
  private lifecycle = 0;
  private ready = false;
  private paused = false;
  private lastSeq = 0;
  private receivedFrames = 0;
  private duplicateSeqCount = 0;
  private outOfOrderSeqCount = 0;
  private latestFrame: DeltaFrameEvent | null = null;
  private readonly listeners = new Set<DeltaFrameListener>();

  constructor(private readonly backend: ComputerUseBackend) {}

  private nextRequest(method: 'startDeltaFrameStream' | 'updateDeltaFrameStream' | 'stopDeltaFrameStream' | 'deltaFrameStreamStatus', args: Row) {
    return {
      resourceId: this.resourceId,
      operationId: randomUUID(),
      generation: 1,
      sequence: ++this.sequence,
      method,
      args,
    };
  }

  subscribe(listener: DeltaFrameListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Receives push frames from `NativeComputerUse.onDeltaFrame`. */
  handleIncomingFrame(frame: DeltaFrameEvent): boolean {
    if (!this.activeStreamId || (frame.streamId && frame.streamId !== this.activeStreamId)) {
      return false;
    }
    if (frame.seq === this.lastSeq) {
      this.duplicateSeqCount += 1;
      return false;
    }
    if (frame.seq < this.lastSeq) {
      this.outOfOrderSeqCount += 1;
      return false;
    }
    this.lastSeq = frame.seq;
    this.receivedFrames += 1;
    this.latestFrame = frame;
    for (const listener of this.listeners) {
      try {
        listener(frame);
      } catch {
        // Isolate listener exceptions from the frame stream.
      }
    }
    return true;
  }

  /** Returns the latest cached frame when fresh within `maxAgeMs` and not protected by Secure Input. */
  getFreshFrame(maxAgeMs = 1500, nativeVideo = false): DeltaFrameEvent | null {
    if (!this.ready || this.paused || !this.latestFrame) return null;
    if (this.latestFrame.secureInputProtected || !(nativeVideo ? this.latestFrame.videoTicket : this.latestFrame.imageBase64)) return null;
    if (Date.now() - this.latestFrame.capturedAtMs > maxAgeMs) return null;
    return this.latestFrame;
  }

  isActive(): boolean {
    return this.ready;
  }

  isPaused(): boolean {
    return this.paused;
  }

  async start(options: StartDeltaFrameStreamOptions = {}, signal: AbortSignal = AbortSignal.timeout(8000)): Promise<DeltaFrameStreamStatus> {
    const streamId = options.streamId?.trim() || `delta-${randomUUID().slice(0, 8)}`;
    const lifecycle = ++this.lifecycle;
    // A keyframe may arrive before the start reply. Buffer it, but don't
    // advertise a running capture until the helper acknowledges this start.
    this.ready = false;
    this.activeStreamId = streamId;
    this.paused = false;
    this.lastSeq = 0;
    this.receivedFrames = 0;
    this.duplicateSeqCount = 0;
    this.outOfOrderSeqCount = 0;
    this.latestFrame = null;
    try {
      const status = await this.startNative(streamId, options, signal);
      if (lifecycle !== this.lifecycle) throw new Error('Delta frame stream start superseded');
      if (!status.active || status.streamId !== streamId) throw new Error('Delta frame stream did not start');
      this.ready = true;
      return status;
    } catch (error) {
      if (lifecycle === this.lifecycle) {
        this.activeStreamId = null;
        this.latestFrame = null;
      }
      throw error;
    }
  }

  private async startNative(streamId: string, options: StartDeltaFrameStreamOptions, signal: AbortSignal): Promise<DeltaFrameStreamStatus> {
    const raw = object(
      await this.backend.request(
        this.nextRequest('startDeltaFrameStream', {
          streamId,
          ...(typeof options.displayId === 'number' ? { displayId: options.displayId } : {}),
          ...(typeof options.windowId === 'number' ? { windowId: options.windowId } : {}),
          ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
          ...(typeof options.maxHeight === 'number' ? { maxHeight: options.maxHeight } : {}),
          ...(typeof options.activeFps === 'number' ? { activeFps: options.activeFps } : {}),
          ...(typeof options.changeThreshold === 'number' ? { changeThreshold: options.changeThreshold } : {}),
          ...(typeof options.jpegQuality === 'number' ? { jpegQuality: options.jpegQuality } : {}),
          ...(options.nativeVideo ? { nativeVideo: true } : {}),
          ...(typeof options.includeImage === 'boolean' ? { includeImage: options.includeImage } : {}),
          ...(typeof options.simulateSecureInput === 'boolean' ? { simulateSecureInput: options.simulateSecureInput } : {}),
          ...(Array.isArray(options.redactRects) ? { redactRects: options.redactRects } : {}),
        }),
        signal,
      ),
      'startDeltaFrameStream result',
    );
    return this.toStatus(raw);
  }

  async update(options: UpdateDeltaFrameStreamOptions, signal: AbortSignal = AbortSignal.timeout(5000)): Promise<DeltaFrameStreamStatus> {
    const raw = object(
      await this.backend.request(
        this.nextRequest('updateDeltaFrameStream', {
          ...(typeof options.paused === 'boolean' ? { paused: options.paused } : {}),
          ...(typeof options.displayId === 'number' ? { displayId: options.displayId } : {}),
          ...(typeof options.windowId === 'number' ? { windowId: options.windowId } : {}),
          ...(typeof options.activeFps === 'number' ? { activeFps: options.activeFps } : {}),
          ...(typeof options.changeThreshold === 'number' ? { changeThreshold: options.changeThreshold } : {}),
          ...(typeof options.forceKeyframe === 'boolean' ? { forceKeyframe: options.forceKeyframe } : {}),
          ...(typeof options.simulateSecureInput === 'boolean' ? { simulateSecureInput: options.simulateSecureInput } : {}),
          ...(Array.isArray(options.redactRects) ? { redactRects: options.redactRects } : {}),
        }),
        signal,
      ),
      'updateDeltaFrameStream result',
    );
    if (typeof options.paused === 'boolean') this.paused = options.paused;
    return this.toStatus(raw);
  }

  pause(signal?: AbortSignal): Promise<DeltaFrameStreamStatus> {
    return this.update({ paused: true }, signal);
  }

  resume(forceKeyframe = true, signal?: AbortSignal): Promise<DeltaFrameStreamStatus> {
    return this.update({ paused: false, forceKeyframe }, signal);
  }

  retarget(target: { displayId?: number; windowId?: number }, signal?: AbortSignal): Promise<DeltaFrameStreamStatus> {
    return this.update({ ...target, forceKeyframe: true }, signal);
  }

  async stop(signal: AbortSignal = AbortSignal.timeout(5000)): Promise<{ stopped: boolean; seq: number; dropped: number; suppressedStatic: number; rssBytes?: number; physFootprintBytes?: number }> {
    // Stop accepting frames immediately. A late stop reply must not erase a
    // subsequent start, even when the same session ID is reused.
    ++this.lifecycle;
    this.ready = false;
    this.activeStreamId = null;
    this.paused = false;
    this.latestFrame = null;
    const raw = object(
      await this.backend.request(this.nextRequest('stopDeltaFrameStream', {}), signal),
      'stopDeltaFrameStream result',
    );
    return {
      stopped: raw.stopped === true,
      seq: typeof raw.seq === 'number' ? raw.seq : this.lastSeq,
      dropped: typeof raw.dropped === 'number' ? raw.dropped : 0,
      suppressedStatic: typeof raw.suppressedStatic === 'number' ? raw.suppressedStatic : 0,
      ...(typeof raw.rssBytes === 'number' ? { rssBytes: raw.rssBytes } : {}),
      ...(typeof raw.physFootprintBytes === 'number' ? { physFootprintBytes: raw.physFootprintBytes } : {}),
    };
  }

  async status(signal: AbortSignal = AbortSignal.timeout(5000)): Promise<DeltaFrameStreamStatus> {
    const raw = object(
      await this.backend.request(this.nextRequest('deltaFrameStreamStatus', {}), signal),
      'deltaFrameStreamStatus result',
    );
    return this.toStatus(raw);
  }

  private toStatus(raw: Row): DeltaFrameStreamStatus {
    return {
      active: raw.active === true,
      ...(typeof raw.activeResidentStreams === 'number' ? { activeResidentStreams: raw.activeResidentStreams } : {}),
      ...(typeof raw.captureFps === 'number' ? { captureFps: raw.captureFps } : {}),
      ...(typeof raw.residentSamples === 'number' ? { residentSamples: raw.residentSamples } : {}),
      paused: raw.paused === true || this.paused,
      streamId: typeof raw.streamId === 'string' ? raw.streamId : (this.activeStreamId ?? ''),
      displayId: typeof raw.displayId === 'number' ? raw.displayId : 0,
      windowId: typeof raw.windowId === 'number' ? raw.windowId : 0,
      captureWidth: typeof raw.captureWidth === 'number' ? raw.captureWidth : 0,
      captureHeight: typeof raw.captureHeight === 'number' ? raw.captureHeight : 0,
      seq: typeof raw.seq === 'number' ? raw.seq : this.lastSeq,
      dropped: typeof raw.dropped === 'number' ? raw.dropped : 0,
      suppressedStatic: typeof raw.suppressedStatic === 'number' ? raw.suppressedStatic : 0,
      activeFps: typeof raw.activeFps === 'number' ? raw.activeFps : 0,
      changeThreshold: typeof raw.changeThreshold === 'number' ? raw.changeThreshold : 0,
      lastFrameAtMs: typeof raw.lastFrameAtMs === 'number' ? raw.lastFrameAtMs : 0,
      startedAtMs: typeof raw.startedAtMs === 'number' ? raw.startedAtMs : 0,
      receivedFrames: this.receivedFrames,
      duplicateSeqCount: this.duplicateSeqCount,
      outOfOrderSeqCount: this.outOfOrderSeqCount,
      ...(typeof raw.rssBytes === 'number' ? { rssBytes: raw.rssBytes } : {}),
      ...(typeof raw.physFootprintBytes === 'number' ? { physFootprintBytes: raw.physFootprintBytes } : {}),
    };
  }
}
