import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { workerSessionKey, type BotActivitySnapshot, type BotDetail } from '../../../../shared/bots'

const winAny = () => (globalThis as any).window

describe('Cross-device Bot Worker UI cards, right-panel projection, and click routing', () => {
  let hadWindow = false
  let prevWindow: unknown
  let jumpedTargets: string[] = []

  const bot: BotDetail = {
    id: 'default',
    name: 'Default Bot',
    glyph: 'bot',
    tone: 'cobalt',
    description: 'Coordinates local and remote tasks.',
    skills: [],
    autonomy: 'auto',
    paused: false,
    boundChannels: [],
    disabledConnectors: [],
    lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
    tidyUp: { on: false, every: 'night' },
    homeSessionId: 'home-default',
    createdAt: 1_000,
    updatedAt: 2_000,
    soulMarkdown: '',
    botDir: '/tmp/bots/default',
    memoryPath: '/tmp/bots/default/MEMORY.md',
  }

  const remoteKey = workerSessionKey('28faecd6-5d76-4bf2-a65e-23aed5697415', 'host-win-1')
  const remoteOfflineKey = workerSessionKey('offline-worker-1', 'host-win-2')

  const mockActivity: BotActivitySnapshot = {
    botId: 'default',
    paused: false,
    connectors: [],
    channelSessions: [],
    items: [
      {
        id: 'item-remote-1',
        purpose: 'execution',
        botId: 'default',
        title: 'Windows release check',
        summary: 'Running build verification on Windows host',
        status: 'working',
        question: null,
        needsYouReason: null,
        multiSelect: false,
        snoozedUntil: null,
        linkedSessionIds: [remoteKey],
        linkedAutomationIds: [],
        notes: [],
        createdAt: 1_500,
        updatedAt: 2_500,
      },
    ],
    trackedWorkers: [
      {
        id: remoteKey,
        threadId: '28faecd6-5d76-4bf2-a65e-23aed5697415',
        hostId: 'host-win-1',
        hostName: 'U-6V33YFP4-2144',
        botId: 'default',
        title: 'Windows release build',
        workdir: 'C:\\Projects\\klaus',
        status: 'working',
        pendingQuestion: null,
        lastSummary: null,
        remoteOffline: false,
        lastActivity: { kind: 'command', at: 2000 },
        updatedAt: 3_000,
      },
      {
        id: remoteOfflineKey,
        threadId: 'offline-worker-1',
        hostId: 'host-win-2',
        hostName: 'Win-Laptop',
        botId: 'default',
        title: 'Offline check',
        workdir: 'C:\\Projects\\app',
        status: 'working',
        pendingQuestion: null,
        lastSummary: null,
        remoteOffline: true,
        updatedAt: 2_800,
      },
    ],
    automations: [],
    channels: [],
    upNext: {
      state: {
        running: false,
        seenAt: 0,
      },
      items: [],
    },
    tidyUp: {
      running: false,
    },
  }

  beforeAll(() => {
    hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
    prevWindow = (globalThis as any).window
    ;(globalThis as any).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      currentLang: 'zh',
      currentSessionId: 'home-default',
      klausJumpToChatSessionFromBot: (sessionId: string) => {
        jumpedTargets.push(sessionId)
      },
      klaus: {
        bots: {
          list: async () => ({ bots: [bot], order: [bot.id] }),
          activity: async () => mockActivity,
        },
        botGroups: {
          list: async () => ({ groups: [], order: [] }),
        },
      },
    }
  })

  beforeEach(async () => {
    jumpedTargets = []
    winAny().currentLang = 'zh'
    winAny().currentSessionId = 'home-default'
    const { applyBotsSnapshot } = await import('./store')
    applyBotsSnapshot({
      bots: [bot],
      order: [bot.id],
      seededDefault: true,
    })
  })

  afterAll(() => {
    if (hadWindow) (globalThis as any).window = prevWindow
    else delete (globalThis as any).window
  })

  it('merges remote trackedWorkers, claims only local-Bot-tracked remote sessions, and rejects foreign remote Bot collisions', async () => {
    const { getBotsState, refreshBotActivity } = await import('./store')
    const { syncBotsProjectionOnly } = await import('../../chat/sidebar/module-sessions-bridge')

    await refreshBotActivity('default')
    const afterActivity = getBotsState()
    const winEntry = afterActivity.dispatchedSessions.find(row => row.id === remoteKey)
    expect(winEntry).toBeDefined()
    expect(winEntry?.hostId).toBe('host-win-1')
    expect(winEntry?.hostName).toBe('U-6V33YFP4-2144')
    expect(winEntry?.working).toBe(true)

    const offlineEntry = afterActivity.dispatchedSessions.find(row => row.id === remoteOfflineKey)
    expect(offlineEntry?.remoteOffline).toBe(true)

    // Sidebar projection receives both a tracked remote session AND a foreign remote computer's own `default` Bot session.
    const foreignRemoteKey = workerSessionKey('foreign-win-session', 'host-win-1')
    syncBotsProjectionOnly({
      sessions: [
        {
          id: remoteKey,
          title: 'Windows release build',
          workdir: 'C:\\Projects\\klaus',
          updatedAt: 3_500,
        },
        {
          id: foreignRemoteKey,
          title: 'Remote computer own Bot task',
          initiatedByBotId: 'default',
          workdir: 'C:\\Projects\\other',
          updatedAt: 4_000,
        },
      ] as any,
      activeSessionId: 'home-default',
      sidebarSessionWait: () => ({ count: 0, kind: null, snooze: null }),
      isSidebarSessionWorking: sid => sid === remoteKey,
      isSidebarSessionCompleteUnread: () => false,
      sessionDisplayTitle: s => s.title || s.id,
      isWorktreeSessionWorkdir: () => false,
    })

    const projectedIds = getBotsState().dispatchedSessions.map(row => row.id)
    expect(projectedIds).toContain(remoteKey)
    expect(projectedIds).toContain(remoteOfflineKey)
    expect(projectedIds).not.toContain(foreignRemoteKey)
  })

  it('renders remote computer badges and preserves paired threadId + hostId on created-thread cards and Bot right panel without tooltips', async () => {
    const { refreshBotActivity, syncBotPanelSurfaceState } = await import('./store')
    const { BotInlineDispatchedCard, renderBotCreatedThreadListHtml } = await import('./BotsPage')
    const { BotRightPanel } = await import('./BotRightPanel')

    await refreshBotActivity('default')

    const html = renderBotCreatedThreadListHtml([
      { threadId: '28faecd6-5d76-4bf2-a65e-23aed5697415', hostId: 'host-win-1' },
      { threadId: 'offline-worker-1', hostId: 'host-win-2' },
    ])
    expect(html).toContain('U-6V33YFP4-2144')
    expect(html).toContain('Windows release build')
    expect(html).toContain('data-created-thread-id="28faecd6-5d76-4bf2-a65e-23aed5697415"')
    expect(html).toContain('data-created-thread-host-id="host-win-1"')
    expect(html).toContain('Win-Laptop')
    expect(html).toContain('data-created-thread-host-id="host-win-2"')
    expect(html).not.toContain('title=')
    expect(html).not.toContain('data-klaus-tip=')

    const inlineHtml = renderToStaticMarkup(
      <BotInlineDispatchedCard
        threadId="28faecd6-5d76-4bf2-a65e-23aed5697415"
        hostId="host-win-1"
        botSessionId="home-default"
      />,
    )
    expect(inlineHtml).toContain('U-6V33YFP4-2144')
    expect(inlineHtml).toContain('data-created-thread-host-id="host-win-1"')
    expect(inlineHtml).toContain(`data-bot-dispatched-thread-id="${remoteKey}"`)

    // Right panel Home tab (item linkedSessionIds chip) and Chats tab both show remote host label and stay tooltip-free.
    syncBotPanelSurfaceState('bot-home', true)
    const homePanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(homePanelHtml).toContain('U-6V33YFP4-2144')
    expect(homePanelHtml).toContain('Windows release build')
    expect(homePanelHtml).toContain('启动命令')
    expect(homePanelHtml).toContain('1970-01-01T00:00:02.000Z')
    expect(homePanelHtml).not.toContain('title=')
    expect(homePanelHtml).not.toContain('data-klaus-tip=')

    syncBotPanelSurfaceState('bot-chats', true)
    const chatsPanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(chatsPanelHtml).toContain('U-6V33YFP4-2144')
    expect(chatsPanelHtml).toContain('Win-Laptop')
    expect(chatsPanelHtml).not.toContain('title=')
    expect(chatsPanelHtml).not.toContain('data-klaus-tip=')

    // Ensure navigation helper preserves composite device identity when invoked.
    winAny().klausJumpToChatSessionFromBot(remoteKey)
    expect(jumpedTargets).toEqual([remoteKey])
  })

  it('renders working, waiting, done, failed, and stopped execution card status labels in zh and en', async () => {
    const { refreshBotActivity, resolveBotCardStatusBadge, resolveDispatchedSessionDisplayStatus } = await import('./store')
    const { renderBotCreatedThreadListHtml } = await import('./BotsPage')

    const makeWorker = (id: string, status: 'working' | 'needs_input' | 'done' | 'failed' | 'stopped') => ({
      id,
      threadId: id,
      hostId: 'local',
      hostName: null,
      title: `Task ${status}`,
      workdir: '/Users/dev/project',
      status,
      awaitingBotWakeup: status === 'working' || status === 'needs_input',
      lastSummary: null,
      pendingQuestion: null,
      remoteOffline: false,
      updatedAt: 5_000,
    })

    const origActivity = winAny().klaus.bots.activity
    const origLang = winAny().currentLang
    winAny().klaus.bots.activity = async () => ({
      botId: 'default',
      paused: false,
      items: [],
      trackedWorkers: [
        makeWorker('w-working', 'working'),
        makeWorker('w-waiting', 'needs_input'),
        makeWorker('w-done', 'done'),
        makeWorker('w-failed', 'failed'),
        makeWorker('w-stopped', 'stopped'),
      ],
      automations: [],
      recentDigests: [],
    })
    try {
      await refreshBotActivity('default')
      expect(resolveBotCardStatusBadge({ trackedWorker: { status: 'working' }, working: true }).labelKey).toBe('bots_card_status_working')
      expect(resolveBotCardStatusBadge({ trackedWorker: { status: 'needs_input' } }).labelKey).toBe('bots_card_status_waiting')
      expect(resolveBotCardStatusBadge({ trackedWorker: { status: 'done' } }).labelKey).toBe('bots_card_status_done')
      expect(resolveBotCardStatusBadge({ trackedWorker: { status: 'failed' } }).labelKey).toBe('bots_card_status_failed')
      expect(resolveBotCardStatusBadge({ trackedWorker: { status: 'stopped' } }).labelKey).toBe('bots_card_status_stopped')

      expect(resolveDispatchedSessionDisplayStatus({ id: 'w-failed', botId: 'default', working: false, waiting: false })).toBe('failed')
      expect(resolveDispatchedSessionDisplayStatus({ id: 'w-stopped', botId: 'default', working: false, waiting: false })).toBe('stopped')

      winAny().currentLang = 'zh'
      const zhHtml = renderBotCreatedThreadListHtml(['w-working', 'w-waiting', 'w-done', 'w-failed', 'w-stopped'])
      expect(zhHtml).toContain('进行中')
      expect(zhHtml).toContain('等你确认')
      expect(zhHtml).toContain('已完成')
      expect(zhHtml).toContain('执行失败')
      expect(zhHtml).toContain('已停止')

      winAny().currentLang = 'en'
      const enHtml = renderBotCreatedThreadListHtml(['w-working', 'w-waiting', 'w-done', 'w-failed', 'w-stopped'])
      expect(enHtml).toContain('In progress')
      expect(enHtml).toContain('Needs attention')
      expect(enHtml).toContain('Completed')
      expect(enHtml).toContain('Failed')
      expect(enHtml).toContain('Stopped')

      // Missing session/worker/item must not fabricate a "Completed" / "已完成" badge.
      expect(resolveBotCardStatusBadge({})).toEqual({ kind: 'unknown', labelKey: '' })
      expect(resolveBotCardStatusBadge({ hasSessionRecord: false })).toEqual({ kind: 'unknown', labelKey: '' })
      expect(resolveBotCardStatusBadge({ hasSessionRecord: true })).toEqual({ kind: 'done', labelKey: 'bots_card_status_done' })

      winAny().currentLang = 'zh'
      const unknownZhHtml = renderBotCreatedThreadListHtml(['missing-session-404'])
      expect(unknownZhHtml).toContain('data-bot-dispatched-thread-id="missing-session-404"')
      expect(unknownZhHtml).not.toContain('已完成')

      winAny().currentLang = 'en'
      const unknownEnHtml = renderBotCreatedThreadListHtml(['missing-session-404'])
      expect(unknownEnHtml).toContain('data-bot-dispatched-thread-id="missing-session-404"')
      expect(unknownEnHtml).not.toContain('Completed')
    } finally {
      winAny().klaus.bots.activity = origActivity
      winAny().currentLang = origLang
    }
  })

  it('does not show rate_waiting when linked item is closed or usageLimitResetAt has elapsed', async () => {
    const { resolveBotCardStatusBadge } = await import('./store')
    const now = 2_000_000

    expect(resolveBotCardStatusBadge({
      trackedWorker: { status: 'waiting', usageLimitResetAt: now + 60_000 },
      linkedItem: { status: 'canceled', needsYouReason: null },
      nowMs: now,
    }).kind).toBe('stopped')

    expect(resolveBotCardStatusBadge({
      trackedWorker: { status: 'waiting', usageLimitResetAt: now + 60_000 },
      linkedItem: { status: 'done', needsYouReason: null },
      nowMs: now,
    }).kind).toBe('done')

    expect(resolveBotCardStatusBadge({
      trackedWorker: { status: 'waiting', usageLimitResetAt: now - 1_000 },
      linkedItem: null,
      nowMs: now,
    }).kind).toBe('stopped')

    expect(resolveBotCardStatusBadge({
      trackedWorker: { status: 'waiting', usageLimitResetAt: now + 60_000 },
      linkedItem: null,
      nowMs: now,
    }).kind).toBe('rate_waiting')
  })
})
