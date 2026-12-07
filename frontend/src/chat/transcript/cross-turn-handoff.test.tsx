import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { parse } from 'node-html-parser'

let transcript: typeof import('./TranscriptView')
let store: typeof import('../stream-store')
let api: { historyPage: (...args: any[]) => Promise<any>; historyItems: (...args: any[]) => Promise<any> }
let previousWindow: unknown
let previousDocument: unknown

beforeAll(async () => {
  previousWindow = (globalThis as any).window
  previousDocument = (globalThis as any).document
  ;(globalThis as any).window = {
    ...(previousWindow as object),
    addEventListener: () => {},
    currentLang: 'en',
    klaus: {
      session: {
        historyPage: (...args: any[]) => api.historyPage(...args),
        historyItems: (...args: any[]) => api.historyItems(...args),
      },
    },
  }
  transcript = await import('./TranscriptView')
  store = await import('../stream-store')
  ;(globalThis as any).document = {
    getElementById: () => null,
    createElement: () => ({ innerHTML: '', querySelectorAll: () => [], querySelector: () => null }),
  }
})

afterAll(() => {
  ;(globalThis as any).window = previousWindow
  ;(globalThis as any).document = previousDocument
})

function deferred<T = any>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function renderSession(sessionId: string): string {
  const initial = store.chatStreamStore.getInitialState()
  const previous = initial.sessions
  initial.sessions = store.chatStreamStore.getState().sessions
  try {
    return renderToStaticMarkup(<transcript.TranscriptView sessionId={sessionId} container={{} as HTMLElement} readOnly />)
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

const FINAL_TEXT = 'Scene lighting, skybox, and camera FOV have been verified end-to-end.'
const T1_EDIT_BLOCK = {
  type: 'tool_use',
  id: 'edit-1',
  name: 'edit',
  input: { path: 'src/scene.ts', oldString: 'fov = 60', newString: 'fov = 45' },
  __result: { text: 'Edited src/scene.ts', isError: false },
}

function streamCompletedTurn(sessionId: string, turnId: string, startedAtMs: number, finishedAtMs: number) {
  store.ingestChatEvent({
    type: 'user_message',
    sessionId,
    message: {
      type: 'user',
      uuid: `${turnId}-live-user`,
      timestamp: new Date(startedAtMs).toISOString(),
      message: { role: 'user', content: 'Verify scene rendering' },
    },
  })
  store.ingestChatEvent({ type: 'session_runtime_status', sessionId, status: 'active', turnId, startedAtMs })
  store.ingestChatEvent({ type: 'stream_mode', sessionId, mode: 'requesting', turnId })
  store.ingestChatEvent({
    type: 'tool_start',
    sessionId,
    turnId,
    toolCallId: 'edit-1',
    toolName: 'edit',
    args: { path: 'src/scene.ts', oldString: 'fov = 60', newString: 'fov = 45' },
  })
  store.ingestChatEvent({
    type: 'tool_end',
    sessionId,
    turnId,
    toolCallId: 'edit-1',
    toolName: 'edit',
    content: 'Edited src/scene.ts',
    isError: false,
    durationMs: 120,
  })
  store.ingestChatEvent({
    type: 'text_delta',
    sessionId,
    turnId,
    messageId: `${turnId}-final-msg`,
    phase: 'final_answer',
    text: FINAL_TEXT,
  })
  store.ingestChatEvent({
    type: 'done',
    sessionId,
    turnId,
    finalMessageId: `${turnId}-final-msg`,
    finishedAtMs,
  })
}

function startNextTurn(sessionId: string, turnId: string, startedAtMs: number) {
  store.ingestChatEvent({
    type: 'user_message',
    sessionId,
    message: {
      type: 'user',
      uuid: `${turnId}-live-user`,
      timestamp: new Date(startedAtMs).toISOString(),
      message: { role: 'user', content: 'Start next validation pass' },
    },
  })
  store.ingestChatEvent({ type: 'session_runtime_status', sessionId, status: 'active', turnId, startedAtMs })
  store.ingestChatEvent({ type: 'stream_mode', sessionId, mode: 'requesting', turnId })
  store.ingestChatEvent({
    type: 'text_delta',
    sessionId,
    turnId,
    messageId: `${turnId}-work-msg`,
    phase: 'commentary',
    text: 'Running follow-up validation...',
  })
}

function savedTurnOneAndRunningTurnTwo(t1: string, t2: string, extraOlderRows: any[] = [], extraOlderShells: any[] = []) {
  return {
    messages: [
      ...extraOlderRows,
      { uuid: `${t1}-saved-user`, turnId: t1, role: 'user', text: 'Verify scene rendering', timestamp: 10_000 },
      {
        uuid: `${t1}-saved-work`,
        turnId: t1,
        role: 'assistant',
        text: '',
        contentBlocks: [T1_EDIT_BLOCK],
        timestamp: 10_500,
      },
      {
        uuid: `${t1}-saved-final`,
        turnId: t1,
        role: 'assistant',
        phase: 'final_answer',
        isFinalReply: true,
        text: FINAL_TEXT,
        contentBlocks: [{ type: 'text', phase: 'final_answer', text: FINAL_TEXT }],
        timestamp: 20_000,
      },
      { uuid: `${t2}-saved-user`, turnId: t2, role: 'user', text: 'Start next validation pass', timestamp: 21_400 },
    ],
    turns: [
      ...extraOlderShells,
      { id: t1, ordinal: extraOlderShells.length + 1, itemsView: 'full', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000, durationMs: 10_000 },
      { id: t2, ordinal: extraOlderShells.length + 2, itemsView: 'full', status: 'running', startedAtMs: 21_400 },
    ],
    turnStatuses: {
      ...Object.fromEntries(extraOlderShells.map((s: any) => [s.id, 'completed'])),
      [t1]: 'completed',
      [t2]: 'running',
    },
    turnStartedAtMs: {
      ...Object.fromEntries(extraOlderShells.map((s: any) => [s.id, s.startedAtMs])),
      [t1]: 10_000,
      [t2]: 21_400,
    },
    turnFinishedAtMs: { [t1]: 20_000 },
    turnDurations: { [t1]: 10_000 },
    page: { hasMore: false, nextCursor: null },
  }
}

describe('cross-turn history handoff under slow remote reads', () => {
  test('a post-done read overtaken by the next turn sweeps the settled turn out of liveUnits once frozen retry commits it', async () => {
    const id = 'cross-turn-null-history-retry'
    const t1 = 'turn-finished-1'
    const t2 = 'turn-running-2'
    const firstRead = deferred()
    let callCount = 0
    api = {
      historyPage: async () => {
        callCount++
        if (callCount === 1) return firstRead.promise
        return savedTurnOneAndRunningTurnTwo(t1, t2)
      },
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    streamCompletedTurn(id, t1, 10_000, 20_000)
    const pendingFirstRead = store.loadSessionHistory(id)

    // 1.4s later, the next turn starts before the remote history read returns.
    startNextTurn(id, t2, 21_400)

    // First read resolves with a snapshot taken before t2's opener hit disk;
    // because history is still null, settled() immediately schedules Read #2.
    firstRead.resolve({
      messages: [
        { uuid: `${t1}-saved-user`, turnId: t1, role: 'user', text: 'Verify scene rendering', timestamp: 10_000 },
        { uuid: `${t1}-saved-final`, turnId: t1, role: 'assistant', phase: 'final_answer', isFinalReply: true, text: FINAL_TEXT, timestamp: 20_000 },
      ],
      turns: [{ id: t1, ordinal: 1, itemsView: 'full', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000, durationMs: 10_000 }],
      turnStatuses: { [t1]: 'completed' },
      turnStartedAtMs: { [t1]: 10_000 },
      turnFinishedAtMs: { [t1]: 20_000 },
      page: { hasMore: false, nextCursor: null },
    })
    await pendingFirstRead
    // Wait for the follow-up frozen read scheduled from settled().
    await new Promise(resolve => setTimeout(resolve, 0))
    await store.loadSessionHistory(id)

    const state = store.getSessionStream(id)
    expect(callCount).toBeGreaterThanOrEqual(2)
    expect(state.history?.filter(row => row.turnId === t1).map(row => row.uuid)).toEqual([
      `${t1}-saved-user`,
      `${t1}-saved-work`,
      `${t1}-saved-final`,
    ])
    expect(state.liveUnits.filter(unit => unit.turnId === t1)).toHaveLength(0)
    expect(state.tools['edit-1']).toBeUndefined()
    expect(state.liveUnits.map(unit => `${unit.type}:${unit.turnId}`)).toEqual([
      `live-user:${t2}`,
      `live-text:${t2}`,
    ])

    const html = renderSession(id)
    const text = parse(html).textContent
    expect(countOccurrences(text, FINAL_TEXT)).toBe(1)
    expect(text).toContain('Running follow-up validation...')
    expect(text.indexOf(FINAL_TEXT)).toBeLessThan(text.indexOf('Start next validation pass'))
  })

  test('an existing session hands off a finished turn immediately when the delayed read already includes the next turn opener', async () => {
    const id = 'cross-turn-existing-history-slice'
    const t0 = 'turn-0'
    const t1 = 'turn-1'
    const t2 = 'turn-2'
    const olderRow = { uuid: `${t0}-user`, turnId: t0, role: 'user', text: 'Initial setup', timestamp: 1_000 }
    const olderFinal = { uuid: `${t0}-final`, turnId: t0, role: 'assistant', text: 'Setup ready.', isFinalReply: true, timestamp: 2_000 }
    const olderShell = { id: t0, ordinal: 1, itemsView: 'full', status: 'completed', startedAtMs: 1_000, finishedAtMs: 2_000, durationMs: 1_000 }

    api = {
      historyPage: async () => ({
        messages: [olderRow, olderFinal],
        turns: [olderShell],
        turnStatuses: { [t0]: 'completed' },
        turnStartedAtMs: { [t0]: 1_000 },
        turnFinishedAtMs: { [t0]: 2_000 },
        page: { hasMore: false, nextCursor: null },
      }),
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }
    await store.loadSessionHistory(id)

    const delayedHandoff = deferred()
    api.historyPage = () => delayedHandoff.promise

    streamCompletedTurn(id, t1, 10_000, 20_000)
    const reading = store.loadSessionHistory(id)
    startNextTurn(id, t2, 21_400)

    delayedHandoff.resolve(savedTurnOneAndRunningTurnTwo(t1, t2, [olderRow, olderFinal], [olderShell]))
    await reading

    const state = store.getSessionStream(id)
    expect(state.history?.some(row => row.uuid === `${t1}-saved-final`)).toBe(true)
    expect(state.liveUnits.filter(unit => unit.turnId === t1)).toHaveLength(0)
    expect(state.liveUnits.every(unit => unit.turnId === t2)).toBe(true)

    const text = parse(renderSession(id)).textContent
    expect(countOccurrences(text, FINAL_TEXT)).toBe(1)
  })

  test('reconcile during a running turn sweeps earlier completed turns from liveUnits without disturbing the running turn', async () => {
    const id = 'cross-turn-reconcile-while-running'
    const t1 = 'reconcile-t1'
    const t2 = 'reconcile-t2'
    const staleFirstRead = deferred()
    api = {
      historyPage: () => staleFirstRead.promise,
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    streamCompletedTurn(id, t1, 10_000, 20_000)
    const first = store.loadSessionHistory(id)
    startNextTurn(id, t2, 21_400)
    // Snapshot lacks t2 so Read #1 defers; t1 remains in liveUnits until reconcile.
    staleFirstRead.resolve({
      messages: [{ uuid: 'old', turnId: 't0', role: 'user', text: 'hi' }],
      turns: [{ id: 't0', ordinal: 1, itemsView: 'full', status: 'completed', startedAtMs: 500 }],
      turnStatuses: { t0: 'completed' },
      turnStartedAtMs: { t0: 500 },
      page: { hasMore: false, nextCursor: null },
    })
    await first

    api.historyPage = async () => savedTurnOneAndRunningTurnTwo(t1, t2)
    await store.loadSessionHistory(id, { reconcile: true })

    const state = store.getSessionStream(id)
    expect(state.liveUnits.filter(unit => unit.turnId === t1)).toHaveLength(0)
    expect(state.liveUnits.map(unit => unit.turnId)).toEqual([t2, t2])
    expect(countOccurrences(parse(renderSession(id)).textContent, FINAL_TEXT)).toBe(1)
  })

  test('a crossing initial read that resolves after a turn completed sweeps that turn from liveUnits', async () => {
    const id = 'crossing-read-after-turn-done'
    const t1 = 'crossing-t1'
    const t2 = 'crossing-t2'
    const crossing = deferred()
    api = {
      historyPage: () => crossing.promise,
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    // Read #0 starts while liveUnits is still empty (covers = false once t1 streams).
    const initialRead = store.loadSessionHistory(id)
    streamCompletedTurn(id, t1, 10_000, 20_000)
    startNextTurn(id, t2, 21_400)

    crossing.resolve(savedTurnOneAndRunningTurnTwo(t1, t2))
    await initialRead

    const state = store.getSessionStream(id)
    expect(state.history?.some(row => row.uuid === `${t1}-saved-final`)).toBe(true)
    expect(state.liveUnits.filter(unit => unit.turnId === t1)).toHaveLength(0)
    expect(state.liveUnits.every(unit => unit.turnId === t2)).toBe(true)
    expect(countOccurrences(parse(renderSession(id)).textContent, FINAL_TEXT)).toBe(1)
  })

  test('a crossing read whose snapshot predates a completed turn schedules a follow-up handoff without duplicating or dropping it', async () => {
    const id = 'crossing-read-lagging-snapshot'
    const t1 = 'crossing-lag-t1'
    const crossing = deferred()
    let calls = 0
    api = {
      historyPage: async () => {
        calls++
        if (calls === 1) return crossing.promise
        return {
          messages: [
            { uuid: `${t1}-saved-user`, turnId: t1, role: 'user', text: 'Verify scene rendering', timestamp: 10_000 },
            { uuid: `${t1}-saved-final`, turnId: t1, role: 'assistant', phase: 'final_answer', isFinalReply: true, text: FINAL_TEXT, timestamp: 20_000 },
          ],
          turns: [{ id: t1, ordinal: 1, itemsView: 'full', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000, durationMs: 10_000 }],
          turnStatuses: { [t1]: 'completed' },
          turnStartedAtMs: { [t1]: 10_000 },
          turnFinishedAtMs: { [t1]: 20_000 },
          page: { hasMore: false, nextCursor: null },
        }
      },
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    const initialRead = store.loadSessionHistory(id)
    streamCompletedTurn(id, t1, 10_000, 20_000)

    // Snapshot #1 only caught t1's user prompt before the assistant reply flushed.
    crossing.resolve({
      messages: [{ uuid: `${t1}-saved-user`, turnId: t1, role: 'user', text: 'Verify scene rendering', timestamp: 10_000 }],
      turns: [{ id: t1, ordinal: 1, itemsView: 'full', status: 'running', startedAtMs: 10_000 }],
      turnStatuses: { [t1]: 'running' },
      turnStartedAtMs: { [t1]: 10_000 },
      page: { hasMore: false, nextCursor: null },
    })
    await initialRead
    await new Promise(resolve => setTimeout(resolve, 0))
    await store.loadSessionHistory(id)

    const state = store.getSessionStream(id)
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(state.liveUnits).toHaveLength(0)
    expect(countOccurrences(parse(renderSession(id)).textContent, FINAL_TEXT)).toBe(1)
  })

  test('joining a remote session mid-turn stamps event turnId onto streamed units so a subsequent turn never claims or duplicates them', async () => {
    const id = 'mid-turn-remote-observer'
    const t1 = 'remote-mid-t1'
    const t2 = 'remote-mid-t2'

    // Observer opens the remote session mid-turn after stream_mode(requesting) already passed.
    store.ingestChatEvent({
      type: 'tool_start',
      sessionId: id,
      turnId: t1,
      toolCallId: 'edit-1',
      toolName: 'edit',
      args: { path: 'src/scene.ts', oldString: 'fov = 60', newString: 'fov = 45' },
    })
    store.ingestChatEvent({
      type: 'tool_end',
      sessionId: id,
      turnId: t1,
      toolCallId: 'edit-1',
      toolName: 'edit',
      content: 'Edited src/scene.ts',
      isError: false,
    })
    store.ingestChatEvent({
      type: 'text_delta',
      sessionId: id,
      turnId: t1,
      messageId: `${t1}-final-msg`,
      phase: 'final_answer',
      text: FINAL_TEXT,
    })
    store.ingestChatEvent({
      type: 'done',
      sessionId: id,
      turnId: t1,
      finalMessageId: `${t1}-final-msg`,
      finishedAtMs: 20_000,
    })

    expect(store.getSessionStream(id).liveUnits.every(unit => unit.turnId === t1)).toBe(true)

    startNextTurn(id, t2, 21_400)
    api = {
      historyPage: async () => savedTurnOneAndRunningTurnTwo(t1, t2),
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }
    await store.loadSessionHistory(id, { reconcile: true })

    const state = store.getSessionStream(id)
    expect(state.liveUnits.filter(unit => unit.turnId === t1)).toHaveLength(0)
    expect(state.liveUnits.every(unit => unit.turnId === t2)).toBe(true)
    expect(countOccurrences(parse(renderSession(id)).textContent, FINAL_TEXT)).toBe(1)
  })

  test('loading an older history page while the next turn runs sweeps any settled earlier turn retained in liveUnits', async () => {
    const id = 'older-page-during-running-turn'
    const t0 = 'page-t0'
    const t1 = 'page-t1'
    const t2 = 'page-t2'

    // Seed savedTranscript with t1 initially while hasMore=true for t0.
    api = {
      historyPage: async (_sid: string, opts: any) => {
        if (opts?.cursor === 'cursor-t0') {
          return {
            messages: [
              { uuid: `${t0}-user`, turnId: t0, role: 'user', text: 'Earlier prompt', timestamp: 1_000 },
              { uuid: `${t0}-final`, turnId: t0, role: 'assistant', text: 'Earlier reply.', isFinalReply: true, timestamp: 2_000 },
            ],
            turns: [{ id: t0, ordinal: 1, itemsView: 'full', status: 'completed', startedAtMs: 1_000, finishedAtMs: 2_000, durationMs: 1_000 }],
            turnStatuses: { [t0]: 'completed' },
            turnStartedAtMs: { [t0]: 1_000 },
            page: { hasMore: false, nextCursor: null },
          }
        }
        return {
          messages: [
            { uuid: `${t1}-saved-user`, turnId: t1, role: 'user', text: 'Verify scene rendering', timestamp: 10_000 },
            { uuid: `${t1}-saved-work`, turnId: t1, role: 'assistant', text: '', contentBlocks: [T1_EDIT_BLOCK], timestamp: 10_500 },
            { uuid: `${t1}-saved-final`, turnId: t1, role: 'assistant', phase: 'final_answer', isFinalReply: true, text: FINAL_TEXT, timestamp: 20_000 },
          ],
          turns: [{ id: t1, ordinal: 2, itemsView: 'full', status: 'completed', startedAtMs: 10_000, finishedAtMs: 20_000, durationMs: 10_000 }],
          turnStatuses: { [t1]: 'completed' },
          turnStartedAtMs: { [t1]: 10_000 },
          page: { hasMore: true, nextCursor: 'cursor-t0' },
        }
      },
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }
    await store.loadSessionHistory(id)

    // Simulate t1's live-text still lingering before t2 started, then scroll up to page t0.
    store.ingestChatEvent({
      type: 'text_delta',
      sessionId: id,
      turnId: t1,
      messageId: `${t1}-final-msg`,
      phase: 'final_answer',
      text: FINAL_TEXT,
    })
    store.ingestChatEvent({ type: 'done', sessionId: id, turnId: t1, finalMessageId: `${t1}-final-msg`, finishedAtMs: 20_000 })
    startNextTurn(id, t2, 21_400)

    const pageOutcome = await store.loadOlderHistoryPage(id)
    expect(pageOutcome).toBe('continue')

    const state = store.getSessionStream(id)
    expect(state.history?.some(row => row.uuid === `${t0}-final`)).toBe(true)
    expect(state.liveUnits.filter(unit => unit.turnId === t1)).toHaveLength(0)
    expect(state.liveUnits.every(unit => unit.turnId === t2)).toBe(true)
    expect(countOccurrences(parse(renderSession(id)).textContent, FINAL_TEXT)).toBe(1)
  })
})
