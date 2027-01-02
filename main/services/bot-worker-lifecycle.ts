import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import type { Json } from '../ipc/contract';
import { replyPreview } from './thread-tool-projection';
import { isLocalizableWorkerFailure, workerFailureText } from '../../shared/turn-interruption';
import {
  isRemoteWorkerHostId,
  LOCAL_WORKER_HOST_ID,
  normalizeBotItemOptions,
  normalizeWorkerHostId,
  parseWorkerSessionKey,
  workerSessionKey,
  type BotItemOption,
  type WorkerActivity,
  WORKER_ACTIVITY_KINDS,
} from '../../shared/bots';
import { object, string, type JsonObject } from './service-types';

export type BotWorkerStatus = 'working' | 'waiting' | 'needs_input' | 'done' | 'failed' | 'stopped';
export type WorkerWakeupKind = 'done' | 'failed' | 'needs_input' | 'usage_limit';
export type HeldWorkerWakeupReason = 'paused' | 'delivery_failed';

export interface TrackedBotWorker {
  lastActivity?: WorkerActivity;
  lastFollowUpId?: string;
  threadId: string;
  hostId: string;
  hostName?: string | null;
  botId: string;
  originSessionId: string;
  originGroupId: string | null;
  originChannelBinding: JsonObject | null;
  title: string;
  workdir: string | null;
  status: BotWorkerStatus;
  awaitingBotWakeup: boolean;
  wasAwaitingBotWakeupBeforeStop?: boolean;
  lastContinuedAt?: number;
  lastSummary: string | null;
  pendingQuestion: string | null;
  pendingRequestIds: string[];
  usageLimitResetAt: number | null;
  reportedTurnKeys: string[];
  reportedRequestIds: string[];
  forgottenOrigins?: string[];
  unattendedFollowUpCount?: number;
  unattendedFollowUpSessions?: string[];
  remoteOffline?: boolean;
  remoteOfflineSince?: number | null;
  turnGeneration: number;
  createdAt: number;
  updatedAt: number;
}

