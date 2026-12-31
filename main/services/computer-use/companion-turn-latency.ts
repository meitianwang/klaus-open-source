/**
 * Unified 6-stage Screen Companion turn latency telemetry.
 *
 * Records non-blocking JSONL entries at `<configRoot>/companion-turn-latency.jsonl`
 * covering:
 *   1. speechEndAtMs (or submitAtMs for typed turns)
 *   2. delegationAtMs
 *   3. firstFrameAtMs
 *   4. firstActionAtMs
 *   5. actionDoneAtMs
 *   6. ttsFirstAudioAtMs
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StreamingDslResponseMetrics } from './streaming-dsl-executor';

export interface CompanionTurnLatencyRecord {
  sessionId: string;
  turnId: string;
  source: 'voice' | 'typed';
  speechEndAtMs: number | null;
  speechEndSource: 'submit' | 'speech_stopped' | 'uplink_estimate' | null;
  delegationAtMs: number | null;
  firstFrameAtMs: number | null;
  firstActionAtMs: number | null;
  actionDoneAtMs: number | null;
  ttsFirstAudioAtMs: number | null;
  usedDeltaStream: boolean;
  zeroSyncDiskWrite: boolean;
  dslDispatchedBeforeCompletionCount: number;
  preemptionLeadMs: number;
  outcome: 'completed' | 'cancelled' | 'error';
  speechToDelegationMs: number | null;
  delegationToFirstFrameMs: number | null;
  speechToFirstActionMs: number | null;
  firstActionToDoneMs: number | null;
  speechToTtsMs: number | null;
  totalTurnMs: number | null;
  recordedAtMs: number;
}

interface ActiveTurnState {
  sessionId: string;
  turnId: string;
  source: 'voice' | 'typed';
  speechEndAtMs: number | null;
  speechEndSource: CompanionTurnLatencyRecord['speechEndSource'];
  delegationAtMs: number | null;
  firstFrameAtMs: number | null;
  firstActionAtMs: number | null;
  actionDoneAtMs: number | null;
  ttsFirstAudioAtMs: number | null;
  usedDeltaStream: boolean;
  zeroSyncDiskWrite: boolean;
  dslDispatchedBeforeCompletionCount: number;
  preemptionLeadMs: number;
  flushed: boolean;
  firstDslAtMs?: number;
  modelDoneAtMs?: number;
  draining?: boolean;
  voiceDone?: boolean;
  audioDeadline?: NodeJS.Timeout;
  bidiTurnId?: string;
  inputItemId?: string;
  taskId?: string;
  transcriptReceived?: boolean;
}

function deltaMs(start: number | null, end: number | null): number | null {
  if (start === null || end === null) return null;
  return Math.max(0, Math.round(end - start));
}

export class CompanionTurnLatencyTracker {
  private readonly logPath: string;
  private readonly now: () => number;
  private readonly activeBySession = new Map<string, ActiveTurnState>();
  // Only one microphone lease is active. Retain a timestamp, never the audio.
  private lastVoicedChunk?: { sessionId: string; atMs: number };
  private readonly completedHistory: CompanionTurnLatencyRecord[] = [];
  private readonly maxHistory = 64;
  private pendingWrite: Promise<void> = Promise.resolve();
  private dirEnsured = false;

  constructor(configRoot: string, opts?: { now?: () => number; fileName?: string }) {
    this.logPath = join(configRoot, opts?.fileName ?? 'companion-turn-latency.jsonl');
    this.now = opts?.now ?? (() => Date.now());
  }

  filePath(): string {
    return this.logPath;
  }

  beginTurn(params: {
    sessionId: string;
    turnId: string;
    source: 'voice' | 'typed';
    speechEndAtMs?: number;
    delegationAtMs?: number;
  }): void {
    const now = this.now();
    const prior = this.activeBySession.get(params.sessionId);
    if (prior) this.finishTurn(params.sessionId, prior.voiceDone ? 'completed' : 'cancelled');
    const speechEndAtMs = params.speechEndAtMs ?? (params.source === 'typed' ? now : null);
    this.activeBySession.set(params.sessionId, {
      sessionId: params.sessionId,
      turnId: params.turnId,
      source: params.source,
      speechEndAtMs,
      speechEndSource: params.source === 'typed' ? 'submit' : speechEndAtMs === null ? null : 'speech_stopped',
      delegationAtMs: params.delegationAtMs ?? (params.source === 'typed' ? speechEndAtMs : null),
      firstFrameAtMs: null,
      firstActionAtMs: null,
      actionDoneAtMs: null,
      ttsFirstAudioAtMs: null,
      usedDeltaStream: false,
      zeroSyncDiskWrite: false,
      dslDispatchedBeforeCompletionCount: 0,
      preemptionLeadMs: 0,
      flushed: false,
    });
  }

  /** A delegation can precede the final transcription of the same utterance. */
  voiceEvent(
    sessionId: string, kind: 'partial' | 'speechEnd' | 'transcript' | 'delegation',
    id?: string, taskId?: string, inputItemId?: string,
  ): void {
    const previous = this.activeBySession.get(sessionId);
    const same = previous?.source === 'voice' && !previous.voiceDone &&
      !(id && previous.bidiTurnId && id !== previous.bidiTurnId) &&
      !(inputItemId && previous.inputItemId && inputItemId !== previous.inputItemId) &&
      (kind === 'transcript' ? !previous.transcriptReceived
        : kind === 'delegation' ? !previous.taskId || previous.taskId === taskId
        : kind === 'partial' ? !previous.transcriptReceived
        : previous.speechEndSource !== 'speech_stopped' && !previous.transcriptReceived);
    if (!same) {
      this.beginTurn({ sessionId, turnId: id || taskId || inputItemId || `voice-${this.now()}`, source: 'voice' });
    }
    const state = this.activeBySession.get(sessionId)!;
    if (inputItemId) state.inputItemId = inputItemId;
    if (kind === 'speechEnd') {
      state.speechEndAtMs = this.now();
      state.speechEndSource = 'speech_stopped';
    } else if (!same && this.lastVoicedChunk?.sessionId === sessionId && this.now() - this.lastVoicedChunk.atMs < 5000) {
      state.speechEndAtMs = this.lastVoicedChunk.atMs;
      state.speechEndSource = 'uplink_estimate';
    }
    if (this.lastVoicedChunk?.sessionId === sessionId) this.lastVoicedChunk = undefined;
    if (id) state.bidiTurnId = id;
    if (kind === 'transcript') state.transcriptReceived = true;
    if (kind === 'delegation') {
      state.taskId = taskId;
      this.markDelegation(sessionId);
    }
  }

  /** Capture the owning turn before entering the backend, never on parser input. */
  actionStarted(sessionId: string, dsl: boolean): (() => void) | undefined {
    const state = this.activeBySession.get(sessionId);
    if (!state) return;
    const now = this.now();
    state.firstActionAtMs ??= now;
    if (dsl && state.modelDoneAtMs === undefined) {
      state.firstDslAtMs ??= now;
      state.dslDispatchedBeforeCompletionCount++;
    }
    return () => {
      if (!state.flushed) state.actionDoneAtMs = this.now();
    };
  }

  async modelCompleted(sessionId: string, pending?: Promise<StreamingDslResponseMetrics>): Promise<void> {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.draining) return;
    state.modelDoneAtMs ??= this.now();
    if (state.firstDslAtMs !== undefined) {
      state.preemptionLeadMs = Math.max(0, state.modelDoneAtMs - state.firstDslAtMs);
    }
    if (pending) {
      state.draining = true;
      const metrics = await pending.catch(() => undefined);
      if (this.activeBySession.get(sessionId) !== state) return;
      state.draining = false;
      if (!metrics || metrics.records.some(r => r.status === 'error' || r.status === 'denied')) {
        this.finishTurn(sessionId, 'error');
        return;
      }
      if (metrics.cancelled || metrics.records.some(r => r.status === 'cancelled')) {
        this.finishTurn(sessionId, 'cancelled');
        return;
      }
    }
    if (state.source === 'typed' || state.ttsFirstAudioAtMs !== null) {
      this.finishTurn(sessionId);
    } else if (!state.audioDeadline) {
      // WebRTC may deliver audio after the delegated text turn closes, or no
      // audio at all. Never substitute a text timestamp for a missing sample.
      state.audioDeadline = setTimeout(() => {
        if (this.activeBySession.get(sessionId) === state) this.finishTurn(sessionId);
      }, 5000);
      state.audioDeadline.unref();
    }
  }

  voiceCompleted(sessionId: string, taskId?: string, failed = false): void {
    const state = this.activeBySession.get(sessionId);
    if (state?.source !== 'voice') return;
    if (taskId && state.taskId && taskId !== state.taskId) return;
    if (failed) { this.finishTurn(sessionId, 'error'); return; }
    if (taskId) {
      if (!state.audioDeadline) {
        state.audioDeadline = setTimeout(() => {
          if (this.activeBySession.get(sessionId) === state && !state.draining) this.finishTurn(sessionId);
        }, 5000);
        state.audioDeadline.unref();
      }
      state.taskId = undefined;
      return;
    }
    if (state.taskId) return;
    state.voiceDone = true;
    // A transcript terminal can win the race with playout of a short answer.
    void this.modelCompleted(sessionId);
  }

  cancelVoice(sessionId: string): void {
    if (this.lastVoicedChunk?.sessionId === sessionId) this.lastVoicedChunk = undefined;
    if (this.activeBySession.get(sessionId)?.source === 'voice') this.finishTurn(sessionId, 'cancelled');
  }

  markDelegation(sessionId: string, atMs?: number): void {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.delegationAtMs !== null) return;
    state.delegationAtMs = atMs ?? this.now();
  }

  markFirstFrame(
    sessionId: string,
    meta?: { atMs?: number; usedDeltaStream?: boolean; zeroSyncDiskWrite?: boolean },
  ): void {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.firstFrameAtMs !== null) return;
    state.firstFrameAtMs = meta?.atMs ?? this.now();
    if (meta?.usedDeltaStream !== undefined) state.usedDeltaStream = meta.usedDeltaStream;
    if (meta?.zeroSyncDiskWrite !== undefined) state.zeroSyncDiskWrite = meta.zeroSyncDiskWrite;
  }

  markUplink(sessionId: string, pcm16Base64: string): void {
    // Frameless calls may have neither speech_stopped nor a final transcript
    // until after playback. Keep the last voiced chunk as a labelled estimate.
    const pcm = Buffer.from(pcm16Base64, 'base64');
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      if (Math.abs(pcm.readInt16LE(i)) <= 512) continue;
      const atMs = this.now();
      const state = this.activeBySession.get(sessionId);
      if (state?.source === 'voice' && !state.transcriptReceived && state.delegationAtMs === null &&
          state.ttsFirstAudioAtMs === null && state.speechEndSource !== 'speech_stopped') {
        state.speechEndAtMs = atMs;
        state.speechEndSource = 'uplink_estimate';
      } else {
        this.lastVoicedChunk = { sessionId, atMs };
      }
      return;
    }
  }

  markDownlink(sessionId: string, pcm16Base64: string): void {
    const state = this.activeBySession.get(sessionId);
    if (state?.source !== 'voice' || state.ttsFirstAudioAtMs !== null) return;
    // The WebRTC track is continuous, including silence between responses.
    const pcm = Buffer.from(pcm16Base64, 'base64');
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      if (Math.abs(pcm.readInt16LE(i)) > 64) {
        this.markTtsFirstAudio(sessionId);
        return;
      }
    }
  }

  markTtsFirstAudio(sessionId: string, atMs?: number): void {
    const state = this.activeBySession.get(sessionId);
    if (state?.source !== 'voice' || state.ttsFirstAudioAtMs !== null) return;
    state.ttsFirstAudioAtMs = atMs ?? this.now();
    if (state.modelDoneAtMs !== undefined && !state.draining) this.finishTurn(sessionId);
  }

  finishTurn(
    sessionId: string,
    outcome: 'completed' | 'cancelled' | 'error' = 'completed',
    opts?: { actionDoneAtMs?: number; ttsFirstAudioAtMs?: number },
  ): CompanionTurnLatencyRecord | null {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.flushed) return null;
    state.flushed = true;
    if (state.audioDeadline) clearTimeout(state.audioDeadline);
    const now = this.now();
    state.actionDoneAtMs = opts?.actionDoneAtMs ?? state.actionDoneAtMs;
    if (opts?.ttsFirstAudioAtMs !== undefined && state.ttsFirstAudioAtMs === null) {
      state.ttsFirstAudioAtMs = opts.ttsFirstAudioAtMs;
    }
    const endAnchor = Math.max(state.modelDoneAtMs ?? 0, state.ttsFirstAudioAtMs ?? 0, state.actionDoneAtMs ?? 0) || now;
    const record: CompanionTurnLatencyRecord = {
      sessionId: state.sessionId,
      turnId: state.turnId,
      source: state.source,
      speechEndAtMs: state.speechEndAtMs,
      speechEndSource: state.speechEndSource,
      delegationAtMs: state.delegationAtMs,
      firstFrameAtMs: state.firstFrameAtMs,
      firstActionAtMs: state.firstActionAtMs,
      actionDoneAtMs: state.actionDoneAtMs,
      ttsFirstAudioAtMs: state.ttsFirstAudioAtMs,
      usedDeltaStream: state.usedDeltaStream,
      zeroSyncDiskWrite: state.zeroSyncDiskWrite,
      dslDispatchedBeforeCompletionCount: state.dslDispatchedBeforeCompletionCount,
      preemptionLeadMs: Math.round(state.preemptionLeadMs),
      outcome,
      speechToDelegationMs: deltaMs(state.speechEndAtMs, state.delegationAtMs),
      delegationToFirstFrameMs: deltaMs(state.delegationAtMs, state.firstFrameAtMs),
      speechToFirstActionMs: deltaMs(state.speechEndAtMs, state.firstActionAtMs),
      firstActionToDoneMs: deltaMs(state.firstActionAtMs, state.actionDoneAtMs),
      speechToTtsMs: deltaMs(state.speechEndAtMs, state.ttsFirstAudioAtMs),
      totalTurnMs: deltaMs(state.speechEndAtMs, endAnchor),
      recordedAtMs: now,
    };
    this.activeBySession.delete(sessionId);
    this.completedHistory.push(record);
    if (this.completedHistory.length > this.maxHistory) {
      this.completedHistory.splice(0, this.completedHistory.length - this.maxHistory);
    }
    this.enqueuePersist(record);
    return record;
  }

  recent(limit = 20): CompanionTurnLatencyRecord[] {
    return this.completedHistory.slice(-Math.max(1, limit));
  }

  async flush(): Promise<void> {
    await this.pendingWrite;
  }

  voiceConnect(sessionId: string, timings: Record<string, unknown>, transport: { sdpPostMs: number; sidebandConnectMs: number }): void {
    const connectTimings: Record<string, number | boolean> = {
      ...transport, reusedReservedPeer: timings.reusedReservedPeer === true, reusedOffer: timings.reusedOffer === true,
    };
    for (const key of ['getUserMediaMs', 'prepareOfferMs', 'iceConnectMs', 'connectedControlMs', 'totalMs']) {
      const value = timings[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
      connectTimings[key] = value;
    }
    this.enqueuePersist({ type: 'voice_connect', sessionId, atMs: Date.now(), connectTimings });
  }

  private enqueuePersist(record: CompanionTurnLatencyRecord | {
    type: 'voice_connect'; sessionId: string; atMs: number; connectTimings: Record<string, number | boolean>;
  }): void {
    const line = `${JSON.stringify(record)}\n`;
    this.pendingWrite = this.pendingWrite
      .then(async () => {
        if (!this.dirEnsured) {
          await mkdir(dirname(this.logPath), { recursive: true });
          this.dirEnsured = true;
        }
        await appendFile(this.logPath, line, 'utf8');
      })
      .catch(() => {
        // Non-fatal telemetry failure must never disrupt companion turns.
      });
  }
}
