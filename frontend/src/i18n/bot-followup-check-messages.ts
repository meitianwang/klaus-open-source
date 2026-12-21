import { I18N } from './messages'

export const botFollowupCheckEn = {
  bots_followup_title: 'Follow-Up Checks',
  bots_followup_empty: 'No pending follow-up checks.',
  bots_followup_status_pending: 'Scheduled',
  bots_followup_status_running: 'Checking…',
  bots_followup_status_paused: 'Paused',
  bots_followup_next_label: 'Next: {time}',
  bots_followup_next_due: 'Next: due now',
  bots_followup_next_running: 'Checking now…',
  bots_followup_next_paused: 'On hold while paused',
  bots_followup_remaining: '{remaining} / {max} left',
  bots_followup_expires: 'Expires {time}',
  bots_followup_last_note: 'Last check: {summary}',
  bots_followup_cancel: 'Cancel',
  bots_followup_canceling: 'Canceling…',
  bots_followup_cancel_aria: 'Cancel follow-up check: {title}',
  bots_followup_tomorrow: 'Tomorrow {time}',
} as const

export const botFollowupCheckZh = {
  bots_followup_title: '预约复查',
  bots_followup_empty: '当前没有挂起中的预约复查。',
  bots_followup_status_pending: '等待复查',
  bots_followup_status_running: '正在复查',
  bots_followup_status_paused: '已暂停',
  bots_followup_next_label: '下次：{time}',
  bots_followup_next_due: '下次：即将执行',
  bots_followup_next_running: '正在执行复查…',
  bots_followup_next_paused: '暂停期间不触发',
  bots_followup_remaining: '剩余 {remaining} / {max} 次',
  bots_followup_expires: '截止 {time}',
  bots_followup_last_note: '上次复查：{summary}',
  bots_followup_cancel: '取消',
  bots_followup_canceling: '取消中…',
  bots_followup_cancel_aria: '取消预约复查：{title}',
  bots_followup_tomorrow: '明天 {time}',
} as const

let registered = false

export function registerBotFollowupCheckMessages(): void {
  if (registered) return
  Object.assign(I18N.en, botFollowupCheckEn)
  Object.assign(I18N.zh, botFollowupCheckZh)
  registered = true
}

registerBotFollowupCheckMessages()
