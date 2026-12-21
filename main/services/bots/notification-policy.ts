/**
 * Per-Bot notification urgency classification, channel routing policy,
 * routine-suppression override, and cross-pipeline deduplication ledger.
 *
 * Separates routine background progress from urgent incidents (`needs_you`
 * owner decisions, approval/question pauses, quota blockers, and execution
 * failures) so routine progress can stay quiet on the desktop while urgent
 * incidents reach mobile push and bound messaging channels without duplicate
 * emissions across worker watchers, scheduled tasks, desktop banners, mobile
 * bridge notices, and channel adapters.
 */

import {
  BOT_NOTIFICATION_POLICIES,
  DEFAULT_BOT_NOTIFICATION_POLICY,
  isBotNotificationPolicy,
  normalizeBotNotificationPolicy,
  type BotItem,
  type BotItemNeedsYouReason,
  type BotItemOption,
  type BotItemStatus,
  type BotNotificationPolicy,
} from '../../../shared/bots';

export {
  BOT_NOTIFICATION_POLICIES,
  DEFAULT_BOT_NOTIFICATION_POLICY,
  isBotNotificationPolicy,
  normalizeBotNotificationPolicy,
  type BotNotificationPolicy,
};

export type BotNotificationUrgency = 'routine' | 'urgent';

export type BotNotificationSurface = 'desktop' | 'mobile' | `im:${string}`;

export type BotAlertReason =
  | BotItemNeedsYouReason
  | 'needs_you'
  | 'quota_blocked'
  | 'auth_required'
  | 'coordinator_failed'
  | 'routine_done';

export function imNotificationSurface(channelId: string): `im:${string}` {
  return `im:${channelId.trim()}`;
}

export function normalizePromptFingerprint(text: string | null | undefined): string {
  return typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim().toLowerCase() : '';
}

export interface BotItemTransitionClassification {
  actionable: boolean;
  urgency: BotNotificationUrgency;
  reason: BotAlertReason | 'none';
  resetDeduplication: boolean;
}

export function classifyBotItemTransitionUrgency(
  previous: Pick<BotItem, 'status' | 'needsYouReason' | 'question' | 'snoozedUntil'> | null | undefined,
  next: Pick<BotItem, 'status' | 'needsYouReason' | 'question' | 'snoozedUntil'>,
  now = Date.now(),
): BotItemTransitionClassification {
  if (previous?.status === 'needs_you' && next.status !== 'needs_you') {
    return {
      actionable: false,
      urgency: 'routine',
      reason: 'none',
      resetDeduplication: true,
    };
  }
  if (next.status !== 'needs_you') {
    return {
      actionable: false,
      urgency: 'routine',
      reason: 'none',
      resetDeduplication: false,
    };
  }
  const activeSnooze = typeof next.snoozedUntil === 'number'
    && Number.isFinite(next.snoozedUntil)
    && next.snoozedUntil > now;
  if (activeSnooze) {
    return {
      actionable: false,
      urgency: 'urgent',
      reason: next.needsYouReason ?? 'needs_you',
      resetDeduplication: false,
    };
  }
  const enteredNeedsYou = !previous || previous.status !== 'needs_you';
  const wasSnoozed = Boolean(
    previous
    && typeof previous.snoozedUntil === 'number'
    && Number.isFinite(previous.snoozedUntil)
    && previous.snoozedUntil > now,
  );
  const reasonChanged = Boolean(previous && (previous.needsYouReason ?? null) !== (next.needsYouReason ?? null));
  const nextQuestionKey = normalizePromptFingerprint(next.question);
  const prevQuestionKey = normalizePromptFingerprint(previous?.question);
  const questionChanged = Boolean(previous && nextQuestionKey && nextQuestionKey !== prevQuestionKey);

  return {
    actionable: enteredNeedsYou || wasSnoozed || reasonChanged || questionChanged,
    urgency: 'urgent',
    reason: next.needsYouReason ?? 'needs_you',
    resetDeduplication: wasSnoozed,
  };
}

