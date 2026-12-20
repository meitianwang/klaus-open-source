// Restart recovery for sessions that were mid-turn when the app last quit.
//
// The engine restores a thread's durable queue, background-process records and
// subagent lifecycle on resume; what it never does on its own is re-run work.
// Rather than blindly auto-continuing every interrupted task on startup,
// `StartupRecoveryCoordinator` inspects candidate sessions via read-only calls,
// filters out remote/internal/completed/user-stopped/expired (>24h) entries,
// and presents a confirmation list to the user so they choose which sessions
// resume and which remain paused.
import { basename } from 'node:path';
import {
  emptyInterruptedRecoverySnapshot,
  type InterruptedRecoveryItem,
  type InterruptedRecoverySnapshot,
  type RecoveryInterruptReason,
  type RecoveryResolveFailure,
  type RecoveryResolveRequest,
  type RecoveryResolveResult,
  type RecoveryTailStatus,
} from '../../contracts/session-recovery';
import { object } from '../ipc/arguments';
import type { Json } from '../ipc/contract';
import {
  ACTIVE_TURN_MAX_AGE_MS,
  ActiveTurnRecoveryStore,
  type RecoveryCandidateRecord,
} from './active-turn-store';
import { ResumeLedger } from './resume-ledger';

export interface ResumeRecoveryDeps {
  history(sessionId: string): Promise<Json>;
  continueTurn(sessionId: string): Promise<Json>;
  /** Host-minted renderer ids that must never be auto-resumed. */
  isRecoverable(sessionId: string): boolean;
  log(kind: string, message: string): void;
  onResolved?(sessionId: string): Promise<void>;
}

export interface TailInspection {
  unsettled: boolean;
  status: RecoveryTailStatus | 'completed' | 'none';
  tailTurnId: string | null;
  tailStartedAtMs: number | null;
  tailFinishedAtMs: number | null;
}

const REASON_PRIORITY: Record<RecoveryInterruptReason, number> = {
  update: 4,
  restart: 3,
  quit: 2,
  crash: 1,
};

function numericField(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Inspects projected history to describe the tail turn's settlement status and timestamps. */
export function inspectUnsettledTail(history: Json): TailInspection {
  const state = object(history) ?? {};
  const statuses = object(state.turnStatuses) ?? {};
  const started = object(state.turnStartedAtMs) ?? {};
  const finished = object(state.turnFinishedAtMs) ?? {};
  const classify = (turnId: string): TailInspection => {
    const rawStatus = statuses[turnId];
    const tailStartedAtMs = numericField(started[turnId]);
    const tailFinishedAtMs = numericField(finished[turnId]);
    if (rawStatus === 'interrupted') {
      return { unsettled: true, status: 'interrupted', tailTurnId: turnId, tailStartedAtMs, tailFinishedAtMs };
    }
    if (rawStatus === 'failed') {
      return { unsettled: true, status: 'failed', tailTurnId: turnId, tailStartedAtMs, tailFinishedAtMs };
    }
    if (rawStatus === 'completed') {
      return { unsettled: false, status: 'completed', tailTurnId: turnId, tailStartedAtMs, tailFinishedAtMs };
    }
    if (started[turnId] !== undefined && finished[turnId] === undefined && rawStatus === undefined) {
      return { unsettled: true, status: 'unfinished', tailTurnId: turnId, tailStartedAtMs, tailFinishedAtMs };
    }
    return { unsettled: false, status: 'none', tailTurnId: turnId, tailStartedAtMs, tailFinishedAtMs };
  };
  // Identify the tail turn by start time, then ask whether it left a transcript
  // row. A turn killed before it rendered anything puts no id on a row, so a
  // row-based walk would land on the turn BEFORE it and miss recovery.
  let tailTurnId: string | undefined;
  let tailStartedAt = -1;
  for (const [turnId, value] of Object.entries(started)) {
    if (typeof value !== 'number' || value <= tailStartedAt) continue;
    tailStartedAt = value;
    tailTurnId = turnId;
  }
  if (tailTurnId !== undefined) return classify(tailTurnId);
  // No recorded start times at all: fall back to the newest row-carried turn.
  const messages = Array.isArray(state.messages) ? state.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const turnId = object(messages[index])?.turnId;
    if (typeof turnId !== 'string' || turnId.length === 0) continue;
    return classify(turnId);
  }
  return { unsettled: false, status: 'none', tailTurnId: null, tailStartedAtMs: null, tailFinishedAtMs: null };
}

