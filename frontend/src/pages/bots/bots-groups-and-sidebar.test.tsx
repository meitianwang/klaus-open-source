import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { layoutBotGroupFaceCluster } from '../../../../shared/bots'
import { BotGroupAvatar } from './BotAvatar'
import {
  applyBotGroupsSnapshot,
  applyBotsSnapshot,
  botGroupScopeId,
  getBotsState,
  handleBotGroupPushEvent,
  isBotHomeSession,
  parseBotGroupScopeId,
} from './store'
import {
  BotsSecondaryPane,
  parseBotsSidebarSectionsCollapse,
} from '../../chat/sidebar/secondary-module-panes'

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

test('BotsSecondaryPane renders collapsible 群聊 section above Bot section with independent header actions', () => {
  applyBotsSnapshot({
    seededDefault: true,
    order: ['default', 'bot-video', 'bot-ops'],
    bots: [
      {
        id: 'default',
        name: '开发 Bot',
        glyph: 'code',
        tone: 'cobalt',
        description: '项目开发调度',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-dev',
        createdAt: 1,
        updatedAt: 10,
        soulMarkdown: '',
        botDir: '/tmp/bots/default',
        memoryPath: '/tmp/bots/default/MEMORY.md',
      },
      {
        id: 'bot-video',
        name: '剪辑 Bot',
        glyph: 'video',
        tone: 'ember',
        description: '短视频剪辑',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-video',
        createdAt: 2,
        updatedAt: 20,
        soulMarkdown: '',
        botDir: '/tmp/bots/bot-video',
        memoryPath: '/tmp/bots/bot-video/MEMORY.md',
      },
      {
        id: 'bot-ops',
        name: '运维 Bot',
        glyph: 'ops',
        tone: 'moss',
        description: '资源巡检',
        skills: [],
        autonomy: 'auto',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'mornings', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-ops',
        createdAt: 3,
        updatedAt: 30,
        soulMarkdown: '',
        botDir: '/tmp/bots/bot-ops',
        memoryPath: '/tmp/bots/bot-ops/MEMORY.md',
      },
    ],
  })

  applyBotGroupsSnapshot({
    order: ['grp-release'],
    groups: [
      {
        id: 'grp-release',
        name: '发版协同群',
        customName: true,
        description: '',
        members: [
          { botId: 'default', sessionId: 'g-s-1', lastSeenSequence: 0, joinedAt: 1 },
          { botId: 'bot-video', sessionId: 'g-s-2', lastSeenSequence: 0, joinedAt: 1 },
          { botId: 'bot-ops', sessionId: 'g-s-3', lastSeenSequence: 0, joinedAt: 1 },
        ],
        replyMode: { kind: 'all' },
        createdAt: 10,
        updatedAt: 50,
        lastMessagePreview: '准备切基线',
        lastSpeakerName: '开发 Bot',
        unreadCount: 2,
        revision: 1,
        workingBotIds: [],
        memberSnapshots: [
          { botId: 'default', name: '开发 Bot', tone: 'cobalt', glyph: 'code', description: '', paused: false },
          { botId: 'bot-video', name: '剪辑 Bot', tone: 'ember', glyph: 'video', description: '', paused: false },
          { botId: 'bot-ops', name: '运维 Bot', tone: 'moss', glyph: 'ops', description: '', paused: false },
        ],
      },
    ],
  })

  const html = renderToStaticMarkup(<BotsSecondaryPane />)
  const groupsIdx = html.indexOf('data-bots-section="groups"')
  const botsIdx = html.indexOf('data-bots-section="bots"')
  expect(groupsIdx).toBeGreaterThan(-1)
  expect(botsIdx).toBeGreaterThan(groupsIdx)
  expect(html).toContain('data-section-toggle="groups"')
  expect(html).toContain('data-section-toggle="bots"')
  expect(html).toContain('data-action-new-bot-group="true"')
  expect(html).toContain('data-action-new-bot="true"')
  expect(html).toContain('data-bot-group-id="grp-release"')
  expect(html).toContain('发版协同群')
  expect(html).toContain('data-bot-id="default"')
  expect(html).toContain('data-bot-id="bot-video"')
  expect(html).toContain('data-bot-id="bot-ops"')
  expect(html).not.toContain(' title="')
  expect(html).not.toContain('data-klaus-tip=')
})

test('BotGroupAvatar cluster layout, bot-group scope helpers, and streaming push reducer work end to end', () => {
  expect(layoutBotGroupFaceCluster(2).slots.length).toBe(2)
  expect(layoutBotGroupFaceCluster(3).slots.length).toBe(3)
  expect(layoutBotGroupFaceCluster(5).slots.length).toBe(3)
  expect(layoutBotGroupFaceCluster(5).overflowCount).toBe(2)

  const avatarMarkup = renderToStaticMarkup(
    <BotGroupAvatar
      size={24}
      members={[
        { tone: 'cobalt', glyph: 'code' },
        { tone: 'ember', glyph: 'video' },
        { tone: 'moss', glyph: 'ops' },
      ]}
    />,
  )
  expect(avatarMarkup).toContain('svg')

  const scope = botGroupScopeId('grp-release')
  expect(scope).toBe('bot-group:grp-release')
  expect(parseBotGroupScopeId(scope)).toBe('grp-release')
  expect(isBotHomeSession(scope)).toBe(true)

  expect(parseBotsSidebarSectionsCollapse('{"groups":true,"bots":false}')).toEqual({
    groups: true,
    bots: false,
  })
  expect(parseBotsSidebarSectionsCollapse('invalid-json')).toEqual({
    groups: false,
    bots: false,
  })

  // Seed room state via `room-updated` and verify live `turn-delta` merges cleanly.
  const grp = getBotsState().groups[0]!
  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId: 'grp-release',
    group: grp,
    message: {
      id: 'msg-1',
      groupId: 'grp-release',
      sequence: 1,
      rootSequence: 1,
      author: { kind: 'user' },
      text: '@开发 Bot 检查一下构建',
      createdAt: 100,
      turns: [
        {
          turnId: 'turn-1',
          botId: 'default',
          botName: '开发 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          sessionId: 'g-s-1',
          round: 1,
          status: 'queued',
          text: '',
          createdThreadIds: [],
          startedAt: 100,
        },
      ],
    },
  })

  handleBotGroupPushEvent({
    type: 'turn-delta',
    groupId: 'grp-release',
    messageId: 'msg-1',
    turnId: 'turn-1',
    botId: 'default',
    status: 'streaming',
    text: '正在派发构建检查会话…',
    createdThreadIds: ['dispatched-build-1'],
  })

  const updatedTurn = getBotsState().roomsByGroupId['grp-release']?.messages[0]?.turns[0]
  expect(updatedTurn?.status).toBe('streaming')
  expect(updatedTurn?.text).toBe('正在派发构建检查会话…')
  expect(updatedTurn?.createdThreadIds).toEqual(['dispatched-build-1'])
})
