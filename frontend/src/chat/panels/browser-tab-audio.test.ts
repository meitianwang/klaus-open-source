import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { JsxEmit, ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { createStore } from 'zustand/vanilla'
import * as remoteCapabilities from '../remote-surface-capabilities'
import {
  browserMuteText,
  resolveBrowserMuteLocale,
} from '../../i18n/browser-mute-messages'
import {
  BROWSER_TAB_MUTED_ICON,
  BROWSER_TAB_SPEAKER_ICON,
  browserTabAudioAriaLabel,
  browserTabAudioIcon,
  browserTabMuteMenuLabel,
  hasBrowserTabAudioControl,
} from './browser-tab-audio'
import * as browserTabAudio from './browser-tab-audio'
import * as sideTaskCrossRef from './side-task-cross-reference'

const script = transpileModule(
  `${readFileSync(new URL('./panel-tabs.tsx', import.meta.url), 'utf8')}\n;({ store, buildContextItems, find });`,
  { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX } },
).outputText

function loadPanelTabsHarness() {
  let currentSessionId: string | null = 'session-audio'
  const tabsCalls: Array<Record<string, unknown>> = []
  const toasts: string[] = []
  let nextTabsReply: Record<string, unknown> = { ok: true }
  const storage = new Map<string, string>()

  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
  }

  const artifactsPanel = {
    attrs: { 'data-mode': 'browser' } as Record<string, string>,
    classes: new Set<string>(),
    getAttribute(name: string) { return this.attrs[name] ?? null },
    setAttribute(name: string, val: string) { this.attrs[name] = val },
    classList: {
      contains(name: string) { return artifactsPanel.classes.has(name) },
      add(name: string) { artifactsPanel.classes.add(name) },
      remove(name: string) { artifactsPanel.classes.delete(name) },
      toggle(name: string, force?: boolean) {
        const next = force === undefined ? !artifactsPanel.classes.has(name) : force
        if (next) artifactsPanel.classes.add(name)
        else artifactsPanel.classes.delete(name)
        return next
      },
    },
  }

  const windowObj: Record<string, any> = {
    currentLang: 'zh',
    localStorage,
    getCurrentSessionId: () => currentSessionId,
    isCurrentSessionBot: () => false,
    tt: (key: string) => key,
    showToast: (msg: string) => { toasts.push(msg) },
    klaus: {
      browserUse: {
        tabs: async (payload: Record<string, unknown>) => {
          tabsCalls.push(payload)
          return nextTabsReply
        },
      },
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
  }

  const documentObj: Record<string, any> = {
    body: { classList: { toggle() {}, contains: () => false } },
    getElementById: (id: string) => (id === 'artifacts-panel' ? artifactsPanel : null),
    addEventListener() {},
    removeEventListener() {},
  }

  const imports: Record<string, unknown> = {
    '../remote-surface-capabilities': remoteCapabilities,
    react: {}, 'react/jsx-runtime': {}, 'react-dom': {}, 'react-dom/client': {}, zustand: {},
    'zustand/vanilla': { createStore },
    '../../app/window-state': { windowStateKey: (k: string) => k },
    '../../icons/registry': { icon: () => '' },
    '../subagent-avatar': {}, '../subagent-identity': {},
    '../subagent-state': { subscribeSubagents() {} },
    './panels.module.css': {},
    './side-task-cross-reference': sideTaskCrossRef,
    './browser-tab-audio': browserTabAudio,
    '../../app/floating-position': { autoUpdateFloating: () => ({ update() { return null }, dispose() {} }), ensureFloatingRoot: () => null, isInsideFloatingTarget: () => false, positionFloatingAtPoint: () => null },
  }

  const exportsObj: Record<string, unknown> = {}
  const exported = runInNewContext(script, {
    window: windowObj,
    document: documentObj,
    localStorage,
    CustomEvent: class CustomEvent { constructor(public type: string) {} },
    URL,
    console,
    setTimeout,
    clearTimeout,
    require: (spec: string) => {
      if (!(spec in imports)) throw new Error(`Unexpected import: ${spec}`)
      return imports[spec]
    },
    exports: exportsObj,
    module: { exports: exportsObj },
  }) as {
    store: { getState: () => any }
    buildContextItems: (tab: any) => Array<{ label: string; separated?: boolean; run: () => Promise<unknown> | unknown }>
    find: (kind: string, key: string) => any
  }

  return {
    api: windowObj.KlausPanelTabs,
    windowObj,
    tabsCalls,
    toasts,
    getSnapshot: () => exported.store.getState(),
    buildContextItems: exported.buildContextItems,
    find: exported.find,
    setNextTabsReply: (reply: Record<string, unknown>) => { nextTabsReply = reply },
    setSessionId: (id: string | null) => { currentSessionId = id },
  }
}

