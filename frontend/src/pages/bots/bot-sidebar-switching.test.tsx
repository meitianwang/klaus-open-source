import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BotDetail, BotGroupSummary } from '../../../../shared/bots'
import { BotsSecondaryPane } from '../../chat/sidebar/secondary-module-panes'
import { BotHeaderBar } from './BotsPage'
import { BotRightPanel } from './BotRightPanel'
import {
  applyBotGroupsSnapshot,
  applyBotsSnapshot,
  deleteBotProfile,
  getBotsState,
  openBotCreateView,
  openBotGroupCreateView,
  openBotGroupRoom,
  openBotHomeChat,
  returnFromBotsCreateOverlay,
  syncBotPanelSurfaceState,
  syncBotSessionsProjection,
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

function makeBot(id: string, name: string, homeSessionId: string | null): BotDetail {
  return {
    id,
    name,
    glyph: 'code',
    tone: 'cobalt',
    description: `${name} 描述`,
    skills: [],
    autonomy: 'ask',
    paused: false,
    boundChannels: [],
    disabledConnectors: [],
    lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
    homeSessionId,
    createdAt: 1,
    updatedAt: 10,
    soulMarkdown: '',
    botDir: `/tmp/bots/${id}`,
    memoryPath: `/tmp/bots/${id}/MEMORY.md`,
  }
}

function emptyActivity(botId: string) {
  return {
    botId,
    paused: false,
    items: [],
    automations: [],
    channels: [],
    connectors: [],
    channelSessions: [],
    upNext: { state: { running: false, seenAt: 0 }, items: [] },
  }
}

function makeGroup(id: string, name: string, botIds: string[]): BotGroupSummary {
  return {
    id,
    name,
    customName: true,
    description: '',
    members: botIds.map((botId, idx) => ({
      botId,
      sessionId: `${id}-s-${idx}`,
      lastSeenSequence: 0,
      joinedAt: 1,
    })),
    replyMode: { kind: 'mentions' },
    createdAt: 1,
    updatedAt: 20,
    lastMessagePreview: '',
    lastSpeakerName: '',
    unreadCount: 0,
    revision: 1,
    workingBotIds: [],
    memberSnapshots: botIds.map(botId => ({
      botId,
      name: botId,
      tone: 'cobalt',
      glyph: 'code',
      description: '',
      paused: false,
    })),
  }
}

test('rapid Bot-to-Group switching cancels late ensureHomeSession navigation and keeps left/header/right surfaces in lockstep', async () => {
  const win = (globalThis as any).window
  const prevKlaus = win.klaus
  const prevOpenChat = win.klausOpenBotChatSession
  const prevOpenGroup = win.klausOpenBotGroupRoomSurface
  const prevBeginNav = win.klausBeginBotHomeNavigation
  const prevHideGroup = win.klausHideBotGroupRoomSurface
  const prevCurrentSessionId = win.currentSessionId

  const openedChatSessions: string[] = []
  const openedGroupRooms: string[] = []
  let hideGroupCount = 0
  let resolveSlowEnsure: ((res: { sessionId: string; bot: BotDetail }) => void) | null = null

  const botA = makeBot('bot-a', '研发 Bot', 'home-a')
  const botB = makeBot('bot-b', '运营 Bot', null)
  const botC = makeBot('bot-c', '测试 Bot', 'home-c')
  const group1 = makeGroup('grp-1', '核心协同群', ['bot-a', 'bot-c'])

  win.currentSessionId = 'home-a'
  win.klausOpenBotChatSession = (sid: string) => {
    openedChatSessions.push(sid)
  }
  win.klausOpenBotGroupRoomSurface = (gid: string) => {
    openedGroupRooms.push(gid)
  }
  win.klausBeginBotHomeNavigation = () => {}
  win.klausHideBotGroupRoomSurface = () => {
    hideGroupCount++
  }
  let liveBotsList = [botA, botB, botC]
  win.klaus = {
    bots: {
      list: async () => ({
        seededDefault: false,
        order: liveBotsList.map(b => b.id),
        bots: liveBotsList,
      }),
      ensureHomeSession: ({ id }: { id: string }) => new Promise<{ sessionId: string; bot: BotDetail }>(resolve => {
        if (id === 'bot-b') {
          resolveSlowEnsure = (res) => {
            liveBotsList = liveBotsList.map(b => (b.id === 'bot-b' ? res.bot : b))
            resolve(res)
          }
        } else {
          resolve({ sessionId: `home-${id}`, bot: { ...botA, id, homeSessionId: `home-${id}` } })
        }
      }),
      getGroup: async ({ id }: { id: string }) => ({
        group: group1.id === id ? group1 : makeGroup(id, id, ['bot-a', 'bot-c']),
        messages: [],
        hasMore: false,
      }),
      activity: async ({ id }: { id: string }) => emptyActivity(id),
    },
  }

  try {
    syncBotsRailSection('bots')
    applyBotsSnapshot({ seededDefault: false, order: ['bot-a', 'bot-b', 'bot-c'], bots: [botA, botB, botC] })
    applyBotGroupsSnapshot({ order: ['grp-1'], groups: [group1] })

    await openBotHomeChat('bot-a')
    expect(openedChatSessions).toEqual(['home-a'])
    expect(hideGroupCount).toBe(0)

    // Switch to Bot C while window.currentSessionId is still lagging on 'home-a':
    // header, left sidebar active row, and right panel must all immediately show Bot C.
    await openBotHomeChat('bot-c')
    win.currentSessionId = 'home-a'
    syncBotPanelSurfaceState('bot-persona', true)
    const headerHtml = renderToStaticMarkup(<BotHeaderBar />)
    const leftHtml = renderToStaticMarkup(<BotsSecondaryPane />)
    const rightHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(headerHtml).toContain('测试 Bot')
    expect(headerHtml).not.toContain('研发 Bot')
    expect(leftHtml).toMatch(/data-bot-id="bot-c"[^>]*aria-current="page"/)
    expect(leftHtml).not.toMatch(/data-bot-id="bot-a"[^>]*aria-current="page"/)
    expect(rightHtml).toContain('测试 Bot')
    expect(rightHtml).not.toContain('研发 Bot')

    // Click Bot B (slow ensureHomeSession), then immediately click Group 1 before ensureHomeSession finishes.
    const pendingBotB = openBotHomeChat('bot-b')
    await openBotGroupRoom('grp-1')
    expect(getBotsState().subMode).toBe('group')
    expect(getBotsState().activeGroupId).toBe('grp-1')
    expect(openedGroupRooms).toEqual(['grp-1'])

    // Now resolve the stale ensureHomeSession for Bot B: it must NOT hijack the active Group view.
    resolveSlowEnsure!({
      sessionId: 'home-b',
      bot: { ...botB, homeSessionId: 'home-b' },
    })
    await pendingBotB

    expect(getBotsState().subMode).toBe('group')
    expect(getBotsState().activeGroupId).toBe('grp-1')
    expect(openedChatSessions).not.toContain('home-b')
    // Bot B's materialized homeSessionId is still cached so a subsequent click is instant.
    expect(getBotsState().bots.find(b => b.id === 'bot-b')?.homeSessionId).toBe('home-b')
  } finally {
    win.klaus = prevKlaus
    win.klausOpenBotChatSession = prevOpenChat
    win.klausOpenBotGroupRoomSurface = prevOpenGroup
    win.klausBeginBotHomeNavigation = prevBeginNav
    win.klausHideBotGroupRoomSurface = prevHideGroup
    win.currentSessionId = prevCurrentSessionId
  }
})

test('create overlays stay stable across background session syncs, and deleting a non-active Bot preserves the current Bot or Group view', async () => {
  const win = (globalThis as any).window
  const prevKlaus = win.klaus
  const prevOpenChat = win.klausOpenBotChatSession
  const prevOpenGroup = win.klausOpenBotGroupRoomSurface
  const prevOpenOverlay = win.klausOpenBotsOverlayView
  const prevBeginNav = win.klausBeginBotHomeNavigation

  const openedChatSessions: string[] = []
  const openedGroupRooms: string[] = []

  const botA = makeBot('bot-a', '研发 Bot', 'home-a')
  const botB = makeBot('bot-b', '运营 Bot', 'home-b')
  const botC = makeBot('bot-c', '临时 Bot', 'home-c')
  const group1 = makeGroup('grp-1', '研发群', ['bot-a', 'bot-b'])

  let liveBots = [botA, botB, botC]
  let liveGroups = [group1]

  win.klausOpenBotChatSession = (sid: string) => {
    openedChatSessions.push(sid)
  }
  win.klausOpenBotGroupRoomSurface = (gid: string) => {
    openedGroupRooms.push(gid)
  }
  win.klausOpenBotsOverlayView = () => {}
  win.klausBeginBotHomeNavigation = () => {}
  win.klaus = {
    bots: {
      delete: async ({ id }: { id: string }) => {
        liveBots = liveBots.filter(b => b.id !== id)
        return {
          seededDefault: false,
          order: liveBots.map(b => b.id),
          bots: liveBots,
        }
      },
      listGroups: async () => ({
        order: liveGroups.map(g => g.id),
        groups: liveGroups,
      }),
      getGroup: async ({ id }: { id: string }) => ({
        group: liveGroups.find(g => g.id === id) ?? group1,
        messages: [],
        hasMore: false,
      }),
      activity: async ({ id }: { id: string }) => emptyActivity(id),
    },
  }

  try {
    syncBotsRailSection('bots')
    applyBotsSnapshot({ seededDefault: false, order: ['bot-a', 'bot-b', 'bot-c'], bots: liveBots })
    applyBotGroupsSnapshot({ order: ['grp-1'], groups: liveGroups })

    // Enter Group 1, open New Group overlay, and simulate background session projection while window.currentSessionId is 'home-a'.
    await openBotGroupRoom('grp-1')
    openBotGroupCreateView()
    expect(getBotsState().subMode).toBe('create-group')

    syncBotSessionsProjection({
      dispatched: [],
      homeStatus: {},
      currentSessionId: 'home-a',
    })
    expect(getBotsState().subMode).toBe('create-group')
    expect(getBotsState().activeTarget).toEqual({ kind: 'group', groupId: 'grp-1' })

    // Cancel from create-group returns to Group 1 rather than jumping to Bot A.
    returnFromBotsCreateOverlay()
    expect(getBotsState().subMode).toBe('group')
    expect(getBotsState().activeGroupId).toBe('grp-1')

    // Deleting non-active Bot C while viewing Group 1 keeps the user on Group 1.
    openedChatSessions.length = 0
    await deleteBotProfile('bot-c')
    expect(getBotsState().subMode).toBe('group')
    expect(getBotsState().activeGroupId).toBe('grp-1')
    expect(openedChatSessions).toEqual([])

    // Switch to Bot B, then delete non-active Bot A -> stays on Bot B without jumping to bots[0].
    await openBotHomeChat('bot-b')
    openedChatSessions.length = 0
    openBotCreateView('dev')
    syncBotSessionsProjection({
      dispatched: [],
      homeStatus: {},
      currentSessionId: 'home-b',
    })
    expect(getBotsState().subMode).toBe('create')
    await openBotHomeChat('bot-b')
    openedChatSessions.length = 0
    await deleteBotProfile('bot-a')
    expect(getBotsState().subMode).toBe('chat')
    expect(getBotsState().activeBotId).toBe('bot-b')
    expect(openedChatSessions).toEqual([])
  } finally {
    win.klaus = prevKlaus
    win.klausOpenBotChatSession = prevOpenChat
    win.klausOpenBotGroupRoomSurface = prevOpenGroup
    win.klausOpenBotsOverlayView = prevOpenOverlay
    win.klausBeginBotHomeNavigation = prevBeginNav
  }
})
