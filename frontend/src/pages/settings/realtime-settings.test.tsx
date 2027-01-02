import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CODEX_REALTIME_SOURCE_ID, type PetRealtimeOptions } from '../../../../contracts/desktop-pet-voice'
import type { DesktopPetApi } from '../../../bridge/pet-api'
import { petMessages } from '../../pets/messages'
import { AppshotSettings } from './appshot-settings'
import { QODER_REALTIME_SOURCE_ID } from './realtime-settings-model'
import { normalizeRealtimeOptions, RealtimeSettings, realtimeUnavailableNotice } from './realtime-settings'

const GLOBAL_KEYS = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'IS_REACT_ACT_ENVIRONMENT'] as const

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function flush(ms = 10) {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
  })
}

describe('RealtimeSettings copy and convergence', () => {
  const savedGlobals = new Map<string, unknown>()
  let domWindow: Window | null = null
  let container: HTMLDivElement | null = null
  let root: Root | null = null
  let selectCallbacks = new Map<string, (value: string) => void>()

  function setupEnvironment(opts: {
    lang?: 'en' | 'zh'
    kv?: Map<string, string>
    kvGet?: (key: string) => Promise<unknown>
    kvSet?: (key: string, value: string) => Promise<unknown>
    realtimeOptions?: (sourceId?: string) => Promise<PetRealtimeOptions>
  } = {}) {
    const kv = opts.kv ?? new Map<string, string>()
    const w = domWindow as any
    w.currentLang = opts.lang ?? 'zh'
    w.klaus = {
      settings: {
        kv: {
          get: opts.kvGet ?? (async (key: string) => kv.get(key) ?? null),
          set: opts.kvSet ?? (async (key: string, value: string) => { kv.set(key, value); return { ok: true } }),
        },
        keymap: {
          captureBegin: async () => {},
          captureEnd: async () => {},
        },
      },
      desktopPet: {
        realtimeOptions: opts.realtimeOptions ?? (async (sourceId?: string) => ({
          available: true,
          sourceId: sourceId || CODEX_REALTIME_SOURCE_ID,
          protocol: 'frameless',
          transcriptSource: 'engine',
          voices: ['cove', 'juniper'],
          defaultVoice: 'cove',
          model: 'gpt-live-1.1-codex',
        })),
      },
    }
    return { kv }
  }

  beforeEach(() => {
    selectCallbacks = new Map()
    domWindow = new Window({ url: 'http://localhost/' })
    for (const key of GLOBAL_KEYS) savedGlobals.set(key, (globalThis as any)[key])
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    ;(globalThis as any).window = domWindow
    ;(globalThis as any).document = domWindow.document
    ;(globalThis as any).HTMLElement = domWindow.HTMLElement
    ;(globalThis as any).Node = domWindow.Node
    ;(globalThis as any).Event = domWindow.Event
    ;(globalThis as any).CustomEvent = domWindow.CustomEvent

    const w = domWindow as any
    w.klsSelect = {
      bind(host: HTMLElement, config: { value: string; disabled?: boolean; items: Array<{ value: string; label: string }>; onChange?: (value: string) => void }) {
        if (host.id && config.onChange) selectCallbacks.set(host.id, config.onChange)
        host.innerHTML = ''
        const btn = domWindow!.document.createElement('button')
        btn.type = 'button'
        btn.className = 'kls-select-trigger'
        btn.disabled = Boolean(config.disabled)
        btn.setAttribute('data-value', config.value)
        btn.textContent = config.items.find(item => item.value === config.value)?.label || config.value
        host.appendChild(btn as unknown as Node)
        ;(host as any).__klsSelect = { destroy() {} }
      },
    }

    container = domWindow.document.createElement('div') as unknown as HTMLDivElement
    domWindow.document.body.appendChild(container as any)
    root = createRoot(container as unknown as HTMLElement)
  })

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount() })
      root = null
    }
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
    container = null
  })

  test('uses realtime voice loading copy in zh and en while keeping pet loading copy intact', async () => {
    expect(petMessages('zh').loading).toBe('正在加载桌宠…')
    expect(petMessages('en').loading).toBe('Loading pets…')
    expect(petMessages('zh').realtimeLoading).toBe('正在加载实时语音…')
    expect(petMessages('en').realtimeLoading).toBe('Loading realtime voice…')

    const pendingInit = deferred<string | null>()
    setupEnvironment({ lang: 'zh', kvGet: () => pendingInit.promise })

    await act(async () => {
      root!.render(<RealtimeSettings language="zh" />)
    })
    expect(container!.textContent).toContain('正在加载实时语音…')
    expect(container!.textContent).not.toContain('正在加载桌宠')

    await act(async () => {
      root!.render(<RealtimeSettings language="en" />)
    })
    expect(container!.textContent).toContain('Loading realtime voice…')
    expect(container!.textContent).not.toContain('Loading pets')

    pendingInit.resolve('')
    await flush()
  })

  test('converges from realtime loading to ready card and persists selection once', async () => {
    const pendingOptions = deferred<PetRealtimeOptions>()
    const setCalls: Array<[string, string]> = []
    const kv = new Map<string, string>()
    setupEnvironment({
      lang: 'zh',
      kv,
      kvSet: async (key, value) => {
        setCalls.push([key, value])
        kv.set(key, value)
        return { ok: true }
      },
      realtimeOptions: () => pendingOptions.promise,
    })

    await act(async () => {
      root!.render(<RealtimeSettings language="zh" />)
    })
    await flush()

    await act(async () => {
      selectCallbacks.get('realtime-source')?.(CODEX_REALTIME_SOURCE_ID)
    })
    expect(container!.textContent).toContain('正在加载实时语音…')
    expect(container!.textContent).not.toContain('正在加载桌宠')

    pendingOptions.resolve({
      available: true,
      sourceId: CODEX_REALTIME_SOURCE_ID,
      protocol: 'frameless',
      transcriptSource: 'engine',
      voices: ['cove', 'juniper'],
      defaultVoice: 'cove',
      model: 'gpt-live-1.1-codex',
    })
    await flush(30)

    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.querySelector('[data-realtime-card]')).not.toBeNull()
    expect(container!.querySelector('#realtime-model')?.textContent).toBe('gpt-live-1.1-codex')
    expect(setCalls).toEqual([
      ['desktop_pet.realtime_voice.codex', 'cove'],
      ['desktop_pet.realtime_provider', CODEX_REALTIME_SOURCE_ID],
    ])
  })

  test('converges cleanly on not-signed-in and expired-login responses without staying stuck', async () => {
    const kv = new Map<string, string>([['desktop_pet.realtime_provider', CODEX_REALTIME_SOURCE_ID]])
    setupEnvironment({
      lang: 'zh',
      kv,
      realtimeOptions: async sourceId => ({
        available: false,
        sourceId: sourceId || CODEX_REALTIME_SOURCE_ID,
        protocol: 'frameless',
        transcriptSource: 'engine',
        voices: [],
        reason: sourceId === QODER_REALTIME_SOURCE_ID
          ? 'The Qoder subscription login has expired; sign in again before starting voice'
          : 'Sign in to the selected Codex subscription before starting voice',
      }),
    })

    await act(async () => {
      root!.render(<RealtimeSettings language="zh" />)
    })
    await flush(25)

    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.textContent).toContain(petMessages('zh').realtimeSignInRequired)

    await act(async () => {
      selectCallbacks.get('realtime-source')?.(QODER_REALTIME_SOURCE_ID)
    })
    await flush(25)

    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.textContent).toContain(petMessages('zh').realtimeSignInExpired)
  })

  test('exits loading state on timeout, rejection, and malformed payload with a working retry button', async () => {
    let attempt = 0
    const kv = new Map<string, string>([['desktop_pet.realtime_provider', CODEX_REALTIME_SOURCE_ID]])
    setupEnvironment({
      lang: 'zh',
      kv,
      realtimeOptions: () => {
        attempt += 1
        if (attempt === 1) return new Promise<PetRealtimeOptions>(() => {})
        if (attempt === 2) return Promise.reject(new Error('network down'))
        if (attempt === 3) return Promise.resolve(null as unknown as PetRealtimeOptions)
        return Promise.resolve({
          available: true,
          sourceId: CODEX_REALTIME_SOURCE_ID,
          protocol: 'frameless',
          transcriptSource: 'engine',
          voices: ['cove'],
          defaultVoice: 'cove',
          model: 'gpt-live-1.1-codex',
        })
      },
    })

    await act(async () => {
      root!.render(<RealtimeSettings language="zh" optionsTimeoutMs={25} />)
    })
    await flush(60)
    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.textContent).toContain(petMessages('zh').realtimeLoadTimeout)

    const retry1 = container!.querySelector('p[role="alert"] button') as HTMLButtonElement | null
    expect(retry1).not.toBeNull()
    await act(async () => { retry1!.click() })
    await flush(30)
    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.querySelector('p[role="alert"]')?.textContent).toContain(petMessages('zh').voiceFailed)

    const retry2 = container!.querySelector('p[role="alert"] button') as HTMLButtonElement | null
    await act(async () => { retry2!.click() })
    await flush(30)
    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.querySelector('p[role="alert"]')?.textContent).toContain(petMessages('zh').realtimeLoadError)

    const retry3 = container!.querySelector('p[role="alert"] button') as HTMLButtonElement | null
    await act(async () => { retry3!.click() })
    await flush(30)
    expect(container!.querySelector('[data-realtime-card]')).not.toBeNull()
    expect(container!.querySelector('p[role="alert"]')).toBeNull()
  })

  test('initial kv load failure exits loading state and save failure does not infinite-loop', async () => {
    let initAttempt = 0
    let saveAttempts = 0
    setupEnvironment({
      lang: 'zh',
      kvGet: async () => {
        initAttempt += 1
        if (initAttempt === 1) throw new Error('kv read failed')
        return ''
      },
      kvSet: async () => {
        saveAttempts += 1
        return { ok: false }
      },
    })

    await act(async () => {
      root!.render(<RealtimeSettings language="zh" />)
    })
    await flush(25)

    expect(container!.textContent).not.toContain('正在加载实时语音…')
    expect(container!.querySelector('p[role="alert"]')?.textContent).toContain(petMessages('zh').realtimeLoadError)

    const retryInit = container!.querySelector('p[role="alert"] button') as HTMLButtonElement | null
    expect(retryInit).not.toBeNull()
    await act(async () => { retryInit!.click() })
    await flush(25)

    expect(container!.querySelector('#realtime-source')).not.toBeNull()

    await act(async () => {
      selectCallbacks.get('realtime-source')?.(CODEX_REALTIME_SOURCE_ID)
    })
    await flush(60)

    expect(saveAttempts).toBe(1)
    expect(container!.querySelector('p[role="alert"]')?.textContent).toContain(petMessages('zh').realtimeSaveError)
    expect(container!.textContent).not.toContain('无法加载桌宠')
  })

  test('AppshotSettings uses appshot copy and exits loading state on load error', async () => {
    const pendingAppshot = deferred<any>()
    const api = {
      appshotSettings: () => pendingAppshot.promise,
      updateAppshotSettings: async () => { throw new Error('boom') },
    } as unknown as DesktopPetApi
    setupEnvironment({ lang: 'zh' })

    await act(async () => {
      root!.render(<AppshotSettings api={api} language="zh" />)
    })
    expect(container!.textContent).toContain(petMessages('zh').appshotLoading)
    expect(container!.textContent).not.toContain('正在加载桌宠')

    pendingAppshot.reject(new Error('failed'))
    await flush(25)
    expect(container!.textContent).not.toContain(petMessages('zh').appshotLoading)
    expect(container!.textContent).toContain(petMessages('zh').appshotError)
    expect(container!.textContent).not.toContain('无法加载桌宠')
  })

  test('normalizeRealtimeOptions and realtimeUnavailableNotice handle edge shapes safely', () => {
    expect(normalizeRealtimeOptions(null, CODEX_REALTIME_SOURCE_ID)).toBeNull()
    expect(normalizeRealtimeOptions({ available: true }, CODEX_REALTIME_SOURCE_ID)).toEqual({
      available: true,
      sourceId: CODEX_REALTIME_SOURCE_ID,
      protocol: 'frameless',
      transcriptSource: 'engine',
      voices: [],
    })
    expect(realtimeUnavailableNotice('realtime-source-unavailable', 'en')).toEqual({
      text: petMessages('en').voiceSourceUnavailable,
      retryable: true,
    })
    expect(realtimeUnavailableNotice('Token expired', 'en')).toEqual({
      text: petMessages('en').realtimeSignInExpired,
      retryable: false,
    })
  })

  test('renders localized clarification distinguishing cloud live-call voice from Screen Companion local read-aloud voice', async () => {
    for (const lang of ['zh', 'en'] as const) {
      setupEnvironment({
        lang,
        kv: new Map<string, string>([['desktop_pet.realtime_provider', CODEX_REALTIME_SOURCE_ID]]),
        realtimeOptions: async () => ({
          available: true,
          sourceId: CODEX_REALTIME_SOURCE_ID,
          protocol: 'frameless',
          transcriptSource: 'engine',
          voices: ['marin', 'cedar'],
          defaultVoice: 'marin',
          model: 'gpt-live-1.1-codex',
        }),
      })

      await act(async () => {
        root!.render(<RealtimeSettings language={lang} />)
      })
      await flush(25)

      const hint = container!.querySelector('[data-realtime-companion-voice-hint]')
      expect(hint).not.toBeNull()
      expect(hint?.textContent).toBe(petMessages(lang).realtimeScreenCompanionVoiceNote)
    }
  })
})