export function classifyWorkerWakeupUrgency(
  kind: 'done' | 'failed' | 'needs_input' | 'usage_limit',
  options?: { coordinatorBlockedOnQuota?: boolean },
): { actionable: boolean; urgency: BotNotificationUrgency; reason: BotAlertReason } {
  if (kind === 'failed') {
    return { actionable: true, urgency: 'urgent', reason: 'worker_failed' };
  }
  if (kind === 'needs_input') {
    return { actionable: true, urgency: 'urgent', reason: 'worker_needs_input' };
  }
  if (kind === 'usage_limit') {
    if (options?.coordinatorBlockedOnQuota) {
      return { actionable: true, urgency: 'urgent', reason: 'quota_blocked' };
    }
    return { actionable: false, urgency: 'routine', reason: 'routine_done' };
  }
  return { actionable: true, urgency: 'routine', reason: 'routine_done' };
}

export function classifyScheduledRunUrgency(input: {
  failed: boolean;
  hasDecisionPrompt?: boolean;
  reportOutage?: boolean;
}): { urgency: BotNotificationUrgency; reason: BotAlertReason } {
  if (input.failed) {
    return { urgency: 'urgent', reason: 'automation_failed' };
  }
  if (input.hasDecisionPrompt || input.reportOutage) {
    return { urgency: 'urgent', reason: 'decision' };
  }
  return { urgency: 'routine', reason: 'routine_done' };
}

export function classifyCoordinatorTurnUrgency(input: {
  turnFailed?: boolean;
  authRequired?: boolean;
  producedNeedsYou?: boolean;
  wakeupUrgency?: BotNotificationUrgency;
  wakeupReason?: BotAlertReason;
}): { urgency: BotNotificationUrgency; reason: BotAlertReason } {
  if (input.authRequired) {
    return { urgency: 'urgent', reason: 'auth_required' };
  }
  if (input.turnFailed) {
    return { urgency: 'urgent', reason: 'coordinator_failed' };
  }
  if (input.producedNeedsYou) {
    return { urgency: 'urgent', reason: input.wakeupReason && input.wakeupReason !== 'routine_done' ? input.wakeupReason : 'needs_you' };
  }
  if (input.wakeupUrgency === 'urgent') {
    return { urgency: 'urgent', reason: input.wakeupReason && input.wakeupReason !== 'routine_done' ? input.wakeupReason : 'needs_you' };
  }
  return { urgency: 'routine', reason: 'routine_done' };
}

export interface BotNotificationRouteInput {
  policy: BotNotificationPolicy | null | undefined;
  urgency: BotNotificationUrgency;
  paused?: boolean;
  boundChannels?: readonly string[];
}

export interface BotNotificationRouteDecision {
  policy: BotNotificationPolicy;
  urgency: BotNotificationUrgency;
  allowDesktop: boolean;
  allowMobilePush: boolean;
  allowProactiveBoundChannels: boolean;
  allowOriginChannelReply: boolean;
  bypassRoutineQuietFlags: boolean;
  targetChannelIds: string[];
}

export function evaluateBotNotificationRoute(input: BotNotificationRouteInput): BotNotificationRouteDecision {
  const policy = normalizeBotNotificationPolicy(input.policy);
  const urgency = input.urgency;
  if (input.paused === true) {
    return {
      policy,
      urgency,
      allowDesktop: false,
      allowMobilePush: false,
      allowProactiveBoundChannels: false,
      allowOriginChannelReply: false,
      bypassRoutineQuietFlags: false,
      targetChannelIds: [],
    };
  }

  const allowDesktop = true;
  const allowExternalForUrgent = policy !== 'desktop_only';
  const allowExternalForRoutine = policy === 'all';
  const allowExternal = urgency === 'urgent' ? allowExternalForUrgent : allowExternalForRoutine;
  const allowOriginChannelReply = policy !== 'desktop_only';
  const targetChannelIds: string[] = [];
  if (allowExternal && Array.isArray(input.boundChannels)) {
    const seen = new Set<string>();
    for (const raw of input.boundChannels) {
      const clean = typeof raw === 'string' ? raw.trim() : '';
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      targetChannelIds.push(clean);
    }
  }

  return {
    policy,
    urgency,
    allowDesktop,
    allowMobilePush: allowExternal,
    allowProactiveBoundChannels: allowExternal,
    allowOriginChannelReply,
    bypassRoutineQuietFlags: urgency === 'urgent',
    targetChannelIds,
  };
}

