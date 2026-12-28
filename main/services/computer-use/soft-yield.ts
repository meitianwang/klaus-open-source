import type { UserYieldInputSource } from './user-yield-watch';

export type SoftYieldCategory = 'pointer' | 'keyboard' | 'click';

export interface SoftYieldQuietPeriodsMs {
  pointer: number;
  keyboard: number;
  click: number;
}

export const DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS: Readonly<SoftYieldQuietPeriodsMs> = {
  pointer: 900,
  keyboard: 1800,
  click: 1600,
};

export const DEFAULT_SOFT_YIELD_ESCALATION_EVENTS = 3;
export const DEFAULT_SOFT_YIELD_ESCALATION_WINDOW_MS = 4000;
export const DEFAULT_SOFT_YIELD_ESCALATION_DURATION_MS = 2500;

export type SoftYieldRecordOutcome =
  | { outcome: 'ignored_self_focus' }
  | { outcome: 'soft_yield'; category: SoftYieldCategory; quietMs: number; untilMs: number; eventCount: number }
  | { outcome: 'escalated_hard_pause'; category: SoftYieldCategory; eventCount: number };

export interface SoftYieldStateSnapshot {
  active: boolean;
  category?: SoftYieldCategory;
  remainingMs: number;
  untilMs?: number;
  eventCount: number;
}

export interface SoftYieldControllerDependencies {
  /** Returns true when Klaus's own companion input surface holds focus. */
  isSelfCompanionFocused?(): boolean;
  /** Called when sustained user input escalates from soft yield to a hard pause. */
  onEscalateHardPause(sessionId: string, turnId: string, source: UserYieldInputSource): void;
  /** Called whenever soft-yield silence starts, extends, or auto-resumes. */
  onStateChange?(sessionId: string, snapshot: SoftYieldStateSnapshot): void;
  quietPeriodsMs?: Partial<SoftYieldQuietPeriodsMs>;
  escalationEvents?: number;
  escalationWindowMs?: number;
  escalationDurationMs?: number;
  now?(): number;
}

interface SessionYieldState {
  sessionId: string;
  turnId: string;
  category: SoftYieldCategory;
  untilMs: number;
  recentEventsMs: number[];
  timer?: NodeJS.Timeout;
  waiters: Set<() => void>;
}

/** Normalize raw native watcher sources onto the three soft-yield categories. */
export function categorizeYieldSource(source: UserYieldInputSource): SoftYieldCategory {
  if (source === 'keyboard') return 'keyboard';
  if (source === 'click' || source === 'wheel') return 'click';
  return 'pointer';
}

/**
 * Three-tier soft-yield controller for collaborative screen control.
 * Brief physical pointer nudges, keystrokes, or clicks pause automation only
 * for their respective quiet period and resume automatically once idle;
 * sustained user takeover escalates cleanly into a hard pause.
 */
export interface SoftYieldUserBusyState {
  composing: boolean;
  menuOpen: boolean;
}

export class SoftYieldController {
  private readonly sessions = new Map<string, SessionYieldState>();
  private readonly lastResumed = new Map<string, { category: SoftYieldCategory; resumedAtMs: number }>();
  private readonly pictureRequiredAfter = new Map<string, number>();
  private readonly userBusyWaiters = new Set<() => void>();
  private userBusy: SoftYieldUserBusyState = { composing: false, menuOpen: false };
  private readonly quietPeriods: SoftYieldQuietPeriodsMs;
  private readonly escalationEvents: number;
  private readonly escalationWindowMs: number;
  private readonly escalationDurationMs: number;

