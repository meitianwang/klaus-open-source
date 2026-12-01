import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import type { BotItem, BotItemUpsertInput } from '../../../../shared/bots'

let previousWindow: unknown
let hadWindow = false

const upsertCalls: BotItemUpsertInput[] = []
const chatSendCalls: Array<{ sessionId: string; text: string }> = []
let ensureHomeCalls = 0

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
        ensureHomeSession: async () => {
          ensureHomeCalls += 1
          return { sessionId: 'ensured-home-1' }
        },
        upsertItem: async (input: BotItemUpsertInput) => {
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
          chatSendCalls.push({ sessionId, text })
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
  upsertCalls.length = 0
  chatSendCalls.length = 0
  ensureHomeCalls = 0
})

describe('Bot right-panel Needs You inline reply routing', () => {
  test('routes directly to linked Worker only when that Worker is waiting, and routes coordinator questions to Bot home chat', async () => {
    const { replyToBotNeedsYouItem, replyToUncoveredWaitingTask } = await import('./store')

    // 1. Linked Worker is genuinely waiting on input -> send raw answer to Worker + re-arm via replyTargetSessionId
    const waitingOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-1', title: 'Database migration', linkedSessionIds: ['worker-db-1'] },
      'Keep legacy column nullable',
      { id: 'worker-db-1', waiting: true },
    )
    expect(waitingOutcome).toEqual({ targetSessionId: 'worker-db-1', sentToWorker: true })
    expect(upsertCalls[0]?.replyTargetSessionId).toBe('worker-db-1')
    expect(upsertCalls[0]?.noteRole).toBe('user')
    expect(chatSendCalls[0]).toEqual({
      sessionId: 'worker-db-1',
      text: 'Keep legacy column nullable',
    })

    // 2. Linked Worker already finished (`waiting: false`) and coordinator asked a follow-up question on the item ->
    //    must route to Bot `homeSessionId` instead of waking the finished coding Worker!
    const coordinatorOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: 'bot-home-1' },
      { id: 'item-1', title: 'Database migration', linkedSessionIds: ['worker-db-1'] },
      'Skip staging deploy for tonight',
      { id: 'worker-db-1', waiting: false },
    )
    expect(coordinatorOutcome).toEqual({ targetSessionId: 'bot-home-1', sentToWorker: false })
    expect(upsertCalls[1]?.replyTargetSessionId).toBeNull()
    expect(chatSendCalls[1]).toEqual({
      sessionId: 'bot-home-1',
      text: '[Re: Database migration] Skip staging deploy for tonight',
    })

    // 3. Coordinator item when `homeSessionId` is not initialized yet -> ensures Home Session first
    const lazyHomeOutcome = await replyToBotNeedsYouItem(
      { id: 'bot-dev', homeSessionId: null },
      { id: 'item-2', title: 'Release checklist', linkedSessionIds: [] },
      'Approved',
      null,
    )
    expect(ensureHomeCalls).toBe(1)
    expect(lazyHomeOutcome).toEqual({ targetSessionId: 'ensured-home-1', sentToWorker: false })
    expect(chatSendCalls[2]).toEqual({
      sessionId: 'ensured-home-1',
      text: '[Re: Release checklist] Approved',
    })

    // 4. Uncovered waiting Worker card records a board item user note + replyTargetSessionId before sending
    const uncoveredSent = await replyToUncoveredWaitingTask(
      { id: 'bot-dev' },
      { id: 'worker-uncovered-9', title: 'Fix flaky test' },
      'Retry with isolated port',
    )
    expect(uncoveredSent).toBe(true)
    expect(upsertCalls[3]?.replyTargetSessionId).toBe('worker-uncovered-9')
    expect(upsertCalls[3]?.linkedSessionIds).toEqual(['worker-uncovered-9'])
    expect(chatSendCalls[3]).toEqual({
      sessionId: 'worker-uncovered-9',
      text: 'Retry with isolated port',
    })
  })
})