export function shouldBypassRoutineSuppression(input: {
  policy: BotNotificationPolicy | null | undefined;
  urgency: BotNotificationUrgency;
  surface: 'desktop' | 'mobile' | 'im' | 'unread';
  paused?: boolean;
}): boolean {
  if (input.paused === true || input.urgency !== 'urgent') {
    return false;
  }
  const policy = normalizeBotNotificationPolicy(input.policy);
  if (input.surface === 'desktop' || input.surface === 'unread') {
    return true;
  }
  return policy !== 'desktop_only';
}

export function botWorkerIncidentKey(
  botId: string,
  workerKey: string,
  turnGeneration: number,
  kind: string,
): string {
  return `bot:${botId}:worker:${workerKey}:gen:${Math.max(0, Math.floor(turnGeneration || 0))}:${kind}`;
}

export function botInteractionIncidentKey(
  botId: string,
  sessionKey: string,
  requestId: string,
): string {
  return `bot:${botId}:interaction:${sessionKey}:req:${requestId}`;
}

export function botItemNeedsYouIncidentKey(botId: string, itemId: string): string {
  return `bot:${botId}:item:${itemId}:needs_you`;
}

export function botScheduledRunIncidentKey(
  botId: string,
  runId: number,
  urgency: BotNotificationUrgency,
): string {
  return `bot:${botId}:cron-run:${runId}:${urgency}`;
}

export function botCoordinatorTurnIncidentKey(
  botId: string,
  sessionId: string,
  turnKey: string,
): string {
  return `bot:${botId}:coord-turn:${sessionId}:${turnKey}`;
}

interface IncidentBucket {
  id: number;
  createdAt: number;
  updatedAt: number;
  claimedBySurface: Map<BotNotificationSurface, string | symbol>;
  keys: Set<string>;
}

const DEFAULT_DEDUP_TTL_MS = 15 * 60_000;
const DEFAULT_MAX_BUCKETS = 512;

/**
 * Cross-pipeline deduplication state machine.
 *
 * Multiple subsystem identifiers representing the same logical incident
 * (e.g. a remote/local Worker failure or permission request, the linked
 * `BotItem` entering `needs_you`, and the coordinator wakeup summary turn)
 * can be linked into one `IncidentBucket` so each target surface (`desktop`,
 * `mobile`, `im:<channelId>`) fires at most once per incident.
 */
export class BotNotificationDeduplicator {
  private readonly keyToBucket = new Map<string, IncidentBucket>();
  private readonly buckets = new Map<number, IncidentBucket>();
  private nextBucketId = 1;

  constructor(
    private readonly options: {
      ttlMs?: number;
      maxBuckets?: number;
    } = {},
  ) {}

  private ttlMs(): number {
    return this.options.ttlMs ?? DEFAULT_DEDUP_TTL_MS;
  }

  private maxBuckets(): number {
    return this.options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
  }

  private isExpired(bucket: IncidentBucket, now: number): boolean {
    return now - bucket.updatedAt > this.ttlMs();
  }

  private deleteBucket(bucket: IncidentBucket): void {
    this.buckets.delete(bucket.id);
    for (const key of bucket.keys) {
      if (this.keyToBucket.get(key) === bucket) {
        this.keyToBucket.delete(key);
      }
    }
  }

