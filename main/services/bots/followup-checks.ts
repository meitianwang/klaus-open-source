import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { RuntimePolicy } from '../../../contracts/runtime-settings';
import type { Json } from '../../ipc/contract';
import { IpcHandlerError } from '../../ipc/registry';
import { toolText } from '../cron-tools';
import { scrubSecretsFromText } from '../bot-memory-tidy-up';
import { object, string, type JsonObject } from '../service-types';
import {
  BOT_FOLLOWUP_CHECK_LIMITS,
  isActiveBotFollowupCheckStatus,
  isBotFollowupCheckDisposition,
  isBotFollowupCheckStatus,
  type BotDetail,
  type BotFollowupCheckCancelResult,
  type BotFollowupCheckDisposition,
  type BotFollowupCheckSummary,
  type BotFollowupCheckStatus,
  type BotFollowupChecksLimits,
  type BotFollowupChecksSnapshot,
  type BotItemUpsertInput,
} from '../../../shared/bots';

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const MAX_TITLE_CHARS = 120;
const MAX_PROMPT_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 1_000;
const MAX_TOOL_ERROR_SUMMARY_CHARS = 200;
const MAX_WAKEUP_ATTEMPTS = 3;

export interface StoredFollowupCheckRecord {
  id: string;
  botId: string;
  title: string;
  checkPrompt: string;
  workdir: string | null;
  linkedItemId: string | null;
  originSessionId: string | null;
  status: BotFollowupCheckStatus;
  intervalMs: number;
  nextCheckAt: number | null;
  expiresAt: number;
  maxChecks: number;
  completedChecks: number;
  remainingChecks: number;
  consecutiveFailures: number;
  activeSessionId: string | null;
  lastCheckedAt: number | null;
  lastDisposition: BotFollowupCheckDisposition | null;
  lastSummary: string | null;
  lastError: string | null;
  terminalReason: string | null;
  wakeupPending: boolean;
  wakeupAttempts: number;
  createdAt: number;
  updatedAt: number;
}

interface StoredFollowupCheckStore {
  version: 1;
  checks: StoredFollowupCheckRecord[];
}

