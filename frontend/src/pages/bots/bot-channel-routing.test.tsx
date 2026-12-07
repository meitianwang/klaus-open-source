import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BotDetail } from '../../../../shared/bots'

let previousWindow: unknown
let hadWindow = false

beforeAll(() => {
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  previousWindow = (globalThis as any).window
  ;(globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    currentLang: 'zh',
    klaus: {
      bots: {
        list: async () => ({ bots: [], order: [] }),
        activity: async () => null,
      },
      botGroups: {
        list: async () => ({ groups: [], order: [] }),
      },
    },
  }
})

afterAll(() => {
  if (hadWindow) (globalThis as any).window = previousWindow
  else delete (globalThis as any).window
})

function makeBot(overrides: Partial<BotDetail> = {}): BotDetail {
  return {
    id: 'bot-exec',
    name: '执行 Bot',
    glyph: 'bot',
    tone: 'cobalt',
    description: '负责日常执行',
    soulMarkdown: '',
    skills: [],
    autonomy: 'ask',
    paused: false,
    boundChannels: ['wechat'],
    disabledConnectors: [],
    lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
    homeSessionId: 'bot-home-1',
    botDir: '/tmp/bots/bot-exec',
    memoryPath: '/tmp/bots/bot-exec/MEMORY.md',
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  }
}