  private prune(now: number): void {
    for (const bucket of this.buckets.values()) {
      if (this.isExpired(bucket, now)) {
        this.deleteBucket(bucket);
      }
    }
    while (this.buckets.size > this.maxBuckets()) {
      const oldest = this.buckets.values().next().value;
      if (!oldest) break;
      this.deleteBucket(oldest);
    }
  }

  private getOrCreateBucket(key: string, now: number): IncidentBucket {
    const clean = key.trim();
    const existing = this.keyToBucket.get(clean);
    if (existing && !this.isExpired(existing, now)) {
      existing.updatedAt = now;
      return existing;
    }
    if (existing) {
      this.deleteBucket(existing);
    }
    this.prune(now);
    const created: IncidentBucket = {
      id: this.nextBucketId++,
      createdAt: now,
      updatedAt: now,
      claimedBySurface: new Map(),
      keys: new Set([clean]),
    };
    this.buckets.set(created.id, created);
    this.keyToBucket.set(clean, created);
    return created;
  }

  private findActiveBucket(key: string, now: number): IncidentBucket | null {
    const clean = key.trim();
    if (!clean) return null;
    const existing = this.keyToBucket.get(clean);
    if (!existing) return null;
    if (this.isExpired(existing, now)) {
      this.deleteBucket(existing);
      return null;
    }
    return existing;
  }

  link(primaryKey: string, aliasKey: string, now = Date.now()): void {
    const a = primaryKey.trim();
    const b = aliasKey.trim();
    if (!a || !b || a === b) return;
    const bucketA = this.getOrCreateBucket(a, now);
    const bucketB = this.findActiveBucket(b, now);
    if (!bucketB) {
      bucketA.keys.add(b);
      bucketA.updatedAt = now;
      this.keyToBucket.set(b, bucketA);
      return;
    }
    if (bucketA === bucketB) {
      bucketA.updatedAt = now;
      return;
    }
    for (const [surface, token] of bucketB.claimedBySurface.entries()) {
      if (!bucketA.claimedBySurface.has(surface)) {
        bucketA.claimedBySurface.set(surface, token);
      }
    }
    for (const key of bucketB.keys) {
      bucketA.keys.add(key);
      this.keyToBucket.set(key, bucketA);
    }
    bucketA.createdAt = Math.min(bucketA.createdAt, bucketB.createdAt);
    bucketA.updatedAt = now;
    this.buckets.delete(bucketB.id);
  }

  isClaimed(key: string, surface: BotNotificationSurface, now = Date.now(), excludeOwnerToken?: string): boolean {
    const bucket = this.findActiveBucket(key, now);
    if (!bucket) return false;
    const holder = bucket.claimedBySurface.get(surface);
    if (holder === undefined) return false;
    if (excludeOwnerToken !== undefined && holder === excludeOwnerToken) return false;
    return true;
  }

  claim(key: string, surface: BotNotificationSurface, now = Date.now(), ownerToken?: string): boolean {
    const clean = key.trim();
    if (!clean) return false;
    const bucket = this.getOrCreateBucket(clean, now);
    const existingHolder = bucket.claimedBySurface.get(surface);
    if (existingHolder !== undefined) {
      if (ownerToken !== undefined && existingHolder === ownerToken) {
        bucket.updatedAt = now;
        return true;
      }
      return false;
    }
    bucket.claimedBySurface.set(surface, ownerToken !== undefined ? ownerToken : Symbol(surface));
    bucket.updatedAt = now;
    return true;
  }

  claimedSurfaces(key: string, now = Date.now()): ReadonlySet<BotNotificationSurface> {
    const bucket = this.findActiveBucket(key, now);
    return bucket ? new Set(bucket.claimedBySurface.keys()) : new Set();
  }

