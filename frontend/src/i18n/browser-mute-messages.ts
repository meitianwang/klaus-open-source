export type BrowserMuteLocale = 'en' | 'zh'

export type BrowserMuteCopyKey =
  | 'mute_tab_menu'
  | 'unmute_tab_menu'
  | 'mute_tab_aria'
  | 'unmute_tab_aria'
  | 'tab_audio_playing'
  | 'tab_audio_muted'

const BROWSER_MUTE_COPY: Record<BrowserMuteLocale, Record<BrowserMuteCopyKey, string>> = {
  en: {
    mute_tab_menu: 'Mute tab',
    unmute_tab_menu: 'Unmute tab',
    mute_tab_aria: 'Mute tab: {title}',
    unmute_tab_aria: 'Unmute tab: {title}',
    tab_audio_playing: 'Playing audio',
    tab_audio_muted: 'Muted',
  },
  zh: {
    mute_tab_menu: '静音标签页',
    unmute_tab_menu: '取消静音标签页',
    mute_tab_aria: '静音标签页：{title}',
    unmute_tab_aria: '取消静音标签页：{title}',
    tab_audio_playing: '正在播放音频',
    tab_audio_muted: '已静音',
  },
}

export function resolveBrowserMuteLocale(explicit?: string | null): BrowserMuteLocale {
  const raw = explicit ?? (typeof window !== 'undefined' ? (window as { currentLang?: string }).currentLang : 'en')
  return String(raw || '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function browserMuteText(
  key: BrowserMuteCopyKey,
  params?: Record<string, string | number>,
  explicitLocale?: string | null,
): string {
  const locale = resolveBrowserMuteLocale(explicitLocale)
  const template = BROWSER_MUTE_COPY[locale][key] ?? BROWSER_MUTE_COPY.en[key] ?? key
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, token: string) =>
    Object.prototype.hasOwnProperty.call(params, token) ? String(params[token]) : `{${token}}`,
  )
}
