import { I18N, t } from './index'

export const PRIVACY_MODE_MESSAGES: Record<string, [string, string]> = {
  privacy_mode_title: ['Privacy mode', '隐私演示模式'],
  privacy_mode_menu_label: ['Privacy mode', '隐私演示'],
  privacy_mode_desc: [
    'Mask your display name, email, account ID, and avatar across the interface for screen recording or screenshots without changing your real account.',
    '开启后自动遮蔽界面中的昵称、邮箱、账号标识与头像，便于录屏演示与截图排错，不影响真实登录态。',
  ],
  privacy_mode_on: ['On', '已开启'],
  privacy_mode_off: ['Off', '已关闭'],
  privacy_mode_active_banner: [
    'Privacy mode is on — personal identity details are masked for display only.',
    '隐私演示模式已开启，个人身份信息仅作界面遮蔽展示。',
  ],
  privacy_mode_turn_off: ['Turn off', '关闭'],
  privacy_mode_demo_name: ['Demo User', '演示用户'],
  privacy_mode_demo_account: ['Demo account', '演示账号'],
  privacy_mode_masked_avatar_label: ['Privacy avatar', '隐私头像'],
  privacy_mode_toast_on: ['Privacy mode enabled', '已开启隐私演示模式'],
  privacy_mode_toast_off: ['Privacy mode disabled', '已关闭隐私演示模式'],
  privacy_mode_search_keywords: [
    'privacy demo mode hide name email phone account avatar screen recording mask',
    '隐私演示模式 隐藏 昵称 邮箱 手机号 账号 头像 脱敏 遮蔽 录屏 截图',
  ],
}

for (const [key, [en, zh]] of Object.entries(PRIVACY_MODE_MESSAGES)) {
  I18N.en[key] = en
  I18N.zh[key] = zh
}

export function privacyText(key: keyof typeof PRIVACY_MODE_MESSAGES, translate: (k: string) => string = t): string {
  return translate(key)
}
