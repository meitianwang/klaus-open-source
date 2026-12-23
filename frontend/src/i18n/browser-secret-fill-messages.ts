import { useLang, type Lang } from './index'

export const BROWSER_SECRET_FILL_COPY = {
  en: {
    secret_fill_title: 'Secure webpage input',
    secret_fill_badge: 'Protected input',
    secret_fill_verify_site: 'Verify the target website before entering sensitive information.',
    secret_fill_target_site_label: 'Target website',
    secret_fill_target_url_label: 'Page URL',
    secret_fill_field_label_prefix: 'Target field',
    secret_fill_input_placeholder: 'Enter sensitive value',
    secret_fill_show_value: 'Show entered value',
    secret_fill_hide_value: 'Hide entered value',
    secret_fill_privacy_note: 'Entered directly into the built-in browser field. Never shared with the model or saved to chat history or logs.',
    secret_fill_auto_submit_note: 'Presses Enter automatically after filling this field.',
    secret_fill_confirm: 'Fill securely',
    secret_fill_submitting: 'Filling…',
    secret_fill_cancel: 'Cancel',
    secret_fill_close: 'Close',
    secret_fill_kind_password: 'Password',
    secret_fill_kind_otp: '2FA / OTP',
    secret_fill_kind_pin: 'PIN',
    secret_fill_kind_api_key: 'API key',
    secret_fill_kind_secret: 'Sensitive',
    secret_fill_error_empty: 'Enter a value before confirming.',
    secret_fill_error_origin_changed: 'Blocked for safety: the webpage navigated to a different origin before filling. Nothing was entered.',
    secret_fill_error_expired: 'This secure input request expired or was already completed.',
    secret_fill_error_invalid_target: 'The target input field is no longer available on this webpage.',
    secret_fill_error_failed: 'Unable to fill the target webpage field right now.',
    secret_fill_queue_more: '+{count} more waiting',
  },
  zh: {
    secret_fill_title: '安全填写网页内容',
    secret_fill_badge: '受保护输入',
    secret_fill_verify_site: '请先核对目标站点域名，确认无误后再输入敏感信息。',
    secret_fill_target_site_label: '目标站点',
    secret_fill_target_url_label: '页面地址',
    secret_fill_field_label_prefix: '目标输入框',
    secret_fill_input_placeholder: '请输入敏感内容',
    secret_fill_show_value: '显示已输入内容',
    secret_fill_hide_value: '隐藏已输入内容',
    secret_fill_privacy_note: '你输入的内容将直接填入内置浏览器输入框，不会发给模型，也不会保存到会话记录或日志。',
    secret_fill_auto_submit_note: '填入后将自动按回车提交该输入框。',
    secret_fill_confirm: '确认安全填入',
    secret_fill_submitting: '正在填入…',
    secret_fill_cancel: '取消',
    secret_fill_close: '关闭',
    secret_fill_kind_password: '密码',
    secret_fill_kind_otp: '二步验证码',
    secret_fill_kind_pin: 'PIN 码',
    secret_fill_kind_api_key: '临时 API Key',
    secret_fill_kind_secret: '敏感信息',
    secret_fill_error_empty: '请先输入内容再确认填入。',
    secret_fill_error_origin_changed: '已拦截安全填写：等待输入期间网页发生了跨源跳转，未写入任何内容。',
    secret_fill_error_expired: '该安全填写请求已过期或已完成，请重新发起。',
    secret_fill_error_invalid_target: '目标输入框已失效或不在当前页面中，未写入任何内容。',
    secret_fill_error_failed: '暂时无法填入目标输入框，请检查页面状态后重试。',
    secret_fill_queue_more: '另有 {count} 项等待填写',
  },
} as const

export type BrowserSecretFillCopyKey = keyof typeof BROWSER_SECRET_FILL_COPY.en

export function browserSecretFillText(
  lang: Lang,
  key: BrowserSecretFillCopyKey,
  vars?: Record<string, string | number>,
): string {
  const table = lang === 'zh' ? BROWSER_SECRET_FILL_COPY.zh : BROWSER_SECRET_FILL_COPY.en
  let text: string = table[key] ?? BROWSER_SECRET_FILL_COPY.en[key] ?? key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replace(new RegExp(`\\{${name}\\}`, 'g'), String(value))
    }
  }
  return text
}

export function useBrowserSecretFillText(): (
  key: BrowserSecretFillCopyKey,
  vars?: Record<string, string | number>,
) => string {
  const lang = useLang()
  return (key, vars) => browserSecretFillText(lang, key, vars)
}
