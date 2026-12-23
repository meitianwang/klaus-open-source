import type { PowerSuspendSource } from '../app/log';
import { requireInterruptConfirmation } from '../sessions/turn-interrupt';
import { Cron } from 'croner';
import { presetRuntimePolicy } from '../../contracts/runtime-settings';
import type { Json } from '../ipc/contract';
import type { ClientEvent } from '../engine/protocol';
import { CRON_EXECUTION_MODES, CRON_PERMISSION_PRESETS, CronStore, type CronExecutionMode } from './cron-store';
import { shouldReportRun, type BotRunReport, type CronPermissionPreset } from './cron-store';
import { object, string, errorMessage, type JsonObject, type ServicePush } from './service-types';

export function nextScheduledSlot(schedule: string, timezone: string | null | undefined, after: number): number | null {
  if (!Number.isFinite(after) || !schedule.trim()) return null;
  let zone = timezone || undefined;
  try { if (zone) new Intl.DateTimeFormat('en', { timeZone: zone }).format(); } catch { zone = undefined; }
  let cron: Cron | undefined;
  try {
    cron = new Cron(schedule, { timezone: zone, mode: '5-or-6-parts', paused: true });
    return cron.nextRun(new Date(after))?.getTime() ?? null;
  } catch { return null; } finally { cron?.stop(); }
}
interface Outcome { status: 'success' | 'failed' | 'stopped'; error: string | null }
interface Running {
  task: JsonObject; runId: number; sessionId: string; startedAt: number; trigger: string;
  bound: boolean; cancelled: boolean; terminal: boolean; softError: string | null; reply: string;
  selfArchiveRequested: boolean;
  suppressOriginal?: boolean;
  sleepMs: number;
  sleepStartedAt: number | null;
  sleepAccountedUntil: number;
  turnIds: Set<string>;
  settle(outcome: Outcome): void; outcome: Promise<Outcome>; done: Promise<void>;
  ready: Promise<void>; readyResolve(): void; readyReject(error: unknown): void; interrupting?: Promise<void>;
}
export type ReusableSessionState = 'available' | 'missing' | 'archived';
export interface ReusedSessionConfig {
  runtimePolicyOverride: import('../../contracts/runtime-settings').RuntimePolicy;
  orchestrationModeOverride: boolean;
  ultraModeOverride: boolean;
  model?: string;
  thinking?: string;
  ownerBotId?: string | null;
}
export interface CronRuntimeDeps {
  store: CronStore;
  newSession(options: { title: string; runtimePolicyOverride: import('../../contracts/runtime-settings').RuntimePolicy; hostMetadata: JsonObject;
    orchestrationModeOverride?: boolean; ultraModeOverride?: boolean;
    localWorkdir?: string; workdir?: string | null; projectRoot?: string | null; workspaceId?: string | null }): Promise<Json>;
  resolveReusableSession?(sessionId: string): Promise<ReusableSessionState>;
  isSessionBusy?(sessionId: string): boolean;
  prepareReusedSession?(sessionId: string, config: ReusedSessionConfig): Promise<void> | void;
  send(sessionId: string, prompt: string, displayMetadata?: JsonObject): Promise<unknown>;
  interrupt(sessionId: string): Promise<unknown>;
  rendererId(engineId: string): string | undefined;
  push: ServicePush;
  log(message: string): void;
  deliver?(binding: Json, text: string): Promise<void>;
  archiveSession?(sessionId: string): Promise<void>;
  finished?(sessionId: string): void;
  notifyOutcome?(value: { sessionId: string; taskName: string; error: string | null; reply: string; status: 'success' | 'failed'; notificationPolicy?: string; hasChannelBinding?: boolean }): void;
  resolveBot?(botId: string): { id: string; name: string; tone: string; glyph: string; paused: boolean; botDir: string } | null;
  onBotRunStarted?(botId: string, run: { taskId: string; taskName: string; sessionId: string; triggerType: string; runId: number; startedAt: number }): void;
  onBotRunSettled?(botId: string, outcome: BotRunReport): void;
  duplicateBotNotifications?(): boolean;
  powerMonitor?: PowerSuspendSource;
  /** Quiet window after resume/time-jump before dispatching scheduled runs, avoiding transient dark-wake launches. */
  wakeSettleMs?: number;
  /** Minimum wall-clock jump between ticks treated as an unannounced sleep interval. */
  sleepJumpThresholdMs?: number;
  now?: () => number;
}

