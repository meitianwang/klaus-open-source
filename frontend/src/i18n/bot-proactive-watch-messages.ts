import { I18N } from './messages'

export const botProactiveWatchEn = {
  bots_watch_title: 'Proactive Watch',
  bots_watch_info_auto_title: 'Zero-config autonomous sensing',
  bots_watch_info_auto_body:
    'Automatically infers what matters from your projects, repositories, memory, recent chats, and tracked items. Runs silently 1–2× daily and wakes you only on new signals. Capped at 2 action items and 1 good-news update per day; auto-pauses after 3 consecutive failures.',
  bots_watch_info_safety_title: 'Read-only privacy boundary',
  bots_watch_info_safety_body:
    'Runs in an isolated read-only sandbox: never sends replies, edits repositories, or writes MEMORY.md. Email and private connectors stay off unless explicitly enabled under More settings. Mute unwanted pushes for 30 days anytime.',
  bots_watch_off_desc: 'Silently checks project and external updates in read-only mode; notifies only when something new matters.',
  bots_watch_on_desc_daily: 'Checks silently once daily · notifies only when something new matters',
  bots_watch_on_desc_twice: 'Checks silently twice daily · notifies only when something new matters',
  bots_watch_running: 'Scanning silently…',
  bots_watch_last_run_outcome: 'Last scan {time} · {outcome}',
  bots_watch_last_run_delivered: 'Last scan {time} · {count} updates',
  bots_watch_next_slot: 'Next {time}',
  bots_watch_run_now: 'Scan now',
  bots_watch_stop: 'Stop',
  bots_watch_more_settings: 'More settings',
  bots_watch_collapse: 'Collapse',
  bots_watch_summary_cadence: 'Schedule',
  bots_watch_cadence_daily_short: 'Daily',
  bots_watch_cadence_twice_short: '2× / day',
  bots_watch_cadence_daily_time: '09:30',
  bots_watch_cadence_twice_time: '09:30 · 18:30',
  bots_watch_sources_heading: 'Read-only sources',
  bots_watch_source_public_web: 'Public web',
  bots_watch_source_github: 'GitHub repositories',
  bots_watch_source_email: 'Email',
  bots_watch_source_opt_in_hint: 'Opt-in',
  bots_watch_source_private_heading: 'Private connectors',
  bots_watch_source_private_hint: 'Off by default',
  bots_watch_source_private_empty: 'No private connectors enabled on this Bot.',
  bots_watch_extras_heading: 'Muted & extra keywords',
  bots_watch_extras_optional: 'Optional',
  bots_watch_extras_muted_count: '{count} muted',
  bots_watch_extras_custom_count: '{count} extra',
  bots_watch_extras_hint: 'Focus evolves automatically from your projects, memory, and recent chats. Only add extra keywords or restore muted items here when needed.',
  bots_watch_mutes_heading: 'Muted (30 days)',
  bots_watch_unmute: 'Restore',
  bots_watch_custom_add_placeholder: 'Add an extra keyword to watch…',
  bots_watch_custom_add_aria: 'Add extra watch keyword',
  bots_watch_custom_remove_aria: 'Remove extra keyword: {title}',
  bots_watch_outcome_quiet: 'No new signals',
  bots_watch_outcome_delivered: 'Delivered',
  bots_watch_outcome_failed: 'Failed',
  bots_watch_outcome_stopped: 'Stopped',
  bots_watch_outcome_budget: 'Daily cap reached',
  bots_watch_daily_budget: 'Today {action}/{maxAction} action · {good}/{maxGood} good news',
  bots_watch_auto_disabled: 'Auto-disabled after 3 consecutive failures. Review settings to re-enable.',
} as const

export const botProactiveWatchZh = {
  bots_watch_title: '主动雷达',
  bots_watch_info_auto_title: '零配置自动感知',
  bots_watch_info_auto_body:
    '开启后自动结合你的项目仓库、记忆、近期会话与跟踪事项判断关注重点，每天静默巡检 1–2 次，无新变化不打扰；每日上限 2 条待跟进、1 条正面动态；连续失败 3 次自动停用。',
  bots_watch_info_safety_title: '只读隐私边界',
  bots_watch_info_safety_body:
    '全程在独立只读沙盒中运行，绝不自动回复、修改仓库或写入 MEMORY.md；邮箱与私域连接器默认关闭，需在「更多设置」里手动开启。收到不感兴趣的推送时可直接静音 30 天。',
  bots_watch_off_desc: '开启后自动静默巡检项目与外部动态，有值得关注的变化再提醒。',
  bots_watch_on_desc_daily: '每天自动静默巡检 · 有值得关注的变化再提醒',
  bots_watch_on_desc_twice: '每天 2 次自动静默巡检 · 有值得关注的变化再提醒',
  bots_watch_running: '正在静默巡检…',
  bots_watch_last_run_outcome: '上次巡检 {time} · {outcome}',
  bots_watch_last_run_delivered: '上次巡检 {time} · {count} 条动态',
  bots_watch_next_slot: '下次 {time}',
  bots_watch_run_now: '立即巡检',
  bots_watch_stop: '停止',
  bots_watch_more_settings: '更多设置',
  bots_watch_collapse: '收起',
  bots_watch_summary_cadence: '巡检频率',
  bots_watch_cadence_daily_short: '每天 1 次',
  bots_watch_cadence_twice_short: '每天 2 次',
  bots_watch_cadence_daily_time: '09:30',
  bots_watch_cadence_twice_time: '09:30 · 18:30',
  bots_watch_sources_heading: '只读来源',
  bots_watch_source_public_web: '公开网页',
  bots_watch_source_github: 'GitHub 仓库',
  bots_watch_source_email: '邮箱',
  bots_watch_source_opt_in_hint: '单独开启',
  bots_watch_source_private_heading: '私域连接器',
  bots_watch_source_private_hint: '默认关闭',
  bots_watch_source_private_empty: '当前 Bot 未启用私域连接器',
  bots_watch_extras_heading: '已静音 / 手动补充',
  bots_watch_extras_optional: '可选',
  bots_watch_extras_muted_count: '{count} 项静音',
  bots_watch_extras_custom_count: '{count} 项补充',
  bots_watch_extras_hint: '平时无需手动维护，Bot 会根据项目、记忆与近期会话自动演化关注范围；仅需屏蔽某类推送或补充额外关键词时在此调整。',
  bots_watch_mutes_heading: '已静音（30 天）',
  bots_watch_unmute: '恢复',
  bots_watch_custom_add_placeholder: '补充额外关注的关键词…',
  bots_watch_custom_add_aria: '补充额外关注的关键词',
  bots_watch_custom_remove_aria: '移除补充关键词：{title}',
  bots_watch_outcome_quiet: '无新增',
  bots_watch_outcome_delivered: '已推送',
  bots_watch_outcome_failed: '失败',
  bots_watch_outcome_stopped: '已停止',
  bots_watch_outcome_budget: '已达今日上限',
  bots_watch_daily_budget: '今日 {action}/{maxAction} 待跟进 · {good}/{maxGood} 正面动态',
  bots_watch_auto_disabled: '连续失败 3 次已自动停用，核对后可重新开启。',
} as const

let registered = false

export function registerBotProactiveWatchMessages(): void {
  if (registered) return
  Object.assign(I18N.en, botProactiveWatchEn)
  Object.assign(I18N.zh, botProactiveWatchZh)
  registered = true
}

registerBotProactiveWatchMessages()
