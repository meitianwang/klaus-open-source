import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  BOT_FOLLOWUP_CHECK_LIMITS,
  DEFAULT_BOT_LOOK_AROUND,
  DEFAULT_BOT_TIDY_UP,
  type BotDetail,
  type BotFollowupChecksSnapshot,
} from '../../../../shared/bots'
import { I18N } from '../../i18n/messages'
import {
  botFollowupCheckEn,
  botFollowupCheckZh,
  registerBotFollowupCheckMessages,
} from '../../i18n/bot-followup-check-messages'
import { BotFollowupChecksSection } from './BotFollowupChecksSection'
import {
  applyBotsSnapshot,
  cancelBotFollowupCheck,
  getBotsState,
  isInternalBotMemberOrLookSession,
  refreshBotActivity,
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
      dispatchEvent() {
        return true
      },
    }
  }
  registerBotFollowupCheckMessages()
})

afterAll(() => {
  if (!hadWindow) {
    delete (globalThis as any).window
  } else {
    ;(globalThis as any).window = prevWindow
  }
})

function sampleBot(overrides: Partial<BotDetail> = {}): BotDetail {
  return {
    id: 'bot-followup-ui',
    name: '发布助手',
    description: '盯构建与公证',
    tone: 'cobalt',
    glyph: 'code',
    homeSessionId: 'home-sess-1',
    skills: [],
    boundChannels: [],
    disabledConnectors: [],
    autonomy: 'ask',
    paused: false,
    lookAround: { ...DEFAULT_BOT_LOOK_AROUND },
    tidyUp: { ...DEFAULT_BOT_TIDY_UP },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    soulMarkdown: '',
    botDir: '/tmp/bot-followup-ui',
    memoryPath: '/tmp/bot-followup-ui/MEMORY.md',
    ...overrides,
  }
}

function sampleSnapshot(nowMs: number): BotFollowupChecksSnapshot {
  return {
    limits: {
      maxPendingPerBot: BOT_FOLLOWUP_CHECK_LIMITS.maxPendingPerBot,
      maxPendingGlobal: BOT_FOLLOWUP_CHECK_LIMITS.maxPendingGlobal,
      maxChecks: BOT_FOLLOWUP_CHECK_LIMITS.maxChecks,
      minIntervalMs: BOT_FOLLOWUP_CHECK_LIMITS.minIntervalMs,
      maxTtlMs: BOT_FOLLOWUP_CHECK_LIMITS.maxTtlMs,
      maxConsecutiveFailures: BOT_FOLLOWUP_CHECK_LIMITS.maxConsecutiveFailures,
    },
    pending: [
      {
        id: 'fchk-pending-1',
        botId: 'bot-followup-ui',
        title: 'macOS 安装包公证回执',
        status: 'pending',
        createdAt: nowMs - 5 * 60_000,
        updatedAt: nowMs - 60_000,
        nextCheckAt: nowMs + 15 * 60_000,
        expiresAt: nowMs + 120 * 60_000,
        intervalMs: 15 * 60_000,
        maxChecks: 3,
        completedChecks: 1,
        remainingChecks: 2,
        consecutiveFailures: 0,
        lastCheckedAt: nowMs - 60_000,
        lastSummary: '公证队列处理中，尚无最终回执。',
        lastError: null,
        terminalReason: null,
        linkedItemId: null,
      },
      {
        id: 'fchk-running-2',
        botId: 'bot-followup-ui',
        title: 'PR #412 集成测试流水线',
        status: 'running',
        createdAt: nowMs - 20 * 60_000,
        updatedAt: nowMs,
        nextCheckAt: nowMs,
        expiresAt: nowMs + 26 * 60 * 60_000,
        intervalMs: 10 * 60_000,
        maxChecks: 4,
        completedChecks: 1,
        remainingChecks: 3,
        consecutiveFailures: 0,
        lastCheckedAt: nowMs - 10 * 60_000,
        lastSummary: null,
        lastError: null,
        terminalReason: null,
        linkedItemId: null,
      },
    ],
    recent: [],
  }
}

test('bot follow-up check dictionary lives outside messages.ts and keeps 1:1 en/zh parity', () => {
  expect(Object.keys(botFollowupCheckEn).sort()).toEqual(Object.keys(botFollowupCheckZh).sort())
  for (const key of Object.keys(botFollowupCheckEn)) {
    expect(I18N.en[key]).toBe((botFollowupCheckEn as Record<string, string>)[key])
    expect(I18N.zh[key]).toBe((botFollowupCheckZh as Record<string, string>)[key])
  }
  const here = fileURLToPath(new URL('.', import.meta.url))
  const messagesSource = readFileSync(join(here, '../../i18n/messages.ts'), 'utf8')
  expect(messagesSource.includes('bots_followup_')).toBe(false)
})

