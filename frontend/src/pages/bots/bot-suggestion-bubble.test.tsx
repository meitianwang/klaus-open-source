import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { parse } from 'node-html-parser'
import type { BotActivitySnapshot, BotDetail, BotItemUpsertInput, BotSuggestion, BotUpNextSnapshot } from '../../../../shared/bots'

let transcript: typeof import('../../chat/transcript/TranscriptView')
let streamStore: typeof import('../../chat/stream-store')
let botsStore: typeof import('./store')

let previousWindow: unknown
let hadWindow = false
let previousDocument: unknown
let hadDocument = false

let historyResponse: (sessionId: string) => Promise<any> = async () => ({
  messages: [],
  turns: [],
  page: { hasMore: false, nextCursor: null },
})
let startSuggestionImpl: (args: any) => Promise<any> = async () => ({})
let chatSendImpl: (sessionId: string, text: string, media?: any[], displayMetadata?: any) => Promise<any> = async () => null
let chatFollowUpImpl: (sessionId: string, text: string, media?: any[], displayMetadata?: any) => Promise<any> = async () => ({ ok: true })
const openedBotSessions: Array<{ sessionId: string; preferredTab?: string }> = []
const syncedTranscriptSessions: string[] = []
let mockActivityResponse: BotActivitySnapshot | null = null

beforeAll(async () => {
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  previousWindow = (globalThis as any).window
  hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document')
  previousDocument = (globalThis as any).document

  ;(globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    currentLang: 'zh',
    currentSessionId: null,
    klausOpenBotChatSession: (sessionId: string, preferredTab?: string) => {
      openedBotSessions.push({ sessionId, preferredTab })
      ;(globalThis as any).window.currentSessionId = sessionId
    },
    klausSyncTranscriptChromeForSession: (sessionId: string) => {
      syncedTranscriptSessions.push(sessionId)
    },
    klaus: {
      session: {
        history: (sessionId: string) => historyResponse(sessionId),
        historyPage: (sessionId: string) => historyResponse(sessionId),
        historyItems: async () => ({ messages: [], page: { hasMore: false } }),
      },
      bots: {
        list: async () => ({ bots: [], order: [], seededDefault: true }),
        activity: async () => mockActivityResponse,
        startSuggestion: (args: any) => startSuggestionImpl(args),
        upsertItem: async (input: BotItemUpsertInput) => ({
          item: {
            id: input.id || 'item-1',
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
          },
          items: [],
        }),
      },
      chat: {
        send: (sessionId: string, text: string, media?: any[], displayMetadata?: any) =>
          chatSendImpl(sessionId, text, media, displayMetadata),
        followUp: (sessionId: string, text: string, media?: any[], displayMetadata?: any) =>
          chatFollowUpImpl(sessionId, text, media, displayMetadata),
      },
    },
  }
  streamStore = await import('../../chat/stream-store')
  transcript = await import('../../chat/transcript/TranscriptView')
  botsStore = await import('./store')
  ;(globalThis as any).document = {
    getElementById: () => null,
    createElement: () => ({ innerHTML: '', querySelectorAll: () => [], querySelector: () => null }),
  }
  ;(globalThis as any).window.currentLang = 'zh'
})

afterAll(() => {
  if (hadWindow) (globalThis as any).window = previousWindow
  else delete (globalThis as any).window
  if (hadDocument) (globalThis as any).document = previousDocument
  else delete (globalThis as any).document
})

function deferred<T = any>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderTranscriptHtml(sessionId: string): string {
  const initial = streamStore.chatStreamStore.getInitialState()
  const previous = initial.sessions
  initial.sessions = streamStore.chatStreamStore.getState().sessions
  try {
    return renderToStaticMarkup(
      <transcript.TranscriptView sessionId={sessionId} container={{} as HTMLElement} readOnly />,
    )
  } finally {
    initial.sessions = previous
  }
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let offset = 0
  for (;;) {
    const found = haystack.indexOf(needle, offset)
    if (found < 0) return count
    count++
    offset = found + needle.length
  }
}

function turnFrameCount(html: string): number {
  return parse(html).querySelectorAll('[data-klaus-transcript-turn]').length
}

