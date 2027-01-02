import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const rootProperties = new Map<string, string>()
const preferences = new Map<string, unknown>()
const previousGlobals = new Map<string, PropertyDescriptor | undefined>()
const appWindow: any = {
  klaus: { settings: { kv: { get: async (key: string) => preferences.get(key) ?? null } } },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  dispatchEvent() {},
}

beforeAll(async () => {
  for (const [key, value] of Object.entries({
    window: appWindow,
    navigator: { platform: 'MacIntel' },
    document: {
      documentElement: {
        style: { setProperty: (name: string, value: string) => rootProperties.set(name, value) },
        dataset: {},
        classList: { toggle() {} },
        setAttribute() {},
      },
      querySelectorAll: () => [],
    },
  })) {
    previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  await import('./i18n')
  await appWindow.loadPreferences()
})

afterAll(() => {
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

describe('appearance preference application', () => {
  test('missing saved sizes load desktop defaults instead of minimum values', async () => {
    preferences.clear()
    await appWindow.loadPreferences()
    expect(rootProperties.get('--text-body')).toBe('14px')
    expect(rootProperties.get('--text-small')).toBe('13px')
    expect(rootProperties.get('--code-font-size')).toBe('13px')
    expect(rootProperties.get('--leading-mcp-entry-name')).toBe('19px')
    expect(rootProperties.get('--leading-mcp-entry-desc')).toBe('16px')
    expect(rootProperties.get('--fg')).toBe('#dfdfdf')
    expect(rootProperties.get('--fg-secondary')).toBe('rgba(255, 255, 255, 0.7)')
    expect(rootProperties.get('--fg-tertiary')).toBe('rgba(255, 255, 255, 0.5)')
  })

  test('explicit font choices survive loading and scale the entire UI', async () => {
    preferences.set('appearance.ui_font_size', '16')
    preferences.set('appearance.code_font_size', '12')
    await appWindow.loadPreferences()
    expect(rootProperties.get('--text-body')).toBe('16px')
    expect(rootProperties.get('--text-display')).toBe('32px')
    expect(rootProperties.get('--code-font-size')).toBe('12px')
    expect(rootProperties.get('--leading-mcp-entry-name')).toBe('22px')
    expect(rootProperties.get('--leading-mcp-entry-desc')).toBe('19px')
  })

  test('legacy saved code theme ids are ignored and default theme colors stay active', async () => {
    preferences.set('appearance.dark.code_theme_id', 'catppuccin')
    await appWindow.loadPreferences()
    expect(rootProperties.get('--fg')).toBe('#dfdfdf')
    expect(rootProperties.get('--fg-secondary')).toBe('rgba(255, 255, 255, 0.7)')
  })

  test('desktop.networkProxy preference broadcast notifies in place without remounting settings tab', async () => {
    const { handleAppPreferencesChanged } = await import('./i18n')
    const dispatched: Event[] = []
    let loadSettingsCalls = 0
    let kvReads = 0
    const prevDispatch = appWindow.dispatchEvent
    const prevKvGet = appWindow.klaus.settings.kv.get
    appWindow.settingsVisible = true
    appWindow.currentSettingsTab = 'networkProxy'
    appWindow.loadSettingsTab = () => { loadSettingsCalls += 1 }
    appWindow.dispatchEvent = (event: Event) => { dispatched.push(event) }
    appWindow.klaus.settings.kv.get = async (key: string) => {
      kvReads += 1
      return preferences.get(key) ?? null
    }
    try {
      handleAppPreferencesChanged({ key: 'desktop.networkProxy' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(loadSettingsCalls).toBe(0)
      expect(kvReads).toBe(0)
      expect(dispatched).toHaveLength(1)
      expect(dispatched[0]?.type).toBe('klaus:network-proxy-changed')
      expect((dispatched[0] as CustomEvent<{ external?: boolean }>).detail).toEqual({ external: true })
    } finally {
      appWindow.dispatchEvent = prevDispatch
      appWindow.klaus.settings.kv.get = prevKvGet
      appWindow.settingsVisible = false
      delete appWindow.currentSettingsTab
      delete appWindow.loadSettingsTab
    }
  })

  test('realtime voice preference broadcasts notify in place without remounting the voice settings tab', async () => {
    const { handleAppPreferencesChanged } = await import('./i18n')
    const dispatched: Event[] = []
    let loadSettingsCalls = 0
    let kvReads = 0
    const prevDispatch = appWindow.dispatchEvent
    const prevKvGet = appWindow.klaus.settings.kv.get
    appWindow.settingsVisible = true
    appWindow.currentSettingsTab = 'voiceInput'
    appWindow.loadSettingsTab = () => { loadSettingsCalls += 1 }
    appWindow.dispatchEvent = (event: Event) => { dispatched.push(event) }
    appWindow.klaus.settings.kv.get = async (key: string) => {
      kvReads += 1
      return preferences.get(key) ?? null
    }
    try {
      handleAppPreferencesChanged({ key: 'desktop_pet.realtime_voice.codex' })
      handleAppPreferencesChanged({ key: 'desktop_pet.realtime_provider' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(loadSettingsCalls).toBe(0)
      expect(kvReads).toBe(0)
      expect(dispatched).toHaveLength(2)
      expect(dispatched.map(event => event.type)).toEqual([
        'klaus:realtime-settings-changed',
        'klaus:realtime-settings-changed',
      ])
      expect(dispatched.map(event => (event as CustomEvent<{ key?: string; external?: boolean }>).detail)).toEqual([
        { key: 'desktop_pet.realtime_voice.codex', external: true },
        { key: 'desktop_pet.realtime_provider', external: true },
      ])
    } finally {
      appWindow.dispatchEvent = prevDispatch
      appWindow.klaus.settings.kv.get = prevKvGet
      appWindow.settingsVisible = false
      delete appWindow.currentSettingsTab
      delete appWindow.loadSettingsTab
    }
  })

  test('computer_use.enabled preference broadcasts notify in place without remounting Screen Companion or Computer Use settings tabs', async () => {
    const { handleAppPreferencesChanged } = await import('./i18n')
    const dispatched: Event[] = []
    let loadSettingsCalls = 0
    let kvReads = 0
    const prevDispatch = appWindow.dispatchEvent
    const prevKvGet = appWindow.klaus.settings.kv.get
    appWindow.settingsVisible = true
    appWindow.loadSettingsTab = () => { loadSettingsCalls += 1 }
    appWindow.dispatchEvent = (event: Event) => { dispatched.push(event) }
    appWindow.klaus.settings.kv.get = async (key: string) => {
      kvReads += 1
      return preferences.get(key) ?? null
    }
    try {
      appWindow.currentSettingsTab = 'screenCompanion'
      handleAppPreferencesChanged({ key: 'computer_use.enabled' })
      appWindow.currentSettingsTab = 'computerUse'
      handleAppPreferencesChanged({ key: 'computer_use.enabled' })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(loadSettingsCalls).toBe(0)
      expect(kvReads).toBe(0)
      expect(dispatched).toHaveLength(2)
      expect(dispatched.map(event => event.type)).toEqual([
        'klaus:computer-use-settings-changed',
        'klaus:computer-use-settings-changed',
      ])
      expect(dispatched.map(event => (event as CustomEvent<{ key?: string; external?: boolean }>).detail)).toEqual([
        { key: 'computer_use.enabled', external: true },
        { key: 'computer_use.enabled', external: true },
      ])
    } finally {
      appWindow.dispatchEvent = prevDispatch
      appWindow.klaus.settings.kv.get = prevKvGet
      appWindow.settingsVisible = false
      delete appWindow.currentSettingsTab
      delete appWindow.loadSettingsTab
    }
  })

  test('unexempted external preference writes reload the active settings tab at most once instead of twice', async () => {
    const { handleAppPreferencesChanged } = await import('./i18n')
    const loadedTabs: string[] = []
    appWindow.settingsVisible = true
    appWindow.loadSettingsTab = (tab: string) => { loadedTabs.push(tab) }
    try {
      appWindow.currentSettingsTab = 'instructions'
      handleAppPreferencesChanged({ key: 'instructions' })
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(loadedTabs).toEqual(['instructions'])

      loadedTabs.length = 0
      appWindow.currentSettingsTab = 'runtime'
      handleAppPreferencesChanged({ key: 'klaus.sandbox' })
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(loadedTabs).toEqual([])
    } finally {
      appWindow.settingsVisible = false
      delete appWindow.currentSettingsTab
      delete appWindow.loadSettingsTab
    }
  })
})
