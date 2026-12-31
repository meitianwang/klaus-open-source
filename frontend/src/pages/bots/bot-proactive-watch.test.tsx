import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  botProactiveWatchEn,
  botProactiveWatchZh,
  registerBotProactiveWatchMessages,
} from '../../i18n/bot-proactive-watch-messages'
import { DEFAULT_BOT_PROACTIVE_WATCH, type BotProactiveWatchSnapshot, type BotProactiveWatchTopic } from '../../../../shared/bots'
import { BotProactiveWatchSection, buildTopicScopeHint } from './BotProactiveWatchSection'
import { isInternalBotMemberOrLookSession } from './store'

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

function sampleTopics(): BotProactiveWatchTopic[] {
  return [
    {
      id: 'topic-gh',
      title: 'acme/desktop 未回复 Issue 与 PR',
      kind: 'github_repo',
      query: 'acme/desktop open issues',
      fingerprints: { repos: ['acme/desktop'], domains: [], keywords: ['acme/desktop'] },
      enabled: true,
    },
    {
      id: 'topic-mentions',
      title: 'desktop 外部报道与用户评价',
      kind: 'product_mention',
      query: 'desktop acme.dev',
      fingerprints: { repos: ['acme/desktop'], domains: ['acme.dev'], keywords: ['desktop'] },
      enabled: true,
    },
  ]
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

test('buildTopicScopeHint omits redundant repo slugs already present in topic title', () => {
  const [gh, mentions] = sampleTopics()
  expect(buildTopicScopeHint(gh!)).toBeNull()
  expect(buildTopicScopeHint(mentions!)).toBe('acme.dev · acme/desktop')
})

test('BotProactiveWatchSection defaults OFF cleanly with zero native checkboxes and zero hover tooltips', () => {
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
  expect(html).toContain('data-proactive-watch-preview-btn="true"')
  expect(html).not.toContain('type="checkbox"')
  expect(html).not.toContain('data-proactive-watch-confirm-banner="true"')
  expect(html).not.toContain(' title="')
  expect(html).not.toContain('data-klaus-tip')
})

test('BotProactiveWatchSection renders compact inline confirmation preview when pending confirmation', () => {
  const uuid = '79e7b346-b827-4299-8236-c43a023a4dcb'
  const html = renderToStaticMarkup(
    <BotProactiveWatchSection
      bot={{
        id: 'bot-1',
        paused: false,
        proactiveWatch: {
          on: true,
          cadence: 'daily',
          confirmedAt: null,
          topics: [
            {
              id: 'topic-dirty',
              title: `${uuid} 外部报道与用户评价`,
              kind: 'product_mention',
              query: `"${uuid}" acme/desktop`,
              fingerprints: { repos: ['acme/desktop'], domains: ['acme.dev'], keywords: [uuid, 'desktop'] },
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
      }}
      snapshot={sampleSnapshot()}
      connectors={[]}
      onPatchConfig={() => {}}
    />,
  )
  expect(html).toContain('data-proactive-watch-confirm-banner="true"')
  expect(html).toContain('data-proactive-watch-confirm-btn="true"')
  expect(html).toContain('desktop 外部报道与用户评价')
  expect(html).not.toContain(uuid)
  expect(html).not.toContain('type="checkbox"')
  expect(html).not.toContain(' title="')
})

test('BotProactiveWatchSection defaults to compact summary when enabled, and reveals topics & opt-in sources when expanded', () => {
  const enabledBot = {
    id: 'bot-1',
    paused: false,
    proactiveWatch: {
      on: true,
      cadence: 'daily' as const,
      confirmedAt: 1_700_000_000_000,
      topics: sampleTopics(),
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

  // Default active state: collapsed summary
  const summaryHtml = renderToStaticMarkup(
    <BotProactiveWatchSection
      bot={enabledBot}
      snapshot={sampleSnapshot()}
      connectors={connectors}
      onPatchConfig={() => {}}
    />,
  )
  expect(summaryHtml).toContain('data-proactive-watch-summary="true"')
  expect(summaryHtml).toContain('data-proactive-watch-manage-btn="true"')
  expect(summaryHtml).toContain('2 项')
  expect(summaryHtml).toContain('网页 · GitHub')
  expect(summaryHtml).not.toContain('data-proactive-watch-topic=')
  expect(summaryHtml).not.toContain('type="checkbox"')

  // Expanded management with sources open: topics + opt-in switches + budget + mutes
  const expandedHtml = renderToStaticMarkup(
    <BotProactiveWatchSection
      bot={enabledBot}
      snapshot={sampleSnapshot()}
      connectors={connectors}
      onPatchConfig={() => {}}
      initialManageOpen={true}
      initialSourcesOpen={true}
    />,
  )
  expect(expandedHtml).toContain('data-proactive-watch-manage="true"')
  expect(expandedHtml).toContain('data-proactive-watch-topic="topic-gh"')
  expect(expandedHtml).toContain('data-proactive-watch-source="publicWeb"')
  expect(expandedHtml).toContain('data-proactive-watch-source="githubReadOnly"')
  expect(expandedHtml).toContain('data-proactive-watch-source="emailReadOnly"')
  expect(expandedHtml).toContain('data-proactive-watch-private-connector="google-calendar"')
  expect(expandedHtml).toContain('data-proactive-watch-budget="true"')
  expect(expandedHtml).toContain('noisy.example.org')
  expect(expandedHtml).not.toContain('type="checkbox"')
  expect(expandedHtml).not.toContain(' title="')
  expect(expandedHtml).not.toContain('data-klaus-tip')
})

test('isInternalBotMemberOrLookSession hides proactive-watch ephemeral sessions', () => {
  expect(
    isInternalBotMemberOrLookSession('pw-1', { botRole: 'proactive-watch' }),
  ).toBe(true)
  expect(
    isInternalBotMemberOrLookSession('pw-2', { hostMetadata: { botRole: 'proactive-watch' } }),
  ).toBe(true)
})
