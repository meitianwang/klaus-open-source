import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  isBotWorkerModelReference,
  normalizeStoredBotWorkerModel,
  parseBotWorkerModelInput,
  splitBotWorkerModelReference,
} from '../../../../shared/bots'
import { botsEn, botsZh } from '../../i18n/bots-messages'
import { BotRightPanel } from './BotRightPanel'
import {
  BotWorkerModelPicker,
  parseBotWorkerModelDraft,
  resetBotWorkerModelCatalogCacheForTests,
  resolveBotWorkerModelDraft,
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