export const DEFAULT_CRON_WAKE_SETTLE_MS = 20_000;
export const DEFAULT_CRON_SLEEP_JUMP_THRESHOLD_MS = 30_000;

/** One clock and one run per task, sharing the desktop's sole engine owner. */
export class CronRuntime {
  private readonly running = new Map<string, Running>();
  private readonly settledTurns = new Map<string, boolean>();
  private readonly knownRunSessions = new Set<string>();
  private readonly startupInterruptedSessions = new Set<string>();
  private readonly now: () => number;
  private readonly wakeSettleMs: number;
  private readonly sleepJumpThresholdMs: number;
  private readonly jumpDetectionEnabled: boolean;
  private lastTick: number;
  private suspended = false;
  private wakeSettleUntil = 0;
  private wakeDeferFrom: number | null = null;
  private schedulingPaused = false;
  private readonly onSuspendListener = (): void => { this.handleSystemSuspend(); };
  private readonly onResumeListener = (): void => { this.handleSystemResume(); };
  private powerAttached = false;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private closePromise?: Promise<void>;
  constructor(private readonly deps: CronRuntimeDeps) {
    this.now = deps.now ?? Date.now;
    this.wakeSettleMs = Math.max(0, deps.wakeSettleMs ?? DEFAULT_CRON_WAKE_SETTLE_MS);
    this.sleepJumpThresholdMs = Math.max(2_000, deps.sleepJumpThresholdMs ?? DEFAULT_CRON_SLEEP_JUMP_THRESHOLD_MS);
    this.jumpDetectionEnabled = Boolean(deps.powerMonitor || deps.sleepJumpThresholdMs !== undefined);
    this.lastTick = this.now();
    if (deps.powerMonitor) {
      deps.powerMonitor.on('suspend', this.onSuspendListener);
      deps.powerMonitor.on('resume', this.onResumeListener);
      this.powerAttached = true;
    }
  }
  private detachPowerMonitor(): void {
    if (!this.powerAttached || !this.deps.powerMonitor) return;
    this.powerAttached = false;
    this.deps.powerMonitor.removeListener('suspend', this.onSuspendListener);
    this.deps.powerMonitor.removeListener('resume', this.onResumeListener);
  }
  private handleSystemSuspend(): void {
    if (this.closed || this.suspended) return;
    const at = this.now();
    this.suspended = true;
    this.wakeSettleUntil = 0;
    this.wakeDeferFrom ??= this.lastTick;
    for (const entry of this.running.values()) {
      if (!entry.terminal && entry.sleepStartedAt === null) {
        entry.sleepStartedAt = at;
      }
    }
    this.deps.log('scheduler: system suspended; deferring scheduled triggers until stable wake');
  }
  private handleSystemResume(): void {
    if (this.closed) return;
    const at = this.now();
    let maxSleepMs = 0;
    for (const entry of this.running.values()) {
      if (entry.sleepStartedAt !== null) {
        const delta = Math.max(0, at - entry.sleepStartedAt);
        entry.sleepMs += delta;
        entry.sleepStartedAt = null;
        entry.sleepAccountedUntil = Math.max(entry.sleepAccountedUntil, at);
        if (delta > maxSleepMs) maxSleepMs = delta;
      }
    }
    this.suspended = false;
    this.wakeDeferFrom ??= this.lastTick;
    this.lastTick = Math.max(this.lastTick, at);
    this.wakeSettleUntil = at + this.wakeSettleMs;
    this.deps.log(`scheduler: system resumed${maxSleepMs > 0 ? ` (paused=${maxSleepMs}ms)` : ''}; settling ${this.wakeSettleMs}ms before scheduled triggers`);
  }
  private finalizeSleepMs(entry: Running, finishedAt: number, totalDurationMs: number): number {
    let sleepMs = entry.sleepMs;
    if (entry.sleepStartedAt !== null) {
      sleepMs += Math.max(0, finishedAt - entry.sleepStartedAt);
      entry.sleepStartedAt = null;
    }
    return Math.min(totalDurationMs, Math.max(0, Math.round(sleepMs)));
  }
  start(): void {
    if (this.timer || this.closed) return;
    for (const sessionId of this.deps.store.recoverInterruptedRunSessions()) {
      this.startupInterruptedSessions.add(sessionId);
    }
    if (this.deps.onBotRunSettled) {
      for (const report of this.deps.store.pendingBotReports()) this.publishReport(report);
    }
    this.lastTick = this.now();
    this.timer = setInterval(() => {
      try { this.tick({ timerDriven: true }); } catch (error) { this.deps.log(`scheduler: ${errorMessage(error)}`); }
    }, 1000);
    this.timer.unref();
  }
  private publishReport(report: BotRunReport): void {
    try {
      this.deps.onBotRunSettled?.(report.botId, report);
    } catch (error) {
      this.deps.log(`Bot report ${report.runId} pending: ${errorMessage(error)}`);
    }
  }
  private suppressOriginal(entry: Running, outcome: Outcome): boolean {
    const botId = string(entry.task.botId).trim();
    if (!botId || !this.deps.resolveBot?.(botId)) return false;
    return !shouldReportRun({ ...outcome, notificationPolicy: string(entry.task.notificationPolicy) })
      || !this.deps.duplicateBotNotifications?.();
  }
  suppressCompletion(sessionId: string, failed: boolean, turnId?: string): boolean {
    const cached = turnId && this.settledTurns.get(`${sessionId}\0${turnId}`);
    if (typeof cached === 'boolean') return cached;
    const entry = [...this.running.values()].find(run => run.bound && run.sessionId === sessionId);
    if (turnId && entry?.turnIds.size && !entry.turnIds.has(turnId)) return false;
    if (!entry) return false;
    return entry.suppressOriginal ?? this.suppressOriginal(entry, { status: failed ? 'failed' : 'success', error: entry.softError });
  }
  wasInterruptedAtStartup(id: string): boolean {
    return Boolean(id && this.startupInterruptedSessions.has(id));
  }
  status(): JsonObject {
    return { running: [...this.running.keys()], nextRuns: Object.fromEntries(this.deps.store.listTasks().map(task => [string(task.id),
      task.enabled ? nextScheduledSlot(string(task.schedule), typeof task.timezone === 'string' ? task.timezone : null, this.now()) : null])) };
  }
  runningCount(): number {
    return this.running.size;
  }
  runningSessionIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.running.values()) {
      if (entry.bound && entry.sessionId) ids.push(entry.sessionId);
    }
    return ids;
  }
  pauseScheduling(): void {
    this.schedulingPaused = true;
  }
  resumeScheduling(): void {
    if (this.closed) return;
    this.schedulingPaused = false;
  }
  /** Wait for currently active runs to finish naturally within a bounded window. */
  async waitForIdle(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ drained: boolean; remaining: number; waitedMs: number }> {
    const started = this.now();
    const entries = [...this.running.values()];
    if (entries.length === 0) {
      return { drained: true, remaining: 0, waitedMs: 0 };
    }
    if (timeoutMs <= 0 || signal?.aborted) {
      return { drained: false, remaining: this.running.size, waitedMs: 0 };
    }
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const allSettled = Promise.allSettled(entries.map(entry => entry.done)).then(() => true);
    const bounded = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      if (signal) {
        onAbort = () => resolve(false);
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      await Promise.race([allSettled, bounded]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
    return {
      drained: this.running.size === 0,
      remaining: this.running.size,
      waitedMs: Math.max(0, this.now() - started),
    };
  }
  private rememberRunSession(id: string): void {
    if (!id) return;
    this.knownRunSessions.delete(id);
    this.knownRunSessions.add(id);
    if (this.knownRunSessions.size > 512) {
      this.knownRunSessions.delete(this.knownRunSessions.values().next().value!);
    }
  }
  isRunSession(id: string): boolean {
    if (!id) return false;
    if ([...this.running.values()].some(entry => entry.bound && entry.sessionId === id)) return true;
    if (this.knownRunSessions.has(id)) return true;
    if (this.deps.store.hasRunSession?.(id)) {
      this.rememberRunSession(id);
      return true;
    }
    return false;
  }
  requestSelfArchive(sessionId: string, archived: boolean): boolean {
    if (!sessionId) return false;
    const entry = [...this.running.values()].find(run => run.bound && run.sessionId === sessionId && !run.terminal);
    if (!entry) return false;
    entry.selfArchiveRequested = archived;
    return true;
  }
  tick(options?: { timerDriven?: boolean }): void {
    if (this.closed || this.schedulingPaused || this.suspended) return;
    const now = this.now(), from = this.lastTick;
    if (now < this.wakeSettleUntil) {
      if (now > from) this.lastTick = now;
      return;
    }
    if (this.wakeSettleUntil === 0 && now > from && (options?.timerDriven || this.jumpDetectionEnabled)
      && now - from >= this.sleepJumpThresholdMs) {
      for (const entry of this.running.values()) {
        if (entry.terminal || entry.sleepStartedAt !== null) continue;
        const jumpStart = Math.max(from + 1000, entry.startedAt, entry.sleepAccountedUntil);
        if (now > jumpStart) {
          entry.sleepMs += now - jumpStart;
          entry.sleepAccountedUntil = now;
        }
      }
      this.wakeDeferFrom ??= from;
      this.lastTick = now;
      if (this.wakeSettleMs > 0) {
        this.wakeSettleUntil = now + this.wakeSettleMs;
        this.deps.log(`scheduler: clock jump ${now - from}ms detected; settling ${this.wakeSettleMs}ms before scheduled triggers`);
        return;
      }
    }
    // Advance even when every task is busy, so missed slots do not queue a second run.
    if (this.wakeDeferFrom === null && now <= from) return;
    const scanFrom = this.wakeDeferFrom !== null ? Math.min(from, this.wakeDeferFrom) : from;
    this.wakeDeferFrom = null;
    this.wakeSettleUntil = 0;
    this.lastTick = Math.max(from, now);
    for (const task of this.deps.store.listTasks()) {
      if (task.enabled !== true || this.running.has(string(task.id))) continue;
      const botId = typeof task.botId === 'string' && task.botId.trim() ? task.botId.trim() : null;
      if (botId && this.deps.resolveBot?.(botId)?.paused === true) continue;
      const next = nextScheduledSlot(string(task.schedule), typeof task.timezone === 'string' ? task.timezone : null, Math.max(scanFrom, Number(task.createdAt) || scanFrom));
      if (next !== null && next <= now) {
        const boundId = task.reuseSession === true && typeof task.sessionId === 'string' ? task.sessionId.trim() : '';
        if (boundId && this.deps.isSessionBusy?.(boundId) === true) {
          this.deps.log(`task=${string(task.id)} skipped: bound session ${boundId} is busy`);
          continue;
        }
        this.execute(task, 'scheduled');
      }
    }
  }
  async runNow(id: string): Promise<JsonObject> {
    let task: JsonObject | null;
    try { task = this.deps.store.getTask(id); } catch (error) { return { ok: false, error: errorMessage(error) }; }
    if (this.closed || !task || this.running.has(id)) return { ok: false, error: 'task not found or already running' };
    const boundId = task.reuseSession === true && typeof task.sessionId === 'string' ? task.sessionId.trim() : '';
    if (boundId && this.deps.isSessionBusy?.(boundId) === true) {
      return { ok: false, error: 'The bound conversation is currently busy. Try again after the active turn finishes.' };
    }
    const entry = this.execute(task, 'manual');
    try {
      await entry.ready;
      return entry.cancelled ? { ok: false, error: 'Task startup was cancelled' } : { ok: true, sessionId: entry.sessionId };
    } catch (error) {
      await entry.done.catch(() => {});
      return { ok: false, error: errorMessage(error) };
    }
  }
  private execute(task: JsonObject, trigger: string): Running {
    if (this.running.size >= 32) throw new Error('Too many scheduled tasks are running');
    const taskId = string(task.id), name = string(task.name) || taskId;
    const startedAt = this.now();
    const row = this.deps.store.createRun(taskId, name, trigger, string(task.botId).trim(), string(task.notificationPolicy), startedAt);
    let settle!: (outcome: Outcome) => void;
    const outcome = new Promise<Outcome>(resolve => { settle = resolve; });
    let readyResolve!: () => void, readyReject!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    void ready.catch(() => {});
    const entry: Running = { task, ...row, startedAt, turnIds: new Set(), trigger, bound: false, cancelled: false,
      terminal: false, softError: null, reply: '', selfArchiveRequested: false,
      sleepMs: 0, sleepStartedAt: this.suspended ? startedAt : null, sleepAccountedUntil: startedAt,
      settle, outcome, done: Promise.resolve(), ready, readyResolve, readyReject };
    this.running.set(taskId, entry);
    // Runs carry no wall-clock deadline: a scheduled run lives until its session
    // settles (turn done, interrupt, terminal api error, auth failure or engine
    // exit). Orphaned run rows are reclaimed by recoverInterruptedRuns at start
    // and by reapStaleRuns once they age past a day.
    entry.done = this.drive(entry);
    void entry.done.catch(error => this.deps.log(`run ${row.runId}: ${errorMessage(error)}`));
    return entry;
  }
  async cancelTask(id: string): Promise<string | null> {
    const entry = this.running.get(id);
    if (!entry) return null;
    await this.cancel(entry, { status: 'stopped', error: null });
    await entry.done;
    return entry.bound ? entry.sessionId : null;
  }
  private settle(entry: Running, outcome: Outcome): void {
    if (entry.terminal) return;
    // Capture the setting once for the chat projection and the later cron notification.
    const suppress = this.suppressOriginal(entry, outcome);
    entry.suppressOriginal = suppress;
    if (entry.turnIds.size) {
      for (const id of entry.turnIds) this.settledTurns.set(`${entry.sessionId}\0${id}`, suppress);
      while (this.settledTurns.size > 2048) this.settledTurns.delete(this.settledTurns.keys().next().value!);
    }
    entry.terminal = true; entry.settle(outcome);
  }
  private async cancel(entry: Running, outcome: Outcome): Promise<void> {
    if (entry.terminal) return entry.interrupting;
    entry.cancelled = true;
    this.settle(entry, outcome);
    if (entry.bound) {
      entry.interrupting = this.deps.interrupt(entry.sessionId).then(result => requireInterruptConfirmation(result)).catch(error => this.deps.log(`interrupt ${entry.sessionId}: ${errorMessage(error)}`));
      await entry.interrupting;
    }
  }
  private async drive(entry: Running): Promise<void> {
    const taskId = string(entry.task.id), taskName = string(entry.task.name) || taskId;
    const permissionPreset = entry.task.permissionPreset as CronPermissionPreset;
    const workdir = typeof entry.task.workdir === 'string' && entry.task.workdir ? entry.task.workdir : null;
    const workspaceId = typeof entry.task.workspaceId === 'string' && entry.task.workspaceId ? entry.task.workspaceId : null;
    let result: Outcome;
    try {
      if (typeof permissionPreset !== 'string' || !CRON_PERMISSION_PRESETS.includes(permissionPreset)) {
        throw new Error(`Scheduled task ${taskId} has an invalid permission preset.`);
      }
      const executionMode = (entry.task.executionMode ?? 'default') as CronExecutionMode;
      if (!CRON_EXECUTION_MODES.includes(executionMode)) {
        throw new Error(`Scheduled task ${taskId} has an invalid execution mode.`);
      }
      const orchestrationModeOverride = executionMode === 'orchestrate';
      const ultraModeOverride = executionMode === 'parallel';
      const rawBotId = typeof entry.task.botId === 'string' && entry.task.botId.trim() ? entry.task.botId.trim() : null;
      const ownerBot = rawBotId ? (this.deps.resolveBot?.(rawBotId) ?? null) : null;
      const reuseSession = entry.task.reuseSession === true;
      const candidateSessionId = reuseSession && typeof entry.task.sessionId === 'string' && entry.task.sessionId.trim()
        ? entry.task.sessionId.trim()
        : null;
      let reusedSessionId: string | null = null;
      if (candidateSessionId) {
        const state = this.deps.resolveReusableSession ? await this.deps.resolveReusableSession(candidateSessionId) : 'available';
        if (state === 'available') {
          if (this.deps.isSessionBusy?.(candidateSessionId) === true) {
            throw new Error('The bound conversation is currently busy. Try again after the active turn finishes.');
          }
          await this.deps.prepareReusedSession?.(candidateSessionId, {
            runtimePolicyOverride: presetRuntimePolicy(permissionPreset),
            orchestrationModeOverride,
            ultraModeOverride,
            ...(typeof entry.task.model === 'string' && entry.task.model ? { model: entry.task.model } : {}),
            ...(typeof entry.task.thinking === 'string' && entry.task.thinking ? { thinking: entry.task.thinking } : {}),
            ownerBotId: ownerBot ? ownerBot.id : rawBotId,
          });
          reusedSessionId = candidateSessionId;
        } else {
          this.deps.log(`task=${taskId}: bound session ${candidateSessionId} is ${state}; starting a new conversation`);
          this.deps.store.clearTaskSession(taskId, candidateSessionId);
        }
      }
      if (reusedSessionId) {
        entry.sessionId = reusedSessionId;
      } else {
        const row = object(await this.deps.newSession({ title: taskName, runtimePolicyOverride: presetRuntimePolicy(permissionPreset),
          orchestrationModeOverride, ultraModeOverride,
          ...(workspaceId ? { workspaceId } : workdir ? { workdir, projectRoot: workdir } : ownerBot ? { localWorkdir: ownerBot.botDir } : {}),
          hostMetadata: { threadSource: 'automation',
            ...(ownerBot ? {
              initiatedByBotId: ownerBot.id,
              initiatedByBotName: ownerBot.name,
              initiatedByBotTone: ownerBot.tone,
              initiatedByBotGlyph: ownerBot.glyph,
            } : {}),
            automation: {
              taskId, taskName, runId: entry.runId, triggerType: entry.trigger, executionMode,
              ...(ownerBot ? { botId: ownerBot.id } : rawBotId ? { botId: rawBotId } : {}),
              ...(typeof entry.task.thinking === 'string' && entry.task.thinking ? { thinking: entry.task.thinking } : {}),
              ...(typeof entry.task.model === 'string' && entry.task.model ? { model: entry.task.model } : {}),
            } } }));
        if (!string(row.id)) throw new Error('The scheduler did not receive a session identity');
        entry.sessionId = string(row.id);
        if (reuseSession) this.deps.store.setTaskSession(taskId, entry.sessionId, entry.task);
      }
      entry.bound = true;
      this.rememberRunSession(entry.sessionId);
      this.deps.store.bindSession(entry.runId, entry.sessionId);
      if (rawBotId) {
        this.deps.onBotRunStarted?.(rawBotId, {
          runId: entry.runId,
          startedAt: entry.startedAt,
          taskId,
          taskName,
          sessionId: entry.sessionId,
          triggerType: entry.trigger,
        });
      }
      entry.readyResolve();
      if (entry.cancelled || this.closed) await this.cancel(entry, { status: 'stopped', error: null });
      // The display snapshot rides the send so the turn's user row carries its
      // scheduled-task provenance in the live frame AND in the replayed history:
      // the engine persists it as the provider-invisible metadata row, and no
      // composer exists on this path to render an optimistic bubble of its own.
      else await this.deps.send(entry.sessionId, string(entry.task.prompt), {
        origin: 'automation', taskId, taskName, runId: entry.runId, triggerType: entry.trigger,
      });
      result = await entry.outcome;
      await entry.interrupting;
    } catch (error) {
      entry.readyReject(error);
      this.settle(entry, { status: 'failed', error: errorMessage(error) });
      result = await entry.outcome;
      await entry.interrupting;
    }
    try {
      const finishedAt = this.now();
      const durationMs = Math.max(0, finishedAt - entry.startedAt);
      const sleepMs = this.finalizeSleepMs(entry, finishedAt, durationMs);
      this.deps.store.finishRun(entry.runId, result.status, durationMs, result.error, entry.reply, sleepMs);
      const botId = string(entry.task.botId).trim();
      const suppress = entry.suppressOriginal;
      if (botId) {
        this.publishReport({
          botId, taskId, taskName, runId: entry.runId, sessionId: entry.bound ? entry.sessionId : '',
          startedAt: entry.startedAt, ...(sleepMs > 0 ? { sleepMs } : {}), ...result, reply: entry.reply.slice(-4000), notificationPolicy: string(entry.task.notificationPolicy),
        });
      }
      if (entry.task.deleteAfterRun === true) this.deps.store.disableTask(taskId);
      // Manual startup failures already return `{ ok: false, error }` directly to
      // the caller (`runNow`), so pushing `cron:failed` as well would trigger a
      // duplicate error toast alongside the caller's own error notice.
      if (!suppress && result.error && !(entry.trigger === 'manual' && !entry.bound)) this.deps.push('cron:failed', { sessionId: entry.sessionId, taskId, taskName,
        detail: result.error.split('\n')[0] ?? '', soft: result.status === 'success',
        ...(typeof entry.task.model === 'string' && entry.task.model ? { model: entry.task.model } : {}) });
      let selfArchived = false;
      if (entry.selfArchiveRequested && entry.bound && result.status === 'success' && !result.error) {
        try {
          await this.deps.archiveSession?.(entry.sessionId);
          selfArchived = true;
        } catch (error) {
          this.deps.log(`run ${entry.runId} self-archive failed: ${errorMessage(error)}`);
        }
      }
      this.deps.log(`run ${entry.runId} task=${taskId} status=${result.status}${sleepMs > 0 ? ` sleepMs=${sleepMs}` : ''}${selfArchived ? ' archived=true' : ''}`);
      if (!suppress && !this.closed && result.status !== 'stopped' && !selfArchived && (!botId || entry.bound)) {
        this.deps.notifyOutcome?.({ sessionId: entry.sessionId, taskName, status: result.status, error: result.error, reply: entry.reply || (botId ? taskName : ''),
          notificationPolicy: typeof entry.task.notificationPolicy === 'string' ? entry.task.notificationPolicy : undefined,
          hasChannelBinding: Boolean(entry.task.channelBinding) });
      }
      if (entry.task.channelBinding && result.status !== 'stopped' && !selfArchived) {
        const text = result.status === 'failed' ? `Scheduled task ${taskName} failed: ${result.error}` : entry.reply.trim();
        if (text && this.deps.deliver) await this.deps.deliver(entry.task.channelBinding, text);
        else if (text) this.deps.log(`run ${entry.runId}: messaging channel delivery is unavailable`);
      }
    } finally {
      this.running.delete(taskId);
      if (entry.bound) this.deps.finished?.(entry.sessionId);
    }
  }
  observeChat(events: Json[]): void {
    for (const raw of events) {
      const event = object(raw), entry = [...this.running.values()].find(run => run.bound && run.sessionId === event.sessionId);
      if (!entry || entry.terminal) continue;
      const turnId = string(event.turnId);
      if (turnId && (this.settledTurns.has(`${entry.sessionId}\0${turnId}`) || entry.turnIds.size && !entry.turnIds.has(turnId))) continue;
      if (turnId && (event.type === 'done' || event.type === 'api_error' && event.terminal === true)) entry.turnIds.add(turnId);
      if (event.type === 'api_error' && event.terminal === true) this.settle(entry, { status: 'failed', error: string(event.error) || 'Engine turn failed' });
      else if (event.type === 'auth_required') this.settle(entry, { status: 'failed', error: string(event.reason) || 'Authentication required' });
      else if (event.type === 'interrupted') this.settle(entry, { status: 'stopped', error: null });
      else if (event.type === 'done') this.settle(entry, { status: 'success', error: entry.softError });
    }
  }
  observeEngine(event: ClientEvent): void {
    if (event.type === 'streamClosed') {
      for (const entry of this.running.values()) this.settle(entry, { status: 'failed', error: 'Engine process exited mid-run' });
      return;
    }
    if (event.type !== 'productEvent' || (event.method !== 'item/completed' && event.method !== 'turn/started')) return;
    const params = object(event.params), id = this.deps.rendererId(string(params.sessionId));
    const entry = [...this.running.values()].find(run => run.bound && run.sessionId === id);
    if (!entry || entry.terminal) return;
    const ids = [params.submissionId, params.turnId, object(params.detail).turnId].map(value => string(value)).filter(Boolean);
    if (ids.some(alias => this.settledTurns.has(`${id}\0${alias}`))) return;
    if (event.method === 'turn/started') {
      for (const alias of ids) entry.turnIds.add(alias);
      return;
    }
    if (ids.length && entry.turnIds.size && !ids.some(alias => entry.turnIds.has(alias))) return;
    const item = object(params.item), result = object(item.result);
    if (item.type === 'agent_message' && string(item.text).trim()) entry.reply = string(item.text).slice(-100_000);
    if (['tool_call', 'command_execution'].includes(string(item.type)) && (item.status === 'failed' || item.error != null
      || (typeof item.exitCode === 'number' && item.exitCode !== 0) || (typeof result.exitCode === 'number' && result.exitCode !== 0))) {
      entry.softError = `${string(item.toolName) || 'tool'}: ${string(item.error) || string(item.aggregatedOutput) || 'Tool execution failed'}`.split('\n')[0]!.slice(0, 240);
    }
  }
  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      this.closed = true;
      this.schedulingPaused = true;
      this.detachPowerMonitor();
      if (this.timer) clearInterval(this.timer);
      const entries = [...this.running.values()];
      await Promise.all(entries.map(entry => this.cancel(entry, { status: 'stopped', error: null })));
      await Promise.all(entries.map(entry => entry.done));
    })();
  }
}
