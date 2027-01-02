import { randomUUID } from 'node:crypto';
import type { Json } from '../../ipc/contract';
import { resolveModelVisionCapability, type CustomModelCapabilityRow } from './fast-track';

export const QUOTA_GUARD_DEFAULT_INTERVAL_MS = 60_000;
export const QUOTA_GUARD_DEFAULT_PAUSE_PERCENT = 50;
export const QUOTA_GUARD_DEFAULT_SESSION_BUDGET_MINUTES = 30;
export const QUOTA_GUARD_DEFAULT_SESSION_BUDGET_TOKENS = 200_000;
export const QUOTA_GUARD_NOTICE_STEPS = [10, 20, 30, 40] as const;
export const QUOTA_GUARD_POST_ACK_STEPS = [60, 70, 80, 90] as const;
export const QUOTA_GUARD_PAUSE_MESSAGE =
  'Screen control paused because the active model usage reached the configured protection threshold. Wait for user confirmation before continuing.';

export type QuotaGuardDecision = 'continue' | 'continue_with_mic' | 'switch_model' | 'stop';

export interface QuotaGuardCandidate {
  modelRef: string;
  source: string;
  modelId: string;
  remainingPercent?: number;
  quotaAvailable: boolean;
  supportsVision?: boolean;
}

export interface QuotaGuardNoticeEvent {
  sessionId: string;
  source: string;
  modelId?: string;
  usedPercent: number;
  thresholdPercent: number;
  estimated: boolean;
  windowLabel?: string;
  resetsAt?: string;
  kind: 'threshold' | 'post_ack' | 'auto_switched' | 'same_source_alternate';
  switchedTo?: string;
  autoDismissMs: number;
}

export interface QuotaGuardPromptEvent {
  promptId: string;
  sessionId: string;
  turnId?: string;
  source: string;
  modelId?: string;
  usedPercent: number;
  pausePercent: number;
  exhausted: boolean;
  estimated: boolean;
  windowLabel?: string;
  resetsAt?: string;
  voiceMuted: boolean;
  fallbackQueueEnabled: boolean;
  candidates: QuotaGuardCandidate[];
}

export interface QuotaGuardPolicySnapshot {
  quotaGuardEnabled: boolean;
  quotaPausePercent: 0 | 30 | 50 | 70;
  sessionBudgetMinutes: number;
  fallbackQueueEnabled: boolean;
  fallbackQueue: string[];
}

export interface QuotaGuardDependencies {
  policy(sessionId?: string): QuotaGuardPolicySnapshot;
  activeModel(sessionId: string): { source: string; modelId: string; supportsVision?: boolean } | undefined;
  queryUsage(sessionId: string, options: { source: string; force?: boolean }): Promise<Json>;
  customModels?(): Promise<readonly CustomModelCapabilityRow[]> | readonly CustomModelCapabilityRow[];
  hasSameSourceAlternateAccount?(source: string, rawUsage?: Json): Promise<boolean> | boolean;
  pauseControl(sessionId: string, turnId: string | undefined, message: string): Promise<void> | void;
  resumeControl?(sessionId: string, turnId: string | undefined): Promise<void> | void;
  stopControl?(sessionId: string, turnId: string | undefined, message?: string): Promise<void> | void;
  muteMicrophone?(sessionId: string): Promise<boolean> | boolean;
  unmuteMicrophone?(sessionId: string): Promise<boolean> | boolean;
  switchSessionModel?(sessionId: string, modelRef: string): Promise<boolean> | boolean;
  onNotice?(notice: QuotaGuardNoticeEvent): void;
  onPrompt?(prompt: QuotaGuardPromptEvent): void;
  onPromptResolved?(promptId: string, decision: QuotaGuardDecision, targetModel?: string): void;
  onAuditSwitch?(entry: { sessionId: string; turnId?: string; fromRef: string; toRef: string; automatic: boolean }): void;
  intervalMs?: number;
  sessionBudgetTokens?: number;
  now?: () => number;
  log?(message: string): void;
}

interface ExtractedQuota {
  quotaAvailable: boolean;
  usedPercent?: number;
  windowId?: string;
  windowLabel?: string;
  resetsAt?: string;
}

interface WatchedSession {
  sessionId: string;
  turnId?: string;
  startedAtMs: number;
  estimatedTokens: number;
  requireVision: boolean;
  timer?: ReturnType<typeof setInterval>;
  inFlight: boolean;
}