export interface HeldWorkerWakeup {
  workerThreadId: string;
  workerHostId?: string;
  workerHostName?: string | null;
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

export interface RemoteWorkerReadSnapshot {
  thread?: JsonObject | null;
  turns?: readonly Json[];
}

interface PersistedWorkerLedger {
  version: 1;
  workers: TrackedBotWorker[];
  activeWorkerByOrigin: Record<string, string>;
  heldWakeups?: HeldWorkerWakeup[];
}

interface StreamingWorkerTurnState {
  seenActivity: Set<string>;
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

export interface WorkerContinuedResult {
  worker: TrackedBotWorker;
  rearmedWakeup: boolean;
  previousStatus: BotWorkerStatus;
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
const USAGE_LIMIT_FALLBACK_TTL_MS = 6 * 60 * 60 * 1000;
const LOCAL_WORKER_CATALOG_GRACE_MS = 15_000;

export function isWaitingWorkerExpired(
  worker: Pick<TrackedBotWorker, 'status' | 'usageLimitResetAt' | 'updatedAt'>,
  now: number,
): boolean {
  if (worker.status !== 'waiting') return false;
  if (typeof worker.usageLimitResetAt === 'number' && Number.isFinite(worker.usageLimitResetAt) && worker.usageLimitResetAt > 0) {
    return worker.usageLimitResetAt <= now;
  }
  return now - worker.updatedAt >= USAGE_LIMIT_FALLBACK_TTL_MS;
}

const BOT_COORDINATOR_CREATE_THREAD_DESCRIPTION =
  'Dispatch a dedicated Worker conversation for repository work (feature implementation, bug fixes, codebase investigation or Q&A, code review, verification), media production, or multi-step tasks so this Bot coordinator conversation stays fast and responsive. '
  + 'Do not wait for the user to ask for a "new chat" — proactively dispatch Worker conversations instead of inspecting or editing project repositories inline. '
  + 'Call list_projects first when needed; prefer environment: { type: "worktree" } on Git repositories when making code changes so parallel Workers remain isolated, or { type: "local" } for read-only investigation or explicit main-checkout work. '
  + 'Forward relevant user files in attachments. Omit model for routine dispatch unless the user explicitly requires one; when omitted, the Worker automatically uses this Bot\'s configured Worker model or inherits this Bot conversation\'s model. '
  + 'Close any decision the owner has answered before dispatch. The host maintains the execution card. '
  + 'After a successful call, include ::created-thread{threadId="..."} (or ::created-thread{threadId="..." hostId="..."} when dispatched on another computer) on its own line in your response and end your turn immediately without calling wait_threads — the host automatically wakes this Bot conversation when the Worker completes, fails, or needs user input (both locally and across connected computers).';

const BOT_COORDINATOR_MODEL_PARAMETER_DESCRIPTION =
  'Omit model for routine dispatch unless the user explicitly requires one. When switching a paused Worker to a different model via continue_thread (preferred) or send_message_to_thread, pass "<source>:<modelId>" ONLY when the user explicitly chose that target model or previously authorized specific fallback models; this changes only the target conversation and never alters the default for new conversations. Never switch a Worker to a different model without explicit user authorization.';

const BOT_COORDINATOR_CONTINUE_THREAD_DESCRIPTION =
  'Resume a paused, stopped, failed, or quota-exhausted Worker conversation directly from its last checkpoint WITHOUT inserting a new user message bubble (matching the Continue/Retry button in that conversation; only a lightweight system status line is recorded). '
  + 'ALWAYS prefer continue_thread over send_message_to_thread when switching a paused Worker to another model, resuming after switching accounts for the same model, or retrying after a transient failure when there are no new user instructions or attachments to deliver. '
  + 'HARD RULE for switching to a DIFFERENT model: inspect read-only availability first via account.usage {source:"all"}, relevant *Auth.status, and session.mainModelOptions/model.tierOptions (without changing the global active source or opening login tabs). '
  + 'If another eligible account under the same source still has remaining quota for the SAME model, you may switch to that available account and call continue_thread (omitting model). '
  + 'If continuing requires switching to a DIFFERENT model, NEVER switch on your own unless the user explicitly specified allowed fallback model(s) beforehand — report the blocker with available signed-in models and quota, mark the work item needs_you (with structured options for 2–4 choices), and wait for the user\'s explicit choice. Only after the user approves a target model, call continue_thread with model:"<source>:<modelId>" (target conversation only; never alters the global new-chat default). '
  + 'Pass hostId alongside threadId for a remote Worker. Close only the answered decision card before continuing, then end your turn promptly without calling wait_threads — the host automatically tracks and wakes this Bot.';

const BOT_COORDINATOR_SEND_MESSAGE_DESCRIPTION =
  'Forward a follow-up instruction, clarification, answer, extra requirement, or steering note to a Worker conversation this Bot dispatched (or to another conversation the user explicitly asked to message). '
  + 'You are authorized to forward owner follow-ups on the same task (in-flight or recently completed) directly to your dispatched Worker without asking for separate confirmation first; if the user starts a separate, unrelated task — even in the same repository — dispatch a new isolated Worker with create_thread instead. Ask first only before discarding substantial in-progress work. '
  + 'Do NOT use send_message_to_thread merely to switch a paused Worker\'s model or retry after a failure when there are no new instructions or attachments — use continue_thread instead so no synthetic user message bubble is inserted into the Worker chat. '
  + 'When a Worker is waiting on a structured user question card (`ask_user_async`, `ask_user`, or `request_user_input`), call `answer_thread_question` (with `threadId` and `requestId`) instead of `send_message_to_thread` so the pending question card is properly closed and settled. '
  + 'When a managed Worker pauses on quota_exhausted, a long rate-limit reset, model_unlisted/model entitlement refusal, or source login expiry, inspect read-only availability first via account.usage {source:"all"}, relevant *Auth.status, and session.mainModelOptions/model.tierOptions (without changing the global active source or opening login tabs). '
  + 'If another eligible account under the same source still has remaining quota for the SAME model, you may switch to that available account and resume the Worker from its checkpoint via continue_thread (omitting model). '
  + 'HARD RULE for switching to a DIFFERENT model: if the current model has no available account with quota and continuing requires switching to a different model, NEVER switch the Worker to another model on your own unless the user explicitly specified allowed fallback model(s) beforehand. Instead, report the blocker together with the available signed-in models and remaining quota from your read-only check, mark the work item needs_you (with structured options when offering 2–4 concrete model choices), and ask the user which model to switch to. Only after the user specifies a target model (or per a prior explicit fallback rule), call continue_thread with model:"<source>:<modelId>" (target conversation only; never alters the global new-chat default) to resume from its checkpoint without inserting a user bubble. '
  + 'Pass relevant local file paths in attachments when the user supplied screenshots or documents. When targeting a Worker on another computer, always pass its hostId alongside threadId. '
  + 'Close only the answered decision before forwarding. The host tracks the execution card and sends completion or blocker notifications automatically. Finish your turn promptly without polling wait_threads.';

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

export function selectTurnFinalText(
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

function activityKind(event: JsonObject): WorkerActivity['kind'] | undefined {
  if (event.type === 'tool_end' && !event.skipped) return event.isError ? 'error' : 'result';
  if (event.type === 'tool_start') {
    switch (string(event.toolName).toLowerCase()) {
      case 'bash': return 'command';
      case 'read': return 'read';
      case 'edit': case 'write': case 'multi_edit': case 'apply_patch': return 'edit';
      case 'glob': case 'grep': case 'file_search': case 'web_search': return 'search';
      default: return 'tool';
    }
  }
  if ((event.type === 'text_delta' || event.type === 'message_complete') && string(event.text).trim()) {
    if (event.phase === 'commentary') return 'progress';
    if (event.phase === 'final_answer') return 'reply';
  }
  return undefined;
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
  if (name === 'continue_thread') {
    const schema = object(row.inputSchema);
    const props = object(schema.properties);
    const modelProp = object(props.model);
    return {
      ...row,
      description: BOT_COORDINATOR_CONTINUE_THREAD_DESCRIPTION,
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

function workerKeyOf(worker: Pick<TrackedBotWorker, 'threadId' | 'hostId'>): string {
  return workerSessionKey(worker.threadId, worker.hostId);
}

function heldWakeupKeyOf(entry: Pick<HeldWorkerWakeup, 'workerThreadId' | 'workerHostId'>): string {
  return workerSessionKey(entry.workerThreadId, entry.workerHostId);
}

function formatRemoteHostTag(
  hostId: string | null | undefined,
  hostName: string | null | undefined,
  threadId: string | null | undefined,
  isChinese: boolean,
): string {
  const normalizedHost = normalizeWorkerHostId(hostId);
  if (!isRemoteWorkerHostId(normalizedHost)) return '';
  const cleanName = typeof hostName === 'string' && hostName.trim() ? hostName.trim() : normalizedHost;
  const hostDisplay = cleanName !== normalizedHost ? `${cleanName} (hostId: ${normalizedHost})` : normalizedHost;
  const cleanThread = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : '';
  if (isChinese) {
    return cleanThread
      ? `[远程主机: ${hostDisplay} | threadId: ${cleanThread}]`
      : `[远程主机: ${hostDisplay}]`;
  }
  return cleanThread
    ? `[Remote computer: ${hostDisplay} | threadId: ${cleanThread}]`
    : `[Remote computer: ${hostDisplay}]`;
}

function extractSnapshotAgentText(turn: JsonObject | null): string {
  if (!turn || !Array.isArray(turn.items) || (turn.omittedItems && !turn.tailIncluded)) return '';
  const orderedIds: string[] = [];
  const messagesById = new Map<string, { phase: string; text: string }>();
  let idx = 0;
  for (const rawItem of turn.items) {
    const item = object(rawItem);
    if (string(item?.type) !== 'agentMessage') continue;
    const text = string(item?.text);
    if (!text.trim()) continue;
    const id = string(item?.id).trim() || `snap-msg-${idx += 1}`;
    if (!messagesById.has(id)) orderedIds.push(id);
    messagesById.set(id, { phase: string(item?.phase).trim(), text });
  }
  return selectTurnFinalText(orderedIds, messagesById);
}

function isDirectManualRemoteUserMessage(ev: JsonObject): boolean {
  const outer = object(ev.message);
  const inner = object(outer?.message);
  if (inner?.steered === true) return false;
  const localRender = object(inner?.localRender);
  if (typeof localRender?.delegationKind === 'string' && localRender.delegationKind.trim()) {
    return false;
  }
  const content = inner?.content;
  if (typeof content === 'string') {
    return !content.includes('<klaus-delegation>');
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      const obj = object(part);
      if (typeof obj?.text === 'string' && obj.text.includes('<klaus-delegation>')) {
        return false;
      }
    }
    return true;
  }
  return true;
}

export function formatWorkerWakeupMessage(args: {
  kind: WorkerWakeupKind;
  title: string;
  detail: string;
  isChinese: boolean;
  hostId?: string | null;
  hostName?: string | null;
  threadId?: string | null;
}): string {
  const detailText = args.kind === 'done'
    ? replyPreview(stripPresentationDirectives(args.detail), MAX_WAKEUP_DETAIL_CHARS)
    : truncateCleanly(args.detail, MAX_WAKEUP_DETAIL_CHARS);
  const remoteTag = formatRemoteHostTag(args.hostId, args.hostName, args.threadId, args.isChinese);
  const body = remoteTag
    ? (detailText ? `${remoteTag}\n\n${detailText}` : remoteTag)
    : detailText;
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
  wakeupDetail?: string;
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
  let isAnswerableQuestion = false;
  if (
    channel === 'planning-input:requested'
    || channel === 'planning-input:request'
    || channel === 'question:requested'
    || channel === 'question:request'
    || channel === 'elicit:request'
  ) {
    const responseChannel = string(value?.responseChannel).trim();
    const toolName = string(value?.toolName).trim();
    const metaKind = string(object(object(value?.toolInput)?.metadata)?.kind).trim();
    const isMcpElicit = responseChannel === 'mcp-elicitation' || requestId.includes(':mcp:');
    extractedQuestions = Array.isArray(value?.questions)
      ? value.questions
      : Array.isArray(object(value?.toolInput)?.questions)
        ? (object(value?.toolInput)!.questions as Json[])
        : [];
    detail = extractedQuestions
      .map(q => string(object(q)?.question).trim())
      .filter(Boolean)
      .join(' / ');
    if (
      extractedQuestions.length > 0
      && !isMcpElicit
      && (channel !== 'elicit:request' || (toolName === 'ask_user' && metaKind !== 'orchestrator_fallback'))
    ) {
      isAnswerableQuestion = true;
    }
  }
  if (!detail && channel === 'permission:request') {
    const input = object(value?.toolInput);
    const toolName = string(value?.toolName).trim();
    const questions = Array.isArray(input?.questions) ? input.questions : [];
    if (questions.length > 0 && toolName === 'AskUserQuestion') {
      extractedQuestions = questions;
      isAnswerableQuestion = true;
      detail = questions
        .map(q => string(object(q)?.question).trim())
        .filter(Boolean)
        .join(' / ');
    } else {
      const msg = string(value?.message).trim();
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
  const shortDetail = truncateCleanly(detail, 360);
  let wakeupDetail: string;
  if (isAnswerableQuestion && extractedQuestions.length > 0) {
    const lines: string[] = [
      `threadId: ${sessionId}`,
      `requestId: ${requestId}`,
    ];
    for (let index = 0; index < extractedQuestions.length; index += 1) {
      const q = object(extractedQuestions[index]);
      const qPrompt = string(q?.question).trim();
      if (!qPrompt) continue;
      const qId = string(q?.id).trim() || qPrompt;
      const multiTag = q?.multiSelect === true ? (isChinese ? '（可多选）' : ' (multi-select)') : '';
      lines.push(`${index + 1}. [id: ${qId}]${multiTag} ${qPrompt}`);
      const qOpts = Array.isArray(q?.options) ? q.options : [];
      for (const rawOpt of qOpts) {
        const opt = object(rawOpt);
        const label = string(opt?.label).trim();
        if (!label) continue;
        const desc = string(opt?.description).trim();
        lines.push(desc ? `   - ${label}: ${desc}` : `   - ${label}`);
      }
    }
    lines.push(
      isChinese
        ? '处理指引：若该问题在已确认的用户意图与任务范围内可直接作答，请调用 `answer_thread_question`（传入 `threadId`、`requestId` 及 `answers`/`answer`）核销此询问卡；切勿仅用 `send_message_to_thread` 普通插话。若需用户亲自拍板，请调用 `bot_manage_item` 设为 `needs_you`。'
        : 'Coordinator action: if you can answer within the user\'s confirmed intent and task scope, call `answer_thread_question` (passing `threadId`, `requestId`, and `answers`/`answer`) to close this question card — do NOT send a plain message alone. If a human decision is needed, surface a `needs_you` card via `bot_manage_item`.',
    );
    wakeupDetail = lines.join('\n');
  } else {
    wakeupDetail = [
      `threadId: ${sessionId}`,
      `requestId: ${requestId}`,
      shortDetail,
      isChinese
        ? '注意：该请求属于工具权限或外部确认，不能用 `answer_thread_question` 代答，请通过 `bot_manage_item`（`needs_you`）提示用户亲自确认。'
        : 'Note: this request is a tool permission or external confirmation prompt that cannot be answered via `answer_thread_question`; notify the user via `bot_manage_item` (`needs_you`).',
    ].join('\n');
  }
  return {
    sessionId,
    requestId,
    detail: shortDetail,
    wakeupDetail,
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
  private readonly recentStartedTurnAliasesByThread = new Map<string, string[]>();
  private readonly streamingByWorker = new Map<string, StreamingWorkerTurnState>();
  private readonly pendingChannelWakeups = new Map<string, PendingChannelWakeupState[]>();

  private readonly activityDirty = new Set<string>();
  private activityTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly botDirFor: (botId: string) => string,
    private readonly now: () => number = () => Date.now(),
    private readonly onActivity?: () => void,
    private readonly isChineseLocale: () => boolean = () => true,
  ) {}

  flushActivity(): void {
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
    for (const botId of this.activityDirty) this.persist(botId);
    this.activityDirty.clear();
  }

  private noteActivity(worker: TrackedBotWorker, stream: StreamingWorkerTurnState, event: JsonObject): void {
    if (!worker.awaitingBotWakeup) return;
    const kind = activityKind(event);
    if (!kind) return;
    const id = string(event.toolCallId || event.messageId);
    if (id && event.type !== 'text_delta') {
      const key = event.type + ':' + id;
      if (stream.seenActivity.has(key)) return;
      if (stream.seenActivity.size >= 512) stream.seenActivity.delete(stream.seenActivity.values().next().value!);
      stream.seenActivity.add(key);
    }
    // Timestamp receipt of actual work only. Snapshot queries, connection
    // events, timers and dispatch acknowledgements never advance this clock.
    worker.lastActivity = { kind, at: this.now() };
    this.activityDirty.add(worker.botId);
    if (this.activityTimer) return;
    this.activityTimer = setTimeout(() => {
      this.flushActivity();
      this.onActivity?.();
    }, 3000);
    this.activityTimer.unref?.();
  }

  private ledgerPath(botId: string): string {
    return join(this.botDirFor(botId), 'workers.json');
  }

  hydrateBots(botIds: readonly string[]): void {
    for (const botId of botIds) {
      this.ensureLoaded(botId);
    }
  }

  forgetBot(botId: string): void {
    this.activityDirty.delete(botId);
    const list = this.workersByBot.get(botId) ?? [];
    for (const worker of list) {
      const key = workerKeyOf(worker);
      if (this.workerByThreadId.get(key)?.botId === botId) {
        this.workerByThreadId.delete(key);
      }
      this.recentStartedTurnAliasesByThread.delete(key);
      this.streamingByWorker.delete(key);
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
      const seenKeys = new Set<string>();
      for (const item of rows) {
        const obj = object(item);
        const rawThreadId = string(obj?.threadId).trim();
        const originSessionId = string(obj?.originSessionId).trim();
        if (!rawThreadId || !originSessionId) continue;
        const normalizedRef = parseWorkerSessionKey(rawThreadId, typeof obj?.hostId === 'string' ? obj.hostId : undefined);
        const threadId = normalizedRef.threadId;
        const hostId = normalizedRef.hostId;
        const key = normalizedRef.sessionKey;
        if (!threadId || !key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        const activity = object(obj?.lastActivity);
        const kind = WORKER_ACTIVITY_KINDS.find(value => value === activity.kind);
        const lastSummary = string(obj?.lastSummary).trim();
        const status = normalizeWorkerStatus(obj?.status);
        const isTerminalStatus = status === 'done' || status === 'failed' || status === 'stopped';
        const worker: TrackedBotWorker = {
          ...(kind && typeof activity.at === 'number' && Number.isFinite(activity.at) && activity.at > 0 && activity.at < 8.64e15
            ? { lastActivity: { kind, at: activity.at } } : {}),
          ...(typeof obj?.lastFollowUpId === 'string' ? { lastFollowUpId: obj.lastFollowUpId } : {}),
          threadId,
          hostId,
          ...(typeof obj?.hostName === 'string' && obj.hostName.trim() ? { hostName: obj.hostName.trim() } : {}),
          botId,
          originSessionId,
          originGroupId: typeof obj?.originGroupId === 'string' && obj.originGroupId.trim() ? obj.originGroupId.trim() : null,
          originChannelBinding: obj?.originChannelBinding && typeof obj.originChannelBinding === 'object' && !Array.isArray(obj.originChannelBinding)
            ? (obj.originChannelBinding as JsonObject)
            : null,
          title: string(obj?.title).trim() || threadId,
          workdir: typeof obj?.workdir === 'string' && obj.workdir.trim() ? obj.workdir.trim() : null,
          status,
          awaitingBotWakeup: !isTerminalStatus && obj?.awaitingBotWakeup === true,
          wasAwaitingBotWakeupBeforeStop: obj?.wasAwaitingBotWakeupBeforeStop === true,
          ...(typeof obj?.lastContinuedAt === 'number' && Number.isFinite(obj.lastContinuedAt) && obj.lastContinuedAt > 0
            ? { lastContinuedAt: Math.round(obj.lastContinuedAt) }
            : {}),
          lastSummary: lastSummary && isLocalizableWorkerFailure(lastSummary)
            ? workerFailureText(lastSummary, this.isChineseLocale()) : lastSummary || null,
          pendingQuestion: !isTerminalStatus && typeof obj?.pendingQuestion === 'string' && obj.pendingQuestion.trim()
            ? obj.pendingQuestion.trim()
            : null,
          pendingRequestIds: isTerminalStatus ? [] : normalizeStringArray(obj?.pendingRequestIds, MAX_PENDING_REQUEST_IDS),
          usageLimitResetAt: status === 'waiting'
            && typeof obj?.usageLimitResetAt === 'number'
            && Number.isFinite(obj.usageLimitResetAt)
            && obj.usageLimitResetAt > 0
            ? Math.round(obj.usageLimitResetAt)
            : null,
          reportedTurnKeys: normalizeStringArray(obj?.reportedTurnKeys, MAX_REPORTED_TURN_KEYS),
          reportedRequestIds: normalizeStringArray(obj?.reportedRequestIds, MAX_REPORTED_REQUEST_IDS),
          forgottenOrigins: normalizeStringArray(obj?.forgottenOrigins, 16),
          unattendedFollowUpCount: typeof obj?.unattendedFollowUpCount === 'number' && Number.isFinite(obj.unattendedFollowUpCount) && obj.unattendedFollowUpCount > 0
            ? Math.floor(obj.unattendedFollowUpCount)
            : 0,
          unattendedFollowUpSessions: normalizeStringArray(obj?.unattendedFollowUpSessions, 8),
          ...(obj?.remoteOffline === true ? { remoteOffline: true } : {}),
          ...(typeof obj?.remoteOfflineSince === 'number' && Number.isFinite(obj.remoteOfflineSince) && obj.remoteOfflineSince > 0
            ? { remoteOfflineSince: Math.round(obj.remoteOfflineSince) }
            : {}),
          turnGeneration: typeof obj?.turnGeneration === 'number' && Number.isFinite(obj.turnGeneration) && obj.turnGeneration >= 0
            ? Math.floor(obj.turnGeneration)
            : 1,
          createdAt: typeof obj?.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : this.now(),
          updatedAt: typeof obj?.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : this.now(),
        };
        parsed.push(worker);
        this.workerByThreadId.set(key, worker);
        if (parsed.length >= MAX_WORKERS_PER_BOT) break;
      }
      const originMap = new Map<string, string>();
      const rawOrigins = object(raw?.activeWorkerByOrigin);
      const validKeys = new Set(parsed.map(w => workerKeyOf(w)));
      for (const [originId, targetId] of Object.entries(rawOrigins ?? {})) {
        if (typeof targetId !== 'string') continue;
        const normalizedTarget = parseWorkerSessionKey(targetId).sessionKey;
        if (validKeys.has(normalizedTarget)) {
          originMap.set(originId, normalizedTarget);
        }
      }
      const parsedHeld: HeldWorkerWakeup[] = [];
      const rawHeld = Array.isArray(raw?.heldWakeups) ? raw.heldWakeups : [];
      for (const item of rawHeld) {
        const obj = object(item);
        const rawWorkerThreadId = string(obj?.workerThreadId).trim();
        const originSessionId = string(obj?.originSessionId).trim();
        const wakeupMessage = string(obj?.wakeupMessage).trim();
        if (!rawWorkerThreadId || !originSessionId || !wakeupMessage) continue;
        const normalizedHeldRef = parseWorkerSessionKey(
          rawWorkerThreadId,
          typeof obj?.workerHostId === 'string' ? obj.workerHostId : undefined,
        );
        const workerThreadId = normalizedHeldRef.threadId;
        const workerHostId = normalizedHeldRef.hostId;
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
        const detail = string(obj?.detail).trim();
        const legacyFailure = obj?.kind === 'failed' && isLocalizableWorkerFailure(detail);
        const safeDetail = legacyFailure ? workerFailureText(detail, this.isChineseLocale()) : detail;
        parsedHeld.push({
          workerThreadId,
          ...(isRemoteWorkerHostId(workerHostId) ? { workerHostId } : {}),
          ...(typeof obj?.workerHostName === 'string' && obj.workerHostName.trim() ? { workerHostName: obj.workerHostName.trim() } : {}),
          workerTitle: string(obj?.workerTitle).trim() || workerThreadId,
          kind: normalizeWakeupKind(obj?.kind),
          detail: safeDetail,
          wakeupMessage: legacyFailure ? wakeupMessage.replace(detail, safeDetail) : wakeupMessage,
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

  ownerForWorker(threadIdOrSessionKey: string, hostId?: string | null): TrackedBotWorker | undefined {
    const key = parseWorkerSessionKey(threadIdOrSessionKey, hostId).sessionKey;
    if (!key) return undefined;
    return this.workerByThreadId.get(key);
  }

  hasUnreportedActiveTurn(threadIdOrSessionKey: string, hostId?: string | null): boolean {
    const key = parseWorkerSessionKey(threadIdOrSessionKey, hostId).sessionKey;
    if (!key) return false;
    const worker = this.workerByThreadId.get(key);
    const stream = this.streamingByWorker.get(key);
    if (!worker || !stream?.turnId) return false;
    return !worker.reportedTurnKeys.includes(stream.turnId);
  }

  resolveWorkerSessionKeyForBot(botId: string, rawSessionId: string): string {
    const parsed = parseWorkerSessionKey(rawSessionId);
    if (!parsed.sessionKey) return '';
    if (parsed.isRemote) return parsed.sessionKey;
    this.ensureLoaded(botId);
    if (this.workerByThreadId.get(parsed.sessionKey)?.botId === botId) {
      return parsed.sessionKey;
    }
    const remoteMatches = (this.workersByBot.get(botId) ?? []).filter(
      w => isRemoteWorkerHostId(w.hostId) && w.threadId === parsed.threadId,
    );
    if (remoteMatches.length === 1) {
      return workerKeyOf(remoteMatches[0]!);
    }
    return parsed.sessionKey;
  }

  listActiveRemoteWorkers(hostId?: string | null): TrackedBotWorker[] {
    const filterHost = typeof hostId === 'string' && hostId.trim() ? normalizeWorkerHostId(hostId) : null;
    const out: TrackedBotWorker[] = [];
    for (const workers of this.workersByBot.values()) {
      for (const worker of workers) {
        if (!isRemoteWorkerHostId(worker.hostId)) continue;
        if (filterHost && worker.hostId !== filterHost) continue;
        if (
          worker.awaitingBotWakeup
          || worker.status === 'working'
          || worker.status === 'needs_input'
          || worker.status === 'waiting'
        ) {
          out.push({ ...worker });
        }
      }
    }
    return out;
  }

  markRemoteHostConnectivity(hostId: string, offline: boolean): TrackedBotWorker[] {
    const normalizedHost = normalizeWorkerHostId(hostId);
    if (!isRemoteWorkerHostId(normalizedHost)) return [];
    const now = this.now();
    const changed: TrackedBotWorker[] = [];
    const dirtyBots = new Set<string>();
    for (const [botId, workers] of this.workersByBot.entries()) {
      for (const worker of workers) {
        if (worker.hostId !== normalizedHost) continue;
        const isActive =
          worker.awaitingBotWakeup
          || worker.status === 'working'
          || worker.status === 'needs_input'
          || worker.status === 'waiting';
        if (!isActive && !worker.remoteOffline) continue;
        const nextOffline = isActive ? offline : false;
        if (Boolean(worker.remoteOffline) === nextOffline) continue;
        worker.remoteOffline = nextOffline;
        worker.remoteOfflineSince = nextOffline ? (worker.remoteOfflineSince ?? now) : null;
        worker.updatedAt = now;
        dirtyBots.add(botId);
        changed.push({ ...worker });
      }
    }
    for (const botId of dirtyBots) {
      this.persist(botId);
    }
    return changed;
  }

  updateRemoteHostName(hostId: string, hostName: string | null | undefined): void {
    const normalizedHost = normalizeWorkerHostId(hostId);
    const cleanName = typeof hostName === 'string' && hostName.trim() ? hostName.trim() : null;
    if (!isRemoteWorkerHostId(normalizedHost) || !cleanName) return;
    const dirtyBots = new Set<string>();
    for (const [botId, workers] of this.workersByBot.entries()) {
      for (const worker of workers) {
        if (worker.hostId === normalizedHost && worker.hostName !== cleanName) {
          worker.hostName = cleanName;
          dirtyBots.add(botId);
        }
      }
    }
    for (const botId of dirtyBots) {
      this.persist(botId);
    }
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

  noteEngineTurnStarted(threadId: string, turnAliases: Iterable<string>, hostId?: string | null): void {
    const key = parseWorkerSessionKey(threadId, hostId).sessionKey;
    if (!key) return;
    const worker = this.workerByThreadId.get(key);
    const now = this.now();
    const cleanedAliases: string[] = [];
    for (const alias of turnAliases) {
      const clean = typeof alias === 'string' ? alias.trim() : '';
      if (clean && !cleanedAliases.includes(clean)) cleanedAliases.push(clean);
    }
    if (cleanedAliases.length > 0) {
      this.recentStartedTurnAliasesByThread.set(key, cleanedAliases);
    }
    if (worker?.awaitingBotWakeup) {
      for (const alias of cleanedAliases) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, key, alias, now);
      }
      return;
    }
    this.lastWakeupAtByThread.delete(key);
    if (worker) {
      for (const alias of cleanedAliases) {
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, key, alias, now);
      }
    }
  }

  noteDirectUserTurnStarted(threadId: string, hostId?: string | null): void {
    const key = parseWorkerSessionKey(threadId, hostId).sessionKey;
    if (!key) return;
    this.lastWakeupAtByThread.delete(key);
    this.recentStartedTurnAliasesByThread.delete(key);
    const worker = this.workerByThreadId.get(key);
    if (!worker) return;
    const hadState =
      worker.awaitingBotWakeup
      || worker.wasAwaitingBotWakeupBeforeStop === true
      || worker.status === 'waiting'
      || worker.status === 'needs_input'
      || worker.pendingRequestIds.length > 0
      || worker.pendingQuestion !== null;
    worker.awaitingBotWakeup = false;
    worker.wasAwaitingBotWakeupBeforeStop = false;
    if (worker.status === 'waiting' || worker.status === 'needs_input') {
      worker.status = 'done';
    }
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    const held = this.heldWakeupsByBot.get(worker.botId);
    if (held && held.some(item => heldWakeupKeyOf(item) === key && item.kind === 'needs_input')) {
      this.heldWakeupsByBot.set(
        worker.botId,
        held.filter(item => !(heldWakeupKeyOf(item) === key && item.kind === 'needs_input')),
      );
    }
    this.streamingByWorker.delete(key);
    if (hadState) {
      worker.updatedAt = this.now();
      this.persist(worker.botId);
    }
  }

  noteWorkerContinued(
    threadId: string,
    options?: { hostId?: string | null; turnAliases?: Iterable<string>; forceRearmWakeup?: boolean },
  ): WorkerContinuedResult | null {
    const key = parseWorkerSessionKey(threadId, options?.hostId).sessionKey;
    if (!key) return null;
    const worker = this.workerByThreadId.get(key);
    if (!worker) return null;
    const now = this.now();
    const previousStatus = worker.status;
    const rearmedWakeup = Boolean(options?.forceRearmWakeup) || worker.awaitingBotWakeup || worker.wasAwaitingBotWakeupBeforeStop === true;

    worker.status = 'working';
    worker.awaitingBotWakeup = rearmedWakeup;
    worker.wasAwaitingBotWakeupBeforeStop = false;
    worker.lastSummary = null;
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    worker.remoteOffline = false;
    worker.remoteOfflineSince = null;
    worker.turnGeneration += 1;
    worker.lastContinuedAt = now;
    worker.updatedAt = now;

    const held = this.heldWakeupsByBot.get(worker.botId);
    if (held && held.some(item => heldWakeupKeyOf(item) === key)) {
      this.heldWakeupsByBot.set(
        worker.botId,
        held.filter(item => heldWakeupKeyOf(item) !== key),
      );
    }

    const existingStream = this.streamingByWorker.get(key);
    if (existingStream?.turnId && worker.reportedTurnKeys.includes(existingStream.turnId)) {
      this.streamingByWorker.delete(key);
    }

    const activeAliases = new Set<string>();
    if (options?.turnAliases) {
      for (const alias of options.turnAliases) {
        const clean = typeof alias === 'string' ? alias.trim() : '';
        if (clean && !worker.reportedTurnKeys.includes(clean)) activeAliases.add(clean);
      }
    }
    for (const alias of this.recentStartedTurnAliasesByThread.get(key) ?? []) {
      if (alias && !worker.reportedTurnKeys.includes(alias)) activeAliases.add(alias);
    }
    if (existingStream?.turnId && !worker.reportedTurnKeys.includes(existingStream.turnId)) {
      activeAliases.add(existingStream.turnId);
    }
    if (activeAliases.size > 0) {
      this.recentStartedTurnAliasesByThread.set(key, [...activeAliases].slice(-8));
    }

    if (rearmedWakeup) {
      for (const alias of activeAliases) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, key, alias, now);
      }
    } else {
      this.lastWakeupAtByThread.delete(key);
      for (const alias of activeAliases) {
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, key, alias, now);
      }
    }

    this.persist(worker.botId);
    return {
      worker: { ...worker },
      rearmedWakeup,
      previousStatus,
    };
  }

  isBotManagedWorkerTurn(threadId: string, turnId?: string | null, now = this.now(), hostId?: string | null): boolean {
    const key = parseWorkerSessionKey(threadId, hostId).sessionKey;
    if (!key) return false;
    const cleanTurn = typeof turnId === 'string' && turnId.trim() ? turnId.trim() : null;
    if (cleanTurn) {
      const turnKey = `${key}:${cleanTurn}`;
      if (this.botManagedTurnIds.has(turnKey)) return true;
      if (this.directUserTurnIds.has(turnKey)) return false;
    }
    const worker = this.workerByThreadId.get(key);
    if (!worker) return false;
    if (worker.awaitingBotWakeup) {
      if (cleanTurn) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, key, cleanTurn, now);
      }
      return true;
    }
    const wokeAt = this.lastWakeupAtByThread.get(key);
    if (wokeAt !== undefined) {
      if (now - wokeAt < RECENT_WORKER_WAKEUP_GRACE_MS) return true;
      this.lastWakeupAtByThread.delete(key);
    }
    return false;
  }

  listWorkers(botId: string): TrackedBotWorker[] {
    this.ensureLoaded(botId);
    return [...(this.workersByBot.get(botId) ?? [])];
  }

  holdWakeup(botId: string, entry: HeldWorkerWakeup): void {
    this.ensureLoaded(botId);
    const normalizedRef = parseWorkerSessionKey(entry.workerThreadId, entry.workerHostId);
    const normalizedEntry: HeldWorkerWakeup = {
      ...entry,
      workerThreadId: normalizedRef.threadId,
      ...(normalizedRef.isRemote ? { workerHostId: normalizedRef.hostId } : { workerHostId: undefined }),
    };
    const entryKey = normalizedRef.sessionKey;
    const existing = this.heldWakeupsByBot.get(botId) ?? [];
    const filtered = existing.filter(item => heldWakeupKeyOf(item) !== entryKey);
    const next = [...filtered, normalizedEntry].slice(-MAX_HELD_WAKEUPS_PER_BOT);
    this.heldWakeupsByBot.set(botId, next);
    this.persist(botId);
  }

  clearHeldWakeupForWorker(botId: string, workerThreadId: string, workerHostId?: string | null): boolean {
    this.ensureLoaded(botId);
    const targetKey = parseWorkerSessionKey(workerThreadId, workerHostId).sessionKey;
    const existing = this.heldWakeupsByBot.get(botId) ?? [];
    if (!existing.some(item => heldWakeupKeyOf(item) === targetKey)) return false;
    this.heldWakeupsByBot.set(
      botId,
      existing.filter(item => heldWakeupKeyOf(item) !== targetKey),
    );
    this.persist(botId);
    return true;
  }

  isHeldWakeupSuperseded(entry: HeldWorkerWakeup): boolean {
    const current = this.workerByThreadId.get(heldWakeupKeyOf(entry));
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
      if (isRemoteWorkerHostId(worker.hostId)) continue;
      if (worker.status !== 'working' && worker.status !== 'needs_input') continue;
      if (isSessionWorking(worker.threadId)) continue;
      worker.wasAwaitingBotWakeupBeforeStop = worker.awaitingBotWakeup;
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = isChinese ? '应用重启前未完成，已停止' : 'Interrupted by app restart';
      worker.updatedAt = now;
      const workerKey = workerKeyOf(worker);
      this.recentStartedTurnAliasesByThread.delete(workerKey);
      this.streamingByWorker.delete(workerKey);
      reconciled.push({ ...worker });
    }
    if (reconciled.length > 0) {
      this.persist(botId);
    }
    return reconciled;
  }

  private clearTransientWorkerState(botId: string, workerKey: string, dropActiveBinding = false): void {
    this.recentStartedTurnAliasesByThread.delete(workerKey);
    this.streamingByWorker.delete(workerKey);
    this.lastWakeupAtByThread.delete(workerKey);
    const held = this.heldWakeupsByBot.get(botId);
    if (held && held.some(item => heldWakeupKeyOf(item) === workerKey)) {
      this.heldWakeupsByBot.set(botId, held.filter(item => heldWakeupKeyOf(item) !== workerKey));
    }
    if (dropActiveBinding) {
      const origins = this.activeWorkerByBotOrigin.get(botId);
      if (origins) {
        for (const [originKey, boundKey] of [...origins.entries()]) {
          if (boundKey === workerKey) origins.delete(originKey);
        }
      }
    }
  }

  reconcileExpiredWaitingWorkers(botId: string, isChinese: boolean): TrackedBotWorker[] {
    this.ensureLoaded(botId);
    const workers = this.workersByBot.get(botId) ?? [];
    const reconciled: TrackedBotWorker[] = [];
    const now = this.now();
    for (const worker of workers) {
      if (!isWaitingWorkerExpired(worker, now)) continue;
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = isChinese ? '模型额度限流等待已结束，可手动继续' : 'Rate-limit wait window elapsed; ready to continue';
      worker.updatedAt = now;
      this.clearTransientWorkerState(botId, workerKeyOf(worker));
      reconciled.push({ ...worker });
    }
    if (reconciled.length > 0) {
      this.persist(botId);
    }
    return reconciled;
  }

  settleWorkersForClosedItem(
    botId: string,
    linkedSessionIds: readonly string[],
    itemStatus: 'done' | 'canceled',
    isSessionWorking: (sessionId: string) => boolean,
  ): TrackedBotWorker[] {
    this.ensureLoaded(botId);
    const settled: TrackedBotWorker[] = [];
    const now = this.now();
    for (const rawSid of linkedSessionIds) {
      const key = parseWorkerSessionKey(rawSid).sessionKey;
      if (!key) continue;
      const worker = this.workerByThreadId.get(key);
      if (!worker || worker.botId !== botId) continue;
      const canSettle = worker.status === 'waiting'
        || (!isRemoteWorkerHostId(worker.hostId)
          && (worker.status === 'working' || worker.status === 'needs_input')
          && !isSessionWorking(worker.threadId));
      if (!canSettle) continue;
      worker.status = itemStatus === 'done' ? 'done' : 'stopped';
      worker.awaitingBotWakeup = false;
      worker.wasAwaitingBotWakeupBeforeStop = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.updatedAt = now;
      this.clearTransientWorkerState(botId, workerKeyOf(worker));
      settled.push({ ...worker });
    }
    if (settled.length > 0) {
      this.persist(botId);
    }
    return settled;
  }

  reconcileLocalSessionLifecycle(
    threadId: string,
    reason: 'deleted' | 'archived',
    isChinese: boolean,
  ): { botId: string; worker: TrackedBotWorker; wasActive: boolean } | null {
    const key = parseWorkerSessionKey(threadId, LOCAL_WORKER_HOST_ID).sessionKey;
    if (!key) return null;
    const worker = this.workerByThreadId.get(key);
    if (!worker || isRemoteWorkerHostId(worker.hostId)) return null;
    const botId = worker.botId;
    const wasActive = worker.status === 'working'
      || worker.status === 'needs_input'
      || worker.status === 'waiting'
      || worker.awaitingBotWakeup;

    if (reason === 'deleted') {
      this.clearTransientWorkerState(botId, key, true);
      const list = this.workersByBot.get(botId) ?? [];
      this.workersByBot.set(botId, list.filter(entry => workerKeyOf(entry) !== key));
      this.workerByThreadId.delete(key);
      this.persist(botId);
      return {
        botId,
        worker: { ...worker, status: 'stopped', awaitingBotWakeup: false, usageLimitResetAt: null },
        wasActive,
      };
    }

    if (!wasActive) {
      const origins = this.activeWorkerByBotOrigin.get(botId);
      let clearedBinding = false;
      if (origins) {
        for (const [originKey, boundKey] of [...origins.entries()]) {
          if (boundKey === key) {
            origins.delete(originKey);
            clearedBinding = true;
          }
        }
      }
      if (clearedBinding) this.persist(botId);
      return null;
    }

    const now = this.now();
    worker.status = 'stopped';
    worker.awaitingBotWakeup = false;
    worker.wasAwaitingBotWakeupBeforeStop = false;
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    worker.lastSummary = isChinese ? '关联会话已归档' : 'Conversation was archived';
    worker.updatedAt = now;
    this.clearTransientWorkerState(botId, key, true);
    this.persist(botId);
    return { botId, worker: { ...worker }, wasActive: true };
  }

  reconcileAbsentLocalWorkers(
    botId: string,
    liveLocalSessionIds: ReadonlySet<string>,
    isSessionWorking: (sessionId: string) => boolean,
    isChinese: boolean,
    graceMs = LOCAL_WORKER_CATALOG_GRACE_MS,
  ): TrackedBotWorker[] {
    this.ensureLoaded(botId);
    const workers = this.workersByBot.get(botId) ?? [];
    const reconciled: TrackedBotWorker[] = [];
    const now = this.now();
    for (const worker of workers) {
      if (isRemoteWorkerHostId(worker.hostId)) continue;
      if (liveLocalSessionIds.has(worker.threadId)) continue;
      if (isSessionWorking(worker.threadId)) continue;
      if (now - worker.createdAt < graceMs) continue;
      const isActive = worker.status === 'working'
        || worker.status === 'needs_input'
        || worker.status === 'waiting'
        || worker.awaitingBotWakeup;
      if (!isActive) continue;
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.wasAwaitingBotWakeupBeforeStop = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = isChinese ? '关联会话已归档或不存在' : 'Conversation was archived or deleted';
      worker.updatedAt = now;
      this.clearTransientWorkerState(botId, workerKeyOf(worker), true);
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
    hostId?: string | null;
    hostName?: string | null;
    title: string;
    workdir?: string;
  }): TrackedBotWorker {
    this.ensureLoaded(args.botId);
    const now = this.now();
    const ref = parseWorkerSessionKey(args.threadId, args.hostId);
    const key = ref.sessionKey;
    const hostName = typeof args.hostName === 'string' && args.hostName.trim() ? args.hostName.trim() : null;
    const list = this.workersByBot.get(args.botId) ?? [];
    const existing = list.find(w => workerKeyOf(w) === key);
    const worker: TrackedBotWorker = {
      threadId: ref.threadId,
      hostId: ref.hostId,
      ...(hostName ? { hostName } : (existing?.hostName ? { hostName: existing.hostName } : {})),
      botId: args.botId,
      originSessionId: args.callerSessionId,
      originGroupId: args.originGroupId ?? existing?.originGroupId ?? null,
      originChannelBinding: args.originChannelBinding ?? existing?.originChannelBinding ?? null,
      title: args.title,
      workdir: args.workdir ?? existing?.workdir ?? null,
      status: 'working',
      awaitingBotWakeup: true,
      wasAwaitingBotWakeupBeforeStop: false,
      lastSummary: existing?.lastSummary ?? null,
      pendingQuestion: null,
      pendingRequestIds: [],
      usageLimitResetAt: null,
      reportedTurnKeys: existing?.reportedTurnKeys ?? [],
      reportedRequestIds: existing?.reportedRequestIds ?? [],
      forgottenOrigins: (existing?.forgottenOrigins ?? []).filter(id => id !== args.callerSessionId),
      unattendedFollowUpCount: 0,
      unattendedFollowUpSessions: [],
      remoteOffline: false,
      remoteOfflineSince: null,
      turnGeneration: (existing?.turnGeneration ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = [worker, ...list.filter(w => workerKeyOf(w) !== key)].slice(0, MAX_WORKERS_PER_BOT);
    this.workersByBot.set(args.botId, next);
    this.workerByThreadId.set(key, worker);
    let origins = this.activeWorkerByBotOrigin.get(args.botId);
    if (!origins) {
      origins = new Map();
      this.activeWorkerByBotOrigin.set(args.botId, origins);
    }
    origins.set(args.callerSessionId, key);
    const held = this.heldWakeupsByBot.get(args.botId);
    if (held && held.some(item => heldWakeupKeyOf(item) === key)) {
      this.heldWakeupsByBot.set(
        args.botId,
        held.filter(item => heldWakeupKeyOf(item) !== key),
      );
    }
    this.recentStartedTurnAliasesByThread.delete(key);
    this.streamingByWorker.delete(key);
    this.persist(args.botId);
    return worker;
  }

  recordFollowUp(args: {
    messageId?: string;
    botId: string;
    callerSessionId: string;
    originGroupId?: string | null;
    originChannelBinding?: JsonObject | null;
    threadId: string;
    hostId?: string | null;
    hostName?: string | null;
    fallbackTitle?: string;
    workdir?: string | null;
    preserveOrigin?: boolean;
    unattended?: boolean;
  }): TrackedBotWorker | null {
    this.ensureLoaded(args.botId);
    const ref = parseWorkerSessionKey(args.threadId, args.hostId);
    const key = ref.sessionKey;
    const hostName = typeof args.hostName === 'string' && args.hostName.trim() ? args.hostName.trim() : null;
    const existingOwner = this.workerByThreadId.get(key);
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
        for (const [originKey, targetKey] of prevOrigins.entries()) {
          if (targetKey === key) {
            prevOrigins.delete(originKey);
            detached = true;
          }
        }
        if (detached) this.persist(existingOwner.botId);
      }
    }
    const now = this.now();
    const list = this.workersByBot.get(args.botId) ?? [];
    const existing = list.find(w => workerKeyOf(w) === key);
    if (args.messageId && existing?.lastFollowUpId === args.messageId) return null;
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
      threadId: ref.threadId,
      hostId: ref.hostId,
      ...(hostName ? { hostName } : (existing?.hostName ? { hostName: existing.hostName } : {})),
      botId: args.botId,
      originSessionId,
      ...(args.messageId ? { lastFollowUpId: args.messageId } : {}),
      originGroupId: keepOrigin ? existing!.originGroupId : (args.originGroupId ?? existing?.originGroupId ?? null),
      originChannelBinding: keepOrigin ? existing!.originChannelBinding : (args.originChannelBinding ?? existing?.originChannelBinding ?? null),
      title: existing?.title || args.fallbackTitle?.trim() || ref.threadId,
      workdir: existing?.workdir ?? (typeof args.workdir === 'string' && args.workdir.trim() ? args.workdir.trim() : null),
      status: 'working',
      awaitingBotWakeup: true,
      wasAwaitingBotWakeupBeforeStop: false,
      lastSummary: existing?.lastSummary ?? null,
      pendingQuestion: null,
      pendingRequestIds: [],
      usageLimitResetAt: null,
      reportedTurnKeys: existing?.reportedTurnKeys ?? [],
      reportedRequestIds: existing?.reportedRequestIds ?? [],
      forgottenOrigins: (existing?.forgottenOrigins ?? []).filter(id => id !== originSessionId),
      unattendedFollowUpCount: args.unattended ? (existing?.unattendedFollowUpCount ?? 0) + 1 : 0,
      unattendedFollowUpSessions: nextUnattendedSessions,
      remoteOffline: false,
      remoteOfflineSince: null,
      turnGeneration: (existing?.turnGeneration ?? 0) + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const next = [worker, ...list.filter(w => workerKeyOf(w) !== key)].slice(0, MAX_WORKERS_PER_BOT);
    this.workersByBot.set(args.botId, next);
    this.workerByThreadId.set(key, worker);
    if (!args.unattended) {
      let origins = this.activeWorkerByBotOrigin.get(args.botId);
      if (!origins) {
        origins = new Map();
        this.activeWorkerByBotOrigin.set(args.botId, origins);
      }
      origins.set(originSessionId, key);
    }
    const held = this.heldWakeupsByBot.get(args.botId);
    if (held && held.some(item => heldWakeupKeyOf(item) === key)) {
      this.heldWakeupsByBot.set(
        args.botId,
        held.filter(item => heldWakeupKeyOf(item) !== key),
      );
    }
    const existingStream = this.streamingByWorker.get(key);
    if (existingStream?.turnId) {
      this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, key, existingStream.turnId, now);
    }
    this.recentStartedTurnAliasesByThread.delete(key);
    this.streamingByWorker.delete(key);
    this.persist(args.botId);
    return worker;
  }

  authorizeUnattendedFollowUp(
    botId: string,
    callerSessionId: string,
    targetThreadId: string,
    targetHostId?: string | null,
  ): { allowed: boolean; reason?: string } {
    this.ensureLoaded(botId);
    const key = parseWorkerSessionKey(targetThreadId, targetHostId).sessionKey;
    const worker = this.workerByThreadId.get(key);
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
    const targetKey = this.activeWorkerByBotOrigin.get(botId)?.get(originSessionId);
    if (!targetKey) return null;
    const worker = (this.workersByBot.get(botId) ?? []).find(w => workerKeyOf(w) === targetKey);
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
    const currentKey = current ? workerKeyOf(current) : null;
    const now = this.now();
    const openItemThreadIds = options?.openItemThreadIds;
    const isLiveStatus = (status: BotWorkerStatus): boolean =>
      status === 'working' || status === 'waiting' || status === 'needs_input';

    const eligibleOthers = (this.workersByBot.get(botId) ?? []).filter(
      w => workerKeyOf(w) !== currentKey && !(w.forgottenOrigins ?? []).includes(originSessionId),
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
        || Boolean(openItemThreadIds?.has(workerKeyOf(w)) || openItemThreadIds?.has(w.threadId))
      ))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const others = [...liveOthers, ...recentSettledOthers].slice(0, MAX_ROUTING_CANDIDATE_WORKERS);

    if (!current && others.length === 0) return '';

    const describeWorker = (w: TrackedBotWorker): string => {
      const hostLabel = isRemoteWorkerHostId(w.hostId)
        ? `, host: ${w.hostName && w.hostName !== w.hostId ? `${w.hostName} (hostId: "${w.hostId}")` : `hostId: "${w.hostId}"`}${w.remoteOffline ? ' [offline]' : ''}`
        : '';
      const repoLabel = w.workdir ? `, repo: ${basename(w.workdir)} (${w.workdir})` : '';
      const qNote = w.pendingQuestion ? `, waiting on: "${w.pendingQuestion.slice(0, 120)}"` : '';
      const limitNote = w.status === 'waiting' && w.usageLimitResetAt
        ? `, quota resets around ${formatResetClock(w.usageLimitResetAt, now)}`
        : '';
      const summaryPreview = !isLiveStatus(w.status) && w.lastSummary
        ? `, summary: "${truncateCleanly(w.lastSummary.replace(/\s+/g, ' '), 110)}"`
        : '';
      return `\`${w.threadId}\` — "${w.title}" [status: ${w.status}${hostLabel}${repoLabel}${qNote}${limitNote}${summaryPreview}]`;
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
    const anyRemote = Boolean((current && isRemoteWorkerHostId(current.hostId)) || others.some(w => isRemoteWorkerHostId(w.hostId)));
    const remotePairReminder = anyRemote
      ? ' Always pass the listed `hostId` alongside `threadId` whenever calling `continue_thread`, `send_message_to_thread`, `read_thread`, or `wait_threads` for a remote Worker.'
      : '';
    if (current) {
      const currentTargetArgs = isRemoteWorkerHostId(current.hostId)
        ? `\`threadId: "${current.threadId}", hostId: "${current.hostId}"\``
        : `\`threadId: "${current.threadId}"\``;
      lines.push(
        `Routing rule: Forward with \`send_message_to_thread\` (${currentTargetArgs}, or another listed Worker ID above when the user revisits that earlier task; pass any user-attached file paths in \`attachments\`) ONLY when the user's message continues, refines, clarifies, answers, or inspects that specific task ("${current.title}" or a listed task above), then finish your turn immediately without inspecting repository files yourself.${remotePairReminder} Even when targeting the same repository${current.workdir ? ` (\`${basename(current.workdir)}\`)` : ''}, if the user starts a genuinely separate feature, bug fix, or unrelated investigation, dispatch a fresh isolated Worker with \`create_thread\` (prefer \`environment: { type: "worktree" }\` on Git repositories) rather than mixing unrelated work into an existing Worker. If the user asks to drop/forget the current task and switch topics without starting a Worker yet, call \`bot_manage_item\` with \`action: "forget_work"\`.`,
      );
    } else {
      lines.push(
        `Routing rule: Reuse a listed Worker above via \`send_message_to_thread\` ONLY when the user explicitly follows up on or refines that specific task; even in the same repository, dispatch a fresh isolated Worker via \`create_thread\` for any separate task — do NOT inspect external project files inline.${remotePairReminder}`,
      );
    }
    lines.push('</system-reminder>');
    return lines.join('\n');
  }

  resolvePendingWorkerRequests(
    threadId: string,
    options?: {
      hostId?: string | null;
      requestId?: string | null;
      remainingRequestIds?: readonly string[];
    },
  ): WorkerStatusChangeSignal | null {
    const key = parseWorkerSessionKey(threadId, options?.hostId).sessionKey;
    const worker = this.workerByThreadId.get(key);
    if (!worker) return null;
    if (worker.remoteOffline) {
      worker.remoteOffline = false;
      worker.remoteOfflineSince = null;
    }
    const explicitId = typeof options?.requestId === 'string' ? options.requestId.trim() : '';
    if (options?.remainingRequestIds !== undefined) {
      const remainingSet = new Set(
        options.remainingRequestIds.map(id => id.trim()).filter(Boolean),
      );
      if (explicitId) remainingSet.delete(explicitId);
      const beforeCount = worker.pendingRequestIds.length;
      worker.pendingRequestIds = worker.pendingRequestIds.filter(id => remainingSet.has(id));
      const clearedAll = worker.pendingRequestIds.length === 0;
      const wasNeedsInput = worker.status === 'needs_input';
      if (clearedAll) {
        const held = this.heldWakeupsByBot.get(worker.botId);
        if (held && held.some(item => heldWakeupKeyOf(item) === key && item.kind === 'needs_input')) {
          this.heldWakeupsByBot.set(
            worker.botId,
            held.filter(item => !(heldWakeupKeyOf(item) === key && item.kind === 'needs_input')),
          );
        }
        if (wasNeedsInput) {
          worker.status = 'working';
          worker.pendingQuestion = null;
          worker.awaitingBotWakeup = true;
        }
      }
      if (beforeCount !== worker.pendingRequestIds.length || (clearedAll && wasNeedsInput)) {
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
    return this.clearPendingWorkerRequest(worker, explicitId);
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
      const workerKey = workerKeyOf(worker);
      const held = this.heldWakeupsByBot.get(worker.botId);
      if (held && held.some(item => heldWakeupKeyOf(item) === workerKey && item.kind === 'needs_input')) {
        this.heldWakeupsByBot.set(
          worker.botId,
          held.filter(item => !(heldWakeupKeyOf(item) === workerKey && item.kind === 'needs_input')),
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
    worker.wasAwaitingBotWakeupBeforeStop = false;
    worker.updatedAt = this.now();
    this.persist(worker.botId);
    return {
      reason: wasWaiting ? 'resumed_working' : 'request_resolved',
      worker: { ...worker },
      clearedAllPendingRequests: true,
    };
  }

  private resumeStoppedWorkerOnLiveEvent(worker: TrackedBotWorker): WorkerStatusChangeSignal | null {
    if (worker.status !== 'stopped') return null;
    worker.status = 'working';
    worker.lastSummary = null;
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    // Never enable awaitingBotWakeup from raw stream events alone; only explicit
    // dispatch, follow-up, or confirmed continuation may arm coordinator wakeups.
    worker.updatedAt = this.now();
    this.persist(worker.botId);
    return {
      reason: 'resumed_working',
      worker: { ...worker },
      clearedAllPendingRequests: false,
    };
  }

  observeWorkerChatEvent(raw: Json, isChinese: boolean, hostId?: string | null): WorkerObservationOutcome {
    const ev = object(raw);
    const sessionId = string(ev?.sessionId).trim();
    const type = string(ev?.type).trim();
    if (!sessionId || !type) return { wakeup: null, statusChange: null };

    const workerKey = parseWorkerSessionKey(sessionId, hostId).sessionKey;
    const worker = this.workerByThreadId.get(workerKey);
    if (!worker) return { wakeup: null, statusChange: null };

    const eventTurnId = string(ev?.turnId).trim() || null;
    if (eventTurnId && worker.reportedTurnKeys.includes(eventTurnId)) return { wakeup: null, statusChange: null };
    if (worker.remoteOffline) {
      worker.remoteOffline = false;
      worker.remoteOfflineSince = null;
      this.persist(worker.botId);
    }

    if (type === 'stream_mode' && string(ev?.mode) === 'requesting' && !worker.awaitingBotWakeup) {
      this.lastWakeupAtByThread.delete(workerKey);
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

    let stream = this.streamingByWorker.get(workerKey);
    if (!stream) {
      stream = {
        seenActivity: new Set(),
        turnId: null,
        orderedMessageIds: [],
        messagesById: new Map(),
        lastError: null,
        lastUsageLimit: null,
      };
      this.streamingByWorker.set(workerKey, stream);
    }

    this.noteActivity(worker, stream, ev);
    if (eventTurnId) {
      if (worker.awaitingBotWakeup) {
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, workerKey, eventTurnId);
      } else if (worker.status !== 'waiting' && worker.status !== 'needs_input') {
        if (!this.botManagedTurnIds.has(`${workerKey}:${eventTurnId}`)) {
          this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, workerKey, eventTurnId);
        }
      }
    }
    if (type === 'user_message' || (type === 'stream_mode' && ev?.mode === 'requesting' && eventTurnId && stream.turnId && eventTurnId !== stream.turnId)) {
      const manualRemoteTurn =
        type === 'user_message'
        && isRemoteWorkerHostId(worker.hostId)
        && ev !== null
        && isDirectManualRemoteUserMessage(ev);
      if (!eventTurnId || eventTurnId !== stream.turnId) {
        stream.turnId = eventTurnId;
        stream.seenActivity.clear();
        stream.orderedMessageIds = [];
        stream.messagesById.clear();
        stream.lastError = null;
        stream.lastUsageLimit = null;
      }
      if (manualRemoteTurn && !worker.awaitingBotWakeup) {
        this.lastWakeupAtByThread.delete(workerKey);
        if (worker.wasAwaitingBotWakeupBeforeStop) {
          worker.wasAwaitingBotWakeupBeforeStop = false;
          worker.updatedAt = this.now();
          this.persist(worker.botId);
        }
        if (eventTurnId) {
          this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, workerKey, eventTurnId);
        }
      }
      if (worker.status === 'waiting' || worker.status === 'needs_input') {
        if (manualRemoteTurn && !worker.awaitingBotWakeup) {
          worker.status = 'working';
          worker.wasAwaitingBotWakeupBeforeStop = false;
          worker.pendingQuestion = null;
          worker.pendingRequestIds = [];
          worker.usageLimitResetAt = null;
          worker.updatedAt = this.now();
          this.persist(worker.botId);
          return {
            wakeup: null,
            statusChange: {
              reason: 'resumed_working',
              worker: { ...worker },
              clearedAllPendingRequests: true,
            },
          };
        }
        return { wakeup: null, statusChange: this.transitionWaitingToWorking(worker) };
      }
      if (type === 'stream_mode' && string(ev?.mode) === 'requesting' && worker.status === 'stopped') {
        return { wakeup: null, statusChange: this.resumeStoppedWorkerOnLiveEvent(worker) };
      }
      if (type === 'user_message' && (worker.status === 'stopped' || worker.status === 'done' || worker.status === 'failed')) {
        if (worker.status === 'stopped') {
          worker.lastSummary = null;
        }
        worker.status = 'working';
        worker.updatedAt = this.now();
        this.persist(worker.botId);
        return {
          wakeup: null,
          statusChange: {
            reason: 'resumed_working',
            worker: { ...worker },
            clearedAllPendingRequests: false,
          },
        };
      }
      return { wakeup: null, statusChange: null };
    }
    if (eventTurnId && !stream.turnId) {
      stream.turnId = eventTurnId;
    }

    if (type === 'stream_mode' && string(ev?.mode) === 'requesting') {
      if (worker.status === 'waiting' || worker.status === 'needs_input') {
        return { wakeup: null, statusChange: this.transitionWaitingToWorking(worker) };
      }
      if (worker.status === 'stopped') {
        return { wakeup: null, statusChange: this.resumeStoppedWorkerOnLiveEvent(worker) };
      }
    }

    if (type === 'text_delta') {
      if (ev?.phase === 'analysis' || ev?.phase === 'reasoning') {
        const statusChange = (worker.status === 'needs_input' || worker.status === 'waiting')
          ? this.transitionWaitingToWorking(worker)
          : worker.status === 'stopped'
            ? this.resumeStoppedWorkerOnLiveEvent(worker)
            : null;
        return { wakeup: null, statusChange };
      }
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
        : worker.status === 'stopped'
          ? this.resumeStoppedWorkerOnLiveEvent(worker)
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
      const statusChange = (worker.status === 'needs_input' || worker.status === 'waiting')
        ? this.transitionWaitingToWorking(worker)
        : worker.status === 'stopped'
          ? this.resumeStoppedWorkerOnLiveEvent(worker)
          : null;
      return { wakeup: null, statusChange };
    }

    if (type === 'tool_start') {
      stream.lastError = null;
      stream.lastUsageLimit = null;
      const statusChange = (worker.status === 'needs_input' || worker.status === 'waiting')
        ? this.transitionWaitingToWorking(worker)
        : worker.status === 'stopped'
          ? this.resumeStoppedWorkerOnLiveEvent(worker)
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
      worker.wasAwaitingBotWakeupBeforeStop =
        worker.awaitingBotWakeup
        || (worker.status === 'stopped' && worker.wasAwaitingBotWakeupBeforeStop === true);
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = isChinese ? '已手动停止' : 'Stopped by user';
      const interruptedKeys = new Set<string>();
      const interruptedTurnId = eventTurnId || stream.turnId;
      if (interruptedTurnId) interruptedKeys.add(interruptedTurnId);
      for (const alias of this.recentStartedTurnAliasesByThread.get(workerKey) ?? []) {
        if (alias) interruptedKeys.add(alias);
      }
      for (const turnKey of interruptedKeys) {
        if (!worker.reportedTurnKeys.includes(turnKey)) {
          worker.reportedTurnKeys = [...worker.reportedTurnKeys, turnKey].slice(-MAX_REPORTED_TURN_KEYS);
        }
      }
      worker.updatedAt = this.now();
      if (wasActive) {
        const held = this.heldWakeupsByBot.get(worker.botId);
        if (held && held.some(item => heldWakeupKeyOf(item) === workerKey)) {
          this.heldWakeupsByBot.set(
            worker.botId,
            held.filter(item => heldWakeupKeyOf(item) !== workerKey),
          );
        }
      }
      this.recentStartedTurnAliasesByThread.delete(workerKey);
      this.streamingByWorker.delete(workerKey);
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
      this.streamingByWorker.delete(workerKey);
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
        this.lastWakeupAtByThread.set(workerKey, now);
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, workerKey, explicitTurnId, now);
      } else {
        this.lastWakeupAtByThread.delete(workerKey);
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, workerKey, explicitTurnId, now);
      }
      worker.status = 'waiting';
      worker.awaitingBotWakeup = false;
      worker.wasAwaitingBotWakeupBeforeStop = shouldWakeCoordinator;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = limitInfo.resetAt;
      worker.lastSummary = detail;
      worker.turnGeneration += 1;
      if (explicitTurnId) {
        worker.reportedTurnKeys = [...worker.reportedTurnKeys, explicitTurnId].slice(-MAX_REPORTED_TURN_KEYS);
      }
      worker.updatedAt = now;
      this.recentStartedTurnAliasesByThread.delete(workerKey);
      this.streamingByWorker.delete(workerKey);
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
            hostId: worker.hostId,
            hostName: worker.hostName,
            threadId: worker.threadId,
          }),
          shouldWakeCoordinator,
        },
        statusChange: null,
      };
    }

