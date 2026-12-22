// Presentation-only Privacy / Demo Mode runtime state, persistence, cross-window
// synchronization, and sidebar account-menu controls.
// Lives under `chat/sidebar/` so Rollup keeps it in `sidebar-modules` rather than
// enlarging the main `desktop` chunk.
import { useSyncExternalStore } from 'react'
import {
  PRIVACY_MODE_KEY,
  PRIVACY_MODE_LOCAL_STORAGE_KEY,
  isPrivacyModeEnabled,
  maskAccountIdentifier,
  serializePrivacyMode,
} from '../../../../shared/privacy-mode'
import { privacyText } from '../../i18n/privacy-mode-messages'

const w = () => window as any

/** Crisp monochrome privacy avatar glyph (neutral user-shield silhouette). */
export const PRIVACY_AVATAR_SVG = '<svg class="privacy-avatar-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.6-2.9 8.4-7 10-4.1-1.6-7-5.4-7-10V6l7-3Z"/><circle cx="12" cy="10" r="2.2"/><path d="M8.6 15.8c.9-1.3 2.1-2 3.4-2s2.5.7 3.4 2"/></svg>'

export const PRIVACY_MENU_EYE_SLASH_SVG = '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M53.92,34.62A8,8,0,1,0,42.08,45.38L61.32,66.55C25,88.84,9.38,123.2,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208a127.11,127.11,0,0,0,52.07-10.83l22,24.21a8,8,0,1,0,11.84-10.76Zm47.33,75.84,41.67,45.85a32,32,0,0,1-41.67-45.85ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.16,133.16,0,0,1,25,128c4.69-8.79,19.66-33.39,47.35-49.38l18,19.75a48,48,0,0,0,63.66,70l14.73,16.2A112,112,0,0,1,128,192Zm6-95.43a8,8,0,0,1,3-15.72,48.16,48.16,0,0,1,38.77,42.64,8,8,0,0,1-7.22,8.71,6.39,6.39,0,0,1-.75,0,8,8,0,0,1-8-7.26A32.09,32.09,0,0,0,134,96.57Zm113.28,34.69c-.42.94-10.55,23.37-33.36,43.8a8,8,0,1,1-10.67-11.92A132.77,132.77,0,0,0,231.05,128a133.15,133.15,0,0,0-23.12-30.77C185.67,75.19,158.78,64,128,64a118.37,118.37,0,0,0-19.36,1.57A8,8,0,1,1,106,49.79,134,134,0,0,1,128,48c34.88,0,66.57,13.26,91.66,38.35,18.83,18.83,27.3,37.62,27.65,38.41A8,8,0,0,1,247.31,131.26Z"/></svg>'

export const PRIVACY_MENU_EYE_SVG = '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M247.31,124.76c-.35-.79-8.82-19.58-27.65-38.41C194.57,61.26,162.88,48,128,48S61.43,61.26,36.34,86.35C17.51,105.18,9,124,8.69,124.76a8,8,0,0,0,0,6.5c.35.79,8.82,19.57,27.65,38.4C61.43,194.74,93.12,208,128,208s66.57-13.26,91.66-38.34c18.83-18.83,27.3-37.61,27.65-38.4A8,8,0,0,0,247.31,124.76ZM128,192c-30.78,0-57.67-11.19-79.93-33.25A133.47,133.47,0,0,1,25,128,133.33,133.33,0,0,1,48.07,97.25C70.33,75.19,97.22,64,128,64s57.67,11.19,79.93,33.25A133.46,133.46,0,0,1,231.05,128C223.84,141.46,192.43,192,128,192Zm0-112a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z"/></svg>'

const listeners = new Set<() => void>()
let privacyEnabled = readMirror()
let saveRevision = 0
let bootstrapped = false
let unsubscribePreferences: (() => void) | null = null

function readMirror(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false
    return isPrivacyModeEnabled(window.localStorage.getItem(PRIVACY_MODE_LOCAL_STORAGE_KEY))
  } catch {
    return false
  }
}

function writeMirror(enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(PRIVACY_MODE_LOCAL_STORAGE_KEY, serializePrivacyMode(enabled))
  } catch {
    /* ignore storage quota or restricted storage */
  }
}

function kvBridge(): { get?: (key: string) => Promise<unknown>; set?: (key: string, value: string) => Promise<any> } | undefined {
  if (typeof window === 'undefined') return undefined
  return w().klaus?.settings?.kv ?? w().settingsApi?.kv
}

function notifyListeners(): void {
  for (const fn of listeners) {
    try { fn() } catch { /* listener errors must not break other subscribers */ }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('klaus:privacy-mode-change', { detail: { enabled: privacyEnabled } }))
  }
}

/** Apply presentation attributes and update the account menu toggle row in place. */
export function syncPrivacyModeDom(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (root) {
    if (privacyEnabled) root.dataset.privacyMode = 'on'
    else delete root.dataset.privacyMode
  }
  const menuBtn = document.getElementById('menu-privacy')
  if (menuBtn) {
    menuBtn.setAttribute('aria-checked', privacyEnabled ? 'true' : 'false')
    menuBtn.classList.toggle('is-privacy-active', privacyEnabled)
    const iconSlot = menuBtn.querySelector('[data-privacy-menu-icon]')
    if (iconSlot) iconSlot.innerHTML = privacyEnabled ? PRIVACY_MENU_EYE_SLASH_SVG : PRIVACY_MENU_EYE_SVG
    const labelSlot = menuBtn.querySelector('[data-privacy-menu-label]')
    if (labelSlot) labelSlot.textContent = privacyText('privacy_mode_menu_label')
    const stateSlot = menuBtn.querySelector('[data-privacy-menu-state]')
    if (stateSlot) stateSlot.textContent = privacyEnabled ? privacyText('privacy_mode_on') : ''
  }
}

