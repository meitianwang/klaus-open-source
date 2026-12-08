import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BotActivitySnapshot, BotItem, BotItemUpsertInput } from '../../../../shared/bots'

let previousWindow: unknown
let hadWindow = false

const eventLog: string[] = []
const upsertCalls: BotItemUpsertInput[] = []
const chatSendCalls: Array<{ sessionId: string; text: string }> = []
const chatQueueAddCalls: Array<{ sessionId: string; id: string; item: any }> = []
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
            // Exact rejection envelope produced by frontend/bridge/ipc.ts when SessionService throws IpcHandlerError('TURN_IN_PROGRESS', ...)
            const err = new Error('Use a follow-up while a turn is running')
            ;(err as any).data = {
              ok: false,
              error: {
                code: 'TURN_IN_PROGRESS',
                message: 'Use a follow-up while a turn is running',
              },
            }
            throw err
          }
          if (nextSendBehavior === 'network_error') {
            throw new Error('Engine disconnected')
          }
        },
        clientQueueAdd: async (sessionId: string, id: string, item: any) => {
          eventLog.push(`queueAdd:${sessionId}`)
          chatQueueAddCalls.push({ sessionId, id, item })
          return { ok: true, snapshot: { revision: 1, interrupted: false, items: [{ id, item }] } }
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
  chatQueueAddCalls.length = 0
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

  test('routes coordinator questions to Bot home chat, sends before updating board state, and enqueues into follow-up queue when busy', async () => {
    const { replyToBotNeedsYouItem, syncBotSessionsProjection } = await import('./store')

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

    // 3a. When Bot home chat is ALREADY known to be running in the UI, skips doomed `chat.send` and enqueues directly
    syncBotSessionsProjection({
      dispatched: [],
      homeStatus: { 'bot-home-1': { working: true, waiting: false, unread: false, updatedAt: 100 } },
      currentSessionId: 'bot-home-1',
    })
    const sendCountBeforeKnownBusy = chatSendCalls.length
    const knownBusyOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-3a', title: 'Video subtitle review', linkedSessionIds: [] },
      '是',
      null,
    )
    expect(knownBusyOutcome).toEqual({ targetSessionId: 'bot-home-1', sentToWorker: false, queued: true })
    expect(chatSendCalls).toHaveLength(sendCountBeforeKnownBusy)
    expect(chatFollowUpCalls).toHaveLength(0)
    expect(chatQueueAddCalls).toHaveLength(1)
    expect(chatQueueAddCalls[0]?.sessionId).toBe('bot-home-1')
    expect(chatQueueAddCalls[0]?.item?.finalText).toBe('[Re: Video subtitle review] 是')
    expect(chatQueueAddCalls[0]?.item?.displayText).toBe('[Re: Video subtitle review] 是')
    syncBotSessionsProjection({
      dispatched: [],
      homeStatus: {},
      currentSessionId: 'bot-home-1',
    })

    // 3b. Race into host `TURN_IN_PROGRESS` ("Use a follow-up while a turn is running") -> enqueues into follow-up queue instead of failing or steering mid-turn
    nextSendBehavior = 'turn_in_progress'
    const busyOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-3', title: 'Canary rollout', linkedSessionIds: [] },
      'Proceed with 10%',
      null,
    )
    expect(busyOutcome).toEqual({ targetSessionId: 'bot-home-1', sentToWorker: false, queued: true })
    expect(chatFollowUpCalls).toHaveLength(0)
    expect(chatQueueAddCalls).toHaveLength(2)
    expect(chatQueueAddCalls[1]?.sessionId).toBe('bot-home-1')
    expect(chatQueueAddCalls[1]?.item?.finalText).toBe('[Re: Canary rollout] Proceed with 10%')
    expect(upsertCalls).toHaveLength(4)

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
    expect(upsertCalls).toHaveLength(4)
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

    // Up Next keeps rendering open suggestions without exposing internal look-around errors or schedule telemetry
    expect(html).toContain('Verify pending release notes')
    expect(html).not.toContain('Look-around timed out')
    expect(html).not.toContain('巡检过')
    expect(html).not.toContain('下次：')
    expect(html).not.toContain('日间自动巡检已关闭')

    // Sidebar tooltip policy holds (zero title / data-klaus-tip attributes)
    expect(html).not.toContain(' title=')
    expect(html).not.toContain('data-klaus-tip')

    // Reset mockActivity so subsequent tests stay clean
    mockActivity = null
    ;(globalThis as any).window.klaus.bots.activity = previousActivityFn
  })

  test('separates manual Check now feedback from silent background runs and moves schedule telemetry to Configuration', async () => {
    const {
      applyBotsSnapshot,
      dismissBotManualLookFeedback,
      refreshBotActivity,
      setBotSettingsOpenInPanel,
      stopBotLookRun,
      syncBotPanelSurfaceState,
      syncBotSessionsProjection,
      triggerBotLookNow,
    } = await import('./store')
    const { BotRightPanel } = await import('./BotRightPanel')

    const previousBotsApi = { ...(globalThis as any).window.klaus.bots }
    const todaySlot = new Date()
    todaySlot.setHours(16, 0, 0, 0)
    const nextSlotTs = todaySlot.getTime()
    const baseSuggestion = {
      id: 'sug-keep',
      title: '补发微信视频号',
      why: '其余平台已完成发布，扫码即可补齐。',
      ask: '继续补发微信视频号。',
      createdAt: 100,
      status: 'open' as const,
    }

    let currentUpNext: NonNullable<BotActivitySnapshot['upNext']> = {
      state: {
        running: false,
        nextAt: nextSlotTs,
        error: 'Look-around timed out',
        lastManualOutcome: {
          runId: 'stale-manual-run-from-previous-boot',
          status: 'failed',
          at: 90,
          addedCount: 0,
          timedOut: true,
        },
        seenAt: 100,
      },
      items: [baseSuggestion],
    }

    ;(globalThis as any).window.klaus.bots.activity = async () => ({
      botId: 'bot-look-ux',
      paused: false,
      items: [],
      automations: [],
      channels: [],
      connectors: [],
      channelSessions: [],
      upNext: currentUpNext,
    })

    try {
      applyBotsSnapshot({
        seededDefault: true,
        order: ['bot-look-ux'],
        bots: [
          {
            id: 'bot-look-ux',
            name: '剪辑 Bot',
            glyph: 'video',
            tone: 'ember',
            description: '视频制作统筹',
            skills: [],
            autonomy: 'ask',
            workerModel: null,
            paused: false,
            boundChannels: [],
            disabledConnectors: [],
            lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
            homeSessionId: 'home-bot-look-ux',
            createdAt: 1,
            updatedAt: 2,
            soulMarkdown: 'Stay concise.',
            botDir: '/tmp/bot-look-ux',
            memoryPath: '/tmp/bot-look-ux/MEMORY.md',
          },
        ],
      })
      syncBotSessionsProjection({
        currentSessionId: 'home-bot-look-ux',
        homeStatus: { 'home-bot-look-ux': { working: false, waiting: false, unread: false, updatedAt: 20 } },
        dispatched: [],
      })
      await refreshBotActivity('bot-look-ux')

      // 1. Cold boot in Items tab: neither stale manual errors, background timeouts, nor schedule telemetry appear.
      syncBotPanelSurfaceState('bot-items', true)
      setBotSettingsOpenInPanel(false)
      const coldItemsHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(coldItemsHtml).toContain('补发微信视频号')
      expect(coldItemsHtml).toContain('立即巡检')
      expect(coldItemsHtml).not.toContain('Look-around timed out')
      expect(coldItemsHtml).not.toContain('本次巡检超时')
      expect(coldItemsHtml).not.toContain('下次：')
      expect(coldItemsHtml).not.toContain('巡检过')

      // 2. Configuration -> Automation card shows next slot WITHOUT an orphaned leading middot when lastLookedAt is empty.
      syncBotPanelSurfaceState('bot-persona', true)
      setBotSettingsOpenInPanel(true)
      const configFirstRunHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(configFirstRunHtml).toContain('下次：16:00')
      expect(configFirstRunHtml).not.toContain('· 下次：16:00')

      // When lastLookedAt is also present, Configuration joins both cleanly with ' · '.
      currentUpNext = {
        ...currentUpNext,
        state: {
          ...currentUpNext.state,
          lastLookedAt: Date.now() - 2 * 3600_000,
        },
      }
      await refreshBotActivity('bot-look-ux')
      const configBothHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(configBothHtml).toContain('巡检过 · 下次：16:00')

      // 3. Running state in Items tab uses a single header button ('巡检中 · 停止') with no extra status row.
      syncBotPanelSurfaceState('bot-items', true)
      setBotSettingsOpenInPanel(false)
      ;(globalThis as any).window.klaus.bots.lookNow = async () => {
        currentUpNext = {
          ...currentUpNext,
          state: {
            ...currentUpNext.state,
            running: true,
            runningTrigger: 'manual',
          },
        }
        return currentUpNext
      }
      await triggerBotLookNow('bot-look-ux')
      const runningHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(runningHtml).toContain('巡检中 · 停止')
      expect(runningHtml).not.toContain('正在后台巡检…')

      // 4. When that user-initiated manual check times out, a localized dismissible notice is shown.
      currentUpNext = {
        ...currentUpNext,
        state: {
          ...currentUpNext.state,
          running: false,
          error: 'Look-around timed out',
          lastManualOutcome: {
            runId: 'manual-timeout-1',
            status: 'failed',
            at: Date.now(),
            addedCount: 0,
            timedOut: true,
          },
        },
      }
      await refreshBotActivity('bot-look-ux')
      const manualTimeoutHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(manualTimeoutHtml).toContain('本次巡检超时，建议列表未变更。')
      expect(manualTimeoutHtml).toContain('重试')
      expect(manualTimeoutHtml).toContain('aria-label="关闭提示"')
      expect(manualTimeoutHtml).not.toContain('Look-around timed out')
      expect(manualTimeoutHtml).not.toContain(' title=')
      expect(manualTimeoutHtml).not.toContain('data-klaus-tip')

      // Dismissing clears the manual notice immediately.
      dismissBotManualLookFeedback('bot-look-ux')
      const afterDismissHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(afterDismissHtml).not.toContain('本次巡检超时，建议列表未变更。')

      // 5. Manual check finishing with 0 newly added items displays a subtle inline '暂无新增建议' confirmation.
      ;(globalThis as any).window.klaus.bots.lookNow = async () => {
        currentUpNext = {
          ...currentUpNext,
          state: {
            ...currentUpNext.state,
            running: false,
            error: null,
            lastManualOutcome: {
              runId: 'manual-ok-zero',
              status: 'succeeded',
              at: Date.now(),
              addedCount: 0,
            },
          },
        }
        return currentUpNext
      }
      await triggerBotLookNow('bot-look-ux')
      const upToDateHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(upToDateHtml).toContain('暂无新增建议')
      expect(upToDateHtml).not.toContain(' title=')

      ;(globalThis as any).window.klaus.bots.stopLook = async () => currentUpNext
      await stopBotLookRun('bot-look-ux')
    } finally {
      Object.assign((globalThis as any).window.klaus.bots, previousBotsApi)
    }
  })
})
