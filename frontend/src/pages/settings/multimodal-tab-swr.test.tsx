import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { EffectiveMediaModelCatalog, MediaModelKind } from '../../../../contracts/effective-media-models'
import { MultimodalSettingsTab } from './multimodal-tab'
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

function buildFastCatalog(kind: MediaModelKind): EffectiveMediaModelCatalog {
  if (kind === 'image') {
    const current = { source: 'codex', modelId: 'gpt-image-2.6-sunburst' }
    return {
      ok: true,
      selection: 'codex',
      current,
      currentBySource: {
        none: { source: 'none', modelId: '' },
        codex: current,
        qwenwork: { source: 'qwenwork', modelId: 'open-image-2' },
      },
      options: [
        { source: 'none', modelId: '', available: true, selectable: true, connected: true },
        { source: 'codex', modelId: 'gpt-image-2.6-sunburst', available: false, selectable: true },
        { source: 'qwenwork', modelId: 'open-image-2', available: false, selectable: true },
        { source: 'qwenwork', modelId: 'banana-image-2', available: false, selectable: true },
      ],
    }
  }
  if (kind === 'audio') {
    const current = { source: 'minimax', modelId: 'speech-2.8-hd' }
    return {
      ok: true,
      selection: 'minimax',
      current,
      currentBySource: {
        none: { source: 'none', modelId: '' },
        minimax: current,
        bailian: { source: 'bailian', modelId: 'qwen-audio-3.0-tts-plus' },
      },
      options: [
        { source: 'none', modelId: '', available: true, connected: true },
        { source: 'minimax', modelId: 'speech-2.8-turbo', label: 'speech-2.8-turbo', available: false, selectable: true },
        { source: 'minimax', modelId: 'speech-2.8-hd', label: 'speech-2.8-hd', available: false, selectable: true },
        { source: 'bailian', modelId: 'qwen-audio-3.0-tts-plus', label: 'qwen-audio-3.0-tts-plus', available: false, selectable: true },
      ],
    }
  }
  if (kind === 'music') {
    const current = { source: 'qwenwork', modelId: 'minimax-music-2.5' }
    return {
      ok: true,
      selection: 'qwenwork',
      current,
      currentBySource: {
        none: { source: 'none', modelId: '' },
        qwenwork: current,
      },
      options: [
        { source: 'none', modelId: '', available: true, selectable: true, connected: true },
        { source: 'qwenwork', modelId: 'minimax-music-2.5', available: false, selectable: true },
      ],
    }
  }
  const current = { source: 'workbuddy', modelId: 'kling-v3-t2v' }
  return {
    ok: true,
    selection: 'workbuddy',
    current,
    currentBySource: {
      none: { source: 'none', modelId: '' },
      workbuddy: current,
    },
    options: [
      { source: 'none', modelId: '', available: true, selectable: true, connected: true },
      { source: 'workbuddy', modelId: 'kling-v3-t2v', available: false, selectable: true },
      { source: 'workbuddy', modelId: 'seedance-2.5', available: false, selectable: true },
    ],
  }
}

