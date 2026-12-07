export const NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY = 'notification.botTaskSessionDuplicate';

/**
 * Whether a conversation running a Bot-dispatched or Bot-routed task should
 * still emit duplicate session notifications and unread badges after notifying
 * the coordinating Bot. Defaults to `false` so the Bot remains the single
 * notification entry point for tasks it coordinates.
 */
export function isBotTaskSessionDuplicateNotificationEnabled(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'on' || normalized === 'true' || normalized === '1';
}

export function shouldSuppressBotRoutedSessionCompletion(
  isBotManagedTurn: boolean,
  duplicateSettingRaw: unknown,
): boolean {
  return isBotManagedTurn && !isBotTaskSessionDuplicateNotificationEnabled(duplicateSettingRaw);
}
