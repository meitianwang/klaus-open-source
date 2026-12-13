import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import type { Json } from '../ipc/contract';
import { normalizeBotItemOptions, type BotItemOption } from '../../shared/bots';
import { object, string, type JsonObject } from './service-types';

export type BotWorkerStatus = 'working' | 'waiting' | 'needs_input' | 'done' | 'failed' | 'stopped';
export type WorkerWakeupKind = 'done' | 'failed' | 'needs_input' | 'usage_limit';
export type HeldWorkerWakeupReason = 'paused' | 'delivery_failed';

export interface TrackedBotWorker {
  threadId: string;
  botId: string;
  originSessionId: string;
  originGroupId: string | null;
  originChannelBinding: JsonObject | null;
  title: string;
  workdir: string | null;
  status: BotWorkerStatus;
  awaitingBotWakeup: boolean;
  lastSummary: string | null;
  pendingQuestion: string | null;
  pendingRequestIds: string[];
  usageLimitResetAt: number | null;
  reportedTurnKeys: string[];
  reportedRequestIds: string[];
  forgottenOrigins?: string[];
  unattendedFollowUpCount?: number;
  unattendedFollowUpSessions?: string[];
  turnGeneration: number;
  createdAt: number;
  updatedAt: number;
}

export interface HeldWorkerWakeup {
  workerThreadId: string;
  workerTitle: string;
  kind: WorkerWakeupKind;
  detail: string;
  wakeupMessage: string;
  originSessionId: string;
  originGroupId: string | null;
  originChannelBinding: JsonObject | null;
  queuedAt: number;
  reason?: HeldWorkerWakeupReason;
  attempts?: number;
  lastError?: string | null;
  nextRetryAt?: number | null;
  lastAttemptAt?: number | null;
  workerTurnGeneration?: number | null;
}

interface PersistedWorkerLedger {
  version: 1;
  workers: TrackedBotWorker[];
  activeWorkerByOrigin: Record<string, string>;
  heldWakeups?: HeldWorkerWakeup[];
}

interface StreamingWorkerTurnState {
  turnId: string | null;
  orderedMessageIds: string[];
  messagesById: Map<string, { phase: string; text: string }>;
  lastError: string | null;
  lastUsageLimit: { isUsageLimit: boolean; resetAt: number | null } | null;
}

interface PendingChannelWakeupState {
  binding: JsonObject;
  bindingKey: string;
  orderedMessageIds: string[];
  messagesById: Map<string, { phase: string; text: string }>;
}

export interface WorkerWakeupSignal {
  kind: WorkerWakeupKind;
  worker: TrackedBotWorker;
  detail: string;
  wakeupMessage: string;
  shouldWakeCoordinator: boolean;
  options?: BotItemOption[];
  multiSelect?: boolean;
}

export interface WorkerStatusChangeSignal {
  reason: 'request_resolved' | 'resumed_working' | 'stopped';
  worker: TrackedBotWorker;
  clearedAllPendingRequests: boolean;
}

export interface WorkerObservationOutcome {
  wakeup: WorkerWakeupSignal | null;
  statusChange: WorkerStatusChangeSignal | null;
}

const MAX_WORKERS_PER_BOT = 40;
const MAX_REPORTED_TURN_KEYS = 16;
const MAX_REPORTED_REQUEST_IDS = 32;
const MAX_PENDING_REQUEST_IDS = 16;
const MAX_HELD_WAKEUPS_PER_BOT = 24;
const RECENT_FOLLOW_UP_WINDOW_MS = 12 * 60 * 60 * 1000;
const RECENT_COMPLETED_CANDIDATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_ROUTING_CANDIDATE_WORKERS = 6;
const MAX_UNATTENDED_FOLLOW_UPS_PER_WORKER = 2;
const MAX_TRACKED_TURN_OWNERSHIP_KEYS = 512;
const RECENT_WORKER_WAKEUP_GRACE_MS = 30_000;
const MAX_WORKER_SUMMARY_CHARS = 1_200;
const MAX_WAKEUP_DETAIL_CHARS = 8_000;

const BOT_COORDINATOR_CREATE_THREAD_DESCRIPTION =
  'Dispatch a dedicated Worker conversation for repository work (feature implementation, bug fixes, codebase investigation or Q&A, code review, verification), media production, or multi-step tasks so this Bot coordinator conversation stays fast and responsive. '
  + 'Do not wait for the user to ask for a "new chat" — proactively dispatch Worker conversations instead of inspecting or editing project repositories inline. '
  + 'Call list_projects first when needed; prefer environment: { type: "worktree" } on Git repositories when making code changes so parallel Workers remain isolated, or { type: "local" } for read-only investigation or explicit main-checkout work. '
  + 'Forward relevant user files in attachments. Omit model for routine dispatch unless the user explicitly requires one; when omitted, the Worker automatically uses this Bot\'s configured Worker model or inherits this Bot conversation\'s model. '
  + 'After a successful call, include ::created-thread{threadId="..."} on its own line in your response and end your turn immediately without calling wait_threads — the host automatically wakes this Bot conversation when the Worker completes, fails, or needs user input.';

const BOT_COORDINATOR_MODEL_PARAMETER_DESCRIPTION =
  'Omit model for routine dispatch unless the user explicitly requires one. When switching a paused Worker to a different model via send_message_to_thread, pass "<source>:<modelId>" ONLY when the user explicitly chose that target model or previously authorized specific fallback models; this changes only the target conversation and never alters the default for new conversations. Never switch a Worker to a different model without explicit user authorization.';

const BOT_COORDINATOR_SEND_MESSAGE_DESCRIPTION =
  'Forward a follow-up instruction, clarification, answer, extra requirement, or steering note to a Worker conversation this Bot dispatched (or to another conversation the user explicitly asked to continue). '
  + 'You are authorized to forward owner follow-ups on the same task (in-flight or recently completed) directly to your dispatched Worker without asking for separate confirmation first; if the user starts a separate, unrelated task — even in the same repository — dispatch a new isolated Worker with create_thread instead. Ask first only before discarding substantial in-progress work. '
  + 'When a managed Worker pauses on quota_exhausted, a long rate-limit reset, model_unlisted/model entitlement refusal, or source login expiry, inspect read-only availability first via account.usage {source:"all"}, relevant *Auth.status, and session.mainModelOptions/model.tierOptions (without changing the global active source or opening login tabs). '
  + 'If another eligible account under the same source still has remaining quota for the SAME model, you may switch to that available account and resume the Worker from its checkpoint via send_message_to_thread (omitting model). '
  + 'HARD RULE for switching to a DIFFERENT model: if the current model has no available account with quota and continuing requires switching to a different model, NEVER switch the Worker to another model on your own unless the user explicitly specified allowed fallback model(s) beforehand. Instead, report the blocker together with the available signed-in models and remaining quota from your read-only check, mark the work item needs_you (with structured options when offering 2–4 concrete model choices), and ask the user which model to switch to. Only after the user specifies a target model (or per a prior explicit fallback rule), call send_message_to_thread with model:"<source>:<modelId>" (target conversation only; never alters the global new-chat default) to resume from its checkpoint. '
  + 'Pass relevant local file paths in attachments when the user supplied screenshots or documents. '
  + 'Delivery starts or steers the Worker turn and re-arms automatic completion and blocker notifications back to this Bot conversation, so finish your turn promptly without polling wait_threads.';

const BOT_COORDINATOR_ENVIRONMENT_DESCRIPTION =
  'Where the project Worker conversation should run. Prefer worktree when isGitRepository is true and the task modifies code so parallel Workers stay isolated; use local for read-only codebase questions or when the user asks to work directly in the saved checkout.';

const USAGE_OR_RATE_LIMIT_RE =
  /\b(?:usage[_ -]?limit|rate[_ -]?limit|rate[_ -]?limited|quota[_ -]?exhausted|quota\s+exceeded|insufficient[_ -]?quota|credit\s+balance|billing\s+limit|out\s+of\s+credits|too\s+many\s+requests|antigravity_quota_exhausted|antigravity_rate_limited)\b|额度.*(?:用尽|上限|不足|耗尽)|触发限流|请求过于频繁/i;

function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = resolve(filePath, '..');
  mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(temp, filePath);
}