function applyPrivacyModeState(next: boolean, opts: { refreshProfile?: boolean } = {}): void {
  const changed = privacyEnabled !== next
  privacyEnabled = next
  writeMirror(next)
  syncPrivacyModeDom()
  if (changed) {
    notifyListeners()
    if (opts.refreshProfile !== false && typeof window !== 'undefined' && typeof w().bootstrapProfile === 'function') {
      void w().bootstrapProfile()
    }
  }
}

export function getPrivacyMode(): boolean {
  return privacyEnabled
}

export function subscribePrivacyMode(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** React hook that subscribes to live Privacy Mode changes. */
export function usePrivacyMode(): boolean {
  return useSyncExternalStore(subscribePrivacyMode, getPrivacyMode, () => false)
}

/** Mask a subscription or usage account label only when Privacy Mode is active. */
export function formatPrivacyAccountLabel(
  raw: string | null | undefined,
  fallbackLabel?: string,
  index?: number,
): string {
  const effectiveFallback = fallbackLabel || privacyText('privacy_mode_demo_account')
  if (!privacyEnabled) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    return trimmed || effectiveFallback
  }
  return maskAccountIdentifier(raw, privacyText('privacy_mode_demo_account'), index)
}

/** Refresh privacy mode from the host SQLite KV store (used on boot and cross-window broadcast). */
export async function refreshPrivacyModeFromHost(): Promise<boolean> {
  const kv = kvBridge()
  if (!kv?.get) {
    syncPrivacyModeDom()
    return privacyEnabled
  }
  try {
    const raw = await kv.get(PRIVACY_MODE_KEY)
    const next = isPrivacyModeEnabled(raw)
    applyPrivacyModeState(next)
    return next
  } catch {
    syncPrivacyModeDom()
    return privacyEnabled
  }
}

/**
 * Persist and broadcast a Privacy Mode update with optimistic UI update and
 * revision-guarded rollback if the host write fails.
 */
export async function setPrivacyMode(
  enabled: boolean,
  options?: { notify?: boolean },
): Promise<boolean> {
  const previous = privacyEnabled
  const revision = ++saveRevision
  applyPrivacyModeState(enabled)

  const kv = kvBridge()
  if (!kv?.set) {
    if (options?.notify && typeof window !== 'undefined') {
      w().showToast?.(privacyText(enabled ? 'privacy_mode_toast_on' : 'privacy_mode_toast_off'))
    }
    return true
  }

  try {
    const result = await kv.set(PRIVACY_MODE_KEY, serializePrivacyMode(enabled))
    if (result?.ok === false || result?.error) {
      throw new Error(String(result?.error || 'Failed to save privacy mode'))
    }
    if (options?.notify && revision === saveRevision && typeof window !== 'undefined') {
      w().showToast?.(privacyText(enabled ? 'privacy_mode_toast_on' : 'privacy_mode_toast_off'))
    }
    return true
  } catch (error: any) {
    if (revision === saveRevision) {
      applyPrivacyModeState(previous)
      if (typeof window !== 'undefined') {
        w().showToast?.(error?.message || privacyText('privacy_mode_title'))
      }
    }
    return false
  }
}

export async function togglePrivacyMode(options?: { notify?: boolean }): Promise<boolean> {
  return setPrivacyMode(!privacyEnabled, options)
}

/** Install DOM listeners, cross-window preference sync, and hydrate persisted state. */
export async function bootstrapPrivacyMode(): Promise<boolean> {
  if (typeof window !== 'undefined') {
    w().klausPrivacyMode = {
      get: getPrivacyMode,
      set: setPrivacyMode,
      toggle: togglePrivacyMode,
      formatAccountLabel: formatPrivacyAccountLabel,
      avatarSvg: PRIVACY_AVATAR_SVG,
    }
  }
  if (!bootstrapped && typeof window !== 'undefined') {
    bootstrapped = true
    syncPrivacyModeDom()
    const menuBtn = document.getElementById('menu-privacy')
    if (menuBtn) {
      menuBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        void togglePrivacyMode({ notify: true })
      })
    }
    window.addEventListener('klaus:lang-change', () => {
      syncPrivacyModeDom()
      if (privacyEnabled && typeof w().bootstrapProfile === 'function') {
        void w().bootstrapProfile()
      }
    })
    unsubscribePreferences = w().klaus?.on?.appPreferencesChanged?.(({ key }: { key?: string }) => {
      if (key === PRIVACY_MODE_KEY) void refreshPrivacyModeFromHost()
    }) ?? null
  }
  return refreshPrivacyModeFromHost()
}

/** Test-only reset helper so unit tests run isolated without cross-test state leakage. */
export function _resetPrivacyModeForTests(initial = false): void {
  privacyEnabled = initial
  saveRevision = 0
  bootstrapped = false
  unsubscribePreferences?.()
  unsubscribePreferences = null
  listeners.clear()
  writeMirror(initial)
  syncPrivacyModeDom()
}
