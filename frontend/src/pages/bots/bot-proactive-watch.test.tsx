import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  botProactiveWatchEn,
  botProactiveWatchZh,
  registerBotProactiveWatchMessages,
} from '../../i18n/bot-proactive-watch-messages'
import { DEFAULT_BOT_PROACTIVE_WATCH, type BotProactiveWatchSnapshot } from '../../../../shared/bots'
import { BotProactiveWatchSection } from './BotProactiveWatchSection'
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

test('proactive watch i18n keys stay synchronized across EN and ZH dictionaries', () => {
  const enKeys = Object.keys(botProactiveWatchEn).sort()
  const zhKeys = Object.keys(botProactiveWatchZh).sort()
  expect(enKeys).toEqual(zhKeys)
  for (const key of enKeys) {
    expect((botProactiveWatchEn as Record<string, string>)[key]!.length).toBeGreaterThan(0)
    expect((botProactiveWatchZh as Record<string, string>)[key]!.length).toBeGreaterThan(0)
  }
})

test('BotProactiveWatchSection defaults OFF cleanly and emits zero hover tooltips', () => {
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
  expect(html).not.toContain('data-proactive-watch-confirm-banner="true"')
  // Right panel interaction policy: never emit hover tooltips (`title=` or `data-klaus-tip`).
  expect(html).not.toContain(' title="')
  expect(html).not.toContain('data-klaus-tip')
})

test('BotProactiveWatchSection renders confirmation banner, fingerprint pills, separate opt-in sources, and daily budget', () => {
  const snapshot: BotProactiveWatchSnapshot = {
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
              id: 'topic-gh',
              title: 'acme/desktop 未回复 Issue',
              kind: 'github_repo',
              query: 'acme/desktop open issues',
              fingerprints: { repos: ['acme/desktop'], domains: ['acme.dev'], keywords: ['acme'] },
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
      snapshot={snapshot}
      connectors={[
        {
          id: 'google-calendar',
          title: 'Google Calendar',
          description: 'Calendar events',
          available: true,
          globallyEnabled: true,
          enabledForBot: true,
          toolCount: 4,
          permissionState: 'granted',
        },
      ]}
      onPatchConfig={() => {}}
    />,
  )

  expect(html).toContain('data-proactive-watch-confirm-banner="true"')
  expect(html).toContain('data-proactive-watch-confirm-btn="true"')
  expect(html).toContain('acme/desktop')
  expect(html).toContain('acme.dev')
  expect(html).toContain('data-proactive-watch-source="emailReadOnly"')
  expect(html).toContain('data-proactive-watch-private-connector="google-calendar"')
  expect(html).toContain('data-proactive-watch-budget="true"')
  expect(html).toContain('noisy.example.org')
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