function stripPresentationDirectives(raw: string): string {
  return raw
    .replace(/^\s*::created-thread\{[^}\r\n]*\bthreadId="[^"\r\n]+"[^}\r\n]*\}\s*$/gm, '')
    .replace(/^\s*::(?:klaus-)?inline-vis(?:-frame)?\{path="[^"\r\n]+"\}\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function truncateCleanly(value: string, maxChars: number): string {
  const cleaned = stripPresentationDirectives(value);
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function selectTurnFinalText(
  orderedIds: readonly string[],
  messagesById: ReadonlyMap<string, { phase: string; text: string }>,
): string {
  for (let i = orderedIds.length - 1; i >= 0; i--) {
    const entry = messagesById.get(orderedIds[i]!);
    if (entry?.phase === 'final_answer' && entry.text.trim()) {
      return stripPresentationDirectives(entry.text);
    }
  }
  for (let i = orderedIds.length - 1; i >= 0; i--) {
    const entry = messagesById.get(orderedIds[i]!);
    if (entry && entry.phase !== 'commentary' && entry.text.trim()) {
      return stripPresentationDirectives(entry.text);
    }
  }
  for (let i = orderedIds.length - 1; i >= 0; i--) {
    const entry = messagesById.get(orderedIds[i]!);
    if (entry?.text.trim()) {
      return stripPresentationDirectives(entry.text);
    }
  }
  return '';
}

function normalizeWorkerStatus(raw: unknown): BotWorkerStatus {
  if (
    raw === 'working'
    || raw === 'waiting'
    || raw === 'needs_input'
    || raw === 'done'
    || raw === 'failed'
    || raw === 'stopped'
  ) {
    return raw;
  }
  return 'done';
}

function normalizeWakeupKind(raw: unknown): WorkerWakeupKind {
  if (raw === 'done' || raw === 'failed' || raw === 'needs_input' || raw === 'usage_limit') {
    return raw;
  }
  return 'done';
}

function normalizeStringArray(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
      if (out.length >= limit) break;
    }
  }
  return out;
}

function parseEpochTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNumber = Number(raw.trim());
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber < 1e12 ? Math.round(asNumber * 1000) : Math.round(asNumber);
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function extractUsageLimitInfo(
  ev: Record<string, unknown>,
  errorDetail: string,
  now: number,
): { isUsageLimit: boolean; resetAt: number | null } {
  const kind = string(ev.kind).trim().toLowerCase();
  const details = object(ev.errorDetails);
  const detailsKind = string(details?.kind).trim().toLowerCase();
  const isUsageLimit =
    kind === 'rate_limit'
    || kind === 'quota'
    || kind === 'usage_limit'
    || detailsKind === 'rate_limit'
    || detailsKind === 'quota'
    || detailsKind === 'usage_limit'
    || USAGE_OR_RATE_LIMIT_RE.test(errorDetail);

  if (!isUsageLimit) {
    return { isUsageLimit: false, resetAt: null };
  }

  const retryAfterMs = typeof ev.retryAfterMs === 'number' && Number.isFinite(ev.retryAfterMs) && ev.retryAfterMs > 0
    ? ev.retryAfterMs
    : (typeof details?.retryAfterMs === 'number' && Number.isFinite(details.retryAfterMs) && details.retryAfterMs > 0
      ? details.retryAfterMs
      : null);

  let resetAt = retryAfterMs !== null ? Math.round(now + retryAfterMs) : null;
  if (resetAt === null) {
    resetAt =
      parseEpochTimestamp(ev.resetAt)
      ?? parseEpochTimestamp(ev.resetsAt)
      ?? parseEpochTimestamp(details?.resetAt)
      ?? parseEpochTimestamp(details?.resetsAt);
  }

  return { isUsageLimit: true, resetAt };
}