function buildHistoryPage(
  messages: any[],
  turns: Array<{ id: string; status: 'completed' | 'running'; startedAtMs?: number; finishedAtMs?: number }>,
) {
  return {
    messages,
    turns: turns.map((turn, idx) => ({
      id: turn.id,
      ordinal: idx + 1,
      itemsView: 'full',
      status: turn.status,
      startedAtMs: turn.startedAtMs ?? (idx + 1) * 10_000,
      finishedAtMs: turn.finishedAtMs,
      durationMs: turn.finishedAtMs ? turn.finishedAtMs - (turn.startedAtMs ?? (idx + 1) * 10_000) : undefined,
    })),
    turnStatuses: Object.fromEntries(turns.map(turn => [turn.id, turn.status])),
    turnStartedAtMs: Object.fromEntries(turns.map((turn, idx) => [turn.id, turn.startedAtMs ?? (idx + 1) * 10_000])),
    turnFinishedAtMs: Object.fromEntries(turns.filter(t => t.finishedAtMs != null).map(t => [t.id, t.finishedAtMs])),
    page: { hasMore: false, nextCursor: null },
  }
}

function makeBot(id: string, homeSessionId: string): BotDetail {
  return {
    id,
    name: '调研 Bot',
    description: '技术调研与方案评估',
    tone: 'plum',
    glyph: 'compass',
    avatarDataUrl: null,
    autonomy: 'auto',
    paused: false,
    workerModel: null,
    skillIds: [],
    soulMarkdown: '# 职责说明\n负责技术调研。',
    botDir: `/tmp/${id}`,
    homeSessionId,
    lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
    memoryTidyUp: { on: true, cadence: 'night' },
    createdAt: 1000,
    updatedAt: 2000,
  } as unknown as BotDetail
}

function makeActivity(botId: string, suggestion: BotSuggestion): BotActivitySnapshot {
  const upNext: BotUpNextSnapshot = {
    items: [suggestion],
    state: {
      running: false,
      lastLookedAt: 1_700_000_000_000,
      nextAt: 1_700_014_400_000,
      seenAt: 1_700_000_000_000,
      error: null,
      lastManualOutcome: null,
    },
  }
  return {
    botId,
    items: [],
    upNext,
    tidyUp: {
      running: false,
      lastTidiedAt: null,
      lastSummary: null,
      error: null,
      nextTidyAt: null,
    },
  } as unknown as BotActivitySnapshot
}