/** The projected history's tail turn is interrupted, failed, or started-but-unfinished. */
export function historyHasUnsettledTail(history: Json): boolean {
  return inspectUnsettledTail(history).unsettled;
}

/** Returns true when a session summary represents a remote, side-task, archived, or non-local thread. */
export function isExcludedSessionSummary(summary: Json): boolean {
  const row = object(summary);
  if (!row) return true;
  if (row.archived === true || row.deleted === true) return true;
  if (row.role === 'side_task' || row.isSideTask === true) return true;
  if (row.isRemote === true) return true;
  if (typeof row.hostId === 'string' && row.hostId.length > 0 && row.hostId !== 'local') return true;
  const metadata = object(row.hostMetadata ?? row.host_metadata);
  if (metadata) {
    if (metadata.threadSource === 'remote' || metadata.threadSource === 'channel' || metadata.threadSource === 'automation') return true;
    if (typeof metadata.remoteHostId === 'string' && metadata.remoteHostId.length > 0 && metadata.remoteHostId !== 'local') return true;
  }
  return false;
}

function projectNameFromSummary(summary: Record<string, Json>): string | null {
  const rawCwd = typeof summary.cwd === 'string' ? summary.cwd
    : typeof summary.workdir === 'string' ? summary.workdir
      : null;
  if (!rawCwd) return null;
  const trimmed = rawCwd.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  const base = basename(trimmed);
  return base && base !== '.' && base !== '/' ? base : null;
}

function isTurnInProgressError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'TURN_IN_PROGRESS') return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('TURN_IN_PROGRESS') || /already running/i.test(message);
}

export class ResumeRecovery {
  private consumed = false;

  constructor(private readonly deps: ResumeRecoveryDeps) {}

