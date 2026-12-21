import { useLang, type Lang } from './index'

export const BROWSER_COOKIES_COPY = {
  en: {
    site_cookies_title: 'Site cookies',
    site_cookies_desc: 'Inspect and delete cookies stored per website in the built-in browser.',
    site_cookies_modal_subtitle: 'Built-in browser partition only. Raw cookie values are never shown.',
    site_cookies_toolbar_aria: 'Site cookies',
    site_cookies_privacy_note: 'Manages cookies stored in the built-in browser partition only. Sensitive cookie values are hidden.',
    site_cookies_scope_current: 'This site',
    site_cookies_scope_all: 'All sites',
    site_cookies_search_placeholder: 'Search sites or cookie names',
    site_cookies_refresh: 'Refresh',
    site_cookies_summary: '{sites} sites · {cookies} cookies',
    site_cookies_count_one: '1 cookie',
    site_cookies_count_many: '{count} cookies',
    site_cookies_session_count: '{count} session',
    site_cookies_persistent_count: '{count} persistent',
    site_cookies_secure_count: '{count} Secure',
    site_cookies_clear_site: 'Clear site',
    site_cookies_clearing_site: 'Clearing…',
    site_cookies_delete_one: 'Delete',
    site_cookies_cleared_toast: 'Cleared {count} cookies for {site}',
    site_cookies_deleted_one_toast: 'Deleted cookie "{name}" from {site}',
    site_cookies_empty_all: 'No cookies are stored in the built-in browser.',
    site_cookies_empty_current: 'No cookies stored for {host}.',
    site_cookies_empty_search: 'No sites or cookies match your search.',
    site_cookies_load_failed: 'Unable to load built-in browser cookies.',
    site_cookies_delete_failed: 'Unable to delete cookies right now.',
    site_cookies_col_name: 'Name',
    site_cookies_col_scope: 'Domain & path',
    site_cookies_col_expires: 'Expires',
    site_cookies_col_flags: 'Attributes',
    site_cookies_session_badge: 'Session',
    site_cookies_host_only: 'HostOnly',
    site_cookies_subdomains: 'Subdomains',
    site_cookies_close: 'Done',
    site_cookies_back: 'Back',
    site_cookies_manage: 'Manage',
    site_cookies_retry: 'Retry',
    site_cookies_loading: 'Loading cookies…',
  },
  zh: {
    site_cookies_title: '站点 Cookie',
    site_cookies_desc: '按站点查看和删除内置浏览器中保存的 Cookie。',
    site_cookies_modal_subtitle: '仅操作内置浏览器独立分区，不展示敏感 Cookie 明文值。',
    site_cookies_toolbar_aria: '站点 Cookie',
    site_cookies_privacy_note: '仅管理内置浏览器独立分区中的 Cookie；敏感 Cookie 值已隐藏，不会影响外部浏览器或应用账号。',
    site_cookies_scope_current: '当前站点',
    site_cookies_scope_all: '全部站点',
    site_cookies_search_placeholder: '搜索站点域名或 Cookie 名称',
    site_cookies_refresh: '刷新',
    site_cookies_summary: '{sites} 个站点 · {cookies} 个 Cookie',
    site_cookies_count_one: '1 个 Cookie',
    site_cookies_count_many: '{count} 个 Cookie',
    site_cookies_session_count: '{count} 个会话期',
    site_cookies_persistent_count: '{count} 个持久',
    site_cookies_secure_count: '{count} 个 Secure',
    site_cookies_clear_site: '清除该站点',
    site_cookies_clearing_site: '清除中…',
    site_cookies_delete_one: '删除',
    site_cookies_cleared_toast: '已清除 {site} 的 {count} 个 Cookie',
    site_cookies_deleted_one_toast: '已删除 {site} 的 Cookie「{name}」',
    site_cookies_empty_all: '内置浏览器当前没有保存任何 Cookie。',
    site_cookies_empty_current: '当前站点 {host} 没有保存任何 Cookie。',
    site_cookies_empty_search: '没有匹配的站点或 Cookie。',
    site_cookies_load_failed: '无法读取内置浏览器 Cookie。',
    site_cookies_delete_failed: '删除 Cookie 失败，请稍后重试。',
    site_cookies_col_name: '名称',
    site_cookies_col_scope: '域名与路径',
    site_cookies_col_expires: '过期时间',
    site_cookies_col_flags: '属性',
    site_cookies_session_badge: '会话期',
    site_cookies_host_only: '仅当前主机',
    site_cookies_subdomains: '含子域名',
    site_cookies_close: '完成',
    site_cookies_back: '返回',
    site_cookies_manage: '管理',
    site_cookies_retry: '重试',
    site_cookies_loading: '正在加载 Cookie…',
  },
} as const

export type BrowserCookiesCopyKey = keyof typeof BROWSER_COOKIES_COPY.en

function activeWindowLang(): Lang {
  if (typeof window === 'undefined') return 'en'
  return (window as unknown as { currentLang?: string }).currentLang === 'zh' ? 'zh' : 'en'
}

export function browserCookiesText(
  key: BrowserCookiesCopyKey,
  vars?: Record<string, string | number>,
  lang?: Lang,
): string {
  const resolvedLang = lang ?? activeWindowLang()
  const table = BROWSER_COOKIES_COPY[resolvedLang] ?? BROWSER_COOKIES_COPY.en
  let text: string = table[key] ?? BROWSER_COOKIES_COPY.en[key] ?? key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

export function useBrowserCookiesText() {
  const lang = useLang()
  return (key: BrowserCookiesCopyKey, vars?: Record<string, string | number>) =>
    browserCookiesText(key, vars, lang)
}
