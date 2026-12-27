import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  isBotWorkerModelReference,
  normalizeStoredBotWorkerModel,
  parseBotWorkerModelInput,
  splitBotWorkerModelReference,
} from '../../../../shared/bots'
import type { GlobalModelTierOptions } from '../../../bridge/types'
import { botsEn, botsZh } from '../../i18n/bots-messages'
import { modelRetryEn } from '../../i18n/model-retry-messages'
import { BotRightPanel } from './BotRightPanel'
import {
  BotWorkerModelPicker,
  parseBotWorkerModelDraft,
  resetBotWorkerModelCatalogCacheForTests,
  resolveBotWorkerModelDraft,
  shouldCacheBotWorkerModelCatalog,
  supportedBotModelThinkingLevels,
} from './BotWorkerModelPicker'
import { applyBotsSnapshot, setBotSettingsOpenInPanel, syncBotPanelSurfaceState } from './store'

let hadWindow = false
let prevWindow: unknown

beforeAll(() => {
  hadWindow = 'window' in globalThis
  prevWindow = (globalThis as any).window
  if (!hadWindow) {
    ;(globalThis as any).window = {
      currentLang: 'zh',
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
    }
  } else {
    ;(globalThis as any).window.currentLang = 'zh'
  }
})

afterAll(() => {
  if (!hadWindow) {
    delete (globalThis as any).window
  } else {
    ;(globalThis as any).window = prevWindow
  }
})

test('bots_worker_model i18n keys stay synchronized across English and Chinese dictionaries', () => {
  const expectedKeys = [
    'bots_worker_model_label',
    'bots_worker_model_follow_bot',
    'bots_worker_model_source_label',
    'bots_worker_model_pick_label',
    'bots_worker_model_hint_follow',
    'bots_worker_model_hint_pinned',
    'bots_worker_model_source_unavailable',
    'bots_worker_model_pick_required',
  ]
  for (const key of expectedKeys) {
    expect(typeof botsEn[key]).toBe('string')
    expect(botsEn[key]!.length).toBeGreaterThan(0)
    expect(typeof botsZh[key]).toBe('string')
    expect(botsZh[key]!.length).toBeGreaterThan(0)
  }
})

test('shared bot workerModel helpers validate source:modelId references and reject bare or malformed values', () => {
  expect(splitBotWorkerModelReference('codex:gpt-5.4')).toEqual({ source: 'codex', modelId: 'gpt-5.4' })
  expect(splitBotWorkerModelReference('custom:qwen3:32b')).toEqual({ source: 'custom', modelId: 'qwen3:32b' })
  expect(splitBotWorkerModelReference('cursor:composer-2[effort=high]')).toEqual({
    source: 'cursor',
    modelId: 'composer-2[effort=high]',
  })
  expect(isBotWorkerModelReference('subscription:opus')).toBe(true)
  expect(isBotWorkerModelReference('codex:auto')).toBe(false)
  expect(isBotWorkerModelReference('codex:inherit')).toBe(false)
  expect(isBotWorkerModelReference('gpt-5.4')).toBe(false)
  expect(isBotWorkerModelReference('unknownsource:gpt-5')).toBe(false)

  expect(normalizeStoredBotWorkerModel('  codex:gpt-5.4  ')).toBe('codex:gpt-5.4')
  expect(normalizeStoredBotWorkerModel('')).toBeNull()
  expect(normalizeStoredBotWorkerModel('bad')).toBeNull()

  expect(parseBotWorkerModelInput(undefined)).toEqual({ ok: true, value: undefined })
  expect(parseBotWorkerModelInput(null)).toEqual({ ok: true, value: null })
  expect(parseBotWorkerModelInput('   ')).toEqual({ ok: true, value: null })
  expect(parseBotWorkerModelInput(' subscription:sonnet ')).toEqual({ ok: true, value: 'subscription:sonnet' })
  expect(parseBotWorkerModelInput('sonnet').ok).toBe(false)
  expect(parseBotWorkerModelInput(42).ok).toBe(false)

  expect(parseBotWorkerModelDraft(null)).toEqual({ source: '', modelId: '' })
  expect(parseBotWorkerModelDraft('codex:gpt-5.4')).toEqual({ source: 'codex', modelId: 'gpt-5.4' })
  expect(resolveBotWorkerModelDraft({ source: '', modelId: '' })).toEqual({ ok: true, value: null })
  expect(resolveBotWorkerModelDraft({ source: 'codex', modelId: '' })).toEqual({ ok: false })
  expect(resolveBotWorkerModelDraft({ source: 'codex', modelId: 'gpt-5.4' })).toEqual({
    ok: true,
    value: 'codex:gpt-5.4',
  })
})

