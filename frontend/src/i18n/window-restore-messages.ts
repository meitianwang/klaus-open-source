// Localized strings for closed-window and browser-tab restoration.
// Kept in a dedicated i18n-ext module so messages.ts stays untouched.

export const WINDOW_RESTORE_MESSAGES: Record<'en' | 'zh', Record<string, string>> = {
  en: {
    kb_cmd_new_window: 'New window',
    kb_cmd_new_window_desc: 'Open a new Klaus window',
    kb_cmd_reopen_closed_window: 'Reopen closed window or browser tab',
    kb_cmd_reopen_closed_window_desc: 'Reopen the last closed built-in browser tab when the browser is focused, or restore the last closed window',
    cm_action_new_window: 'New window',
    cm_action_reopen_closed_window: 'Reopen closed window',
    window_restore_session_unavailable: 'The previous chat is no longer available. Started a new chat instead.',
    window_restore_workdir_unavailable: 'The previous folder is no longer available. Switched to default workspace.',
    window_restore_nothing_to_reopen: 'No closed window or browser tab to reopen.',
  },
  zh: {
    kb_cmd_new_window: '新建窗口',
    kb_cmd_new_window_desc: '打开一个新的 Klaus 窗口',
    kb_cmd_reopen_closed_window: '恢复已关闭窗口或浏览器标签',
    kb_cmd_reopen_closed_window_desc: '焦点在内置浏览器时优先恢复刚关闭的网页标签，否则恢复最近关闭的窗口',
    cm_action_new_window: '新建窗口',
    cm_action_reopen_closed_window: '恢复已关闭窗口',
    window_restore_session_unavailable: '原会话已删除或已归档，已为你切换到新会话。',
    window_restore_workdir_unavailable: '原目录已不可用，已为你切换到默认工作区。',
    window_restore_nothing_to_reopen: '当前没有可恢复的已关闭窗口或浏览器标签。',
  },
}

export function windowRestoreText(key: string): string {
  const lang = typeof window !== 'undefined' && (window as any).currentLang === 'zh' ? 'zh' : 'en'
  return WINDOW_RESTORE_MESSAGES[lang]?.[key] ?? WINDOW_RESTORE_MESSAGES.en[key] ?? key
}
