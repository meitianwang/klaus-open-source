import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY,
  isBotTaskSessionDuplicateNotificationEnabled,
  shouldSuppressBotRoutedSessionCompletion,
} from '../../../../shared/notification-preferences'
import { I18N } from '../../i18n/messages'

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('Bot-routed task session duplicate notification preference', () => {
  test('defaults to off and normalizes stored preference values cleanly', () => {
    expect(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY).toBe('notification.botTaskSessionDuplicate')
    for (const disabledValue of [undefined, null, '', 'off', 'false', '0', 0, false]) {
      expect(isBotTaskSessionDuplicateNotificationEnabled(disabledValue)).toBe(false)
      expect(shouldSuppressBotRoutedSessionCompletion(true, disabledValue)).toBe(true)
      expect(shouldSuppressBotRoutedSessionCompletion(false, disabledValue)).toBe(false)
    }
    for (const enabledValue of ['on', 'ON', ' true ', '1', true, 1]) {
      expect(isBotTaskSessionDuplicateNotificationEnabled(enabledValue)).toBe(true)
      expect(shouldSuppressBotRoutedSessionCompletion(true, enabledValue)).toBe(false)
      expect(shouldSuppressBotRoutedSessionCompletion(false, enabledValue)).toBe(false)
    }
  })

  test('provides localized labels in both English and Chinese and wires PreferencesTab plus chat unread gating', () => {
    expect(I18N.en.pref_notify_bot_task_duplicate).toBeTruthy()
    expect(I18N.en.pref_notify_bot_task_duplicate_desc).toBeTruthy()
    expect(I18N.zh.pref_notify_bot_task_duplicate).toBeTruthy()
    expect(I18N.zh.pref_notify_bot_task_duplicate_desc).toBeTruthy()

    const prefsTabs = readFileSync(join(desktopRoot, 'frontend/src/pages/settings/prefs-tabs.tsx'), 'utf8')
    expect(prefsTabs).toContain('pref-notify-bot-task-duplicate')
    expect(prefsTabs).toContain('NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY')

    const chat = readFileSync(join(desktopRoot, 'frontend/src/chat/chat.ts'), 'utf8')
    expect(chat).toContain('if (event.suppressNotification !== true)')
    expect(chat).toContain('const unread = owned.filter(s => !isSidebarSessionWaiting(s.id) && isSidebarSessionCompleteUnread(s.id)).length')
  })
})