interface ActiveCheckRun {
  checkId: string;
  botId: string;
  sessionId: string;
  startedAt: number;
  bound: boolean;
  settled: boolean;
  cancelled: boolean;
  cancelKind: 'canceled' | 'completed' | null;
  cancelNote: string | null;
  reported: {
    disposition: BotFollowupCheckDisposition;
    summary: string;
    question?: string | null;
  } | null;
  lastToolError: string | null;
  turnIds: Set<string>;
  done: Promise<{ status: 'done' | 'failed' | 'stopped'; error: string | null }>;
  resolveDone: (result: { status: 'done' | 'failed' | 'stopped'; error: string | null }) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface FollowupCoordinatorWakeupPayload {
  botId: string;
  check: StoredFollowupCheckRecord;
  originSessionId: string | null;
  sourceId: string;
}

export interface BotFollowupCheckServiceDeps {
  configRoot: string;
  listBots: () => BotDetail[];
  getBot: (botId: string) => BotDetail | null;
  coordinatorBotForSession: (sessionId: string) => BotDetail | null;
  isChineseLocale?: () => boolean;
  upsertBotItem?: (input: BotItemUpsertInput) => { id: string } | void;
  deliverCoordinatorWakeup?: (payload: FollowupCoordinatorWakeupPayload) => Promise<'delivered' | 'deferred' | 'failed'>;
  newSession: (options: {
    title: string;
    localWorkdir: string;
    runtimePolicyOverride: RuntimePolicy;
    modelOverride?: string;
    inheritModelFromSessionId?: string;
    thinkingOverride?: string;
    preserveThinkingDefault?: boolean;
    orchestrationModeOverride: boolean;
    ultraModeOverride: boolean;
    hostMetadata: Record<string, Json>;
    beforeInit?: (rendererId: string) => (() => void) | void;
  }) => Promise<Json>;
  send: (sessionId: string, prompt: string, metadata: JsonObject) => Promise<unknown>;
  interrupt: (sessionId: string) => Promise<unknown>;
  retireSession?: (sessionId: string) => Promise<unknown>;
  emitChanged: () => void;
  log?: (message: string) => void;
  now?: () => number;
  tickIntervalMs?: number;
  checkRunTimeoutMs?: number;
  limits?: Partial<BotFollowupChecksLimits> & {
    maxRecentHistoryPerBot?: number;
  };
}

export const BOT_FOLLOWUP_CHECK_TOOL_SPEC: JsonObject = {
  type: 'function',
  name: 'bot_followup_check',
  readOnly: false,
  description:
    'Schedule, list, complete, or cancel bounded quiet follow-up checks for external conditions (such as external builds, notarization, pull-request checks, deployment rollouts, or external replies) without creating recurring scheduled tasks. Checks run quietly while the app is open, stay silent when nothing changed, and stop automatically upon completion, check-count exhaustion, deadline expiry, or repeated errors.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['schedule', 'list', 'cancel', 'complete'],
        description: 'Operation to perform on this Bot’s follow-up check ledger.',
      },
      id: {
        type: 'string',
        maxLength: 80,
        description: 'Follow-up check identifier (required for cancel or complete).',
      },
      title: {
        type: 'string',
        maxLength: MAX_TITLE_CHARS,
        description: 'Short, scannable label describing what is being checked (required for schedule).',
      },
      checkPrompt: {
        type: 'string',
        maxLength: MAX_PROMPT_CHARS,
        description: 'Self-contained read-only verification instructions to run when the check wakes up (required for schedule). Specify what external target to inspect and what counts as resolved vs. still waiting vs. needing user attention.',
      },
      delayMinutes: {
        type: 'number',
        minimum: 0,
        description: 'Minutes until the next check runs (defaults to intervalMinutes when omitted).',
      },
      intervalMinutes: {
        type: 'number',
        minimum: 0,
        description: 'Minutes between subsequent checks when maxChecks > 1 (defaults to delayMinutes).',
      },
      nextCheckAt: {
        type: ['string', 'number'],
        description: 'Explicit timestamp (ISO-8601 string or epoch milliseconds) for the first check.',
      },
      maxChecks: {
        type: 'integer',
        minimum: 1,
        maximum: BOT_FOLLOWUP_CHECK_LIMITS.maxChecks,
        description: `Maximum check attempts before stopping automatically (1-${BOT_FOLLOWUP_CHECK_LIMITS.maxChecks}; defaults to ${BOT_FOLLOWUP_CHECK_LIMITS.defaultMaxChecks}).`,
      },
      expiresAt: {
        type: ['string', 'number'],
        description: 'Mandatory hard deadline (ISO-8601 string or epoch milliseconds) after which this follow-up check expires automatically. Provide expiresAt or ttlMinutes.',
      },
      ttlMinutes: {
        type: 'number',
        minimum: 0,
        description: 'Hard time-to-live in minutes from now (maximum 4320 minutes / 72 hours). Provide ttlMinutes or expiresAt.',
      },
      workdir: {
        type: 'string',
        maxLength: 1024,
        description: 'Optional absolute local folder path providing read-only inspection context for the check.',
      },
      linkedItemId: {
        type: 'string',
        maxLength: 120,
        description: 'Optional Bot work item identifier linked to this follow-up check.',
      },
      summary: {
        type: 'string',
        maxLength: MAX_SUMMARY_CHARS,
        description: 'Optional note recorded when completing or canceling a check.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

export const BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC: JsonObject = {
  type: 'function',
  name: 'bot_report_followup_check',
  readOnly: true,
  description:
    'Report the structured verdict of the current quiet follow-up check run. Always call this tool once before finishing the check turn.',
  inputSchema: {
    type: 'object',
    properties: {
      disposition: {
        type: 'string',
        enum: ['continue_waiting', 'resolved', 'needs_you'],
        description:
          'Use "continue_waiting" when the external target has no material change yet (stays silent); "resolved" when the target condition is met (closes check and wakes Bot to report); "needs_you" when an error, failure, or blocker requires user attention (closes check and alerts user).',
      },
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_SUMMARY_CHARS,
        description: 'Concise factual summary of what was observed during this check.',
      },
      question: {
        type: 'string',
        maxLength: MAX_SUMMARY_CHARS,
        description: 'Optional concrete question or decision prompt for the user when disposition is "needs_you".',
      },
    },
    required: ['disposition', 'summary'],
    additionalProperties: false,
  },
};

function atomicWriteUtf8(filePath: string, content: string): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(tempPath, content, 'utf8');
  renameSync(tempPath, filePath);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractRawToolErrorText(rawContent: unknown): string {
  if (typeof rawContent === 'string') return rawContent;
  const record = object(rawContent);
  if (record) {
    if (typeof record.message === 'string' && record.message.trim()) return record.message;
    if (typeof record.error === 'string' && record.error.trim()) return record.error;
  }
  if (rawContent !== undefined && rawContent !== null) {
    try {
      return JSON.stringify(rawContent);
    } catch {
      return String(rawContent);
    }
  }
  return '';
}

function summarizeToolError(toolName: string, rawContent: unknown): string | null {
  const cleanToolName = toolName.trim();
  const normalized = scrubSecretsFromText(extractRawToolErrorText(rawContent))
    .replace(/\s+/g, ' ')
    .trim();
  const combined = normalized
    ? (cleanToolName ? `${cleanToolName}: ${normalized}` : normalized)
    : (cleanToolName ? `${cleanToolName} failed` : '');
  if (!combined) return null;
  if (combined.length <= MAX_TOOL_ERROR_SUMMARY_CHARS) return combined;
  return `${combined.slice(0, MAX_TOOL_ERROR_SUMMARY_CHARS - 1).trimEnd()}…`;
}

function parseTimestampInput(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d{10,15}$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return trimmed.length === 10 ? num * 1000 : Math.floor(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return null;
}

function toSummary(record: StoredFollowupCheckRecord): BotFollowupCheckSummary {
  return {
    id: record.id,
    botId: record.botId,
    title: record.title,
    status: record.status,
    intervalMs: record.intervalMs,
    nextCheckAt: record.nextCheckAt,
    expiresAt: record.expiresAt,
    maxChecks: record.maxChecks,
    completedChecks: record.completedChecks,
    remainingChecks: record.remainingChecks,
    consecutiveFailures: record.consecutiveFailures,
    linkedItemId: record.linkedItemId,
    lastCheckedAt: record.lastCheckedAt,
    lastSummary: record.lastSummary,
    lastError: record.lastError,
    terminalReason: record.terminalReason,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export class BotFollowupCheckService {
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private storeCache: StoredFollowupCheckStore | null = null;
  private recoveredOnce = false;
  private readonly runningByCheckId = new Map<string, ActiveCheckRun>();
  private readonly runningBySessionId = new Map<string, ActiveCheckRun>();
  private readonly knownSessionIds = new Set<string>();
  private readonly sessionToBotId = new Map<string, string>();
  private readonly unattendedWakeupSessions = new Set<string>();
  private readonly flushingWakeupByCheckId = new Map<string, Promise<void>>();

  constructor(private readonly deps: BotFollowupCheckServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private storePath(): string {
    return join(this.deps.configRoot, 'bot-followup-checks.json');
  }

  effectiveLimits(): BotFollowupChecksLimits & { maxRecentHistoryPerBot: number } {
    const custom = this.deps.limits;
    return {
      maxPendingPerBot: Math.max(1, Math.floor(custom?.maxPendingPerBot ?? BOT_FOLLOWUP_CHECK_LIMITS.maxPendingPerBot)),
      maxPendingGlobal: Math.max(1, Math.floor(custom?.maxPendingGlobal ?? BOT_FOLLOWUP_CHECK_LIMITS.maxPendingGlobal)),
      maxChecks: Math.max(1, Math.floor(custom?.maxChecks ?? BOT_FOLLOWUP_CHECK_LIMITS.maxChecks)),
      minIntervalMs: Math.max(1, Math.floor(custom?.minIntervalMs ?? BOT_FOLLOWUP_CHECK_LIMITS.minIntervalMs)),
      maxTtlMs: Math.max(1_000, Math.floor(custom?.maxTtlMs ?? BOT_FOLLOWUP_CHECK_LIMITS.maxTtlMs)),
      maxConsecutiveFailures: Math.max(1, Math.floor(custom?.maxConsecutiveFailures ?? BOT_FOLLOWUP_CHECK_LIMITS.maxConsecutiveFailures)),
      maxRecentHistoryPerBot: Math.max(1, Math.floor(custom?.maxRecentHistoryPerBot ?? BOT_FOLLOWUP_CHECK_LIMITS.maxRecentHistoryPerBot)),
    };
  }

  private checkRunTimeoutMs(): number {
    return Math.max(1_000, Math.floor(this.deps.checkRunTimeoutMs ?? BOT_FOLLOWUP_CHECK_LIMITS.checkRunTimeoutMs));
  }

  private readStore(): StoredFollowupCheckStore {
    if (this.storeCache) return this.storeCache;
    const filePath = this.storePath();
    if (!existsSync(filePath)) {
      this.storeCache = { version: 1, checks: [] };
      this.recoveredOnce = true;
      return this.storeCache;
    }
    try {
      const parsed = object(JSON.parse(readFileSync(filePath, 'utf8')));
      const rawChecks = Array.isArray(parsed?.checks) ? parsed.checks : [];
      const limits = this.effectiveLimits();
      const checks: StoredFollowupCheckRecord[] = [];
      for (const rawEntry of rawChecks) {
        const row = object(rawEntry);
        if (!row) continue;
        const id = string(row.id).trim();
        const botId = string(row.botId).trim();
        const title = string(row.title).trim().slice(0, MAX_TITLE_CHARS);
        const checkPrompt = string(row.checkPrompt).trim().slice(0, MAX_PROMPT_CHARS);
        const status = isBotFollowupCheckStatus(row.status) ? row.status : null;
        const expiresAt = Number(row.expiresAt ?? 0);
        const createdAt = Number(row.createdAt ?? 0);
        if (!id || !botId || !title || !checkPrompt || !status || !Number.isFinite(expiresAt) || expiresAt <= 0) {
          continue;
        }
        const safeCreatedAt = Number.isFinite(createdAt) && createdAt > 0 ? Math.floor(createdAt) : Math.floor(expiresAt);
        // Enforce hard max TTL even against hand-edited disk records.
        const safeExpiresAt = Math.min(Math.floor(expiresAt), safeCreatedAt + limits.maxTtlMs);
        const maxChecks = Math.max(1, Math.min(limits.maxChecks, Math.floor(Number(row.maxChecks ?? 1) || 1)));
        const completedChecks = Math.max(0, Math.min(maxChecks, Math.floor(Number(row.completedChecks ?? 0) || 0)));
        const storedRemaining = typeof row.remainingChecks === 'number' && Number.isFinite(row.remainingChecks)
          ? Math.max(0, Math.min(maxChecks - completedChecks, Math.floor(row.remainingChecks)))
          : Math.max(0, maxChecks - completedChecks);
        const intervalMs = Math.max(limits.minIntervalMs, Math.floor(Number(row.intervalMs ?? limits.minIntervalMs) || limits.minIntervalMs));
        const activeSessionId = typeof row.activeSessionId === 'string' && row.activeSessionId.trim()
          ? row.activeSessionId.trim()
          : null;
        if (activeSessionId) {
          this.knownSessionIds.add(activeSessionId);
          this.sessionToBotId.set(activeSessionId, botId);
        }
        const nextCheckRaw = typeof row.nextCheckAt === 'number' && Number.isFinite(row.nextCheckAt) && row.nextCheckAt > 0
          ? Math.floor(row.nextCheckAt)
          : null;
        checks.push({
          id,
          botId,
          title,
          checkPrompt,
          workdir: typeof row.workdir === 'string' && row.workdir.trim() ? row.workdir.trim() : null,
          linkedItemId: typeof row.linkedItemId === 'string' && row.linkedItemId.trim() ? row.linkedItemId.trim() : null,
          originSessionId: typeof row.originSessionId === 'string' && row.originSessionId.trim() ? row.originSessionId.trim() : null,
          status,
          intervalMs,
          nextCheckAt: isActiveBotFollowupCheckStatus(status) ? nextCheckRaw : null,
          expiresAt: safeExpiresAt,
          maxChecks,
          completedChecks,
          remainingChecks: isActiveBotFollowupCheckStatus(status) ? storedRemaining : Math.max(0, storedRemaining),
          consecutiveFailures: Math.max(0, Math.floor(Number(row.consecutiveFailures ?? 0) || 0)),
          activeSessionId,
          lastCheckedAt: typeof row.lastCheckedAt === 'number' && Number.isFinite(row.lastCheckedAt) ? Math.floor(row.lastCheckedAt) : null,
          lastDisposition: isBotFollowupCheckDisposition(row.lastDisposition) ? row.lastDisposition : null,
          lastSummary: typeof row.lastSummary === 'string' && row.lastSummary.trim() ? row.lastSummary.trim().slice(0, MAX_SUMMARY_CHARS) : null,
          lastError: typeof row.lastError === 'string' && row.lastError.trim() ? row.lastError.trim().slice(0, MAX_SUMMARY_CHARS) : null,
          terminalReason: typeof row.terminalReason === 'string' && row.terminalReason.trim() ? row.terminalReason.trim().slice(0, 80) : null,
          wakeupPending: row.wakeupPending === true,
          wakeupAttempts: Math.max(0, Math.floor(Number(row.wakeupAttempts ?? 0) || 0)),
          createdAt: safeCreatedAt,
          updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? Math.floor(row.updatedAt) : safeCreatedAt,
        });
      }
      this.storeCache = { version: 1, checks };
      this.pruneInactiveHistoryInMemory();
      if (!this.recoveredOnce) {
        this.recoveredOnce = true;
        this.recoverInterruptedRuns();
      }
      return this.storeCache;
    } catch (error) {
      this.deps.log?.(`failed reading follow-up check store: ${errorMessage(error)}`);
      this.storeCache = { version: 1, checks: [] };
      return this.storeCache;
    }
  }

  private pruneInactiveHistoryInMemory(): boolean {
    if (!this.storeCache) return false;
    const maxRecent = this.effectiveLimits().maxRecentHistoryPerBot;
    const active: StoredFollowupCheckRecord[] = [];
    const terminalByBot = new Map<string, StoredFollowupCheckRecord[]>();
    for (const item of this.storeCache.checks) {
      if (isActiveBotFollowupCheckStatus(item.status) || item.wakeupPending) {
        active.push(item);
      } else {
        const list = terminalByBot.get(item.botId) ?? [];
        list.push(item);
        terminalByBot.set(item.botId, list);
      }
    }
    const keptTerminal: StoredFollowupCheckRecord[] = [];
    for (const list of terminalByBot.values()) {
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      keptTerminal.push(...list.slice(0, maxRecent));
    }
    const next = [...active, ...keptTerminal];
    const changed = next.length !== this.storeCache.checks.length;
    if (changed) {
      this.storeCache.checks = next;
    }
    return changed;
  }

  private saveStore(): void {
    if (!this.storeCache) return;
    this.pruneInactiveHistoryInMemory();
    try {
      atomicWriteUtf8(this.storePath(), `${JSON.stringify(this.storeCache, null, 2)}\n`);
    } catch (error) {
      this.deps.log?.(`failed writing follow-up check store: ${errorMessage(error)}`);
    }
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.recoverInterruptedRuns();
    void this.tickNow();
    const interval = Math.max(200, Math.floor(this.deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS));
    this.timer = setInterval(() => {
      void this.tickNow();
    }, interval);
    this.timer.unref?.();
  }

  onSystemResume(): void {
    if (this.closed) return;
    void this.tickNow();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    const activeRuns = [...this.runningByCheckId.values()];
    await Promise.all(
      activeRuns.map(async run => {
        run.cancelled = true;
        if (run.bound && run.sessionId) {
          await this.deps.interrupt(run.sessionId).catch(() => {});
        }
        this.settleActiveRun(run, { status: 'stopped', error: null });
        await run.done.catch(() => {});
      }),
    );
  }

  isFollowupCheckSession(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    return this.runningBySessionId.has(sessionId) || this.knownSessionIds.has(sessionId);
  }

  botIdForSession(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null;
    const active = this.runningBySessionId.get(sessionId);
    if (active) return active.botId;
    return this.sessionToBotId.get(sessionId) ?? null;
  }

  markUnattendedWakeupSession(sessionId: string, active: boolean): void {
    if (!sessionId) return;
    if (active) this.unattendedWakeupSessions.add(sessionId);
    else this.unattendedWakeupSessions.delete(sessionId);
  }

  isUnattendedWakeupSession(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && this.unattendedWakeupSessions.has(sessionId));
  }

  deleteBotState(botId: string): void {
    const activeRuns = [...this.runningByCheckId.values()].filter(run => run.botId === botId);
    for (const run of activeRuns) {
      run.cancelled = true;
      run.cancelKind = 'canceled';
      if (run.bound && run.sessionId) {
        void this.deps.interrupt(run.sessionId).catch(() => {});
      }
      this.settleActiveRun(run, { status: 'stopped', error: null });
    }
    const store = this.readStore();
    const before = store.checks.length;
    store.checks = store.checks.filter(item => item.botId !== botId);
    if (store.checks.length !== before) {
      this.saveStore();
    }
  }

  private recoverInterruptedRuns(): void {
    const store = this.readStore();
    const now = this.now();
    const orphanedSessions: string[] = [];
    let mutated = false;

    for (const record of store.checks) {
      // Purge checks belonging to Bots that were deleted while offline.
      if (!this.deps.getBot(record.botId)) {
        if (isActiveBotFollowupCheckStatus(record.status) || record.wakeupPending) {
          record.status = 'canceled';
          record.nextCheckAt = null;
          record.activeSessionId = null;
          record.wakeupPending = false;
          record.terminalReason = 'bot_deleted';
          record.updatedAt = now;
          mutated = true;
        }
        continue;
      }

      if (record.activeSessionId) {
        orphanedSessions.push(record.activeSessionId);
        this.knownSessionIds.add(record.activeSessionId);
        this.sessionToBotId.set(record.activeSessionId, record.botId);
      }

      if (record.status === 'running') {
        record.activeSessionId = null;
        if (now >= record.expiresAt) {
          this.transitionToTerminal(record, 'expired', now, {
            terminalReason: 'expired',
            lastSummary: record.lastSummary,
            wakeCoordinator: true,
          });
        } else if (record.remainingChecks <= 0) {
          this.transitionToTerminal(record, 'exhausted', now, {
            terminalReason: 'max_checks_exhausted',
            lastSummary: record.lastSummary,
            wakeCoordinator: true,
          });
        } else {
          // Safely re-queue the interrupted check without penalizing consecutiveFailures.
          record.status = 'pending';
          record.nextCheckAt = record.nextCheckAt && record.nextCheckAt > now ? record.nextCheckAt : now;
          record.updatedAt = now;
        }
        mutated = true;
      } else if (record.status === 'pending') {
        if (now >= record.expiresAt) {
          this.transitionToTerminal(record, 'expired', now, {
            terminalReason: 'expired',
            lastSummary: record.lastSummary,
            wakeCoordinator: true,
          });
          mutated = true;
        } else if (record.remainingChecks <= 0) {
          this.transitionToTerminal(record, 'exhausted', now, {
            terminalReason: 'max_checks_exhausted',
            lastSummary: record.lastSummary,
            wakeCoordinator: true,
          });
          mutated = true;
        }
      }
    }

    if (mutated) {
      this.saveStore();
    }

    if (this.deps.retireSession) {
      for (const sessionId of orphanedSessions) {
        void this.deps.retireSession(sessionId).catch(() => {});
      }
    }
  }

  private isZh(): boolean {
    return Boolean(this.deps.isChineseLocale?.());
  }

  private transitionToTerminal(
    record: StoredFollowupCheckRecord,
    status: Exclude<BotFollowupCheckStatus, 'pending' | 'running'>,
    now: number,
    options: {
      terminalReason: string;
      lastDisposition?: BotFollowupCheckDisposition | null;
      lastSummary?: string | null;
      lastError?: string | null;
      question?: string | null;
      wakeCoordinator: boolean;
    },
  ): void {
    record.status = status;
    record.nextCheckAt = null;
    record.activeSessionId = null;
    record.terminalReason = options.terminalReason;
    if (options.lastDisposition !== undefined) {
      record.lastDisposition = options.lastDisposition;
    }
    if (options.lastSummary !== undefined) {
      record.lastSummary = options.lastSummary
        ? scrubSecretsFromText(options.lastSummary).trim().slice(0, MAX_SUMMARY_CHARS)
        : null;
    }
    if (options.lastError !== undefined) {
      record.lastError = options.lastError
        ? scrubSecretsFromText(options.lastError).trim().slice(0, MAX_SUMMARY_CHARS)
        : null;
    }
    record.updatedAt = now;
    if (options.wakeCoordinator) {
      record.wakeupPending = true;
      this.syncBoardItemOnTerminal(record, options.question ?? null);
    } else {
      record.wakeupPending = false;
    }
  }

  private syncBoardItemOnTerminal(record: StoredFollowupCheckRecord, explicitQuestion: string | null): void {
    if (!this.deps.upsertBotItem) return;
    const zh = this.isZh();
    const itemId = record.linkedItemId || `followup-${record.id}`;
    const detail = record.lastSummary || record.lastError || '';

    const applyUpsert = (input: BotItemUpsertInput): void => {
      const created = this.deps.upsertBotItem?.(input);
      if (created && typeof created.id === 'string' && created.id) {
        record.linkedItemId = created.id;
      }
    };

    if (record.status === 'completed' && record.lastDisposition === 'resolved') {
      const summary = detail || (zh ? '预约复查目标已达成。' : 'Follow-up check condition reached.');
      applyUpsert({
        botId: record.botId,
        id: itemId,
        title: record.title,
        status: 'done',
        summary,
      });
      return;
    }

    if (record.status === 'completed' && record.lastDisposition === 'needs_you') {
      const summary = detail || (zh ? '预约复查发现需要你确认的事项。' : 'Follow-up check found an issue requiring your attention.');
      const question = explicitQuestion?.trim()
        ? scrubSecretsFromText(explicitQuestion).trim().slice(0, MAX_SUMMARY_CHARS)
        : summary;
      applyUpsert({
        botId: record.botId,
        id: itemId,
        title: record.title,
        status: 'needs_you',
        summary,
        question,
      });
      return;
    }

    if (record.status === 'exhausted') {
      const base = zh
        ? `已完成全部 ${record.maxChecks} 次预约复查，目标条件仍未达成，已自动停止复查。`
        : `Completed all ${record.maxChecks} scheduled follow-up checks without reaching the target condition; automatic checking has stopped.`;
      const summary = detail ? `${base} ${detail}`.slice(0, MAX_SUMMARY_CHARS) : base;
      applyUpsert({
        botId: record.botId,
        id: itemId,
        title: record.title,
        status: 'needs_you',
        summary,
        question: summary,
      });
      return;
    }

    if (record.status === 'expired') {
      const base = zh
        ? '预约复查已到达截止时间，目标条件未达成，已自动过期销账。'
        : 'The follow-up check reached its expiration deadline before the target condition was met and has closed automatically.';
      const summary = detail ? `${base} ${detail}`.slice(0, MAX_SUMMARY_CHARS) : base;
      applyUpsert({
        botId: record.botId,
        id: itemId,
        title: record.title,
        status: 'needs_you',
        summary,
        question: summary,
      });
      return;
    }

    if (record.status === 'failed') {
      const base = zh
        ? `预约复查连续失败 ${record.consecutiveFailures} 次，已触发熔断自动停机。`
        : `Follow-up check failed ${record.consecutiveFailures} consecutive times and stopped automatically.`;
      const summary = record.lastError ? `${base} ${record.lastError}`.slice(0, MAX_SUMMARY_CHARS) : base;
      applyUpsert({
        botId: record.botId,
        id: itemId,
        title: record.title,
        status: 'needs_you',
        needsYouReason: 'automation_failed',
        summary,
        question: summary,
      });
    }
  }

  private reconcileDeadlines(now = this.now()): { mutated: boolean; newlyTerminal: StoredFollowupCheckRecord[] } {
    const store = this.readStore();
    let mutated = false;
    const newlyTerminal: StoredFollowupCheckRecord[] = [];
    for (const record of store.checks) {
      if (record.status !== 'pending') continue;
      if (!this.deps.getBot(record.botId)) {
        record.status = 'canceled';
        record.nextCheckAt = null;
        record.terminalReason = 'bot_deleted';
        record.updatedAt = now;
        mutated = true;
        continue;
      }
      if (now >= record.expiresAt) {
        this.transitionToTerminal(record, 'expired', now, {
          terminalReason: 'expired',
          wakeCoordinator: true,
        });
        newlyTerminal.push(record);
        mutated = true;
      } else if (record.remainingChecks <= 0 || record.completedChecks >= record.maxChecks) {
        this.transitionToTerminal(record, 'exhausted', now, {
          terminalReason: 'max_checks_exhausted',
          wakeCoordinator: true,
        });
        newlyTerminal.push(record);
        mutated = true;
      }
    }
    if (mutated) {
      this.saveStore();
    }
    return { mutated, newlyTerminal };
  }

  snapshotForBot(botId: string, now = this.now()): BotFollowupChecksSnapshot {
    const { mutated } = this.reconcileDeadlines(now);
    if (mutated) {
      void this.flushPendingWakeups();
    }
    const store = this.readStore();
    const limits = this.effectiveLimits();
    const forBot = store.checks.filter(item => item.botId === botId);
    const pending = forBot
      .filter(item => isActiveBotFollowupCheckStatus(item.status))
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'running' ? -1 : 1;
        return (a.nextCheckAt ?? a.expiresAt) - (b.nextCheckAt ?? b.expiresAt);
      })
      .map(toSummary);
    const recent = forBot
      .filter(item => !isActiveBotFollowupCheckStatus(item.status))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limits.maxRecentHistoryPerBot)
      .map(toSummary);
    return {
      pending,
      recent,
      limits: {
        maxPendingPerBot: limits.maxPendingPerBot,
        maxPendingGlobal: limits.maxPendingGlobal,
        maxChecks: limits.maxChecks,
        minIntervalMs: limits.minIntervalMs,
        maxTtlMs: limits.maxTtlMs,
        maxConsecutiveFailures: limits.maxConsecutiveFailures,
      },
    };
  }

  async cancelFromUi(raw: JsonObject): Promise<BotFollowupCheckCancelResult> {
    const botId = string(raw.botId).trim();
    const checkId = string(raw.checkId ?? raw.id).trim();
    if (!botId) throw new IpcHandlerError('BAD_REQUEST', 'botId is required');
    if (!checkId) throw new IpcHandlerError('BAD_REQUEST', 'checkId is required');
    const bot = this.deps.getBot(botId);
    if (!bot) throw new IpcHandlerError('NOT_FOUND', `Bot not found: ${botId}`);

    const canceled = await this.cancelOrCompleteCheck(botId, checkId, 'canceled', null);
    return {
      ok: true,
      botId,
      checkId,
      canceled,
      followupChecks: this.snapshotForBot(botId),
    };
  }

  private async cancelOrCompleteCheck(
    botId: string,
    checkId: string,
    targetStatus: 'canceled' | 'completed',
    note: string | null,
  ): Promise<boolean> {
    const now = this.now();
    const store = this.readStore();
    const record = store.checks.find(item => item.botId === botId && item.id === checkId);
    if (!record) return false;
    if (!isActiveBotFollowupCheckStatus(record.status)) {
      return false;
    }

    const running = this.runningByCheckId.get(record.id);
    this.transitionToTerminal(record, targetStatus, now, {
      terminalReason: targetStatus === 'canceled' ? 'canceled' : 'completed_by_coordinator',
      ...(targetStatus === 'completed' ? { lastDisposition: 'resolved' as const } : {}),
      ...(note ? { lastSummary: note } : {}),
      wakeCoordinator: false,
    });
    this.saveStore();
    this.deps.emitChanged();

    if (running) {
      running.cancelled = true;
      running.cancelKind = targetStatus;
      running.cancelNote = note;
      if (running.bound && running.sessionId) {
        await this.deps.interrupt(running.sessionId).catch(() => {});
      }
      this.settleActiveRun(running, { status: 'stopped', error: null });
    }
    return true;
  }

  async executeFollowupCheckTool(
    rawArgs: Json,
    callerSessionId: string,
    check: () => void,
    options?: { unattended?: boolean },
  ): Promise<Json> {
    check();
    const bot = this.deps.coordinatorBotForSession(callerSessionId);
    if (!bot) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_FORBIDDEN',
          error: 'bot_followup_check is available only in Resident Bot coordinator conversations.',
        }),
      );
    }

    const args = object(rawArgs) ?? {};
    const action = string(args.action).trim();
    const now = this.now();

    if (action === 'list') {
      const snap = this.snapshotForBot(bot.id, now);
      return toolText(
        JSON.stringify({
          ok: true,
          botId: bot.id,
          pendingCount: snap.pending.length,
          pending: snap.pending,
          recent: snap.recent,
          limits: snap.limits,
        }),
      );
    }

    if (action === 'cancel' || action === 'complete') {
      const id = string(args.id).trim();
      if (!id) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_ID_REQUIRED',
            error: `Provide "id" to ${action} an existing follow-up check.`,
          }),
        );
      }
      const note = typeof args.summary === 'string' && args.summary.trim()
        ? args.summary.trim().slice(0, MAX_SUMMARY_CHARS)
        : null;
      const changed = await this.cancelOrCompleteCheck(
        bot.id,
        id,
        action === 'cancel' ? 'canceled' : 'completed',
        note,
      );
      const snap = this.snapshotForBot(bot.id, this.now());
      if (!changed) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_NOT_ACTIVE',
            error: `No active follow-up check "${id}" found on Bot "${bot.id}".`,
            pending: snap.pending,
          }),
        );
      }
      return toolText(
        JSON.stringify({
          ok: true,
          action,
          id,
          pendingCount: snap.pending.length,
          pending: snap.pending,
        }),
      );
    }

    if (action !== 'schedule') {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_INVALID_ACTION',
          error: 'action must be one of: "schedule", "list", "cancel", "complete".',
        }),
      );
    }

    if (options?.unattended || this.isUnattendedWakeupSession(callerSessionId)) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_UNATTENDED_RENEWAL_FORBIDDEN',
          error: 'Cannot schedule a new follow-up check inside an unattended wakeup or scheduled report turn. Report the status and let the user decide whether to continue monitoring.',
        }),
      );
    }

    // Reconcile expired entries first so stale entries never block Gate 1.
    const { mutated } = this.reconcileDeadlines(now);
    if (mutated) {
      this.deps.emitChanged();
      void this.flushPendingWakeups();
    }

    const limits = this.effectiveLimits();
    const store = this.readStore();

    // Gate 1: Concurrent pending limit (per-Bot + global).
    const activeGlobal = store.checks.filter(item => isActiveBotFollowupCheckStatus(item.status));
    const activeForBot = activeGlobal.filter(item => item.botId === bot.id);
    if (activeForBot.length >= limits.maxPendingPerBot) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_BOT_LIMIT_REACHED',
          error: `This Bot already has ${activeForBot.length}/${limits.maxPendingPerBot} active follow-up checks. Consolidate or cancel existing pending checks before scheduling another.`,
          pending: activeForBot.map(toSummary),
          limits: {
            maxPendingPerBot: limits.maxPendingPerBot,
            maxPendingGlobal: limits.maxPendingGlobal,
          },
        }),
      );
    }
    if (activeGlobal.length >= limits.maxPendingGlobal) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_GLOBAL_LIMIT_REACHED',
          error: `Global active follow-up check limit reached (${activeGlobal.length}/${limits.maxPendingGlobal} across all Bots). Cancel or finish existing checks first.`,
          pending: activeForBot.map(toSummary),
          limits: {
            maxPendingPerBot: limits.maxPendingPerBot,
            maxPendingGlobal: limits.maxPendingGlobal,
          },
        }),
      );
    }

    const title = string(args.title).trim().slice(0, MAX_TITLE_CHARS);
    const checkPrompt = string(args.checkPrompt).trim().slice(0, MAX_PROMPT_CHARS);
    if (!title) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_TITLE_REQUIRED',
          error: 'Provide a concise "title" describing what is being checked.',
        }),
      );
    }
    if (!checkPrompt) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_PROMPT_REQUIRED',
          error: 'Provide "checkPrompt" with self-contained read-only verification instructions.',
        }),
      );
    }

    // Gate 2: Per-item maximum check count.
    let maxChecks: number = BOT_FOLLOWUP_CHECK_LIMITS.defaultMaxChecks;
    if (args.maxChecks !== undefined && args.maxChecks !== null) {
      const rawMax = Number(args.maxChecks);
      if (!Number.isInteger(rawMax) || rawMax < BOT_FOLLOWUP_CHECK_LIMITS.minChecks || rawMax > limits.maxChecks) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_MAX_CHECKS_OUT_OF_RANGE',
            error: `maxChecks must be an integer between ${BOT_FOLLOWUP_CHECK_LIMITS.minChecks} and ${limits.maxChecks}.`,
          }),
        );
      }
      maxChecks = rawMax;
    }

    // Gate 3: Mandatory hard deadline (`expiresAt` / max TTL).
    const hasExpiresAt = args.expiresAt !== undefined && args.expiresAt !== null && String(args.expiresAt).trim() !== '';
    const hasTtlMinutes = args.ttlMinutes !== undefined && args.ttlMinutes !== null;
    if (!hasExpiresAt && !hasTtlMinutes) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_DEADLINE_REQUIRED',
          error: `A hard deadline is required: supply "expiresAt" (ISO-8601 timestamp or epoch ms) or "ttlMinutes" (up to ${Math.floor(limits.maxTtlMs / 60_000)} minutes).`,
        }),
      );
    }

    const candidateDeadlines: number[] = [];
    if (hasExpiresAt) {
      const parsedDeadline = parseTimestampInput(args.expiresAt);
      if (parsedDeadline === null) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INVALID_DEADLINE',
            error: 'expiresAt must be a valid ISO-8601 timestamp or epoch millisecond value.',
          }),
        );
      }
      if (parsedDeadline <= now) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_DEADLINE_PAST',
            error: 'expiresAt must be in the future.',
          }),
        );
      }
      if (parsedDeadline - now > limits.maxTtlMs) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_TTL_EXCEEDED',
            error: `expiresAt exceeds the maximum allowed TTL of ${Math.floor(limits.maxTtlMs / 60_000)} minutes.`,
          }),
        );
      }
      candidateDeadlines.push(parsedDeadline);
    }
    if (hasTtlMinutes) {
      const ttlMinutes = Number(args.ttlMinutes);
      if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INVALID_TTL',
            error: 'ttlMinutes must be a positive number.',
          }),
        );
      }
      const ttlMs = Math.round(ttlMinutes * 60_000);
      if (ttlMs > limits.maxTtlMs) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_TTL_EXCEEDED',
            error: `ttlMinutes (${ttlMinutes}) exceeds the maximum allowed TTL of ${Math.floor(limits.maxTtlMs / 60_000)} minutes.`,
          }),
        );
      }
      candidateDeadlines.push(now + ttlMs);
    }
    const expiresAt = Math.min(...candidateDeadlines);

    // Resolve first check time and repeat interval (enforcing minimum interval floor).
    const hasNextCheckAt = args.nextCheckAt !== undefined && args.nextCheckAt !== null && String(args.nextCheckAt).trim() !== '';
    const hasDelayMinutes = args.delayMinutes !== undefined && args.delayMinutes !== null;
    const hasIntervalMinutes = args.intervalMinutes !== undefined && args.intervalMinutes !== null;
    if (!hasNextCheckAt && !hasDelayMinutes && !hasIntervalMinutes) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_SCHEDULE_REQUIRED',
          error: 'Provide "delayMinutes" (or "nextCheckAt" / "intervalMinutes") to specify when the follow-up check should run.',
        }),
      );
    }

    let firstCheckAt: number;
    if (hasNextCheckAt) {
      const parsedNext = parseTimestampInput(args.nextCheckAt);
      if (parsedNext === null) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INVALID_NEXT_CHECK',
            error: 'nextCheckAt must be a valid ISO-8601 timestamp or epoch millisecond value.',
          }),
        );
      }
      if (parsedNext - now < limits.minIntervalMs) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INTERVAL_TOO_SHORT',
            error: `nextCheckAt must be at least ${Math.ceil(limits.minIntervalMs / 1000)} seconds in the future.`,
          }),
        );
      }
      firstCheckAt = parsedNext;
    } else {
      const delayMin = Number(hasDelayMinutes ? args.delayMinutes : args.intervalMinutes);
      if (!Number.isFinite(delayMin) || delayMin <= 0) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INVALID_DELAY',
            error: 'delayMinutes must be a positive number.',
          }),
        );
      }
      const delayMs = Math.round(delayMin * 60_000);
      if (delayMs < limits.minIntervalMs) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INTERVAL_TOO_SHORT',
            error: `Check delay must be at least ${Math.ceil(limits.minIntervalMs / 1000)} seconds.`,
          }),
        );
      }
      firstCheckAt = now + delayMs;
    }

    let intervalMs = firstCheckAt - now;
    if (hasIntervalMinutes) {
      const intervalMin = Number(args.intervalMinutes);
      if (!Number.isFinite(intervalMin) || intervalMin <= 0) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INVALID_INTERVAL',
            error: 'intervalMinutes must be a positive number.',
          }),
        );
      }
      intervalMs = Math.round(intervalMin * 60_000);
      if (intervalMs < limits.minIntervalMs) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INTERVAL_TOO_SHORT',
            error: `intervalMinutes must be at least ${Math.ceil(limits.minIntervalMs / 1000)} seconds.`,
          }),
        );
      }
    }

    if (firstCheckAt > expiresAt) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_CHECK_AFTER_DEADLINE',
          error: 'The scheduled next check time cannot be later than expiresAt.',
        }),
      );
    }

    let workdir: string | null = null;
    if (typeof args.workdir === 'string' && args.workdir.trim()) {
      const candidate = args.workdir.trim();
      if (!isAbsolute(candidate) || !existsSync(candidate)) {
        return toolText(
          JSON.stringify({
            ok: false,
            code: 'FOLLOWUP_CHECK_INVALID_WORKDIR',
            error: 'workdir must be an existing absolute local directory path when provided.',
          }),
        );
      }
      workdir = candidate;
    }

    const linkedItemId = typeof args.linkedItemId === 'string' && args.linkedItemId.trim()
      ? args.linkedItemId.trim().slice(0, 120)
      : null;

    const record: StoredFollowupCheckRecord = {
      id: `fchk-${randomUUID().slice(0, 8)}`,
      botId: bot.id,
      title,
      checkPrompt,
      workdir,
      linkedItemId,
      originSessionId: callerSessionId,
      status: 'pending',
      intervalMs,
      nextCheckAt: firstCheckAt,
      expiresAt,
      maxChecks,
      completedChecks: 0,
      remainingChecks: maxChecks,
      consecutiveFailures: 0,
      activeSessionId: null,
      lastCheckedAt: null,
      lastDisposition: null,
      lastSummary: null,
      lastError: null,
      terminalReason: null,
      wakeupPending: false,
      wakeupAttempts: 0,
      createdAt: now,
      updatedAt: now,
    };

    store.checks.push(record);
    this.saveStore();
    this.deps.emitChanged();

    return toolText(
      JSON.stringify({
        ok: true,
        check: toSummary(record),
        honestBoundary:
          'Follow-up checks run quietly on this computer while the application is open and awake. If the computer sleeps past expiresAt, the check expires automatically on wake without running stale.',
      }),
    );
  }

  executeReportTool(rawArgs: Json, callerSessionId: string, check: () => void): Json {
    check();
    const active = this.runningBySessionId.get(callerSessionId);
    if (!active) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_REPORT_FORBIDDEN',
          error: 'bot_report_followup_check is valid only inside an active follow-up check session.',
        }),
      );
    }

    const args = object(rawArgs) ?? {};
    const disposition = args.disposition;
    if (!isBotFollowupCheckDisposition(disposition)) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_REPORT_INVALID_DISPOSITION',
          error: 'disposition must be one of: "continue_waiting", "resolved", "needs_you".',
        }),
      );
    }
    const summary = scrubSecretsFromText(string(args.summary)).trim().slice(0, MAX_SUMMARY_CHARS);
    if (!summary) {
      return toolText(
        JSON.stringify({
          ok: false,
          code: 'FOLLOWUP_REPORT_SUMMARY_REQUIRED',
          error: 'Provide a non-empty summary of what was observed.',
        }),
      );
    }
    const question = typeof args.question === 'string' && args.question.trim()
      ? scrubSecretsFromText(args.question).trim().slice(0, MAX_SUMMARY_CHARS)
      : null;

    active.reported = {
      disposition,
      summary,
      ...(question ? { question } : {}),
    };

    return toolText(
      JSON.stringify({
        ok: true,
        recorded: true,
        disposition,
      }),
    );
  }

  observeChatEvents(events: Json[]): void {
    for (const raw of events) {
      const event = object(raw);
      if (!event) continue;
      const sessionId = string(event.sessionId);
      if (!sessionId) continue;

      if (
        this.unattendedWakeupSessions.has(sessionId)
        && (event.type === 'done' || event.type === 'interrupted' || (event.type === 'api_error' && event.terminal === true))
      ) {
        this.unattendedWakeupSessions.delete(sessionId);
      }

      const active = this.runningBySessionId.get(sessionId);
      if (!active || active.settled) continue;
      const turnId = string(event.turnId);
      if (turnId && active.turnIds.size > 0 && !active.turnIds.has(turnId)) continue;
      if (turnId) active.turnIds.add(turnId);

      if (event.type === 'tool_end' && event.isError === true) {
        const summary = summarizeToolError(
          string(event.toolName),
          event.content ?? event.error,
        );
        if (summary) {
          active.lastToolError = summary;
        }
        continue;
      }

      if (event.type === 'api_error' && event.terminal === true) {
        this.settleActiveRun(active, {
          status: 'failed',
          error: string(event.error) || 'Follow-up check turn failed',
        });
      } else if (event.type === 'auth_required') {
        this.settleActiveRun(active, {
          status: 'failed',
          error: string(event.reason) || 'Authentication required',
        });
      } else if (event.type === 'interrupted') {
        this.settleActiveRun(active, { status: 'stopped', error: null });
      } else if (event.type === 'done') {
        this.settleActiveRun(active, { status: 'done', error: null });
      }
    }
  }

  private settleActiveRun(
    active: ActiveCheckRun,
    result: { status: 'done' | 'failed' | 'stopped'; error: string | null },
  ): void {
    if (active.settled) return;
    active.settled = true;
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    active.resolveDone(result);
  }

  async tickNow(): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    const { mutated } = this.reconcileDeadlines(now);
    if (mutated) {
      this.deps.emitChanged();
    }

    const store = this.readStore();
    const dueChecks = store.checks
      .filter(
        item =>
          item.status === 'pending'
          && !this.runningByCheckId.has(item.id)
          && item.nextCheckAt !== null
          && item.nextCheckAt <= now
          && now < item.expiresAt
          && item.remainingChecks > 0,
      )
      .sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0));

    const launches: Promise<void>[] = [];
    for (const checkRecord of dueChecks) {
      const bot = this.deps.getBot(checkRecord.botId);
      if (!bot || bot.paused) continue;
      // Run at most one active check per Bot concurrently so background probes stay gentle.
      const botAlreadyRunning = [...this.runningByCheckId.values()].some(run => run.botId === bot.id);
      if (botAlreadyRunning) continue;
      launches.push(this.runSingleCheck(bot, checkRecord.id));
    }

    await Promise.all(launches);
    await this.flushPendingWakeups();
  }

  private buildCheckExecutionPrompt(bot: BotDetail, record: StoredFollowupCheckRecord, attemptNumber: number): string {
    const lines = [
      `You are running an unattended, quiet follow-up check (${attemptNumber} of ${record.maxChecks}) on behalf of Resident Bot "${bot.name}" (${bot.id}).`,
      `Check title: ${record.title}`,
      `Hard expiration deadline: ${new Date(record.expiresAt).toISOString()}`,
      record.workdir ? `Target inspection directory: ${record.workdir} (inspect read-only; do not modify user source files)` : '',
      '',
      '### Verification Instructions',
      record.checkPrompt,
      '',
      '### Execution & Reporting Contract',
      '- Perform read-only verification only (status commands, HTTP/API checks, log or file reads, or enabled connectors). Do not make destructive or externally visible mutations.',
      '- Before ending your turn, call `bot_report_followup_check` exactly once with:',
      '  1. `disposition: "continue_waiting"` if the external target is still in progress / unchanged (this keeps the check completely silent with zero user disturbance).',
      '  2. `disposition: "resolved"` if the target condition has been met (this closes out the check and wakes the Bot coordinator to inform the user).',
      '  3. `disposition: "needs_you"` if you detect an error, failure, or blocker requiring user awareness or a decision (this stops further checks and alerts the user).',
    ];
    return lines.filter(Boolean).join('\n');
  }

  private async runSingleCheck(bot: BotDetail, checkId: string): Promise<void> {
    const store = this.readStore();
    const record = store.checks.find(item => item.id === checkId && item.botId === bot.id);
    if (!record || record.status !== 'pending' || this.runningByCheckId.has(checkId) || this.closed) return;

    const startedAt = this.now();
    if (startedAt >= record.expiresAt) {
      this.transitionToTerminal(record, 'expired', startedAt, {
        terminalReason: 'expired',
        wakeCoordinator: true,
      });
      this.saveStore();
      this.deps.emitChanged();
      return;
    }

    let resolveDone!: (result: { status: 'done' | 'failed' | 'stopped'; error: string | null }) => void;
    const done = new Promise<{ status: 'done' | 'failed' | 'stopped'; error: string | null }>(res => {
      resolveDone = res;
    });

    const active: ActiveCheckRun = {
      checkId: record.id,
      botId: bot.id,
      sessionId: '',
      startedAt,
      bound: false,
      settled: false,
      cancelled: false,
      cancelKind: null,
      cancelNote: null,
      reported: null,
      lastToolError: null,
      turnIds: new Set(),
      done,
      resolveDone,
    };
    this.runningByCheckId.set(record.id, active);

    record.status = 'running';
    record.updatedAt = startedAt;
    this.saveStore();
    this.deps.emitChanged();

    let createdSessionId = '';
    const scratchDir = join(bot.botDir, '.followup-checks');
    try {
      mkdirSync(scratchDir, { recursive: true });
      // Network-capable workspace-write scoped strictly to the Bot's internal `.followup-checks`
      // scratch folder so CLI/HTTP status checks (`curl`, `gh`, `xcrun`, etc.) work unattended
      // without granting write access to user repositories or hanging on approval prompts.
      const checkPolicy: RuntimePolicy = {
        approvalPolicy: 'never',
        sandboxMode: 'workspace-write',
        approvalsReviewer: 'auto_review',
        sandboxNetworkAllowed: true,
      };
      const created = object(
        await this.deps.newSession({
          title: `${bot.name} · Follow-up check`,
          localWorkdir: scratchDir,
          runtimePolicyOverride: checkPolicy,
          ...(bot.workerModel
            ? { modelOverride: bot.workerModel }
            : bot.homeSessionId
              ? { inheritModelFromSessionId: bot.homeSessionId }
              : bot.model
                ? { modelOverride: bot.model }
                : {}),
          ...((bot.workerThinkingLevel || (!bot.workerModel && !bot.homeSessionId ? bot.thinkingLevel : null))
            ? {
              thinkingOverride: (bot.workerThinkingLevel || bot.thinkingLevel)!,
              preserveThinkingDefault: true,
            }
            : {}),
          orchestrationModeOverride: false,
          ultraModeOverride: false,
          hostMetadata: {
            threadSource: 'bot',
            botId: bot.id,
            botRole: 'followup-check',
            followupCheckId: record.id,
          },
          beforeInit: rendererId => {
            this.knownSessionIds.add(rendererId);
            this.sessionToBotId.set(rendererId, bot.id);
            return () => {
              this.knownSessionIds.delete(rendererId);
              this.sessionToBotId.delete(rendererId);
            };
          },
        }),
      );
      createdSessionId = string(created?.id).trim();
      if (!createdSessionId) {
        throw new Error('Follow-up check did not receive a session identity');
      }
      active.sessionId = createdSessionId;
      active.bound = true;
      this.knownSessionIds.add(createdSessionId);
      this.sessionToBotId.set(createdSessionId, bot.id);
      this.runningBySessionId.set(createdSessionId, active);

      record.activeSessionId = createdSessionId;
      this.saveStore();

      if (active.cancelled || this.closed) {
        this.settleActiveRun(active, { status: 'stopped', error: null });
      } else {
        const timeoutMs = this.checkRunTimeoutMs();
        active.timer = setTimeout(() => {
          if (!active.settled) {
            void this.deps.interrupt(createdSessionId).catch(() => {});
            this.settleActiveRun(active, {
              status: 'failed',
              error: `Follow-up check timed out after ${Math.round(timeoutMs / 1000)}s`,
            });
          }
        }, timeoutMs);
        active.timer.unref?.();

        const attemptNumber = record.completedChecks + 1;
        const prompt = this.buildCheckExecutionPrompt(bot, record, attemptNumber);
        await this.deps.send(createdSessionId, prompt, {
          origin: 'bot-followup-check',
          botId: bot.id,
          followupCheckId: record.id,
        });
      }

      const outcome = await active.done;
      const finishedAt = this.now();
      this.applyCheckRunOutcome(record, active, outcome, finishedAt);
    } catch (error) {
      const finishedAt = this.now();
      const message = errorMessage(error);
      this.settleActiveRun(active, { status: 'failed', error: message });
      this.applyCheckRunOutcome(record, active, { status: 'failed', error: message }, finishedAt);
    } finally {
      if (active.timer) {
        clearTimeout(active.timer);
        active.timer = undefined;
      }
      this.runningByCheckId.delete(record.id);
      if (createdSessionId) {
        this.runningBySessionId.delete(createdSessionId);
        if (this.deps.retireSession) {
          await this.deps.retireSession(createdSessionId).catch(() => {});
        }
      }
      this.deps.emitChanged();
    }
  }

  private applyCheckRunOutcome(
    record: StoredFollowupCheckRecord,
    active: ActiveCheckRun,
    outcome: { status: 'done' | 'failed' | 'stopped'; error: string | null },
    finishedAt: number,
  ): void {
    record.activeSessionId = null;

    // Already canceled/completed externally while running, or app is shutting down.
    if (!isActiveBotFollowupCheckStatus(record.status)) {
      this.saveStore();
      return;
    }
    if (active.cancelled && active.cancelKind) {
      this.transitionToTerminal(record, active.cancelKind, finishedAt, {
        terminalReason: active.cancelKind === 'canceled' ? 'canceled' : 'completed_by_coordinator',
        ...(active.cancelNote ? { lastSummary: active.cancelNote } : {}),
        wakeCoordinator: false,
      });
      this.saveStore();
      return;
    }
    if (this.closed && outcome.status === 'stopped') {
      // App shutdown interrupted an in-flight check: restore to pending so next launch reconciles cleanly.
      record.status = 'pending';
      record.updatedAt = finishedAt;
      this.saveStore();
      return;
    }

    const limits = this.effectiveLimits();
    record.lastCheckedAt = finishedAt;
    record.completedChecks = Math.min(record.maxChecks, record.completedChecks + 1);
    record.remainingChecks = Math.max(0, record.maxChecks - record.completedChecks);

    if (outcome.status === 'done' && active.reported) {
      record.consecutiveFailures = 0;
      record.lastError = null;
      const { disposition, summary, question } = active.reported;

      if (disposition === 'resolved') {
        this.transitionToTerminal(record, 'completed', finishedAt, {
          terminalReason: 'resolved',
          lastDisposition: 'resolved',
          lastSummary: summary,
          wakeCoordinator: true,
        });
        this.saveStore();
        return;
      }

      if (disposition === 'needs_you') {
        this.transitionToTerminal(record, 'completed', finishedAt, {
          terminalReason: 'needs_you',
          lastDisposition: 'needs_you',
          lastSummary: summary,
          question: question ?? summary,
          wakeCoordinator: true,
        });
        this.saveStore();
        return;
      }

      // `continue_waiting`: quiet unless Gate 2 (remainingChecks === 0) or Gate 3 (expiresAt) is reached.
      record.lastDisposition = 'continue_waiting';
      record.lastSummary = summary;
      if (finishedAt >= record.expiresAt) {
        this.transitionToTerminal(record, 'expired', finishedAt, {
          terminalReason: 'expired',
          lastDisposition: 'continue_waiting',
          lastSummary: summary,
          wakeCoordinator: true,
        });
        this.saveStore();
        return;
      }
      if (record.remainingChecks <= 0) {
        this.transitionToTerminal(record, 'exhausted', finishedAt, {
          terminalReason: 'max_checks_exhausted',
          lastDisposition: 'continue_waiting',
          lastSummary: summary,
          wakeCoordinator: true,
        });
        this.saveStore();
        return;
      }

      // Still waiting quietly: schedule next slot and emit zero notifications/wakeups.
      record.status = 'pending';
      record.nextCheckAt = finishedAt + record.intervalMs;
      record.updatedAt = finishedAt;
      this.saveStore();
      return;
    }

    // Execution failed or completed without calling `bot_report_followup_check`.
    const baseFailureReason =
      outcome.error
      || 'Follow-up check finished without reporting a structured verdict via bot_report_followup_check.';
    const withToolError =
      active.lastToolError && !baseFailureReason.includes(active.lastToolError)
        ? `${baseFailureReason} Last tool error: ${active.lastToolError}`
        : baseFailureReason;
    const failureReason = scrubSecretsFromText(withToolError).trim().slice(0, MAX_SUMMARY_CHARS);
    record.consecutiveFailures += 1;
    record.lastError = failureReason;
    this.deps.log?.(`follow-up check ${record.id} (${record.botId}) failure #${record.consecutiveFailures}: ${failureReason}`);

    if (record.consecutiveFailures >= limits.maxConsecutiveFailures) {
      this.transitionToTerminal(record, 'failed', finishedAt, {
        terminalReason: 'circuit_breaker',
        lastError: failureReason,
        wakeCoordinator: true,
      });
      this.saveStore();
      return;
    }

    if (finishedAt >= record.expiresAt) {
      this.transitionToTerminal(record, 'expired', finishedAt, {
        terminalReason: 'expired',
        lastError: failureReason,
        wakeCoordinator: true,
      });
      this.saveStore();
      return;
    }

    if (record.remainingChecks <= 0) {
      this.transitionToTerminal(record, 'exhausted', finishedAt, {
        terminalReason: 'max_checks_exhausted',
        lastError: failureReason,
        wakeCoordinator: true,
      });
      this.saveStore();
      return;
    }

    record.status = 'pending';
    record.nextCheckAt = finishedAt + record.intervalMs;
    record.updatedAt = finishedAt;
    this.saveStore();
  }

  async flushPendingWakeups(): Promise<void> {
    if (this.closed || !this.deps.deliverCoordinatorWakeup) return;
    const store = this.readStore();
    const pendingWakeups = store.checks.filter(item => item.wakeupPending);
    if (pendingWakeups.length === 0) return;

    for (const record of pendingWakeups) {
      if (this.closed) break;
      const inflight = this.flushingWakeupByCheckId.get(record.id);
      if (inflight) {
        await inflight;
        continue;
      }
      const bot = this.deps.getBot(record.botId);
      if (!bot) {
        record.wakeupPending = false;
        this.saveStore();
        continue;
      }
      if (bot.paused) continue;

      const task = (async () => {
        try {
          const outcome = await this.deps.deliverCoordinatorWakeup!({
            botId: bot.id,
            check: { ...record },
            originSessionId: record.originSessionId,
            sourceId: `followup-check-${record.id}`,
          });
          if (outcome === 'delivered') {
            record.wakeupPending = false;
            record.updatedAt = this.now();
            this.saveStore();
          } else if (outcome === 'failed') {
            record.wakeupAttempts += 1;
            if (record.wakeupAttempts >= MAX_WAKEUP_ATTEMPTS) {
              record.wakeupPending = false;
            }
            this.saveStore();
          }
        } catch (error) {
          this.deps.log?.(`follow-up wakeup delivery failed for ${record.id}: ${errorMessage(error)}`);
          record.wakeupAttempts += 1;
          if (record.wakeupAttempts >= MAX_WAKEUP_ATTEMPTS) {
            record.wakeupPending = false;
          }
          this.saveStore();
        } finally {
          this.flushingWakeupByCheckId.delete(record.id);
        }
      })();
      this.flushingWakeupByCheckId.set(record.id, task);
      await task;
    }
  }
}
