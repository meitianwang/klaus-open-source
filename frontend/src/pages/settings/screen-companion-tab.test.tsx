import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Window } from 'happy-dom'
import { NAV_ENTRIES, visibleNavEntries } from './settings-nav-entries'
import { resolveSettingsTab, SETTINGS_TAB_IDS } from './shell'

describe('Minimal 6-item Screen Companion settings & streamlined Computer Use tab', () => {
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

  test('registers screenCompanion tab beside computerUse and maps legacy voice alias to voiceInput', () => {
    const entry = NAV_ENTRIES.find(item => item.stab === 'screenCompanion')
    expect(entry).toBeDefined()
    expect(entry!.i18n).toBe('settings_nav_screen_companion')
    expect(entry!.icon).toBe('settings-nav-screen-companion')
    expect(entry!.macOnly).toBeUndefined()
    expect(SETTINGS_TAB_IDS).toContain('screenCompanion')
    expect(resolveSettingsTab('voice')).toBe('voiceInput')

    for (const isMac of [true, false]) {
      const stabs = visibleNavEntries(isMac).filter(item => item.kind === 'tab').map(item => item.stab)
      expect(stabs.indexOf('screenCompanion')).toBe(stabs.indexOf('computerUse') + 1)
    }
  })

  test('ComputerUseSettingsTab remains streamlined and ScreenCompanionSettingsTab renders strictly the 6 minimal items with zero descriptions or retired controls', async () => {
    const savedPatches: Array<Record<string, unknown>> = []
    let openedCompanionCount = 0
    let realtimeUpdateListener: ((payload: unknown) => void) | null = null
    let pendingSaveGate: (() => void) | null = null

    const state: Record<string, unknown> = {
      enabled: true,
      managedDisabled: false,
      companionEnabled: true,
      companionVoiceReply: false,
      companionDefaultInput: 'voice',
      companionAutoVoice: true,
      keepActiveOnHide: true,
      allowedApps: ['Notes'],
      pointerSpeed: 'fast',
      yieldOnInput: true,
      quotaGuardEnabled: true,
      quotaPausePercent: 50,
      sessionBudgetMinutes: 30,
    }

    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => ({ ...state }),
        setEnabled: async (next: boolean) => ({ ok: true, settings: { ...state, enabled: next } }),
        setYieldOnInput: async (next: boolean) => ({ ok: true, settings: { ...state, yieldOnInput: next } }),
        setQuotaGuard: async () => ({ ok: true, settings: state }),
        setWorkspaceOptions: async (patch: Record<string, unknown>) => {
          savedPatches.push(patch)
          if (pendingSaveGate) {
            await new Promise<void>(resolve => {
              const prev = pendingSaveGate
              pendingSaveGate = () => {
                prev?.()
                resolve()
              }
            })
          }
          Object.assign(state, patch)
          return { ok: true, settings: { ...state } }
        },
        ledgerList: async () => ({ entries: [] }),
        ledgerClear: async () => ({ ok: true }),
        shortcutConflicts: async () => ({
          states: [
            { slot: 'screenCompanion', effective: 'Alt+Space', active: 'Alt+Space' },
            { slot: 'screenCompanionStop', effective: 'CommandOrControl+Shift+.', active: 'CommandOrControl+Shift+.' },
          ],
          borrowed: [],
        }),
        openCompanion: async () => {
          openedCompanionCount += 1
          return { ok: true }
        },
        appDetails: async (app: string) => ({ name: app }),
        listApps: async () => ({ apps: [] }),
      },
    }

    ;(domWindow as any).klaus = {
      platform: 'darwin',
      systemPermissions: {
        check: async () => ({
          platform: 'darwin',
          supported: true,
          permissions: {
            screenRecording: 'granted',
            accessibility: 'granted',
            microphone: 'granted',
          },
        }),
        openSettings: async () => ({ ok: true }),
        showCompanion: async () => {},
        restartForPermissions: async () => {},
      },
      on: {
        screenCompanionRealtimeSessionUpdate: (cb: (payload: unknown) => void) => {
          realtimeUpdateListener = cb
          return () => { realtimeUpdateListener = null }
        },
      },
    }

    // 1. ComputerUseSettingsTab check
    const cuHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(cuHost)
    const cuRoot = createRoot(cuHost as unknown as Element)
    flushSync(() => { cuRoot.render(<ComputerUseSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(cuHost.querySelector('#computer-use-enabled-toggle')).not.toBeNull()
    expect(cuHost.querySelector('#computer-use-show-perm-companion')).not.toBeNull()
    expect(cuHost.querySelector('#computer-use-apps-title')).not.toBeNull()
    expect(cuHost.querySelector('#computer-use-ledger-title')).not.toBeNull()
    cuRoot.unmount()
    cuHost.remove()

    // 2. ScreenCompanionSettingsTab minimal 6-item structure check
    const scHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(scHost)
    const scRoot = createRoot(scHost as unknown as Element)
    flushSync(() => { scRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))

    // Header has title + right primary action button, with NO subtitle paragraph
    const header = scHost.querySelector('header')
    expect(header).not.toBeNull()
    expect(header?.querySelector('p')).toBeNull()
    const openBarBtn = scHost.querySelector('#screen-companion-open-bar') as unknown as HTMLButtonElement | null
    expect(openBarBtn).not.toBeNull()
    expect(Boolean(openBarBtn?.closest('header'))).toBe(true)
    openBarBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(openedCompanionCount).toBe(1)

    // Permission banner is hidden when all 3 TCC permissions are granted
    expect(scHost.querySelector('#screen-companion-permission-banner')).toBeNull()

    // Card 1: strictly 4 switches in exact order, with companionVoiceReply default false
    const switchCard = scHost.querySelector('[data-companion-card="switches"]')
    expect(switchCard).not.toBeNull()
    const switches = Array.from(scHost.querySelectorAll('[role="switch"]')) as unknown as HTMLButtonElement[]
    expect(switches.map(el => el.id)).toEqual([
      'screen-companion-enabled-toggle',
      'screen-companion-voice-reply',
      'screen-companion-auto-voice',
      'screen-companion-keep-active',
    ])
    expect(switches[0]?.getAttribute('aria-checked')).toBe('true')
    expect(switches[1]?.getAttribute('aria-checked')).toBe('false')
    expect(switches[2]?.getAttribute('aria-checked')).toBe('true')
    expect(switches[3]?.getAttribute('aria-checked')).toBe('true')

    // Card 2: strictly 2 shortcut rows, no conflict row when conflict-free, no "manage shortcuts" jump button
    const shortcutCard = scHost.querySelector('[data-companion-card="shortcuts"]')
    expect(shortcutCard).not.toBeNull()
    expect(shortcutCard?.querySelectorAll('[data-shortcut-row]').length).toBe(2)
    expect(scHost.querySelector('[data-shortcut-conflict]')).toBeNull()
    expect(scHost.querySelector('[data-borrowed-shortcuts]')).toBeNull()
    expect(scHost.querySelector('#screen-companion-shortcut-manage')).toBeNull()

    // Zero explanatory subtitles/descriptions, zero hover tooltips, zero retired/fake/debug/onboarding controls
    for (const forbiddenSelector of [
      '[title]',
      '[data-klaus-tip]',
      '[data-screen-companion-options]',
      '[data-screen-companion-advanced]',
      '[data-screen-companion-realtime-card]',
      '#screen-companion-sound-cue',
      '#screen-companion-tts-summary',
      '#screen-companion-waveform-preset',
      '#screen-companion-halo-brighten',
      '#screen-companion-capture-quality',
      '#screen-companion-capture-fps',
      '#screen-companion-notes-title',
      '#screen-companion-notes-always-on-top',
      '#screen-companion-launch-onboarding',
      '#screen-companion-reset-tcc',
      '#screen-companion-diagnostics-hud',
      '#screen-companion-drawing-trace',
      '#screen-companion-allow-see-ui',
      '#screen-companion-clear-hourly-stats',
      '#screen-companion-diagnostics-open',
      '#screen-companion-pointer-speed-title',
      '#screen-companion-custom-rules-input',
      '#screen-companion-fallback-queue-enabled',
      '#screen-companion-archive-enabled',
      'details',
      'summary',
      'select',
      'input[type="range"]',
    ]) {
      expect(scHost.querySelector(forbiddenSelector)).toBeNull()
    }
    // Every row in both cards has exactly 1 <p> label (the title) and zero stacked description paragraphs
    for (const row of Array.from(scHost.querySelectorAll('[data-companion-card] > div'))) {
      expect(row.querySelectorAll('p').length).toBe(1)
    }

    // Optimistic toggle of Voice Reply does NOT disable neighbor switches while save is in flight
    let releaseSave: (() => void) | null = null
    ;(domWindow as any).settingsApi.computerUse.setWorkspaceOptions = async (patch: Record<string, unknown>) => {
      savedPatches.push(patch)
      await new Promise<void>(resolve => { releaseSave = resolve })
      Object.assign(state, patch)
      return { ok: true, settings: { ...state } }
    }
    const voiceReplySwitch = scHost.querySelector('#screen-companion-voice-reply') as unknown as HTMLButtonElement
    flushSync(() => { voiceReplySwitch.click() })
    expect(voiceReplySwitch.getAttribute('aria-checked')).toBe('true')
    expect((scHost.querySelector('#screen-companion-enabled-toggle') as unknown as HTMLButtonElement).disabled).toBe(false)
    expect((scHost.querySelector('#screen-companion-auto-voice') as unknown as HTMLButtonElement).disabled).toBe(false)
    expect((scHost.querySelector('#screen-companion-keep-active') as unknown as HTMLButtonElement).disabled).toBe(false)
    ;(releaseSave as (() => void) | null)?.()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(savedPatches).toContainEqual({ companionVoiceReply: true })

    // Silent reverse sync when floating bar context menu ("Read replies aloud") toggles companionVoiceReply off
    state.companionVoiceReply = false
    const notifyRealtime = realtimeUpdateListener as ((payload: unknown) => void) | null
    expect(notifyRealtime).not.toBeNull()
    notifyRealtime?.({ textReplies: true })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(voiceReplySwitch.getAttribute('aria-checked')).toBe('false')

    scRoot.unmount()
    scHost.remove()
  })

  test('shows single-row TCC permission banner via systemPermissions when permissions are missing and auto-hides once granted', async () => {
    const openedPermissionTypes: string[] = []
    let permissionsState = {
      screenRecording: 'denied',
      accessibility: 'granted',
      microphone: 'denied',
    }
    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => ({
          enabled: true,
          managedDisabled: false,
          companionEnabled: true,
          companionVoiceReply: false,
          companionDefaultInput: 'voice',
          companionAutoVoice: true,
          keepActiveOnHide: true,
        }),
        setWorkspaceOptions: async (patch: Record<string, unknown>) => ({ ok: true, settings: patch }),
        shortcutConflicts: async () => ({ states: [], borrowed: [] }),
      },
    }
    ;(domWindow as any).klaus = {
      platform: 'darwin',
      systemPermissions: {
        check: async () => ({
          platform: 'darwin',
          supported: true,
          permissions: { ...permissionsState },
        }),
        openSettings: async (type: string) => {
          openedPermissionTypes.push(type)
          return { ok: true }
        },
      },
    }

    const host = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(host)
    const root = createRoot(host as unknown as Element)
    flushSync(() => { root.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))

    const banner = host.querySelector('#screen-companion-permission-banner')
    expect(banner).not.toBeNull()
    expect(banner?.getAttribute('data-missing-permissions')).toBe('screenRecording,microphone')
    const grantBtn = host.querySelector('#screen-companion-grant-permissions') as unknown as HTMLButtonElement | null
    expect(grantBtn).not.toBeNull()
    grantBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(openedPermissionTypes).toEqual(['screenRecording'])

    // Once the user grants the missing permissions and returns focus to Klaus, the banner auto-hides
    permissionsState = {
      screenRecording: 'granted',
      accessibility: 'granted',
      microphone: 'granted',
    }
    domWindow.dispatchEvent(new domWindow.Event('focus'))
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(host.querySelector('#screen-companion-permission-banner')).toBeNull()

    root.unmount()
    host.remove()
  })

  test('supports in-place <kbd> shortcut recording, Escape cancel, modifier validation, platform badges, and conditional conflict expansion', async () => {
    const appliedShortcuts: Array<{ slot: string; accelerator: string }> = []
    let captureBegun = 0
    let captureEnded = 0
    const borrowedCalls: string[] = []
    const restoredCalls: Array<string | undefined> = []
    const activeBorrowed = new Set<string>()
    let currentStates: Array<Record<string, unknown>> = [
      { slot: 'screenCompanion', effective: 'Alt+Space', active: 'Alt+Space' },
      { slot: 'screenCompanionStop', effective: 'CommandOrControl+Shift+.', active: 'CommandOrControl+Shift+.' },
    ]

    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => ({
          enabled: true,
          managedDisabled: false,
          companionEnabled: true,
          companionVoiceReply: false,
          companionDefaultInput: 'voice',
          companionAutoVoice: true,
          keepActiveOnHide: true,
        }),
        setWorkspaceOptions: async (patch: Record<string, unknown>) => ({ ok: true, settings: patch }),
        shortcutConflicts: async () => ({
          states: currentStates,
          borrowed: [...activeBorrowed],
        }),
        applySafeShortcut: async (slot: string, accelerator: string) => {
          appliedShortcuts.push({ slot, accelerator })
          currentStates = currentStates.map(row =>
            row.slot === slot ? { slot, effective: accelerator, active: accelerator } : row,
          )
          return { ok: true }
        },
        borrowShortcut: async (src: string) => {
          borrowedCalls.push(src)
          activeBorrowed.add(src)
          return { ok: true }
        },
        restoreShortcut: async (src?: string) => {
          restoredCalls.push(src)
          if (src) activeBorrowed.delete(src)
          else activeBorrowed.clear()
          return { ok: true, restored: src ? [src] : ['raycast'] }
        },
      },
    }
    ;(domWindow as any).klaus = {
      platform: 'darwin',
      settings: {
        keymap: {
          captureBegin: async () => { captureBegun += 1 },
          captureEnd: async () => { captureEnded += 1 },
        },
      },
    }

    // 1. macOS keycap rendering + in-place <kbd> recording
    const macHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(macHost)
    const macRoot = createRoot(macHost as unknown as Element)
    flushSync(() => { macRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))

    const summonBtn = macHost.querySelector('#screen-companion-record-summon') as unknown as HTMLButtonElement
    const summonKbd = macHost.querySelector('[data-shortcut-kbd="screenCompanion"]')
    const stopKbd = macHost.querySelector('[data-shortcut-kbd="screenCompanionStop"]')
    expect(summonKbd?.textContent).toBe('⌥Space')
    expect(stopKbd?.textContent).toBe('⌘⇧.')

    // Click <kbd> button to enter recording mode, then press Escape to cancel
    flushSync(() => { summonBtn.click() })
    expect(summonBtn.getAttribute('aria-pressed')).toBe('true')
    expect(captureBegun).toBe(1)
    expect(summonKbd?.textContent).not.toBe('⌥Space')
    flushSync(() => {
      domWindow.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(summonBtn.getAttribute('aria-pressed')).toBe('false')
    expect(captureEnded).toBe(1)
    expect(summonKbd?.textContent).toBe('⌥Space')
    expect(appliedShortcuts.length).toBe(0)

    // Re-enter recording: bare key without modifier is rejected; Ctrl+Alt+Space commits in place
    flushSync(() => { summonBtn.click() })
    flushSync(() => {
      domWindow.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'k', code: 'KeyK', bubbles: true }))
    })
    expect(appliedShortcuts.length).toBe(0)
    expect(summonBtn.getAttribute('aria-pressed')).toBe('true')

    flushSync(() => {
      domWindow.dispatchEvent(
        new domWindow.KeyboardEvent('keydown', {
          key: ' ',
          code: 'Space',
          ctrlKey: true,
          altKey: true,
          bubbles: true,
        }),
      )
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(summonBtn.getAttribute('aria-pressed')).toBe('false')
    expect(appliedShortcuts).toEqual([{ slot: 'screenCompanion', accelerator: 'Ctrl+Alt+Space' }])
    expect(macHost.querySelector('[data-shortcut-kbd="screenCompanion"]')?.textContent).toBe('⌃⌥Space')
    macRoot.unmount()
    macHost.remove()

    // 2. Windows keycap formatting
    currentStates = [
      { slot: 'screenCompanion', effective: 'Alt+Space', active: 'Alt+Space' },
      { slot: 'screenCompanionStop', effective: 'CommandOrControl+Shift+.', active: 'CommandOrControl+Shift+.' },
    ]
    ;(domWindow as any).klaus = { platform: 'win32' }
    const winHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(winHost)
    const winRoot = createRoot(winHost as unknown as Element)
    flushSync(() => { winRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(winHost.querySelector('[data-shortcut-kbd="screenCompanion"]')?.textContent).toBe('Alt+Space')
    expect(winHost.querySelector('[data-shortcut-kbd="screenCompanionStop"]')?.textContent).toBe('Ctrl+Shift+.')
    winRoot.unmount()
    winHost.remove()

    // 3. Conditional conflict row expansion + Borrow / Remount / Restore flow
    ;(domWindow as any).klaus = { platform: 'darwin' }
    currentStates = [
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
    ]
    const conflictHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(conflictHost)
    const conflictRoot = createRoot(conflictHost as unknown as Element)
    flushSync(() => { conflictRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))

    const conflictRow = conflictHost.querySelector('[data-shortcut-conflict="screenCompanion"]')
    expect(conflictRow).not.toBeNull()
    const borrowBtn = conflictRow?.querySelector('button[data-borrow-source="raycast"]') as unknown as HTMLButtonElement | null
    expect(borrowBtn).not.toBeNull()
    borrowBtn?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(borrowedCalls).toEqual(['raycast'])
    conflictRoot.unmount()
    conflictHost.remove()

    // Remount after borrowing: when conflict clears while borrowed, single-row borrowed banner allows restoring
    currentStates = [
      { slot: 'screenCompanion', effective: 'Alt+Space', active: 'Alt+Space' },
    ]
    const borrowedHost = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(borrowedHost)
    const borrowedRoot = createRoot(borrowedHost as unknown as Element)
    flushSync(() => { borrowedRoot.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(borrowedHost.querySelector('[data-shortcut-conflict]')).toBeNull()
    const borrowedRow = borrowedHost.querySelector('[data-borrowed-shortcuts="true"]')
    expect(borrowedRow).not.toBeNull()
    ;(borrowedRow?.querySelector('button') as unknown as HTMLButtonElement | null)?.click()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(restoredCalls).toEqual([undefined])
    borrowedRoot.unmount()
    borrowedHost.remove()
  })

  test('toggling minimal Screen Companion switches and receiving computer_use.* broadcasts keeps mount count at 1, preserves conflict and capture state, avoids bouncing or graying unrelated switches, and rolls back on error', async () => {
    const state: Record<string, unknown> = {
      enabled: true,
      managedDisabled: false,
      companionEnabled: true,
      companionVoiceReply: false,
      companionDefaultInput: 'voice',
      companionAutoVoice: true,
      keepActiveOnHide: true,
      allowedApps: ['Notes'],
      pointerSpeed: 'fast',
      yieldOnInput: true,
      quotaGuardEnabled: true,
      quotaPausePercent: 50,
      sessionBudgetMinutes: 30,
    }

    let pendingSaveResolve: ((res: unknown) => void) | null = null
    let failNextSaveWith: Error | null = null

    ;(domWindow as any).klaus = {
      platform: 'darwin',
      settings: {
        kv: { get: async () => 'zh' },
        keymap: {
          captureBegin: async () => {},
          captureEnd: async () => {},
        },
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
        setQuotaGuard: async () => ({ ok: true, settings: { ...state } }),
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
        shortcutConflicts: async () => ({
          states: [
            {
              slot: 'screenCompanion',
              effective: 'Alt+Space',
              active: null,
              conflict: {
                source: 'input_source',
                detectedLaunchers: ['Raycast'],
                reasonEn: 'Conflicts with Raycast',
                reasonZh: '⌥Space 与 Raycast 冲突',
                suggestions: ['Control+Option+Space'],
              },
            },
          ],
          borrowed: [],
        }),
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

      const enabledSwitch = host.querySelector('#screen-companion-enabled-toggle') as unknown as HTMLButtonElement
      const voiceReplySwitch = host.querySelector('#screen-companion-voice-reply') as unknown as HTMLButtonElement
      const autoVoiceSwitch = host.querySelector('#screen-companion-auto-voice') as unknown as HTMLButtonElement
      const keepActiveSwitch = host.querySelector('#screen-companion-keep-active') as unknown as HTMLButtonElement
      const stopCaptureBtn = host.querySelector('#screen-companion-record-stop') as unknown as HTMLButtonElement
      const conflictRowBefore = host.querySelector('[data-shortcut-conflict="screenCompanion"]')

      expect(conflictRowBefore).not.toBeNull()
      flushSync(() => { stopCaptureBtn.click() })
      expect(stopCaptureBtn.getAttribute('aria-pressed')).toBe('true')

      expect(enabledSwitch.getAttribute('aria-checked')).toBe('true')
      expect(voiceReplySwitch.getAttribute('aria-checked')).toBe('false')
      expect(keepActiveSwitch.disabled).toBe(false)
      expect(autoVoiceSwitch.disabled).toBe(false)

      // Toggle Screen Companion OFF while setWorkspaceOptions stays in flight.
      flushSync(() => { enabledSwitch.click() })
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('false')
      expect(enabledSwitch.disabled).toBe(false)
      expect(voiceReplySwitch.disabled).toBe(false)
      expect(keepActiveSwitch.disabled).toBe(false)
      expect(autoVoiceSwitch.disabled).toBe(false)

      // Simulate app:preferences-changed { key: 'computer_use.enabled' } arriving mid-save (while state.companionEnabled is still true in store).
      handleAppPreferencesChanged({ key: 'computer_use.enabled' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(loadSettingsTabCalls).toBe(0)
      expect(scMountCount).toBe(1)
      expect(scUnmountCount).toBe(0)
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('false')
      expect(stopCaptureBtn.getAttribute('aria-pressed')).toBe('true')
      expect(host.querySelector('[data-shortcut-conflict="screenCompanion"]')).toBe(conflictRowBefore)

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
      expect(voiceReplySwitch.disabled).toBe(false)
      expect(keepActiveSwitch.disabled).toBe(false)
      expect(autoVoiceSwitch.disabled).toBe(false)
      expect(stopCaptureBtn.getAttribute('aria-pressed')).toBe('true')
      expect(host.querySelector('[data-shortcut-conflict="screenCompanion"]')).toBe(conflictRowBefore)

      // External updates when idle update React state silently in place without remounting or losing active conflict/capture UI.
      state.companionEnabled = true
      state.companionVoiceReply = true
      handleAppPreferencesChanged({ key: 'computer_use.companion_voice_reply' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(loadSettingsTabCalls).toBe(0)
      expect(scMountCount).toBe(1)
      expect(scUnmountCount).toBe(0)
      expect(enabledSwitch.getAttribute('aria-checked')).toBe('true')
      expect(voiceReplySwitch.getAttribute('aria-checked')).toBe('true')
      expect(stopCaptureBtn.getAttribute('aria-pressed')).toBe('true')
      expect(host.querySelector('[data-shortcut-conflict="screenCompanion"]')).toBe(conflictRowBefore)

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

  test('shows Read-aloud voice dropdown only when Voice replies is enabled, populates async local voices, commits optimistically, and rolls back on save failure', async () => {
    const savedPatches: Array<Record<string, unknown>> = []
    let failNext = false
    const state: Record<string, unknown> = {
      enabled: true,
      managedDisabled: false,
      companionEnabled: true,
      companionVoiceReply: false,
      companionVoiceName: '',
      companionDefaultInput: 'voice',
      companionAutoVoice: true,
      keepActiveOnHide: true,
    }
    ;(domWindow as any).currentLang = 'zh'
    ;(domWindow as any).klaus = { platform: 'darwin' }
    ;(domWindow as any).settingsApi = {
      computerUse: {
        get: async () => ({ ...state }),
        listVoices: async () => ({
          supported: true,
          voices: [
            { name: 'Tingting', locale: 'zh_CN' },
            { name: 'Eddy (中文（中国大陆）)', locale: 'zh_CN' },
            { name: 'Samantha', locale: 'en_US' },
          ],
        }),
        setWorkspaceOptions: async (patch: Record<string, unknown>) => {
          savedPatches.push(patch)
          if (failNext) {
            failNext = false
            throw new Error('Voice preference write failed')
          }
          Object.assign(state, patch)
          return { ok: true, settings: { ...state } }
        },
        shortcutConflicts: async () => ({ states: [], borrowed: [] }),
      },
    }

    const host = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(host)
    const root = createRoot(host as unknown as Element)
    flushSync(() => { root.render(<ScreenCompanionSettingsTab />) })
    await new Promise(resolve => setTimeout(resolve, 25))

    // Hidden while companionVoiceReply is false
    expect(host.querySelector('[data-companion-voice-name-row]')).toBeNull()
    expect(host.querySelector('#screen-companion-voice-name')).toBeNull()

    // Turn on Voice replies -> Read-aloud voice row appears immediately with system default
    const voiceReplySwitch = host.querySelector('#screen-companion-voice-reply') as unknown as HTMLButtonElement
    flushSync(() => { voiceReplySwitch.click() })
    await new Promise(resolve => setTimeout(resolve, 20))

    const voiceRow = host.querySelector('[data-companion-voice-name-row]')
    expect(voiceRow).not.toBeNull()
    expect(host.querySelector('#screen-companion-voice-name-title')?.textContent).toBe('朗读音色')
    const trigger = host.querySelector('#screen-companion-voice-name') as unknown as HTMLButtonElement
    expect(trigger).not.toBeNull()
    expect(trigger.textContent).toContain('跟随系统默认')

    // Keep zero tooltip/native-select invariants even when voice row is expanded
    expect(host.querySelector('[title]')).toBeNull()
    expect(host.querySelector('[data-klaus-tip]')).toBeNull()
    expect(host.querySelector('select')).toBeNull()
    expect(voiceRow?.querySelectorAll('p').length).toBe(1)

    // Open dropdown and select Tingting
    flushSync(() => { trigger.click() })
    const options = Array.from(
      domWindow.document.querySelectorAll('.kls-select-item'),
    ) as unknown as HTMLButtonElement[]
    expect(options.map(btn => btn.textContent)).toEqual([
      '跟随系统默认',
      'Tingting (zh-CN)',
      'Eddy (中文（中国大陆）)',
      'Samantha (en-US)',
    ])
    const tingtingOption = options.find(btn => btn.getAttribute('data-value') === 'Tingting')!
    flushSync(() => { tingtingOption.click() })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(savedPatches).toContainEqual({ companionVoiceName: 'Tingting' })
    expect(trigger.textContent).toContain('Tingting (zh-CN)')

    // Save failure rolls back optimistic voice selection to previous committed value
    failNext = true
    flushSync(() => { trigger.click() })
    const samanthaOption = Array.from(
      domWindow.document.querySelectorAll('.kls-select-item'),
    ).find(btn => btn.getAttribute('data-value') === 'Samantha') as unknown as HTMLButtonElement
    flushSync(() => { samanthaOption.click() })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(trigger.textContent).toContain('Tingting (zh-CN)')
    expect(domWindow.document.getElementById('settings-toast-viewport')?.textContent ?? '').toContain(
      'Voice preference write failed',
    )

    root.unmount()
    host.remove()
    domWindow.document.getElementById('settings-toast-viewport')?.remove()
  })
})