  constructor(private readonly deps: SoftYieldControllerDependencies) {
    this.quietPeriods = {
      pointer: Math.max(100, Math.min(10_000, Math.round(deps.quietPeriodsMs?.pointer ?? DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.pointer))),
      keyboard: Math.max(100, Math.min(10_000, Math.round(deps.quietPeriodsMs?.keyboard ?? DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.keyboard))),
      click: Math.max(100, Math.min(10_000, Math.round(deps.quietPeriodsMs?.click ?? DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.click))),
    };
    this.escalationEvents = Math.max(2, Math.min(20, Math.round(deps.escalationEvents ?? DEFAULT_SOFT_YIELD_ESCALATION_EVENTS)));
    this.escalationWindowMs = Math.max(500, Math.min(30_000, Math.round(deps.escalationWindowMs ?? DEFAULT_SOFT_YIELD_ESCALATION_WINDOW_MS)));
    this.escalationDurationMs = Math.max(500, Math.min(30_000, Math.round(deps.escalationDurationMs ?? DEFAULT_SOFT_YIELD_ESCALATION_DURATION_MS)));
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  quietPeriodFor(category: SoftYieldCategory): number {
    return this.quietPeriods[category];
  }

  /** Update the three quiet-period durations live when user preferences change. */
  updateQuietPeriods(partial: Partial<SoftYieldQuietPeriodsMs>): SoftYieldQuietPeriodsMs {
    if (typeof partial.pointer === 'number' && Number.isFinite(partial.pointer)) {
      this.quietPeriods.pointer = Math.max(300, Math.min(5000, Math.round(partial.pointer)));
    }
    if (typeof partial.keyboard === 'number' && Number.isFinite(partial.keyboard)) {
      this.quietPeriods.keyboard = Math.max(500, Math.min(6000, Math.round(partial.keyboard)));
    }
    if (typeof partial.click === 'number' && Number.isFinite(partial.click)) {
      this.quietPeriods.click = Math.max(500, Math.min(6000, Math.round(partial.click)));
    }
    return { ...this.quietPeriods };
  }

  /**
   * Hold automated OS actions while the user is composing in the companion input
   * or navigating an open companion menu, resuming automatically once cleared.
   */
  setUserBusy(next: Partial<SoftYieldUserBusyState>): SoftYieldUserBusyState {
    const wasBusy = this.userBusy.composing || this.userBusy.menuOpen;
    this.userBusy = {
      composing: typeof next.composing === 'boolean' ? next.composing : this.userBusy.composing,
      menuOpen: typeof next.menuOpen === 'boolean' ? next.menuOpen : this.userBusy.menuOpen,
    };
    const isBusy = this.userBusy.composing || this.userBusy.menuOpen;
    if (wasBusy && !isBusy) {
      for (const wake of [...this.userBusyWaiters]) wake();
      this.userBusyWaiters.clear();
    }
    return { ...this.userBusy };
  }

  isUserBusy(): boolean {
    return this.userBusy.composing || this.userBusy.menuOpen;
  }

  /** Stale-frame barrier: require a fresh screen observation captured after `timestampMs`. */
  markPictureRequiredAfter(sessionId: string, timestampMs: number = this.now()): number {
    const next = Math.max(this.pictureRequiredAfter.get(sessionId) ?? 0, timestampMs);
    this.pictureRequiredAfter.set(sessionId, next);
    return next;
  }

  pictureRequiredAfterFor(sessionId: string): number {
    return this.pictureRequiredAfter.get(sessionId) ?? 0;
  }

  isFrameFresh(sessionId: string, capturedAtMs: number): boolean {
    const barrier = this.pictureRequiredAfter.get(sessionId) ?? 0;
    return capturedAtMs >= barrier;
  }

  recordInput(sessionId: string, turnId: string, source: UserYieldInputSource): SoftYieldRecordOutcome {
    if (this.deps.isSelfCompanionFocused?.()) {
      return { outcome: 'ignored_self_focus' };
    }
    const nowMs = this.now();
    const category = categorizeYieldSource(source);
    const quietMs = this.quietPeriods[category];
    const existing = this.sessions.get(sessionId);
    const recent = (existing?.recentEventsMs ?? []).filter(ts => nowMs - ts <= this.escalationWindowMs);
    recent.push(nowMs);
    const spanMs = recent.length >= 2 ? nowMs - recent[0]! : 0;

    if (recent.length >= this.escalationEvents || spanMs >= this.escalationDurationMs) {
      this.clearSession(sessionId);
      this.deps.onEscalateHardPause(sessionId, turnId, source);
      return { outcome: 'escalated_hard_pause', category, eventCount: recent.length };
    }

    const untilMs = Math.max(existing?.untilMs ?? 0, nowMs + quietMs);
    const state: SessionYieldState = existing ?? {
      sessionId,
      turnId,
      category,
      untilMs,
      recentEventsMs: recent,
      waiters: new Set(),
    };
    state.turnId = turnId;
    state.category = category;
    state.untilMs = untilMs;
    state.recentEventsMs = recent;
    this.sessions.set(sessionId, state);
    this.markPictureRequiredAfter(sessionId, nowMs);
    this.scheduleResume(state, nowMs);
    this.deps.onStateChange?.(sessionId, this.snapshot(sessionId));
    return {
      outcome: 'soft_yield',
      category,
      quietMs,
      untilMs,
      eventCount: recent.length,
    };
  }

  /**
   * Short voice-activity soft-yield pause: holds automated OS actions briefly
   * when speech onset is detected so ambient noise or a quick cough auto-resumes
   * without destroying an in-flight batch; only confirmed new instructions or
   * explicit interrupts permanently preempt the batch.
   */
  recordVoiceYield(sessionId: string, turnId: string, quietMs = 1800): SoftYieldRecordOutcome {
    const nowMs = this.now();
    const boundedMs = Math.max(300, Math.min(5000, Math.round(quietMs)));
    const existing = this.sessions.get(sessionId);
    const untilMs = Math.max(existing?.untilMs ?? 0, nowMs + boundedMs);
    const state: SessionYieldState = existing ?? {
      sessionId,
      turnId,
      category: 'keyboard',
      untilMs,
      recentEventsMs: [nowMs],
      waiters: new Set(),
    };
    state.turnId = turnId;
    state.untilMs = untilMs;
    this.sessions.set(sessionId, state);
    this.markPictureRequiredAfter(sessionId, nowMs);
    this.scheduleResume(state, nowMs);
    this.deps.onStateChange?.(sessionId, this.snapshot(sessionId));
    return {
      outcome: 'soft_yield',
      category: state.category,
      quietMs: boundedMs,
      untilMs,
      eventCount: state.recentEventsMs.length,
    };
  }

  snapshot(sessionId: string): SoftYieldStateSnapshot {
    const state = this.sessions.get(sessionId);
    if (!state) return { active: false, remainingMs: 0, eventCount: 0 };
    const remainingMs = Math.max(0, state.untilMs - this.now());
    if (remainingMs <= 0) {
      this.finishQuietPeriod(sessionId);
      return { active: false, remainingMs: 0, eventCount: 0 };
    }
    return {
      active: true,
      category: state.category,
      remainingMs,
      untilMs: state.untilMs,
      eventCount: state.recentEventsMs.length,
    };
  }

  /**
   * Pause before sending an automated OS input while a soft-yield quiet period
   * is active, then resume smoothly as soon as the quiet window expires.
   */
  async waitIfYielding(sessionId: string, signal: AbortSignal): Promise<void> {
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
      if (this.isUserBusy()) {
        await new Promise<void>((resolve, reject) => {
          const onWake = (): void => {
            signal.removeEventListener('abort', onAbort);
            this.userBusyWaiters.delete(onWake);
            resolve();
          };
          const onAbort = (): void => {
            this.userBusyWaiters.delete(onWake);
            reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
          };
          this.userBusyWaiters.add(onWake);
          signal.addEventListener('abort', onAbort, { once: true });
        });
        continue;
      }
      const state = this.sessions.get(sessionId);
      if (!state) return;
      const remaining = state.untilMs - this.now();
      if (remaining <= 0) {
        this.finishQuietPeriod(sessionId);
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const onWake = (): void => {
          signal.removeEventListener('abort', onAbort);
          state.waiters.delete(onWake);
          resolve();
        };
        const onAbort = (): void => {
          state.waiters.delete(onWake);
          reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
        };
        state.waiters.add(onWake);
        signal.addEventListener('abort', onAbort, { once: true });
        this.scheduleResume(state, this.now());
      });
    }
  }

  /**
   * Returns the most recent auto-resumed soft-yield category for `sessionId`
   * if it finished within the last `windowMs` (default 2500ms). Used to align
   * Windows native presence thresholds after a 900ms pointer quiet period.
   */
  recentResumeGrace(sessionId: string, windowMs = 2500): { category: SoftYieldCategory; resumedAtMs: number } | undefined {
    const entry = this.lastResumed.get(sessionId);
    if (!entry) return undefined;
    const age = this.now() - entry.resumedAtMs;
    if (age < 0 || age > windowMs) {
      this.lastResumed.delete(sessionId);
      return undefined;
    }
    return { ...entry };
  }

  clearSession(sessionId: string): void {
    this.lastResumed.delete(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.sessions.delete(sessionId);
    for (const wake of [...state.waiters]) wake();
    state.waiters.clear();
    this.deps.onStateChange?.(sessionId, { active: false, remainingMs: 0, eventCount: 0 });
  }

  clearAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.clearSession(sessionId);
    }
  }

  private scheduleResume(state: SessionYieldState, nowMs: number): void {
    if (state.timer) clearTimeout(state.timer);
    const delay = Math.max(10, state.untilMs - nowMs);
    state.timer = setTimeout(() => {
      this.finishQuietPeriod(state.sessionId);
    }, delay);
    if (state.waiters.size === 0) state.timer.unref?.();
  }

  private finishQuietPeriod(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const nowMs = this.now();
    if (nowMs < state.untilMs) {
      this.scheduleResume(state, nowMs);
      return;
    }
    if (state.timer) clearTimeout(state.timer);
    this.sessions.delete(sessionId);
    this.lastResumed.set(sessionId, { category: state.category, resumedAtMs: nowMs });
    for (const wake of [...state.waiters]) wake();
    state.waiters.clear();
    this.deps.onStateChange?.(sessionId, { active: false, remainingMs: 0, eventCount: 0 });
  }
}