interface PendingPrompt {
  event: QuotaGuardPromptEvent;
  cycleKey: string;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Extract the tightest usage percentage from any of the 15 `UsageService`
 * provider snapshot shapes (percentage windows, credit pools, or API-only).
 */
export function extractTightestQuota(rawSnapshot: unknown): ExtractedQuota {
  const root = asObject(rawSnapshot);
  const snapshot = Object.hasOwn(root, 'snapshot') ? asObject(root.snapshot) : root;
  const provider = asObject(snapshot.provider);
  if (provider.state !== 'ok' || provider.quotaAvailable === false) {
    return { quotaAvailable: false };
  }

  let best: ExtractedQuota = { quotaAvailable: false };
  const consider = (usedPercent: number, windowId: string, windowLabel?: string, resetsAt?: string): void => {
    const clamped = clampPercent(usedPercent);
    if (!best.quotaAvailable || clamped > (best.usedPercent ?? -1)) {
      best = {
        quotaAvailable: true,
        usedPercent: clamped,
        windowId,
        ...(windowLabel ? { windowLabel } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      };
    }
  };

  if (Array.isArray(provider.windows)) {
    for (let i = 0; i < provider.windows.length; i++) {
      const win = asObject(provider.windows[i]);
      const rawUsed = typeof win.usedPercent === 'number'
        ? win.usedPercent
        : typeof win.utilization === 'number'
          ? win.utilization
          : undefined;
      if (rawUsed === undefined || !Number.isFinite(rawUsed)) continue;
      const windowId = typeof win.id === 'string' && win.id
        ? win.id
        : typeof win.key === 'string' && win.key
          ? win.key
          : typeof win.label === 'string' && win.label
            ? win.label
            : `window_${i}`;
      const windowLabel = typeof win.label === 'string' && win.label ? win.label : windowId;
      const resetsAt = typeof win.resetsAt === 'string' && win.resetsAt
        ? win.resetsAt
        : typeof win.resetAt === 'string' && win.resetAt
          ? win.resetAt
          : undefined;
      consider(rawUsed, windowId, windowLabel, resetsAt);
    }
  }

  for (const poolKey of ['credits', 'orgCredits'] as const) {
    const pool = asObject(provider[poolKey]);
    if (typeof pool.usedPercent === 'number' && Number.isFinite(pool.usedPercent)) {
      const resetsAt = typeof pool.resetsAt === 'string' ? pool.resetsAt : undefined;
      consider(pool.usedPercent, poolKey, poolKey, resetsAt);
      continue;
    }
    const used = typeof pool.used === 'number' ? pool.used : undefined;
    const total = typeof pool.total === 'number'
      ? pool.total
      : typeof pool.limit === 'number'
        ? pool.limit
        : undefined;
    if (used !== undefined && total !== undefined && total > 0) {
      const resetsAt = typeof pool.resetsAt === 'string' ? pool.resetsAt : undefined;
      consider((used / total) * 100, poolKey, poolKey, resetsAt);
    }
  }

  return best;
}

/**
 * Inspect a read-only `UsageService.query` snapshot for a multi-account source
 * (such as Claude subscription or Antigravity) and report whether any
 * non-current account in the same source still has remaining quota (< 100%).
 * Never triggers logins, token refreshes, or global account switches.
 */
export function hasSameSourceAlternateAccountInSnapshot(rawSnapshot: unknown): boolean {
  const root = asObject(rawSnapshot);
  const snapshot = Object.hasOwn(root, 'snapshot') ? asObject(root.snapshot) : root;
  const provider = asObject(snapshot.provider);
  const accounts = Array.isArray(provider.accounts) ? provider.accounts : [];
  if (accounts.length <= 1) return false;
  for (let i = 0; i < accounts.length; i++) {
    const row = asObject(accounts[i]);
    const isCurrent = typeof row.isCurrent === 'boolean' ? row.isCurrent : i === 0;
    if (isCurrent) continue;
    if (row.state !== 'ok') continue;
    const quota = extractTightestQuota({ provider: row });
    if (quota.quotaAvailable && quota.usedPercent !== undefined && quota.usedPercent < 100) {
      return true;
    }
  }
  return false;
}

function defaultModelForSource(source: string, provider: Record<string, unknown>): string | undefined {
  if (source === 'custom' && Array.isArray(provider.models)) {
    for (const raw of provider.models) {
      const row = asObject(raw);
      if (typeof row.model === 'string' && row.model.trim()) return row.model.trim();
      if (typeof row.name === 'string' && row.name.trim()) return row.name.trim();
    }
  }
  if (typeof provider.defaultModel === 'string' && provider.defaultModel.trim()) {
    return provider.defaultModel.trim();
  }
  const fallbackIds: Record<string, string> = {
    subscription: 'claude-sonnet-4-5',
    codex: 'gpt-5',
    antigravity: 'gemini-2.5-flash',
    gemini: 'gemini-2.5-flash',
    kimi: 'kimi-k2.5',
    zhipu: 'glm-4.5v',
    minimax: 'MiniMax-M1',
    qoder: 'qoder-default',
    workbuddy: 'workbuddy-default',
    qwenwork: 'qwen-vl-max',
    cursor: 'claude-4-sonnet',
    trae: 'trae-default',
    kiro: 'claude-sonnet-4',
    bailian: 'qwen-vl-max',
    ark: 'doubao-1-5-vision-pro',
  };
  return fallbackIds[source];
}

/**
 * Long-running Computer Use quota protection and explicit fallback coordinator.
 *
 * - Runs read-only `UsageService` probes on activation and every 60 s while active.
 * - Emits non-blocking 10%/20%/30%/40% light notices.
 * - On the first crossing of `quotaPausePercent` (default 50%) in a window cycle:
 *   pauses screen control, mutes an active voice call microphone, collects up to
 *   4 read-only candidate sources with remaining allowance, and prompts the user.
 * - After the user confirms continuation for that `(source, windowId, resetsAt)`
 *   cycle, 60%/70%/80%/90% emit light notices only and never pause again.
 * - Enforces cross-model consent: never silently switches to a different model
 *   unless `fallbackQueueEnabled` is explicitly enabled and a valid candidate in
 *   `fallbackQueue` has available allowance and matching vision capability.
 */
export class ComputerUseQuotaGuard {
  private readonly watched = new Map<string, WatchedSession>();
  private readonly notifiedSteps = new Map<string, Set<number>>();
  private readonly acknowledgedCycles = new Set<string>();
  private readonly pendingPrompts = new Map<string, PendingPrompt>();
  private closed = false;

  constructor(private readonly deps: QuotaGuardDependencies) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** Begin or refresh monitoring for an active Computer Use session. */
  startSession(sessionId: string, turnId?: string, requireVision = true): void {
    if (this.closed || !sessionId) return;
    const existing = this.watched.get(sessionId);
    if (existing) {
      existing.turnId = turnId ?? existing.turnId;
      existing.requireVision = requireVision;
      return;
    }
    const intervalMs = Math.max(50, this.deps.intervalMs ?? QUOTA_GUARD_DEFAULT_INTERVAL_MS);
    const entry: WatchedSession = {
      sessionId,
      turnId,
      startedAtMs: this.now(),
      estimatedTokens: 0,
      requireVision,
      inFlight: false,
    };
    entry.timer = setInterval(() => {
      void this.checkSession(sessionId).catch(error => this.deps.log?.(`quota-guard tick failed: ${String(error)}`));
    }, intervalMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    this.watched.set(sessionId, entry);
    void this.checkSession(sessionId).catch(error => this.deps.log?.(`quota-guard initial check failed: ${String(error)}`));
  }

  /** Record estimated local token usage for API sources that expose no quota endpoint. */
  noteEstimatedTokens(sessionId: string, tokens: number): void {
    const entry = this.watched.get(sessionId);
    if (!entry || !Number.isFinite(tokens) || tokens <= 0) return;
    entry.estimatedTokens += Math.round(tokens);
  }

  /** Stop monitoring when a turn finishes or the session releases Computer Use. */
  stopSession(sessionId: string): void {
    const entry = this.watched.get(sessionId);
    if (!entry) return;
    if (entry.timer) clearInterval(entry.timer);
    this.watched.delete(sessionId);
  }

  activePrompt(sessionId?: string): QuotaGuardPromptEvent | undefined {
    for (const pending of this.pendingPrompts.values()) {
      if (!sessionId || pending.event.sessionId === sessionId) return pending.event;
    }
    return undefined;
  }

  /** Perform one read-only quota check for an active watched session. */
  async checkSession(sessionId: string): Promise<void> {
    if (this.closed) return;
    const entry = this.watched.get(sessionId);
    if (!entry || entry.inFlight) return;
    const policy = this.deps.policy(sessionId);
    if (!policy.quotaGuardEnabled) return;
    const active = this.deps.activeModel(sessionId);
    if (!active?.source) return;

    // Wait while a confirmation prompt for this session is already open.
    if (this.activePrompt(sessionId)) return;

    entry.inFlight = true;
    try {
      let raw: Json;
      try {
        raw = await this.deps.queryUsage(sessionId, { source: active.source });
      } catch (error) {
        this.deps.log?.(`quota-guard usage query failed for ${active.source}: ${String(error)}`);
        return;
      }
      if (this.closed || !this.watched.has(sessionId)) return;

      const extracted = extractTightestQuota(raw);
      let usedPercent: number;
      let estimated = false;
      let windowId: string;
      let windowLabel: string | undefined;
      let resetsAt: string | undefined;

      if (extracted.quotaAvailable && extracted.usedPercent !== undefined) {
        usedPercent = extracted.usedPercent;
        windowId = extracted.windowId ?? 'primary';
        windowLabel = extracted.windowLabel;
        resetsAt = extracted.resetsAt;
      } else {
        // Sources without a live quota endpoint (e.g. custom API) degrade to
        // local session elapsed time / estimated token budget.
        estimated = true;
        const budgetMinutes = Math.max(5, Math.min(240, policy.sessionBudgetMinutes || QUOTA_GUARD_DEFAULT_SESSION_BUDGET_MINUTES));
        const budgetTokens = Math.max(10_000, this.deps.sessionBudgetTokens ?? QUOTA_GUARD_DEFAULT_SESSION_BUDGET_TOKENS);
        const elapsedMinutes = Math.max(0, (this.now() - entry.startedAtMs) / 60_000);
        const minuteRatio = elapsedMinutes / budgetMinutes;
        const tokenRatio = entry.estimatedTokens / budgetTokens;
        usedPercent = clampPercent(Math.max(minuteRatio, tokenRatio) * 100);
        windowId = 'local_estimate';
        windowLabel = 'local_estimate';
        resetsAt = `session:${sessionId}:${entry.startedAtMs}`;
      }

      const cycleKey = `${active.source}|${windowId}|${resetsAt ?? 'none'}`;
      const acknowledged = this.acknowledgedCycles.has(cycleKey);
      const pausePercent = policy.quotaPausePercent;
      const exhausted = !estimated && usedPercent >= 100;

      if (exhausted) {
        // Same-source alternate account keeps the exact same model running
        // without triggering a cross-model confirmation dialog.
        const sameSourceAlt = await Promise.resolve(
          this.deps.hasSameSourceAlternateAccount
            ? this.deps.hasSameSourceAlternateAccount(active.source, raw)
            : hasSameSourceAlternateAccountInSnapshot(raw),
        );
        if (sameSourceAlt) {
          this.deps.onNotice?.({
            sessionId,
            source: active.source,
            ...(active.modelId ? { modelId: active.modelId } : {}),
            usedPercent,
            thresholdPercent: 100,
            estimated,
            ...(windowLabel ? { windowLabel } : {}),
            ...(resetsAt ? { resetsAt } : {}),
            kind: 'same_source_alternate',
            autoDismissMs: 15_000,
          });
          return;
        }
      }

      const shouldPause = exhausted || (pausePercent > 0 && usedPercent >= pausePercent && !acknowledged);
      if (shouldPause) {
        const allUsage = await this.safeQueryAllSources(sessionId);
        const candidates = await this.buildCandidates(active.source, active.modelId, allUsage, policy.fallbackQueue, entry.requireVision);

        // Explicit opt-in fallback queue: auto-switch only when enabled AND
        // an eligible signed-in queued target has remaining quota & required vision.
        if (policy.fallbackQueueEnabled && policy.fallbackQueue.length > 0 && this.deps.switchSessionModel) {
          const autoTarget = this.pickEligibleFallback(policy.fallbackQueue, candidates, entry.requireVision);
          if (autoTarget) {
            const switched = await Promise.resolve(this.deps.switchSessionModel(sessionId, autoTarget.modelRef));
            if (switched) {
              this.deps.onAuditSwitch?.({
                sessionId,
                turnId: entry.turnId,
                fromRef: `${active.source}:${active.modelId}`,
                toRef: autoTarget.modelRef,
                automatic: true,
              });
              this.deps.onNotice?.({
                sessionId,
                source: active.source,
                modelId: active.modelId,
                usedPercent,
                thresholdPercent: exhausted ? 100 : pausePercent,
                estimated,
                windowLabel,
                resetsAt,
                kind: 'auto_switched',
                switchedTo: autoTarget.modelRef,
                autoDismissMs: 20_000,
              });
              return;
            }
          }
        }

        // Default or no eligible auto-fallback: pause control, mute active mic,
        // and present candidate models with remaining quota for explicit approval.
        await Promise.resolve(this.deps.pauseControl(sessionId, entry.turnId, QUOTA_GUARD_PAUSE_MESSAGE));
        const voiceMuted = await Promise.resolve(this.deps.muteMicrophone?.(sessionId) ?? false);
        const promptEvent: QuotaGuardPromptEvent = {
          promptId: randomUUID(),
          sessionId,
          ...(entry.turnId ? { turnId: entry.turnId } : {}),
          source: active.source,
          ...(active.modelId ? { modelId: active.modelId } : {}),
          usedPercent,
          pausePercent,
          exhausted,
          estimated,
          ...(windowLabel ? { windowLabel } : {}),
          ...(resetsAt ? { resetsAt } : {}),
          voiceMuted,
          fallbackQueueEnabled: policy.fallbackQueueEnabled,
          candidates,
        };
        this.pendingPrompts.set(promptEvent.promptId, { event: promptEvent, cycleKey });
        this.deps.onPrompt?.(promptEvent);
        return;
      }

      // Non-blocking light notices: 10/20/30/40 before threshold, and 60/70/80/90 after ack.
      const steps = acknowledged
        ? [...QUOTA_GUARD_NOTICE_STEPS, ...QUOTA_GUARD_POST_ACK_STEPS]
        : [...QUOTA_GUARD_NOTICE_STEPS];
      const highestReached = steps.filter(step => usedPercent >= step).pop();
      if (highestReached !== undefined) {
        let seen = this.notifiedSteps.get(cycleKey);
        if (!seen) {
          seen = new Set();
          this.notifiedSteps.set(cycleKey, seen);
        }
        if (!seen.has(highestReached)) {
          for (const step of steps) {
            if (step <= highestReached) seen.add(step);
          }
          this.deps.onNotice?.({
            sessionId,
            source: active.source,
            ...(active.modelId ? { modelId: active.modelId } : {}),
            usedPercent,
            thresholdPercent: highestReached,
            estimated,
            ...(windowLabel ? { windowLabel } : {}),
            ...(resetsAt ? { resetsAt } : {}),
            kind: highestReached >= 60 ? 'post_ack' : 'threshold',
            autoDismissMs: 20_000,
          });
        }
      }
    } finally {
      entry.inFlight = false;
    }
  }

  /** Handle user confirmation response from `computer-use:quota-guard:respond`. */
  async respond(payload: {
    promptId: string;
    decision: QuotaGuardDecision;
    targetModel?: string;
  }): Promise<{ ok: true }> {
    const promptId = typeof payload.promptId === 'string' ? payload.promptId.trim() : '';
    const pending = this.pendingPrompts.get(promptId);
    if (!pending) {
      throw new Error('Unknown or expired quota protection prompt');
    }
    const { decision } = payload;
    if (!['continue', 'continue_with_mic', 'switch_model', 'stop'].includes(decision)) {
      throw new Error('Invalid quota protection decision');
    }

    if (decision === 'switch_model') {
      const target = typeof payload.targetModel === 'string' ? payload.targetModel.trim() : '';
      const matched = pending.event.candidates.find(candidate => candidate.modelRef === target);
      if (!matched) {
        throw new Error('Selected fallback model must match a candidate from this prompt');
      }
      if (!this.deps.switchSessionModel) {
        throw new Error('Session model switching is unavailable');
      }
      const switched = await Promise.resolve(this.deps.switchSessionModel(pending.event.sessionId, matched.modelRef));
      if (!switched) {
        throw new Error('Could not switch session to the selected fallback model');
      }
      this.deps.onAuditSwitch?.({
        sessionId: pending.event.sessionId,
        turnId: pending.event.turnId,
        fromRef: `${pending.event.source}:${pending.event.modelId ?? ''}`,
        toRef: matched.modelRef,
        automatic: false,
      });
      this.pendingPrompts.delete(promptId);
      await Promise.resolve(this.deps.resumeControl?.(pending.event.sessionId, pending.event.turnId));
      this.deps.onPromptResolved?.(promptId, decision, matched.modelRef);
      return { ok: true };
    }

    this.pendingPrompts.delete(promptId);
    if (decision === 'continue' || decision === 'continue_with_mic') {
      this.acknowledgedCycles.add(pending.cycleKey);
      if (decision === 'continue_with_mic') {
        await Promise.resolve(this.deps.unmuteMicrophone?.(pending.event.sessionId));
      }
      await Promise.resolve(this.deps.resumeControl?.(pending.event.sessionId, pending.event.turnId));
    } else {
      await Promise.resolve(this.deps.stopControl?.(pending.event.sessionId, pending.event.turnId, QUOTA_GUARD_PAUSE_MESSAGE));
    }
    this.deps.onPromptResolved?.(promptId, decision);
    return { ok: true };
  }

  private async safeQueryAllSources(sessionId: string): Promise<Record<string, unknown>> {
    try {
      const result = asObject(await this.deps.queryUsage(sessionId, { source: 'all' }));
      return asObject(result.sources ?? result);
    } catch (error) {
      this.deps.log?.(`quota-guard read-only candidate probe failed: ${String(error)}`);
      return {};
    }
  }

  private async buildCandidates(
    activeSource: string,
    activeModelId: string,
    allSources: Record<string, unknown>,
    fallbackQueue: readonly string[],
    requireVision: boolean,
  ): Promise<QuotaGuardCandidate[]> {
    const customModels = await Promise.resolve(this.deps.customModels?.() ?? []);
    const candidates: QuotaGuardCandidate[] = [];
    const seen = new Set<string>();
    const activeRef = `${activeSource}:${activeModelId}`;

    const inspectSource = (source: string, modelId: string): QuotaGuardCandidate | null => {
      const ref = `${source}:${modelId}`;
      if (ref === activeRef || seen.has(ref)) return null;
      const entry = asObject(allSources[source]);
      if (entry.loggedIn !== true) return null;
      const quota = extractTightestQuota(entry);
      const remainingPercent = quota.quotaAvailable && quota.usedPercent !== undefined
        ? Math.max(0, 100 - quota.usedPercent)
        : undefined;
      if (remainingPercent !== undefined && remainingPercent <= 0) return null;
      const caps = resolveModelVisionCapability(source, modelId, customModels);
      seen.add(ref);
      return {
        modelRef: ref,
        source,
        modelId,
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        quotaAvailable: quota.quotaAvailable,
        ...(caps ? { supportsVision: caps.supportsVision } : {}),
      };
    };

    // Prioritize explicitly listed fallback-queue items first, then other logged-in sources.
    for (const ref of fallbackQueue) {
      const sep = ref.indexOf(':');
      if (sep < 1) continue;
      const candidate = inspectSource(ref.slice(0, sep), ref.slice(sep + 1));
      if (candidate) candidates.push(candidate);
      if (candidates.length >= 4) return candidates;
    }

    const extra: QuotaGuardCandidate[] = [];
    for (const [source, rawEntry] of Object.entries(allSources)) {
      if (source === activeSource) continue;
      const entry = asObject(rawEntry);
      if (entry.loggedIn !== true) continue;
      const provider = asObject(entry.provider);
      const modelId = defaultModelForSource(source, provider);
      if (!modelId) continue;
      const candidate = inspectSource(source, modelId);
      if (candidate) extra.push(candidate);
    }

    extra.sort((left, right) => {
      if (requireVision) {
        const visionDiff = Number(right.supportsVision !== false) - Number(left.supportsVision !== false);
        if (visionDiff !== 0) return visionDiff;
      }
      const leftRem = left.remainingPercent ?? -1;
      const rightRem = right.remainingPercent ?? -1;
      return rightRem - leftRem;
    });

    for (const item of extra) {
      candidates.push(item);
      if (candidates.length >= 4) break;
    }
    return candidates;
  }

  private pickEligibleFallback(
    queue: readonly string[],
    candidates: readonly QuotaGuardCandidate[],
    requireVision: boolean,
  ): QuotaGuardCandidate | undefined {
    for (const ref of queue) {
      const candidate = candidates.find(item => item.modelRef === ref);
      if (!candidate) continue;
      if (requireVision && candidate.supportsVision === false) continue;
      if (candidate.remainingPercent !== undefined && candidate.remainingPercent <= 0) continue;
      return candidate;
    }
    return undefined;
  }

  close(): void {
    this.closed = true;
    for (const entry of this.watched.values()) {
      if (entry.timer) clearInterval(entry.timer);
    }
    this.watched.clear();
    this.pendingPrompts.clear();
  }
}