describe('MultimodalSettingsTab stale-while-revalidate and two-row card stability', () => {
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
    clearSettingsSnapshots('effective-models:')

    const w = domWindow as any
    w.currentLang = 'zh'
    const bindSelect = (
      host: HTMLElement,
      config: { value: string; disabled?: boolean; items: Array<{ value: string; label: string }> },
    ) => {
      host.innerHTML = ''
      const btn = domWindow!.document.createElement('button')
      btn.type = 'button'
      btn.className = 'kls-select-trigger'
      btn.disabled = Boolean(config.disabled)
      btn.setAttribute('data-value', config.value)
      btn.setAttribute('data-items', config.items.map(item => item.value).join(','))
      btn.textContent = config.items.find(item => item.value === config.value)?.label || config.value
      host.appendChild(btn as unknown as Node)
      ;(host as any).__klsSelect = { getValue: () => config.value, destroy() {} }
    }
    w.klsSelect = { bind: bindSelect }
    w.klsModelSourceSelect = { bind: bindSelect }
  })

  afterEach(async () => {
    clearSettingsSnapshots('effective-models:')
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

  test('renders two-row cards immediately while slow image and speech probes hang, then updates availability in place', async () => {
    const slowImage = createDeferred<EffectiveMediaModelCatalog>()
    const slowAudio = createDeferred<EffectiveMediaModelCatalog>()

    ;(domWindow as any).klaus = {
      settings: {
        imageSelection: {
          get: (opts?: { localOnly?: boolean }) =>
            opts?.localOnly ? Promise.resolve(buildFastCatalog('image')) : slowImage.promise,
          set: async () => ({ ok: true }),
        },
        audioSelection: {
          get: (opts?: { localOnly?: boolean }) =>
            opts?.localOnly ? Promise.resolve(buildFastCatalog('audio')) : slowAudio.promise,
          set: async () => ({ ok: true }),
        },
        musicSelection: {
          get: () => Promise.resolve(buildFastCatalog('music')),
          set: async () => ({ ok: true }),
        },
        videoSelection: {
          get: () => Promise.resolve(buildFastCatalog('video')),
          set: async () => ({ ok: true }),
        },
      },
    }

    const rawContainer = domWindow!.document.createElement('div')
    domWindow!.document.body.appendChild(rawContainer)
    const container = rawContainer as unknown as HTMLElement
    const root = createRoot(container)

    // Synchronous mount before even fast promises settle: all four cards already use two-row card layout.
    await act(async () => {
      root.render(<MultimodalSettingsTab />)
    })

    for (const kind of ['image', 'audio', 'music', 'video'] as const) {
      const card = container.querySelector(`[data-effective-media-model="${kind}"]`)
      expect(card?.getAttribute('data-effective-media-layout')).toBe('card')
      expect(card?.querySelectorAll('.pref-row').length).toBe(2)
    }

    // While slowImage and slowAudio remain unresolved, fast local configuration is already visible and interactive.
    const imageSourceBtn = container.querySelector('#tier-image-select .kls-select-trigger') as HTMLButtonElement
    const imageStaticModel = container.querySelector('#tier-image-select-model[data-effective-media-static]')
    expect(imageSourceBtn?.getAttribute('data-value')).toBe('codex')
    expect(imageSourceBtn?.disabled).toBe(false)
    expect(imageStaticModel?.textContent?.trim()).toBe('gpt-image-2.6-sunburst')

    const audioSourceBtn = container.querySelector('#tier-audio-select .kls-select-trigger') as HTMLButtonElement
    const audioModelBtn = container.querySelector('#tier-audio-select-model .kls-select-trigger') as HTMLButtonElement
    expect(audioSourceBtn?.getAttribute('data-value')).toBe('minimax')
    expect(audioSourceBtn?.disabled).toBe(false)
    expect(audioModelBtn?.getAttribute('data-value')).toBe('speech-2.8-hd')
    expect(audioModelBtn?.disabled).toBe(false)
    expect(container.textContent?.includes('加载中...')).toBe(false)

    // Resolve the slow background speech probe with newly discovered connected sources (cursor + workbuddy).
    const fullAudio = buildFastCatalog('audio')
    fullAudio.options.push(
      { source: 'cursor', modelId: '', available: true, connected: true },
      { source: 'workbuddy', modelId: '', available: true, connected: true },
    )
    await act(async () => {
      slowAudio.resolve(fullAudio)
      slowImage.resolve({
        ...buildFastCatalog('image'),
        options: buildFastCatalog('image').options.map(opt => ({ ...opt, available: true, connected: true })),
      })
    })

    const refreshedAudioSourceBtn = container.querySelector('#tier-audio-select .kls-select-trigger') as HTMLButtonElement
    expect(refreshedAudioSourceBtn?.getAttribute('data-value')).toBe('minimax')
    expect(refreshedAudioSourceBtn?.getAttribute('data-items')?.split(',')).toContain('workbuddy')
    expect(refreshedAudioSourceBtn?.getAttribute('data-items')?.split(',')).toContain('cursor')
    expect(container.querySelector('[data-effective-media-model="audio"]')?.getAttribute('data-effective-media-layout')).toBe('card')

    await act(async () => {
      root.unmount()
    })
  })

  test('hydrates synchronously from persisted localStorage mirror on cold remount before any IPC settles', () => {
    domWindow!.localStorage.setItem(
      'klaus_effective_media_catalog_v1:image',
      JSON.stringify(buildFastCatalog('image')),
    )
    domWindow!.localStorage.setItem(
      'klaus_effective_media_catalog_v1:audio',
      JSON.stringify(buildFastCatalog('audio')),
    )

    const never = new Promise<EffectiveMediaModelCatalog>(() => {})
    ;(domWindow as any).klaus = {
      settings: {
        imageSelection: { get: () => never, set: async () => ({ ok: true }) },
        audioSelection: { get: () => never, set: async () => ({ ok: true }) },
        musicSelection: { get: () => never, set: async () => ({ ok: true }) },
        videoSelection: { get: () => never, set: async () => ({ ok: true }) },
      },
    }

    const rawContainer = domWindow!.document.createElement('div')
    domWindow!.document.body.appendChild(rawContainer)
    const container = rawContainer as unknown as HTMLElement
    const root = createRoot(container)
    act(() => {
      root.render(<MultimodalSettingsTab />)
    })

    // Synchronous frame-0 paint with every IPC promise hung forever:
    const imageSourceBtn = container.querySelector('#tier-image-select .kls-select-trigger') as HTMLButtonElement
    const audioModelBtn = container.querySelector('#tier-audio-select-model .kls-select-trigger') as HTMLButtonElement
    expect(imageSourceBtn?.getAttribute('data-value')).toBe('codex')
    expect(container.querySelector('#tier-image-select-model')?.textContent?.trim()).toBe('gpt-image-2.6-sunburst')
    expect(audioModelBtn?.getAttribute('data-value')).toBe('speech-2.8-hd')
    // Music and video have no persisted history here, yet still render two-row cards without collapsing.
    expect(container.querySelector('[data-effective-media-model="music"]')?.querySelectorAll('.pref-row').length).toBe(2)
    expect(container.querySelector('[data-effective-media-model="video"]')?.querySelectorAll('.pref-row').length).toBe(2)

    act(() => {
      root.unmount()
    })
  })
})