describe('browser tab audio helpers and bilingual copy', () => {
  test('returns zh and en labels for context menu and accessible tab controls', () => {
    expect(resolveBrowserMuteLocale('zh-CN')).toBe('zh')
    expect(resolveBrowserMuteLocale('en-US')).toBe('en')

    expect(browserMuteText('mute_tab_menu', undefined, 'zh')).toBe('静音标签页')
    expect(browserMuteText('unmute_tab_menu', undefined, 'zh')).toBe('取消静音标签页')
    expect(browserMuteText('mute_tab_menu', undefined, 'en')).toBe('Mute tab')
    expect(browserMuteText('unmute_tab_menu', undefined, 'en')).toBe('Unmute tab')

    expect(browserTabMuteMenuLabel(false, 'zh')).toBe('静音标签页')
    expect(browserTabMuteMenuLabel(true, 'zh')).toBe('取消静音标签页')
    expect(browserTabMuteMenuLabel(false, 'en')).toBe('Mute tab')
    expect(browserTabMuteMenuLabel(true, 'en')).toBe('Unmute tab')

    expect(browserTabAudioAriaLabel({ kind: 'browser', title: 'Music', muted: false, audible: true }, 'zh')).toBe('静音标签页：Music')
    expect(browserTabAudioAriaLabel({ kind: 'browser', title: 'Music', muted: true, audible: false }, 'en')).toBe('Unmute tab: Music')
  })

  test('renders audio controls only for live muted or audible browser tabs and selects the matching glyph', () => {
    expect(hasBrowserTabAudioControl({ kind: 'browser', title: 'Silent', muted: false, audible: false })).toBe(false)
    expect(hasBrowserTabAudioControl({ kind: 'browser', title: 'Playing', muted: false, audible: true })).toBe(true)
    expect(hasBrowserTabAudioControl({ kind: 'browser', title: 'Muted', muted: true, audible: false })).toBe(true)
    expect(hasBrowserTabAudioControl({ kind: 'browser', title: 'Restored', pending: true, muted: true, audible: true })).toBe(false)
    expect(hasBrowserTabAudioControl({ kind: 'workspace', title: 'Files', muted: true, audible: true })).toBe(false)

    expect(browserTabAudioIcon(false)).toBe(BROWSER_TAB_SPEAKER_ICON)
    expect(browserTabAudioIcon(true)).toBe(BROWSER_TAB_MUTED_ICON)
  })
})

describe('panel-tabs browser audio synchronization, context menu, and mute dispatch', () => {
  test('syncBrowserTabs projects muted and audible states onto tab views and exposes bilingual context menu toggle', async () => {
    const h = loadPanelTabsHarness()
    h.api.syncBrowserTabs([
      { id: 'iab-1', url: 'https://video.example', title: 'Video', muted: false, audible: true },
      { id: 'iab-2', url: 'https://agent.example', title: 'Agent Page', muted: true, audible: false },
      { id: 'iab-3', url: 'https://docs.example', title: 'Docs', muted: false, audible: false },
    ], 'iab-1')

    const browserTabs = h.getSnapshot().tabs.filter((t: any) => t.kind === 'browser')
    expect(browserTabs.map((t: any) => ({ key: t.key, muted: t.muted, audible: t.audible }))).toEqual([
      { key: 'iab-1', muted: false, audible: true },
      { key: 'iab-2', muted: true, audible: false },
      { key: 'iab-3', muted: false, audible: false },
    ])

    // Context menu labels reflect current mute state in zh and en.
    const prevLang = (globalThis as { window?: { currentLang?: string } }).window?.currentLang
    const hadWindow = 'window' in globalThis
    if (!hadWindow) (globalThis as any).window = h.windowObj
    try {
      ;(globalThis as any).window.currentLang = 'zh'
      const zhUnmutedMenu = h.buildContextItems(h.find('browser', 'iab-1'))
      expect(zhUnmutedMenu[0]?.label).toBe('静音标签页')
      expect(zhUnmutedMenu[1]?.separated).toBe(true)

      const zhMutedMenu = h.buildContextItems(h.find('browser', 'iab-2'))
      expect(zhMutedMenu[0]?.label).toBe('取消静音标签页')

      ;(globalThis as any).window.currentLang = 'en'
      const enUnmutedMenu = h.buildContextItems(h.find('browser', 'iab-1'))
      expect(enUnmutedMenu[0]?.label).toBe('Mute tab')
      const enMutedMenu = h.buildContextItems(h.find('browser', 'iab-2'))
      expect(enMutedMenu[0]?.label).toBe('Unmute tab')

      // Running the context menu item dispatches the mute toggle IPC.
      h.setNextTabsReply({
        ok: true,
        state: {
          tabId: 'iab-1',
          tabs: [
            { id: 'iab-1', url: 'https://video.example', title: 'Video', muted: true, audible: true },
            { id: 'iab-2', url: 'https://agent.example', title: 'Agent Page', muted: true, audible: false },
            { id: 'iab-3', url: 'https://docs.example', title: 'Docs', muted: false, audible: false },
          ],
        },
      })
      await enUnmutedMenu[0].run()
      expect(h.tabsCalls).toEqual([{ action: 'mute', tabId: 'iab-1', muted: true }])
      expect(h.find('browser', 'iab-1').muted).toBe(true)
    } finally {
      if (!hadWindow) delete (globalThis as any).window
      else (globalThis as any).window.currentLang = prevLang
    }
  })

  test('setBrowserTabMuted dispatches browser-use:tabs mute action, reconciles reply state, and surfaces host errors', async () => {
    const h = loadPanelTabsHarness()
    h.api.syncBrowserTabs([
      { id: 'iab-1', url: 'https://video.example', title: 'Video', muted: false, audible: true },
    ], 'iab-1')

    h.setNextTabsReply({
      ok: true,
      state: {
        tabId: 'iab-1',
        tabs: [{ id: 'iab-1', url: 'https://video.example', title: 'Video', muted: true, audible: true }],
      },
    })
    const ok = await h.api.setBrowserTabMuted('iab-1', true)
    expect(ok).toBe(true)
    expect(h.tabsCalls).toEqual([{ action: 'mute', tabId: 'iab-1', muted: true }])
    const tab = h.getSnapshot().tabs.find((t: any) => t.kind === 'browser' && t.key === 'iab-1')
    expect(tab.muted).toBe(true)

    h.setNextTabsReply({ ok: false, error: 'Tab iab-1 does not exist.' })
    const failed = await h.api.setBrowserTabMuted('iab-1', false)
    expect(failed).toBe(false)
    expect(h.toasts).toEqual(['Tab iab-1 does not exist.'])
  })
})