test('BotWorkerModelPicker and BotRightPanel render follow and pinned states without hover tooltip attributes', () => {
  resetBotWorkerModelCatalogCacheForTests()
  ;(globalThis as any).window.currentLang = 'zh'

  const followHtml = renderToStaticMarkup(
    <BotWorkerModelPicker
      idPrefix="test-follow"
      draft={{ source: '', modelId: '' }}
      onChange={() => {}}
    />,
  )
  expect(followHtml).toContain('派发任务模型')
  expect(followHtml).toContain('跟随当前 Bot 模型')
  expect(followHtml).not.toContain('test-follow-model-trigger')
  expect(followHtml).not.toContain(' title=')
  expect(followHtml).not.toContain('data-klaus-tip')

  const pinnedHtml = renderToStaticMarkup(
    <BotWorkerModelPicker
      idPrefix="test-pinned"
      compact
      draft={{ source: 'codex', modelId: 'gpt-5.4' }}
      onChange={() => {}}
    />,
  )
  expect(pinnedHtml).toContain('模型来源')
  expect(pinnedHtml).toContain('具体模型')
  expect(pinnedHtml).toContain('Codex')
  expect(pinnedHtml).toContain('codex-logo.png')
  expect(pinnedHtml).toContain('gpt-5.4')
  expect(pinnedHtml).not.toContain(' title=')
  expect(pinnedHtml).not.toContain('data-klaus-tip')

  applyBotsSnapshot({
    seededDefault: true,
    order: ['bot-dev'],
    bots: [
      {
        id: 'bot-dev',
        name: '架构 Bot',
        glyph: 'code',
        tone: 'cobalt',
        description: '负责后端架构与任务拆解',
        skills: ['code-review-and-clean'],
        autonomy: 'ask',
        workerModel: 'codex:gpt-5.4',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-bot-dev',
        createdAt: 1,
        updatedAt: 2,
        soulMarkdown: 'Stay concise.',
        botDir: '/tmp/bot-dev',
        memoryPath: '/tmp/bot-dev/MEMORY.md',
      },
    ],
  })
  ;(globalThis as any).window.currentSessionId = 'home-bot-dev'
  syncBotPanelSurfaceState('bot-persona', true)
  setBotSettingsOpenInPanel(true)

  const panelHtml = renderToStaticMarkup(<BotRightPanel />)
  expect(panelHtml).toContain('data-bot-worker-model-picker="bots-settings-worker-model"')
  expect(panelHtml).toContain('Codex')
  expect(panelHtml).toContain('gpt-5.4')
  expect(panelHtml).not.toContain(' title=')
  expect(panelHtml).not.toContain('data-klaus-tip')
})

async function withHappyDom<T>(run: (domWindow: Window) => Promise<T>): Promise<T> {
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = new Map<string, unknown>()
  for (const key of keys) saved.set(key, (globalThis as any)[key])
  const domWindow = new Window({ url: 'http://localhost/' })
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as any).window = domWindow
  ;(globalThis as any).document = domWindow.document
  ;(globalThis as any).HTMLElement = domWindow.HTMLElement
  ;(globalThis as any).Node = domWindow.Node
  ;(globalThis as any).Event = domWindow.Event
  ;(globalThis as any).CustomEvent = domWindow.CustomEvent
  ;(domWindow as any).currentLang = 'en'
  try {
    return await run(domWindow)
  } finally {
    await domWindow.happyDOM.close()
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete (globalThis as any)[key]
      else (globalThis as any)[key] = value
    }
  }
}

const EMPTY_TIERS: GlobalModelTierOptions['tiers'] = {
  high: { status: 'inherit', label: '' },
  medium: { status: 'inherit', label: '' },
  low: { status: 'inherit', label: '' },
}

