import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  botNotificationPolicyEn,
  botNotificationPolicyZh,
  ensureBotNotificationPolicyMessages,
} from '../../i18n/bot-notification-policy-messages'
import { BotNotificationPolicySection } from './BotNotificationPolicySection'
import type { BotDetail } from '../../../../shared/bots'

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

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

function makeSampleBot(overrides: Partial<BotDetail> = {}): BotDetail {
  return {
    id: 'bot-notify-test',
    name: 'Ops Guardian',
    description: 'Monitors deployments and alerts on blockers',
    tone: 'cobalt',
    glyph: 'ops',
    avatarFile: null,
    avatarDataUrl: null,
    homeSessionId: 'sess-ops-home',
    botDir: '/tmp/bots/ops',
    memoryPath: '/tmp/bots/ops/MEMORY.md',
    soulMarkdown: 'Keep deployments healthy.',
    skills: [],
    autonomy: 'ask',
    notificationPolicy: 'urgent_only',
    workerModel: null,
    paused: false,
    lookAround: { on: false, every: 'every-4h', weekdaysOnly: false, focus: '' },
    tidyUp: { on: false, every: 'night' },
    boundChannels: ['feishu'],
    disabledConnectors: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

describe('BotNotificationPolicySection & Bot configuration wiring', () => {
  test('keeps feature copy out of main messages.ts chunk and provides full EN/ZH parity', () => {
    const mainMessagesSource = readFileSync(join(desktopRoot, 'frontend/src/i18n/messages.ts'), 'utf8')
    expect(mainMessagesSource).not.toContain('bot-notification-policy-messages')
    expect(Object.keys(botNotificationPolicyEn).sort()).toEqual(Object.keys(botNotificationPolicyZh).sort())
    ensureBotNotificationPolicyMessages()
  })

  test('renders 3-way segmented control in EN and ZH without native select, hover tooltips, or inline prose', () => {
    const win = (globalThis as any).window
    const prevLang = win.currentLang
    try {
      win.currentLang = 'zh'
      const zhHtml = renderToStaticMarkup(
        <BotNotificationPolicySection
          value="urgent_only"
          infoKey="test-notify-policy"
          onChange={() => {}}
        />,
      )
      expect(zhHtml).toContain('data-bot-notification-policy="urgent_only"')
      expect(zhHtml).toContain('data-bot-notification-policy-option="urgent_only"')
      expect(zhHtml).toContain('data-bot-notification-policy-option="all"')
      expect(zhHtml).toContain('data-bot-notification-policy-option="desktop_only"')
      expect(zhHtml).toContain(botNotificationPolicyZh.bots_notify_policy_label)
      expect(zhHtml).toContain(botNotificationPolicyZh.bots_notify_policy_urgent_only)
      expect(zhHtml).toContain(botNotificationPolicyZh.bots_notify_policy_all)
      expect(zhHtml).toContain(botNotificationPolicyZh.bots_notify_policy_desktop_only)
      expect(zhHtml).toContain('data-bot-field-info="test-notify-policy"')
      expect(zhHtml).not.toContain(botNotificationPolicyZh.bots_notify_policy_urgent_only_desc)
      expect(zhHtml).not.toContain('<select')
      expect(zhHtml).not.toContain('title=')
      expect(zhHtml).not.toContain('data-klaus-tip=')

      win.currentLang = 'en'
      const enHtml = renderToStaticMarkup(
        <BotNotificationPolicySection
          value="all"
          infoKey="test-notify-policy-en"
          onChange={() => {}}
        />,
      )
      expect(enHtml).toContain('data-bot-notification-policy="all"')
      expect(enHtml).toContain(botNotificationPolicyEn.bots_notify_policy_label)
      expect(enHtml).toContain(botNotificationPolicyEn.bots_notify_policy_urgent_only)
      expect(enHtml).toContain(botNotificationPolicyEn.bots_notify_policy_all)
      expect(enHtml).toContain(botNotificationPolicyEn.bots_notify_policy_desktop_only)
    } finally {
      win.currentLang = prevLang
    }
  })

  test('mounts inside both BotRightPanel Configuration tab and BotCreateView without regressing panel density or tooltip policy', async () => {
    const [
      { BotRightPanel },
      { BotCreateView },
      { applyBotsSnapshot, openBotHomeChat, setBotSettingsOpenInPanel, syncBotPanelSurfaceState, syncBotsRailSection },
    ] = await Promise.all([
      import('./BotRightPanel'),
      import('./BotsPage'),
      import('./store'),
    ])
    const win = (globalThis as any).window
    const prevKlaus = win.klaus
    const prevSessionId = win.currentSessionId
    const sample = makeSampleBot({ notificationPolicy: 'desktop_only' })
    try {
      win.currentLang = 'zh'
      win.klaus = {
        bots: {
          ensureHomeSession: async () => ({ sessionId: sample.homeSessionId }),
          activity: async ({ id }: { id: string }) => ({
            botId: id,
            paused: false,
            items: [],
            automations: [],
            channels: [],
            connectors: [],
            channelSessions: [],
            upNext: { items: [], state: { running: false, seenAt: 0, nextAt: null, error: null } },
            tidyUp: { running: false, lastTidiedAt: 0, nextAt: null, error: null, lastSummary: null },
          }),
        },
      }
      syncBotsRailSection('bots')
      applyBotsSnapshot({ bots: [sample], order: [sample.id], seededDefault: true })
      win.currentSessionId = sample.homeSessionId
      await openBotHomeChat(sample.id)
      syncBotPanelSurfaceState('bot-persona', true)
      setBotSettingsOpenInPanel(true)

      const panelHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(panelHtml).toContain('data-bot-notification-policy="desktop_only"')
      expect(panelHtml).toContain('data-bot-field-info="bot-notification-policy-info"')
      expect(panelHtml).not.toContain(botNotificationPolicyZh.bots_notify_policy_desktop_only_desc)
      expect(panelHtml).not.toContain('<select')
      expect(panelHtml).not.toContain('title=')
      expect(panelHtml).not.toContain('data-klaus-tip=')

      const createHtml = renderToStaticMarkup(<BotCreateView initialTemplateId="dev" hasExistingBots />)
      expect(createHtml).toContain('data-bot-notification-policy="urgent_only"')
      expect(createHtml).toContain('data-bot-field-info="create-bot-notification-policy"')
      expect(createHtml).not.toContain(botNotificationPolicyZh.bots_notify_policy_urgent_only_desc)
      expect(createHtml).not.toContain('<select')
      expect(createHtml).not.toContain('title=')
      expect(createHtml).not.toContain('data-klaus-tip=')
    } finally {
      setBotSettingsOpenInPanel(false)
      syncBotPanelSurfaceState('bot-home', true)
      await new Promise(resolve => setTimeout(resolve, 10))
      win.klaus = prevKlaus
      win.currentSessionId = prevSessionId
    }
  })
})
