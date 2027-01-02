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

  it('keeps completed and working workers immune to multi-session waiting umbrella items, decision items, and stale waiting snapshots', async () => {
    const React = await import('react')
    const { renderToStaticMarkup } = await import('react-dom/server')
    const {
      findLinkedItemForDispatchedSession,
      refreshBotActivity,
      resolveBotCardStatusBadge,
      resolveDispatchedSessionDisplayStatus,
      syncBotSessionsProjection,
    } = await import('./store')
    const { BotInlineDispatchedCard, renderBotCreatedThreadListHtml } = await import('./BotsPage')

    const now = 1_798_869_144_000
    const origActivity = winAny().klaus.bots.activity
    const origLang = winAny().currentLang
    winAny().klaus.bots.activity = async () => ({
      botId: 'default',
      paused: false,
      items: [
        {
          id: 'item-umbrella-waiting',
          botId: 'default',
          title: '发版队列：收口推送后移交发版 Bot',
          summary: '等待并行子任务收口后统一发版',
          status: 'waiting' as const,
          question: null,
          needsYouReason: null,
          snoozedUntil: null,
          linkedSessionIds: ['w-done-1', 'w-done-lagging-item', 'w-working-1'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: now - 50_000,
          updatedAt: now,
        },
        {
          id: 'item-decision-ref',
          botId: 'default',
          title: '拍板提示词裁剪尺度',
          summary: '需用户确认边界',
          status: 'needs_you' as const,
          purpose: 'decision' as const,
          needsYouReason: 'decision' as const,
          question: '确认裁剪方案？',
          snoozedUntil: null,
          linkedSessionIds: ['w-done-1'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: now - 60_000,
          updatedAt: now - 5_000,
        },
        {
          id: 'item-exec-done-1',
          botId: 'default',
          title: '改松屏幕协作与电脑操控提示词确认引导',
          summary: '已完成三仓无损变基、最小充分回归核验',
          status: 'done' as const,
          purpose: 'execution' as const,
          question: null,
          needsYouReason: null,
          snoozedUntil: null,
          linkedSessionIds: ['w-done-1'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: now - 120_000,
          updatedAt: now - 18_000,
        },
        {
          id: 'item-exec-lagging-waiting',
          botId: 'default',
          title: '落地日巡检拍板项',
          summary: '额度或速率受限（旧快照残留）',
          status: 'waiting' as const,
          purpose: 'execution' as const,
          question: null,
          needsYouReason: null,
          snoozedUntil: null,
          linkedSessionIds: ['w-done-lagging-item'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: now - 180_000,
          updatedAt: now - 30_000,
        },
      ],
      trackedWorkers: [
        {
          id: 'w-done-1',
          threadId: 'w-done-1',
          hostId: 'local',
          hostName: null,
          title: '改松屏幕协作与电脑操控提示词确认引导',
          workdir: '/Users/dev/.klaus/worktrees/klaus-wt-1',
          status: 'done' as const,
          lastSummary: '已完成三仓无损变基、最小充分回归核验，verify_push.py --all 6/6 全绿',
          pendingQuestion: null,
          remoteOffline: false,
          updatedAt: now - 18_000,
        },
        {
          id: 'w-done-lagging-item',
          threadId: 'w-done-lagging-item',
          hostId: 'local',
          hostName: null,
          title: '落地日巡检拍板项',
          workdir: '/Users/dev/.klaus/worktrees/klaus-wt-2',
          status: 'done' as const,
          usageLimitResetAt: now + 3_600_000,
          lastSummary: '本地提交与回归单测已通过',
          pendingQuestion: null,
          remoteOffline: false,
          updatedAt: now - 25_000,
        },
        {
          id: 'w-working-1',
          threadId: 'w-working-1',
          hostId: 'local',
          hostName: null,
          title: 'Phase 0 路由底座实现',
          workdir: '/Users/dev/.klaus/worktrees/klaus-wt-3',
          status: 'working' as const,
          lastSummary: null,
          pendingQuestion: null,
          remoteOffline: false,
          updatedAt: now - 2_000,
        },
      ],
      automations: [],
      channels: [],
      connectors: [],
      channelSessions: [],
      upNext: { items: [], state: { running: false, seenAt: 0, nextAt: null, error: null } },
      tidyUp: { running: false, lastTidiedAt: null, nextAt: null, error: null, lastSummary: null },
    })

    try {
      await refreshBotActivity('default')
      syncBotSessionsProjection({
        dispatched: [
          {
            id: 'w-done-1',
            botId: 'default',
            botName: '开发 Bot',
            botTone: 'cobalt',
            botGlyph: 'code',
            title: '改松屏幕协作与电脑操控提示词确认引导',
            projectName: 'klaus',
            workdir: '/Users/dev/.klaus/worktrees/klaus-wt-1',
            gitBranch: 'klaus/wt-1',
            isWorktree: true,
            updatedAt: now - 18_000,
            working: false,
            waiting: false,
            waitingKind: null,
            unread: false,
          },
          {
            id: 'w-done-lagging-item',
            botId: 'default',
            botName: '开发 Bot',
            botTone: 'cobalt',
            botGlyph: 'code',
            title: '落地日巡检拍板项',
            projectName: 'klaus',
            workdir: '/Users/dev/.klaus/worktrees/klaus-wt-2',
            gitBranch: 'klaus/wt-2',
            isWorktree: true,
            updatedAt: now - 25_000,
            working: false,
            waiting: false,
            waitingKind: null,
            unread: false,
          },
          {
            id: 'w-working-1',
            botId: 'default',
            botName: '开发 Bot',
            botTone: 'cobalt',
            botGlyph: 'code',
            title: 'Phase 0 路由底座实现',
            projectName: 'klaus',
            workdir: '/Users/dev/.klaus/worktrees/klaus-wt-3',
            gitBranch: 'klaus/wt-3',
            isWorktree: true,
            updatedAt: now - 2_000,
            working: true,
            waiting: false,
            waitingKind: null,
            unread: false,
          },
        ],
        homeStatus: {},
        currentSessionId: 'bot-home-default',
      })

      // Dedicated 1:1 execution item wins over newer multi-session umbrella item and decision item.
      expect(findLinkedItemForDispatchedSession('w-done-1')?.id).toBe('item-exec-done-1')

      // Even when a worker only matches the multi-session waiting umbrella or a lagging waiting item,
      // authoritative trackedWorker status (`done` / `working`) wins over `rate_waiting`.
      expect(resolveDispatchedSessionDisplayStatus({ id: 'w-done-1', botId: 'default', working: false, waiting: false }, undefined, now)).toBe('done')
      expect(resolveDispatchedSessionDisplayStatus({ id: 'w-done-lagging-item', botId: 'default', working: false, waiting: false }, undefined, now)).toBe('done')
      expect(resolveDispatchedSessionDisplayStatus({ id: 'w-working-1', botId: 'default', working: false, waiting: false }, undefined, now)).toBe('working')

      expect(resolveBotCardStatusBadge({
        trackedWorker: { status: 'done', usageLimitResetAt: now + 60_000 },
        linkedItem: { status: 'waiting', needsYouReason: null, purpose: 'execution', linkedSessionIds: ['w-done-lagging-item'] },
        nowMs: now,
      }).kind).toBe('done')

      winAny().currentLang = 'zh'
      const inlineDoneHtml = renderToStaticMarkup(
        React.createElement(BotInlineDispatchedCard, { threadId: 'w-done-1', botSessionId: 'bot-home-default' }),
      )
      expect(inlineDoneHtml).toContain('已完成')
      expect(inlineDoneHtml).not.toContain('等待中')
      expect(inlineDoneHtml).not.toContain('等待并行子任务收口后统一发版')

      const staticHtml = renderBotCreatedThreadListHtml(['w-done-1', 'w-done-lagging-item', 'w-working-1'])
      expect(staticHtml).toContain('已完成')
      expect(staticHtml).toContain('进行中')
      expect(staticHtml).not.toContain('等待中')
    } finally {
      winAny().klaus.bots.activity = origActivity
      winAny().currentLang = origLang
    }
  })
})
