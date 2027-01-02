import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ALL_BUILTIN_MODEL_SOURCES,
  normalizeNetworkProxyConfig,
  type NetworkProxySnapshot,
} from '../../../../contracts/network-proxy-settings'
import { NetworkProxySettingsTab } from './network-proxy-card'
import { clearSettingsSnapshots } from './settings-snapshot'

const GLOBAL_KEYS = [
  'window',
  'document',
  'HTMLElement',
  'Node',
  'Event',
  'CustomEvent',
  'localStorage',
  'IS_REACT_ACT_ENVIRONMENT',
] as const

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
}

describe('NetworkProxySettingsTab instant first paint and background probe backfill', () => {
  const savedGlobals = new Map<string, unknown>()
  let domWindow: Window | null = null

  beforeEach(() => {
    domWindow = new Window({ url: 'http://localhost/' })
    for (const key of GLOBAL_KEYS) {
      savedGlobals.set(key, (globalThis as any)[key])
    }
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    ;(globalThis as any).window = domWindow
    ;(globalThis as any).document = domWindow.document
    ;(globalThis as any).HTMLElement = domWindow.HTMLElement
    ;(globalThis as any).Node = domWindow.Node
    ;(globalThis as any).Event = domWindow.Event
    ;(globalThis as any).CustomEvent = domWindow.CustomEvent
    ;(globalThis as any).localStorage = domWindow.localStorage
    clearSettingsSnapshots('network-proxy')
    ;(domWindow as any).currentLang = 'zh'
  })

  afterEach(async () => {
    clearSettingsSnapshots('network-proxy')
    if (domWindow) {
      await domWindow.happyDOM.close()
      domWindow = null
    }
    for (const key of GLOBAL_KEYS) {
      const value = savedGlobals.get(key)
      if (value === undefined) delete (globalThis as any)[key]
      else (globalThis as any)[key] = value
    }
    savedGlobals.clear()
  })

  test('renders proxy switches and all built-in model sources immediately while slow OS/TUN and 15-source probes hang', async () => {
    const slowFullSnapshot = createDeferred<NetworkProxySnapshot>()
    const slowModelsList = createDeferred<Array<{ baseUrl?: string; useProxy?: boolean }>>()
    let scanLocalCalls = 0

    const fastSnapshot: NetworkProxySnapshot = {
      ok: true,
      config: normalizeNetworkProxyConfig({
        mode: 'system',
        failClosed: true,
        sourceOverrides: { qoder: true },
        hasPassword: true,
      }),
      system: { detected: false, bypass: [], tunActive: false, tunInterfaces: [] },
      protection: { failClosed: true, armed: false, blocked: false },
      connectedSources: {},
      internationalSources: [],
      systemPending: true,
    }

    ;(domWindow as any).klaus = {
      settings: {
        networkProxy: {
          get: (opts?: { localOnly?: boolean }) =>
            opts?.localOnly ? Promise.resolve(fastSnapshot) : slowFullSnapshot.promise,
          scanLocal: async () => {
            scanLocalCalls += 1
            return { ok: true, candidates: [] }
          },
          set: async () => fastSnapshot,
        },
        models: {
          list: () => slowModelsList.promise,
        },
      },
    }

    const rawContainer = domWindow!.document.createElement('div')
    domWindow!.document.body.appendChild(rawContainer)
    const container = rawContainer as unknown as HTMLElement
    const root = createRoot(container)

    // Synchronous frame-0 render before ANY promise settles: never blank / null.
    act(() => {
      root.render(<NetworkProxySettingsTab />)
    })

    expect(container.querySelector('#klaus-network-proxy-root')).not.toBeNull()
    expect(container.querySelector('#klaus-proxy-enable-switch')).not.toBeNull()
    for (const source of ALL_BUILTIN_MODEL_SOURCES) {
      expect(container.querySelector(`[data-proxy-source-tile="${source}"] input[type="checkbox"]`)).not.toBeNull()
    }

    // Flush fast localOnly microtask while slowFullSnapshot and slowModelsList stay hung.
    await act(async () => {
      await Promise.resolve()
    })

    const qoderSwitch = container.querySelector('[data-proxy-source-tile="qoder"] input[type="checkbox"]') as HTMLInputElement
    expect(qoderSwitch?.checked).toBe(true)
    expect(container.querySelector('[data-proxy-system-detecting]')).not.toBeNull()
    expect(container.querySelector('[data-proxy-system-missing]')).toBeNull()
    expect(scanLocalCalls).toBe(0)
    expect(container.querySelector('[data-proxy-tun-banner]')).toBeNull()

    // Now resolve the slow background probes: TUN interface and connected source badge backfill smoothly.
    await act(async () => {
      slowFullSnapshot.resolve({
        ...fastSnapshot,
        systemPending: undefined,
        system: { detected: false, bypass: [], tunActive: true, tunInterfaces: ['utun4'] },
        connectedSources: { subscription: true },
        internationalSources: ['bailian'],
      })
      slowModelsList.resolve([
        { baseUrl: 'https://api.openai.com/v1' },
        { baseUrl: 'https://api.deepseek.com/anthropic' },
      ])
    })

    expect(container.querySelector('[data-proxy-system-detecting]')).toBeNull()
    expect(container.querySelector('[data-proxy-tun-banner]')?.textContent).toContain('utun4')
    expect(container.querySelector('[data-proxy-source-tile="subscription"]')?.textContent).toContain('已连接')
    expect(container.querySelector('[data-proxy-intl-badge="bailian"]')).not.toBeNull()

    await act(async () => {
      root.unmount()
    })
  })
})