  /**
   * Continue every ledgered session whose tail turn is unsettled. Returns the
   * ids a continuation was actually started for. One real parallelism lane per
   * session; the engine serializes per-session work behind its own locks.
   */
  async recover(sessionIds: string[]): Promise<string[]> {
    if (this.consumed) return [];
    this.consumed = true;
    const resumed: string[] = [];
    await Promise.all(sessionIds.map(async sessionId => {
      try {
        if (!this.deps.isRecoverable(sessionId)) {
          this.deps.log('resume-recovery', `skip ${sessionId}: not a recoverable thread`);
          await this.deps.onResolved?.(sessionId);
          return;
        }
        // Opening the transcript performs the implicit resume of the thread.
        const history = await this.deps.history(sessionId);
        if (!historyHasUnsettledTail(history)) {
          this.deps.log('resume-recovery', `skip ${sessionId}: tail turn already settled`);
          await this.deps.onResolved?.(sessionId);
          return;
        }
        await this.deps.continueTurn(sessionId);
        resumed.push(sessionId);
        this.deps.log('resume-recovery', `continued ${sessionId}`);
        await this.deps.onResolved?.(sessionId);
      } catch (error) {
        this.deps.log('resume-recovery', `session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    return resumed;
  }
}

/** Recover the previous snapshot without dropping this process's running turns. */
export async function runStartupResumeRecovery(
  ledger: ResumeLedger,
  deps: ResumeRecoveryDeps,
  extraCandidateIds: readonly string[] = [],
): Promise<string[]> {
  const ledgerIds = await ledger.takeStartupIds();
  const ids = [...new Set([...extraCandidateIds, ...ledgerIds].filter(id => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return [];
  deps.log('resume-recovery', `recovering ${ids.length} ledgered session(s)`);
  const recovery = new ResumeRecovery({ ...deps, onResolved: sessionId => ledger.completeRecovery(sessionId) });
  return recovery.recover(ids);
}

export interface StartupRecoveryCoordinatorDeps {
  activeTurnStore: ActiveTurnRecoveryStore;
  resumeLedger: ResumeLedger;
  readSummary(sessionId: string): Promise<Json>;
  /** Read-only history read so populating the prompt never spawns live engine sessions. */
  readHistory(sessionId: string): Promise<Json>;
  /** Opens/activates a session right before continuing it after explicit user approval. */
  activateHistory(sessionId: string): Promise<Json>;
  continueTurn(sessionId: string): Promise<Json>;
  isRecoverable(sessionId: string): boolean;
  isWorking(sessionId: string): boolean;
  isBotSession?(sessionId: string): boolean;
  onChanged?(snapshot: InterruptedRecoverySnapshot): void;
  onPendingResolved?(sessionId: string, disposition: 'resumed' | 'paused'): void;
  log(kind: string, message: string): void;
  maxAgeMs?: number;
  now?: () => number;
}

/**
 * Coordinates user-confirmed startup recovery for interrupted local sessions.
 *
 * Startup never resumes a session silently: candidates from pre-update snapshots,
 * normal-quit/restart freezes, crash heartbeats, and legacy ledger files are
 * verified read-only, filtered to the last 24 hours, deduplicated against prior
 * dispositions, and exposed through `snapshot()` for explicit user selection.
 */
export class StartupRecoveryCoordinator {
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private scanned = false;
  private scanning = false;
  private busy = false;
  private lastError: string | null = null;
  private items: InterruptedRecoveryItem[] = [];
  private resolveQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: StartupRecoveryCoordinatorDeps) {
    this.maxAgeMs = Math.max(1_000, deps.maxAgeMs ?? ACTIVE_TURN_MAX_AGE_MS);
    this.now = deps.now ?? (() => Date.now());
  }

  snapshot(): InterruptedRecoverySnapshot {
    if (this.items.length === 0 && !this.scanning) {
      return emptyInterruptedRecoverySnapshot();
    }
    return {
      visible: this.items.length > 0,
      scanning: this.scanning,
      busy: this.busy,
      items: this.items.map(item => ({ ...item })),
      lastError: this.lastError,
    };
  }

  /** True while a session is awaiting explicit user disposition in the startup prompt. */
  hasPending(sessionId: string): boolean {
    return this.items.some(item => item.sessionId === sessionId);
  }

  /** Returns all session IDs currently awaiting user confirmation. */
  pendingIds(): string[] {
    return this.items.map(item => item.sessionId);
  }

  private emit(): void {
    this.deps.onChanged?.(this.snapshot());
  }

  private mergeCandidates(
    ...groups: readonly (readonly RecoveryCandidateRecord[])[]
  ): RecoveryCandidateRecord[] {
    const byId = new Map<string, RecoveryCandidateRecord>();
    for (const group of groups) {
      for (const candidate of group) {
        if (!candidate?.sessionId) continue;
        const existing = byId.get(candidate.sessionId);
        if (!existing) {
          byId.set(candidate.sessionId, { ...candidate });
          continue;
        }
        const preferReason = REASON_PRIORITY[candidate.reason] > REASON_PRIORITY[existing.reason];
        const nextReason = preferReason ? candidate.reason : existing.reason;
        const nextLegacy = existing.legacyTimestamp && candidate.legacyTimestamp;
        const nextInterruptedAt = existing.legacyTimestamp && !candidate.legacyTimestamp
          ? candidate.interruptedAtMs
          : !existing.legacyTimestamp && candidate.legacyTimestamp
            ? existing.interruptedAtMs
            : Math.max(existing.interruptedAtMs, candidate.interruptedAtMs);
        byId.set(candidate.sessionId, {
          sessionId: candidate.sessionId,
          reason: nextReason,
          interruptedAtMs: nextInterruptedAt,
          ...(candidate.tailTurnId ?? existing.tailTurnId
            ? { tailTurnId: candidate.tailTurnId ?? existing.tailTurnId }
            : {}),
          ...(nextLegacy ? { legacyTimestamp: true } : {}),
        });
      }
    }
    return [...byId.values()];
  }

  /**
   * Scans candidate interrupted sessions once per startup without auto-resuming
   * any of them. Populates `snapshot()` with eligible local sessions from the
   * past 24 hours.
   */
  async scanStartup(extraCandidates: readonly RecoveryCandidateRecord[] = []): Promise<InterruptedRecoveryItem[]> {
    if (this.scanned) return this.items.map(item => ({ ...item }));
    this.scanned = true;
    const storedPending = this.deps.activeTurnStore.loadPendingRecords();
    const ledgerIds = await this.deps.resumeLedger.takeStartupIds();
    const now = this.now();
    const legacyRecords: RecoveryCandidateRecord[] = ledgerIds
      .filter(id => typeof id === 'string' && id.length > 0)
      .map(id => ({ sessionId: id, reason: 'crash' as const, interruptedAtMs: now, legacyTimestamp: true }));
    const merged = this.mergeCandidates(extraCandidates, storedPending, legacyRecords);
    if (merged.length === 0) return [];

    this.scanning = true;
    const cutoff = now - this.maxAgeMs;
    const eligible: InterruptedRecoveryItem[] = [];
    const resolveLedger = async (sessionId: string): Promise<void> => {
      await this.deps.resumeLedger.completeRecovery(sessionId);
    };

    try {
      await Promise.all(merged.map(async candidate => {
        const { sessionId } = candidate;
        try {
          if (sessionId.includes('@') || !this.deps.isRecoverable(sessionId)) {
            this.deps.log('resume-recovery', `skip ${sessionId}: not a recoverable local session`);
            await resolveLedger(sessionId);
            return;
          }
          if (this.deps.isWorking(sessionId)) {
            this.deps.log('resume-recovery', `skip ${sessionId}: already running`);
            await resolveLedger(sessionId);
            return;
          }
          if (!candidate.legacyTimestamp && candidate.interruptedAtMs < cutoff) {
            this.deps.log('resume-recovery', `skip ${sessionId}: interrupted older than 24h`);
            await resolveLedger(sessionId);
            return;
          }
          const summary = object(await this.deps.readSummary(sessionId));
          if (!summary || isExcludedSessionSummary(summary)) {
            this.deps.log('resume-recovery', `skip ${sessionId}: excluded or unavailable summary`);
            await resolveLedger(sessionId);
            return;
          }
          const history = await this.deps.readHistory(sessionId);
          const tail = inspectUnsettledTail(history);
          if (!tail.unsettled || tail.status === 'completed' || tail.status === 'none') {
            this.deps.log('resume-recovery', `skip ${sessionId}: tail turn already settled`);
            await resolveLedger(sessionId);
            return;
          }
          const effectiveAtMs = candidate.legacyTimestamp
            ? (tail.tailFinishedAtMs ?? tail.tailStartedAtMs ?? candidate.interruptedAtMs)
            : candidate.interruptedAtMs;
          if (!Number.isFinite(effectiveAtMs) || effectiveAtMs < cutoff) {
            this.deps.log('resume-recovery', `skip ${sessionId}: tail turn older than 24h`);
            await resolveLedger(sessionId);
            return;
          }
          if (this.deps.activeTurnStore.isDisposed(sessionId, tail.tailTurnId, effectiveAtMs)) {
            this.deps.log('resume-recovery', `skip ${sessionId}: already disposed`);
            await resolveLedger(sessionId);
            return;
          }
          const title = typeof summary.title === 'string' ? summary.title.trim() : '';
          eligible.push({
            sessionId,
            title,
            projectName: projectNameFromSummary(summary),
            reason: candidate.reason,
            tailStatus: tail.status,
            tailTurnId: tail.tailTurnId,
            interruptedAtMs: effectiveAtMs,
            isBot: Boolean(
              this.deps.isBotSession?.(sessionId)
              || object(summary.hostMetadata ?? summary.host_metadata)?.threadSource === 'bot'
              || summary.threadSource === 'bot',
            ),
            error: null,
          });
        } catch (error) {
          this.deps.log('resume-recovery', `skip ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          await resolveLedger(sessionId);
        }
      }));
    } finally {
      this.scanning = false;
    }

    eligible.sort((a, b) => b.interruptedAtMs - a.interruptedAtMs || a.sessionId.localeCompare(b.sessionId));
    this.items = eligible;
    this.deps.activeTurnStore.savePendingRecords(
      eligible.map(item => ({
        sessionId: item.sessionId,
        reason: item.reason,
        interruptedAtMs: item.interruptedAtMs,
        tailTurnId: item.tailTurnId,
      })),
    );
    if (eligible.length > 0) {
      this.deps.log('resume-recovery', `pending user confirmation for ${eligible.length} interrupted session(s): ${eligible.map(i => i.sessionId).join(',')}`);
    }
    this.emit();
    return eligible.map(item => ({ ...item }));
  }

