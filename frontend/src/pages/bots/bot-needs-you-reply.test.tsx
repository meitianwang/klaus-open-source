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
const chatContinueCalls: string[] = []
const cronRunNowCalls: string[] = []
const permissionRespondCalls: Array<{ requestId: string; decision: string; message?: string; updatedInput?: unknown }> = []
const elicitRespondCalls: Array<{ requestId: string; response: unknown }> = []
const questionAnswerCalls: Array<{ sessionId: string; requestId: string; turnId: string; clientResponseId: string; answers: Record<string, string> }> = []
const untrackCalls: string[] = []
let ensureHomeCalls = 0
let nextSendBehavior: 'ok' | 'turn_in_progress' | 'network_error' | 'session_not_found_once' = 'ok'
let nextContinueBehavior: 'ok' | 'rejected' | 'network_error' | 'session_not_found_once' = 'ok'
let nextCronRunNowResult: { ok: boolean; sessionId?: string; error?: string } = { ok: true, sessionId: 'cron-retry-session-1' }
let mockActivity: BotActivitySnapshot | null = null

beforeAll(() => {
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  previousWindow = (globalThis as any).window
  ;(globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    currentLang: 'zh',
    __klausIsProgrammaticTargetSessionRunning: () => false,
    untrackApprovalRequest: (requestId: string) => {
      untrackCalls.push(requestId)
    },
    klaus: {
      permission: {
        respond: async (requestId: string, decision: string, message?: string, updatedInput?: unknown) => {
          permissionRespondCalls.push({ requestId, decision, message, updatedInput })
          return { ok: true }
        },
      },
      elicit: {
        respond: async (requestId: string, response: unknown) => {
          elicitRespondCalls.push({ requestId, response })
          return { ok: true }
        },
      },
      question: {
        answer: async (sessionId: string, requestId: string, turnId: string, clientResponseId: string, answers: Record<string, string>) => {
          questionAnswerCalls.push({ sessionId, requestId, turnId, clientResponseId, answers })
          return { accepted: true, state: 'answered' }
        },
      },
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
      settings: {
        cron: {
          runNow: async (taskId: string) => {
            eventLog.push(`cronRunNow:${taskId}`)
            cronRunNowCalls.push(taskId)
            return nextCronRunNowResult
          },
        },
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
          if (nextSendBehavior === 'session_not_found_once') {
            nextSendBehavior = 'ok'
            const err = new Error(`Session ${sessionId} not found`)
            ;(err as any).data = {
              ok: false,
              error: {
                code: 'SESSION_NOT_FOUND',
                message: `Session ${sessionId} not found`,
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
        continueTurn: async (sessionId: string) => {
          eventLog.push(`continue:${sessionId}`)
          chatContinueCalls.push(sessionId)
          if (nextContinueBehavior === 'rejected') {
            return { ok: false, error: 'Proxy connection refused' }
          }
          if (nextContinueBehavior === 'session_not_found_once') {
            nextContinueBehavior = 'ok'
            const err = new Error(`Session ${sessionId} not found`)
            ;(err as any).data = {
              ok: false,
              error: {
                code: 'SESSION_NOT_FOUND',
                message: `Session ${sessionId} not found`,
              },
            }
            throw err
          }
          if (nextContinueBehavior === 'network_error') {
            throw new Error('Engine disconnected')
          }
          return { ok: true }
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
  chatContinueCalls.length = 0
  cronRunNowCalls.length = 0
  permissionRespondCalls.length = 0
  elicitRespondCalls.length = 0
  untrackCalls.length = 0
  ensureHomeCalls = 0
  nextSendBehavior = 'ok'
  nextContinueBehavior = 'ok'
  nextCronRunNowResult = { ok: true, sessionId: 'cron-retry-session-1' }
})

describe('Bot right-panel Needs You inline reply routing', () => {
  test('one decision updates attention immediately, rolls back only on rejection and ignores stale replies', async () => {
    const store = await import('./store')
    const bot = { id: 'bot-reply', homeSessionId: 'home-reply', updatedAt: 10 } as Parameters<typeof store.computeBotMetrics>[0]
    const decision: BotItem = {
      id: 'first', botId: bot.id, title: 'Proceed?', question: 'Continue?', summary: '',
      status: 'needs_you', needsYouReason: 'decision', linkedSessionIds: [], linkedAutomationIds: [],
      notes: [], snoozedUntil: null, createdAt: 10, updatedAt: 10,
    }
    const sibling = { ...decision, id: 'second' }
    const activity: BotActivitySnapshot = {
      botId: bot.id, paused: false, items: [decision, sibling], trackedWorkers: [],
      automations: [], channels: [], connectors: [], channelSessions: [],
    }
    const api = (globalThis as any).window.klaus
    const original = api.bots.upsertItem
    mockActivity = activity
    try {
      store.applyBotsSnapshot({ seededDefault: true, order: [bot.id], bots: [bot] })
      await store.refreshBotActivity(bot.id)
      const waiting = () => store.computeBotMetrics(bot).waitingCount
      expect(waiting()).toBe(2)
      nextSendBehavior = 'network_error'
      const rejected = store.replyToBotNeedsYouItem(bot, decision, 'Proceed')
      expect(waiting()).toBe(1)
      const error = await rejected.catch(reason => reason)
      expect(error.message).toContain('Engine disconnected')
      expect(waiting()).toBe(2)

      nextSendBehavior = 'ok'
      const save = Promise.withResolvers<{ item: BotItem; items: BotItem[] }>()
      api.bots.upsertItem = () => save.promise
      const accepted = store.replyToBotNeedsYouItem(bot, decision, 'Proceed')
      expect(waiting()).toBe(1)
      await store.replyToBotNeedsYouItem(bot, decision, 'Duplicate')
      await store.refreshBotActivity(bot.id)
      expect(store.activeNeedsYouItems(bot.id)).toEqual([sibling])
      const newer = { ...sibling, question: 'New question?', updatedAt: 15 }
      const third = { ...sibling, id: 'third' }
      mockActivity = { ...activity, items: [decision, newer, third] }
      await store.refreshBotActivity(bot.id)
      const done: BotItem = { ...decision, status: 'done', updatedAt: 12 }
      save.resolve({ item: done, items: [done, sibling] })
      await accepted
      expect(store.activeNeedsYouItems(bot.id)).toEqual([third, newer])
      await store.refreshBotActivity(bot.id)
      await store.replyToBotNeedsYouItem(bot, decision, 'Duplicate')
      expect(waiting()).toBe(2)
      expect(chatSendCalls).toHaveLength(2)
      mockActivity = { ...activity, items: [{ ...decision, updatedAt: 20 }, newer, third] }
      await store.refreshBotActivity(bot.id)
      expect(waiting()).toBe(3)
    } finally {
      api.bots.upsertItem = original
      mockActivity = null
      store.applyBotsSnapshot({ seededDefault: true, order: [], bots: [] })
    }
  })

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
    expect(chatQueueAddCalls[0]?.item?.displayText).toBe('是')
    expect(chatQueueAddCalls[0]?.item?.displayMetadata).toMatchObject({
      origin: 'bot-needs-you',
      itemTitle: 'Video subtitle review',
      itemId: 'item-3a',
      displayText: '是',
    })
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

  test('supports one-click empty-input Retry for failed scheduled tasks and Workers, Continue for coordinator decisions, and consistent recent-session display status', async () => {
    const {
      applyBotsSnapshot,
      refreshBotActivity,
      replyToBotNeedsYouItem,
      resolveDispatchedSessionDisplayStatus,
      resolveNeedsYouQuickAction,
      syncBotSessionsProjection,
    } = await import('./store')

    ;(globalThis as any).window.currentLang = 'zh'
    const previousActivityFn = (globalThis as any).window.klaus.bots.activity
    const opsActivity: BotActivitySnapshot = {
      botId: 'bot-ops',
      paused: false,
      items: [
        {
          id: 'item-cron-fail',
          botId: 'bot-ops',
          title: 'prod-node-1 每日健康巡检',
          summary: 'antigravity_verification_required [PERMISSION_DENIED]: Verify your account to continue.',
          status: 'needs_you',
          question: 'antigravity_verification_required [PERMISSION_DENIED]: Verify your account to continue.',
          needsYouReason: 'automation_failed',
          snoozedUntil: null,
          linkedSessionIds: ['cron-fail-sess-1'],
          linkedAutomationIds: ['auto-health-1'],
          notes: [{ id: 'n1', role: 'system', text: 'Scheduled run failed: Verify your account', at: 100 }],
          createdAt: 100,
          updatedAt: 200,
        },
        {
          id: 'item-worker-fail',
          botId: 'bot-ops',
          title: '修复 Nginx 证书脚本',
          summary: 'Connection timed out',
          status: 'needs_you',
          question: 'Connection timed out',
          needsYouReason: 'worker_failed',
          snoozedUntil: null,
          linkedSessionIds: ['worker-fail-1'],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 100,
          updatedAt: 200,
        },
        {
          id: 'item-decision',
          botId: 'bot-ops',
          title: '切换备用节点',
          summary: '',
          status: 'needs_you',
          question: '是否按默认方案切到备用节点？',
          needsYouReason: 'decision',
          snoozedUntil: null,
          linkedSessionIds: [],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 100,
          updatedAt: 200,
        },
      ],
      automations: [
        {
          id: 'auto-health-1',
          name: 'prod-node-1 每日健康巡检',
          schedule: '0 9 * * *',
          scheduleLabel: '每天 09:00',
          prompt: '巡检 prod-node-1',
          enabled: true,
          workdir: null,
          nextRunAt: null,
          running: false,
          lastRun: {
            id: 1,
            sessionId: 'cron-fail-sess-1',
            startedAt: 100,
            finishedAt: 200,
            durationMs: 100,
            status: 'failed',
            error: 'antigravity_verification_required',
            triggerType: 'scheduled',
          },
          updatedAt: 200,
        },
      ],
      channels: [],
      connectors: [],
      channelSessions: [],
    }
    ;(globalThis as any).window.klaus.bots.activity = async () => opsActivity

    try {
      applyBotsSnapshot({
        seededDefault: true,
        order: ['bot-ops'],
        bots: [
          {
            id: 'bot-ops',
            name: '运维 Bot',
            glyph: 'ops',
            tone: 'moss',
            description: '运维巡检',
            skills: [],
            autonomy: 'ask',
            workerModel: null,
            paused: false,
            boundChannels: [],
            disabledConnectors: [],
            lookAround: { on: false, every: 'every-4h', weekdaysOnly: false, focus: '' },
            homeSessionId: 'ops-home-1',
            createdAt: 1,
            updatedAt: 2,
            soulMarkdown: '',
            botDir: '/tmp/bot-ops',
            memoryPath: '/tmp/bot-ops/MEMORY.md',
          },
        ],
      })
      syncBotSessionsProjection({
        currentSessionId: 'ops-home-1',
        homeStatus: { 'ops-home-1': { working: false, waiting: false, unread: false, updatedAt: 200 } },
        dispatched: [
          {
            id: 'cron-fail-sess-1',
            botId: 'bot-ops',
            botName: '运维 Bot',
            botTone: 'moss',
            botGlyph: 'ops',
            title: 'prod-node-1 每日健康巡检',
            projectName: null,
            workdir: null,
            gitBranch: null,
            isWorktree: false,
            isAutomation: true,
            updatedAt: 200,
            working: false,
            waiting: false,
            waitingKind: null,
            unread: false,
          },
        ],
      })
      await refreshBotActivity('bot-ops')

      const cronFailItem = opsActivity.items[0]!
      const workerFailItem = opsActivity.items[1]!
      const decisionItem = opsActivity.items[2]!

      // 1. Recent session status does NOT mislabel a failed scheduled run as Done.
      expect(
        resolveDispatchedSessionDisplayStatus({
          id: 'cron-fail-sess-1',
          botId: 'bot-ops',
          working: false,
          waiting: false,
        }),
      ).toBe('needs_you')

      // 2. Quick action classification distinguishes automation retry, worker retry, and coordinator confirm.
      expect(resolveNeedsYouQuickAction('bot-ops', cronFailItem, null).kind).toBe('retry_automation')
      expect(resolveNeedsYouQuickAction('bot-ops', workerFailItem, null).kind).toBe('retry_worker')
      expect(resolveNeedsYouQuickAction('bot-ops', decisionItem, null).kind).toBe('confirm')

      // 3. Empty-input click on failed scheduled task retries via cron.runNow (no empty chat bubble).
      const cronRetryOutcome = await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        cronFailItem,
        '',
        null,
      )
      expect(cronRetryOutcome).toEqual({
        targetSessionId: 'cron-retry-session-1',
        sentToWorker: false,
        retriedAutomationId: 'auto-health-1',
      })
      expect(cronRunNowCalls).toEqual(['auto-health-1'])
      expect(chatSendCalls).toHaveLength(0)

      // 4. Failed cron.runNow startup throws without clearing needs_you.
      nextCronRunNowResult = { ok: false, error: 'The bound conversation is currently busy.' }
      let cronRetryErr: unknown = null
      try {
        await replyToBotNeedsYouItem(
          { id: 'bot-ops', homeSessionId: 'ops-home-1' },
          cronFailItem,
          '',
          null,
        )
      } catch (err) {
        cronRetryErr = err
      }
      expect(cronRetryErr instanceof Error ? cronRetryErr.message : String(cronRetryErr)).toContain('currently busy')
      expect(upsertCalls).toHaveLength(0)

      // 5. Typing custom text on a failed scheduled task still routes the custom decision to Bot home chat.
      const cronCustomOutcome = await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        cronFailItem,
        '只检查 Nginx 和证书，跳过 Redis',
        null,
      )
      expect(cronCustomOutcome).toEqual({ targetSessionId: 'ops-home-1', sentToWorker: false })
      expect(chatSendCalls[0]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: prod-node-1 每日健康巡检] 只检查 Nginx 和证书，跳过 Redis',
      })

      // 6. Empty-input click on a failed Worker resumes the Worker via bubble-free checkpoint continuation (`chat:continue`) and re-arms Bot wakeup tracking.
      const workerRetryOutcome = await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        workerFailItem,
        '',
        null,
      )
      expect(workerRetryOutcome).toEqual({ targetSessionId: 'worker-fail-1', sentToWorker: true })
      expect(chatContinueCalls).toEqual(['worker-fail-1'])
      expect(chatSendCalls).toHaveLength(1)
      expect(upsertCalls[1]?.replyTargetSessionId).toBe('worker-fail-1')
      expect(upsertCalls[1]?.status).toBe('working')
      expect(upsertCalls[1]?.note).toBeUndefined()

      // 6b. Failed Worker continuation surfaces the error without clearing needs_you or sending a user bubble.
      nextContinueBehavior = 'rejected'
      let workerRetryErr: unknown = null
      try {
        await replyToBotNeedsYouItem(
          { id: 'bot-ops', homeSessionId: 'ops-home-1' },
          workerFailItem,
          '',
          null,
        )
      } catch (err) {
        workerRetryErr = err
      }
      nextContinueBehavior = 'ok'
      expect(workerRetryErr instanceof Error ? workerRetryErr.message : String(workerRetryErr)).toContain('Proxy connection refused')
      expect(chatContinueCalls).toEqual(['worker-fail-1', 'worker-fail-1'])
      expect(chatSendCalls).toHaveLength(1)
      expect(upsertCalls).toHaveLength(2)

      // 6c. Typing custom instructions on a failed Worker routes the user's message to the Bot home chat.
      const workerCustomOutcome = await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        workerFailItem,
        '先跳过外部拉取，直接用本地缓存跑',
        null,
      )
      expect(workerCustomOutcome).toEqual({ targetSessionId: 'ops-home-1', sentToWorker: false })
      expect(chatContinueCalls).toHaveLength(2)
      expect(chatSendCalls[1]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 修复 Nginx 证书脚本] 先跳过外部拉取，直接用本地缓存跑',
      })
      expect(upsertCalls[2]?.status).toBe('working')
      expect(upsertCalls[2]?.note).toBe('先跳过外部拉取，直接用本地缓存跑')

      // 7. If the failed Worker session was deleted (`SESSION_NOT_FOUND`), empty-input retry falls back to Bot home chat.
      nextContinueBehavior = 'session_not_found_once'
      const fallbackOutcome = await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        workerFailItem,
        '',
        null,
      )
      expect(fallbackOutcome).toEqual({ targetSessionId: 'ops-home-1', sentToWorker: false })
      expect(chatContinueCalls).toEqual(['worker-fail-1', 'worker-fail-1', 'worker-fail-1'])
      expect(chatSendCalls[2]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 修复 Nginx 证书脚本] 请重试并继续完成刚才中断的任务。',
      })
      expect(upsertCalls[3]?.replyTargetSessionId).toBeNull()

      // 8. Empty-input click on a coordinator decision item sends a clear confirmation prompt and clears options.
      const confirmOutcome = await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        decisionItem,
        '   ',
        null,
      )
      expect(confirmOutcome).toEqual({ targetSessionId: 'ops-home-1', sentToWorker: false })
      expect(chatSendCalls[3]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 切换备用节点] 已确认，请按当前方案继续推进。',
      })
      expect(upsertCalls[4]?.note).toBe('已确认，请按当前方案继续推进。')
      expect(upsertCalls[4]?.status).toBe('done')
      expect(upsertCalls[4]?.options).toBeNull()
      expect(upsertCalls[4]?.multiSelect).toBeNull()

      // 9. Multi-option submission supports: single option, multiple options + extra suggestion, and custom suggestion only.
      const optionItem: BotItem = {
        id: 'item-options',
        botId: 'bot-ops',
        title: '灰度发布方案',
        summary: '',
        status: 'needs_you',
        question: '请选择本次灰度策略',
        options: [
          { label: '10% 灰度 30 分钟', description: '先观察错误率', recommended: true },
          { label: '直接全量发布', description: '立即生效' },
        ],
        multiSelect: false,
        needsYouReason: 'decision',
        snoozedUntil: null,
        linkedSessionIds: [],
        linkedAutomationIds: [],
        notes: [],
        createdAt: 100,
        updatedAt: 200,
      }
      await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        optionItem,
        '',
        null,
        ['10% 灰度 30 分钟'],
      )
      expect(chatSendCalls[4]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 灰度发布方案] 已选择：10% 灰度 30 分钟',
      })
      expect(upsertCalls[5]?.status).toBe('done')
      expect(upsertCalls[5]?.options).toBeNull()
      expect(upsertCalls[5]?.multiSelect).toBeNull()

      // Single-select ignores any leftover custom text when a preset option is selected (no supplementary-note suffix).
      await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        { ...optionItem, id: 'item-options-single-leftover', multiSelect: false },
        '这段草稿不应拼接',
        null,
        ['直接全量发布'],
      )
      expect(chatSendCalls[5]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 灰度发布方案] 已选择：直接全量发布',
      })

      // Multi-select combines checked options and custom answer as equal items without supplementary-note prefix.
      await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        { ...optionItem, id: 'item-options-multiple', multiSelect: true },
        '顺便开启告警静默 10 分钟',
        null,
        ['10% 灰度 30 分钟', '直接全量发布'],
      )
      expect(chatSendCalls[6]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 灰度发布方案] 已选择：10% 灰度 30 分钟、直接全量发布、顺便开启告警静默 10 分钟',
      })
      expect(chatSendCalls[6]?.text).not.toContain('补充建议')

      // Custom answer without selecting any preset option sends the user's answer directly.
      await replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId: 'ops-home-1' },
        { ...optionItem, id: 'item-options-custom' },
        '改成先发测试环境再说',
        null,
        [],
      )
      expect(chatSendCalls[7]).toEqual({
        sessionId: 'ops-home-1',
        text: '[Re: 灰度发布方案] 改成先发测试环境再说',
      })
      expect(chatSendCalls[7]?.text).not.toContain('已选择')
      expect(chatSendCalls[7]?.text).not.toContain('补充建议')
    } finally {
      ;(globalThis as any).window.klaus.bots.activity = previousActivityFn
    }
  })

  test('NeedsYou decision state aligns with AskUserQuestion single-select mutual exclusion and multi-select coexistence', async () => {
    const {
      changeNeedsYouCustomInput,
      focusNeedsYouCustomInput,
      initialNeedsYouDecisionDraft,
      resolveNeedsYouDecisionSubmission,
      selectNeedsYouOption,
    } = await import('./needs-you-decision-state')
    const { formatNeedsYouOptionReply } = await import('./store')
    const { NeedsYouCard } = await import('./BotRightPanel')

    const options = [
      { displayLabel: '验收通过，推送三仓', rawLabel: '验收通过，推送三仓 (推荐)', recommended: true },
      { displayLabel: '还需要微调，先不推送', rawLabel: '还需要微调，先不推送', recommended: false },
      { displayLabel: '先关预览，暂缓推送', rawLabel: '先关预览，暂缓推送', recommended: false },
    ]

    // 1. Single-select starts with recommended option selected.
    const initial = initialNeedsYouDecisionDraft(options, false)
    expect(initial).toEqual({ selectedIndices: [0], reply: '' })

    // 2. Focusing custom input clears preset selection automatically.
    const focused = focusNeedsYouCustomInput(initial, true, false)
    expect(focused.selectedIndices).toEqual([])
    expect(resolveNeedsYouDecisionSubmission(focused, options, false).canSubmit).toBe(false)

    // 3. Typing custom answer without selecting any preset option enables Confirm and submits raw custom answer.
    const typed = changeNeedsYouCustomInput(initial, '先对齐交互细节再验收', true, false)
    expect(typed.selectedIndices).toEqual([])
    expect(typed.reply).toBe('先对齐交互细节再验收')
    const customSub = resolveNeedsYouDecisionSubmission(typed, options, false)
    expect(customSub).toEqual({
      displayLabels: [],
      rawLabels: [],
      customReply: '先对齐交互细节再验收',
      canSubmit: true,
    })
    expect(formatNeedsYouOptionReply(customSub.displayLabels, customSub.customReply, false)).toBe('先对齐交互细节再验收')

    // Whitespace-only input cannot submit when no preset option is selected.
    const blankTyped = changeNeedsYouCustomInput(initial, '   ', true, false)
    expect(blankTyped.selectedIndices).toEqual([])
    expect(resolveNeedsYouDecisionSubmission(blankTyped, options, false).canSubmit).toBe(false)

    // 4. Clicking a preset option after typing retains the draft text but submits only the chosen option.
    const switchedToPreset = selectNeedsYouOption(typed, 1, false)
    expect(switchedToPreset.selectedIndices).toEqual([1])
    expect(switchedToPreset.reply).toBe('先对齐交互细节再验收')
    const presetSub = resolveNeedsYouDecisionSubmission(switchedToPreset, options, false)
    expect(presetSub).toEqual({
      displayLabels: ['还需要微调，先不推送'],
      rawLabels: ['还需要微调，先不推送'],
      customReply: '',
      canSubmit: true,
    })
    expect(formatNeedsYouOptionReply(presetSub.displayLabels, presetSub.customReply, false)).toBe('已选择：还需要微调，先不推送')

    // 5. Focusing custom input again clears the preset highlight and restores the retained custom answer.
    const refocused = focusNeedsYouCustomInput(switchedToPreset, true, false)
    expect(refocused.selectedIndices).toEqual([])
    expect(resolveNeedsYouDecisionSubmission(refocused, options, false)).toEqual({
      displayLabels: [],
      rawLabels: [],
      customReply: '先对齐交互细节再验收',
      canSubmit: true,
    })

    // 6. Multi-select allows checking options alongside a custom answer, or custom-only without checked options.
    const multiInitial = initialNeedsYouDecisionDraft(options, true)
    expect(multiInitial).toEqual({ selectedIndices: [], reply: '' })
    const multiChecked = selectNeedsYouOption(selectNeedsYouOption(multiInitial, 0, true), 2, true)
    const multiFocused = focusNeedsYouCustomInput(multiChecked, true, true)
    expect(multiFocused.selectedIndices).toEqual([0, 2])
    const multiTyped = changeNeedsYouCustomInput(multiFocused, '顺便补一版暗色截图', true, true)
    expect(multiTyped.selectedIndices).toEqual([0, 2])
    const multiSub = resolveNeedsYouDecisionSubmission(multiTyped, options, true)
    expect(multiSub).toEqual({
      displayLabels: ['验收通过，推送三仓', '先关预览，暂缓推送'],
      rawLabels: ['验收通过，推送三仓 (推荐)', '先关预览，暂缓推送'],
      customReply: '顺便补一版暗色截图',
      canSubmit: true,
    })
    expect(formatNeedsYouOptionReply(multiSub.displayLabels, multiSub.customReply, true)).toBe(
      '已选择：验收通过，推送三仓、先关预览，暂缓推送、顺便补一版暗色截图',
    )

    // English formatting also omits any supplementary-note prefix.
    ;(globalThis as any).window.currentLang = 'en'
    expect(formatNeedsYouOptionReply(['Option A', 'Option B'], 'Custom choice', true)).toBe(
      'Selected: Option A, Option B, Custom choice',
    )
    expect(formatNeedsYouOptionReply(['Option A'], 'Ignored draft', false)).toBe('Selected: Option A')
    expect(formatNeedsYouOptionReply([], 'Custom choice', false)).toBe('Custom choice')
    ;(globalThis as any).window.currentLang = 'zh'

    // 7. Rendered NeedsYouCard uses independent-answer placeholder, Confirm CTA, and zero hover tooltips.
    const html = renderToStaticMarkup(
      <NeedsYouCard
        bot={{
          id: 'bot-dev',
          name: '开发 Bot',
          description: 'Coordinator',
          tone: 'cobalt',
          glyph: 'code',
          skills: [],
          autonomy: 'ask',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          homeSessionId: 'home-1',
          createdAt: 1,
          updatedAt: 1,
          soulMarkdown: '',
          botDir: '/tmp/bot-dev',
          memoryPath: '/tmp/bot-dev/MEMORY.md',
        }}
        item={{
          id: 'item-decision-render',
          botId: 'bot-dev',
          title: '推送拍板',
          summary: '',
          status: 'needs_you',
          purpose: 'decision',
          needsYouReason: 'decision',
          question: '请确认下一步处理方式',
          options: [
            { label: '验收通过，推送三仓', recommended: true },
            { label: '还需要微调，先不推送' },
          ],
          multiSelect: false,
          snoozedUntil: null,
          linkedSessionIds: [],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 100,
          updatedAt: 200,
        }}
        dispatchedLookup={new Map()}
      />,
    )
    expect(html).toContain('placeholder="或直接输入你的回答…"')
    expect(html).not.toContain('其他建议（选填）')
    expect(html).toContain('aria-label="其他（请说明）"')
    expect(html).toContain('>确认<')
    expect(html).not.toContain(' title=')
    expect(html).not.toContain('data-klaus-tip')
  })

  test('respondToLiveWorkerAskPrompt submits single-question AskUserQuestion answers over permission or elicit IPC and clears tracking', async () => {
    const { respondToLiveWorkerAskPrompt } = await import('./store')

    // Single-select with a preset option ignores leftover draft text (matching AskUserQuestion).
    await respondToLiveWorkerAskPrompt(
      'worker-ask-1',
      {
        kind: 'ask',
        sessionId: 'worker-ask-1',
        startedAt: 100,
        req: {
          requestId: 'req-perm-1',
          toolName: 'AskUserQuestion',
          toolInput: {
            questions: [
              {
                id: 'db_ver',
                question: 'Pick database version',
                options: [
                  { label: 'PostgreSQL 16 (Recommended)', description: 'LTS' },
                  { label: 'PostgreSQL 17' },
                ],
              },
            ],
          },
        },
      },
      ['PostgreSQL 16 (Recommended)'],
      'Keep existing port 5432',
    )

    expect(permissionRespondCalls).toHaveLength(1)
    expect(permissionRespondCalls[0]?.requestId).toBe('req-perm-1')
    expect(permissionRespondCalls[0]?.decision).toBe('allow')
    expect((permissionRespondCalls[0]?.updatedInput as any)?.answers).toEqual({
      db_ver: 'PostgreSQL 16 (Recommended)',
    })
    expect(untrackCalls).toEqual(['req-perm-1'])

    // Single-select with custom answer only submits the custom text directly.
    await respondToLiveWorkerAskPrompt(
      'worker-ask-1b',
      {
        kind: 'ask',
        sessionId: 'worker-ask-1b',
        startedAt: 100,
        req: {
          requestId: 'req-perm-1b',
          toolName: 'AskUserQuestion',
          toolInput: {
            questions: [
              {
                id: 'db_ver',
                question: 'Pick database version',
                options: [
                  { label: 'PostgreSQL 16 (Recommended)', description: 'LTS' },
                  { label: 'PostgreSQL 17' },
                ],
              },
            ],
          },
        },
      },
      [],
      'Use SQLite locally instead',
    )
    expect(permissionRespondCalls).toHaveLength(2)
    expect((permissionRespondCalls[1]?.updatedInput as any)?.answers).toEqual({
      db_ver: 'Use SQLite locally instead',
    })

    // Multi-select combines checked options and custom answer cleanly.
    await respondToLiveWorkerAskPrompt(
      'worker-ask-2',
      {
        kind: 'ask',
        sessionId: 'worker-ask-2',
        startedAt: 100,
        req: {
          requestId: 'req-elicit-2',
          responseChannel: 'elicit',
          toolName: 'AskUserQuestion',
          toolInput: {
            questions: [
              {
                question: 'Select target regions',
                multiSelect: true,
                options: [{ label: 'CN' }, { label: 'US' }],
              },
            ],
          },
        },
      },
      ['CN', 'US'],
      'EU',
    )
    expect(elicitRespondCalls).toEqual([
      {
        requestId: 'req-elicit-2',
        response: {
          kind: 'answers',
          answers: {
            'Select target regions': 'CN, US, EU',
          },
        },
      },
    ])
    expect(untrackCalls).toEqual(['req-perm-1', 'req-perm-1b', 'req-elicit-2'])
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
          needsYouReason: 'decision',
          snoozedUntil: null,
          linkedSessionIds: [],
          linkedAutomationIds: [],
          notes: [],
          createdAt: 10,
          updatedAt: 20,
        },
        {
          id: 'item-auto-failed',
          botId: 'bot-ui',
          title: 'Daily health patrol',
          summary: 'antigravity_verification_required',
          status: 'needs_you',
          question: 'antigravity_verification_required',
          needsYouReason: 'automation_failed',
          snoozedUntil: null,
          linkedSessionIds: ['cron-failed-1'],
          linkedAutomationIds: ['auto-ui-1'],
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
      automations: [
        {
          id: 'auto-ui-1',
          name: 'Daily health patrol',
          schedule: '0 9 * * *',
          scheduleLabel: '每天 09:00',
          prompt: 'Check health',
          enabled: true,
          workdir: null,
          nextRunAt: null,
          running: false,
          lastRun: {
            id: 1,
            sessionId: 'cron-failed-1',
            startedAt: 10,
            finishedAt: 20,
            durationMs: 10,
            status: 'failed',
            error: 'antigravity_verification_required',
            triggerType: 'scheduled',
          },
          updatedAt: 20,
        },
      ],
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
        {
          id: 'cron-failed-1',
          botId: 'bot-ui',
          botName: '测试 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          title: 'Daily health patrol',
          workdir: null,
          projectName: null,
          gitBranch: null,
          isWorktree: false,
          isAutomation: true,
          working: false,
          waiting: false,
          waitingKind: null,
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

    // Coordinator needs_you card without options keeps inline input and enables one-click Confirm when empty
    expect(html).toContain('Release note tone')
    expect(html).toContain('data-needs-you-action="confirm"')
    expect(html).toContain('>确认</button>')
    expect(html).toContain('其他建议（选填），或直接确认…')

    // Failed scheduled task card shows Scheduled Runs chip and enabled one-click Retry when empty
    expect(html).toContain('Daily health patrol')
    expect(html).toContain('定时任务运行记录')
    expect(html).toContain('data-needs-you-action="retry_automation"')
    expect(html).toContain('>重试</button>')
    expect(html).toContain('补充说明（选填），或直接重试…')

    // Exactly TWO text <input> elements should exist (coordinator + failed scheduled task, NOT the waiting approval/input Workers)
    const inputCount = (html.match(/<input\b/g) ?? []).length
    expect(inputCount).toBe(2)

    // Now also verify multi-option cards (single-select with recommended preselect, multi-select, and live single-question Worker ask)
    const { bindApprovalPromptsBridge } = await import('../../chat/approval-prompts-bridge')
    bindApprovalPromptsBridge({
      listForSessions: ids => ids.includes('worker-live-ask')
        ? [{
            kind: 'ask',
            sessionId: 'worker-live-ask',
            startedAt: 100,
            req: {
              requestId: 'req-live-1',
              toolName: 'AskUserQuestion',
              toolInput: {
                questions: [
                  {
                    id: 'deploy_mode',
                    question: '请选择数据库迁移方式',
                    multiSelect: false,
                    options: [
                      { label: '在线滚动迁移 (Recommended)', description: '零停机切换' },
                      { label: '维护窗口停机迁移', description: '步骤更简单' },
                    ],
                  },
                ],
              },
            },
          }]
        : [],
    })
    try {
      mockActivity = {
        ...mockActivity!,
        items: [
          {
            id: 'item-single-options',
            botId: 'bot-ui',
            title: '选择发布策略',
            summary: '',
            status: 'needs_you',
            question: '今晚生产环境采用哪种发布方案？',
            options: [
              { label: '先灰度 10% 观察', description: '降低影响面', recommended: true },
              { label: '直接全量发布', description: '立刻全量生效' },
            ],
            multiSelect: false,
            needsYouReason: 'decision',
            snoozedUntil: null,
            linkedSessionIds: [],
            linkedAutomationIds: [],
            notes: [],
            createdAt: 10,
            updatedAt: 20,
          },
          {
            id: 'item-multi-options',
            botId: 'bot-ui',
            title: '选择需要重建的环境',
            summary: '',
            status: 'needs_you',
            question: '请勾选要重建的测试集群：',
            options: [
              { label: '杭州测试集群', description: 'cn-hangzhou' },
              { label: '新加坡预发集群', description: 'ap-southeast-1' },
            ],
            multiSelect: true,
            needsYouReason: 'decision',
            snoozedUntil: null,
            linkedSessionIds: [],
            linkedAutomationIds: [],
            notes: [],
            createdAt: 10,
            updatedAt: 20,
          },
          {
            id: 'item-live-worker-ask',
            botId: 'bot-ui',
            title: '数据库迁移',
            summary: '',
            status: 'needs_you',
            question: '请选择数据库迁移方式',
            snoozedUntil: null,
            linkedSessionIds: ['worker-live-ask'],
            linkedAutomationIds: [],
            notes: [],
            createdAt: 10,
            updatedAt: 20,
          },
        ],
      }
      await refreshBotActivity('bot-ui')
      syncBotSessionsProjection({
        currentSessionId: 'home-bot-ui',
        homeStatus: { 'home-bot-ui': { working: false, waiting: false, unread: false, updatedAt: 20 } },
        dispatched: [
          {
            id: 'worker-live-ask',
            botId: 'bot-ui',
            botName: '测试 Bot',
            botTone: 'cobalt',
            botGlyph: 'code',
            title: '数据库迁移 Worker',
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
      const optionsHtml = renderToStaticMarkup(<BotRightPanel />)
      expect(optionsHtml).toContain('role="radiogroup"')
      expect(optionsHtml).toContain('role="group"')
      expect(optionsHtml).toContain('可多选')
      expect(optionsHtml).toContain('推荐')
      expect(optionsHtml).toContain('先灰度 10% 观察')
      expect(optionsHtml).toContain('降低影响面')
      expect(optionsHtml).toContain('杭州测试集群')
      expect(optionsHtml).toContain('data-needs-you-action="confirm_options"')
      expect(optionsHtml).toContain('data-needs-you-action="answer_worker_ask"')
      expect(optionsHtml).toContain('在线滚动迁移')
      expect(optionsHtml).not.toContain('在线滚动迁移 (Recommended)')
      expect(optionsHtml).toContain('或直接输入你的回答…')
      expect(optionsHtml).toContain('或输入其他回答…')
      expect(optionsHtml).not.toContain('其他建议（选填）')
      expect(optionsHtml).not.toContain(' title=')
      expect(optionsHtml).not.toContain('data-klaus-tip')
    } finally {
      bindApprovalPromptsBridge(null)
    }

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

  test('renders Bot answer attribution on user answers, resolved question cards, and planning history, and enables async-question answering in BotRightPanel', async () => {
    const { StaticTranscriptView } = await import('../../chat/transcript/TranscriptView')
    const { renderResolvedAskUserCardHtml, userCopyText } = await import('../../chat/transcript/factories')
    const { AskUserQuestionCard } = await import('../../chat/transcript/ask-user-question')
    const { PlanningQuestionHistory } = await import('../../chat/planning/questions')
    const { extractLiveSingleWorkerAsk } = await import('./BotRightPanel')
    const { respondToLiveWorkerAskPrompt } = await import('./store')

    ;(globalThis as any).window.currentLang = 'zh'
    questionAnswerCalls.length = 0
    untrackCalls.length = 0

    // 1. Transcript user row with questionAnswer.answeredBy renders right-aligned attribution and hides edit action; legacy/human omits attribution.
    const botAnsweredMsg: any = {
      role: 'user',
      uuid: 'u-bot-ans-1',
      turnId: 't-bot-1',
      text: '[Answered by Resident Bot Coordinator "开发 Bot"]\n\nWhich DB?\nPostgreSQL 16',
      questionAnswer: {
        requestId: 'q-async-1',
        questions: [{ id: 'db', question: 'Which DB?' }],
        answers: { db: 'PostgreSQL 16' },
        answeredBy: { kind: 'bot', botId: 'bot-dev', botName: '开发 Bot' },
      },
    }
    const botUserHtml = renderToStaticMarkup(
      <StaticTranscriptView container={{} as HTMLElement} running={false} msgs={[botAnsweredMsg]} />,
    )
    expect(botUserHtml).toContain('data-answered-by-bot="bot-dev"')
    expect(botUserHtml).toContain('由「开发 Bot」代为回答')
    expect(botUserHtml).not.toContain('data-edit-msg-uuid')
    expect(userCopyText(botAnsweredMsg, true)).toBe('Which DB?\nPostgreSQL 16')

    const humanAnsweredMsg: any = {
      role: 'user',
      uuid: 'u-human-ans-1',
      turnId: 't-human-1',
      text: 'Which DB?\nSQLite',
      questionAnswer: {
        requestId: 'q-async-2',
        questions: [{ id: 'db', question: 'Which DB?' }],
        answers: { db: 'SQLite' },
      },
    }
    const humanUserHtml = renderToStaticMarkup(
      <StaticTranscriptView container={{} as HTMLElement} running={false} msgs={[humanAnsweredMsg]} />,
    )
    expect(humanUserHtml).not.toContain('data-answered-by-bot')
    expect(humanUserHtml).not.toContain('代为回答')

    // 2. AskUserQuestionCard & renderResolvedAskUserCardHtml render right-aligned attribution only when answeredBy is present.
    const liveResolvedHtml = renderToStaticMarkup(
      <AskUserQuestionCard
        req={{
          requestId: 'req-ask-bot',
          toolInput: { questions: [{ id: 'region', question: '部署区域？', options: [] }] },
        }}
        resolved={{
          mode: 'submitted',
          answers: { region: '杭州' },
          answeredBy: { kind: 'bot', botId: 'bot-dev', botName: '开发 Bot' },
        }}
        sessionId="worker-1"
      />,
    )
    expect(liveResolvedHtml).toContain('data-answered-by-bot="bot-dev"')
    expect(liveResolvedHtml).toContain('由「开发 Bot」代为回答')

    const historyResolved = renderResolvedAskUserCardHtml({
      input: { questions: [{ id: 'region', question: '部署区域？' }] },
      __result: {
        text: JSON.stringify({
          status: 'answered',
          answers: { region: '杭州' },
          answeredBy: { kind: 'bot', botId: 'bot-dev', botName: '开发 Bot' },
        }),
      },
    })
    expect(historyResolved?.innerHtml).toContain('data-answered-by-bot="bot-dev"')
    expect(historyResolved?.innerHtml).toContain('由「开发 Bot」代为回答')

    const historyHumanResolved = renderResolvedAskUserCardHtml({
      input: { questions: [{ id: 'region', question: '部署区域？' }] },
      __result: {
        text: JSON.stringify({
          status: 'answered',
          answers: { region: '杭州' },
        }),
      },
    })
    expect(historyHumanResolved?.innerHtml ?? '').not.toContain('data-answered-by-bot')

    // 3. PlanningQuestionHistory renders attribution in <summary> when status === 'answered' and answeredBy is present.
    const planningHtml = renderToStaticMarkup(
      <PlanningQuestionHistory
        request={{
          requestId: 'req-plan-bot',
          toolCallId: 'call-1',
          questions: [{ id: 'window', header: 'Window', question: '发布窗口？', options: [{ label: '今晚 22:00', description: '低峰期' }, { label: '周一', description: '工作日' }] }],
          status: 'answered',
          answers: { window: { answers: ['今晚 22:00'] } },
          answeredBy: { kind: 'bot', botId: 'bot-dev', botName: '开发 Bot' },
        }}
      />,
    )
    expect(planningHtml).toContain('data-answered-by-bot="bot-dev"')
    expect(planningHtml).toContain('Answered by &quot;开发 Bot&quot;')

    // 4. BotRightPanel extractLiveSingleWorkerAsk accepts async-question and respondToLiveWorkerAskPrompt routes to window.klaus.question.answer.
    const asyncPrompt: any = {
      kind: 'ask',
      sessionId: 'worker-async-1',
      startedAt: 120,
      req: {
        requestId: 'req-async-panel-1',
        turnId: 'turn-async-1',
        responseChannel: 'async-question',
        toolName: 'ask_user_async',
        toolInput: {
          questions: [
            {
              id: 'cache_backend',
              question: '选择缓存后端',
              multiSelect: false,
              options: [
                { label: 'Redis (Recommended)', description: '共享集群' },
                { label: 'In-memory', description: '单进程' },
              ],
            },
          ],
        },
      },
    }
    const extracted = extractLiveSingleWorkerAsk([asyncPrompt])
    expect(extracted).not.toBeNull()
    expect(extracted?.questionText).toBe('选择缓存后端')
    expect(extracted?.options.map(o => o.displayLabel)).toEqual(['Redis', 'In-memory'])
    expect(extracted?.options[0]?.recommended).toBe(true)

    await respondToLiveWorkerAskPrompt('worker-async-1', asyncPrompt, ['Redis (Recommended)'], '')
    expect(questionAnswerCalls.length).toBe(1)
    expect(questionAnswerCalls[0]?.sessionId).toBe('worker-async-1')
    expect(questionAnswerCalls[0]?.requestId).toBe('req-async-panel-1')
    expect(questionAnswerCalls[0]?.turnId).toBe('turn-async-1')
    expect(questionAnswerCalls[0]?.answers).toEqual({ cache_backend: 'Redis (Recommended)' })
    expect(untrackCalls).toEqual(['req-async-panel-1'])
  })
})
