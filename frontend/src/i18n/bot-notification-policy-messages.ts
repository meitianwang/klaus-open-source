import { I18N } from './index'

export const botNotificationPolicyEn: Record<string, string> = {
  bots_notify_policy_label: 'Notification routing',
  bots_notify_policy_urgent_only: 'Urgent only',
  bots_notify_policy_urgent_only_title: 'Urgent only (Recommended)',
  bots_notify_policy_urgent_only_desc:
    'Routine background progress and normal completions stay quiet on desktop. Only task failures, approval pauses, and items needing your decision are pushed to mobile and bound messaging channels.',
  bots_notify_policy_all: 'All activity',
  bots_notify_policy_all_title: 'All activity',
  bots_notify_policy_all_desc:
    'Routine background completions, items needing your decision, and task failures are all pushed to desktop notifications, mobile push, and bound messaging channels.',
  bots_notify_policy_desktop_only: 'Desktop only',
  bots_notify_policy_desktop_only_title: 'Desktop only',
  bots_notify_policy_desktop_only_desc:
    'All notifications for this Bot stay on desktop only and are never pushed to mobile or bound messaging channels.',
}

export const botNotificationPolicyZh: Record<string, string> = {
  bots_notify_policy_label: '提醒外推策略',
  bots_notify_policy_urgent_only: '仅异常外推',
  bots_notify_policy_urgent_only_title: '仅异常外推（推荐）',
  bots_notify_policy_urgent_only_desc:
    '日常后台进度与常规完成安静留在桌面端；仅当任务报错失败、暂停等待审批或出现待你拍板的事项时，才主动推送到手机与已绑定的消息渠道。',
  bots_notify_policy_all: '全部外推',
  bots_notify_policy_all_title: '全部外推',
  bots_notify_policy_all_desc:
    '常规后台完成汇报、待你处理的事项与任务报错，都会同步推送到桌面通知、手机推送与已绑定的消息渠道。',
  bots_notify_policy_desktop_only: '仅留桌面',
  bots_notify_policy_desktop_only_title: '仅留桌面',
  bots_notify_policy_desktop_only_desc:
    '该 Bot 的所有提醒仅在桌面端展示，不向手机或已绑定的飞书、钉钉、微信等外部消息渠道主动推送。',
}

let registered = false

export function ensureBotNotificationPolicyMessages(): void {
  if (registered) return
  registered = true
  Object.assign(I18N.en, botNotificationPolicyEn)
  Object.assign(I18N.zh, botNotificationPolicyZh)
}

ensureBotNotificationPolicyMessages()