  /** Applies the user's decision idempotently, serializing concurrent requests across windows. */
  async resolve(request: RecoveryResolveRequest): Promise<RecoveryResolveResult> {
    const run = async (): Promise<RecoveryResolveResult> => {
      const action = request.action === 'resume' ? 'resume' : 'pause-all';
      const current = this.items;
      if (current.length === 0) {
        return { ok: true, resumedIds: [], pausedIds: [], failed: [], snapshot: this.snapshot() };
      }

      const selectedSet = action === 'resume'
        ? new Set((Array.isArray(request.resumeIds) ? request.resumeIds : []).filter(id => typeof id === 'string' && id.length > 0))
        : new Set<string>();

      const toResume = current.filter(item => selectedSet.has(item.sessionId));
      const toPause = current.filter(item => !selectedSet.has(item.sessionId));

      this.busy = true;
      this.lastError = null;
      this.emit();

      const resumedIds: string[] = [];
      const pausedIds: string[] = [];
      const failed: RecoveryResolveFailure[] = [];
      const remaining: InterruptedRecoveryItem[] = [];

      try {
        if (toPause.length > 0) {
          this.deps.activeTurnStore.recordDispositions(toPause, 'paused');
          for (const item of toPause) {
            pausedIds.push(item.sessionId);
            await this.deps.resumeLedger.completeRecovery(item.sessionId);
            this.deps.onPendingResolved?.(item.sessionId, 'paused');
          }
        }

        const resolvedForResume: InterruptedRecoveryItem[] = [];
        await Promise.all(toResume.map(async item => {
          try {
            if (this.deps.isWorking(item.sessionId)) {
              resolvedForResume.push(item);
              resumedIds.push(item.sessionId);
              await this.deps.resumeLedger.completeRecovery(item.sessionId);
              this.deps.log('resume-recovery', `skip continue ${item.sessionId}: already running`);
              return;
            }
            if (!this.deps.isRecoverable(item.sessionId)) {
              this.deps.activeTurnStore.recordDispositions([item], 'paused');
              pausedIds.push(item.sessionId);
              await this.deps.resumeLedger.completeRecovery(item.sessionId);
              return;
            }
            const history = await this.deps.activateHistory(item.sessionId);
            if (!historyHasUnsettledTail(history)) {
              resolvedForResume.push(item);
              resumedIds.push(item.sessionId);
              await this.deps.resumeLedger.completeRecovery(item.sessionId);
              this.deps.log('resume-recovery', `skip continue ${item.sessionId}: tail already settled`);
              return;
            }
            const reply = object(await this.deps.continueTurn(item.sessionId));
            if (reply?.ok === false) {
              const message = typeof reply.error === 'string' && reply.error.trim()
                ? reply.error.trim()
                : 'Failed to continue conversation';
              failed.push({ sessionId: item.sessionId, error: message });
              remaining.push({ ...item, error: message });
              this.deps.log('resume-recovery', `continue rejected for ${item.sessionId}: ${message}`);
              return;
            }
            resolvedForResume.push(item);
            resumedIds.push(item.sessionId);
            await this.deps.resumeLedger.completeRecovery(item.sessionId);
            this.deps.log('resume-recovery', `resumed by user confirmation: ${item.sessionId}`);
          } catch (error) {
            if (isTurnInProgressError(error)) {
              resolvedForResume.push(item);
              resumedIds.push(item.sessionId);
              await this.deps.resumeLedger.completeRecovery(item.sessionId);
              this.deps.log('resume-recovery', `already running ${item.sessionId}: treated as resumed`);
              return;
            }
            const message = error instanceof Error ? error.message : String(error);
            failed.push({ sessionId: item.sessionId, error: message });
            remaining.push({ ...item, error: message });
            this.deps.log('resume-recovery', `continue failed for ${item.sessionId}: ${message}`);
          }
        }));

        if (resolvedForResume.length > 0) {
          this.deps.activeTurnStore.recordDispositions(resolvedForResume, 'resumed');
          for (const item of resolvedForResume) {
            this.deps.onPendingResolved?.(item.sessionId, 'resumed');
          }
        }

        remaining.sort((a, b) => b.interruptedAtMs - a.interruptedAtMs || a.sessionId.localeCompare(b.sessionId));
        this.items = remaining;
        this.deps.activeTurnStore.savePendingRecords(
          remaining.map(item => ({
            sessionId: item.sessionId,
            reason: item.reason,
            interruptedAtMs: item.interruptedAtMs,
            tailTurnId: item.tailTurnId,
          })),
        );
        if (failed.length > 0) {
          this.lastError = failed[0]!.error;
        }
      } finally {
        this.busy = false;
        this.emit();
      }

      return {
        ok: true,
        resumedIds,
        pausedIds,
        failed,
        snapshot: this.snapshot(),
      };
    };

    const next = this.resolveQueue.then(run, run);
    this.resolveQueue = next.catch(() => {});
    return next;
  }
}
