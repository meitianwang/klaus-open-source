import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Window } from 'happy-dom'
import { NAV_ENTRIES, visibleNavEntries } from './settings-nav-entries'
import { SETTINGS_TAB_IDS } from './shell'
import type { ControlStatusSnapshot } from '../../chat/panels/computer-use-status-pill'

let ComputerUseSettingsTab: any
let ScreenCompanionSettingsTab: any
let CompanionOnboardingModal: any
let mountComputerUseStatusPill: any

describe('Screen Companion & Computer Use settings split (Plan A)', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const prevIntersectionObserver = (globalThis as any).IntersectionObserver
  const prevRaf = (globalThis as any).requestAnimationFrame
  let domWindow: Window

  beforeAll(async () => {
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
    ComputerUseSettingsTab = (await import('./computer-use-tab')).ComputerUseSettingsTab
    ScreenCompanionSettingsTab = (await import('./screen-companion-tab')).ScreenCompanionSettingsTab
    CompanionOnboardingModal = (await import('../companion-onboarding/CompanionOnboardingModal')).default
    mountComputerUseStatusPill = (await import('../../chat/panels/computer-use-status-pill')).mountComputerUseStatusPill
  })

  afterAll(async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
    await domWindow.happyDOM.cancelAsync()
    domWindow.close?.()
    if (prevWindow === undefined) delete (globalThis as any).window
    else (globalThis as any).window = prevWindow
    if (prevDocument === undefined) delete (globalThis as any).document
    else (globalThis as any).document = prevDocument
    if (prevIntersectionObserver === undefined) delete (globalThis as any).IntersectionObserver
    else (globalThis as any).IntersectionObserver = prevIntersectionObserver
    if (prevRaf === undefined) delete (globalThis as any).requestAnimationFrame
    else (globalThis as any).requestAnimationFrame = prevRaf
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
    const options = scHost.querySelector('details[data-screen-companion-options]') as HTMLDetailsElement | null
    expect(options?.open).toBe(false)
    expect(options?.querySelector('#screen-companion-pointer-speed-title')).toBeTruthy()
    expect(options?.querySelector('#screen-companion-realtime-title')).toBeTruthy()
    expect(scHost.querySelector('#screen-companion-auto-voice')?.closest('details')).toBeNull()
    expect(scHost.querySelector('#screen-companion-default-input-title')).toBeNull()
    // Top-level settings stay focused (<= 8 controls); internal/tuning knobs stay hidden under Developer Settings.
    const advanced = scHost.querySelector('details[data-screen-companion-advanced="true"][data-developer-settings="true"]') as HTMLDetailsElement | null
    expect(advanced).not.toBeNull()
    expect(advanced?.open).toBe(false)
    expect(scHost.querySelector('#screen-companion-custom-rules-input')).toBeNull()
    expect(scHost.querySelector('#screen-companion-notes-title')).toBeNull()
    expect(scHost.querySelector('#screen-companion-focus-lock')).toBeNull()
    expect(scHost.textContent).not.toContain('Ambient Screen Veil')
    expect(scHost.textContent).not.toContain('屏幕边缘环境光蒙版')
    // Must not carry onboarding or allowed-apps whitelist from Computer Use page.
    expect(scHost.querySelector('#computer-use-launch-onboarding')).toBeNull()
    expect(scHost.querySelector('#computer-use-apps-title')).toBeNull()
    // Opening Developer Settings reveals the tuning & debug controls (including Focus Lock = true).
    flushSync(() => {
      advanced!.open = true
      advanced!.dispatchEvent(new domWindow.Event('toggle') as unknown as Event)
    })
    expect(scHost.querySelector('#screen-companion-custom-rules-input')).not.toBeNull()
    expect(scHost.querySelector('#screen-companion-notes-title')).not.toBeNull()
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

    // Mount status pill controller (real dispatcher of klaus:companion-practice-event)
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

    // Mount CompanionOnboardingModal
    const modalHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(modalHost)
    const modalRoot = createRoot(modalHost as unknown as Element)
    flushSync(() => {
      modalRoot.render(
        <CompanionOnboardingModal open={true} isZh={true} onClose={() => {}} onComplete={() => {}} />,
      )
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    // Real status === 'controlling' (NOT nonexistent 'active') must unlock Step 1 Next button!
    // StorageDialog renders via portal into document.body, so query from domWindow.document.body.
    const findBtn = (label: string) =>
      Array.from(domWindow.document.body.querySelectorAll('button')).find(b => (b.textContent ?? '').includes(label)) as unknown as HTMLButtonElement | undefined
    const nextBtn = findBtn('下一步')
    expect(nextBtn).toBeDefined()
    expect(nextBtn?.disabled).toBe(false)

    // Advance to Step 2 and emit a real status transition via the status pill controller
    nextBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(pushedControlHandler).not.toBeNull()
    const firePill = pillSub as ((snap: ControlStatusSnapshot) => void) | null
    firePill?.({ mode: 'control-companion', status: 'guiding', appName: 'Calendar', guideCount: 0 })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(practicedEvents.length).toBeGreaterThan(0)
    expect(practicedEvents[0]?.detail?.status).toBe('guiding')

    // Step 2 should now be completed by the real event!
    const step2Next = findBtn('下一步')
    expect(step2Next?.disabled).toBe(false)

    // Verify genuine MP4 video asset rendered with zero hardcoded fake demo data
    const videoEl = domWindow.document.body.querySelector('video[data-onboarding-video="true"]')
    expect(videoEl).not.toBeNull()
    expect(videoEl?.getAttribute('src')).toMatch(/companion-onboarding\/companion-(welcome|stop)-(light|dark)\.mp4$/)
    expect(domWindow.document.body.textContent ?? '').not.toContain('Blue Bottle Coffee')
    expect(domWindow.document.body.textContent ?? '').not.toContain('68.00')

    modalRoot.unmount()
    unmountPill()
    pillBtn.remove()
  })
})
