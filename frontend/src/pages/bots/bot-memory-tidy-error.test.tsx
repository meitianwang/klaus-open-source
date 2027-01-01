import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { botsEn, botsZh } from '../../i18n/bots-messages'
import { BotRightPanel, summarizeBotTidyUpError } from './BotRightPanel'
import {
  applyBotsSnapshot,
  openBotHomeChat,
  refreshBotActivity,
  setBotSettingsOpenInPanel,
  syncBotPanelSurfaceState,
  syncBotsRailSection,
} from './store'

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

test('memory tidy-up failure i18n keys stay synchronized across English and Chinese dictionaries', () => {
  const keys = Object.keys(botsEn).filter(k => k.startsWith('bots_tidy_'))
  expect(keys.length).toBeGreaterThanOrEqual(18)
  for (const key of keys) {
    expect(typeof botsEn[key]).toBe('string')
    expect(botsEn[key]!.length).toBeGreaterThan(0)
    expect(typeof botsZh[key]).toBe('string')
    expect(botsZh[key]!.length).toBeGreaterThan(0)
  }
})

test('summarizeBotTidyUpError maps known tidy-up errors to plain language and strips raw stack frames', () => {
  const tZh = (k: string) => botsZh[k] ?? k
  const tEn = (k: string) => botsEn[k] ?? k

  expect(
    summarizeBotTidyUpError(
      'Memory tidy-up reply was truncated before closing END MEMORY.md',
      tZh,
    ),
  ).toBe(botsZh.bots_tidy_error_truncated)
  expect(
    summarizeBotTidyUpError(
      'Memory tidy-up reply did not include a valid BEGIN MEMORY.md block',
      tZh,
    ),
  ).toBe(botsZh.bots_tidy_error_invalid_format)
  expect(
    summarizeBotTidyUpError(
      'Tidy-up draft dropped too many existing memory lines (14/25) without filing or archiving',
      tZh,
    ),
  ).toBe(botsZh.bots_tidy_error_dropped_lines)
  expect(
    summarizeBotTidyUpError(
      'Tidy-up draft exceeds MEMORY.md size limit (26120/25000 UTF-8 bytes)',
      tEn,
    ),
  ).toBe(botsEn.bots_tidy_error_size_limit)
  expect(
    summarizeBotTidyUpError(
      'Tidy-up draft exceeds MEMORY.md line limit (212/200 lines)',
      tEn,
    ),
  ).toBe(botsEn.bots_tidy_error_line_limit)

  const withStack = [
    'Unexpected upstream gateway disconnect while reading stream',
    '    at BotMemoryTidyUpService.launchRun (/app/main/services/bot-memory-tidy-up.js:900:15)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
  ].join('\n')
  const sanitized = summarizeBotTidyUpError(withStack, tEn)
  expect(sanitized).toBeTruthy()
  expect(sanitized).not.toContain('at BotMemoryTidyUpService')
  expect(sanitized).not.toContain('node:internal')
})

test('BotRightPanel renders plain-language tidy-up error banner and row hint without hover tooltips', async () => {
  const win = (globalThis as any).window
  const prevKlaus = win.klaus
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  let currentTidyError: string | null = 'Memory tidy-up reply was truncated before closing END MEMORY.md'
  let currentRunning = false

  const sampleMemory = '# 长期记忆\n- 宿主测试必须先编译再运行。\n- 右侧面板禁止悬停提示。'
  win.klaus = {
    bots: {
      ensureHomeSession: async ({ id }: { id: string }) => ({ sessionId: `home-${id}` }),
      readMemory: async () => ({
        memoryMarkdown: sampleMemory,
        tidyUp: {
          running: currentRunning,
          lastTidiedAt: sevenDaysAgo,
          nextAt: Date.now() + 3_600_000,
          error: currentTidyError,
          lastSummary: null,
        },
      }),
      activity: async ({ id }: { id: string }) => ({
        botId: id,
        paused: false,
        items: [],
        automations: [],
        channels: [],
        connectors: [],
        channelSessions: [],
        upNext: { items: [], state: { running: false, seenAt: 0, nextAt: null, error: null } },
        tidyUp: {
          running: currentRunning,
          lastTidiedAt: sevenDaysAgo,
          nextAt: Date.now() + 3_600_000,
          error: currentTidyError,
          lastSummary: null,
        },
      }),
    },
  }

  try {
    win.currentLang = 'zh'
    syncBotsRailSection('bots')
    applyBotsSnapshot({
      seededDefault: true,
      order: ['bot-dev'],
      bots: [
        {
          id: 'bot-dev',
          name: '开发 Bot',
          glyph: 'code',
          tone: 'cobalt',
          description: '代码开发与质量守卫',
          soulMarkdown: '# 开发 Bot\n负责仓库实现与门禁验证。',
          skills: [],
          autonomy: 'auto',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          homeSessionId: 'home-bot-dev',
          botDir: '/tmp/bot-dev',
          memoryPath: '/tmp/bot-dev/MEMORY.md',
          tidyUp: { on: true, every: 'night' },
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })

    win.currentSessionId = 'home-bot-dev'
    await openBotHomeChat('bot-dev')
    await refreshBotActivity('bot-dev')
    syncBotPanelSurfaceState('bot-persona', true)
    setBotSettingsOpenInPanel(true)

    const zhHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(zhHtml).toContain('data-bot-tidy-card="bot-dev"')
    expect(zhHtml).toContain('data-bot-tidy-error="true"')
    expect(zhHtml).toContain('上次整理未成功：模型输出过长被截断，未写完记忆内容')
    expect(zhHtml).toContain('7天前整理过')
    expect(zhHtml).toContain('· 上次整理未成功')
    expect(zhHtml).not.toContain('data-klaus-tip=')
    expect(zhHtml).not.toMatch(/\stitle="/)

    // Switch to English and verify localized error copy.
    win.currentLang = 'en'
    const enHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(enHtml).toContain('data-bot-tidy-error="true"')
    expect(enHtml).toContain('Last tidy-up failed: Output was cut off before finishing the memory draft')
    expect(enHtml).toContain('Last tidied 7d')
    expect(enHtml).toContain('· Last tidy-up failed')

    // While actively running or after a clean run (`error: null`), the error banner disappears.
    win.currentLang = 'zh'
    currentRunning = true
    await refreshBotActivity('bot-dev')
    const runningHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(runningHtml).not.toContain('data-bot-tidy-error="true"')

    currentRunning = false
    currentTidyError = null
    await refreshBotActivity('bot-dev')
    const cleanHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(cleanHtml).not.toContain('data-bot-tidy-error="true"')
    expect(cleanHtml).not.toContain('上次整理未成功')
  } finally {
    win.currentLang = 'zh'
    win.klaus = prevKlaus
  }
})
