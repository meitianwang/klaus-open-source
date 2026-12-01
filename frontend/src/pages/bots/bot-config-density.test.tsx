import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { botsEn, botsZh } from '../../i18n/bots-messages'
import { BotRightPanel } from './BotRightPanel'
import {
  applyBotGroupsSnapshot,
  applyBotsSnapshot,
  openBotGroupRoom,
  openBotHomeChat,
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

test('compact configuration i18n keys stay synchronized across English and Chinese dictionaries', () => {
  const keys = Object.keys(botsEn).filter(
    k => k.startsWith('bots_config_') || k.startsWith('bots_info_') || k.startsWith('bots_group_'),
  )
  expect(keys.length).toBeGreaterThanOrEqual(15)
  for (const key of keys) {
    expect(typeof botsEn[key]).toBe('string')
    expect(botsEn[key]!.length).toBeGreaterThan(0)
    expect(typeof botsZh[key]).toBe('string')
    expect(botsZh[key]!.length).toBeGreaterThan(0)
  }
})

test('Bot and Group configuration panels tuck prose into FieldInfoButton and defer SOUL/MEMORY editors behind drill-down rows', async () => {
  const win = (globalThis as any).window
  win.currentLang = 'zh'
  const prevKlaus = win.klaus
  win.klaus = {
    bots: {
      ensureHomeSession: async ({ id }: { id: string }) => ({ sessionId: `home-${id}` }),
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
      groupRoom: async () => ({
        group: {
          id: 'grp-compact',
          name: '默认 Bot、开发 Bot',
          customName: false,
          description: '',
          members: [
            { botId: 'default', sessionId: 'gs-1', joinedAt: 1 },
            { botId: 'bot-dev', sessionId: 'gs-2', joinedAt: 2 },
          ],
          memberSnapshots: [],
          replyMode: { kind: 'bot', botId: 'default' },
          lastMessagePreview: '',
          lastSpeakerName: null,
          unreadCount: 0,
          revision: 1,
          workingBotIds: [],
          createdAt: 1,
          updatedAt: 2,
        },
        messages: [],
        hasMoreBefore: false,
      }),
      markGroupRead: async () => ({ order: ['grp-compact'], groups: [] }),
    },
  }

  try {
    syncBotsRailSection('bots')
    applyBotsSnapshot({
      seededDefault: true,
      order: ['default', 'bot-dev'],
      bots: [
        {
          id: 'default',
          name: '默认 Bot',
          glyph: 'bot',
          tone: 'slate',
          description: '日常路由协调',
          soulMarkdown: '# 默认 Bot\n负责跨项目协调与任务路由。',
          skills: [],
          autonomy: 'ask',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          tidyUp: { on: true, every: 'night' },
          homeSessionId: 'home-default',
          botDir: '/tmp/bots/default',
          memoryPath: '/tmp/bots/default/MEMORY.md',
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: 'bot-dev',
          name: '开发 Bot',
          glyph: 'code',
          tone: 'cobalt',
          description: '代码实现',
          soulMarkdown: '专注编码。',
          skills: ['push-code'],
          autonomy: 'auto',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          tidyUp: { on: false, every: 'night' },
          homeSessionId: 'home-bot-dev',
          botDir: '/tmp/bots/dev',
          memoryPath: '/tmp/bots/dev/MEMORY.md',
          createdAt: 3,
          updatedAt: 4,
        },
      ],
    })
    applyBotGroupsSnapshot({
      order: ['grp-compact'],
      groups: [
        {
          id: 'grp-compact',
          name: '默认 Bot、开发 Bot',
          customName: false,
          description: '',
          members: [
            { botId: 'default', sessionId: 'gs-1', joinedAt: 1 },
            { botId: 'bot-dev', sessionId: 'gs-2', joinedAt: 2 },
          ],
          memberSnapshots: [],
          replyMode: { kind: 'bot', botId: 'default' },
          lastMessagePreview: '',
          lastSpeakerName: null,
          unreadCount: 0,
          revision: 1,
          workingBotIds: [],
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    })

    win.currentSessionId = 'home-default'
    await openBotHomeChat('default')
    syncBotPanelSurfaceState('bot-persona', true)
    setBotSettingsOpenInPanel(true)

    const botHtml = renderToStaticMarkup(<BotRightPanel />)
    // No inline textareas or expanded appearance picker on initial Bot configuration view
    expect(botHtml).not.toContain('<textarea')
    expect(botHtml).not.toContain('data-bot-appearance-picker="true"')
    // Drill-down entry rows & preview are rendered instead
    expect(botHtml).toContain('data-bot-open-subview="soul"')
    expect(botHtml).toContain('data-bot-open-subview="memory"')
    expect(botHtml).toContain('负责跨项目协调与任务路由。')
    // Long descriptions are tucked behind click-only (i) FieldInfoButton triggers
    expect(botHtml).toContain('data-bot-field-info="bot-autonomy-info"')
    expect(botHtml).toContain('data-bot-field-info="bots-settings-worker-model-info"')
    expect(botHtml).toContain('data-bot-field-info="bot-skills-info"')
    expect(botHtml).toContain('data-bot-field-info="bot-look-info"')
    expect(botHtml).toContain('data-bot-field-info="bot-tidy-info"')
    expect(botHtml).not.toContain(botsZh.bots_autonomy_ask_desc)
    expect(botHtml).not.toContain(botsZh.bots_worker_model_hint_follow)
    expect(botHtml).not.toContain(botsZh.bots_look_settings_desc)
    expect(botHtml).not.toContain(botsZh.bots_tidy_settings_desc)

    // Group configuration view uses compact member chips + DropdownSelect + (i) triggers
    await openBotGroupRoom('grp-compact')
    syncBotPanelSurfaceState('bot-persona', true)
    setBotSettingsOpenInPanel(true)

    const groupHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(groupHtml).toContain('data-bot-field-info="group-name-info"')
    expect(groupHtml).toContain('data-bot-field-info="group-members-info"')
    expect(groupHtml).toContain('data-bot-field-info="group-reply-mode-info"')
    expect(groupHtml).toContain('id="bots-group-reply-mode-trigger"')
    expect(groupHtml).toContain('id="bots-group-lead-bot-trigger"')
    expect(groupHtml).toContain('data-bot-group-members-toggle="true"')
    expect(groupHtml).not.toContain(botsZh.bots_group_reply_all_desc)
    expect(groupHtml).not.toContain(botsZh.bots_group_reply_mentions_desc)
  } finally {
    await openBotHomeChat('default')
    applyBotGroupsSnapshot({ order: [], groups: [] })
    setBotSettingsOpenInPanel(false)
    syncBotPanelSurfaceState('bot-home', true)
    win.klaus = prevKlaus
  }
})