    const kind: 'done' | 'failed' = isTerminalFailure ? 'failed' : 'done';
    const detail = kind === 'failed'
      ? truncateCleanly(workerFailureText(errorDetail, isChinese), 400)
      : replyPreview(capturedSummary || (isChinese ? '已完成本轮任务' : 'Worker turn completed'), MAX_WORKER_SUMMARY_CHARS);

    const shouldWakeCoordinator = worker.awaitingBotWakeup;
    if (shouldWakeCoordinator) {
      this.lastWakeupAtByThread.set(workerKey, now);
      this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, workerKey, explicitTurnId, now);
    } else {
      this.lastWakeupAtByThread.delete(workerKey);
      this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, workerKey, explicitTurnId, now);
    }
    worker.status = kind;
    worker.awaitingBotWakeup = false;
    worker.wasAwaitingBotWakeupBeforeStop = kind === 'failed' ? shouldWakeCoordinator : false;
    worker.pendingQuestion = null;
    worker.pendingRequestIds = [];
    worker.usageLimitResetAt = null;
    worker.lastSummary = detail;
    worker.turnGeneration += 1;
    if (explicitTurnId) {
      worker.reportedTurnKeys = [...worker.reportedTurnKeys, explicitTurnId].slice(-MAX_REPORTED_TURN_KEYS);
    }
    worker.updatedAt = now;
    this.recentStartedTurnAliasesByThread.delete(workerKey);
    this.streamingByWorker.delete(workerKey);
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
          hostId: worker.hostId,
          hostName: worker.hostName,
          threadId: worker.threadId,
        }),
        shouldWakeCoordinator,
      },
      statusChange: null,
    };
  }

  observeWorkerInteractionChannel(
    channel: string,
    raw: Json,
    isChinese: boolean,
    hostId?: string | null,
  ): WorkerObservationOutcome {
    const resolved = extractInteractionResolutionDetail(channel, raw);
    if (resolved) {
      const workerKey = parseWorkerSessionKey(resolved.sessionId, hostId).sessionKey;
      const worker = this.workerByThreadId.get(workerKey);
      if (!worker) return { wakeup: null, statusChange: null };
      if (worker.remoteOffline) {
        worker.remoteOffline = false;
        worker.remoteOfflineSince = null;
      }
      return {
        wakeup: null,
        statusChange: this.clearPendingWorkerRequest(worker, resolved.requestId),
      };
    }

    const parsed = extractInteractionPromptDetail(channel, raw, isChinese);
    if (!parsed) return { wakeup: null, statusChange: null };
    const workerKey = parseWorkerSessionKey(parsed.sessionId, hostId).sessionKey;
    const worker = this.workerByThreadId.get(workerKey);
    if (!worker) return { wakeup: null, statusChange: null };
    if (worker.remoteOffline) {
      worker.remoteOffline = false;
      worker.remoteOfflineSince = null;
    }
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
          detail: parsed.wakeupDetail ?? parsed.detail,
          isChinese,
          hostId: worker.hostId,
          hostName: worker.hostName,
          threadId: worker.threadId,
        }),
        shouldWakeCoordinator,
        ...(parsed.options ? { options: parsed.options } : {}),
        ...(parsed.multiSelect ? { multiSelect: parsed.multiSelect } : {}),
      },
      statusChange: null,
    };
  }

  reconcileRemoteWorkerSnapshot(args: {
    hostId: string;
    threadId: string;
    isChinese: boolean;
    snapshot?: RemoteWorkerReadSnapshot | null;
    pendingInteractions?: readonly { channel: string; payload: Json }[];
    notFound?: boolean;
  }): WorkerObservationOutcome {
    const key = parseWorkerSessionKey(args.threadId, args.hostId).sessionKey;
    const worker = this.workerByThreadId.get(key);
    if (!worker || !isRemoteWorkerHostId(worker.hostId)) {
      return { wakeup: null, statusChange: null };
    }

    const now = this.now();
    if (args.notFound) {
      const hadPending = worker.pendingRequestIds.length > 0 || worker.status === 'needs_input';
      const wasActive =
        worker.status === 'working'
        || worker.status === 'needs_input'
        || worker.status === 'waiting'
        || worker.awaitingBotWakeup;
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.wasAwaitingBotWakeupBeforeStop = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.remoteOffline = false;
      worker.remoteOfflineSince = null;
      worker.lastSummary = args.isChinese ? '远端会话不存在或已被删除' : 'Remote conversation was not found or deleted';
      worker.updatedAt = now;
      const held = this.heldWakeupsByBot.get(worker.botId);
      if (held && held.some(item => heldWakeupKeyOf(item) === key)) {
        this.heldWakeupsByBot.set(
          worker.botId,
          held.filter(item => heldWakeupKeyOf(item) !== key),
        );
      }
      this.recentStartedTurnAliasesByThread.delete(key);
      this.streamingByWorker.delete(key);
      this.persist(worker.botId);
      return {
        wakeup: null,
        statusChange: wasActive
          ? { reason: 'stopped', worker: { ...worker }, clearedAllPendingRequests: hadPending }
          : null,
      };
    }

    let clearedOffline = false;
    if (worker.remoteOffline) {
      worker.remoteOffline = false;
      worker.remoteOfflineSince = null;
      clearedOffline = true;
    }

    const pendingInteractions = args.pendingInteractions ?? [];
    if (pendingInteractions.length > 0) {
      for (const item of pendingInteractions) {
        const outcome = this.observeWorkerInteractionChannel(item.channel, item.payload, args.isChinese, worker.hostId);
        if (outcome.wakeup || outcome.statusChange) {
          return outcome;
        }
      }
      if (clearedOffline) {
        worker.updatedAt = now;
        this.persist(worker.botId);
      }
      return { wakeup: null, statusChange: null };
    }

    const thread = object(args.snapshot?.thread);
    const statusObj = object(thread?.status);
    const statusType = string(statusObj?.type).trim() || 'notLoaded';
    const activeFlags = Array.isArray(statusObj?.activeFlags)
      ? statusObj.activeFlags.filter((flag): flag is string => typeof flag === 'string')
      : [];
    const waitFlags = activeFlags.filter(flag => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput');

    const turns = Array.isArray(args.snapshot?.turns) ? args.snapshot.turns : [];
    const newestTurn = turns.length > 0 ? object(turns[0]) : null;
    const newestTurnId = string(newestTurn?.id).trim() || null;
    const newestTurnStatus = string(newestTurn?.status).trim();

    if (statusType === 'active' && waitFlags.length > 0) {
      if (!worker.awaitingBotWakeup && worker.status !== 'needs_input') {
        if (clearedOffline) this.persist(worker.botId);
        return { wakeup: null, statusChange: null };
      }
      const syntheticRequestId = `reconcile:${newestTurnId || `gen-${worker.turnGeneration}`}:${[...waitFlags].sort().join(',')}`;
      const detail = waitFlags.includes('waitingOnApproval')
        ? (args.isChinese ? '远端会话正在等待操作审批' : 'Remote conversation is waiting for approval')
        : (args.isChinese ? '远端会话正在等待你的输入或回答' : 'Remote conversation is waiting for user input');
      if (!worker.pendingRequestIds.includes(syntheticRequestId)) {
        worker.pendingRequestIds = [...worker.pendingRequestIds, syntheticRequestId].slice(-MAX_PENDING_REQUEST_IDS);
      }
      if (worker.reportedRequestIds.includes(syntheticRequestId)) {
        if (clearedOffline) this.persist(worker.botId);
        return { wakeup: null, statusChange: null };
      }
      const shouldWakeCoordinator = worker.awaitingBotWakeup;
      worker.status = 'needs_input';
      worker.usageLimitResetAt = null;
      worker.pendingQuestion = detail;
      worker.reportedRequestIds = [...worker.reportedRequestIds, syntheticRequestId].slice(-MAX_REPORTED_REQUEST_IDS);
      worker.updatedAt = now;
      this.persist(worker.botId);
      return {
        wakeup: {
          kind: 'needs_input',
          worker: { ...worker },
          detail,
          wakeupMessage: formatWorkerWakeupMessage({
            kind: 'needs_input',
            title: worker.title,
            detail,
            isChinese: args.isChinese,
            hostId: worker.hostId,
            hostName: worker.hostName,
            threadId: worker.threadId,
          }),
          shouldWakeCoordinator,
        },
        statusChange: null,
      };
    }

    if (statusType === 'active' || newestTurnStatus === 'inProgress') {
      if (worker.status === 'needs_input' || worker.status === 'waiting') {
        return { wakeup: null, statusChange: this.transitionWaitingToWorking(worker) };
      }
      if (worker.status === 'stopped') {
        return { wakeup: null, statusChange: this.resumeStoppedWorkerOnLiveEvent(worker) };
      }
      if (clearedOffline) {
        worker.updatedAt = now;
        this.persist(worker.botId);
      }
      return { wakeup: null, statusChange: null };
    }

    if (!newestTurn) {
      if (statusType === 'systemError') {
        const errorDetail = args.isChinese ? '远端会话运行异常' : 'Remote conversation encountered a system error';
        const shouldWakeCoordinator = worker.awaitingBotWakeup;
        worker.status = 'failed';
        worker.awaitingBotWakeup = false;
        worker.wasAwaitingBotWakeupBeforeStop = shouldWakeCoordinator;
        worker.pendingQuestion = null;
        worker.pendingRequestIds = [];
        worker.usageLimitResetAt = null;
        worker.lastSummary = errorDetail;
        worker.turnGeneration += 1;
        worker.updatedAt = now;
        this.recentStartedTurnAliasesByThread.delete(key);
        this.streamingByWorker.delete(key);
        this.persist(worker.botId);
        return {
          wakeup: {
            kind: 'failed',
            worker: { ...worker },
            detail: errorDetail,
            wakeupMessage: formatWorkerWakeupMessage({
              kind: 'failed',
              title: worker.title,
              detail: errorDetail,
              isChinese: args.isChinese,
              hostId: worker.hostId,
              hostName: worker.hostName,
              threadId: worker.threadId,
            }),
            shouldWakeCoordinator,
          },
          statusChange: null,
        };
      }
      if (clearedOffline) {
        worker.updatedAt = now;
        this.persist(worker.botId);
      }
      return { wakeup: null, statusChange: null };
    }

    if (newestTurnId && worker.reportedTurnKeys.includes(newestTurnId)) {
      if (clearedOffline) {
        worker.updatedAt = now;
        this.persist(worker.botId);
      }
      return { wakeup: null, statusChange: null };
    }

    if (newestTurnStatus === 'interrupted') {
      const hadPending = worker.pendingRequestIds.length > 0 || worker.status === 'needs_input';
      const wasActive =
        worker.status === 'working'
        || worker.status === 'needs_input'
        || worker.status === 'waiting'
        || worker.awaitingBotWakeup;
      worker.wasAwaitingBotWakeupBeforeStop =
        worker.awaitingBotWakeup
        || (worker.status === 'stopped' && worker.wasAwaitingBotWakeupBeforeStop === true);
      worker.status = 'stopped';
      worker.awaitingBotWakeup = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = args.isChinese ? '已在远端手动停止' : 'Stopped on remote computer';
      if (newestTurnId) {
        worker.reportedTurnKeys = [...worker.reportedTurnKeys, newestTurnId].slice(-MAX_REPORTED_TURN_KEYS);
      }
      worker.updatedAt = now;
      if (wasActive) {
        const held = this.heldWakeupsByBot.get(worker.botId);
        if (held && held.some(item => heldWakeupKeyOf(item) === key)) {
          this.heldWakeupsByBot.set(
            worker.botId,
            held.filter(item => heldWakeupKeyOf(item) !== key),
          );
        }
      }
      this.recentStartedTurnAliasesByThread.delete(key);
      this.streamingByWorker.delete(key);
      this.persist(worker.botId);
      return {
        wakeup: null,
        statusChange: wasActive
          ? { reason: 'stopped', worker: { ...worker }, clearedAllPendingRequests: hadPending }
          : null,
      };
    }

    if (newestTurnStatus === 'failed' || statusType === 'systemError') {
      const turnErr = object(newestTurn.error);
      const errorDetail =
        string(turnErr?.message).trim()
        || string(turnErr?.additionalDetails).trim()
        || (args.isChinese ? '远端任务会话执行失败' : 'Remote Worker conversation failed');
      const limitInfo = extractUsageLimitInfo(turnErr ?? {}, errorDetail, now);
      const shouldWakeCoordinator = worker.awaitingBotWakeup;
      if (shouldWakeCoordinator) {
        this.lastWakeupAtByThread.set(key, now);
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, key, newestTurnId, now);
      } else {
        this.lastWakeupAtByThread.delete(key);
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, key, newestTurnId, now);
      }
      if (limitInfo.isUsageLimit) {
        const detail = formatUsageLimitSummary(errorDetail, limitInfo.resetAt, now, args.isChinese);
        worker.status = 'waiting';
        worker.awaitingBotWakeup = false;
        worker.wasAwaitingBotWakeupBeforeStop = shouldWakeCoordinator;
        worker.pendingQuestion = null;
        worker.pendingRequestIds = [];
        worker.usageLimitResetAt = limitInfo.resetAt;
        worker.lastSummary = detail;
        worker.turnGeneration += 1;
        if (newestTurnId) {
          worker.reportedTurnKeys = [...worker.reportedTurnKeys, newestTurnId].slice(-MAX_REPORTED_TURN_KEYS);
        }
        worker.updatedAt = now;
        this.recentStartedTurnAliasesByThread.delete(key);
        this.streamingByWorker.delete(key);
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
              isChinese: args.isChinese,
              hostId: worker.hostId,
              hostName: worker.hostName,
              threadId: worker.threadId,
            }),
            shouldWakeCoordinator,
          },
          statusChange: null,
        };
      }
      const detail = truncateCleanly(workerFailureText(errorDetail, args.isChinese), 400);
      worker.status = 'failed';
      worker.awaitingBotWakeup = false;
      worker.wasAwaitingBotWakeupBeforeStop = shouldWakeCoordinator;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = detail;
      worker.turnGeneration += 1;
      if (newestTurnId) {
        worker.reportedTurnKeys = [...worker.reportedTurnKeys, newestTurnId].slice(-MAX_REPORTED_TURN_KEYS);
      }
      worker.updatedAt = now;
      this.recentStartedTurnAliasesByThread.delete(key);
      this.streamingByWorker.delete(key);
      this.persist(worker.botId);
      return {
        wakeup: {
          kind: 'failed',
          worker: { ...worker },
          detail,
          wakeupMessage: formatWorkerWakeupMessage({
            kind: 'failed',
            title: worker.title,
            detail,
            isChinese: args.isChinese,
            hostId: worker.hostId,
            hostName: worker.hostName,
            threadId: worker.threadId,
          }),
          shouldWakeCoordinator,
        },
        statusChange: null,
      };
    }

    if (newestTurnStatus === 'completed') {
      const capturedSummary = extractSnapshotAgentText(newestTurn);
      const detail = replyPreview(
        capturedSummary || (args.isChinese ? '已完成本轮任务' : 'Worker turn completed'),
        MAX_WORKER_SUMMARY_CHARS,
      );
      const shouldWakeCoordinator = worker.awaitingBotWakeup;
      if (shouldWakeCoordinator) {
        this.lastWakeupAtByThread.set(key, now);
        this.recordTurnOwnership(this.botManagedTurnIds, this.directUserTurnIds, key, newestTurnId, now);
      } else {
        this.lastWakeupAtByThread.delete(key);
        this.recordTurnOwnership(this.directUserTurnIds, this.botManagedTurnIds, key, newestTurnId, now);
      }
      worker.status = 'done';
      worker.awaitingBotWakeup = false;
      worker.wasAwaitingBotWakeupBeforeStop = false;
      worker.pendingQuestion = null;
      worker.pendingRequestIds = [];
      worker.usageLimitResetAt = null;
      worker.lastSummary = detail;
      worker.turnGeneration += 1;
      if (newestTurnId) {
        worker.reportedTurnKeys = [...worker.reportedTurnKeys, newestTurnId].slice(-MAX_REPORTED_TURN_KEYS);
      }
      worker.updatedAt = now;
      this.recentStartedTurnAliasesByThread.delete(key);
      this.streamingByWorker.delete(key);
      this.persist(worker.botId);
      return {
        wakeup: {
          kind: 'done',
          worker: { ...worker },
          detail,
          wakeupMessage: formatWorkerWakeupMessage({
            kind: 'done',
            title: worker.title,
            detail: capturedSummary,
            isChinese: args.isChinese,
            hostId: worker.hostId,
            hostName: worker.hostName,
            threadId: worker.threadId,
          }),
          shouldWakeCoordinator,
        },
        statusChange: null,
      };
    }

    if (clearedOffline) {
      worker.updatedAt = now;
      this.persist(worker.botId);
    }
    return { wakeup: null, statusChange: null };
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