test('shouldCacheBotWorkerModelCatalog rejects degraded catalogs that contain any errored source', () => {
  expect(shouldCacheBotWorkerModelCatalog(null)).toBe(false)
  expect(shouldCacheBotWorkerModelCatalog({
    ok: true,
    sources: [
      { source: 'codex', status: 'error', reason: 'timeout', options: [] },
      { source: 'custom', status: 'ready', options: [] },
    ],
    tiers: EMPTY_TIERS,
  })).toBe(false)
  expect(shouldCacheBotWorkerModelCatalog({
    ok: true,
    sources: [
      { source: 'codex', status: 'ready', options: [] },
      { source: 'cursor', status: 'unavailable', reason: 'Not signed in', options: [] },
    ],
    tiers: EMPTY_TIERS,
  })).toBe(true)
})

test('BotWorkerModelPicker surfaces tierOptions() rejection instead of swallowing it and recovers on Retry', async () => {
  resetBotWorkerModelCatalogCacheForTests()
  await withHappyDom(async domWindow => {
    let calls = 0
    const healthyCatalog: GlobalModelTierOptions = {
      ok: true,
      sources: [
        {
          source: 'codex',
          status: 'ready',
          options: [{ modelId: 'gpt-5.4', label: 'GPT-5.4' }],
        },
      ],
      tiers: EMPTY_TIERS,
    }
    ;(domWindow as any).settingsApi = {
      models: {
        tierOptions: async () => {
          calls++
          if (calls === 1) throw new Error('catalog fetch failed')
          return healthyCatalog
        },
      },
    }

    const host = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(host)
    const root = createRoot(host as unknown as Element)
    try {
      await act(async () => {
        root.render(
          <BotWorkerModelPicker
            idPrefix="retry-reject"
            draft={{ source: 'codex', modelId: '' }}
            onChange={() => {}}
          />,
        )
      })

      const errBox = host.querySelector('[data-bot-worker-model-error]')
      expect(errBox).not.toBeNull()
      expect(errBox?.textContent).toContain(modelRetryEn.bots_worker_model_load_failed)
      expect(host.innerHTML).not.toContain(' title=')
      expect(host.innerHTML).not.toContain('data-klaus-tip')

      const modelTrigger = host.querySelector('#retry-reject-model-trigger') as HTMLButtonElement | null
      expect(modelTrigger?.disabled).toBe(true)

      const retryBtn = host.querySelector('[data-bot-worker-model-retry]') as HTMLButtonElement | null
      expect(retryBtn).not.toBeNull()

      await act(async () => {
        retryBtn!.click()
      })

      expect(calls).toBe(2)
      expect(host.querySelector('[data-bot-worker-model-error]')).toBeNull()
      const recoveredTrigger = host.querySelector('#retry-reject-model-trigger') as HTMLButtonElement | null
      expect(recoveredTrigger?.disabled).toBe(false)
    } finally {
      await act(async () => { root.unmount() })
      resetBotWorkerModelCatalogCacheForTests()
    }
  })
})