  resetKey(key: string): void {
    const clean = key.trim();
    if (!clean) return;
    const bucket = this.keyToBucket.get(clean);
    if (!bucket) return;
    this.keyToBucket.delete(clean);
    bucket.keys.delete(clean);
    if (bucket.keys.size === 0) {
      this.buckets.delete(bucket.id);
    }
  }

  resetItem(botId: string, itemId: string): void {
    this.resetKey(botItemNeedsYouIncidentKey(botId, itemId));
  }

  clear(): void {
    this.keyToBucket.clear();
    this.buckets.clear();
  }
}

export function stripExternalAlertDirectives(text: string): string {
  if (!text) return '';
  return text
    .replace(/<klaus-delegation>[\s\S]*?<\/peer-delegation>/giu, '')
    .replace(/^[ \t]*::created-thread\{[^\n]*\}[ \t]*$/gmu, '')
    .replace(/^[ \t]*::klaus-inline-vis\{[^\n]*\}[ \t]*$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function urgentBadgeText(reason: BotAlertReason | null | undefined, isChinese: boolean): string {
  switch (reason) {
    case 'worker_failed':
      return isChinese ? '任务执行失败' : 'Task failed';
    case 'worker_needs_input':
      return isChinese ? '等待你的确认' : 'Input needed';
    case 'automation_failed':
      return isChinese ? '定时任务异常' : 'Scheduled task failed';
    case 'quota_blocked':
      return isChinese ? '额度受阻待处理' : 'Quota limit reached';
    case 'auth_required':
      return isChinese ? '需要重新登录' : 'Sign-in required';
    case 'coordinator_failed':
      return isChinese ? '运行异常' : 'Execution error';
    case 'decision':
    case 'needs_you':
    default:
      return isChinese ? '需要你拍板' : 'Decision needed';
  }
}

export interface FormatBotExternalAlertInput {
  botName: string;
  urgency: BotNotificationUrgency;
  isChinese: boolean;
  reason?: BotAlertReason | null;
  title?: string | null;
  summaryText?: string | null;
  question?: string | null;
  options?: readonly BotItemOption[] | null;
}

export function formatBotExternalAlertMessage(input: FormatBotExternalAlertInput): string {
  const botName = (input.botName || 'Bot').trim();
  const cleanSummary = stripExternalAlertDirectives(input.summaryText ?? '');
  const cleanQuestion = stripExternalAlertDirectives(input.question ?? '');
  const cleanTitle = (input.title ?? '').trim();

  if (input.urgency === 'routine') {
    const body = cleanSummary || cleanTitle || (input.isChinese ? '任务已完成' : 'Task completed');
    return input.isChinese ? `【${botName}】${body}` : `[${botName}] ${body}`;
  }

  const badge = urgentBadgeText(input.reason, input.isChinese);
  const header = input.isChinese ? `【${botName} · ${badge}】` : `[${botName} · ${badge}]`;
  const lines: string[] = [];

  if (cleanSummary) {
    lines.push(`${header}${input.isChinese ? '' : ' '}${cleanSummary}`);
  } else if (cleanTitle && cleanQuestion && cleanQuestion !== cleanTitle) {
    lines.push(`${header}${input.isChinese ? '' : ' '}${cleanTitle}`);
    lines.push(cleanQuestion);
  } else {
    const primary = cleanQuestion || cleanTitle || badge;
    lines.push(`${header}${input.isChinese ? '' : ' '}${primary}`);
  }

  if (Array.isArray(input.options) && input.options.length > 0 && !cleanSummary) {
    const optionLines = input.options.slice(0, 6).map((opt, idx) => {
      const desc = opt.description?.trim() ? ` — ${opt.description.trim()}` : '';
      return `${idx + 1}. ${opt.label.trim()}${desc}`;
    });
    if (optionLines.length > 0) {
      lines.push(optionLines.join('\n'));
    }
  }

  return lines.join('\n').trim();
}

export function isnonEmptyStatus(status: unknown): status is BotItemStatus {
  return typeof status === 'string' && status.length > 0;
}