function formatResetClock(resetAt: number, now: number): string {
  const target = new Date(resetAt);
  const current = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(target.getHours())}:${pad(target.getMinutes())}`;
  const sameDay =
    target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  if (sameDay) return hhmm;
  return `${pad(target.getMonth() + 1)}-${pad(target.getDate())} ${hhmm}`;
}

function formatUsageLimitSummary(errorDetail: string, resetAt: number | null, now: number, isChinese: boolean): string {
  if (resetAt !== null && resetAt > now) {
    const clock = formatResetClock(resetAt, now);
    return isChinese
      ? `模型额度或速率已达上限 · 预计 ${clock} 恢复`
      : `Usage or rate limit reached · resets around ${clock}`;
  }
  const shortReason = truncateCleanly(errorDetail, 180);
  if (isChinese) {
    return shortReason
      ? `模型额度或速率等待中：${shortReason}`
      : '模型额度或速率已达上限，等待恢复';
  }
  return shortReason
    ? `Waiting on usage or rate limit: ${shortReason}`
    : 'Usage or rate limit reached; waiting to resume';
}

export function applyBotCoordinatorThreadToolOverrides(spec: Json): Json {
  const row = object(spec);
  const name = string(row?.name);
  if (name === 'create_thread') {
    const schema = object(row.inputSchema);
    const props = object(schema.properties);
    const target = object(props.target);
    const anyOf = Array.isArray(target.anyOf) ? target.anyOf.map((branch, index) => {
      if (index !== 0) return branch;
      const bObj = object(branch);
      const bProps = object(bObj.properties);
      const env = object(bProps.environment);
      if (!Object.keys(env).length) return branch;
      return {
        ...bObj,
        properties: {
          ...bProps,
          environment: {
            ...env,
            description: BOT_COORDINATOR_ENVIRONMENT_DESCRIPTION,
          },
        },
      };
    }) : target.anyOf;
    const modelProp = object(props.model);
    return {
      ...row,
      description: BOT_COORDINATOR_CREATE_THREAD_DESCRIPTION,
      inputSchema: {
        ...schema,
        properties: {
          ...props,
          ...(Object.keys(target).length ? { target: { ...target, ...(anyOf ? { anyOf } : {}) } } : {}),
          ...(Object.keys(modelProp).length
            ? { model: { ...modelProp, description: BOT_COORDINATOR_MODEL_PARAMETER_DESCRIPTION } }
            : {}),
        },
      },
    };
  }
  if (name === 'send_message_to_thread') {
    const schema = object(row.inputSchema);
    const props = object(schema.properties);
    const modelProp = object(props.model);
    return {
      ...row,
      description: BOT_COORDINATOR_SEND_MESSAGE_DESCRIPTION,
      ...(Object.keys(modelProp).length ? {
        inputSchema: {
          ...schema,
          properties: {
            ...props,
            model: { ...modelProp, description: BOT_COORDINATOR_MODEL_PARAMETER_DESCRIPTION },
          },
        },
      } : {}),
    };
  }
  return spec;
}

export function formatWorkerWakeupMessage(args: {
  kind: WorkerWakeupKind;
  title: string;
  detail: string;
  isChinese: boolean;
}): string {
  const body = truncateCleanly(args.detail, MAX_WAKEUP_DETAIL_CHARS);
  if (args.isChinese) {
    if (args.kind === 'done') {
      return body
        ? `任务「${args.title}」已完成本轮处理：\n\n${body}`
        : `任务「${args.title}」已完成本轮处理。`;
    }
    if (args.kind === 'usage_limit') {
      return body
        ? `任务「${args.title}」因模型额度或限流暂时挂起等待：\n\n${body}`
        : `任务「${args.title}」因模型额度或限流暂时挂起等待恢复。`;
    }
    if (args.kind === 'failed') {
      return body
        ? `任务「${args.title}」执行出错：\n\n${body}`
        : `任务「${args.title}」执行出错，请打开该任务查看详情。`;
    }
    return body
      ? `任务「${args.title}」正在等待你的确认或补充信息：\n\n${body}`
      : `任务「${args.title}」正在等待你的确认，请打开该任务卡片处理。`;
  }
  if (args.kind === 'done') {
    return body
      ? `Task "${args.title}" completed this turn:\n\n${body}`
      : `Task "${args.title}" completed this turn.`;
  }
  if (args.kind === 'usage_limit') {
    return body
      ? `Task "${args.title}" is paused waiting for usage or rate limits to reset:\n\n${body}`
      : `Task "${args.title}" is paused waiting for usage or rate limits to reset.`;
  }
  if (args.kind === 'failed') {
    return body
      ? `Task "${args.title}" encountered an error:\n\n${body}`
      : `Task "${args.title}" encountered an error.`;
  }
  return body
    ? `Task "${args.title}" is waiting for your confirmation or answer:\n\n${body}`
    : `Task "${args.title}" is waiting for your confirmation.`;
}

export function extractInteractionPromptDetail(channel: string, raw: Json, isChinese: boolean): {
  sessionId: string;
  requestId: string;
  detail: string;
  options?: BotItemOption[];
  multiSelect?: boolean;
} | null {
  if (
    channel !== 'permission:request'
    && channel !== 'elicit:request'
    && channel !== 'question:requested'
    && channel !== 'question:request'
    && channel !== 'planning-input:requested'
    && channel !== 'planning-input:request'
  ) {
    return null;
  }
  const value = object(raw);
  const sessionId = string(value?.sessionId).trim();
  const requestId = string(value?.requestId).trim();
  if (!sessionId || !requestId) return null;

  let detail = '';
  let extractedQuestions: Json[] = [];
  if (
    channel === 'planning-input:requested'
    || channel === 'planning-input:request'
    || channel === 'question:requested'
    || channel === 'question:request'
    || channel === 'elicit:request'
  ) {
    extractedQuestions = Array.isArray(value?.questions)
      ? value.questions
      : Array.isArray(object(value?.toolInput)?.questions)
        ? (object(value?.toolInput)!.questions as Json[])
        : [];
    detail = extractedQuestions
      .map(q => string(object(q)?.question).trim())
      .filter(Boolean)
      .join(' / ');
  }
  if (!detail && channel === 'permission:request') {
    const input = object(value?.toolInput);
    const questions = Array.isArray(input?.questions) ? input.questions : [];
    if (questions.length > 0) {
      extractedQuestions = questions;
      detail = questions
        .map(q => string(object(q)?.question).trim())
        .filter(Boolean)
        .join(' / ');
    } else {
      const msg = string(value?.message).trim();
      const toolName = string(value?.toolName).trim();
      const cmd = string(input?.command).trim();
      detail = msg || (cmd ? `${toolName || 'bash'}: ${cmd}` : toolName);
    }
  }
  if (!detail) {
    detail = string(value?.prompt).trim() || string(value?.message).trim();
  }
  if (!detail) {
    detail = channel === 'permission:request'
      ? (isChinese ? '需要批准工具或命令权限' : 'Tool or command approval required')
      : (isChinese ? '需要回答问题以继续执行' : 'User answer required to continue');
  }
  let options: BotItemOption[] | undefined;
  let multiSelect: boolean | undefined;
  if (extractedQuestions.length === 1) {
    const firstQuestion = object(extractedQuestions[0]);
    const normalized = normalizeBotItemOptions(firstQuestion?.options);
    if (normalized.length > 0) {
      options = normalized;
      if (firstQuestion?.multiSelect === true) {
        multiSelect = true;
      }
    }
  }
  return {
    sessionId,
    requestId,
    detail: truncateCleanly(detail, 360),
    ...(options ? { options } : {}),
    ...(multiSelect ? { multiSelect } : {}),
  };
}

export function extractInteractionResolutionDetail(channel: string, raw: Json): {
  sessionId: string;
  requestId: string;
} | null {
  if (
    channel !== 'permission:resolved'
    && channel !== 'elicit:resolved'
    && channel !== 'question:resolved'
    && channel !== 'planning-input:resolved'
  ) {
    return null;
  }
  const value = object(raw);
  if (channel === 'question:resolved' && value?.state === 'pending') return null;
  if (channel === 'planning-input:resolved' && value?.status === 'pending') return null;
  const sessionId = string(value?.sessionId).trim();
  const requestId = string(value?.requestId).trim();
  if (!sessionId) return null;
  return { sessionId, requestId };
}

export class BotWorkerLifecycleStore {
  private readonly loadedBots = new Set<string>();
  private readonly workersByBot = new Map<string, TrackedBotWorker[]>();
  private readonly activeWorkerByBotOrigin = new Map<string, Map<string, string>>();
  private readonly heldWakeupsByBot = new Map<string, HeldWorkerWakeup[]>();
  private readonly workerByThreadId = new Map<string, TrackedBotWorker>();
  private readonly lastWakeupAtByThread = new Map<string, number>();
  private readonly botManagedTurnIds = new Map<string, number>();
  private readonly directUserTurnIds = new Map<string, number>();
  private readonly streamingByWorker = new Map<string, StreamingWorkerTurnState>();
  private readonly pendingChannelWakeups = new Map<string, PendingChannelWakeupState[]>();

  constructor(
    private readonly botDirFor: (botId: string) => string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private ledgerPath(botId: string): string {
    return join(this.botDirFor(botId), 'workers.json');
  }

  hydrateBots(botIds: readonly string[]): void {
    for (const botId of botIds) {
      this.ensureLoaded(botId);
    }
  }

  forgetBot(botId: string): void {
    const list = this.workersByBot.get(botId) ?? [];
    for (const worker of list) {
      if (this.workerByThreadId.get(worker.threadId)?.botId === botId) {
        this.workerByThreadId.delete(worker.threadId);
      }
      this.streamingByWorker.delete(worker.threadId);
    }
    this.workersByBot.delete(botId);
    this.activeWorkerByBotOrigin.delete(botId);
    this.heldWakeupsByBot.delete(botId);
    this.loadedBots.delete(botId);
  }

  private ensureLoaded(botId: string): void {
    if (this.loadedBots.has(botId)) return;
    this.loadedBots.add(botId);
    const path = this.ledgerPath(botId);
    if (!existsSync(path)) {
      this.workersByBot.set(botId, []);
      this.activeWorkerByBotOrigin.set(botId, new Map());
      this.heldWakeupsByBot.set(botId, []);
      return;
    }
    try {
      const raw = object(JSON.parse(readFileSync(path, 'utf8')));
      const rows = Array.isArray(raw?.workers) ? raw.workers : [];
      const parsed: TrackedBotWorker[] = [];
      for (const item of rows) {
        const obj = object(item);
        const threadId = string(obj?.threadId).trim();
        const originSessionId = string(obj?.originSessionId).trim();
        if (!threadId || !originSessionId) continue;
        const worker: TrackedBotWorker = {
          threadId,
          botId,
          originSessionId,
          originGroupId: typeof obj?.originGroupId === 'string' && obj.originGroupId.trim() ? obj.originGroupId.trim() : null,
          originChannelBinding: obj?.originChannelBinding && typeof obj.originChannelBinding === 'object' && !Array.isArray(obj.originChannelBinding)
            ? (obj.originChannelBinding as JsonObject)
            : null,
          title: string(obj?.title).trim() || threadId,
          workdir: typeof obj?.workdir === 'string' && obj.workdir.trim() ? obj.workdir.trim() : null,
          status: normalizeWorkerStatus(obj?.status),
          awaitingBotWakeup: obj?.awaitingBotWakeup === true,
          lastSummary: typeof obj?.lastSummary === 'string' && obj.lastSummary.trim() ? obj.lastSummary.trim() : null,
          pendingQuestion: typeof obj?.pendingQuestion === 'string' && obj.pendingQuestion.trim() ? obj.pendingQuestion.trim() : null,
          pendingRequestIds: normalizeStringArray(obj?.pendingRequestIds, MAX_PENDING_REQUEST_IDS),
          usageLimitResetAt: typeof obj?.usageLimitResetAt === 'number' && Number.isFinite(obj.usageLimitResetAt) && obj.usageLimitResetAt > 0
            ? Math.round(obj.usageLimitResetAt)
            : null,
          reportedTurnKeys: normalizeStringArray(obj?.reportedTurnKeys, MAX_REPORTED_TURN_KEYS),
          reportedRequestIds: normalizeStringArray(obj?.reportedRequestIds, MAX_REPORTED_REQUEST_IDS),
          forgottenOrigins: normalizeStringArray(obj?.forgottenOrigins, 16),
          unattendedFollowUpCount: typeof obj?.unattendedFollowUpCount === 'number' && Number.isFinite(obj.unattendedFollowUpCount) && obj.unattendedFollowUpCount > 0
            ? Math.floor(obj.unattendedFollowUpCount)
            : 0,
          unattendedFollowUpSessions: normalizeStringArray(obj?.unattendedFollowUpSessions, 8),
          turnGeneration: typeof obj?.turnGeneration === 'number' && Number.isFinite(obj.turnGeneration) && obj.turnGeneration >= 0
            ? Math.floor(obj.turnGeneration)
            : 1,
          createdAt: typeof obj?.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : this.now(),
          updatedAt: typeof obj?.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : this.now(),
        };
        parsed.push(worker);
        this.workerByThreadId.set(threadId, worker);
        if (parsed.length >= MAX_WORKERS_PER_BOT) break;
      }
      const originMap = new Map<string, string>();
      const rawOrigins = object(raw?.activeWorkerByOrigin);
      const validThreadIds = new Set(parsed.map(w => w.threadId));
      for (const [originId, targetId] of Object.entries(rawOrigins ?? {})) {
        if (typeof targetId === 'string' && validThreadIds.has(targetId)) {
          originMap.set(originId, targetId);
        }
      }
      const parsedHeld: HeldWorkerWakeup[] = [];
      const rawHeld = Array.isArray(raw?.heldWakeups) ? raw.heldWakeups : [];
      for (const item of rawHeld) {
        const obj = object(item);
        const workerThreadId = string(obj?.workerThreadId).trim();
        const originSessionId = string(obj?.originSessionId).trim();
        const wakeupMessage = string(obj?.wakeupMessage).trim();
        if (!workerThreadId || !originSessionId || !wakeupMessage) continue;
        const reason: HeldWorkerWakeupReason = obj?.reason === 'delivery_failed' ? 'delivery_failed' : 'paused';
        const attempts = typeof obj?.attempts === 'number' && Number.isFinite(obj.attempts) && obj.attempts >= 0
          ? Math.floor(obj.attempts)
          : 0;
        const lastError = typeof obj?.lastError === 'string' && obj.lastError.trim()
          ? obj.lastError.trim().slice(0, 240)
          : null;
        const nextRetryAt = typeof obj?.nextRetryAt === 'number' && Number.isFinite(obj.nextRetryAt) && obj.nextRetryAt > 0
          ? Math.round(obj.nextRetryAt)
          : null;
        const lastAttemptAt = typeof obj?.lastAttemptAt === 'number' && Number.isFinite(obj.lastAttemptAt) && obj.lastAttemptAt > 0
          ? Math.round(obj.lastAttemptAt)
          : null;
        const workerTurnGeneration = typeof obj?.workerTurnGeneration === 'number'
          && Number.isFinite(obj.workerTurnGeneration)
          && obj.workerTurnGeneration >= 0
          ? Math.floor(obj.workerTurnGeneration)
          : null;
        parsedHeld.push({
          workerThreadId,
          workerTitle: string(obj?.workerTitle).trim() || workerThreadId,
          kind: normalizeWakeupKind(obj?.kind),
          detail: string(obj?.detail).trim(),
          wakeupMessage,
          originSessionId,
          originGroupId: typeof obj?.originGroupId === 'string' && obj.originGroupId.trim() ? obj.originGroupId.trim() : null,
          originChannelBinding: obj?.originChannelBinding && typeof obj.originChannelBinding === 'object' && !Array.isArray(obj.originChannelBinding)
            ? (obj.originChannelBinding as JsonObject)
            : null,
          queuedAt: typeof obj?.queuedAt === 'number' && Number.isFinite(obj.queuedAt) ? obj.queuedAt : this.now(),
          reason,
          attempts,
          lastError,
          nextRetryAt,
          lastAttemptAt,
          workerTurnGeneration,
        });
        if (parsedHeld.length >= MAX_HELD_WAKEUPS_PER_BOT) break;
      }
      this.workersByBot.set(botId, parsed);
      this.activeWorkerByBotOrigin.set(botId, originMap);
      this.heldWakeupsByBot.set(botId, parsedHeld);
    } catch {
      this.workersByBot.set(botId, []);
      this.activeWorkerByBotOrigin.set(botId, new Map());
      this.heldWakeupsByBot.set(botId, []);
    }
  }

  private persist(botId: string): void {
    const workers = this.workersByBot.get(botId) ?? [];
    const originMap = this.activeWorkerByBotOrigin.get(botId) ?? new Map<string, string>();
    const heldWakeups = this.heldWakeupsByBot.get(botId) ?? [];
    const payload: PersistedWorkerLedger = {
      version: 1,
      workers,
      activeWorkerByOrigin: Object.fromEntries(originMap.entries()),
      ...(heldWakeups.length > 0 ? { heldWakeups } : {}),
    };
    try {
      atomicWriteJson(this.ledgerPath(botId), payload);
    } catch {
      // Ignore transient disk write failures when a Bot directory is being removed.
    }
  }

  ownerForWorker(threadId: string): TrackedBotWorker | undefined {
    return this.workerByThreadId.get(threadId);
  }

  private recordTurnOwnership(
    target: Map<string, number>,
    opposite: Map<string, number>,
    threadId: string,
    turnId: string | null | undefined,
    now = this.now(),
  ): void {
    const cleanThread = threadId.trim();
    const cleanTurn = typeof turnId === 'string' ? turnId.trim() : '';
    if (!cleanThread || !cleanTurn) return;
    const key = `${cleanThread}:${cleanTurn}`;
    opposite.delete(key);
    target.delete(key);
    target.set(key, now);
    while (target.size > MAX_TRACKED_TURN_OWNERSHIP_KEYS) {
      const oldest = target.keys().next().value;
      if (oldest === undefined) break;
      target.delete(oldest);
    }
  }

  noteEngineTurnStarted(threadId: string, turnAliases: Iterable<string>): void {
    const cleanThread = threadId.trim();
    if (!cleanThread) return;
    const worker = this.workerByThreadId.get(cleanThread);
    const now = this.now();
    if (worker?.awaitingBotWakeup) {
      for (const alias of turnAliases) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, cleanThread, alias, now);
      }
      return;
    }
    this.lastWakeupAtByThread.delete(cleanThread);
    if (worker) {
      for (const alias of turnAliases) {
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, cleanThread, alias, now);
      }
    }
  }

  noteDirectUserTurnStarted(threadId: string): void {
    const cleanThread = threadId.trim();
    if (!cleanThread) return;
    this.lastWakeupAtByThread.delete(cleanThread);
    const worker = this.workerByThreadId.get(cleanThread);
    if (!worker) return;
    const hadState =
      worker.awaitingBotWakeup
      || worker.status === 'waiting'
      || worker.status === 'needs_input'
      || worker.pendingRequestIds.length > 0
      || worker.pendingQuestion !== null;
    worker.awaitingBotWakeup = false;
    if (worker.status === 'waiting' || worker.status === 'needs_input') {
      worker.status = 'done';
    }
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    const held = this.heldWakeupsByBot.get(worker.botId);
    if (held && held.some(item => item.workerThreadId === cleanThread && item.kind === 'needs_input')) {
      this.heldWakeupsByBot.set(
        worker.botId,
        held.filter(item => !(item.workerThreadId === cleanThread && item.kind === 'needs_input')),
      );
    }
    this.streamingByWorker.delete(cleanThread);
    if (hadState) {
      worker.updatedAt = this.now();
      this.persist(worker.botId);
    }
  }

  isBotManagedWorkerTurn(threadId: string, turnId?: string | null, now = this.now()): boolean {
    if (!threadId) return false;
    const cleanTurn = typeof turnId === 'string' && turnId.trim() ? turnId.trim() : null;
    if (cleanTurn) {
      const key = `${threadId}:${cleanTurn}`;
      if (this.botManagedTurnIds.has(key)) return true;
      if (this.directUserTurnIds.has(key)) return false;
    }
    const worker = this.workerByThreadId.get(threadId);
    if (!worker) return false;
    if (worker.awaitingBotWakeup) {
      if (cleanTurn) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, threadId, cleanTurn, now);
      }
      return true;
    }
    const wokeAt = this.lastWakeupAtByThread.get(threadId);
    if (wokeAt !== undefined) {
      if (now - wokeAt < RECENT_WORKER_WAKEUP_GRACE_MS) return true;
      this.lastWakeupAtByThread.delete(threadId);
    }
    return false;
  }

  listWorkers(botId: string): TrackedBotWorker[] {
    this.ensureLoaded(botId);
    return [...(this.workersByBot.get(botId) ?? [])];
  }

  holdWakeup(botId: string, entry: HeldWorkerWakeup): void {
    this.ensureLoaded(botId);
    const existing = this.heldWakeupsByBot.get(botId) ?? [];
    const filtered = existing.filter(item => item.workerThreadId !== entry.workerThreadId);
    const next = [...filtered, entry].slice(-MAX_HELD_WAKEUPS_PER_BOT);
    this.heldWakeupsByBot.set(botId, next);
    this.persist(botId);
  }

  clearHeldWakeupForWorker(botId: string, workerThreadId: string): boolean {
    this.ensureLoaded(botId);
    const existing = this.heldWakeupsByBot.get(botId) ?? [];
    if (!existing.some(item => item.workerThreadId === workerThreadId)) return false;
    this.heldWakeupsByBot.set(
      botId,
      existing.filter(item => item.workerThreadId !== workerThreadId),
    );
    this.persist(botId);
    return true;
  }

  isHeldWakeupSuperseded(entry: HeldWorkerWakeup): boolean {
    const current = this.workerByThreadId.get(entry.workerThreadId);
    if (!current) return false;
    if (
      typeof entry.workerTurnGeneration === 'number'
      && Number.isFinite(entry.workerTurnGeneration)
      && current.turnGeneration > entry.workerTurnGeneration
    ) {
      return true;
    }
    return false;
  }

  listHeldWakeups(botId: string): HeldWorkerWakeup[] {
    this.ensureLoaded(botId);
    return [...(this.heldWakeupsByBot.get(botId) ?? [])];
  }

  drainHeldWakeups(botId: string, predicate?: (entry: HeldWorkerWakeup) => boolean): HeldWorkerWakeup[] {
    this.ensureLoaded(botId);
    const current = this.heldWakeupsByBot.get(botId) ?? [];
    if (current.length === 0) return [];
    if (!predicate) {
      this.heldWakeupsByBot.set(botId, []);
      this.persist(botId);
      return [...current];
    }
    const drained: HeldWorkerWakeup[] = [];
    const remaining: HeldWorkerWakeup[] = [];
    for (const entry of current) {
      if (predicate(entry)) drained.push(entry);
      else remaining.push(entry);
    }
    if (drained.length === 0) return [];
    this.heldWakeupsByBot.set(botId, remaining);
    this.persist(botId);
    return drained;
  }

  retargetOriginSession(botId: string, previousSessionId: string, nextSessionId: string): number {
    const prev = previousSessionId.trim();
    const next = nextSessionId.trim();
    if (!prev || !next || prev === next) return 0;
    this.ensureLoaded(botId);
    let updated = 0;
    const now = this.now();
    for (const worker of this.workersByBot.get(botId) ?? []) {
      if (worker.originSessionId !== prev || worker.originGroupId) continue;
      if (
        worker.awaitingBotWakeup
        || worker.status === 'working'
        || worker.status === 'needs_input'
        || worker.status === 'waiting'
      ) {
        worker.originSessionId = next;
        worker.updatedAt = now;
        updated += 1;
      }
    }
    for (const held of this.heldWakeupsByBot.get(botId) ?? []) {
      if (held.originSessionId !== prev || held.originGroupId) continue;
      held.originSessionId = next;
      updated += 1;
    }
    if (updated > 0) {
      this.persist(botId);
    }
    return updated;
  }

  reconcileInterruptedWorkers(
    botId: string,
    isSessionWorking: (sessionId: string) => boolean,
    isChinese: boolean,
  ): TrackedBotWorker[] {
    this.ensureLoaded(botId);
    const workers = this.workersByBot.get(botId) ?? [];
    const reconciled: TrackedBotWorker[] = [];
    const now = this.now();
    for (const worker of workers) {
      if (worker.status !== 'working' && worker.status !== 'needs_input') continue;
      if (isSessionWorking(worker.threadId)) continue;
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = isChinese ? '应用重启前未完成，已停止' : 'Interrupted by app restart';
      worker.updatedAt = now;
      this.streamingByWorker.delete(worker.threadId);
      reconciled.push({ ...worker });
    }
    if (reconciled.length > 0) {
      this.persist(botId);
    }
    return reconciled;
  }

  clearActiveWorkerForOrigin(botId: string, originSessionId?: string | null): string | null {
    this.ensureLoaded(botId);
    const origins = this.activeWorkerByBotOrigin.get(botId);
    if (!origins || origins.size === 0) return null;
    const markForgotten = (originKey: string, threadId: string): void => {
      const target = this.workerByThreadId.get(threadId);
      if (!target) return;
      const prev = target.forgottenOrigins ?? [];
      if (!prev.includes(originKey)) {
        target.forgottenOrigins = [...prev, originKey].slice(-16);
      }
    };
    if (originSessionId && originSessionId.trim()) {
      const key = originSessionId.trim();
      const previous = origins.get(key) ?? null;
      if (!previous) return null;
      markForgotten(key, previous);
      origins.delete(key);
      this.persist(botId);
      return previous;
    }
    const first = origins.values().next().value ?? null;
    for (const [originKey, threadId] of origins.entries()) {
      markForgotten(originKey, threadId);
    }
    origins.clear();
    this.persist(botId);
    return first;
  }

  recordDispatch(args: {
    botId: string;
    callerSessionId: string;
    originGroupId?: string | null;
    originChannelBinding?: JsonObject | null;
    threadId: string;
    title: string;
    workdir?: string;
  }): TrackedBotWorker {
    this.ensureLoaded(args.botId);
    const now = this.now();
    const list = this.workersByBot.get(args.botId) ?? [];
    const existing = list.find(w => w.threadId === args.threadId);
    const worker: TrackedBotWorker = {
      threadId: args.threadId,
      botId: args.botId,
      originSessionId: args.callerSessionId,
      originGroupId: args.originGroupId ?? existing?.originGroupId ?? null,
      originChannelBinding: args.originChannelBinding ?? existing?.originChannelBinding ?? null,
      title: args.title,
      workdir: args.workdir ?? existing?.workdir ?? null,
      status: 'working',
      awaitingBotWakeup: true,
      lastSummary: existing?.lastSummary ?? null,
      pendingQuestion: null,
      pendingRequestIds: [],
      usageLimitResetAt: null,
      reportedTurnKeys: existing?.reportedTurnKeys ?? [],
      reportedRequestIds: existing?.reportedRequestIds ?? [],
      forgottenOrigins: (existing?.forgottenOrigins ?? []).filter(id => id !== args.callerSessionId),
      unattendedFollowUpCount: 0,
      unattendedFollowUpSessions: [],
      turnGeneration: (existing?.turnGeneration ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = [worker, ...list.filter(w => w.threadId !== args.threadId)].slice(0, MAX_WORKERS_PER_BOT);
    this.workersByBot.set(args.botId, next);
    this.workerByThreadId.set(args.threadId, worker);
    let origins = this.activeWorkerByBotOrigin.get(args.botId);
    if (!origins) {
      origins = new Map();
      this.activeWorkerByBotOrigin.set(args.botId, origins);
    }
    origins.set(args.callerSessionId, args.threadId);
    const held = this.heldWakeupsByBot.get(args.botId);
    if (held && held.some(item => item.workerThreadId === args.threadId)) {
      this.heldWakeupsByBot.set(
        args.botId,
        held.filter(item => item.workerThreadId !== args.threadId),
      );
    }
    this.streamingByWorker.delete(args.threadId);
    this.persist(args.botId);
    return worker;
  }

  recordFollowUp(args: {
    botId: string;
    callerSessionId: string;
    originGroupId?: string | null;
    originChannelBinding?: JsonObject | null;
    threadId: string;
    fallbackTitle?: string;
    workdir?: string | null;
    preserveOrigin?: boolean;
    unattended?: boolean;
  }): TrackedBotWorker | null {
    this.ensureLoaded(args.botId);
    const existingOwner = this.workerByThreadId.get(args.threadId);
    if (existingOwner && existingOwner.botId !== args.botId) {
      const ownerStillActive =
        existingOwner.awaitingBotWakeup
        || existingOwner.status === 'working'
        || existingOwner.status === 'needs_input'
        || existingOwner.status === 'waiting';
      if (ownerStillActive || args.unattended) {
        return null;
      }
      const prevOrigins = this.activeWorkerByBotOrigin.get(existingOwner.botId);
      if (prevOrigins) {
        let detached = false;
        for (const [originKey, targetThreadId] of prevOrigins.entries()) {
          if (targetThreadId === args.threadId) {
            prevOrigins.delete(originKey);
            detached = true;
          }
        }
        if (detached) this.persist(existingOwner.botId);
      }
    }
    const now = this.now();
    const list = this.workersByBot.get(args.botId) ?? [];
    const existing = list.find(w => w.threadId === args.threadId);
    if (args.unattended && !existing) {
      return null;
    }
    const keepOrigin = Boolean(args.preserveOrigin && existing);
    const originSessionId = keepOrigin ? existing!.originSessionId : args.callerSessionId;
    const prevUnattendedSessions = existing?.unattendedFollowUpSessions ?? [];
    const nextUnattendedSessions = args.unattended
      ? [...prevUnattendedSessions.filter(id => id !== args.callerSessionId), args.callerSessionId].slice(-8)
      : [];
    const worker: TrackedBotWorker = {
      threadId: args.threadId,
      botId: args.botId,
      originSessionId,
      originGroupId: keepOrigin ? existing!.originGroupId : (args.originGroupId ?? existing?.originGroupId ?? null),
      originChannelBinding: keepOrigin ? existing!.originChannelBinding : (args.originChannelBinding ?? existing?.originChannelBinding ?? null),
      title: existing?.title || args.fallbackTitle?.trim() || args.threadId,
      workdir: existing?.workdir ?? (typeof args.workdir === 'string' && args.workdir.trim() ? args.workdir.trim() : null),
      status: 'working',
      awaitingBotWakeup: true,
      lastSummary: existing?.lastSummary ?? null,
      pendingQuestion: null,
      pendingRequestIds: [],
      usageLimitResetAt: null,
      reportedTurnKeys: existing?.reportedTurnKeys ?? [],
      reportedRequestIds: existing?.reportedRequestIds ?? [],
      forgottenOrigins: (existing?.forgottenOrigins ?? []).filter(id => id !== originSessionId),
      unattendedFollowUpCount: args.unattended ? (existing?.unattendedFollowUpCount ?? 0) + 1 : 0,
      unattendedFollowUpSessions: nextUnattendedSessions,
      turnGeneration: (existing?.turnGeneration ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = [worker, ...list.filter(w => w.threadId !== args.threadId)].slice(0, MAX_WORKERS_PER_BOT);
    this.workersByBot.set(args.botId, next);
    this.workerByThreadId.set(args.threadId, worker);
    if (!args.unattended) {
      let origins = this.activeWorkerByBotOrigin.get(args.botId);
      if (!origins) {
        origins = new Map();
        this.activeWorkerByBotOrigin.set(args.botId, origins);
      }
      origins.set(originSessionId, args.threadId);
    }
    const held = this.heldWakeupsByBot.get(args.botId);
    if (held && held.some(item => item.workerThreadId === args.threadId)) {
      this.heldWakeupsByBot.set(
        args.botId,
        held.filter(item => item.workerThreadId !== args.threadId),
      );
    }
    const existingStream = this.streamingByWorker.get(args.threadId);
    if (existingStream?.turnId) {
      this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, args.threadId, existingStream.turnId, now);
    }
    this.streamingByWorker.delete(args.threadId);
    this.persist(args.botId);
    return worker;
  }

  authorizeUnattendedFollowUp(botId: string, callerSessionId: string, targetThreadId: string): { allowed: boolean; reason?: string } {
    this.ensureLoaded(botId);
    const worker = this.workerByThreadId.get(targetThreadId);
    if (!worker || worker.botId !== botId) {
      return {
        allowed: false,
        reason: 'A scheduled Bot run may only follow up on Worker conversations previously dispatched by the same Bot.',
      };
    }
    if ((worker.unattendedFollowUpSessions ?? []).includes(callerSessionId)) {
      return {
        allowed: false,
        reason: 'This scheduled run already sent a follow-up to that Worker conversation. Wait for the next run or report the status.',
      };
    }
    if ((worker.unattendedFollowUpCount ?? 0) >= MAX_UNATTENDED_FOLLOW_UPS_PER_WORKER) {
      return {
        allowed: false,
        reason: `Automatic scheduled follow-up limit (${MAX_UNATTENDED_FOLLOW_UPS_PER_WORKER}) reached for Worker "${worker.title}" without user interaction. Record the blocker with bot_manage_item (status: "needs_you") so the owner can review it.`,
      };
    }
    return { allowed: true };
  }

  activeWorkerForOrigin(originSessionId: string, botId: string): TrackedBotWorker | null {
    this.ensureLoaded(botId);
    const targetId = this.activeWorkerByBotOrigin.get(botId)?.get(originSessionId);
    if (!targetId) return null;
    const worker = (this.workersByBot.get(botId) ?? []).find(w => w.threadId === targetId);
    if (!worker) return null;
    const isLive = worker.status === 'working' || worker.status === 'needs_input' || worker.status === 'waiting';
    if (!isLive && this.now() - worker.updatedAt > RECENT_FOLLOW_UP_WINDOW_MS) {
      return null;
    }
    return worker;
  }

  buildFollowUpRoutingNote(
    originSessionId: string,
    botId: string,
    options?: { openItemThreadIds?: ReadonlySet<string> },
  ): string {
    this.ensureLoaded(botId);
    const current = this.activeWorkerForOrigin(originSessionId, botId);
    const now = this.now();
    const openItemThreadIds = options?.openItemThreadIds;
    const isLiveStatus = (status: BotWorkerStatus): boolean =>
      status === 'working' || status === 'waiting' || status === 'needs_input';

    const eligibleOthers = (this.workersByBot.get(botId) ?? []).filter(
      w => w.threadId !== current?.threadId && !(w.forgottenOrigins ?? []).includes(originSessionId),
    );
    const liveOthers = eligibleOthers
      .filter(w => isLiveStatus(w.status))
      .sort((a, b) => {
        const rank = (s: BotWorkerStatus) => (s === 'needs_input' ? 0 : s === 'working' ? 1 : 2);
        return rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt;
      });
    const recentSettledOthers = eligibleOthers
      .filter(w => !isLiveStatus(w.status) && (
        now - w.updatedAt <= RECENT_COMPLETED_CANDIDATE_WINDOW_MS
        || Boolean(openItemThreadIds?.has(w.threadId))
      ))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const others = [...liveOthers, ...recentSettledOthers].slice(0, MAX_ROUTING_CANDIDATE_WORKERS);

    if (!current && others.length === 0) return '';

    const describeWorker = (w: TrackedBotWorker): string => {
      const repoLabel = w.workdir ? `, repo: ${basename(w.workdir)} (${w.workdir})` : '';
      const qNote = w.pendingQuestion ? `, waiting on: "${w.pendingQuestion.slice(0, 120)}"` : '';
      const limitNote = w.status === 'waiting' && w.usageLimitResetAt
        ? `, quota resets around ${formatResetClock(w.usageLimitResetAt, now)}`
        : '';
      const summaryPreview = !isLiveStatus(w.status) && w.lastSummary
        ? `, summary: "${truncateCleanly(w.lastSummary.replace(/\s+/g, ' '), 110)}"`
        : '';
      return `\`${w.threadId}\` — "${w.title}" [status: ${w.status}${repoLabel}${qNote}${limitNote}${summaryPreview}]`;
    };

    const lines = [
      '<system-reminder>',
      'Active Worker routing context for this Bot conversation:',
    ];
    if (current) {
      lines.push(`- Current bound Worker for this chat: ${describeWorker(current)}`);
    }
    for (const other of others) {
      const prefix = isLiveStatus(other.status) ? 'Active Worker' : 'Recent completed Worker';
      lines.push(`- ${prefix}: ${describeWorker(other)}`);
    }
    if (current) {
      lines.push(
        `Routing rule: Forward with \`send_message_to_thread\` (\`threadId: "${current.threadId}"\`, or another listed Worker ID above when the user revisits that earlier task; pass any user-attached file paths in \`attachments\`) ONLY when the user's message continues, refines, clarifies, answers, or inspects that specific task ("${current.title}" or a listed task above), then finish your turn immediately without inspecting repository files yourself. Even when targeting the same repository${current.workdir ? ` (\`${basename(current.workdir)}\`)` : ''}, if the user starts a genuinely separate feature, bug fix, or unrelated investigation, dispatch a fresh isolated Worker with \`create_thread\` (prefer \`environment: { type: "worktree" }\` on Git repositories) rather than mixing unrelated work into an existing Worker. If the user asks to drop/forget the current task and switch topics without starting a Worker yet, call \`bot_manage_item\` with \`action: "forget_work"\`.`,
      );
    } else {
      lines.push(
        'Routing rule: Reuse a listed Worker above via `send_message_to_thread` ONLY when the user explicitly follows up on or refines that specific task; even in the same repository, dispatch a fresh isolated Worker via `create_thread` for any separate task — do NOT inspect external project files inline.',
      );
    }
    lines.push('</system-reminder>');
    return lines.join('\n');
  }

  private clearPendingWorkerRequest(worker: TrackedBotWorker, requestId: string): WorkerStatusChangeSignal | null {
    const beforeCount = worker.pendingRequestIds.length;
    if (requestId) {
      worker.pendingRequestIds = worker.pendingRequestIds.filter(id => id !== requestId);
    } else {
      worker.pendingRequestIds = [];
    }
    const clearedAll = worker.pendingRequestIds.length === 0;
    const wasNeedsInput = worker.status === 'needs_input';

    if (clearedAll) {
      const held = this.heldWakeupsByBot.get(worker.botId);
      if (held && held.some(item => item.workerThreadId === worker.threadId && item.kind === 'needs_input')) {
        this.heldWakeupsByBot.set(
          worker.botId,
          held.filter(item => !(item.workerThreadId === worker.threadId && item.kind === 'needs_input')),
        );
      }
      if (wasNeedsInput) {
        worker.status = 'working';
        worker.pendingQuestion = null;
        worker.awaitingBotWakeup = true;
      }
    }

    if (beforeCount !== worker.pendingRequestIds.length || wasNeedsInput) {
      worker.updatedAt = this.now();
      this.persist(worker.botId);
      return {
        reason: 'request_resolved',
        worker: { ...worker },
        clearedAllPendingRequests: clearedAll,
      };
    }
    return null;
  }

  private transitionWaitingToWorking(worker: TrackedBotWorker): WorkerStatusChangeSignal | null {
    if (worker.status !== 'waiting' && worker.status !== 'needs_input') return null;
    const wasWaiting = worker.status === 'waiting';
    worker.status = 'working';
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    worker.awaitingBotWakeup = true;
    worker.updatedAt = this.now();
    this.persist(worker.botId);
    return {
      reason: wasWaiting ? 'resumed_working' : 'request_resolved',
      worker: { ...worker },
      clearedAllPendingRequests: true,
    };
  }

  observeWorkerChatEvent(raw: Json, isChinese: boolean): WorkerObservationOutcome {
    const ev = object(raw);
    const sessionId = string(ev?.sessionId).trim();
    const type = string(ev?.type).trim();
    if (!sessionId || !type) return { wakeup: null, statusChange: null };

    const worker = this.workerByThreadId.get(sessionId);
    if (!worker) return { wakeup: null, statusChange: null };

    if (type === 'stream_mode' && string(ev?.mode) === 'requesting' && !worker.awaitingBotWakeup) {
      this.lastWakeupAtByThread.delete(sessionId);
    }

    if (
      type === 'permission_resolved'
      || type === 'elicit_resolved'
      || type === 'permission_cancelled'
      || type === 'elicit_cancelled'
    ) {
      const requestId = string(ev?.requestId).trim();
      return {
        wakeup: null,
        statusChange: this.clearPendingWorkerRequest(worker, requestId),
      };
    }

    let stream = this.streamingByWorker.get(sessionId);
    if (!stream) {
      stream = {
        turnId: null,
        orderedMessageIds: [],
        messagesById: new Map(),
        lastError: null,
        lastUsageLimit: null,
      };
      this.streamingByWorker.set(sessionId, stream);
    }

    const eventTurnId = string(ev?.turnId).trim() || null;
    if (eventTurnId) {
      if (worker.awaitingBotWakeup) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, sessionId, eventTurnId);
      } else if (worker.status !== 'waiting' && worker.status !== 'needs_input') {
        if (!this.botManagedTurnIds.has(`${sessionId}:${eventTurnId}`)) {
          this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, sessionId, eventTurnId);
        }
      }
    }
    if (type === 'user_message' || (type === 'stream_mode' && ev?.mode === 'requesting' && eventTurnId && stream.turnId && eventTurnId !== stream.turnId)) {
      stream.turnId = eventTurnId;
      stream.orderedMessageIds = [];
      stream.messagesById.clear();
      stream.lastError = null;
      stream.lastUsageLimit = null;
      if (worker.status === 'waiting' || worker.status === 'needs_input') {
        return { wakeup: null, statusChange: this.transitionWaitingToWorking(worker) };
      }
      if (type === 'user_message' && (worker.status === 'stopped' || worker.status === 'done' || worker.status === 'failed')) {
        worker.status = 'working';
        worker.updatedAt = this.now();
        this.persist(worker.botId);
      }
      return { wakeup: null, statusChange: null };
    }
    if (eventTurnId && !stream.turnId) {
      stream.turnId = eventTurnId;
    }

    if (type === 'text_delta' && ev?.phase !== 'analysis' && ev?.phase !== 'reasoning') {
      const msgKey = string(ev?.messageId).trim() || `part-${string(ev?.phase).trim() || 'answer'}`;
      const existing = stream.messagesById.get(msgKey);
      if (!existing) {
        stream.orderedMessageIds.push(msgKey);
        stream.messagesById.set(msgKey, { phase: string(ev?.phase).trim(), text: string(ev?.text) });
      } else {
        existing.text += string(ev?.text);
        if (typeof ev?.phase === 'string' && ev.phase.trim()) existing.phase = ev.phase.trim();
      }
      stream.lastError = null;
      stream.lastUsageLimit = null;
      const statusChange = (worker.status === 'needs_input' || worker.status === 'waiting')
        ? this.transitionWaitingToWorking(worker)
        : null;
      return { wakeup: null, statusChange };
    }

    if (type === 'message_complete' && typeof ev?.text === 'string') {
      const msgKey = string(ev?.messageId).trim() || `part-${stream.orderedMessageIds.length || 1}`;
      const phase = string(ev?.phase).trim();
      if (!stream.messagesById.has(msgKey)) {
        stream.orderedMessageIds.push(msgKey);
      }
      stream.messagesById.set(msgKey, { phase, text: ev.text });
      stream.lastError = null;
      stream.lastUsageLimit = null;
      return { wakeup: null, statusChange: null };
    }

    if (type === 'tool_start') {
      stream.lastError = null;
      stream.lastUsageLimit = null;
      const statusChange = (worker.status === 'needs_input' || worker.status === 'waiting')
        ? this.transitionWaitingToWorking(worker)
        : null;
      return { wakeup: null, statusChange };
    }

    if (type === 'api_error' && ev?.terminal !== true) {
      const errText = string(ev?.error).trim() || string(ev?.message).trim();
      if (errText) stream.lastError = errText;
      if (ev) {
        const limit = extractUsageLimitInfo(ev, errText, this.now());
        if (limit.isUsageLimit) stream.lastUsageLimit = limit;
      }
      return { wakeup: null, statusChange: null };
    }

    if (type === 'interrupted') {
      const hadPending = worker.pendingRequestIds.length > 0 || worker.status === 'needs_input';
      const wasActive = worker.status === 'working'
        || worker.status === 'needs_input'
        || worker.status === 'waiting'
        || worker.awaitingBotWakeup;
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = isChinese ? '已手动停止' : 'Stopped by user';
      worker.updatedAt = this.now();
      if (wasActive) {
        const held = this.heldWakeupsByBot.get(worker.botId);
        if (held && held.some(item => item.workerThreadId === sessionId)) {
          this.heldWakeupsByBot.set(
            worker.botId,
            held.filter(item => item.workerThreadId !== sessionId),
          );
        }
      }
      this.streamingByWorker.delete(sessionId);
      this.persist(worker.botId);
      return {
        wakeup: null,
        statusChange: wasActive
          ? { reason: 'stopped', worker: { ...worker }, clearedAllPendingRequests: hadPending }
          : null,
      };
    }

    const isTerminalFailure =
      (type === 'api_error' && ev?.terminal === true)
      || type === 'auth_required'
      || (type === 'done' && !eventTurnId && Boolean(stream.lastError) && selectTurnFinalText(stream.orderedMessageIds, stream.messagesById) === '');

    if (!isTerminalFailure && type !== 'done') {
      return { wakeup: null, statusChange: null };
    }

    const explicitTurnId = eventTurnId || stream.turnId;
    if (explicitTurnId && worker.reportedTurnKeys.includes(explicitTurnId)) {
      this.streamingByWorker.delete(sessionId);
      return { wakeup: null, statusChange: null };
    }

    const now = this.now();
    const capturedSummary = selectTurnFinalText(stream.orderedMessageIds, stream.messagesById);
    const errorDetail = string(ev?.error).trim()
      || string(ev?.reason).trim()
      || stream.lastError
      || (isChinese ? '任务会话执行中断' : 'Worker conversation failed');

    const limitInfo = (type === 'api_error' && ev?.terminal === true && ev)
      ? extractUsageLimitInfo(ev, errorDetail, now)
      : (type === 'done' && capturedSummary === '' && stream.lastUsageLimit?.isUsageLimit ? stream.lastUsageLimit : null);
    if (limitInfo?.isUsageLimit) {
      const detail = formatUsageLimitSummary(errorDetail, limitInfo.resetAt, now, isChinese);
      const shouldWakeCoordinator = worker.awaitingBotWakeup;
      if (shouldWakeCoordinator) {
        this.lastWakeupAtByThread.set(sessionId, now);
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, sessionId, explicitTurnId, now);
      } else {
        this.lastWakeupAtByThread.delete(sessionId);
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, sessionId, explicitTurnId, now);
      }
      worker.status = 'waiting';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = limitInfo.resetAt;
      worker.lastSummary = detail;
      worker.turnGeneration += 1;
      if (explicitTurnId) {
        worker.reportedTurnKeys = [...worker.reportedTurnKeys, explicitTurnId].slice(-MAX_REPORTED_TURN_KEYS);
      }
      worker.updatedAt = now;
      this.streamingByWorker.delete(sessionId);
      this.persist(worker.botId);
      return {
        wakeup: {
          kind: 'usage_limit',
          worker: { ...worker },
          detail,
          wakeupMessage: formatWorkerWakeupMessage({
            kind: 'usage_limit',
            title: worker.title,
            detail,
            isChinese,
          }),
          shouldWakeCoordinator,
        },
        statusChange: null,
      };
    }

    const kind: 'done' | 'failed' = isTerminalFailure ? 'failed' : 'done';
    const detail = kind === 'failed'
      ? truncateCleanly(errorDetail, 400)
      : truncateCleanly(capturedSummary || (isChinese ? '已完成本轮任务' : 'Worker turn completed'), MAX_WORKER_SUMMARY_CHARS);

    const shouldWakeCoordinator = worker.awaitingBotWakeup;
    if (shouldWakeCoordinator) {
      this.lastWakeupAtByThread.set(sessionId, now);
      this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, sessionId, explicitTurnId, now);
    } else {
      this.lastWakeupAtByThread.delete(sessionId);
      this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, sessionId, explicitTurnId, now);
    }
    worker.status = kind;
    worker.awaitingBotWakeup = false;
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    worker.lastSummary = detail;
    worker.turnGeneration += 1;
    if (explicitTurnId) {
      worker.reportedTurnKeys = [...worker.reportedTurnKeys, explicitTurnId].slice(-MAX_REPORTED_TURN_KEYS);
    }
    worker.updatedAt = now;
    this.streamingByWorker.delete(sessionId);
    this.persist(worker.botId);

    return {
      wakeup: {
        kind,
        worker: { ...worker },
        detail,
        wakeupMessage: formatWorkerWakeupMessage({
          kind,
          title: worker.title,
          detail: kind === 'done' ? capturedSummary : detail,
          isChinese,
        }),
        shouldWakeCoordinator,
      },
      statusChange: null,
    };
  }

  observeWorkerInteractionChannel(channel: string, raw: Json, isChinese: boolean): WorkerObservationOutcome {
    const resolved = extractInteractionResolutionDetail(channel, raw);
    if (resolved) {
      const worker = this.workerByThreadId.get(resolved.sessionId);
      if (!worker) return { wakeup: null, statusChange: null };
      return {
        wakeup: null,
        statusChange: this.clearPendingWorkerRequest(worker, resolved.requestId),
      };
    }

    const parsed = extractInteractionPromptDetail(channel, raw, isChinese);
    if (!parsed) return { wakeup: null, statusChange: null };
    const worker = this.workerByThreadId.get(parsed.sessionId);
    if (!worker) return { wakeup: null, statusChange: null };
    if (!worker.awaitingBotWakeup && worker.status !== 'needs_input') {
      return { wakeup: null, statusChange: null };
    }

    if (!worker.pendingRequestIds.includes(parsed.requestId)) {
      worker.pendingRequestIds = [...worker.pendingRequestIds, parsed.requestId].slice(-MAX_PENDING_REQUEST_IDS);
    }
    if (worker.reportedRequestIds.includes(parsed.requestId)) {
      worker.updatedAt = this.now();
      this.persist(worker.botId);
      return { wakeup: null, statusChange: null };
    }

    const shouldWakeCoordinator = worker.awaitingBotWakeup;
    worker.status = 'needs_input';
    worker.usageLimitResetAt = null;
    worker.pendingQuestion = parsed.detail;
    worker.reportedRequestIds = [...worker.reportedRequestIds, parsed.requestId].slice(-MAX_REPORTED_REQUEST_IDS);
    worker.updatedAt = this.now();
    this.persist(worker.botId);

    return {
      wakeup: {
        kind: 'needs_input',
        worker: { ...worker },
        detail: parsed.detail,
        wakeupMessage: formatWorkerWakeupMessage({
          kind: 'needs_input',
          title: worker.title,
          detail: parsed.detail,
          isChinese,
        }),
        shouldWakeCoordinator,
        ...(parsed.options ? { options: parsed.options } : {}),
        ...(parsed.multiSelect ? { multiSelect: parsed.multiSelect } : {}),
      },
      statusChange: null,
    };
  }

  armPendingChannelWakeup(coordinatorSessionId: string, binding: JsonObject): void {
    const bindingKey = JSON.stringify(binding);
    const queue = this.pendingChannelWakeups.get(coordinatorSessionId) ?? [];
    const last = queue[queue.length - 1];
    if (last && last.bindingKey === bindingKey) {
      return;
    }
    queue.push({
      binding,
      bindingKey,
      orderedMessageIds: [],
      messagesById: new Map(),
    });
    if (queue.length > 16) {
      queue.splice(0, queue.length - 16);
    }
    this.pendingChannelWakeups.set(coordinatorSessionId, queue);
  }

  disarmPendingChannelWakeup(coordinatorSessionId: string, binding: JsonObject): void {
    const queue = this.pendingChannelWakeups.get(coordinatorSessionId);
    if (!queue || queue.length === 0) return;
    const bindingKey = JSON.stringify(binding);
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const entry = queue[i]!;
      if (entry.bindingKey === bindingKey && entry.orderedMessageIds.length === 0) {
        queue.splice(i, 1);
        break;
      }
    }
    if (queue.length === 0) {
      this.pendingChannelWakeups.delete(coordinatorSessionId);
    }
  }

  observeCoordinatorChatEvent(raw: Json): { binding: JsonObject; text: string } | null {
    const ev = object(raw);
    const sessionId = string(ev?.sessionId).trim();
    const type = string(ev?.type).trim();
    if (!sessionId || !type) return null;
    const queue = this.pendingChannelWakeups.get(sessionId);
    const pending = queue?.[0];
    if (!pending || !queue) return null;

    if (type === 'text_delta' && ev?.phase !== 'analysis' && ev?.phase !== 'reasoning') {
      const msgKey = string(ev?.messageId).trim() || `part-${string(ev?.phase).trim() || 'answer'}`;
      const existing = pending.messagesById.get(msgKey);
      if (!existing) {
        pending.orderedMessageIds.push(msgKey);
        pending.messagesById.set(msgKey, { phase: string(ev?.phase).trim(), text: string(ev?.text) });
      } else {
        existing.text += string(ev?.text);
      }
      return null;
    }

    if (type === 'message_complete' && typeof ev?.text === 'string') {
      const msgKey = string(ev?.messageId).trim() || `part-${pending.orderedMessageIds.length || 1}`;
      if (!pending.messagesById.has(msgKey)) {
        pending.orderedMessageIds.push(msgKey);
      }
      pending.messagesById.set(msgKey, { phase: string(ev?.phase).trim(), text: ev.text });
      return null;
    }

    if (type === 'interrupted' || (type === 'api_error' && ev?.terminal === true)) {
      queue.shift();
      if (queue.length === 0) this.pendingChannelWakeups.delete(sessionId);
      return null;
    }

    if (type === 'done') {
      queue.shift();
      if (queue.length === 0) this.pendingChannelWakeups.delete(sessionId);
      const replyText = selectTurnFinalText(pending.orderedMessageIds, pending.messagesById);
      if (!replyText) return null;
      return { binding: pending.binding, text: replyText };
    }

    return null;
  }
}