test('BotWorkerModelPicker does not cache per-source error snapshots across remounts and recovers via Retry', async () => {
  resetBotWorkerModelCatalogCacheForTests()
  await withHappyDom(async domWindow => {
    let calls = 0
    const erroredCatalog: GlobalModelTierOptions = {
      ok: true,
      sources: [
        {
          source: 'codex',
          status: 'error',
          reasonCode: 'MODEL_CATALOG_TIMEOUT',
          reason: 'Timed out after 10s',
          options: [],
        },
      ],
      tiers: EMPTY_TIERS,
    }
    const healthyCatalog: GlobalModelTierOptions = {
      ok: true,
      sources: [
        {
          source: 'codex',
          status: 'ready',
          options: [{ modelId: 'gpt-5.4', label: 'GPT-5.4' }],
        },
      ],
      tiers: EMPTY_TIERS,
    }
    ;(domWindow as any).settingsApi = {
      models: {
        tierOptions: async () => {
          calls++
          if (calls === 1) return erroredCatalog
          return healthyCatalog
        },
      },
    }

    const host = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(host)
    const root1 = createRoot(host as unknown as Element)
    try {
      await act(async () => {
        root1.render(
          <BotWorkerModelPicker
            idPrefix="retry-timeout"
            draft={{ source: 'codex', modelId: '' }}
            onChange={() => {}}
          />,
        )
      })

      expect(calls).toBe(1)
      const errBox = host.querySelector('[data-bot-worker-model-error]')
      expect(errBox).not.toBeNull()
      expect(errBox?.textContent).toContain('Timed out after 10s')
      expect((host.querySelector('#retry-timeout-model-trigger') as HTMLButtonElement | null)?.disabled).toBe(true)

      // Unmount and remount with a pending fetch: must NOT display stale cached error snapshot on first paint.
      await act(async () => { root1.unmount() })

      let resolveSecond!: (value: GlobalModelTierOptions) => void
      const secondPromise = new Promise<GlobalModelTierOptions>(resolve => { resolveSecond = resolve })
      ;(domWindow as any).settingsApi.models.tierOptions = () => {
        calls++
        return secondPromise
      }

      const root2 = createRoot(host as unknown as Element)
      try {
        await act(async () => {
          root2.render(
            <BotWorkerModelPicker
              idPrefix="retry-timeout-remount"
              draft={{ source: 'codex', modelId: '' }}
              onChange={() => {}}
            />,
          )
        })
        expect(calls).toBe(2)
        // Because degraded error snapshot was never cached, remounting does not show stale timeout text.
        expect(host.querySelector('[data-bot-worker-model-error]')).toBeNull()
        expect(host.textContent).not.toContain('Timed out after 10s')

        await act(async () => {
          resolveSecond(erroredCatalog)
          await Promise.resolve()
        })
        expect(host.querySelector('[data-bot-worker-model-error]')?.textContent).toContain('Timed out after 10s')

        // Now clicking in-place Retry recovers without leaving the drawer.
        ;(domWindow as any).settingsApi.models.tierOptions = async () => {
          calls++
          return healthyCatalog
        }
        const retryBtn = host.querySelector('[data-bot-worker-model-retry]') as HTMLButtonElement | null
        expect(retryBtn).not.toBeNull()
        await act(async () => {
          retryBtn!.click()
        })

        expect(calls).toBe(3)
        expect(host.querySelector('[data-bot-worker-model-error]')).toBeNull()
        expect((host.querySelector('#retry-timeout-remount-model-trigger') as HTMLButtonElement | null)?.disabled).toBe(false)
        expect(modelRetryEn.bots_worker_model_load_failed.length).toBeGreaterThan(0)
      } finally {
        await act(async () => { root2.unmount() })
      }
    } finally {
      resetBotWorkerModelCatalogCacheForTests()
    }
  })
})

test('Bot model and thinking effort i18n keys, supported levels, and dual pickers stay synchronized without tooltips', () => {
  const keys = Object.keys(botsEn).filter(k => k.startsWith('bots_model_') || k.startsWith('bots_thinking_level_'))
  expect(keys.length).toBeGreaterThanOrEqual(14)
  for (const key of keys) {
    expect(typeof botsZh[key]).toBe('string')
    expect(botsZh[key].length).toBeGreaterThan(0)
  }

  expect(supportedBotModelThinkingLevels('', '', undefined)).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max'])
  expect(supportedBotModelThinkingLevels('subscription', 'claude-opus-4-7', {
    modelId: 'claude-opus-4-7',
    label: 'Claude Opus 4.7',
    supportedThinkingLevels: ['off', 'medium', 'high', 'max', 'ultra'],
  })).toEqual(['off', 'medium', 'high', 'max'])

  const html = renderToStaticMarkup(
    <BotWorkerModelPicker
      idPrefix="bot-own-model"
      mode="bot"
      compact
      compactHintInPopover
      draft={{ source: 'codex', modelId: 'gpt-5.4' }}
      thinkingLevel="high"
      onChange={() => {}}
      onThinkingLevelChange={() => {}}
    />,
  )
  expect(html).toContain('bot-own-model-source-trigger')
  expect(html).toContain('bot-own-model-model-trigger')
  expect(html).toContain('bot-own-model-thinking-trigger')
  expect(html).not.toContain(' title=')
  expect(html).not.toContain('data-klaus-tip')
})
