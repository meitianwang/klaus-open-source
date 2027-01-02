import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Window } from 'happy-dom'
import { NAV_ENTRIES, visibleNavEntries } from './settings-nav-entries'
import { SETTINGS_TAB_IDS } from './shell'
import type { ControlStatusSnapshot } from '../../chat/panels/computer-use-status-pill'

describe('Screen Companion & Computer Use settings split (Plan A)', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const prevHTMLElement = (globalThis as any).HTMLElement
  const prevNode = (globalThis as any).Node
  const prevEvent = (globalThis as any).Event
  const prevCustomEvent = (globalThis as any).CustomEvent
  const prevKeyboardEvent = (globalThis as any).KeyboardEvent
  const prevMouseEvent = (globalThis as any).MouseEvent
  const prevIntersectionObserver = (globalThis as any).IntersectionObserver
  const prevRaf = (globalThis as any).requestAnimationFrame
  let domWindow: Window
  let ComputerUseSettingsTab: typeof import('./computer-use-tab').ComputerUseSettingsTab
  let ScreenCompanionSettingsTab: typeof import('./screen-companion-tab').ScreenCompanionSettingsTab
  let CompanionOnboardingModal: typeof import('../companion-onboarding/CompanionOnboardingModal').default
  let mountComputerUseStatusPill: typeof import('../../chat/panels/computer-use-status-pill').mountComputerUseStatusPill
  let handleAppPreferencesChanged: typeof import('../../app/i18n').handleAppPreferencesChanged
  let useEffectHook: typeof import('react').useEffect

  beforeAll(async () => {
    domWindow = new Window({ url: 'http://localhost/' })
    ;(globalThis as any).window = domWindow
    ;(globalThis as any).document = domWindow.document
    ;(globalThis as any).HTMLElement = domWindow.HTMLElement
    ;(globalThis as any).Node = domWindow.Node
    ;(globalThis as any).Event = domWindow.Event
    ;(globalThis as any).CustomEvent = domWindow.CustomEvent
    ;(globalThis as any).KeyboardEvent = domWindow.KeyboardEvent
    ;(globalThis as any).MouseEvent = domWindow.MouseEvent
    ;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)
    ;(globalThis as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;({ useEffect: useEffectHook } = await import('react'))
    ;({ ComputerUseSettingsTab } = await import('./computer-use-tab'))
    ;({ ScreenCompanionSettingsTab } = await import('./screen-companion-tab'))
    ;({ default: CompanionOnboardingModal } = await import('../companion-onboarding/CompanionOnboardingModal'))
    ;({ mountComputerUseStatusPill } = await import('../../chat/panels/computer-use-status-pill'))
    ;({ handleAppPreferencesChanged } = await import('../../app/i18n'))
  })

  afterAll(async () => {
    await new Promise(resolve => setTimeout(resolve, 25))
    await domWindow.happyDOM.cancelAsync()
    domWindow.close?.()
    const restore = (key: string, prev: unknown) => {
      if (prev === undefined) delete (globalThis as any)[key]
      else (globalThis as any)[key] = prev
    }
    restore('window', prevWindow)
    restore('document', prevDocument)
    restore('HTMLElement', prevHTMLElement)
    restore('Node', prevNode)
    restore('Event', prevEvent)
    restore('CustomEvent', prevCustomEvent)
    restore('KeyboardEvent', prevKeyboardEvent)
    restore('MouseEvent', prevMouseEvent)
    restore('IntersectionObserver', prevIntersectionObserver)
    restore('requestAnimationFrame', prevRaf)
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

  test('ComputerUseSettingsTab is streamlined and ScreenCompanionSettingsTab uses unified non-native disclosures, keycaps, sliders, dropdowns, and switches', async () => {
    const savedPatches: Array<Record<string, unknown>> = []
    let openedCompanionCount = 0
    let savedPointerSpeed = 'fast'
    const navigatedTabs: string[] = []
    const state: Record<string, unknown> = {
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
    ;(domWindow as any).loadSettingsTab = (tab: string) => { navigatedTabs.push(tab) }
    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => state,
        setEnabled: async (next: boolean) => ({ ok: true, settings: { ...state, enabled: next } }),
        setYieldOnInput: async (next: boolean) => ({ ok: true, settings: { ...state, yieldOnInput: next } }),
        setPointerSpeed: async (next: string) => {
          savedPointerSpeed = next
          Object.assign(state, { pointerSpeed: next })
          return { ok: true, settings: { ...state } }
        },
        setQuotaGuard: async () => ({ ok: true, settings: state }),
        setRouting: async () => ({ ok: true, settings: state }),
        setCustomRules: async () => ({ ok: true, settings: state }),
        resetCustomRules: async () => ({ ok: true, settings: state }),
        setWorkspaceOptions: async (patch: Record<string, unknown>) => {
          savedPatches.push(patch)
          Object.assign(state, patch)
          return { ok: true, settings: { ...state } }
        },
        ledgerList: async () => ({ entries: [] }),
        ledgerClear: async () => ({ ok: true }),
        clearCompletedHistory: async () => ({ ok: true, removedNotes: 0, removedLedgerEntries: 0 }),
        taskNotesList: async () => ({ notes: [] }),
        shortcutConflicts: async () => ({ states: [{ slot: 'quickInput', effective: 'Option+Space', active: 'Option+Space' }] }),
        diagnosticsGet: async () => ({ foregroundApp: 'Notes', frameGate: { totalFrames: 0, skippedFrames: 0, hitRatePct: 0 }, softYieldState: 'idle' }),
        openCompanion: async () => {
          openedCompanionCount += 1
          return { ok: true }
        },
        appDetails: async (app: string) => ({ name: app }),
        listApps: async () => ({ apps: [] }),
      },
    }

    // 1. Mount ComputerUseSettingsTab
    ;(domWindow as any).klaus = {
      platform: 'darwin',
      systemPermissions: {
        showCompanion: async () => {},
        restartForPermissions: async () => {},
      },
    }
    const cuHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(cuHost)
    const cuRoot = createRoot(cuHost as unknown as Element)
    flushSync(() => { cuRoot.render(<ComputerUseSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(cuHost.querySelector('#computer-use-enabled-toggle')).not.toBeNull()
    // Static read-only privacy guardrails card belongs in manual/docs, not on the settings page.
    expect(cuHost.querySelector('[data-cu-privacy-section="true"]')).toBeNull()
    expect(cuHost.querySelector('#computer-use-privacy-title')).toBeNull()
    expect(cuHost.textContent).not.toContain('Built-in guardrails automatically protect sensitive surfaces across all modes:')
    expect(cuHost.textContent).not.toContain('底层内置不可绕过的隐私防线，在所有模式下都会自动保护敏感界面：')
    // System permissions & restart recovery row uses its own dedicated description rather than privacy-card copy.
    expect(cuHost.querySelector('#computer-use-show-perm-companion')).not.toBeNull()
    expect(
      (cuHost.textContent ?? '').includes('Check Screen Recording and Accessibility permissions')
      || (cuHost.textContent ?? '').includes('核对屏幕录制与辅助功能授权'),
    ).toBe(true)
    expect(cuHost.querySelector('#computer-use-apps-title')).not.toBeNull()
    expect(cuHost.querySelector('#computer-use-ledger-title')).not.toBeNull()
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
    await new Promise(resolve => setTimeout(resolve, 25))

    expect(scHost.querySelector('#screen-companion-enabled-toggle')).not.toBeNull()
    const openBarBtn = scHost.querySelector('#screen-companion-open-bar') as unknown as HTMLButtonElement | null
    expect(Boolean(openBarBtn)).toBe(true)
    expect(Boolean(openBarBtn?.closest('header'))).toBe(true)
    expect(Boolean(openBarBtn?.closest('[aria-labelledby="screen-companion-enable-title"]'))).toBe(false)
    openBarBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(openedCompanionCount).toBe(1)

    const manageShortcutsBtn = scHost.querySelector('#screen-companion-shortcut-manage') as unknown as HTMLButtonElement | null
    expect(manageShortcutsBtn).not.toBeNull()
    manageShortcutsBtn?.click()
    expect(navigatedTabs).toContain('keyboard')

    expect(scHost.querySelector('#screen-companion-keep-active')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-shortcut-title')).not.toBeNull()

    // Zero browser-native <details>, <summary>, <select>, or <input type="range">
    expect(scHost.querySelectorAll('details, summary, select, input[type="range"]').length).toBe(0)

    const options = scHost.querySelector('[data-screen-companion-options="true"]')
    const optionsToggle = scHost.querySelector('#screen-companion-options-toggle') as unknown as HTMLButtonElement | null
    const optionsBody = scHost.querySelector('#screen-companion-options-body')
    expect(options).not.toBeNull()
    expect(optionsToggle?.getAttribute('aria-expanded')).toBe('false')
    expect(optionsBody?.hasAttribute('hidden')).toBe(true)
    expect(options?.querySelector('#screen-companion-pointer-speed-title')).toBeTruthy()
    expect(options?.querySelector('#screen-companion-realtime-title')).toBeTruthy()
    expect(scHost.querySelector('#screen-companion-auto-voice')?.closest('[data-screen-companion-options]')).toBeNull()
    expect(scHost.querySelector('#screen-companion-default-input-title')).toBeNull()

    // Expand Voice, Pointer & Permissions and verify pointer speed segmented radio
    flushSync(() => { optionsToggle?.click() })
    expect(optionsToggle?.getAttribute('aria-expanded')).toBe('true')
    expect(optionsBody?.hasAttribute('hidden')).toBe(false)
    ;(scHost.querySelector('[data-pointer-speed="medium"]') as unknown as HTMLButtonElement | null)?.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(savedPointerSpeed).toBe('medium')

    // Developer Settings is collapsed by default
    const advanced = scHost.querySelector('[data-screen-companion-advanced="true"][data-developer-settings="true"]')
    const advancedToggle = scHost.querySelector('#screen-companion-advanced-toggle') as unknown as HTMLButtonElement | null
    expect(advanced).not.toBeNull()
    expect(advancedToggle?.getAttribute('aria-expanded')).toBe('false')
    expect(scHost.querySelector('#screen-companion-custom-rules-input')).toBeNull()
    expect(scHost.querySelector('#screen-companion-notes-title')).toBeNull()
    expect(scHost.querySelector('#screen-companion-focus-lock')).toBeNull()
    expect(scHost.textContent).not.toContain('Ambient Screen Veil')
    expect(scHost.textContent).not.toContain('屏幕边缘环境光蒙版')
    expect(scHost.querySelector('#computer-use-launch-onboarding')).toBeNull()
    expect(scHost.querySelector('#computer-use-apps-title')).toBeNull()

    // Opening Developer Settings reveals tuning & debug controls with ZERO native widgets
    flushSync(() => { advancedToggle?.click() })
    expect(advancedToggle?.getAttribute('aria-expanded')).toBe('true')
    expect(scHost.querySelectorAll('details, summary, select, input[type="range"]').length).toBe(0)
    expect(scHost.querySelectorAll('[title], [data-klaus-tip]').length).toBe(0)
    expect(scHost.querySelector('#screen-companion-custom-rules-input')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-notes-title')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-focus-lock')?.getAttribute('aria-checked')).toBe('true')

    // Custom SettingsSlider keyboard step & commit
    const voiceSlider = scHost.querySelector('#screen-companion-voice-speed') as unknown as HTMLElement | null
    expect(voiceSlider?.getAttribute('role')).toBe('slider')
    flushSync(() => {
      voiceSlider?.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }) as unknown as Event)
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(savedPatches.some(p => p.companionVoiceSpeed === 1.05)).toBe(true)

    // Custom DropdownSelect cursor style selection
    const cursorTrigger = scHost.querySelector('#screen-companion-cursor-style') as unknown as HTMLButtonElement | null
    expect(cursorTrigger).not.toBeNull()
    flushSync(() => { cursorTrigger?.click() })
    await new Promise(resolve => setTimeout(resolve, 20))
    const reticleOption = Array.from(domWindow.document.body.querySelectorAll('[role="option"]')).find(
      el => (el.textContent ?? '').includes('十字准星') || (el.textContent ?? '').includes('Crosshair'),
    ) as unknown as HTMLElement | undefined
    expect(reticleOption).toBeDefined()
    flushSync(() => { reticleOption?.click() })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(savedPatches.some(p => p.companionCursorStyle === 'cua')).toBe(true)

    // Developer diagnostics switch toggles cleanly
    ;(scHost.querySelector('#screen-companion-diagnostics-hud') as unknown as HTMLButtonElement | null)?.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(savedPatches.some(p => p.diagnosticsHudEnabled === true)).toBe(true)

    scRoot.unmount()

    // 3. Verify macOS vs Windows localized <kbd> keycaps on ScreenCompanionSettingsTab.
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
    expect(macHost.querySelector('[data-shortcut-kbd="screenCompanion"]')?.tagName.toLowerCase()).toBe('kbd')
    expect(macHost.querySelector('[data-shortcut-kbd="screenCompanion"]')?.textContent).toBe('⌥Space')
    expect(macHost.querySelector('[data-shortcut-kbd="screenCompanionStop"]')?.textContent).toBe('⌘⇧.')
    macRoot.unmount()

    ;(domWindow as any).klaus = { platform: 'win32' }
    Object.defineProperty(domWindow.navigator, 'platform', { value: 'Win32', configurable: true })
    Object.defineProperty(domWindow.navigator, 'userAgent', { value: 'Windows NT 10.0', configurable: true })
    const winHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(winHost)
    const winRoot = createRoot(winHost as unknown as Element)
    flushSync(() => { winRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(winHost.querySelector('[data-shortcut-kbd="screenCompanion"]')?.textContent).toBe('Alt+Space')
    expect(winHost.querySelector('[data-shortcut-kbd="screenCompanionStop"]')?.textContent).toBe('Ctrl+Shift+.')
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
    expect(rtCard?.textContent).not.toContain('subscription:codex')
    expect(rtCard?.textContent).not.toContain('frameless')
    expect(rtCard?.textContent).not.toContain('gpt-live')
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

    // 5. Verify macOS conflicting shortcut Borrow -> Remount Hydrate -> Restore flow with real detectedLaunchers shape.
    const borrowedCalls: string[] = []
    const restoredCalls: Array<string | undefined> = []
    const activeBorrowed = new Set<string>()
    ;(domWindow as any).settingsApi.computerUse.shortcutConflicts = async () => ({
      states: [
        {
          slot: 'screenCompanion',
          effective: 'Alt+Space',
          active: null,
          conflict: {
            source: 'input_source',
            detectedLaunchers: ['Raycast'],
            reasonEn: 'Conflicts with macOS input source switching or running launcher (Raycast)',
            reasonZh: '⌥Space 与 macOS 输入法切换或第三方启动器（Raycast）冲突',
            suggestions: ['Control+Option+Space'],
          },
        },
      ],
      borrowed: [...activeBorrowed],
    })
    ;(domWindow as any).settingsApi.computerUse.borrowShortcut = async (src: string) => {
      borrowedCalls.push(src)
      activeBorrowed.add(src)
      return { ok: true }
    }
    ;(domWindow as any).settingsApi.computerUse.restoreShortcut = async (src?: string) => {
      restoredCalls.push(src)
      if (src) activeBorrowed.delete(src)
      else activeBorrowed.clear()
      return { ok: true, restored: src ? [src] : ['raycast'] }
    }
    const borrowHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(borrowHost)
    const borrowRoot = createRoot(borrowHost as unknown as Element)
    flushSync(() => { borrowRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))
    const conflictRow = borrowHost.querySelector('[data-shortcut-conflict="screenCompanion"]')
    expect(conflictRow).not.toBeNull()
    expect(conflictRow?.textContent).not.toContain('screenCompanion:')
    const borrowBtn = conflictRow?.querySelector('button[data-borrow-source="raycast"]') as unknown as HTMLButtonElement | null
    expect(borrowBtn).not.toBeNull()
    borrowBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(borrowedCalls).toEqual(['raycast'])
    borrowRoot.unmount()

    // Remount settings tab from scratch: must hydrate borrowedSources from shortcutConflicts().borrowed!
    const remountHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(remountHost)
    const remountRoot = createRoot(remountHost as unknown as Element)
    flushSync(() => { remountRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))
    const remountRow = remountHost.querySelector('[data-shortcut-conflict="screenCompanion"]')
    const restoreBtn = remountRow?.querySelector('button[data-borrow-source="raycast"]') as unknown as HTMLButtonElement | null
    expect(restoreBtn).not.toBeNull()
    expect((restoreBtn?.textContent ?? '').includes('Restore') || (restoreBtn?.textContent ?? '').includes('归还')).toBe(true)
    restoreBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(restoredCalls).toEqual(['raycast'])
    expect(remountHost.textContent).not.toContain('0.72')
    remountRoot.unmount()
  })

  test('CompanionOnboardingModal advances on real controlling status and real klaus:companion-practice-event from status pill', async () => {
    let pushedControlHandler: ((payload: any) => void) | null = null
    ;(domWindow as any).settingsApi = {
      computerUse: {
        controlState: async () => ({ mode: 'control-companion', status: 'controlling', appName: 'Notes' }),
        openCompanion: async () => ({ ok: true }),
      },
    }
    ;(domWindow as any).klaus = {
      settings: { computerUse: (domWindow as any).settingsApi.computerUse },
      on: {
        computerUseControlStateChanged: (cb: (payload: any) => void) => {
          pushedControlHandler = cb
          return () => { pushedControlHandler = null }
        },
      },
    }

    const pillBtn = domWindow.document.createElement('button')
    pillBtn.id = 'btn-rail-screen-companion'
    domWindow.document.body.appendChild(pillBtn)
    const practicedEvents: Array<{ detail?: { status?: string; phase?: string } }> = []
    domWindow.addEventListener('klaus:companion-practice-event', ev => { practicedEvents.push(ev as unknown as { detail?: { status?: string; phase?: string } }) })
    let pillSub: ((snap: ControlStatusSnapshot) => void) | null = null
    const unmountPill = mountComputerUseStatusPill({
      getState: async () => ({ mode: 'new-conversation', guideCount: 0 }),
      subscribeControl: (h: (snap: ControlStatusSnapshot) => void) => { pillSub = h; return () => { pillSub = null } },
      openCompanion: async () => {},
    })

    const modalHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(modalHost)
    const modalRoot = createRoot(modalHost as unknown as Element)
    flushSync(() => {
      modalRoot.render(
        <CompanionOnboardingModal open={true} isZh={true} onClose={() => {}} onComplete={() => {}} />,
      )
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    const findBtn = (label: string) =>
      Array.from(domWindow.document.body.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(label)) as unknown as HTMLButtonElement | undefined
    const nextBtn = findBtn('下一步')
    expect(nextBtn).toBeDefined()
    expect(nextBtn?.disabled).toBe(false)

    nextBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(pushedControlHandler).not.toBeNull()
    const firePill = pillSub as ((snap: ControlStatusSnapshot) => void) | null
    firePill?.({ mode: 'control-companion', status: 'guiding', appName: 'Calendar', guideCount: 0 })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(practicedEvents.length).toBeGreaterThan(0)
    expect(practicedEvents[0]?.detail?.status).toBe('guiding')

    const step2Next = findBtn('下一步')
    expect(step2Next?.disabled).toBe(false)

    const videoEl = domWindow.document.body.querySelector('video[data-onboarding-video="true"]')
    expect(videoEl).not.toBeNull()
    expect(videoEl?.getAttribute('src')).toMatch(/companion-onboarding\/companion-(welcome|stop)-(light|dark)\.mp4$/)
    expect(domWindow.document.body.textContent ?? '').not.toContain('Blue Bottle Coffee')
    expect(domWindow.document.body.textContent ?? '').not.toContain('68.00')

    modalRoot.unmount()
    unmountPill()
    pillBtn.remove()
  })

  test('toggling Screen Companion and receiving computer_use.enabled broadcasts keeps mount count at 1, preserves disclosures and onboarding modal, avoids bouncing or graying unrelated switches, and rolls back on error', async () => {
    const state: Record<string, unknown> = {
      enabled: true,
      managedDisabled: false,
      companionEnabled: true,
      companionOnboardingCompleted: false,
      allowedApps: ['Notes'],
      pointerSpeed: 'fast',
      yieldOnInput: true,
      keepActiveOnHide: true,
      companionDefaultInput: 'voice',
      companionAutoVoice: true,
      companionSoundCue: true,
      companionFocusLock: true,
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

    let pendingSaveResolve: ((res: unknown) => void) | null = null
    let failNextSaveWith: Error | null = null

    ;(domWindow as any).klaus = {
      platform: 'darwin',
      settings: {
        kv: { get: async () => 'zh' },
        computerUse: {
          controlState: async () => ({ mode: 'new-conversation', guideCount: 0 }),
          openCompanion: async () => ({ ok: true }),
        },
      },
      on: {
        computerUseControlStateChanged: () => () => {},
      },
    }
    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => ({ ...state }),
        setEnabled: async (next: boolean) => {
          state.enabled = next
          return { ok: true, settings: { ...state } }
        },
        setYieldOnInput: async (next: boolean) => {
          state.yieldOnInput = next
          return { ok: true, settings: { ...state } }
        },
        setPointerSpeed: async (next: string) => {
          state.pointerSpeed = next
          return { ok: true, settings: { ...state } }
        },
        setQuotaGuard: async () => ({ ok: true, settings: { ...state } }),
        setRouting: async () => ({ ok: true, settings: { ...state } }),
        setCustomRules: async () => ({ ok: true, settings: { ...state } }),
        resetCustomRules: async () => ({ ok: true, settings: { ...state } }),
        setWorkspaceOptions: (patch: Record<string, unknown>) => {
          if (failNextSaveWith) {
            const err = failNextSaveWith
            failNextSaveWith = null
            return Promise.reject(err)
          }
          return new Promise(resolve => {
            pendingSaveResolve = resolve
            void patch
          })
        },
        ledgerList: async () => ({ entries: [] }),
        ledgerClear: async () => ({ ok: true }),
        clearCompletedHistory: async () => ({ ok: true, removedNotes: 0, removedLedgerEntries: 0 }),
        taskNotesList: async () => ({ notes: [] }),
        shortcutConflicts: async () => ({ states: [] }),
        diagnosticsGet: async () => ({ foregroundApp: 'Notes', frameGate: { totalFrames: 0, skippedFrames: 0, hitRatePct: 0 }, softYieldState: 'idle' }),
        openCompanion: async () => ({ ok: true }),
        appDetails: async (app: string) => ({ name: app }),
        listApps: async () => ({ apps: [] }),
      },
    }

    let scMountCount = 0
    let scUnmountCount = 0
    function TrackedScreenCompanionTab() {
      useEffectHook(() => {
        scMountCount += 1
        return () => { scUnmountCount += 1 }
      }, [])
      return <ScreenCompanionSettingsTab />
    }

    let host = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(host)
    let root = createRoot(host as unknown as Element)

    // Wire realistic loadSettingsTab teardown/remount so any unexempted broadcast would increment mount & unmount counts.
    let loadSettingsTabCalls = 0
    ;(domWindow as any).settingsVisible = true
    ;(domWindow as any).currentSettingsTab = 'screenCompanion'
    ;(domWindow as any).loadSettingsTab = (tab: string) => {
      loadSettingsTabCalls += 1
      if (tab === 'screenCompanion') {
        flushSync(() => { root.unmount() })
        host.remove()
        host = domWindow.document.createElement('div')
        domWindow.document.body.appendChild(host)
        root = createRoot(host as unknown as Element)
        flushSync(() => { root.render(<TrackedScreenCompanionTab />) })
      }
    }

    try {
      flushSync(() => { root.render(<TrackedScreenCompanionTab />) })
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(scMountCount).toBe(1)
      expect(scUnmountCount).toBe(0)

      // Expand both disclosures and open the onboarding modal.
      const optionsToggle = host.querySelector('#screen-companion-options-toggle') as unknown as HTMLButtonElement
      const advancedToggle = host.querySelector('#screen-companion-advanced-toggle') as unknown as HTMLButtonElement
      flushSync(() => {
        optionsToggle.click()
        advancedToggle.click()
      })
      expect(optionsToggle.getAttribute('aria-expanded')).toBe('true')
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true')

      const launchOnboardingBtn = host.querySelector('#screen-companion-launch-onboarding') as unknown as HTMLButtonElement
      flushSync(() => { launchOnboardingBtn.click() })
      let onboardingVideoBefore = domWindow.document.body.querySelector('video[data-onboarding-video="true"]')
      for (let attempt = 0; attempt < 20 && !onboardingVideoBefore; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 15))
        onboardingVideoBefore = domWindow.document.body.querySelector('video[data-onboarding-video="true"]')
      }
      expect(onboardingVideoBefore).not.toBeNull()

      const enabledSwitch = host.querySelector('#screen-companion-enabled-toggle') as unknown as HTMLButtonElement
      const keepActiveSwitch = host.querySelector('#screen-companion-keep-active') as unknown as HTMLButtonElement
      const autoVoiceSwitch = host.querySelector('#screen-companion-auto-voice') as unknown as HTMLButtonElement
      const soundCueSwitch = host.querySelector('#screen-companion-sound-cue') as unknown as HTMLButtonElement
      const focusLockSwitch = host.querySelector('#screen-companion-focus-lock') as unknown as HTMLButtonElement

      expect(enabledSwitch.getAttribute('aria-checked')).toBe('true')
      expect(keepActiveSwitch.disabled).toBe(false)
      expect(autoVoiceSwitch.disabled).toBe(false)

      // Toggle Screen Companion OFF while setWorkspaceOptions stays in flight.
      flushSync(() => { enabledSwitch.click() })
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('false')
      expect(enabledSwitch.disabled).toBe(false)
      expect(keepActiveSwitch.disabled).toBe(false)
      expect(autoVoiceSwitch.disabled).toBe(false)
      expect(soundCueSwitch.disabled).toBe(false)
      expect(focusLockSwitch.disabled).toBe(false)

      // Simulate app:preferences-changed { key: 'computer_use.enabled' } arriving mid-save (while state.companionEnabled is still true in store).
      handleAppPreferencesChanged({ key: 'computer_use.enabled' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(loadSettingsTabCalls).toBe(0)
      expect(scMountCount).toBe(1)
      expect(scUnmountCount).toBe(0)
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('false')
      expect(optionsToggle.getAttribute('aria-expanded')).toBe('true')
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true')
      expect(domWindow.document.body.querySelector('video[data-onboarding-video="true"]')).toBe(onboardingVideoBefore)

      // Complete the save and emit a second post-save broadcast; state must never bounce or remount.
      state.companionEnabled = false
      const resolvePendingSave = pendingSaveResolve as ((res: unknown) => void) | null
      resolvePendingSave?.({ ok: true, settings: { ...state } })
      pendingSaveResolve = null
      await new Promise(resolve => setTimeout(resolve, 15))
      handleAppPreferencesChanged({ key: 'computer_use.enabled' })
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(loadSettingsTabCalls).toBe(0)
      expect(scMountCount).toBe(1)
      expect(scUnmountCount).toBe(0)
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('false')
      expect(keepActiveSwitch.disabled).toBe(false)
      expect(autoVoiceSwitch.disabled).toBe(false)
      expect(optionsToggle.getAttribute('aria-expanded')).toBe('true')
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true')
      expect(domWindow.document.body.querySelector('video[data-onboarding-video="true"]')).toBe(onboardingVideoBefore)

      // External update when idle updates React state silently in place without remounting or closing disclosures/modal.
      state.companionEnabled = true
      handleAppPreferencesChanged({ key: 'computer_use.enabled' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(scMountCount).toBe(1)
      expect(scUnmountCount).toBe(0)
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('true')
      expect(optionsToggle.getAttribute('aria-expanded')).toBe('true')
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true')
      expect(domWindow.document.body.querySelector('video[data-onboarding-video="true"]')).toBe(onboardingVideoBefore)

      // Failed workspace save rolls back optimistic toggle and surfaces the real error message.
      failNextSaveWith = new Error('Workspace policy rejected keepActiveOnHide')
      expect(keepActiveSwitch.getAttribute('aria-checked')).toBe('true')
      flushSync(() => { keepActiveSwitch.click() })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(keepActiveSwitch.getAttribute('aria-checked')).toBe('true')
      expect(domWindow.document.getElementById('settings-toast-viewport')?.textContent ?? '').toContain(
        'Workspace policy rejected keepActiveOnHide',
      )
    } finally {
      flushSync(() => { root.unmount() })
      host.remove()
      domWindow.document.getElementById('settings-toast-viewport')?.remove()
    }

    // Also verify ComputerUseSettingsTab updates in place on computer_use.enabled broadcasts without remounting.
    let cuMountCount = 0
    let cuUnmountCount = 0
    function TrackedComputerUseTab() {
      useEffectHook(() => {
        cuMountCount += 1
        return () => { cuUnmountCount += 1 }
      }, [])
      return <ComputerUseSettingsTab />
    }
    const cuHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(cuHost)
    const cuRoot = createRoot(cuHost as unknown as Element)
    ;(domWindow as any).currentSettingsTab = 'computerUse'
    flushSync(() => { cuRoot.render(<TrackedComputerUseTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))

    const cuToggle = cuHost.querySelector('#computer-use-enabled-toggle') as unknown as HTMLButtonElement
    expect(cuMountCount).toBe(1)
    expect(cuToggle.getAttribute('aria-checked')).toBe('true')

    state.enabled = false
    handleAppPreferencesChanged({ key: 'computer_use.enabled' })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(loadSettingsTabCalls).toBe(0)
    expect(cuMountCount).toBe(1)
    expect(cuUnmountCount).toBe(0)
    expect(cuToggle.getAttribute('aria-checked')).toBe('false')

    cuRoot.unmount()
    cuHost.remove()
    ;(domWindow as any).settingsVisible = false
  })
})
