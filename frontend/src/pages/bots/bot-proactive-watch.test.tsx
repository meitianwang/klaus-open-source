import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  botProactiveWatchEn,
  botProactiveWatchZh,
  registerBotProactiveWatchMessages,
} from '../../i18n/bot-proactive-watch-messages'
import { DEFAULT_BOT_PROACTIVE_WATCH, type BotProactiveWatchSnapshot } from '../../../../shared/bots'
import { BotProactiveWatchSection } from './BotProactiveWatchSection'
import {
  applyBotsSnapshot,
  getBotsState,
  isInternalBotMemberOrLookSession,
  muteBotProactiveWatch,
  refreshBotActivity,
} from './store'

let hadWindow = false
let prevWindow: unknown

beforeAll(() => {
  registerBotProactiveWatchMessages()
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

function sampleSnapshot(): BotProactiveWatchSnapshot {
  return {
    running: false,
    lastRunAt: 1_700_000_000_000,
    lastOutcome: 'quiet_no_new_signals',
    lastError: null,
    nextAt: 1_700_050_000_000,
    consecutiveFailures: 0,
    autoDisabledReason: null,
    dailyUsage: { dateKey: '2026-12-31', runsToday: 1, needsActionSent: 1, goodNewsSent: 0 },
    activeMutes: [
      { kind: 'domain', value: 'noisy.example.org', mutedAt: 1_700_000_000_000, expiresAt: 1_702_592_000_000 },
    ],
    ledgerCount: 12,
    limits: {
      maxRunsPerDay: 2,
      runTimeoutMs: 300_000,
      maxConsecutiveFailures: 3,
      dedupeRetentionDays: 90,
      muteCooldownDays: 30,
      maxGoodNewsPerDay: 1,
      maxNeedsActionPerDay: 2,
    },
  }
}

test('proactive watch i18n keys stay synchronized across EN and ZH dictionaries', () => {
  const enKeys = Object.keys(botProactiveWatchEn).sort()
  const zhKeys = Object.keys(botProactiveWatchZh).sort()
  expect(enKeys).toEqual(zhKeys)
  for (const key of enKeys) {
    expect((botProactiveWatchEn as Record<string, string>)[key]!.length).toBeGreaterThan(0)
    expect((botProactiveWatchZh as Record<string, string>)[key]!.length).toBeGreaterThan(0)
  }
})

test('BotProactiveWatchSection defaults OFF with a single toggle and zero native checkboxes or hover tooltips', () => {
  const html = renderToStaticMarkup(
    <BotProactiveWatchSection
      bot={{ id: 'bot-1', paused: false, proactiveWatch: DEFAULT_BOT_PROACTIVE_WATCH }}
      snapshot={undefined}
      connectors={[]}
      onPatchConfig={() => {}}
    />,
  )
  expect(html).toContain('data-bot-proactive-watch-section="true"')
  expect(html).toContain('data-proactive-watch-toggle="true"')
  expect(html).toContain('role="switch"')
  expect(html).toContain('data-proactive-watch-state="off"')
  expect(html).not.toContain('data-proactive-watch-confirm-banner')
  expect(html).not.toContain('type="checkbox"')
  expect(html).not.toContain(' title="')
  expect(html).not.toContain('data-klaus-tip')
})

test('BotProactiveWatchSection activates immediately with minimal zero-config card (even for legacy pendingConfirmation)', () => {
  const legacyPendingBot = {
    id: 'bot-1',
    paused: false,
    proactiveWatch: {
      on: true,
      cadence: 'daily' as const,
      confirmedAt: null,
      topics: [],
      sources: {
        publicWeb: true,
        githubReadOnly: true,
        emailReadOnly: false,
        privateConnectors: [],
      },
    },
  }

  const html = renderToStaticMarkup(
    <BotProactiveWatchSection
      bot={legacyPendingBot}
      snapshot={sampleSnapshot()}
      connectors={[]}
      onPatchConfig={() => {}}
    />,
  )
  expect(html).toContain('data-proactive-watch-status-line="true"')
  expect(html).toContain('data-proactive-watch-action="run"')
  expect(html).toContain('data-proactive-watch-more-btn="true"')
  expect(html).toContain('更多设置')
  // Zero confirmation banners and zero auto-inferred topic switch lists.
  expect(html).not.toContain('data-proactive-watch-confirm-banner')
  expect(html).not.toContain('data-proactive-watch-more="true"')
  expect(html).not.toContain('type="checkbox"')
  expect(html).not.toContain(' title="')
})

test('BotProactiveWatchSection More settings exposes cadence, opt-in read-only sources, and optional mutes/keywords', () => {
  const enabledBot = {
    id: 'bot-1',
    paused: false,
    proactiveWatch: {
      on: true,
      cadence: 'daily' as const,
      confirmedAt: 1_700_000_000_000,
      topics: [
        {
          id: 'topic-custom-1',
          title: 'WebGPU shader regressions',
          kind: 'custom' as const,
          query: 'WebGPU shader regressions',
          fingerprints: { repos: [], domains: [], keywords: ['WebGPU'] },
          enabled: true,
        },
      ],
      sources: {
        publicWeb: true,
        githubReadOnly: true,
        emailReadOnly: false,
        privateConnectors: [],
      },
    },
  }
  const connectors = [
    {
      id: 'google-calendar',
      title: 'Google Calendar',
      description: 'Calendar events',
      available: true,
      globallyEnabled: true,
      enabledForBot: true,
      toolCount: 4,
      permissionState: 'granted' as const,
    },
  ]

  const html = renderToStaticMarkup(
    <BotProactiveWatchSection
      bot={enabledBot}
      snapshot={sampleSnapshot()}
      connectors={connectors}
      onPatchConfig={() => {}}
      initialMoreOpen={true}
      initialExtrasOpen={true}
    />,
  )
  expect(html).toContain('data-proactive-watch-more="true"')
  expect(html).toContain('data-proactive-watch-cadence="daily"')
  expect(html).toContain('data-proactive-watch-cadence="twice-daily"')
  expect(html).toContain('data-proactive-watch-source="publicWeb"')
  expect(html).toContain('data-proactive-watch-source="githubReadOnly"')
  expect(html).toContain('data-proactive-watch-source="emailReadOnly"')
  expect(html).toContain('data-proactive-watch-private-connector="google-calendar"')
  expect(html).toContain('noisy.example.org')
  expect(html).toContain('WebGPU shader regressions')
  expect(html).toContain('data-proactive-watch-budget="true"')
  expect(html).not.toContain('type="checkbox"')
  expect(html).not.toContain(' title="')
  expect(html).not.toContain('data-klaus-tip')
})

test('isInternalBotMemberOrLookSession hides proactive-watch ephemeral sessions', () => {
  expect(
    isInternalBotMemberOrLookSession('pw-1', { botRole: 'proactive-watch' }),
  ).toBe(true)
  expect(
    isInternalBotMemberOrLookSession('pw-2', { hostMetadata: { botRole: 'proactive-watch' } }),
  ).toBe(true)
})

test('bots:changed snapshot refresh syncs newly muted entries into More settings and Restore unmutes cleanly', async () => {
  const botSummary = {
    id: 'bot-mute-sync',
    name: 'Sync Bot',
    description: '',
    tone: 'blue' as const,
    glyph: 'bot' as const,
    avatarDataUrl: null,
    homeSessionId: 'home-mute-sync',
    paused: false,
    autonomy: 'ask' as const,
    notificationPolicy: 'urgent_only' as const,
    skills: [],
    systemConnectors: [],
    boundChannels: [],
    lookAround: { on: false, every: '4h' as const, weekdaysOnly: false, focus: '' },
    tidyUp: { on: false, every: 'daily' as const },
    proactiveWatch: {
      ...DEFAULT_BOT_PROACTIVE_WATCH,
      on: true,
    },
    standingRules: { rules: [], customRules: [] },
    workerModel: null,
    workerThinkingLevel: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }

  let liveMutes = [
    {
      kind: 'topic' as const,
      value: 'topic-release-feedback',
      label: 'Klaus 版本发布反馈与故障线索',
      mutedAt: 1_700_000_000_000,
      expiresAt: 1_702_592_000_000,
    },
    {
      kind: 'domain' as const,
      value: 'noisy.example.org',
      mutedAt: 1_700_000_000_000,
      expiresAt: 1_702_592_000_000,
    },
  ]
  const muteCalls: Array<Record<string, unknown>> = []

  const winObj = (globalThis as any).window
  const prevKlaus = winObj.klaus
  try {
    winObj.klaus = {
      bots: {
        activity: async ({ id }: { id: string }) => ({
          botId: id,
          items: [],
          schedules: [],
          systemConnectors: [],
          trackedWorkers: [],
          upNext: {
            state: { running: false, lastLookedAt: null, seenAt: 0, lastManualOutcome: null },
            items: [],
          },
          tidyUp: {
            running: false,
            lastTidiedAt: null,
            lastStatus: null,
            lastSummary: null,
          },
          followupChecks: {
            pending: [],
            recent: [],
            limits: { maxPendingPerBot: 3, maxPendingGlobal: 10, maxTtlHours: 72, maxChecksCap: 12 },
          },
          proactiveWatch: {
            ...sampleSnapshot(),
            activeMutes: [...liveMutes],
          },
        }),
        muteProactiveWatch: async (args: {
          botId: string
          kind: 'topic' | 'domain'
          value: string
          label?: string
          unmute?: boolean
        }) => {
          muteCalls.push(args)
          if (args.unmute) {
            liveMutes = liveMutes.filter(m => !(m.kind === args.kind && m.value === args.value))
          }
          return {
            ok: true,
            botId: args.botId,
            proactiveWatch: {
              ...sampleSnapshot(),
              activeMutes: [...liveMutes],
            },
          }
        },
      },
    }

    applyBotsSnapshot({ seededDefault: true, bots: [botSummary as any], order: [botSummary.id] })
    await refreshBotActivity(botSummary.id)

    const syncedWatch = getBotsState().activityByBotId[botSummary.id]?.proactiveWatch
    expect(syncedWatch?.activeMutes.length).toBe(2)

    const htmlBefore = renderToStaticMarkup(
      <BotProactiveWatchSection
        bot={{ id: botSummary.id, paused: false, proactiveWatch: botSummary.proactiveWatch }}
        snapshot={syncedWatch}
        connectors={[]}
        onPatchConfig={() => {}}
        initialMoreOpen={true}
        initialExtrasOpen={true}
      />,
    )
    expect(htmlBefore).toContain('Klaus 版本发布反馈与故障线索')
    expect(htmlBefore).toContain('noisy.example.org')
    expect(htmlBefore).toContain('恢复')

    const afterRestore = await muteBotProactiveWatch({
      botId: botSummary.id,
      kind: 'topic',
      value: 'topic-release-feedback',
      unmute: true,
    })
    expect(muteCalls).toEqual([
      {
        botId: botSummary.id,
        kind: 'topic',
        value: 'topic-release-feedback',
        unmute: true,
      },
    ])
    expect(afterRestore?.activeMutes.map(m => m.value)).toEqual(['noisy.example.org'])
    expect(
      getBotsState().activityByBotId[botSummary.id]?.proactiveWatch?.activeMutes.map(m => m.value),
    ).toEqual(['noisy.example.org'])
  } finally {
    winObj.klaus = prevKlaus
  }
})