describe('Bot right-panel user message injection on an already-open Bot home chat', () => {
  test('acceptBotSuggestion immediately renders Turn 2 user bubble above thinking indicator and never duplicates across host frames, mid-turn reads, reconcile, completion, or Bot switches', async () => {
    const botId = 'bot-research-1'
    const homeSessionId = 'home-research-open-1'
    const turn1Prompt = '调研第一题：对比三家主流 Agent 架构的容错机制'
    const turn1Reply = '已完成第一题调研，结果已汇总。'
    const turn2Ask = '围绕「复杂任务推进中的稳定性与完成度」，并行调研长程记忆机制与失败自动恢复策略'

    const bot = makeBot(botId, homeSessionId)
    const suggestion: BotSuggestion = {
      id: 'sug-stability-2',
      title: '调研稳定性与完成度',
      why: '承接上一轮结论继续深挖',
      ask: turn2Ask,
      status: 'open',
      createdAt: 1_700_000_010_000,
    }
    mockActivityResponse = makeActivity(botId, suggestion)
    botsStore.applyBotsSnapshot({ bots: [bot], order: [bot.id], seededDefault: true })
    await botsStore.refreshBotActivity(botId)
    ;(globalThis as any).window.currentSessionId = homeSessionId

    // Seed Turn 1 as completed in the currently open session (matching the exact pre-condition
    // where `liveTurnId` still holds Turn 1's ID and Turn 1's saved row had no clientMessageId).
    const turn1SavedRows = [
      { uuid: 'u-turn-1', role: 'user', text: turn1Prompt, turnId: 'turn-1-settled', timestamp: 10_000 },
      {
        uuid: 'a-turn-1',
        role: 'assistant',
        text: turn1Reply,
        phase: 'final_answer',
        isFinalReply: true,
        contentBlocks: [{ type: 'text', phase: 'final_answer', text: turn1Reply }],
        turnId: 'turn-1-settled',
        timestamp: 20_000,
      },
    ]
    historyResponse = async () =>
      buildHistoryPage(turn1SavedRows, [
        { id: 'turn-1-settled', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000 },
      ])
    await streamStore.loadSessionHistory(homeSessionId)
    // Simulate lingering Turn 1 liveTurnId on the settled stream state before Turn 2 starts.
    streamStore.chatStreamStore.setState(prev => ({
      sessions: {
        ...prev.sessions,
        [homeSessionId]: {
          ...prev.sessions[homeSessionId],
          liveTurnId: 'turn-1-settled',
          activeTurnId: null,
          running: false,
        },
      },
    }))

    const rpcGate = deferred<any>()
    let capturedStartArgs: any = null
    startSuggestionImpl = args => {
      capturedStartArgs = args
      return rpcGate.promise
    }

    // 1. Click "交由它执行" while homeSessionId is already open: BEFORE RPC resolves,
    // Turn 2's user bubble MUST already render in its own turn frame above the waiting indicator.
    const acceptPromise = botsStore.acceptBotSuggestion(botId, suggestion.id)
    expect(capturedStartArgs).toBeTruthy()
    const clientId = capturedStartArgs.clientMessageId
    expect(typeof clientId).toBe('string')
    expect(clientId.length).toBeGreaterThan(8)
    expect(syncedTranscriptSessions).toContain(homeSessionId)

    const phase0Html = renderTranscriptHtml(homeSessionId)
    const phase0Text = parse(phase0Html).textContent
    expect(countOccurrences(phase0Text, turn1Prompt)).toBe(1)
    expect(countOccurrences(phase0Text, turn2Ask)).toBe(1)
    expect(turnFrameCount(phase0Html)).toBe(2)
    expect(phase0Text.indexOf(turn2Ask)).toBeGreaterThan(phase0Text.indexOf(turn1Reply))
    expect(phase0Text.indexOf('思考中')).toBeGreaterThan(phase0Text.indexOf(turn2Ask))

    // 2. Host `pushHostAuthoredTurnFrames` arrives (`turnId: null` + canonical `user_message` with same `clientMessageId`)
    // BEFORE `turn/started` names the engine turn UUID.
    streamStore.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId: homeSessionId,
      status: 'active',
      turnId: null,
      startedAtMs: Date.now(),
      inputOrigin: 'user',
      clientMessageId: clientId,
    })
    streamStore.ingestChatEvent({
      type: 'user_message',
      sessionId: homeSessionId,
      message: {
        type: 'user',
        uuid: 'host-frame-uuid-2',
        clientMessageId: clientId,
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: turn2Ask,
          localRender: {
            clientMessageId: clientId,
            displayText: turn2Ask,
            inputPresentation: { version: 1, kind: 'turn' },
          },
        },
      },
    })

    rpcGate.resolve({
      suggestion: { ...suggestion, status: 'started', resolvedAt: Date.now() },
      sessionId: homeSessionId,
      sent: true,
      upNext: { ...makeActivity(botId, suggestion).upNext, items: [] },
    })
    await acceptPromise

    const phase1Html = renderTranscriptHtml(homeSessionId)
    const phase1Text = parse(phase1Html).textContent
    expect(countOccurrences(phase1Text, turn1Prompt)).toBe(1)
    expect(countOccurrences(phase1Text, turn2Ask)).toBe(1)
    expect(turnFrameCount(phase1Html)).toBe(2)
    expect(phase1Text.indexOf('思考中')).toBeGreaterThan(phase1Text.indexOf(turn2Ask))

    // 3. Engine finishes MCP startup (~950ms later) and emits `turn/started` + streaming tokens,
    // followed by BOTH a mid-turn `loadSessionHistory` AND a `reconcile: true` audit read.
    const turn2Id = 'turn-2-engine-uuid'
    streamStore.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId: homeSessionId,
      status: 'active',
      turnId: turn2Id,
      clientMessageId: clientId,
    })
    streamStore.ingestChatEvent({
      type: 'stream_mode',
      sessionId: homeSessionId,
      mode: 'responding',
      turnId: turn2Id,
    })
    streamStore.ingestChatEvent({
      type: 'text_delta',
      sessionId: homeSessionId,
      turnId: turn2Id,
      messageId: 'a-turn-2',
      phase: 'commentary',
      text: '正在并行派发两个调研子任务……',
    })

    const persistedTurn2UserRow = {
      uuid: 'engine-persisted-u-2',
      role: 'user',
      // Persisted raw text carries `<system-reminder>`, while `localRender.displayText` keeps the bubble clean.
      text: `${turn2Ask}\n\n<system-reminder>\n# 职责说明\n内部协调提示词\n</system-reminder>`,
      displayText: turn2Ask,
      clientMessageId: clientId,
      localRender: {
        clientMessageId: clientId,
        displayText: turn2Ask,
        inputPresentation: { version: 1, kind: 'turn' },
      },
      turnId: turn2Id,
      timestamp: 25_000,
    }
    historyResponse = async () =>
      buildHistoryPage([...turn1SavedRows, persistedTurn2UserRow], [
        { id: 'turn-1-settled', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000 },
        { id: turn2Id, status: 'running', startedAtMs: 25_000 },
      ])
    await streamStore.loadSessionHistory(homeSessionId)
    await streamStore.loadSessionHistory(homeSessionId, { reconcile: true })

    const phase2Html = renderTranscriptHtml(homeSessionId)
    const phase2Text = parse(phase2Html).textContent
    expect(countOccurrences(phase2Text, turn1Prompt)).toBe(1)
    expect(countOccurrences(phase2Text, turn2Ask)).toBe(1)
    expect(phase2Text).toContain('正在并行派发两个调研子任务……')
    expect(phase2Text).not.toContain('内部协调提示词')

    // 4. Turn 2 completes (`done`) and authoritative history takes over cleanly with zero duplication.
    const turn2FinalReply = '已派发两项子任务，完成后会自动汇总结果。'
    historyResponse = async () =>
      buildHistoryPage(
        [
          ...turn1SavedRows,
          persistedTurn2UserRow,
          {
            uuid: 'engine-persisted-a-2',
            role: 'assistant',
            text: turn2FinalReply,
            phase: 'final_answer',
            isFinalReply: true,
            contentBlocks: [{ type: 'text', phase: 'final_answer', text: turn2FinalReply }],
            turnId: turn2Id,
            timestamp: 30_000,
          },
        ],
        [
          { id: 'turn-1-settled', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000 },
          { id: turn2Id, status: 'completed', startedAtMs: 25_000, finishedAtMs: 30_000 },
        ],
      )
    streamStore.ingestChatEvent({
      type: 'done',
      sessionId: homeSessionId,
      turnId: turn2Id,
      finalMessageId: 'a-turn-2',
    })
    await streamStore.loadSessionHistory(homeSessionId)

    const phase3Html = renderTranscriptHtml(homeSessionId)
    const phase3Text = parse(phase3Html).textContent
    expect(countOccurrences(phase3Text, turn1Prompt)).toBe(1)
    expect(countOccurrences(phase3Text, turn2Ask)).toBe(1)
    expect(phase3Text).toContain(turn2FinalReply)
    expect(phase3Text).not.toContain('内部协调提示词')
  })

  test('host-authored turn frames without local optimistic staging (e.g. mobile or background trigger) clear stale liveTurnId and never collide with Turn 1', async () => {
    const sessionId = 'home-remote-triggered-1'
    const turn1Text = '上一轮已完成的巡检任务'
    const turn2Text = '从手机端点击交由它执行的新任务'

    historyResponse = async () =>
      buildHistoryPage(
        [
          { uuid: 'u-1', role: 'user', text: turn1Text, turnId: 'settled-turn-1', timestamp: 10_000 },
          {
            uuid: 'a-1',
            role: 'assistant',
            text: '上一轮回复。',
            phase: 'final_answer',
            isFinalReply: true,
            contentBlocks: [{ type: 'text', phase: 'final_answer', text: '上一轮回复。' }],
            turnId: 'settled-turn-1',
            timestamp: 18_000,
          },
        ],
        [{ id: 'settled-turn-1', status: 'completed', startedAtMs: 10_000, finishedAtMs: 18_000 }],
      )
    await streamStore.loadSessionHistory(sessionId)
    // Stale liveTurnId from Turn 1 + early reconcileSessionWorking(true) before host frames arrive:
    streamStore.chatStreamStore.setState(prev => ({
      sessions: {
        ...prev.sessions,
        [sessionId]: {
          ...prev.sessions[sessionId],
          liveTurnId: 'settled-turn-1',
          activeTurnId: null,
          running: false,
        },
      },
    }))

    await streamStore.reconcileSessionWorking(sessionId, true)
    expect(streamStore.getSessionStream(sessionId).liveTurnId).toBeNull()

    const mintedClientId = '8f881111-2222-4333-8444-555555555555'
    streamStore.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId,
      status: 'active',
      turnId: null,
      startedAtMs: Date.now(),
      inputOrigin: 'user',
      clientMessageId: mintedClientId,
    })
    streamStore.ingestChatEvent({
      type: 'user_message',
      sessionId,
      message: {
        type: 'user',
        uuid: 'host-u-2',
        clientMessageId: mintedClientId,
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: turn2Text,
          localRender: { clientMessageId: mintedClientId, displayText: turn2Text },
        },
      },
    })

    const liveHtml = renderTranscriptHtml(sessionId)
    const liveText = parse(liveHtml).textContent
    expect(countOccurrences(liveText, turn1Text)).toBe(1)
    expect(countOccurrences(liveText, turn2Text)).toBe(1)
    expect(turnFrameCount(liveHtml)).toBe(2)
    expect(liveText.indexOf('思考中')).toBeGreaterThan(liveText.indexOf(turn2Text))
  })

  test('replyToBotNeedsYouItem stages an immediate user bubble when idle, steers cleanly on TURN_IN_PROGRESS without duplication, and rolls back on failure', async () => {
    const homeSessionId = 'home-needs-you-open-1'
    const baseMessages = [
      { uuid: 'u-prev', role: 'user', text: '准备发版检查单', turnId: 'turn-prev', timestamp: 10_000 },
      {
        uuid: 'a-prev',
        role: 'assistant',
        text: '请确认今晚是否跳过灰度？',
        phase: 'final_answer',
        isFinalReply: true,
        contentBlocks: [{ type: 'text', phase: 'final_answer', text: '请确认今晚是否跳过灰度？' }],
        turnId: 'turn-prev',
        timestamp: 15_000,
      },
    ]
    historyResponse = async () =>
      buildHistoryPage(baseMessages, [{ id: 'turn-prev', status: 'completed', startedAtMs: 10_000, finishedAtMs: 15_000 }])
    await streamStore.loadSessionHistory(homeSessionId)

    // 1. Idle reply: renders `[Re: ...]` bubble at frame 0 before `chat.send` resolves, then hands off without duplicating.
    const sendGate = deferred<null>()
    let sentMetadata: any = null
    chatSendImpl = async (_sid, _text, _media, metadata) => {
      sentMetadata = metadata
      return sendGate.promise
    }

    const expectedText = '[Re: 灰度策略确认] 今晚保留 10% 灰度观察半小时'
    const replyPromise = botsStore.replyToBotNeedsYouItem(
      { id: 'bot-ops', homeSessionId },
      { id: 'item-canary', title: '灰度策略确认', linkedSessionIds: [] },
      '今晚保留 10% 灰度观察半小时',
      null,
    )

    const duringSendHtml = renderTranscriptHtml(homeSessionId)
    const duringSendText = parse(duringSendHtml).textContent
    expect(countOccurrences(duringSendText, '准备发版检查单')).toBe(1)
    expect(countOccurrences(duringSendText, expectedText)).toBe(1)
    expect(duringSendText.indexOf('思考中')).toBeGreaterThan(duringSendText.indexOf(expectedText))

    sendGate.resolve(null)
    await replyPromise
    expect(typeof sentMetadata?.clientMessageId).toBe('string')
    expect(sentMetadata?.displayText).toBe(expectedText)

    streamStore.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId: homeSessionId,
      status: 'active',
      turnId: 'turn-reply-1',
      clientMessageId: sentMetadata.clientMessageId,
    })
    const settledAfterReply1 = [
      ...baseMessages,
      {
        uuid: 'persisted-reply-1',
        role: 'user',
        text: expectedText,
        clientMessageId: sentMetadata.clientMessageId,
        localRender: { clientMessageId: sentMetadata.clientMessageId, displayText: expectedText },
        turnId: 'turn-reply-1',
        timestamp: 20_000,
      },
      {
        uuid: 'persisted-reply-a1',
        role: 'assistant',
        text: '收到，已按 10% 灰度执行。',
        phase: 'final_answer',
        isFinalReply: true,
        contentBlocks: [{ type: 'text', phase: 'final_answer', text: '收到，已按 10% 灰度执行。' }],
        turnId: 'turn-reply-1',
        timestamp: 24_000,
      },
    ]
    historyResponse = async () =>
      buildHistoryPage(settledAfterReply1, [
        { id: 'turn-prev', status: 'completed', startedAtMs: 10_000, finishedAtMs: 15_000 },
        { id: 'turn-reply-1', status: 'completed', startedAtMs: 20_000, finishedAtMs: 24_000 },
      ])
    streamStore.ingestChatEvent({ type: 'done', sessionId: homeSessionId, turnId: 'turn-reply-1' })
    await streamStore.loadSessionHistory(homeSessionId)

    const settledReply1Html = renderTranscriptHtml(homeSessionId)
    const settledReply1Text = parse(settledReply1Html).textContent
    expect(countOccurrences(settledReply1Text, expectedText)).toBe(1)

    // 2. Race into TURN_IN_PROGRESS -> upgrades to steer (`chat.followUp`) and deduplicates against canonical steered user_message frame!
    let followUpMetadata: any = null
    chatSendImpl = async () => {
      streamStore.ingestChatEvent({
        type: 'session_runtime_status',
        sessionId: homeSessionId,
        status: 'active',
        turnId: 'turn-busy-2',
      })
      throw new Error('TURN_IN_PROGRESS: active turn is already running')
    }
    chatFollowUpImpl = async (_sid, text, _media, metadata) => {
      followUpMetadata = metadata
      streamStore.ingestChatEvent({
        type: 'user_message',
        sessionId: homeSessionId,
        turnId: 'turn-busy-2',
        message: {
          type: 'user',
          uuid: metadata.steerMessageId,
          clientMessageId: metadata.clientMessageId,
          timestamp: new Date().toISOString(),
          message: {
            role: 'user',
            content: text,
            steered: true,
            localRender: metadata,
          },
        },
      })
      return { ok: true, messageId: metadata.steerMessageId }
    }

    const steeredText = '[Re: 回滚阈值] 错误率超过 1% 自动回滚'
    await botsStore.replyToBotNeedsYouItem(
      { id: 'bot-ops', homeSessionId },
      { id: 'item-rollback', title: '回滚阈值', linkedSessionIds: [] },
      '错误率超过 1% 自动回滚',
      null,
    )
    expect(typeof followUpMetadata?.steerMessageId).toBe('string')
    expect(followUpMetadata?.clientMessageId).toBe(followUpMetadata?.steerMessageId)
    const afterSteerHtml = renderTranscriptHtml(homeSessionId)
    const afterSteerText = parse(afterSteerHtml).textContent
    expect(countOccurrences(afterSteerText, steeredText)).toBe(1)

    // Settle busy turn, then verify a hard network failure rolls back its optimistic user bubble cleanly.
    historyResponse = async () =>
      buildHistoryPage(
        [
          ...settledAfterReply1,
          {
            uuid: followUpMetadata.steerMessageId,
            role: 'user',
            text: steeredText,
            steered: true,
            clientMessageId: followUpMetadata.clientMessageId,
            localRender: followUpMetadata,
            turnId: 'turn-busy-2',
            timestamp: 30_000,
          },
        ],
        [
          { id: 'turn-prev', status: 'completed', startedAtMs: 10_000, finishedAtMs: 15_000 },
          { id: 'turn-reply-1', status: 'completed', startedAtMs: 20_000, finishedAtMs: 24_000 },
          { id: 'turn-busy-2', status: 'completed', startedAtMs: 28_000, finishedAtMs: 32_000 },
        ],
      )
    streamStore.ingestChatEvent({ type: 'done', sessionId: homeSessionId, turnId: 'turn-busy-2' })
    await streamStore.loadSessionHistory(homeSessionId)

    chatSendImpl = async () => {
      throw new Error('Engine connection lost')
    }
    let failedMsg = ''
    try {
      await botsStore.replyToBotNeedsYouItem(
        { id: 'bot-ops', homeSessionId },
        { id: 'item-fail', title: '失败回滚测试', linkedSessionIds: [] },
        '这条发送失败不应残留气泡',
        null,
      )
    } catch (error) {
      failedMsg = error instanceof Error ? error.message : String(error)
    }
    expect(failedMsg).toContain('Engine connection lost')

    const afterRollbackHtml = renderTranscriptHtml(homeSessionId)
    const afterRollbackText = parse(afterRollbackHtml).textContent
    expect(countOccurrences(afterRollbackText, expectedText)).toBe(1)
    expect(countOccurrences(afterRollbackText, steeredText)).toBe(1)
    expect(afterRollbackText).not.toContain('这条发送失败不应残留气泡')
  })
})
