import {
  BOT_NOTIFICATION_POLICIES,
  DEFAULT_BOT_NOTIFICATION_POLICY,
  isBotNotificationPolicy,
  normalizeBotNotificationPolicy,
  type BotDetail,
  type BotNotificationPolicy,
} from '../../../shared/bots';
import type { JsonObject } from '../service-types';

export interface BotNotificationPolicyDescriptor {
  value: BotNotificationPolicy;
  isDefault: boolean;
  labelEn: string;
  labelZh: string;
  desktop: string;
  mobilePush: string;
  boundChannels: string;
  scheduledAllRuns: string;
}

export const BOT_NOTIFICATION_POLICY_CATALOG: readonly BotNotificationPolicyDescriptor[] = [
  {
    value: 'urgent_only',
    isDefault: true,
    labelEn: 'Urgent only',
    labelZh: '仅异常外推',
    desktop: 'Enabled (urgent incidents always alert; routine completions notify only when unfocused; paused Bots emit no notifications).',
    mobilePush: 'Urgent incidents only (failures, approval/input pauses, needs_you decisions, quota/auth blockers); routine background wakeups are suppressed.',
    boundChannels: 'Proactive push to bound IM channels for urgent incidents only; origin-channel replies remain allowed.',
    scheduledAllRuns: 'Clean all_runs reports default to routine background wakeups and stay on desktop only, unless the summary includes a standalone "Decision needed:" / "需要你确认：" line or the run/report fails.',
  },
  {
    value: 'all',
    isDefault: false,
    labelEn: 'All activity',
    labelZh: '全部外推',
    desktop: 'Enabled (urgent incidents always alert; routine completions notify only when unfocused; paused Bots emit no notifications).',
    mobilePush: 'Both routine background completions and urgent incidents are pushed to mobile.',
    boundChannels: 'Proactive push to bound IM channels for both routine completions and urgent incidents; origin-channel replies remain allowed.',
    scheduledAllRuns: 'Clean all_runs reports are also pushed to mobile and bound IM channels in addition to desktop.',
  },
  {
    value: 'desktop_only',
    isDefault: false,
    labelEn: 'Desktop only',
    labelZh: '仅留桌面',
    desktop: 'Enabled (urgent incidents always alert; routine completions notify only when unfocused; paused Bots emit no notifications).',
    mobilePush: 'Blocked for both routine completions and urgent incidents.',
    boundChannels: 'Blocked for proactive bound IM pushes and background origin-channel replies.',
    scheduledAllRuns: 'Never pushed to mobile or bound IM channels regardless of outcome; stays on desktop only.',
  },
];

export interface BotControlSummary {
  id: string;
  name: string;
  paused: boolean;
  notificationPolicy: BotNotificationPolicy;
  notificationPolicyLabel: string;
  notificationPolicyLabelZh: string;
  boundChannels: string[];
  homeSessionId: string | null;
  updatedAt: number;
}

function descriptorForPolicy(policy: BotNotificationPolicy): BotNotificationPolicyDescriptor {
  return BOT_NOTIFICATION_POLICY_CATALOG.find(item => item.value === policy)
    ?? BOT_NOTIFICATION_POLICY_CATALOG[0]!;
}

export function summarizeBotForControl(bot: BotDetail): BotControlSummary {
  const policy = normalizeBotNotificationPolicy(bot.notificationPolicy);
  const descriptor = descriptorForPolicy(policy);
  return {
    id: bot.id,
    name: bot.name,
    paused: bot.paused === true,
    notificationPolicy: policy,
    notificationPolicyLabel: descriptor.labelEn,
    notificationPolicyLabelZh: descriptor.labelZh,
    boundChannels: [...bot.boundChannels],
    homeSessionId: bot.homeSessionId ?? null,
    updatedAt: bot.updatedAt,
  };
}

function assertAllowedKeys(payload: JsonObject, allowed: readonly string[], actionLabel: string): void {
  const disallowed = Object.keys(payload).filter(key => !allowed.includes(key)).sort();
  if (disallowed.length === 0) return;
  const accepted = allowed.length > 0 ? allowed.join(', ') : 'no arguments';
  throw new Error(
    `${actionLabel} only accepts ${accepted}. Unsupported field(s): ${disallowed.join(', ')}. Other Bot settings remain owner-managed in the Bot panel.`,
  );
}

function resolveBotId(payload: JsonObject, actionLabel: string): string {
  const hasId = Object.hasOwn(payload, 'id') && payload.id !== undefined;
  const hasBotId = Object.hasOwn(payload, 'botId') && payload.botId !== undefined;
  if (hasId && typeof payload.id !== 'string') {
    throw new Error(`${actionLabel} requires id to be a non-empty string.`);
  }
  if (hasBotId && typeof payload.botId !== 'string') {
    throw new Error(`${actionLabel} requires botId to be a non-empty string.`);
  }
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';
  if (id && botId && id !== botId) {
    throw new Error(`${actionLabel} received conflicting id (${id}) and botId (${botId}); pass only one or ensure they match.`);
  }
  const resolved = id || botId;
  if (!resolved) {
    throw new Error(`${actionLabel} requires a non-empty id (or botId). Use bot.list to inspect available Bots.`);
  }
  return resolved;
}

export function parseBotListPayload(payload: JsonObject): void {
  assertAllowedKeys(payload, [], 'bot.list');
}

export function parseBotGetPayload(payload: JsonObject): string {
  assertAllowedKeys(payload, ['id', 'botId'], 'bot.get');
  return resolveBotId(payload, 'bot.get');
}

export function parseSetBotNotificationPolicyPayload(payload: JsonObject): {
  botId: string;
  notificationPolicy: BotNotificationPolicy;
} {
  assertAllowedKeys(payload, ['id', 'botId', 'notificationPolicy'], 'bot.setNotificationPolicy');
  const botId = resolveBotId(payload, 'bot.setNotificationPolicy');
  if (!Object.hasOwn(payload, 'notificationPolicy')) {
    throw new Error(
      `bot.setNotificationPolicy requires notificationPolicy. Valid values: ${BOT_NOTIFICATION_POLICIES.join(', ')} (default: ${DEFAULT_BOT_NOTIFICATION_POLICY}).`,
    );
  }
  const raw = payload.notificationPolicy;
  if (!isBotNotificationPolicy(raw)) {
    const received = typeof raw === 'string' ? JSON.stringify(raw) : String(raw);
    const choices = BOT_NOTIFICATION_POLICY_CATALOG
      .map(entry => `${entry.value} (${entry.labelEn} / ${entry.labelZh}${entry.isDefault ? ', default' : ''})`)
      .join(', ');
    throw new Error(
      `Invalid notificationPolicy ${received}. Expected one of: ${choices}.`,
    );
  }
  return { botId, notificationPolicy: raw };
}
