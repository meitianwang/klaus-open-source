import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
let api: {
  historyPage: (id: string, options?: any) => Promise<any>
  historyItems: (id: string, options?: any) => Promise<any>
}
let store: typeof import('./stream-store')

beforeAll(async () => {
  ;(globalThis as any).window = {
    currentLang: 'zh',
    addEventListener() {},
    klaus: {
      session: {
        historyPage: (...args: [string, any?]) => api.historyPage(...args),
        historyItems: (...args: [string, any?]) => api.historyItems(...args),
      },
    },
  }
  store = await import('./stream-store')
})

afterAll(() => {
  if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
  else delete (globalThis as any).window
})

describe('remote and mid-turn active turn user message hydration and live deduplication', () => {
  test('opening an already-running remote turn with mid-turn live units hydrates the persisted user opener and prefix without duplicating work or compactions', async () => {
    const sessionId = 'device:remote-host-1:running-remote-thread'
    const turnId = 'f94e8d02-2c05-4f61-a035-81bfa8cfed4f'
    const remoteStartedAtMs = 1_796_664_619_332

    // Remote desktop viewer received mid-turn live frames while the chat was closed,
    // without having received the turn's opening `user_message` frame.
    store.ingestChatEvent({ type: 'session_runtime_status', sessionId, status: 'active', turnId })
    store.ingestChatEvent({ type: 'thinking_delta', sessionId, thinking: 'Inspecting project layout', turnId })
    store.ingestChatEvent({
      type: 'text_delta',
      sessionId,
      turnId,
      messageId: 'assistant-commentary-1',
      phase: 'commentary',
      text: 'Checking the project architecture and existing cheat implementation.',
    })
    store.ingestChatEvent({
      type: 'tool_start',
      sessionId,
      turnId,
      toolCallId: 'call_persisted_1',
      toolName: 'read',
      args: { path: 'src/cheats.ts' },
    })
    store.ingestChatEvent({
      type: 'tool_end',
      sessionId,
      turnId,
      toolCallId: 'call_persisted_1',
      content: 'export const CHEATS = []',
      isError: false,
    })
    store.ingestChatEvent({ type: 'compact_boundary', sessionId, trigger: 'auto', turnId })
    store.ingestChatEvent({ type: 'compact_boundary', sessionId, trigger: 'auto', turnId })
    // Tool `call_persisted_running` was written to rollout as `tool_use` without `__result` yet,
    // while `call_live_unpersisted` and `assistant-live-tail` arrived after the DB snapshot.
    store.ingestChatEvent({
      type: 'tool_start',
      sessionId,
      turnId,
      toolCallId: 'call_persisted_running',
      toolName: 'bash',
      args: { command: 'npm test' },
    })
    store.ingestChatEvent({
      type: 'tool_start',
      sessionId,
      turnId,
      toolCallId: 'call_live_unpersisted',
      toolName: 'grep',
      args: { pattern: 'activateCheat' },
    })
    store.ingestChatEvent({
      type: 'text_delta',
      sessionId,
      turnId,
      messageId: 'assistant-live-tail',
      phase: 'commentary',
      text: 'Verifying keyboard input buffer...',
    })
    store.flushChatFrames()

    let pageCalls = 0
    api = {
      historyPage: async () => {
        pageCalls++
        return {
          messages: [
            {
              uuid: '8ee5d295-daec-4c8f-8bf6-a965d9531ce2',
              turnId,
              role: 'user',
              text: 'Implement the full cheat code mechanism with complete behavioral coverage',
              contentBlocks: [{ type: 'text', text: 'Implement the full cheat code mechanism with complete behavioral coverage' }],
            },
            {
              uuid: 'assistant-commentary-1',
              turnId,
              role: 'assistant',
              text: 'Checking the project architecture and existing cheat implementation.',
              contentBlocks: [
                { type: 'thinking', thinking: 'Inspecting project layout' },
                { type: 'text', phase: 'commentary', text: 'Checking the project architecture and existing cheat implementation.' },
                {
                  type: 'tool_use',
                  id: 'call_persisted_1',
                  name: 'read',
                  input: { path: 'src/cheats.ts' },
                  __result: { content: [{ type: 'text', text: 'export const CHEATS = []' }], is_error: false },
                },
              ],
            },
            { uuid: 'compact-1', turnId, role: 'user', kind: 'compaction', text: '', isCompactionStart: false, compactionTrigger: 'auto' },
            { uuid: 'compact-2', turnId, role: 'user', kind: 'compaction', text: '', isCompactionStart: false, compactionTrigger: 'auto' },
            {
              uuid: 'assistant-running-tool',
              turnId,
              role: 'assistant',
              text: '',
              contentBlocks: [
                { type: 'tool_use', id: 'call_persisted_running', name: 'bash', input: { command: 'npm test' } },
              ],
            },
          ],
          turns: [{ id: turnId, ordinal: 1, itemsView: 'full', status: 'running', startedAtMs: remoteStartedAtMs }],
          // Disk replay often labels unfinished rollouts `interrupted`; running turns must strip it.
          turnStatuses: { [turnId]: 'interrupted' },
          turnStartedAtMs: { [turnId]: remoteStartedAtMs },
          page: { hasMore: false, nextCursor: null },
        }
      },
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    await store.loadSessionHistory(sessionId)
    const stream = store.getSessionStream(sessionId)

    expect(pageCalls).toBe(1)
    // 1. Saved history owns the opening user message, persisted commentary/tools, and both compactions.
    expect(stream.history?.map((row: any) => row.uuid)).toEqual([
      '8ee5d295-daec-4c8f-8bf6-a965d9531ce2',
      'assistant-commentary-1',
      'compact-1',
      'compact-2',
      'assistant-running-tool',
    ])
    expect(stream.history?.[0]?.role).toBe('user')
    expect(stream.history?.[0]?.text).toContain('cheat code mechanism')

    // 2. The remote engine's true start timestamp survives and disk `interrupted` is stripped while running.
    expect(stream.turnStartedAtMs[turnId]).toBe(remoteStartedAtMs)
    expect(stream.turnStatuses[turnId]).toBeUndefined()
    expect(stream.running).toBe(true)

    // 3. Persisted prefix units (thinking, commentary, call_persisted_1, 2 compactions, call_persisted_running)
    // are swept from `liveUnits`, leaving ONLY the unpersisted tail (`call_live_unpersisted` + `assistant-live-tail`).
    expect(stream.liveUnits.map(unit => unit.type)).toEqual(['live-tools', 'live-text'])
    const remainingToolsUnit = stream.liveUnits[0]
    expect(remainingToolsUnit?.type === 'live-tools' ? remainingToolsUnit.order : []).toEqual(['call_live_unpersisted'])
    expect(stream.tools.call_persisted_running).toBeUndefined()
    expect(stream.tools.call_live_unpersisted?.status).toBe('running')
    const remainingTextUnit = stream.liveUnits[1]
    expect(remainingTextUnit?.type === 'live-text' ? remainingTextUnit.messageId : '').toBe('assistant-live-tail')

    // 4. A subsequent `tool_end` for `call_persisted_running` settles the history-owned tool block directly.
    store.ingestChatEvent({
      type: 'tool_end',
      sessionId,
      turnId,
      toolCallId: 'call_persisted_running',
      content: 'All tests passed',
      isError: false,
    })
    const settledBlock = store.getSessionStream(sessionId).history
      ?.find((row: any) => row.uuid === 'assistant-running-tool')
      ?.contentBlocks?.[0]
    expect(settledBlock?.__result?.content?.[0]?.text).toBe('All tests passed')

    // 5. Ordinary non-reconcile `loadSessionHistory` calls during continued streaming do not re-fetch in a loop.
    await store.loadSessionHistory(sessionId)
    expect(pageCalls).toBe(1)
  })

  test('reconnect reconcile during an active mid-turn session preserves the hydrated user opener and earlier prefix', async () => {
    const sessionId = 'device:remote-host-1:reconnect-mid-turn'
    const turnId = 'turn-reconnect-1'

    // Step 1: Opened while `liveUnits` was empty (`restoredTurnId` hydrates items 0..1).
    store.ingestChatEvent({ type: 'session_runtime_status', sessionId, status: 'active', turnId })
    let persistedMessages: any[] = [
      { uuid: 'u-open-1', turnId, role: 'user', text: 'Audit remote state sync', contentBlocks: [{ type: 'text', text: 'Audit remote state sync' }] },
      { uuid: 'a-step-1', turnId, role: 'assistant', text: 'Reading session store...', contentBlocks: [{ type: 'text', phase: 'commentary', text: 'Reading session store...' }] },
    ]
    api = {
      historyPage: async () => ({
        messages: persistedMessages,
        turns: [{ id: turnId, ordinal: 1, itemsView: 'full', status: 'running', startedAtMs: 10_000 }],
        turnStatuses: { [turnId]: 'running' },
        turnStartedAtMs: { [turnId]: 10_000 },
        page: { hasMore: false, nextCursor: null },
      }),
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }
    await store.loadSessionHistory(sessionId)
    expect(store.getSessionStream(sessionId).history?.map((r: any) => r.uuid)).toEqual(['u-open-1', 'a-step-1'])

    // Step 2: Live delta arrives (`liveUnits.length > 0`), and a reconnect triggers `{ reconcile: true }`.
    store.ingestChatEvent({
      type: 'text_delta',
      sessionId,
      turnId,
      messageId: 'a-step-2',
      phase: 'commentary',
      text: 'Inspecting reconnect path...',
    })
    store.ingestChatEvent({
      type: 'text_delta',
      sessionId,
      turnId,
      messageId: 'a-step-3-live',
      phase: 'commentary',
      text: 'Still streaming...',
    })
    store.flushChatFrames()

    persistedMessages = [
      ...persistedMessages,
      { uuid: 'a-step-2', turnId, role: 'assistant', text: 'Inspecting reconnect path...', contentBlocks: [{ type: 'text', phase: 'commentary', text: 'Inspecting reconnect path...' }] },
    ]
    await store.loadSessionHistory(sessionId, { reconcile: true })

    const afterReconcile = store.getSessionStream(sessionId)
    expect(afterReconcile.history?.map((r: any) => r.uuid)).toEqual(['u-open-1', 'a-step-1', 'a-step-2'])
    expect(afterReconcile.liveUnits.map(u => (u.type === 'live-text' ? u.messageId : u.type))).toEqual(['a-step-3-live'])

    // Step 3: Turn completes and hands off cleanly with zero duplicates.
    persistedMessages = [
      ...persistedMessages,
      { uuid: 'a-final', turnId, role: 'assistant', text: 'Sync audit complete.', isFinalReply: true, contentBlocks: [{ type: 'text', phase: 'final_answer', text: 'Sync audit complete.' }] },
    ]
    store.ingestChatEvent({ type: 'done', sessionId, turnId })
    await store.loadSessionHistory(sessionId, { reconcile: true })
    const completed = store.getSessionStream(sessionId)
    expect(completed.history?.map((r: any) => r.uuid)).toEqual(['u-open-1', 'a-step-1', 'a-step-2', 'a-final'])
    expect(completed.liveUnits).toEqual([])
  })

  test('an already-open session automatically hydrates a missing user opener once when a new remote turn starts without user_message', async () => {
    const sessionId = 'device:legacy-remote-host:open-session'
    const turn1 = 'turn-1-settled'
    const turn2 = 'turn-2-missing-opener'

    let currentMessages: any[] = [
      { uuid: 'u1', turnId: turn1, role: 'user', text: 'First prompt', contentBlocks: [{ type: 'text', text: 'First prompt' }] },
      { uuid: 'a1', turnId: turn1, role: 'assistant', text: 'First answer', isFinalReply: true, contentBlocks: [{ type: 'text', phase: 'final_answer', text: 'First answer' }] },
    ]
    let currentTurns: any[] = [
      { id: turn1, ordinal: 1, itemsView: 'full', status: 'completed', startedAtMs: 1_000 },
    ]
    let historyCalls = 0
    api = {
      historyPage: async () => {
        historyCalls++
        return {
          messages: currentMessages,
          turns: currentTurns,
          turnStatuses: Object.fromEntries(currentTurns.map(t => [t.id, t.status])),
          turnStartedAtMs: Object.fromEntries(currentTurns.map(t => [t.id, t.startedAtMs])),
          page: { hasMore: false, nextCursor: null },
        }
      },
      historyItems: async () => ({ messages: [], page: { hasMore: false } }),
    }

    await store.loadSessionHistory(sessionId)
    expect(historyCalls).toBe(1)

    // Remote host starts `turn2` without broadcasting `user_message`.
    currentMessages = [
      ...currentMessages,
      { uuid: 'u2', turnId: turn2, role: 'user', text: 'Second prompt sent on remote computer', contentBlocks: [{ type: 'text', text: 'Second prompt sent on remote computer' }] },
    ]
    currentTurns = [
      ...currentTurns,
      { id: turn2, ordinal: 2, itemsView: 'full', status: 'running', startedAtMs: 5_000 },
    ]
    store.ingestChatEvent({ type: 'session_runtime_status', sessionId, status: 'active', turnId: turn2 })
    store.ingestChatEvent({ type: 'text_delta', sessionId, turnId: turn2, messageId: 'a2-live', phase: 'commentary', text: 'Working on second prompt...' })
    store.flushChatFrames()

    // Wait for the scheduled microtask hydration to settle.
    await new Promise(resolve => setTimeout(resolve, 20))
    const stream = store.getSessionStream(sessionId)
    expect(historyCalls).toBe(2)
    expect(stream.history?.map((r: any) => r.uuid)).toEqual(['u1', 'a1', 'u2'])
    expect(stream.liveUnits.map(u => (u.type === 'live-text' ? u.messageId : u.type))).toEqual(['a2-live'])

    // Further streaming deltas on `turn2` do not trigger additional history fetches.
    store.ingestChatEvent({ type: 'text_delta', sessionId, turnId: turn2, messageId: 'a2-live', phase: 'commentary', text: ' still working...' })
    store.flushChatFrames()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(historyCalls).toBe(2)
  })

  test('local optimistic send, steer, engine-queue steer removal, and message edit deduplicate cleanly against host user_message broadcasts', () => {
    const sessionId = 'local-main-dedup-session'
    const turnId = 'turn-local-1'

    // 1. Local optimistic send + host `session_runtime_status` & `user_message`
    const sendClientId = 'client:local-send-1'
    store.beginPendingUserTurn(sessionId, {
      uuid: sendClientId,
      clientMessageId: sendClientId,
      text: 'Build feature X',
      displayText: 'Build feature X',
      composerDocument: { version: 1, segments: [{ type: 'text', text: 'Build feature X' }] } as any,
      timestamp: 1_000,
    })
    const optimisticKey = store.getSessionStream(sessionId).liveUnits[0]?.key
    store.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId,
      status: 'active',
      turnId: null,
      clientMessageId: sendClientId,
      startedAtMs: 1_005,
    })
    store.ingestChatEvent({
      type: 'user_message',
      sessionId,
      message: {
        type: 'user',
        uuid: 'host-generated-uuid-1',
        clientMessageId: sendClientId,
        timestamp: new Date(1_005).toISOString(),
        message: {
          role: 'user',
          content: 'Build feature X',
          localRender: { clientMessageId: sendClientId, displayText: 'Build feature X', inputPresentation: { version: 1, kind: 'turn' } },
        },
      },
    })
    store.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId,
      status: 'active',
      turnId,
      clientMessageId: sendClientId,
    })

    let users = store.getSessionStream(sessionId).liveUnits.filter(u => u.type === 'live-user')
    expect(users).toHaveLength(1)
    expect(users[0]?.key).toBe(optimisticKey)
    expect(users[0]?.type === 'live-user' ? users[0].msg.localRender?.composerDocument : undefined).toBeDefined()

    // 2. Local optimistic steer + host `user_message` + engine queue removal (`follow_up_status: removed`)
    const steerId = 'client:local-steer-1'
    store.ingestLocalUserTurn(sessionId, {
      uuid: steerId,
      clientMessageId: steerId,
      text: 'Also add tests',
      displayText: 'Also add tests',
      steered: true,
      targetTurnId: turnId,
    })
    store.ingestChatEvent({
      type: 'user_message',
      sessionId,
      turnId,
      message: {
        type: 'user',
        uuid: steerId,
        clientMessageId: steerId,
        timestamp: new Date(1_200).toISOString(),
        message: {
          role: 'user',
          content: 'Also add tests',
          steered: true,
          localRender: { clientMessageId: steerId, steerMessageId: steerId, expectedTurnId: turnId, displayText: 'Also add tests', inputPresentation: { version: 1, kind: 'steer' } },
        },
      },
    })
    users = store.getSessionStream(sessionId).liveUnits.filter(u => u.type === 'live-user')
    expect(users).toHaveLength(2)

    // Removing the unconsumed engine-queued steer retracts its bubble even after canonical adoption.
    store.ingestChatEvent({ type: 'follow_up_status', sessionId, messageId: steerId, state: 'removed' })
    users = store.getSessionStream(sessionId).liveUnits.filter(u => u.type === 'live-user')
    expect(users).toHaveLength(1)

    // 3. Message edit where host `user_message` arrives before `commitEditedUserTurn` (and before `turn/started`).
    store.ingestChatEvent({ type: 'interrupted', sessionId, turnId })
    const editObservation = store.observeEditedUserTurn(sessionId, { uuid: 'host-generated-uuid-1', turnId }, new Set([optimisticKey!]))
    const editClientId = 'client:local-edit-1'
    store.ingestChatEvent({
      type: 'session_runtime_status',
      sessionId,
      status: 'active',
      turnId: null,
      clientMessageId: editClientId,
    })
    store.ingestChatEvent({
      type: 'user_message',
      sessionId,
      message: {
        type: 'user',
        uuid: 'host-edit-uuid-1',
        clientMessageId: editClientId,
        timestamp: new Date(2_000).toISOString(),
        message: {
          role: 'user',
          content: 'Build feature X and Y',
          localRender: { clientMessageId: editClientId, displayText: 'Build feature X and Y', inputPresentation: { version: 1, kind: 'turn' } },
        },
      },
    })
    store.commitEditedUserTurn(sessionId, editObservation.snapshot, {
      uuid: editClientId,
      clientMessageId: editClientId,
      text: 'Build feature X and Y',
      displayText: 'Build feature X and Y',
      composerDocument: { version: 1, segments: [{ type: 'text', text: 'Build feature X and Y' }] } as any,
      timestamp: 2_000,
    })
    users = store.getSessionStream(sessionId).liveUnits.filter(u => u.type === 'live-user')
    expect(users).toHaveLength(1)
    expect(users[0]?.type === 'live-user' ? users[0].msg.text : '').toBe('Build feature X and Y')
    expect(users[0]?.type === 'live-user' ? users[0].msg.localRender?.composerDocument : undefined).toBeDefined()
  })
})
