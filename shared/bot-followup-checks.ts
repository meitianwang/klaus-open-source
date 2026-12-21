export const BOT_FOLLOWUP_CHECK_LIMITS = {
  maxPendingPerBot: 5,
  maxPendingGlobal: 15,
  minChecks: 1,
  maxChecks: 12,
  defaultMaxChecks: 3,
  minIntervalMs: 60_000,
  maxTtlMs: 72 * 60 * 60 * 1000,
  maxConsecutiveFailures: 3,
  maxRecentHistoryPerBot: 10,
  checkRunTimeoutMs: 5 * 60 * 1000,
} as const;

export const BOT_FOLLOWUP_CHECK_STATUSES = [
  'pending',
  'running',
  'completed',
  'canceled',
  'expired',
  'exhausted',
  'failed',
] as const;

export type BotFollowupCheckStatus = (typeof BOT_FOLLOWUP_CHECK_STATUSES)[number];

export function isBotFollowupCheckStatus(value: unknown): value is BotFollowupCheckStatus {
  return typeof value === 'string' && (BOT_FOLLOWUP_CHECK_STATUSES as readonly string[]).includes(value);
}

export function isActiveBotFollowupCheckStatus(status: BotFollowupCheckStatus): boolean {
  return status === 'pending' || status === 'running';
}

export const BOT_FOLLOWUP_CHECK_DISPOSITIONS = [
  'continue_waiting',
  'resolved',
  'needs_you',
] as const;

export type BotFollowupCheckDisposition = (typeof BOT_FOLLOWUP_CHECK_DISPOSITIONS)[number];

export function isBotFollowupCheckDisposition(value: unknown): value is BotFollowupCheckDisposition {
  return typeof value === 'string' && (BOT_FOLLOWUP_CHECK_DISPOSITIONS as readonly string[]).includes(value);
}

export interface BotFollowupCheckSummary {
  id: string;
  botId: string;
  title: string;
  status: BotFollowupCheckStatus;
  intervalMs: number;
  nextCheckAt: number | null;
  expiresAt: number;
  maxChecks: number;
  completedChecks: number;
  remainingChecks: number;
  consecutiveFailures: number;
  linkedItemId: string | null;
  lastCheckedAt: number | null;
  lastSummary: string | null;
  lastError: string | null;
  terminalReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BotFollowupChecksLimits {
  maxPendingPerBot: number;
  maxPendingGlobal: number;
  maxChecks: number;
  minIntervalMs: number;
  maxTtlMs: number;
  maxConsecutiveFailures: number;
}

export interface BotFollowupChecksSnapshot {
  pending: BotFollowupCheckSummary[];
  recent: BotFollowupCheckSummary[];
  limits: BotFollowupChecksLimits;
}

export interface BotFollowupCheckCancelResult {
  ok: boolean;
  botId: string;
  checkId: string;
  canceled: boolean;
  followupChecks: BotFollowupChecksSnapshot;
}
