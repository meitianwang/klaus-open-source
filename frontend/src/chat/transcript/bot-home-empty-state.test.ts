import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const previousWindow = (globalThis as any).window
const previousDocument = (globalThis as any).document
let api: {
  historyPage: (...args: any[]) => Promise<any>
  historyItems: (...args: any[]) => Promise<any>
}
let visibleShellTurnIds: typeof import('./TranscriptView').visibleShellTurnIds
let foldTurnGroups: typeof import('./TranscriptView').foldTurnGroups
let unitsFromMessages: typeof import('./TranscriptView').unitsFromMessages
let loadSessionHistory: typeof import('../stream-store').loadSessionHistory
let loadTurnHistoryItems: typeof import('../stream-store').loadTurnHistoryItems
let getSessionStream: typeof import('../stream-store').getSessionStream

beforeAll(async () => {
  ;(globalThis as any).window = {
    ...previousWindow,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    currentLang: 'zh',
    klaus: {
      session: {
        historyPage: (...args: any[]) => api.historyPage(...args),
        historyItems: (...args: any[]) => api.historyItems(...args),
      },
    },
  }
  const el = (): any => new Proxy({ style: {}, dataset: {}, children: [], attributes: {}, classList: { add() {}, remove() {}, contains: () => false } }, {
    get(target, prop: string) {
      if (prop in target) return (target as any)[prop]
      if (prop === 'querySelectorAll') return () => []
      if (prop === 'querySelector') return () => null
      return () => {}
    },
    set(target, prop: string, value) { ;(target as any)[prop] = value; return true },
  })
  ;(globalThis as any).document = {
    compatMode: 'CSS1Compat',
    documentElement: { style: {}, setAttribute() {}, getAttribute: () => null },
    getElementById: () => null,
    createElement: el,
    createElementNS: el,
    createDocumentFragment: el,
    createTreeWalker: () => ({ nextNode: () => null }),
  }
  ;({ visibleShellTurnIds, foldTurnGroups, unitsFromMessages } = await import('./TranscriptView'))
  ;({ loadSessionHistory, loadTurnHistoryItems, getSessionStream } = await import('../stream-store'))
})

afterAll(() => {
  if (previousDocument === undefined) delete (globalThis as any).document
  else (globalThis as any).document = previousDocument
  if (previousWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = previousWindow
})

describe('empty Bot home transcript preamble handling', () => {
  test('a fresh rollout with only its session_meta preamble produces zero turn groups so BotHomeEmptyState can render', async () => {
    const sessionId = 'bot-home-fresh-rollout'
    api = {
      historyPage: async () => ({
        messages: [],
        turns: [
          {
            id: `${sessionId}-preamble`,
            ord: 0,
            ordinal: 0,
            byteOffset: 0,
            byteLen: 233,
            status: null,
            startedAtMs: null,
            finishedAtMs: null,
            durationMs: null,
            error: null,
            errorKind: null,
            finalMessageId: null,
            cancelledTools: [],
            firstUserItemId: null,
            finalAgentItemId: null,
            itemsView: 'full',
            updatedAtOrdinal: 0,
          },
        ],
        page: { order: 'newest_first', limit: 20, nextCursor: null, hasMore: false, backwardsCursor: null },
        supportsItemAnchors: true,
      }),
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    await loadSessionHistory(sessionId)
    const stream = getSessionStream(sessionId)
    expect(Object.keys(stream.turnShells)).toEqual([`${sessionId}-preamble`])

    const shellIds = visibleShellTurnIds(stream.turnShells, stream.savedTranscript)
    expect([...shellIds]).toEqual([])

    const groups = foldTurnGroups(
      unitsFromMessages(stream.history ?? []),
      null,
      stream.turnStatuses,
      stream.turnCollapseOverrides,
      stream.turnErrors,
      stream.turnDurations,
      stream.turnCancelledTools,
      new Set(),
      stream.turnErrorKinds,
      null,
      undefined,
      stream.turnErrorDetails,
      stream.turnStartedAtMs,
      shellIds,
    )
    expect(groups).toEqual([])
  })

  test('an unhydrated summary preamble stays addressable until its item page finishes loading, while ordinary turn shells stay visible', async () => {
    const sessionId = 'bot-home-summary-preamble'
    api = {
      historyPage: async () => {
        // Trigger the single-turn summary fallback in readTurnWindow on the first call.
        throw new Error('decoded message length too large')
      },
      historyItems: async () => ({
        messages: [],
        page: { hasMore: false, nextCursor: null },
      }),
    }
    let calls = 0
    api.historyPage = async (_id: string, opts: any) => {
      calls++
      if (opts?.itemsView === 'full') throw new Error('decoded message length too large')
      return {
        messages: [],
        turns: [
          { id: `${sessionId}-preamble`, ord: 0, ordinal: 0, itemsView: 'summary', status: null },
          { id: 'turn-1', ord: 1, ordinal: 1, itemsView: 'summary', status: 'completed', startedAtMs: 1_000 },
        ],
        turnStatuses: { 'turn-1': 'completed' },
        turnStartedAtMs: { 'turn-1': 1_000 },
        page: { order: 'newest_first', limit: 1, nextCursor: null, hasMore: false },
        supportsItemAnchors: true,
      }
    }

    await loadSessionHistory(sessionId)
    expect(calls).toBeGreaterThan(1)
    const beforeItems = getSessionStream(sessionId)
    expect([...visibleShellTurnIds(beforeItems.turnShells, beforeItems.savedTranscript)].sort()).toEqual([
      `${sessionId}-preamble`,
      'turn-1',
    ].sort())

    await loadTurnHistoryItems(sessionId, `${sessionId}-preamble`)
    const afterPreambleHydrated = getSessionStream(sessionId)
    expect([...visibleShellTurnIds(afterPreambleHydrated.turnShells, afterPreambleHydrated.savedTranscript)]).toEqual([
      'turn-1',
    ])
  })
})
