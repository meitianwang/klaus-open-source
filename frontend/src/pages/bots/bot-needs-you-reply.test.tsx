import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BotActivitySnapshot, BotItem, BotItemUpsertInput } from '../../../../shared/bots'

let previousWindow: unknown
let hadWindow = false

const eventLog: string[] = []
const upsertCalls: BotItemUpsertInput[] = []
const chatSendCalls: Array<{ sessionId: string; text: string }> = []
const chatFollowUpCalls: Array<{ sessionId: string; text: string }> = []
let ensureHomeCalls = 0
let nextSendBehavior: 'ok' | 'turn_in_progress' | 'network_error' = 'ok'
let mockActivity: BotActivitySnapshot | null = null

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
        activity: async () => mockActivity,
        ensureHomeSession: async () => {
          ensureHomeCalls += 1
          return { sessionId: 'ensured-home-1' }
        },
        upsertItem: async (input: BotItemUpsertInput) => {
          eventLog.push(`upsert:${input.id ?? 'new'}:${input.status ?? ''}`)
          upsertCalls.push(input)
          const item: BotItem = {
            id: input.id || 'item-generated',
            botId: input.botId,
            title: input.title || 'Item',
            summary: input.summary || '',
            status: input.status || 'working',
            question: input.question ?? null,
            snoozedUntil: input.snoozedUntil ?? null,
            linkedSessionIds: input.linkedSessionIds ?? [],
            linkedAutomationIds: input.linkedAutomationIds ?? [],
            notes: [],
            createdAt: 100,
            updatedAt: 200,
          }
          return { item, items: [item] }
        },
      },
      botGroups: {
        list: async () => ({ groups: [], order: [] }),
      },
      chat: {
        send: async (sessionId: string, text: string) => {
          eventLog.push(`send:${sessionId}`)
          chatSendCalls.push({ sessionId, text })
          if (nextSendBehavior === 'turn_in_progress') {
            throw new Error('TURN_IN_PROGRESS: active turn is already running')
          }
          if (nextSendBehavior === 'network_error') {
            throw new Error('Engine disconnected')
          }
        },
        followUp: async (sessionId: string, text: string) => {
          eventLog.push(`followUp:${sessionId}`)
          chatFollowUpCalls.push({ sessionId, text })
          return { ok: true, messageId: 'fu-1' }
        },
      },
    },
  }
})

afterAll(() => {
  if (hadWindow) (globalThis as any).window = previousWindow
  else delete (globalThis as any).window
})

beforeEach(() => {
  eventLog.length = 0
  upsertCalls.length = 0
  chatSendCalls.length = 0
  chatFollowUpCalls.length = 0
  ensureHomeCalls = 0
  nextSendBehavior = 'ok'
})

