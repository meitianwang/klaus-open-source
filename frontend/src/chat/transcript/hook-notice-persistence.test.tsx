import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as any).window = {
  ...(globalThis as any).window,
  addEventListener: () => {},
  removeEventListener: () => {},
  currentLang: 'en',
  matchMedia: () => ({ matches: true }),
}

const stream = await import('../stream-store')
const transcript = await import('./TranscriptView')

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

async function withHistoryStub<T>(reply: () => Promise<any>, run: () => Promise<T>): Promise<T> {
  const win = (globalThis as any).window
  const prevKlaus = win.klaus
  const prevHistory = win.klaus?.session?.history
  win.klaus = {
    ...(prevKlaus ?? {}),
    session: {
      ...(prevKlaus?.session ?? {}),
      history: () => reply(),
    },
  }
  try {
    return await run()
  } finally {
    if (prevKlaus === undefined) {
      delete win.klaus
    } else if (prevHistory === undefined && win.klaus?.session) {
      delete win.klaus.session.history
    } else if (win.klaus?.session) {
      win.klaus.session.history = prevHistory
    }
  }
}

describe('persisted hook notice transcript rendering and handoff', () => {
  test('reopened session keeps allow and block hook notices visible outside collapsed turn folds', () => {
    const history = [
      {
        id: 's-0',
        uuid: 'u-1',
        role: 'user',
        text: 'check logs',
        turnId: 'turn-1',
        timestamp: 1000,
      },
      {
        id: 's-1',
        uuid: 'hn-1',
        role: 'system',
        kind: 'notice',
        text: 'Reminder: inspect recent audit entries\nLine two details',
        turnId: 'turn-1',
        timestamp: 0,
      },
      {
        id: 's-2',
        uuid: 'a-1',
        role: 'assistant',
        text: 'Checked the logs and everything looks clean.',
        turnId: 'turn-1',
        isFinalReply: true,
        timestamp: 3000,
        contentBlocks: [
          { type: 'thinking', thinking: 'Inspecting log directory' },
          { type: 'text', text: 'Checked the logs and everything looks clean.', phase: 'final_answer' },
        ],
      },
      {
        id: 's-3',
        uuid: 'u-2',
        role: 'user',
        text: 'forbidden command',
        turnId: 'turn-2',
        timestamp: 4000,
      },
      {
        id: 's-4',
        uuid: 'hn-2',
        role: 'system',
        kind: 'notice',
        text: 'Prompt blocked by hook: secret token detected',
        turnId: 'turn-2',
        timestamp: 0,
      },
    ]

    const units = transcript.unitsFromMessages(history)
    expect(units.filter(unit => unit.type === 'notice').map(unit => unit.msg.text)).toEqual([
      'Reminder: inspect recent audit entries\nLine two details',
      'Prompt blocked by hook: secret token detected',
    ])

    const nodes = transcript.foldUnits(
      units,
      null,
      { 'turn-1': 'completed', 'turn-2': 'completed' },
      {},
      {},
      { 'turn-1': 2000, 'turn-2': 50 },
    )

    const topLevelNoticeTexts = nodes
      .filter((node): node is Extract<typeof nodes[number], { kind: 'unit' }> => node.kind === 'unit' && node.unit.type === 'notice')
      .map(node => node.unit.msg.text)
    expect(topLevelNoticeTexts).toEqual([
      'Reminder: inspect recent audit entries\nLine two details',
      'Prompt blocked by hook: secret token detected',
    ])

    const previousDocument = (globalThis as any).document
    ;(globalThis as any).document = {
      documentElement: { setAttribute: () => {} },
      getElementById: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
      createElement: () => {
        let raw = ''
        return {
          get textContent() { return raw },
          set textContent(v: string) { raw = String(v ?? '') },
          get innerHTML() {
            return raw
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
          },
          set innerHTML(v: string) { raw = String(v ?? '') },
          querySelectorAll: () => [],
          querySelector: () => null,
          setAttribute: () => {},
          appendChild: () => {},
          style: {},
        }
      },
    }
    try {
      const dummyContainer = {
        addEventListener: () => {},
        removeEventListener: () => {},
        querySelectorAll: () => [],
      } as unknown as HTMLElement
      const html = renderToStaticMarkup(
        <transcript.StaticTranscriptView msgs={history} container={dummyContainer} running={false} sessionId="reopen-hook-notice" />,
      )
      expect(html).toContain('Reminder: inspect recent audit entries')
      expect(html).toContain('Line two details')
      expect(html).toContain('multiline')
      expect(html).toContain('Prompt blocked by hook: secret token detected')
    } finally {
      ;(globalThis as any).document = previousDocument
    }
  })

  test('live hook notice hands off cleanly on turn completion without duplicating', async () => {
    const sessionId = 'sess-hook-notice-completion-handoff'
    let reply: any = { messages: [] }

    await withHistoryStub(
      async () => reply,
      async () => {
        await stream.loadSessionHistory(sessionId)
        stream.ingestLocalUserTurn(sessionId, { text: 'hello' })
        stream.ingestChatEvent({ type: 'stream_mode', sessionId, mode: 'requesting', turnId: 'turn-h1' } as any)
        stream.ingestChatEvent({ type: 'notice', sessionId, content: 'Allowed with caution' })
        expect(stream.getSessionStream(sessionId).liveUnits.some(unit => unit.type === 'live-notice' && unit.text === 'Allowed with caution')).toBe(true)

        reply = {
          messages: [
            { id: 'r-0', uuid: 'u-h1', role: 'user', text: 'hello', turnId: 'turn-h1', timestamp: 100 },
            { id: 'r-1', uuid: 'hn-h1', role: 'system', kind: 'notice', text: 'Allowed with caution', turnId: 'turn-h1', timestamp: 0 },
            { id: 'r-2', uuid: 'a-h1', role: 'assistant', text: 'Done.', turnId: 'turn-h1', isFinalReply: true, timestamp: 200 },
          ],
          turnStatuses: { 'turn-h1': 'completed' },
          turnStartedAtMs: { 'turn-h1': 100 },
          turnFinishedAtMs: { 'turn-h1': 200 },
          turnDurations: { 'turn-h1': 100 },
          turnFinalMessageIds: { 'turn-h1': 'a-h1' },
        }
        stream.ingestChatEvent({ type: 'done', sessionId, turnId: 'turn-h1' } as any)
        await flush()
        await stream.loadSessionHistory(sessionId)
      },
    )

    const settled = stream.getSessionStream(sessionId)
    expect((settled.history ?? []).filter((row: any) => row.kind === 'notice').map((row: any) => row.text)).toEqual(['Allowed with caution'])
    expect(settled.liveUnits.filter(unit => unit.type === 'live-notice')).toHaveLength(0)
  })

  test('mid-turn reconnect prefix hydration and overlapping next-turn handoff deduplicate persisted hook notices', async () => {
    const reconnectId = 'sess-hook-notice-midturn-reconnect'
    stream.ingestChatEvent({ type: 'stream_mode', sessionId: reconnectId, mode: 'requesting', turnId: 'turn-r1' } as any)
    stream.ingestChatEvent({ type: 'notice', sessionId: reconnectId, content: 'Mid-turn persisted notice' })

    await withHistoryStub(
      async () => ({
        messages: [
          { id: 'm-0', uuid: 'u-r1', role: 'user', text: 'attached mid-turn', turnId: 'turn-r1', timestamp: 100 },
          { id: 'm-1', uuid: 'hn-r1', role: 'system', kind: 'notice', text: 'Mid-turn persisted notice', turnId: 'turn-r1', timestamp: 0 },
        ],
        turnStatuses: { 'turn-r1': 'inProgress' },
        turnStartedAtMs: { 'turn-r1': 100 },
      }),
      () => stream.loadSessionHistory(reconnectId),
    )

    const midTurn = stream.getSessionStream(reconnectId)
    expect((midTurn.history ?? []).filter((row: any) => row.kind === 'notice').map((row: any) => row.text)).toEqual(['Mid-turn persisted notice'])
    expect(midTurn.liveUnits.filter(unit => unit.type === 'live-notice')).toHaveLength(0)

    // Overlapping next turn starts before turn-1 history read finishes: turn-1 notice is swept while turn-2 live notice remains.
    const overlapId = 'sess-hook-notice-overlap'
    let releaseRead!: () => void
    const readBarrier = new Promise<void>(resolve => { releaseRead = resolve })
    await withHistoryStub(
      async () => {
        await readBarrier
        return {
          messages: [
            { id: 'o-0', uuid: 'u-o1', role: 'user', text: 'first', turnId: 'turn-o1', timestamp: 100 },
            { id: 'o-1', uuid: 'hn-o1', role: 'system', kind: 'notice', text: 'Prompt blocked by hook: rate policy', turnId: 'turn-o1', timestamp: 0 },
            { id: 'o-2', uuid: 'u-o2', role: 'user', text: 'second', turnId: 'turn-o2', timestamp: 200 },
          ],
          turnStatuses: { 'turn-o1': 'completed', 'turn-o2': 'inProgress' },
          turnStartedAtMs: { 'turn-o1': 100, 'turn-o2': 200 },
          turnFinishedAtMs: { 'turn-o1': 150 },
        }
      },
      async () => {
        stream.ingestLocalUserTurn(overlapId, { text: 'first' })
        stream.ingestChatEvent({ type: 'stream_mode', sessionId: overlapId, mode: 'requesting', turnId: 'turn-o1' } as any)
        stream.ingestChatEvent({ type: 'notice', sessionId: overlapId, content: 'Prompt blocked by hook: rate policy' })
        // done triggers background loadSessionHistory gated on readBarrier
        stream.ingestChatEvent({ type: 'done', sessionId: overlapId, turnId: 'turn-o1' } as any)
        stream.ingestLocalUserTurn(overlapId, { text: 'second' })
        stream.ingestChatEvent({ type: 'stream_mode', sessionId: overlapId, mode: 'requesting', turnId: 'turn-o2' } as any)
        stream.ingestChatEvent({ type: 'notice', sessionId: overlapId, content: 'Turn two live notice' })
        releaseRead()
        await flush()
        await stream.loadSessionHistory(overlapId)
      },
    )

    const overlap = stream.getSessionStream(overlapId)
    expect((overlap.history ?? []).filter((row: any) => row.kind === 'notice').map((row: any) => row.text)).toEqual([
      'Prompt blocked by hook: rate policy',
    ])
    expect(overlap.liveUnits.filter(unit => unit.type === 'live-notice').map(unit => unit.text)).toEqual([
      'Turn two live notice',
    ])
  })
})
