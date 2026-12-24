import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { GlobalModelTierOptions } from '../../../bridge/types'
import { I18N } from '../../i18n/messages'
import { modelRetryEn, modelRetryZh, registerModelRetryMessages } from '../../i18n/model-retry-messages'
import { FeatureModelSettings } from './feature-models'
import { clearSettingsSnapshots } from './settings-snapshot'

const BASE_EN_SOURCE = readFileSync(fileURLToPath(new URL('../../i18n/messages-en.ts', import.meta.url)), 'utf8')
const BASE_ZH_SOURCE = readFileSync(fileURLToPath(new URL('../../i18n/messages-zh.ts', import.meta.url)), 'utf8')

const GLOBAL_KEYS = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'IS_REACT_ACT_ENVIRONMENT'] as const

function makeHealthyCatalog(): GlobalModelTierOptions {
  return {
    ok: true,
    sources: [
      {
        source: 'codex',
        status: 'ready',
        options: [
          { modelId: 'gpt-5.4', label: 'GPT-5.4' },
          { modelId: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
        ],
      },
      {
        source: 'custom',
        status: 'ready',
        options: [
          { modelId: 'custom-fast', label: 'Custom Fast' },
        ],
      },
    ],
    tiers: {
      high: { status: 'inherit', label: '' },
      medium: { status: 'inherit', label: '' },
      low: { status: 'inherit', label: '' },
    },
  }
}

function makeTimedOutCatalog(): GlobalModelTierOptions {
  return {
    ok: true,
    sources: [
      {
        source: 'codex',
        status: 'error',
        reasonCode: 'MODEL_CATALOG_TIMEOUT',
        reason: 'Timed out fetching Codex models after 10s',
        options: [],
      },
      {
        source: 'custom',
        status: 'ready',
        options: [
          { modelId: 'custom-fast', label: 'Custom Fast' },
        ],
      },
    ],
    tiers: {
      high: { status: 'inherit', label: '' },
      medium: { status: 'inherit', label: '' },
      low: { status: 'inherit', label: '' },
    },
  }
}

describe('feature-models in-place retry & i18n-ext isolation', () => {
  const savedGlobals = new Map<string, unknown>()
  let domWindow: Window | null = null

  beforeEach(() => {
    clearSettingsSnapshots('model-defaults:')
    registerModelRetryMessages()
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

    const w = domWindow as any
    w.currentLang = 'en'
    w.klsSelect = {
      bind(host: HTMLElement, config: { value: string; disabled?: boolean; items: Array<{ value: string; label: string }> }) {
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
  })

  afterEach(async () => {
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
    clearSettingsSnapshots('model-defaults:')
  })

  test('registers bilingual retry copy in i18n-ext without bloating messages-en/zh', () => {
    for (const key of Object.keys(modelRetryEn) as Array<keyof typeof modelRetryEn>) {
      expect(I18N.en[key]).toBe(modelRetryEn[key])
      expect(I18N.zh[key]).toBe(modelRetryZh[key])
      expect(BASE_EN_SOURCE).not.toContain(key)
      expect(BASE_ZH_SOURCE).not.toContain(key)
    }
  })

  test('shows in-place Retry when featureModels.get() fails and recovers dropdowns on click', async () => {
    let settingsCalls = 0
    const w = domWindow as any
    w.klaus = {
      settings: {
        featureModels: {
          get: async () => {
            settingsCalls++
            if (settingsCalls === 1) return { ok: false, error: 'temporary store error' }
            return { ok: true, settings: { title: 'codex:gpt-5.4-mini' } }
          },
          set: async () => ({ ok: true }),
        },
      },
    }
    w.settingsApi = {
      models: {
        tierOptions: async () => makeHealthyCatalog(),
      },
    }

    const container = domWindow!.document.createElement('div')
    domWindow!.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(<FeatureModelSettings slots={['title']} heading={false} />)
      })

      const loadError = container.querySelector('[data-feature-model-load-error]')
      expect(loadError).not.toBeNull()
      expect(loadError?.textContent).toContain(modelRetryEn.feature_models_load_failed_retry)

      const sourceTrigger = container.querySelector('#feature-model-title-source button') as HTMLButtonElement | null
      expect(sourceTrigger?.disabled).toBe(true)

      const retryBtn = container.querySelector('[data-feature-model-retry]') as HTMLButtonElement | null
      expect(retryBtn).not.toBeNull()

      await act(async () => {
        retryBtn!.click()
      })

      expect(settingsCalls).toBe(2)
      expect(container.querySelector('[data-feature-model-load-error]')).toBeNull()
      const recoveredSource = container.querySelector('#feature-model-title-source button') as HTMLButtonElement | null
      const recoveredModel = container.querySelector('#feature-model-title-model button') as HTMLButtonElement | null
      expect(recoveredSource?.disabled).toBe(false)
      expect(recoveredModel?.disabled).toBe(false)
    } finally {
      await act(async () => { root.unmount() })
    }
  })

  test('shows in-place Retry when overall tierOptions() load rejects and unlocks dropdowns after retry', async () => {
    let tierCalls = 0
    const w = domWindow as any
    w.klaus = {
      settings: {
        featureModels: {
          get: async () => ({ ok: true, settings: { title: 'codex:gpt-5.4' } }),
          set: async () => ({ ok: true }),
        },
      },
    }
    w.settingsApi = {
      models: {
        tierOptions: async () => {
          tierCalls++
          if (tierCalls === 1) throw new Error('IPC timeout')
          return makeHealthyCatalog()
        },
      },
    }

    const container = domWindow!.document.createElement('div')
    domWindow!.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(<FeatureModelSettings slots={['title']} heading={false} />)
      })

      expect(container.querySelector('[data-feature-model-load-error]')).not.toBeNull()
      const retryBtn = container.querySelector('[data-feature-model-retry]') as HTMLButtonElement | null
      expect(retryBtn).not.toBeNull()

      await act(async () => {
        retryBtn!.click()
      })

      expect(tierCalls).toBe(2)
      expect(container.querySelector('[data-feature-model-load-error]')).toBeNull()
      const modelTrigger = container.querySelector('#feature-model-title-model button') as HTMLButtonElement | null
      expect(modelTrigger?.disabled).toBe(false)
    } finally {
      await act(async () => { root.unmount() })
    }
  })

  test('surfaces per-source status=error timeout with inline Retry button and restores model dropdown on retry', async () => {
    let tierCalls = 0
    const w = domWindow as any
    w.klaus = {
      settings: {
        featureModels: {
          get: async () => ({ ok: true, settings: { memory: 'codex:gpt-5.4' } }),
          set: async () => ({ ok: true }),
        },
      },
    }
    w.settingsApi = {
      models: {
        tierOptions: async () => {
          tierCalls++
          return tierCalls === 1 ? makeTimedOutCatalog() : makeHealthyCatalog()
        },
      },
    }

    const container = domWindow!.document.createElement('div')
    domWindow!.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(<FeatureModelSettings slots={['memory']} heading={false} />)
      })

      const sourceError = container.querySelector('[data-feature-model-source-error="codex"]')
      expect(sourceError).not.toBeNull()
      expect(sourceError?.textContent).toContain('Timed out fetching Codex models after 10s')
      // Must NOT misreport a timed-out catalog as a deleted/missing model.
      expect(container.textContent).not.toContain(I18N.en.feature_model_missing)

      const disabledModelBtn = container.querySelector('#feature-model-memory-model button') as HTMLButtonElement | null
      expect(disabledModelBtn?.disabled).toBe(true)

      const retryBtn = sourceError!.querySelector('[data-feature-model-retry]') as HTMLButtonElement | null
      expect(retryBtn).not.toBeNull()

      await act(async () => {
        retryBtn!.click()
      })

      expect(tierCalls).toBe(2)
      expect(container.querySelector('[data-feature-model-source-error]')).toBeNull()
      const recoveredModelBtn = container.querySelector('#feature-model-memory-model button') as HTMLButtonElement | null
      expect(recoveredModelBtn?.disabled).toBe(false)
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})
