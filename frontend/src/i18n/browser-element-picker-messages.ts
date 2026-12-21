export type BrowserElementPickerLocale = 'en' | 'zh'

export type BrowserElementPickerCopyKey =
  | 'element_picker_toolbar_aria'
  | 'element_picker_active_aria'
  | 'element_picker_page_banner'
  | 'element_picker_inserted_toast'
  | 'element_picker_stale_toast'

const BROWSER_ELEMENT_PICKER_COPY: Record<BrowserElementPickerLocale, Record<BrowserElementPickerCopyKey, string>> = {
  en: {
    element_picker_toolbar_aria: 'Pick page element',
    element_picker_active_aria: 'Cancel element picker (Esc)',
    element_picker_page_banner: 'Click an element to reference in chat · Esc to cancel',
    element_picker_inserted_toast: 'Added {label} to chat input',
    element_picker_stale_toast: 'Switch to an active editable chat to insert the picked element',
  },
  zh: {
    element_picker_toolbar_aria: '拾取页面元素',
    element_picker_active_aria: '退出元素拾取（Esc）',
    element_picker_page_banner: '点击页面元素引用到输入框 · 按 Esc 退出',
    element_picker_inserted_toast: '已引用 {label} 到聊天输入框',
    element_picker_stale_toast: '请切换到可编辑的当前会话后再拾取元素',
  },
}

export function resolveBrowserElementPickerLocale(explicit?: string | null): BrowserElementPickerLocale {
  const raw = explicit ?? (typeof window !== 'undefined' ? (window as { currentLang?: string }).currentLang : 'en')
  return String(raw || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function browserElementPickerText(
  key: BrowserElementPickerCopyKey,
  params?: Record<string, string | number>,
  explicitLocale?: string | null,
): string {
  const locale = resolveBrowserElementPickerLocale(explicitLocale)
  const template = BROWSER_ELEMENT_PICKER_COPY[locale][key] ?? BROWSER_ELEMENT_PICKER_COPY.en[key] ?? key
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, token: string) =>
    Object.prototype.hasOwnProperty.call(params, token) ? String(params[token]) : `{${token}}`,
  )
}
