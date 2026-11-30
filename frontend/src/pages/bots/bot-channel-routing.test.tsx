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
})
