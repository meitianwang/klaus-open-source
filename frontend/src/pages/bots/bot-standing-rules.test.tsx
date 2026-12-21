import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  BOT_STANDING_RULE_CATEGORIES,
  createDefaultBotStandingRules,
  resolveStandingRuleDecision,
  type BotStandingRulesConfig,
} from '../../../../shared/bots'
import { I18N } from '../../i18n'
import { BOT_STANDING_RULES_MESSAGES } from '../../i18n/bot-standing-rules-messages'
import { BotRightPanel } from './BotRightPanel'
import { BotStandingRulesEditor } from './BotStandingRulesEditor'
import { applyBotsSnapshot, openBotHomeChat, setBotSettingsOpenInPanel, syncBotPanelSurfaceState } from './store'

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

test('bot standing rules i18n module populates symmetric English and Chinese keys without touching core messages', () => {
  const keys = Object.keys(BOT_STANDING_RULES_MESSAGES)
  expect(keys.length).toBeGreaterThanOrEqual(25)
  for (const key of keys) {
    expect(typeof I18N.en[key]).toBe('string')
    expect(I18N.en[key]!.length).toBeGreaterThan(0)
    expect(typeof I18N.zh[key]).toBe('string')
    expect(I18N.zh[key]!.length).toBeGreaterThan(0)
  }
})

test('BotStandingRulesEditor renders all 5 default templates, 3-tier radio controls, custom rules, and zero native select/textarea/tooltips', () => {
  const win = (globalThis as any).window
  win.currentLang = 'zh'

  const askHtml = renderToStaticMarkup(
    <BotStandingRulesEditor
      idPrefix="test-ask"
      autonomy="ask"
      value={null}
      onChange={() => {}}
    />,
  )

  for (const cat of BOT_STANDING_RULE_CATEGORIES) {
    expect(askHtml).toContain(`data-standing-rule-category="${cat}"`)
  }
  expect(askHtml).toContain('直接做')
  expect(askHtml).toContain('先问我')
  expect(askHtml).toContain('交还我')
  expect(askHtml).toContain('data-standing-rule-tier="local-draft-and-test:act"')
  expect(askHtml).toContain('data-standing-rule-tier="external-delivery:ask"')
  expect(askHtml).toContain('data-standing-rule-tier="account-and-sensitive:handoff"')
  expect(askHtml).not.toContain('data-bot-standing-rules-reset="true"')
  expect(askHtml).not.toContain('<select')
  expect(askHtml).not.toContain('<textarea')
  expect(askHtml).not.toContain('data-klaus-tip=')
  expect(askHtml).not.toContain(' title=')

  // Customized rules show note preview, custom rule delete trigger, and reset button.
  const customValue: BotStandingRulesConfig = {
    rules: [
      ...createDefaultBotStandingRules('ask').rules.map(r =>
        r.category === 'publish_and_push'
          ? { ...r, decision: 'handoff' as const, note: '仅在本地工作树提交，禁执行 git push' }
          : r,
      ),
      {
        id: 'custom-public-reply',
        category: 'custom',
        enabled: true,
        decision: 'handoff',
        label: '回复外部评论',
        note: '生成草稿后交还我本人发出',
        enforcesCategory: 'external_delivery',
      },
    ],
  }

  const customHtml = renderToStaticMarkup(
    <BotStandingRulesEditor
      idPrefix="test-custom"
      autonomy="ask"
      value={customValue}
      onChange={() => {}}
    />,
  )
  expect(customHtml).toContain('data-bot-standing-rules-reset="true"')
  expect(customHtml).toContain('仅在本地工作树提交，禁执行 git push')
  expect(customHtml).toContain('回复外部评论')
  expect(customHtml).toContain('data-standing-rule-delete="custom-public-reply"')
  expect(resolveStandingRuleDecision(customValue, 'ask', 'publish_and_push').decision).toBe('handoff')
})

test('BotRightPanel mounts BotStandingRulesEditor inside Behavior settings while preserving zero-textarea density', async () => {
  const win = (globalThis as any).window
  const prevKlaus = win.klaus
  win.currentLang = 'zh'
  win.klaus = {
    ...(prevKlaus ?? {}),
    bots: {
      ...(prevKlaus?.bots ?? {}),
      ensureHomeSession: async () => ({ sessionId: 'home-rules-bot' }),
      activity: async () => ({ items: [], automations: [], workers: [], channels: [] }),
      readMemory: async () => ({ soulMarkdown: '# Bot', memoryMarkdown: '' }),
    },
  }
  try {
    applyBotsSnapshot({
      seededDefault: true,
      order: ['bot-rules'],
      bots: [
        {
          id: 'bot-rules',
          name: '规则验证 Bot',
          glyph: 'ops',
          tone: 'cobalt',
          description: '验证三档常驻规则表',
          soulMarkdown: '# 规则验证 Bot',
          skills: [],
          autonomy: 'ask',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          tidyUp: { on: true, every: 'night' },
          homeSessionId: 'home-rules-bot',
          botDir: '/tmp/bots/bot-rules',
          memoryPath: '/tmp/bots/bot-rules/MEMORY.md',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })
    win.currentSessionId = 'home-rules-bot'
    await openBotHomeChat('bot-rules')
    syncBotPanelSurfaceState('bot-persona', true)
    setBotSettingsOpenInPanel(true)

    const panelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(panelHtml).toContain('data-bot-standing-rules="bot-settings"')
    expect(panelHtml).toContain('data-bot-field-info="bot-settings-standing-rules-info"')
    expect(panelHtml).not.toContain('<textarea')
    expect(panelHtml).not.toContain('<select')
  } finally {
    setBotSettingsOpenInPanel(false)
    syncBotPanelSurfaceState('bot-home', true)
    win.klaus = prevKlaus
  }
})
