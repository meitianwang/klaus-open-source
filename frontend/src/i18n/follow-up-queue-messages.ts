import { I18N } from './messages'

export const followUpQueueExtEn = {
  follow_up_wakeup_subtask_done: 'Subtask "{title}" completed · waiting for current turn to finish',
  follow_up_wakeup_subtask_failed: 'Subtask "{title}" error report · waiting for current turn to finish',
  follow_up_wakeup_subtask_needs_you: 'Subtask "{title}" needs confirmation · waiting for current turn to finish',
  follow_up_wakeup_subtask_usage_limit: 'Subtask "{title}" rate-limit update · waiting for current turn to finish',
  follow_up_wakeup_subtask_batch: '{count} subtask updates received · waiting for current turn to finish',
  follow_up_wakeup_scheduled_done: 'Scheduled task "{title}" report · waiting for current turn to finish',
  follow_up_wakeup_scheduled_failed: 'Scheduled task "{title}" error report · waiting for current turn to finish',
  follow_up_wakeup_followup_check: 'Follow-up check "{title}" report · waiting for current turn to finish',
  follow_up_wakeup_generic: 'Background task report · waiting for current turn to finish',
  follow_up_delegation_prefix: 'From another chat: {text}',
  submit_tooltip_resume_queue: 'Resume queued messages',
  submit_tooltip_resuming_queue: 'Resuming queued messages…',
} as const

export const followUpQueueExtZh = {
  follow_up_wakeup_subtask_done: '收到子任务「{title}」完成汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_subtask_failed: '收到子任务「{title}」异常汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_subtask_needs_you: '收到子任务「{title}」待确认汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_subtask_usage_limit: '收到子任务「{title}」限流挂起汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_subtask_batch: '收到 {count} 个子任务状态汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_scheduled_done: '收到定时任务「{title}」运行汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_scheduled_failed: '收到定时任务「{title}」异常汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_followup_check: '收到预约复查「{title}」结果汇报 · 等待当前回合结束后处理',
  follow_up_wakeup_generic: '收到后台任务汇报 · 等待当前回合结束后处理',
  follow_up_delegation_prefix: '来自其他对话：{text}',
  submit_tooltip_resume_queue: '恢复排队任务',
  submit_tooltip_resuming_queue: '正在恢复排队任务…',
} as const

export type FollowUpQueueExtKey = keyof typeof followUpQueueExtEn

let registered = false

export function registerFollowUpQueueMessages(): void {
  if (registered) return
  Object.assign(I18N.en, followUpQueueExtEn)
  Object.assign(I18N.zh, followUpQueueExtZh)
  registered = true
}

export function followUpExtText(key: FollowUpQueueExtKey): string {
  registerFollowUpQueueMessages()
  const win = typeof window !== 'undefined' ? (window as { currentLang?: string; tt?: (k: string) => string }) : undefined
  const isZh = win?.currentLang === 'zh'
  const translated = typeof win?.tt === 'function' ? win.tt(key) : ''
  if (translated && translated !== key) return translated
  return isZh ? followUpQueueExtZh[key] : followUpQueueExtEn[key]
}

registerFollowUpQueueMessages()
