import { useCallback } from 'react'
import { useLang, type Lang } from './index'

export const COMMAND_MENU_EXT_COPY = {
  en: {
    // Sections
    cm_group_locations: 'Workspaces & projects',
    cm_group_models: 'Switch model',
    cm_group_thinking: 'Thinking level',
    cm_group_theme: 'Appearance theme',
    // Location badges & summaries
    cm_badge_workspace: 'Workspace',
    cm_badge_project: 'Project',
    cm_workspace_folders_one: '1 folder',
    cm_workspace_folders_many: '{count} folders',
    // Quick actions
    cm_action_switch_model: 'Switch model',
    cm_action_thinking_level: 'Adjust thinking level',
    cm_action_new_project: 'Add project',
    cm_action_theme: 'Switch appearance theme',
    cm_action_toggle_sidebar: 'Toggle sidebar',
    cm_action_toggle_work_panel: 'Toggle work panel',
    cm_action_open_settings: 'Open settings',
    cm_action_keyboard_shortcuts: 'Keyboard shortcuts',
    cm_action_archived_sessions: 'Archived sessions',
    // Sub-views
    cm_back_aria: 'Back to command menu',
    cm_esc_back_hint: 'Esc to go back',
    cm_placeholder_model: 'Filter models…',
    cm_placeholder_thinking: 'Filter thinking levels…',
    cm_placeholder_theme: 'Filter appearance themes…',
    cm_empty_models: 'No models available right now',
    cm_empty_thinking: 'Thinking level is not configurable for the current model',
    cm_current_tag: 'Current',
    cm_unavailable_tag: 'Unavailable',
    // Theme options
    cm_theme_system: 'System',
    cm_theme_system_desc: 'Follow OS appearance',
    cm_theme_light: 'Light',
    cm_theme_light_desc: 'Light interface',
    cm_theme_dark: 'Dark',
    cm_theme_dark_desc: 'Dark interface',
    // Thinking level labels (fallback when global dictionary lacks a key)
    cm_thinking_off: 'Off',
    cm_thinking_minimal: 'Minimal',
    cm_thinking_low: 'Low',
    cm_thinking_medium: 'Medium',
    cm_thinking_high: 'High',
    cm_thinking_xhigh: 'Extra High',
    cm_thinking_max: 'Max',
    cm_thinking_on: 'On',
    // Find missing sessions (Archived / Sessions management)
    missing_sessions_scan_btn: 'Find missing sessions',
    missing_sessions_scanning: 'Scanning…',
    missing_sessions_recovered_one: 'Recovered 1 missing session ({scanned} files scanned).',
    missing_sessions_recovered_many: 'Recovered {recovered} missing sessions ({scanned} files scanned).',
    missing_sessions_recovered_split: 'Recovered {recovered} missing sessions ({active} active, {archived} archived; {scanned} files scanned).',
    missing_sessions_none_found: 'No missing sessions found ({scanned} files scanned).',
    missing_sessions_skipped_suffix: ' Skipped {skipped} unreadable or empty files.',
    missing_sessions_scan_failed: 'Could not scan for missing sessions: {reason}',
    missing_sessions_dismiss_aria: 'Dismiss scan result',
    // Cross-session full-text search
    cm_group_message_matches: 'Message matches',
    cm_filter_archive_aria: 'Filter by archive status',
    cm_filter_workspace_aria: 'Filter by workspace',
    cm_filter_active: 'Active',
    cm_filter_all: 'Include archived',
    cm_filter_archived: 'Archived only',
    cm_filter_all_workspaces: 'All workspaces',
    cm_filter_current_workspace: 'Current: {name}',
    cm_role_title: 'Title',
    cm_role_user: 'User',
    cm_role_assistant: 'Assistant',
    cm_role_tool: 'Tool',
    cm_role_summary: 'Summary',
    cm_role_thinking: 'Thinking',
    cm_role_tool_use: 'Tool call',
    cm_role_subagent: 'Subagent',
    cm_badge_archived: 'Archived',
    cm_matches_count: '{count} matches',
    cm_searching_messages: 'Searching messages…',
    cm_search_error: 'Could not search messages',
    cm_search_retry: 'Retry',
    cm_search_has_more: 'Showing the latest {count} matching chats — refine your query to narrow results',
    cm_search_budget_partial: 'Search budget reached — refine your query to narrow results',
    cm_search_load_more: 'Load more results',
    cm_search_min_hint: 'Type at least 3 characters to search inside message content',
    cm_search_index_building: 'Indexing ({indexed}/{total})…',
    cm_search_index_degraded: 'Fallback scan',
    cm_filter_scope_aria: 'Extended search scope',
    cm_scope_thinking: 'Thinking',
    cm_scope_tool_use: 'Tool calls',
    cm_scope_subagent: 'Subagents',
    cm_filter_device_aria: 'Filter by computer',
    cm_filter_device_all: 'All computers',
    cm_filter_device_local: 'This computer',
    cm_remote_degraded_summary: '{count} remote computer(s) did not return results',
    cm_remote_reason_offline: 'Offline',
    cm_remote_reason_timeout: 'Timed out',
    cm_remote_reason_unsupported: 'Update required',
    cm_remote_reason_error: 'Unavailable',
  },
  zh: {
    // Sections
    cm_group_locations: '工作区与项目',
    cm_group_models: '切换模型',
    cm_group_thinking: '调整思考级别',
    cm_group_theme: '切换外观主题',
    // Location badges & summaries
    cm_badge_workspace: '工作区',
    cm_badge_project: '项目',
    cm_workspace_folders_one: '1 个目录',
    cm_workspace_folders_many: '{count} 个目录',
    // Quick actions
    cm_action_switch_model: '切换模型',
    cm_action_thinking_level: '调整思考级别',
    cm_action_new_project: '添加项目',
    cm_action_theme: '切换外观主题',
    cm_action_toggle_sidebar: '切换侧边栏',
    cm_action_toggle_work_panel: '切换右侧工作面板',
    cm_action_open_settings: '打开设置',
    cm_action_keyboard_shortcuts: '快捷键设置',
    cm_action_archived_sessions: '归档会话',
    // Sub-views
    cm_back_aria: '返回命令面板',
    cm_esc_back_hint: 'Esc 返回',
    cm_placeholder_model: '搜索模型…',
    cm_placeholder_thinking: '搜索思考级别…',
    cm_placeholder_theme: '搜索外观主题…',
    cm_empty_models: '当前暂无可切换的模型',
    cm_empty_thinking: '当前模型暂不支持调整思考级别',
    cm_current_tag: '当前',
    cm_unavailable_tag: '暂不可用',
    // Theme options
    cm_theme_system: '跟随系统',
    cm_theme_system_desc: '随系统外观自动切换',
    cm_theme_light: '浅色',
    cm_theme_light_desc: '浅色界面',
    cm_theme_dark: '深色',
    cm_theme_dark_desc: '深色界面',
    // Thinking level labels
    cm_thinking_off: '关闭',
    cm_thinking_minimal: '极简',
    cm_thinking_low: '低',
    cm_thinking_medium: '中',
    cm_thinking_high: '高',
    cm_thinking_xhigh: '极高',
    cm_thinking_max: '最高',
    cm_thinking_on: '开启',
    // Find missing sessions (Archived / Sessions management)
    missing_sessions_scan_btn: '找回丢失会话',
    missing_sessions_scanning: '正在扫描…',
    missing_sessions_recovered_one: '已找回 1 条会话（共扫描 {scanned} 个文件）。',
    missing_sessions_recovered_many: '已找回 {recovered} 条会话（共扫描 {scanned} 个文件）。',
    missing_sessions_recovered_split: '已找回 {recovered} 条会话（活跃 {active} 条、归档 {archived} 条，共扫描 {scanned} 个文件）。',
    missing_sessions_none_found: '未发现丢失会话（共扫描 {scanned} 个文件）。',
    missing_sessions_skipped_suffix: '已跳过 {skipped} 个空文件或异常文件。',
    missing_sessions_scan_failed: '扫描丢失会话失败：{reason}',
    missing_sessions_dismiss_aria: '关闭扫描结果提示',
    // Cross-session full-text search
    cm_group_message_matches: '消息正文匹配',
    cm_filter_archive_aria: '按归档状态筛选',
    cm_filter_workspace_aria: '按工作区筛选',
    cm_filter_active: '活跃',
    cm_filter_all: '含归档',
    cm_filter_archived: '仅归档',
    cm_filter_all_workspaces: '全部工作区',
    cm_filter_current_workspace: '当前：{name}',
    cm_role_title: '标题',
    cm_role_user: '用户',
    cm_role_assistant: '助手',
    cm_role_tool: '工具',
    cm_role_summary: '摘要',
    cm_role_thinking: '思考',
    cm_role_tool_use: '工具调用',
    cm_role_subagent: '子代理',
    cm_badge_archived: '已归档',
    cm_matches_count: '{count} 处',
    cm_searching_messages: '正在搜索消息正文…',
    cm_search_error: '搜索消息正文失败',
    cm_search_retry: '重试',
    cm_search_has_more: '已显示最近 {count} 条匹配会话，可输入更精确关键词缩小范围',
    cm_search_budget_partial: '已达单次搜索耗时上限，可输入更精确关键词缩小范围',
    cm_search_load_more: '加载更多结果',
    cm_search_min_hint: '继续输入即可搜索跨会话消息正文',
    cm_search_index_building: '正在建立索引（{indexed}/{total}）…',
    cm_search_index_degraded: '扫描模式',
    cm_filter_scope_aria: '扩展搜索范围',
    cm_scope_thinking: '含思考',
    cm_scope_tool_use: '含工具调用',
    cm_scope_subagent: '含子代理',
    cm_filter_device_aria: '按电脑筛选',
    cm_filter_device_all: '全部电脑',
    cm_filter_device_local: '仅本机',
    cm_remote_degraded_summary: '{count} 台远程电脑未返回搜索结果',
    cm_remote_reason_offline: '已离线',
    cm_remote_reason_timeout: '超时',
    cm_remote_reason_unsupported: '需升级版本',
    cm_remote_reason_error: '暂不可用',
  },
} as const

export type CommandMenuExtKey = keyof typeof COMMAND_MENU_EXT_COPY.en

function activeLang(): Lang {
  if (typeof window === 'undefined') return 'en'
  return (window as { currentLang?: string }).currentLang === 'zh' ? 'zh' : 'en'
}

export function commandMenuExtText(
  key: CommandMenuExtKey,
  vars?: Record<string, string | number>,
  langOverride?: Lang,
): string {
  const lang = langOverride ?? activeLang()
  let text: string = COMMAND_MENU_EXT_COPY[lang]?.[key] ?? COMMAND_MENU_EXT_COPY.en[key] ?? key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

export function useCommandMenuExtText(): (key: CommandMenuExtKey, vars?: Record<string, string | number>) => string {
  const lang = useLang()
  return useCallback((key, vars) => commandMenuExtText(key, vars, lang), [lang])
}