describe('Bot right-panel Needs You inline reply routing', () => {
  test('never calls chat.send or clears needs_you when linked Worker is waiting on an in-turn approval/prompt', async () => {
    const { replyToBotNeedsYouItem } = await import('./store')

    const waitingOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-1', title: 'Database migration', linkedSessionIds: ['worker-db-1'] },
      'Keep legacy column nullable',
      { id: 'worker-db-1', waiting: true },
    )
    expect(waitingOutcome).toEqual({
      targetSessionId: 'worker-db-1',
      sentToWorker: false,
      requiresSessionInteraction: true,
    })
    expect(chatSendCalls).toHaveLength(0)
    expect(chatFollowUpCalls).toHaveLength(0)
    expect(upsertCalls).toHaveLength(0)
  })

  test('routes coordinator questions to Bot home chat, sends before updating board state, and falls back to followUp when busy', async () => {
    const { replyToBotNeedsYouItem } = await import('./store')

    // 1. Linked Worker already finished (`waiting: false`) -> routes to Bot `homeSessionId` and sends BEFORE upserting item
    const coordinatorOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-1', title: 'Database migration', linkedSessionIds: ['worker-db-1'] },
      'Skip staging deploy for tonight',
      { id: 'worker-db-1', waiting: false },
    )
    expect(coordinatorOutcome).toEqual({ targetSessionId: 'bot-home-1', sentToWorker: false })
    expect(eventLog).toEqual(['send:bot-home-1', 'upsert:item-1:working'])
    expect(upsertCalls[0]?.replyTargetSessionId).toBeNull()
    expect(chatSendCalls[0]).toEqual({
      sessionId: 'bot-home-1',
      text: '[Re: Database migration] Skip staging deploy for tonight',
    })

    // 2. Coordinator item when `homeSessionId` is not initialized yet -> ensures Home Session first
    const lazyHomeOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: null },
      { id: 'item-2', title: 'Release checklist', linkedSessionIds: [] },
      'Approved',
      null,
    )
    expect(ensureHomeCalls).toBe(1)
    expect(lazyHomeOutcome).toEqual({ targetSessionId: 'ensured-home-1', sentToWorker: false })
    expect(chatSendCalls[1]).toEqual({
      sessionId: 'ensured-home-1',
      text: '[Re: Release checklist] Approved',
    })

    // 3. When Bot home chat is currently running (`TURN_IN_PROGRESS`), steers via `chat.followUp` instead of failing
    nextSendBehavior = 'turn_in_progress'
    const busyOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-3', title: 'Canary rollout', linkedSessionIds: [] },
      'Proceed with 10%',
      null,
    )
    expect(busyOutcome).toEqual({ targetSessionId: 'bot-home-1', sentToWorker: false })
    expect(chatFollowUpCalls).toEqual([{
      sessionId: 'bot-home-1',
      text: '[Re: Canary rollout] Proceed with 10%',
    }])
    expect(upsertCalls).toHaveLength(3)

    // 4. Hard send failure keeps the `needs_you` card intact (does NOT prematurely mark it `working`)
    nextSendBehavior = 'network_error'
    let caughtError: unknown = null
    try {
      await replyToBotNeedsYouItem(
        { id: 'bot-dev', homeSessionId: 'bot-home-1' },
        { id: 'item-4', title: 'Production switch', linkedSessionIds: [] },
        'Hold off',
        null,
      )
    } catch (error) {
      caughtError = error
    }
    expect(caughtError instanceof Error ? caughtError.message : String(caughtError)).toContain('Engine disconnected')
    expect(upsertCalls).toHaveLength(3)
  })

  test('BotRightPanel renders Open-to-approve/respond actions instead of broken inline inputs for waiting Workers, keeps inline input for coordinator items, and labels canceled items Stopped', async () => {
    const {
      applyBotsSnapshot,
      refreshBotActivity,
      setBotSettingsOpenInPanel,
      syncBotPanelSurfaceState,
      syncBotSessionsProjection,
    } = await import('./store')
    const { BotRightPanel } = await import('./BotRightPanel')

    ;(globalThis as any).window.currentLang = 'zh'
    ;(globalThis as any).window.currentSessionId = 'home-bot-ui'
    const previousActivityFn = (globalThis as any).window.klaus.bots.activity
    mockActivity = {
      botId: 'bot-ui',
      paused: false,
      items: [
        {
          id: 'item-wait-approval',
          botId: 'bot-ui',
          title: 'Deploy migration',
          summary: '',
          status: 'needs_you',
          question: null,
          snoozedUntil: null,
          linkedSessionIds: ['worker-approval'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 10,
          updatedAt: 20,
        },
        {
          id: 'item-coord-question',
          botId: 'bot-ui',
          title: 'Release note tone',
          summary: '',
          status: 'needs_you',
          question: '要偏技术还是偏产品？',
          snoozedUntil: null,
          linkedSessionIds: [],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 10,
          updatedAt: 20,
        },
        {
          id: 'item-stopped-worker',
          botId: 'bot-ui',
          title: 'Stopped refactor',
          summary: '',
          status: 'canceled',
          question: null,
          snoozedUntil: null,
          linkedSessionIds: ['worker-stopped'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 10,
          updatedAt: 20,
        },
        {
          id: 'item-done-worker',
          botId: 'bot-ui',
          title: 'Finished audit',
          summary: '',
          status: 'done',
          question: null,
          snoozedUntil: null,
          linkedSessionIds: [],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 10,
          updatedAt: 20,
        },
      ],
      automations: [],
      channels: [],
      connectors: [],
      channelSessions: [],
      upNext: {
        state: {
          running: false,
          lastLookedAt: 100,
          nextAt: null,
          error: 'Look-around timed out',
          seenAt: 0,
        },
        items: [
          {
            id: 'sug-1',
            title: 'Verify pending release notes',
            why: 'Draft is still waiting for final publish.',
            ask: 'Review and publish the release notes.',
            createdAt: 100,
            status: 'open',
          },
        ],
      },
    }
    ;(globalThis as any).window.klaus.bots.activity = async () => mockActivity

    applyBotsSnapshot({
      seededDefault: true,
      order: ['bot-ui'],
      bots: [
        {
          id: 'bot-ui',
          name: '测试 Bot',
          glyph: 'code',
          tone: 'cobalt',
          description: '验证右栏卡片渲染',
          skills: [],
          autonomy: 'ask',
          workerModel: null,
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: false, focus: '' },
          homeSessionId: 'home-bot-ui',
          createdAt: 1,
          updatedAt: 2,
          soulMarkdown: 'Stay concise.',
          botDir: '/tmp/bot-ui',
          memoryPath: '/tmp/bot-ui/MEMORY.md',
        },
      ],
    })
    await refreshBotActivity('bot-ui')

    syncBotSessionsProjection({
      currentSessionId: 'home-bot-ui',
      homeStatus: { 'home-bot-ui': { working: false, waiting: false, unread: false, updatedAt: 20 } },
      dispatched: [
        {
          id: 'worker-approval',
          botId: 'bot-ui',
          botName: '测试 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          title: 'Run SQL migration',
          workdir: '/tmp/repo',
          projectName: 'repo',
          gitBranch: 'main',
          isWorktree: false,
          working: true,
          waiting: true,
          waitingKind: 'approval',
          unread: false,
          updatedAt: 20,
        },
        {
          id: 'worker-uncovered-input',
          botId: 'bot-ui',
          botName: '测试 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          title: 'Pick target branch',
          workdir: '/tmp/repo',
          projectName: 'repo',
          gitBranch: 'main',
          isWorktree: false,
          working: true,
          waiting: true,
          waitingKind: 'input',
          unread: false,
          updatedAt: 20,
        },
      ],
    })
    syncBotPanelSurfaceState('bot-items', true)
    setBotSettingsOpenInPanel(false)

    const html = renderToStaticMarkup(<BotRightPanel />)

    // Waiting approval Worker card shows jump button & hint (not an inline text input)
    expect(html).toContain('Deploy migration')
    expect(html).toContain('等待批准')
    expect(html).toContain('前往批准')
    expect(html).toContain('该任务正在会话内等待权限批准。')

    // Uncovered waiting input Worker card shows jump-to-respond button & hint
    expect(html).toContain('Pick target branch')
    expect(html).toContain('等你确认')
    expect(html).toContain('前往处理')
    expect(html).toContain('该任务正在会话内等待你的选择或确认。')

    // Coordinator needs_you card STILL keeps the inline reply input + Send button
    expect(html).toContain('Release note tone')
    expect(html).toContain('发送并继续')
    // Only ONE text <input> should exist across all three Needs You cards (the coordinator card only!)
    const inputCount = (html.match(/<input\b/g) ?? []).length
    expect(inputCount).toBe(1)

    // Up Next keeps rendering open suggestions without exposing internal look-around errors
    expect(html).toContain('Verify pending release notes')
    expect(html).not.toContain('Look-around timed out')

    // Sidebar tooltip policy holds (zero title / data-klaus-tip attributes)
    expect(html).not.toContain(' title=')
    expect(html).not.toContain('data-klaus-tip')

    // Reset mockActivity so subsequent tests stay clean
    mockActivity = null
    ;(globalThis as any).window.klaus.bots.activity = previousActivityFn
  })
})