describe('Bot channel session routing and right-panel projection', () => {
  test('projects group channel sessions to the bound Bot, omits direct channel sessions, and tracks homeSessionId before session list refresh', async () => {
    const store = await import('./store')
    const { syncBotsProjectionOnly } = await import('../../chat/sidebar/module-sessions-bridge')
    const { BotRightPanel } = await import('./BotRightPanel')

    const execBot = makeBot({ boundChannels: ['wechat'], homeSessionId: 'fresh-home-id' })
    ;(globalThis as any).window.klaus.bots.list = async () => ({
      bots: [execBot],
      order: [execBot.id],
    })
    await store.refreshBotsList()

    // Even when `fresh-home-id` has not landed in `sessions` yet, working/unread on
    // the Bot's home session updates homeSessionStatusById and computeBotMetrics;
    // group WeChat conversations attach to the Bot while direct channel threads do not.
    syncBotsProjectionOnly({
      sessions: [
        {
          id: 'ch-direct-legacy',
          title: 'WeChat · Alice',
          updatedAt: 300,
          threadSource: 'channel',
          workdir: execBot.botDir,
          initiatedByBotId: execBot.id,
          hostMetadata: {
            threadSource: 'channel',
            initiatedByBotId: execBot.id,
            channel: { channelId: 'wechat', chatType: 'direct', botId: execBot.id },
          },
        } as any,
        {
          id: 'ch-group-1',
          title: 'WeChat · 项目群',
          updatedAt: 500,
          threadSource: 'channel',
          workdir: execBot.botDir,
          initiatedByBotId: execBot.id,
          hostMetadata: {
            threadSource: 'channel',
            initiatedByBotId: execBot.id,
            channel: { channelId: 'wechat', chatType: 'group', botId: execBot.id },
          },
        } as any,
      ],
      activeSessionId: 'fresh-home-id',
      detectChannelPrefix: (_id, s) => ((s.hostMetadata as any)?.channel?.channelId ?? null),
      channelSessionUnreadCount: id => (id === 'ch-group-1' ? 2 : 0),
      sidebarSessionWait: () => ({ count: 0, kind: null, snooze: null }),
      isSidebarSessionWorking: id => id === 'fresh-home-id',
      isSidebarSessionCompleteUnread: () => false,
      sessionDisplayTitle: s => s.title || s.id,
      isWorktreeSessionWorkdir: () => false,
    })

    const snap = store.getBotsState()
    expect(snap.dispatchedSessions.map(item => item.id)).toEqual(['ch-group-1'])
    expect(snap.dispatchedSessions[0]?.channelName).toBe('WeChat')
    expect(snap.dispatchedSessions[0]?.unread).toBe(true)

    const metrics = store.computeBotMetrics(execBot, snap)
    expect(metrics.workingCount).toBe(1)
    expect(metrics.unreadCount).toBe(1)

    store.syncBotPanelSurfaceState('bot-chats', true)
    const html = renderToStaticMarkup(<BotRightPanel />)
    expect(html).toContain('WeChat')
    expect(html).toContain('WeChat · 项目群')
    expect(html).not.toContain('WeChat · Alice')

    // Switching the channel back to ordinary conversations removes group channel items from the Bot.
    const unboundBot = makeBot({ boundChannels: [], homeSessionId: 'fresh-home-id' })
    ;(globalThis as any).window.klaus.bots.list = async () => ({
      bots: [unboundBot],
      order: [unboundBot.id],
    })
    await store.refreshBotsList()
    syncBotsProjectionOnly({
      sessions: [
        {
          id: 'ch-group-1',
          title: 'WeChat · 项目群',
          updatedAt: 500,
          threadSource: 'channel',
          workdir: unboundBot.botDir,
          initiatedByBotId: unboundBot.id,
          hostMetadata: {
            threadSource: 'channel',
            initiatedByBotId: unboundBot.id,
            channel: { channelId: 'wechat', chatType: 'group', botId: unboundBot.id },
          },
        } as any,
      ],
      activeSessionId: null,
      detectChannelPrefix: (_id, s) => ((s.hostMetadata as any)?.channel?.channelId ?? null),
      channelSessionUnreadCount: () => 0,
      sidebarSessionWait: () => ({ count: 0, kind: null, snooze: null }),
      isSidebarSessionWorking: () => false,
      isSidebarSessionCompleteUnread: () => false,
      sessionDisplayTitle: s => s.title || s.id,
      isWorktreeSessionWorkdir: () => false,
    })
    expect(store.getBotsState().dispatchedSessions).toEqual([])
  })

  test('entering a Bot clears unread dots from completed dispatched tasks and group channels, stays cleared across Bot switches, and re-lights on new arrivals', async () => {
    const store = await import('./store')
    const { syncBotsProjectionOnly } = await import('../../chat/sidebar/module-sessions-bridge')
    const { BotsSecondaryPane } = await import('../../chat/sidebar/secondary-module-panes')

    const defaultBot = makeBot({
      id: 'default',
      name: '默认 Bot',
      boundChannels: ['feishu'],
      homeSessionId: 'home-default',
      botDir: '/tmp/bots/default',
    })
    const devBot = makeBot({
      id: 'bot-dev',
      name: '项目开发 Bot',
      boundChannels: [],
      homeSessionId: 'home-dev',
      botDir: '/tmp/bots/bot-dev',
    })

    const completedLedger = new Set<string>(['worker-pvz', 'home-default'])
    let channelUnread = 2
    let openChatId: string | null = null

    ;(globalThis as any).window.klaus.bots.list = async () => ({
      bots: [defaultBot, devBot],
      order: [defaultBot.id, devBot.id],
    })
    ;(globalThis as any).window.klausIsSessionOpenInChatView = (sid: string) => sid === openChatId
    ;(globalThis as any).window.klausMarkBotSessionsSeen = (botId: string, homeId?: string | null) => {
      if (homeId) completedLedger.delete(homeId)
      if (botId === 'default') completedLedger.delete('worker-pvz')
    }
    ;(globalThis as any).window.klausOpenBotChatSession = (sid: string) => {
      openChatId = sid
      ;(globalThis as any).window.currentSessionId = sid
      completedLedger.delete(sid)
    }

    await store.refreshBotsList()

    const runProjection = (activeSessionId: string | null) => {
      syncBotsProjectionOnly({
        sessions: [
          {
            id: 'home-default',
            title: '默认 Bot',
            updatedAt: 1000,
            threadSource: 'bot',
            botId: 'default',
            botRole: 'home',
            hostMetadata: { threadSource: 'bot', botId: 'default', botRole: 'home' },
          } as any,
          {
            id: 'home-dev',
            title: '项目开发 Bot',
            updatedAt: 900,
            threadSource: 'bot',
            botId: 'bot-dev',
            botRole: 'home',
            hostMetadata: { threadSource: 'bot', botId: 'bot-dev', botRole: 'home' },
          } as any,
          {
            id: 'worker-pvz',
            title: '制作植物大战僵尸小游戏',
            updatedAt: 1100,
            initiatedByBotId: 'default',
            delegatedFrom: 'home-default',
            hostMetadata: { initiatedByBotId: 'default', delegatedFrom: 'home-default' },
          } as any,
          {
            id: 'ch-feishu-group',
            title: 'Feishu · 产品研发周报群',
            updatedAt: 1050,
            threadSource: 'channel',
            hostMetadata: {
              threadSource: 'channel',
              channel: { channelId: 'feishu', chatType: 'group', botId: 'default' },
            },
          } as any,
          {
            id: 'internal-group-member',
            title: '协同群 · 默认 Bot',
            updatedAt: 1200,
            threadSource: 'bot',
            botId: 'default',
            botRole: 'group-member',
            hostMetadata: { threadSource: 'bot', botId: 'default', botRole: 'group-member' },
          } as any,
          {
            id: 'device:remote-host-1:remote-worker-1',
            title: '远端机器默认 Bot 子任务',
            updatedAt: 1300,
            initiatedByBotId: 'default',
            hostMetadata: { initiatedByBotId: 'default' },
          } as any,
        ],
        activeSessionId,
        detectChannelPrefix: (_id, s) => ((s.hostMetadata as any)?.channel?.channelId ?? null),
        channelSessionUnreadCount: id => (id === 'ch-feishu-group' ? channelUnread : 0),
        sidebarSessionWait: () => ({ count: 0, kind: null, snooze: null }),
        isSidebarSessionWorking: () => false,
        isSidebarSessionCompleteUnread: id => completedLedger.has(id) || id === 'internal-group-member' || id.startsWith('device:'),
        sessionDisplayTitle: s => s.title || s.id,
        isWorktreeSessionWorkdir: () => false,
      })
    }

    // 1. Before entering defaultBot, it has unread activity; remote & group-member sessions are excluded.
    runProjection('home-dev')
    expect(store.getBotsState().dispatchedSessions.map(d => d.id)).toEqual(['worker-pvz', 'ch-feishu-group'])
    expect(store.getBotsState().homeSessionStatusById['internal-group-member']?.unread).toBe(false)
    expect(store.computeBotMetrics(defaultBot).unreadCount).toBe(3)
    expect(store.computeTotalBotsAttention().unreadTotal).toBe(1)

    // 2. Enter defaultBot -> unread dot and rail attention clear immediately.
    await store.openBotHomeChat('default')
    runProjection('home-default')
    expect(completedLedger.has('worker-pvz')).toBe(false)
    expect(store.computeBotMetrics(defaultBot).unreadCount).toBe(0)
    expect(store.computeTotalBotsAttention().unreadTotal).toBe(0)
    expect(renderToStaticMarkup(<BotsSecondaryPane />)).not.toContain('dotAttn')

    // 3. Switch to devBot and switch back to defaultBot -> unread dot stays cleared even though
    //    channelUnread is still 2 in the Channels module.
    await store.openBotHomeChat('bot-dev')
    runProjection('home-dev')
    expect(store.computeBotMetrics(defaultBot).unreadCount).toBe(0)
    expect(store.computeTotalBotsAttention().unreadTotal).toBe(0)

    await store.openBotHomeChat('default')
    runProjection('home-default')
    expect(store.computeBotMetrics(defaultBot).unreadCount).toBe(0)
    expect(renderToStaticMarkup(<BotsSecondaryPane />)).not.toContain('dotAttn')

    // 4. Switch back to devBot; a 3rd message arrives in the Feishu group (without updatedAt changing) ->
    //    defaultBot's unread dot lights up again immediately.
    await store.openBotHomeChat('bot-dev')
    runProjection('home-dev')
    channelUnread = 3
    runProjection('home-dev')
    expect(store.computeBotMetrics(defaultBot).unreadCount).toBe(1)
    expect(store.computeTotalBotsAttention().unreadTotal).toBe(1)
  })

  test('entering a Bot while the right side panel is collapsed clears unseen suggestions and keeps them cleared across switches', async () => {
    const store = await import('./store')
    const botA = makeBot({ id: 'bot-a', name: '甲 Bot', boundChannels: [], homeSessionId: 'home-a' })
    const botB = makeBot({ id: 'bot-b', name: '乙 Bot', boundChannels: [], homeSessionId: 'home-b' })

    let openChatId: string | null = 'home-b'
    let persistedSeenAt = 0
    const makeActivity = () => ({
      botId: 'bot-a',
      items: [],
      automations: [],
      upNext: {
        state: {
          running: false,
          lastLookedAt: 500,
          nextAt: 900,
          seenAt: persistedSeenAt,
          consecutiveFailures: 0,
          lastError: null,
        },
        items: [
          {
            id: 'sug-1',
            title: '补充单元测试覆盖',
            rationale: '刚才改动了未读状态聚合逻辑',
            prompt: '请补齐回归测试',
            status: 'open' as const,
            createdAt: 600,
          },
        ],
      },
    })

    ;(globalThis as any).window.klaus.bots.list = async () => ({
      bots: [botA, botB],
      order: ['bot-a', 'bot-b'],
    })
    ;(globalThis as any).window.klaus.bots.activity = async ({ id }: { id: string }) => (id === 'bot-a' ? makeActivity() : null)
    ;(globalThis as any).window.klaus.bots.markUpNextSeen = async () => {
      persistedSeenAt = 700
      return makeActivity().upNext
    }
    ;(globalThis as any).window.klausIsSessionOpenInChatView = (sid: string) => sid === openChatId
    ;(globalThis as any).window.klausOpenBotChatSession = (sid: string) => {
      openChatId = sid
      ;(globalThis as any).window.currentSessionId = sid
    }

    // Right panel stays collapsed (panelOpen === false).
    store.syncBotPanelSurfaceState('bot-home', false)
    await store.refreshBotsList()
    await store.refreshBotActivity('bot-a')

    expect(store.computeBotMetrics(botA).unseenSuggestions).toBe(1)
    expect(store.pickNextAttentionBotId('bot-b')).toBe('bot-a')

    // Enter bot-a with right panel still collapsed -> unseenSuggestions settles to 0 and stays 0 across switches.
    openChatId = 'home-a'
    await store.openBotHomeChat('bot-a')
    expect(store.computeBotMetrics(botA).unseenSuggestions).toBe(0)
    expect(store.computeTotalBotsAttention().unreadTotal).toBe(0)

    await store.openBotHomeChat('bot-b')
    await store.openBotHomeChat('bot-a')
    expect(store.computeBotMetrics(botA).unseenSuggestions).toBe(0)
  })

  test('quiet background look-around does not light up the sidebar Bot row spinner while Up Next still shows running status', async () => {
    const store = await import('./store')
    const { BotsSecondaryPane } = await import('../../chat/sidebar/secondary-module-panes')
    const { BotRightPanel } = await import('./BotRightPanel')

    const bot = makeBot({
      id: 'default',
      name: '默认 Bot',
      boundChannels: [],
      homeSessionId: 'home-default',
      lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
    })

    ;(globalThis as any).window.klaus.bots.list = async () => ({
      bots: [bot],
      order: [bot.id],
    })
    ;(globalThis as any).window.klaus.bots.activity = async () => ({
      botId: bot.id,
      paused: false,
      items: [],
      automations: [],
      channels: [],
      connectors: [],
      channelSessions: [],
      upNext: {
        state: {
          running: true,
          runSessionId: 'look-ephemeral-1',
          seenAt: 0,
          nextAt: null,
          error: null,
        },
        items: [],
      },
    })

    store.syncBotSessionsProjection({
      dispatched: [],
      homeStatus: {
        'home-default': { working: false, waiting: false, unread: false, updatedAt: 100 },
      },
      currentSessionId: 'home-default',
    })
    await store.refreshBotsList()
    await store.openBotHomeChat(bot.id)
    await store.refreshBotActivity(bot.id)

    expect(store.computeBotMetrics(bot).workingCount).toBe(0)

    const sidebarHtml = renderToStaticMarkup(<BotsSecondaryPane />)
    expect(sidebarHtml).toContain('默认 Bot')
    expect(sidebarHtml).not.toContain('data-bot-spinner="true"')

    store.syncBotPanelSurfaceState('bot-home', true)
    const panelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(panelHtml).toContain('巡检中 · 停止')
    expect(panelHtml).not.toContain('正在后台巡检…')
  })

  test('dispatched worker sessions and automations keep right-panel Coordinating badge without spinning the sidebar Bot row when home chat is idle', async () => {
    const store = await import('./store')
    const { BotsSecondaryPane } = await import('../../chat/sidebar/secondary-module-panes')
    const { BotRightPanel } = await import('./BotRightPanel')

    const bot = makeBot({
      id: 'bot-video',
      name: '剪辑 Bot',
      boundChannels: [],
      homeSessionId: 'home-video',
    })

    ;(globalThis as any).window.klaus.bots.list = async () => ({
      bots: [bot],
      order: [bot.id],
    })
    ;(globalThis as any).window.klaus.bots.activity = async () => ({
      botId: bot.id,
      paused: false,
      items: [],
      automations: [
        {
          id: 'auto-1',
          name: '视频数据巡检',
          schedule: '0 9 * * *',
          enabled: true,
          running: true,
          lastRunAt: 150,
          nextRunAt: 250,
        },
      ],
      channels: [],
      connectors: [],
      channelSessions: [],
      upNext: {
        state: {
          running: false,
          runSessionId: null,
          seenAt: 0,
          nextAt: null,
          error: null,
        },
        items: [],
      },
    })

    store.syncBotSessionsProjection({
      dispatched: [
        {
          id: 'worker-1',
          botId: bot.id,
          botName: bot.name,
          botTone: bot.tone,
          botGlyph: bot.glyph,
          title: '抖音运营诊断',
          projectName: null,
          channelId: null,
          channelName: null,
          workdir: null,
          gitBranch: null,
          isWorktree: false,
          updatedAt: 200,
          working: true,
          waiting: false,
          waitingKind: null,
          unread: false,
          unreadCount: 0,
        },
      ],
      homeStatus: {
        'home-video': { working: false, waiting: false, unread: false, updatedAt: 180 },
      },
      currentSessionId: 'home-video',
    })
    await store.refreshBotsList()
    await store.openBotHomeChat(bot.id)
    await store.refreshBotActivity(bot.id)

    const idleHomeMetrics = store.computeBotMetrics(bot)
    expect(idleHomeMetrics.homeWorking).toBe(false)
    expect(idleHomeMetrics.workingCount).toBe(2)

    const idleSidebarHtml = renderToStaticMarkup(<BotsSecondaryPane />)
    expect(idleSidebarHtml).toContain('剪辑 Bot')
    expect(idleSidebarHtml).not.toContain('data-bot-spinner="true"')

    store.syncBotPanelSurfaceState('bot-chats', true)
    const panelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(panelHtml).toContain('调度中')
    expect(panelHtml).toContain('抖音运营诊断')

    // Once the Bot's own home conversation starts running, the sidebar row spins.
    store.syncBotSessionsProjection({
      dispatched: [],
      homeStatus: {
        'home-video': { working: true, waiting: false, unread: false, updatedAt: 220 },
      },
      currentSessionId: 'home-video',
    })
    const activeHomeMetrics = store.computeBotMetrics(bot)
    expect(activeHomeMetrics.homeWorking).toBe(true)
    expect(activeHomeMetrics.workingCount).toBe(2)

    const activeSidebarHtml = renderToStaticMarkup(<BotsSecondaryPane />)
    expect(activeSidebarHtml).toContain('data-bot-spinner="true"')
  })
})