test('BotFollowupChecksSection renders empty, pending, running, and paused states without hover tooltip attributes', () => {
  const fixedNow = new Date(2026, 11, 21, 14, 0, 0).getTime()
  const win = (globalThis as any).window
  win.currentLang = 'zh'

  const emptyHtml = renderToStaticMarkup(
    <BotFollowupChecksSection
      bot={sampleBot()}
      followupChecks={{
        limits: {
          maxPendingPerBot: BOT_FOLLOWUP_CHECK_LIMITS.maxPendingPerBot,
          maxPendingGlobal: BOT_FOLLOWUP_CHECK_LIMITS.maxPendingGlobal,
          maxChecks: BOT_FOLLOWUP_CHECK_LIMITS.maxChecks,
          minIntervalMs: BOT_FOLLOWUP_CHECK_LIMITS.minIntervalMs,
          maxTtlMs: BOT_FOLLOWUP_CHECK_LIMITS.maxTtlMs,
          maxConsecutiveFailures: BOT_FOLLOWUP_CHECK_LIMITS.maxConsecutiveFailures,
        },
        pending: [],
        recent: [],
      }}
      nowMs={fixedNow}
    />,
  )
  expect(emptyHtml).toContain('预约复查')
  expect(emptyHtml).toContain('当前没有挂起中的预约复查。')
  expect(emptyHtml).not.toContain('data-followup-pending-count')

  const populatedHtml = renderToStaticMarkup(
    <BotFollowupChecksSection
      bot={sampleBot()}
      followupChecks={sampleSnapshot(fixedNow)}
      nowMs={fixedNow}
    />,
  )
  expect(populatedHtml).toContain('data-followup-pending-count="2"')
  expect(populatedHtml).toContain('macOS 安装包公证回执')
  expect(populatedHtml).toContain('等待复查')
  expect(populatedHtml).toContain('下次：14:15')
  expect(populatedHtml).toContain('剩余 2 / 3 次')
  expect(populatedHtml).toContain('截止 16:00')
  expect(populatedHtml).toContain('上次复查：公证队列处理中，尚无最终回执。')
  expect(populatedHtml).toContain('正在复查')
  expect(populatedHtml).toContain('正在执行复查…')
  expect(populatedHtml).toContain('aria-label="取消预约复查：macOS 安装包公证回执"')
  // Right panel policy: zero hover tooltip attributes (`title=` or `data-klaus-tip`)
  expect(populatedHtml).not.toContain(' title=')
  expect(populatedHtml).not.toContain('data-klaus-tip')

  win.currentLang = 'en'
  const pausedEnHtml = renderToStaticMarkup(
    <BotFollowupChecksSection
      bot={sampleBot({ paused: true })}
      followupChecks={sampleSnapshot(fixedNow)}
      nowMs={fixedNow}
    />,
  )
  expect(pausedEnHtml).toContain('Follow-Up Checks')
  expect(pausedEnHtml).toContain('Paused')
  expect(pausedEnHtml).toContain('On hold while paused')
  expect(pausedEnHtml).toContain('2 / 3 left')
  expect(pausedEnHtml).toContain('Cancel follow-up check: macOS 安装包公证回执')
  win.currentLang = 'zh'
})

test('isInternalBotMemberOrLookSession excludes followup-check ephemeral sessions and cancelBotFollowupCheck updates store activity', async () => {
  expect(
    isInternalBotMemberOrLookSession('ephemeral-fchk-1', {
      botRole: 'followup-check',
    }),
  ).toBe(true)
  expect(
    isInternalBotMemberOrLookSession('ephemeral-fchk-2', {
      hostMetadata: { botRole: 'followup-check' },
    }),
  ).toBe(true)

  const fixedNow = new Date(2026, 11, 21, 14, 0, 0).getTime()
  const bot = sampleBot()
  const initialFollowups = sampleSnapshot(fixedNow)
  const calls: Array<{ botId: string; checkId: string }> = []

  const win = (globalThis as any).window
  const prevKlaus = win.klaus
  win.klaus = {
    bots: {
      activity: async ({ id }: { id: string }) => ({
        botId: id,
        items: [],
        automations: [],
        systemConnectors: [],
        trackedWorkers: [],
        upNext: { state: { running: false, lastLookedAt: null, seenAt: 0, lastManualOutcome: null }, items: [] },
        tidyUp: { running: false, lastTidiedAt: null, lastStatus: null, lastSummary: null },
        followupChecks: initialFollowups,
      }),
      cancelFollowupCheck: async (args: { botId: string; checkId: string }) => {
        calls.push(args)
        const remaining = initialFollowups.pending.filter(item => item.id !== args.checkId)
        return {
          ok: true,
          botId: args.botId,
          checkId: args.checkId,
          canceled: true,
          followupChecks: {
            ...initialFollowups,
            pending: remaining,
          },
        }
      },
    },
  }

  try {
    applyBotsSnapshot({ seededDefault: true, bots: [bot], order: [bot.id] })
    await refreshBotActivity(bot.id)
    expect(getBotsState().activityByBotId[bot.id]?.followupChecks?.pending.length).toBe(2)

    const updated = await cancelBotFollowupCheck(bot.id, 'fchk-pending-1')
    expect(calls).toEqual([{ botId: bot.id, checkId: 'fchk-pending-1' }])
    expect(updated?.pending.map(item => item.id)).toEqual(['fchk-running-2'])
    expect(getBotsState().activityByBotId[bot.id]?.followupChecks?.pending.map(item => item.id)).toEqual([
      'fchk-running-2',
    ])
  } finally {
    win.klaus = prevKlaus
  }
})
