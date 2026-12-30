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

export interface CompanionTurnLatencyRecord {
  sessionId: string;
  turnId: string;
  source: 'voice' | 'typed';
  speechEndAtMs: number;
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
  speechEndAtMs: number;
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
}

function deltaMs(start: number | null, end: number | null): number | null {
  if (start === null || end === null) return null;
  return Math.max(0, Math.round(end - start));
}

export class CompanionTurnLatencyTracker {
  private readonly logPath: string;
  private readonly now: () => number;
  private readonly activeBySession = new Map<string, ActiveTurnState>();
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
    const speechEndAtMs = params.speechEndAtMs ?? now;
    this.activeBySession.set(params.sessionId, {
      sessionId: params.sessionId,
      turnId: params.turnId,
      source: params.source,
      speechEndAtMs,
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
    if (!state) return;
    if (state.firstFrameAtMs === null) {
      state.firstFrameAtMs = meta?.atMs ?? this.now();
    }
    if (meta?.usedDeltaStream !== undefined) state.usedDeltaStream = meta.usedDeltaStream;
    if (meta?.zeroSyncDiskWrite !== undefined) state.zeroSyncDiskWrite = meta.zeroSyncDiskWrite;
  }

  markFirstAction(sessionId: string, atMs?: number): void {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.firstActionAtMs !== null) return;
    state.firstActionAtMs = atMs ?? this.now();
  }

  markDslMetrics(
    sessionId: string,
    metrics: { dslDispatchedBeforeCompletionCount: number; preemptionLeadMs: number; firstDslDispatchedAtMs?: number | null },
  ): void {
    const state = this.activeBySession.get(sessionId);
    if (!state) return;
    state.dslDispatchedBeforeCompletionCount = Math.max(
      state.dslDispatchedBeforeCompletionCount,
      metrics.dslDispatchedBeforeCompletionCount,
    );
    state.preemptionLeadMs = Math.max(state.preemptionLeadMs, metrics.preemptionLeadMs);
    if (state.firstActionAtMs === null && metrics.firstDslDispatchedAtMs != null) {
      state.firstActionAtMs = metrics.firstDslDispatchedAtMs;
    }
  }

  markTtsFirstAudio(sessionId: string, atMs?: number): void {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.ttsFirstAudioAtMs !== null) return;
    state.ttsFirstAudioAtMs = atMs ?? this.now();
  }

  finishTurn(
    sessionId: string,
    outcome: 'completed' | 'cancelled' | 'error' = 'completed',
    opts?: { actionDoneAtMs?: number; ttsFirstAudioAtMs?: number },
  ): CompanionTurnLatencyRecord | null {
    const state = this.activeBySession.get(sessionId);
    if (!state || state.flushed) return null;
    state.flushed = true;
    const now = this.now();
    state.actionDoneAtMs = opts?.actionDoneAtMs ?? state.actionDoneAtMs ?? now;
    if (opts?.ttsFirstAudioAtMs !== undefined && state.ttsFirstAudioAtMs === null) {
      state.ttsFirstAudioAtMs = opts.ttsFirstAudioAtMs;
    }
    const endAnchor = state.ttsFirstAudioAtMs !== null && state.actionDoneAtMs !== null
      ? Math.max(state.ttsFirstAudioAtMs, state.actionDoneAtMs)
      : (state.actionDoneAtMs ?? state.ttsFirstAudioAtMs);
    const record: CompanionTurnLatencyRecord = {
      sessionId: state.sessionId,
      turnId: state.turnId,
      source: state.source,
      speechEndAtMs: state.speechEndAtMs,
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

  private enqueuePersist(record: CompanionTurnLatencyRecord): void {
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
