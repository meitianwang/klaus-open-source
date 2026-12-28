import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Window } from 'happy-dom'
import { NAV_ENTRIES, visibleNavEntries } from './settings-nav-entries'
import { SETTINGS_TAB_IDS } from './shell'
import { ComputerUseSettingsTab } from './computer-use-tab'
import { ScreenCompanionSettingsTab } from './screen-companion-tab'

describe('Screen Companion & Computer Use settings split (Plan A)', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const prevIntersectionObserver = (globalThis as any).IntersectionObserver
  const prevRaf = (globalThis as any).requestAnimationFrame
  let domWindow: Window

  beforeAll(() => {
    domWindow = new Window({ url: 'http://localhost/' })
    ;(globalThis as any).window = domWindow
    ;(globalThis as any).document = domWindow.document
    ;(globalThis as any).HTMLElement = domWindow.HTMLElement
    ;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)
    ;(globalThis as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  })

  afterAll(() => {
    ;(globalThis as any).window = prevWindow
    ;(globalThis as any).document = prevDocument
    ;(globalThis as any).IntersectionObserver = prevIntersectionObserver
    ;(globalThis as any).requestAnimationFrame = prevRaf
  })

  test('registers screenCompanion tab beside computerUse in nav entries and SETTINGS_TAB_IDS across platforms', () => {
    const entry = NAV_ENTRIES.find(item => item.stab === 'screenCompanion')
    expect(entry).toBeDefined()
    expect(entry!.i18n).toBe('settings_nav_screen_companion')
    expect(entry!.icon).toBe('settings-nav-screen-companion')
    expect(entry!.macOnly).toBeUndefined()
    expect(SETTINGS_TAB_IDS).toContain('screenCompanion')

    for (const isMac of [true, false]) {
      const stabs = visibleNavEntries(isMac).filter(item => item.kind === 'tab').map(item => item.stab)
      expect(stabs.indexOf('screenCompanion')).toBe(stabs.indexOf('computerUse') + 1)
    }
  })

  test('ComputerUseSettingsTab is streamlined (no onboarding, no companion/routing/archive/diagnostics) and ScreenCompanionSettingsTab collapses Advanced & Debug by default', async () => {
    const state = {
      enabled: true,
      managedDisabled: false,
      companionEnabled: true,
      allowedApps: ['Notes'],
      pointerSpeed: 'fast',
      yieldOnInput: true,
      keepActiveOnHide: true,
      fallbackQueueEnabled: false,
      fallbackQueue: [],
      quotaGuardEnabled: true,
      quotaPausePercent: 50,
      sessionBudgetMinutes: 30,
      customRules: '',
      customRulesBytes: 0,
      reviewRecordingEnabled: false,
      reviewRecordingDir: '',
      reviewRecordingRetentionMinutes: 60,
      reviewRecordingMaxMb: 250,
      diagnosticsHudEnabled: false,
      drawingTraceEnabled: false,
    }
    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => state,
        setEnabled: async (next: boolean) => ({ ok: true, settings: { ...state, enabled: next } }),
        setYieldOnInput: async (next: boolean) => ({ ok: true, settings: { ...state, yieldOnInput: next } }),
        setPointerSpeed: async (next: string) => ({ ok: true, settings: { ...state, pointerSpeed: next } }),
        setQuotaGuard: async () => ({ ok: true, settings: state }),
        setRouting: async () => ({ ok: true, settings: state }),
        setCustomRules: async () => ({ ok: true, settings: state }),
        resetCustomRules: async () => ({ ok: true, settings: state }),
        setWorkspaceOptions: async (patch: Record<string, unknown>) => ({ ok: true, settings: { ...state, ...patch } }),
        ledgerList: async () => ({ entries: [] }),
        ledgerClear: async () => ({ ok: true }),
        clearCompletedHistory: async () => ({ ok: true, removedNotes: 0, removedLedgerEntries: 0 }),
        taskNotesList: async () => ({ notes: [] }),
        shortcutConflicts: async () => ({ states: [{ slot: 'quickInput', effective: 'Option+Space', active: 'Option+Space' }] }),
        diagnosticsGet: async () => ({ foregroundApp: 'Notes', frameGate: { totalFrames: 0, skippedFrames: 0, hitRatePct: 0 }, softYieldState: 'idle' }),
        openCompanion: async () => ({ ok: true }),
        appDetails: async (app: string) => ({ name: app }),
        listApps: async () => ({ apps: [] }),
      },
    }

    // 1. Mount ComputerUseSettingsTab
    const cuHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(cuHost)
    const cuRoot = createRoot(cuHost as unknown as Element)
    flushSync(() => { cuRoot.render(<ComputerUseSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(cuHost.querySelector('#computer-use-enabled-toggle')).not.toBeNull()
    expect(cuHost.querySelector('[data-cu-privacy-section="true"]')).not.toBeNull()
    expect(cuHost.querySelector('#computer-use-apps-title')).not.toBeNull()
    expect(cuHost.querySelector('#computer-use-ledger-title')).not.toBeNull()
    // Retired onboarding and migrated Screen Companion sections must NOT appear on Computer Use page!
    expect(cuHost.querySelector('#computer-use-launch-onboarding')).toBeNull()
    expect(cuHost.querySelector('#computer-use-custom-rules-input')).toBeNull()
    expect(cuHost.querySelector('#computer-use-diagnostics-hud')).toBeNull()
    expect(cuHost.querySelector('#computer-use-archive-enabled')).toBeNull()
    cuRoot.unmount()

    // 2. Mount ScreenCompanionSettingsTab
    const scHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(scHost)
    const scRoot = createRoot(scHost as unknown as Element)
    flushSync(() => { scRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(scHost.querySelector('#screen-companion-enabled-toggle')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-open-bar')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-keep-active')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-shortcut-title')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-pointer-speed-title')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-custom-rules-input')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-notes-title')).not.toBeNull()
    const advanced = scHost.querySelector('details[data-screen-companion-advanced="true"]') as HTMLDetailsElement | null
    expect(advanced).not.toBeNull()
    expect(advanced?.open).toBe(false)
    // Must not carry onboarding or allowed-apps whitelist on Screen Companion page.
    expect(scHost.querySelector('#computer-use-launch-onboarding')).toBeNull()
    expect(scHost.querySelector('#computer-use-apps-title')).toBeNull()
    // Focus lock defaults to true (keeps foreground app focused during passive background updates).
    expect(scHost.querySelector('#screen-companion-focus-lock')?.getAttribute('aria-checked')).toBe('true')
    scRoot.unmount()

    // 3. Verify macOS vs Windows localized shortcut display on ScreenCompanionSettingsTab.
    ;(domWindow as any).settingsApi.computerUse.shortcutConflicts = async () => ({
      states: [
        { slot: 'screenCompanion', effective: 'Alt+Space', active: 'Alt+Space' },
        { slot: 'screenCompanionStop', effective: 'CommandOrControl+Shift+.', active: 'CommandOrControl+Shift+.' },
      ],
    })
    ;(domWindow as any).klaus = { platform: 'darwin' }
    const macHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(macHost)
    const macRoot = createRoot(macHost as unknown as Element)
    flushSync(() => { macRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(macHost.querySelector('#screen-companion-shortcut-display')?.textContent).toBe('⌥Space · ⌘⇧.')
    macRoot.unmount()

    ;(domWindow as any).klaus = { platform: 'win32' }
    Object.defineProperty(domWindow.navigator, 'platform', { value: 'Win32', configurable: true })
    Object.defineProperty(domWindow.navigator, 'userAgent', { value: 'Windows NT 10.0', configurable: true })
    const winHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(winHost)
    const winRoot = createRoot(winHost as unknown as Element)
    flushSync(() => { winRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(winHost.querySelector('#screen-companion-shortcut-display')?.textContent).toBe('Alt+Space · Ctrl+Shift+.')
    winRoot.unmount()

    // 4. Verify Realtime Voice linkage card: ready state with voice picker, zero raw internal IDs, zero hover tooltips.
    const savedKv: Array<{ key: string; value: string }> = []
    ;(domWindow as any).settingsApi.computerUse.companionRealtimeAvailability = async () => ({
      available: true,
      sourceId: 'subscription:codex',
      voices: ['alloy', 'verse', 'sage'],
      defaultVoice: 'verse',
      voice: 'verse',
    })
    ;(domWindow as any).klaus = {
      platform: 'darwin',
      settings: {
        kv: {
          set: async (key: string, value: string) => {
            savedKv.push({ key, value })
            return { ok: true }
          },
        },
      },
    }
    const rtHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(rtHost)
    const rtRoot = createRoot(rtHost as unknown as Element)
    flushSync(() => { rtRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))

    const rtCard = rtHost.querySelector('[data-screen-companion-realtime-card="true"]')
    expect(rtCard).not.toBeNull()
    expect(rtHost.querySelector('#screen-companion-realtime-status')?.textContent).toContain('Codex')
    // Must NEVER expose raw internal IDs or wire protocol names in UI copy.
    expect(rtCard?.textContent).not.toContain('subscription:codex')
    expect(rtCard?.textContent).not.toContain('frameless')
    expect(rtCard?.textContent).not.toContain('gpt-live')
    // Zero hover tooltips on settings surface.
    expect(rtHost.querySelectorAll('[title], [data-klaus-tip]').length).toBe(0)
    const voiceGroup = rtHost.querySelector('#screen-companion-realtime-voice')
    expect(voiceGroup).not.toBeNull()
    expect(rtHost.querySelector('select')).toBeNull()
    expect(rtHost.querySelector('[data-realtime-voice="verse"]')?.getAttribute('aria-checked')).toBe('true')
    expect(rtHost.querySelector('[data-realtime-voice="alloy"]')?.getAttribute('aria-checked')).toBe('false')
    ;(rtHost.querySelector('[data-realtime-voice="sage"]') as unknown as HTMLButtonElement | null)?.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(savedKv).toEqual([{ key: 'desktop_pet.realtime_voice.codex', value: 'sage' }])
    rtRoot.unmount()

    // 5. Verify macOS conflicting shortcut Borrow -> Restore flow and default 0.32 fall speed.
    const borrowedCalls: string[] = []
    const restoredCalls: Array<string | undefined> = []
    ;(domWindow as any).settingsApi.computerUse.shortcutConflicts = async () => ({
      states: [
        {
          slot: 'screenCompanion',
          effective: 'Alt+Space',
          active: null,
          conflict: {
            source: 'raycast',
            reasonEn: 'Conflicts with Raycast',
            reasonZh: '与 Raycast 冲突',
            suggestions: ['Control+Option+Space'],
          },
        },
      ],
    })
    ;(domWindow as any).settingsApi.computerUse.borrowShortcut = async (src: string) => {
      borrowedCalls.push(src)
      return { ok: true }
    }
    ;(domWindow as any).settingsApi.computerUse.restoreShortcut = async (src?: string) => {
      restoredCalls.push(src)
      return { ok: true, restored: src ? [src] : ['raycast'] }
    }
    const borrowHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(borrowHost)
    const borrowRoot = createRoot(borrowHost as unknown as Element)
    flushSync(() => { borrowRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))
    const conflictRow = borrowHost.querySelector('[data-shortcut-conflict="screenCompanion"]')
    expect(conflictRow).not.toBeNull()
    const borrowBtn = Array.from(conflictRow?.querySelectorAll('button') ?? []).find(b =>
      (b.textContent ?? '').toLowerCase().includes('raycast'),
    ) as unknown as HTMLButtonElement | undefined
    expect(borrowBtn).toBeDefined()
    borrowBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(borrowedCalls).toEqual(['raycast'])
    const restoreBtn = Array.from(conflictRow?.querySelectorAll('button') ?? []).find(b =>
      (b.textContent ?? '').includes('Restore') || (b.textContent ?? '').includes('归还'),
    ) as unknown as HTMLButtonElement | undefined
    expect(restoreBtn).toBeDefined()
    restoreBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(restoredCalls).toEqual(['raycast'])
    expect(borrowHost.textContent).not.toContain('0.72')
    borrowRoot.unmount()
  })
})
