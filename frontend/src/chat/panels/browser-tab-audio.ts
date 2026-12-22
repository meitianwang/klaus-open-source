import { browserMuteText } from '../../i18n/browser-mute-messages'

export { browserMuteText, resolveBrowserMuteLocale, type BrowserMuteCopyKey, type BrowserMuteLocale } from '../../i18n/browser-mute-messages'

// Phosphor Regular speaker-high and speaker-x glyphs kept in the panel-tabs chunk
// so the main icon library and desktop entry chunk stay unchanged.
export const BROWSER_TAB_SPEAKER_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M155.51,24.81a8,8,0,0,0-8.42.88L77.25,80H32A16,16,0,0,0,16,96v64a16,16,0,0,0,16,16H77.25l69.84,54.31A8,8,0,0,0,160,224V32A8,8,0,0,0,155.51,24.81ZM32,96H72v64H32ZM144,207.64,88,164.09V91.91l56-43.55Zm54-106.08a40,40,0,0,1,0,52.88,8,8,0,0,1-12-10.58,24,24,0,0,0,0-31.72,8,8,0,0,1,12-10.58ZM248,128a79.9,79.9,0,0,1-20.37,53.34,8,8,0,0,1-11.92-10.67,64,64,0,0,0,0-85.33,8,8,0,1,1,11.92-10.67A79.83,79.83,0,0,1,248,128Z"/></svg>'

export const BROWSER_TAB_MUTED_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M155.51,24.81a8,8,0,0,0-8.42.88L77.25,80H32A16,16,0,0,0,16,96v64a16,16,0,0,0,16,16H77.25l69.84,54.31A8,8,0,0,0,160,224V32A8,8,0,0,0,155.51,24.81ZM32,96H72v64H32ZM144,207.64,88,164.09V91.91l56-43.55Zm101.66-61.3a8,8,0,0,1-11.32,11.32L216,139.31l-18.34,18.35a8,8,0,0,1-11.32-11.32L204.69,128l-18.35-18.34a8,8,0,0,1,11.32-11.32L216,116.69l18.34-18.35a8,8,0,0,1,11.32,11.32L227.31,128Z"/></svg>'

export interface BrowserTabAudioView {
  kind: string
  pending?: boolean
  muted?: boolean
  audible?: boolean
  title: string
}

export function browserTabAudioIcon(muted: boolean): string {
  return muted ? BROWSER_TAB_MUTED_ICON : BROWSER_TAB_SPEAKER_ICON
}

export function hasBrowserTabAudioControl(view: BrowserTabAudioView): boolean {
  return view.kind === 'browser' && !view.pending && (Boolean(view.muted) || Boolean(view.audible))
}

export function browserTabAudioAriaLabel(view: BrowserTabAudioView, explicitLocale?: string | null): string {
  return browserMuteText(view.muted ? 'unmute_tab_aria' : 'mute_tab_aria', { title: view.title }, explicitLocale)
}

export function browserTabMuteMenuLabel(muted: boolean, explicitLocale?: string | null): string {
  return browserMuteText(muted ? 'unmute_tab_menu' : 'mute_tab_menu', undefined, explicitLocale)
}
