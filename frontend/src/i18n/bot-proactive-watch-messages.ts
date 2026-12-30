import { I18N } from './messages'

export const botProactiveWatchEn = {
  bots_watch_title: 'Proactive Watch',
  bots_watch_info:
    'Independently checks public web mentions and configured read-only GitHub repositories (off by default, 1-2x/day). Cheap probes run first so quiet scans never wake the Bot. Strictly read-only: never sends replies, edits repos, or writes MEMORY.md.',
  bots_watch_cadence_daily: 'Daily (09:30)',
  bots_watch_cadence_twice: 'Twice daily (09:30 / 18:30)',
  bots_watch_suggest_btn: 'Suggest topics from memory & projects',
  bots_watch_suggesting: 'Extracting topics…',
  bots_watch_confirm_banner: 'Review and confirm 3-5 watch topics before scheduled scans start.',
  bots_watch_confirm_btn: 'Confirm & enable watch',
  bots_watch_confirmed_badge: 'Active',
  bots_watch_pending_badge: 'Needs confirmation',
  bots_watch_topics_heading: 'Watch Topics',
  bots_watch_topics_empty: 'No watch topics yet. Extract candidates from memory and active projects.',
  bots_watch_topic_add_placeholder: 'Add custom topic or query…',
  bots_watch_topic_add_btn: 'Add',
  bots_watch_topic_mute: 'Mute 30d',
  bots_watch_topic_remove_aria: 'Remove watch topic: {title}',
  bots_watch_topic_toggle_aria: 'Toggle watch topic: {title}',
  bots_watch_sources_heading: 'Read-only Sources',
  bots_watch_source_public_web: 'Public web & media mentions',
  bots_watch_source_github: 'GitHub repositories (read-only)',
  bots_watch_source_email: 'Email inbox (read-only · separate opt-in)',
  bots_watch_source_private_heading: 'Private connectors (read-only · separate opt-in)',
  bots_watch_source_private_empty: 'No private connectors enabled on this Bot.',
  bots_watch_run_now: 'Scan now',
  bots_watch_stop: 'Stop',
  bots_watch_running: 'Scanning…',
  bots_watch_last_run: 'Last scan: {time}',
  bots_watch_next_slot: 'Next: {time}',
  bots_watch_outcome_quiet: 'Quiet (no new signals)',
  bots_watch_outcome_delivered: 'Delivered findings',
  bots_watch_outcome_failed: 'Last scan failed',
  bots_watch_outcome_stopped: 'Stopped',
  bots_watch_outcome_budget: 'Daily cap reached',
  bots_watch_daily_budget: 'Today: {action}/{maxAction} action · {good}/{maxGood} good news',
  bots_watch_auto_disabled: 'Auto-disabled after 3 consecutive failures. Review settings to re-enable.',
  bots_watch_mutes_heading: 'Muted (30-day cooldown)',
  bots_watch_unmute: 'Unmute',
  bots_watch_safety_note: 'Read-only · Drafts are never sent automatically · Max 1 good news + 2 action items/day.',
} as const

export const botProactiveWatchZh = {
  bots_watch_title: '主动雷达',
  bots_watch_info:
    '独立轻量只读巡检外部动态与 GitHub 仓库（默认关闭，每天 1–2 次）。先执行便宜探测，无新条目时 0 次唤醒主 Bot。物理只读隔离：绝不自动发消息、不改仓库、不直写 MEMORY.md。',
  bots_watch_cadence_daily: '每天 1 次（09:30）',
  bots_watch_cadence_twice: '每天 2 次（09:30 / 18:30）',
  bots_watch_suggest_btn: '从记忆与项目提炼主题',
  bots_watch_suggesting: '正在提炼主题…',
  bots_watch_confirm_banner: '请先核对并确认 3–5 条关注主题（绑定仓库/域名指纹），确认后定时巡检才生效。',
  bots_watch_confirm_btn: '确认并启用雷达',
  bots_watch_confirmed_badge: '已生效',
  bots_watch_pending_badge: '待确认',
  bots_watch_topics_heading: '关注主题与防误报指纹',
  bots_watch_topics_empty: '暂无关注主题，可从 MEMORY.md 与当前项目一键提炼。',
  bots_watch_topic_add_placeholder: '补充自定义关注关键词…',
  bots_watch_topic_add_btn: '添加',
  bots_watch_topic_mute: '静音 30 天',
  bots_watch_topic_remove_aria: '移除关注主题：{title}',
  bots_watch_topic_toggle_aria: '切换关注主题：{title}',
  bots_watch_sources_heading: '只读数据源授权',
  bots_watch_source_public_web: '公开网页与媒体报道',
  bots_watch_source_github: 'GitHub 仓库只读（Issue / PR）',
  bots_watch_source_email: '邮箱只读（需单独勾选授权）',
  bots_watch_source_private_heading: '私域连接器只读（默认关闭，需单独勾选）',
  bots_watch_source_private_empty: '当前 Bot 未启用私域连接器。',
  bots_watch_run_now: '立即扫描',
  bots_watch_stop: '停止',
  bots_watch_running: '扫描中…',
  bots_watch_last_run: '上次扫描：{time}',
  bots_watch_next_slot: '下次：{time}',
  bots_watch_outcome_quiet: '静默无新增',
  bots_watch_outcome_delivered: '已回流发现',
  bots_watch_outcome_failed: '上次失败',
  bots_watch_outcome_stopped: '已停止',
  bots_watch_outcome_budget: '已达今日推送上限',
  bots_watch_daily_budget: '今日已推：待跟进 {action}/{maxAction} · 好消息 {good}/{maxGood}',
  bots_watch_auto_disabled: '连续失败 3 次已自动停用，核对后可重新启用。',
  bots_watch_mutes_heading: '30 天静音列表',
  bots_watch_unmute: '取消静音',
  bots_watch_safety_note: '只读沙盒 · 草稿绝不自动发送 · 每日上限 1 条报喜 + 2 条待跟进。',
} as const

let registered = false

export function registerBotProactiveWatchMessages(): void {
  if (registered) return
  Object.assign(I18N.en, botProactiveWatchEn)
  Object.assign(I18N.zh, botProactiveWatchZh)
  registered = true
}

registerBotProactiveWatchMessages()
