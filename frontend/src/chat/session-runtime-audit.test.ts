import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createSourceFile, isFunctionDeclaration, ScriptKind, ScriptTarget, transpileModule } from 'typescript'
import vectors from '../../../contracts/vectors/session-runtime-state-vectors.json'

const source = readFileSync(new URL('./chat.ts', import.meta.url), 'utf8')
const ast = createSourceFile('chat.ts', source, ScriptTarget.ESNext, true, ScriptKind.TS)
const idle = () => ({ provisional: false, running: false, historySource: 'saved' as 'saved' | 'ephemeral', activeTurnId: null as string | null, liveTurnId: null as string | null, turnStartedAt: 0, lastTerminalStatus: null as string | null, runtimeEvidence: null })
const live = (id = 'turn-one') => ({ ...idle(), running: true, activeTurnId: id, liveTurnId: id, turnStartedAt: 1 })
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function fixture() {
  const calls = { catalog: 0, runtime: 0, scheduled: 0, rendered: 0, scopes: [] as Array<string[] | undefined> }
  const timers = new Map<number, { run(): void; delay: number }>()
  let timerId = 0
  const context = {
    sessions: Array.from({ length: vectors.historicalRows }, (_, index) => ({ id: `history-${index}`, title: `Title ${index}`, isWorking: false })),
    streams: {} as Record<string, ReturnType<typeof idle>>,
    runningSessions: new Set<string>(), sidebarListedWorkingSessions: new Set<string>(),
    stoppingSessions: new Set<string>(), continuingSessions: new Set<string>(), userInterruptedSessions: new Set<string>(),
    sessionRuntimeIdleObservations: new Map<string, number>(),
    sessionRuntimeRecoveryAttempts: new Map<string, number>(), sessionRuntimeFullRecoveryAttempts: 0,
    sessionRuntimeAuditIds: new Set<string>(), sessionRuntimeAuditAllPending: false, sessionRuntimeAuditUrgent: false,
    sessionRuntimeAuditInFlight: false, sessionRuntimeAuditTimer: 0, stopEscArmedTurn: null,
    window: { currentSessionId: null, clearTimeout(id: number) { timers.delete(id) },
      setTimeout(run: () => void, delay: number) { calls.scheduled++; const id = ++timerId; timers.set(id, { run, delay }); return id } },
    retired: new Set<string>(),
    readRuntime: async (_ids?: string[]): Promise<{ workingSessionIds: string[]; unavailableSessionIds?: string[]; snapshots?: any[] }> => ({ workingSessionIds: [] }),
    klausApi: { session: { runtimeState: async (ids?: string[]) => { calls.runtime++; calls.scopes.push(ids ? [...ids] : undefined); const read = await context.readRuntime(ids); return {
      sessions: read.snapshots || read.workingSessionIds.map(sessionId => ({ sessionId, status: 'active', turn: { id: 'turn-one', status: 'inProgress' } })),
      unavailableSessionIds: read.unavailableSessionIds || [], workingSessionIds: read.workingSessionIds,
    } },
      list: async () => { calls.catalog++; throw Error('A runtime audit must not enumerate the catalog') } } },
    chatStreamStore: { getState: () => ({ sessions: context.streams }) },
    getSessionStream: (id: string) => context.streams[id] || idle(),
    isSessionStreamRetired: (id: string) => context.retired.has(id),
    updateSidebarWorkingSource: (set: Set<string>, id: string, working: boolean) => { if (working) set.add(id); else set.delete(id) },
    sidebarSessionStatusKind: () => '', markSidebarSessionSeen() {}, syncBusyForCurrentSession() {}, renderSessionList() { calls.rendered++ }, clearStopEscArm() {},
    updateSessionInList: async () => { calls.catalog++ },
    reconcileSessionWorking: async (id: string, working: boolean) => {
      context.streams = { ...context.streams, [id]: working ? live() : idle() }
    },
    reconcileNativeSessionRuntime: (row: { sessionId: string; status: string; turn?: { id: string; status: string } }) => {
      if (row.turn?.status === 'inProgress') {
        context.runningSessions.add(row.sessionId)
        context.streams = { ...context.streams, [row.sessionId]: context.streams[row.sessionId] || live() }
      }
    },
  }
  const names = ['armSessionRuntimeAudit', 'scheduleSessionRuntimeAudit', 'retrySessionRuntimeAudit', 'auditSessionRuntimeState', 'syncSidebarWorkingFromSessions', 'setSessionRunning']
  const declarations = names.map(name => {
    const node = ast.statements.find(value => isFunctionDeclaration(value) && value.name?.text === name)
    if (!node) throw Error(`Missing function: ${name}`)
    return node.getText(ast)
  })
  const actions = runInNewContext(transpileModule(`${declarations.join('\n')}\n({ ${names.join(', ')} })`, {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText, context) as {
    auditSessionRuntimeState(ids?: string[]): Promise<void>
    scheduleSessionRuntimeAudit(options?: { sessionId?: string; retry?: boolean }): void
    syncSidebarWorkingFromSessions(list: Array<{ id: string; isWorking?: boolean }>): void
    setSessionRunning(id: string, running: boolean): void
  }
  return { context, actions, calls, timers, async flush() {
    const first = timers.entries().next().value
    if (!first) throw Error('No scheduled runtime audit')
    timers.delete(first[0]); first[1].run()
    for (let index = 0; index < 12; index++) await Promise.resolve()
  } }
}

test('runtime recovery handles a large historical catalog without reading it', async () => {
  const f = fixture(), id = f.context.sessions[0]!.id
  f.context.readRuntime = async () => ({ workingSessionIds: [id] })
  await f.actions.auditSessionRuntimeState()
  expect(f.context.runningSessions.has(id)).toBe(true)
  expect(f.context.streams[id]?.running).toBe(true)
  expect(f.calls.catalog).toBe(vectors.expectedCatalogReadsDuringAudit)
  expect(f.context.sessions[1]?.title).toBe('Title 1')
})

test('active side conversations survive repeated audits without entering the ordinary catalog', async () => {
  const f = fixture(), id = 'side-task'
  f.context.streams[id] = { ...live('side-turn'), historySource: 'ephemeral' }
  f.context.readRuntime = async () => ({ workingSessionIds: [id] })
  f.actions.setSessionRunning(id, true)
  for (let index = 0; index < 3; index++) await f.actions.auditSessionRuntimeState()
  expect(f.context.runningSessions.has(id)).toBe(true)
  expect(f.context.streams[id]?.running).toBe(true)
  expect(f.context.streams[id]?.activeTurnId).toBe('side-turn')
  expect(f.context.sessionRuntimeIdleObservations.size).toBe(0)
  expect(f.calls.catalog).toBe(0)
})

test('unchanged runtime snapshots preserve the catalog and skip sidebar rendering', async () => {
  const f = fixture(), rows = f.context.sessions
  await f.actions.auditSessionRuntimeState()
  await f.actions.auditSessionRuntimeState()
  expect(f.context.sessions).toBe(rows)
  expect(f.calls.rendered).toBe(0)
  expect(f.calls.catalog).toBe(0)
})

test('missing host rows never constitute a terminal verdict', async () => {
  const f = fixture(), id = f.context.sessions[0]!.id
  f.context.streams[id] = live()
  f.actions.setSessionRunning(id, true)
  await f.actions.auditSessionRuntimeState()
  expect(f.context.runningSessions.has(id)).toBe(true)
  await f.actions.auditSessionRuntimeState()
  expect(f.context.runningSessions.has(id)).toBe(true)
  expect(f.context.streams[id]?.running).toBe(true)
  expect(f.calls.catalog).toBe(0)
})

test('host snapshots cannot settle a provisional draft before session creation completes', async () => {
  const f = fixture(), id = 'provisional-draft'
  f.context.streams[id] = { ...live(), provisional: true }
  await f.actions.auditSessionRuntimeState()
  await f.actions.auditSessionRuntimeState()
  expect(f.context.streams[id]?.running).toBe(true)
  expect(f.context.sessionRuntimeIdleObservations.size).toBe(0)
  expect(f.calls.catalog).toBe(0)
})

test('failed audits keep running state and retry without counting an idle observation', async () => {
  const f = fixture(), id = f.context.sessions[0]!.id
  f.context.streams[id] = live()
  f.actions.setSessionRunning(id, true)
  f.context.readRuntime = async () => { throw Error('Host unavailable') }
  await f.actions.auditSessionRuntimeState()
  expect(f.context.runningSessions.has(id)).toBe(true)
  expect(f.context.sessionRuntimeIdleObservations.size).toBe(0)
  expect(f.context.sessionRuntimeAuditInFlight).toBe(false)
  expect(f.calls.scheduled).toBeGreaterThan(0)
})

test('late idle snapshots cannot settle a newer turn or reuse an old idle confirmation', async () => {
  const f = fixture(), id = f.context.sessions[0]!.id
  f.context.streams[id] = live('old-turn')
  f.actions.setSessionRunning(id, true)
  await f.actions.auditSessionRuntimeState()
  const pending = deferred<{ workingSessionIds: string[] }>()
  f.context.readRuntime = () => pending.promise
  const audit = f.actions.auditSessionRuntimeState()
  f.context.streams = { ...f.context.streams, [id]: live('new-turn') }
  pending.resolve({ workingSessionIds: [] })
  await audit
  expect(f.context.streams[id]?.activeTurnId).toBe('new-turn')
  expect(f.context.runningSessions.has(id)).toBe(true)
  expect(f.context.sessionRuntimeIdleObservations.size).toBe(0)
})

test('late working snapshots cannot revive a completed or deleted conversation', async () => {
  for (const retired of [false, true]) {
    const f = fixture(), id = f.context.sessions[0]!.id
    f.context.streams[id] = live()
    f.actions.setSessionRunning(id, true)
    const pending = deferred<{ workingSessionIds: string[] }>()
    f.context.readRuntime = () => pending.promise
    const audit = f.actions.auditSessionRuntimeState()
    f.context.streams = { ...f.context.streams, [id]: { ...idle(), lastTerminalStatus: 'completed' } }
    f.actions.setSessionRunning(id, false)
    if (retired) f.context.retired.add(id)
    pending.resolve({ workingSessionIds: [id] })
    await audit
    expect(f.context.runningSessions.has(id)).toBe(false)
    expect(f.context.streams[id]?.running).toBe(false)
  }
})

test('explicit running snapshots do not enumerate metadata and concurrent audits do not overlap', async () => {
  const f = fixture(), pending = deferred<{ workingSessionIds: string[] }>()
  f.context.readRuntime = () => pending.promise
  const audit = f.actions.auditSessionRuntimeState()
  await f.actions.auditSessionRuntimeState()
  expect(f.calls.runtime).toBe(1)
  pending.resolve({ workingSessionIds: ['external-chat'] })
  await audit
  expect(f.context.runningSessions.has('external-chat')).toBe(true)
  expect(f.calls.catalog).toBe(0)
})

test('native audit bursts deduplicate only their target IDs', async () => {
  const f = fixture()
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'A' })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'B' })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'A' })
  expect(f.timers.size).toBe(1)
  await f.flush()
  expect(f.calls.scopes).toEqual([['A', 'B']])
  expect(f.timers.size).toBe(0)
  expect(f.calls.catalog).toBe(0)
})

test('inflight audits retain newly requested IDs without overlapping reads', async () => {
  const f = fixture(), pending = deferred<{ workingSessionIds: string[] }>()
  f.context.readRuntime = () => pending.promise
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'A' })
  await f.flush()
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'B' })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'A' })
  expect(f.calls.scopes).toEqual([['A']])
  expect(f.timers.size).toBe(0)
  pending.resolve({ workingSessionIds: [] })
  for (let index = 0; index < 12; index++) await Promise.resolve()
  f.context.readRuntime = async () => ({ workingSessionIds: [] })
  await f.flush()
  expect(f.calls.scopes).toEqual([['A'], ['B', 'A']])
  expect(f.timers.size).toBe(0)
})

test('unavailable targeted rows retry only the unavailable IDs in that request', async () => {
  const f = fixture()
  f.context.readRuntime = async () => ({ workingSessionIds: [], unavailableSessionIds: ['B', 'unrequested'] })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'A' })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'B' })
  await f.flush()
  f.context.readRuntime = async () => ({ workingSessionIds: [] })
  await f.flush()
  expect(f.calls.scopes).toEqual([['A', 'B'], ['B']])
  expect(f.timers.size).toBe(0)
})

test('targeted read failures have a bounded recovery budget and never widen to all bindings', async () => {
  const f = fixture()
  f.context.readRuntime = async () => { throw Error('Unavailable transport') }
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'B' })
  while (f.timers.size) await f.flush()
  expect(f.calls.scopes).toEqual(Array.from({ length: 6 }, () => ['B']))
  expect(f.context.sessionRuntimeRecoveryAttempts.get('B')).toBe(5)
  f.context.readRuntime = async () => ({ workingSessionIds: [] })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'C' })
  expect([...f.timers.values()][0].delay).toBe(0)
  await f.flush()
  expect(f.calls.scopes[f.calls.scopes.length - 1]).toEqual(['C'])
  expect(f.context.sessionRuntimeRecoveryAttempts.get('B')).toBe(5)
  expect(f.timers.size).toBe(0)
})

test('a fresh native event preempts backoff while preserving the failed session scope', async () => {
  const f = fixture()
  f.context.readRuntime = async () => ({ workingSessionIds: [], unavailableSessionIds: ['B'] })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'B' })
  await f.flush()
  expect([...f.timers.values()][0].delay).toBeGreaterThan(0)
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'C' })
  expect([...f.timers.values()][0].delay).toBe(0)
  f.context.readRuntime = async () => ({ workingSessionIds: [] })
  await f.flush()
  expect(f.calls.scopes).toEqual([['B'], ['B', 'C']])
  expect(f.timers.size).toBe(0)
})

test('explicit full hydration queued during a targeted read runs afterwards with no lost scope', async () => {
  const f = fixture(), pending = deferred<{ workingSessionIds: string[] }>()
  f.context.readRuntime = () => pending.promise
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'A' })
  await f.flush()
  f.actions.scheduleSessionRuntimeAudit()
  f.actions.scheduleSessionRuntimeAudit({ sessionId: 'B' })
  pending.resolve({ workingSessionIds: [] })
  for (let index = 0; index < 12; index++) await Promise.resolve()
  f.context.readRuntime = async () => ({ workingSessionIds: [] })
  await f.flush()
  expect(f.calls.scopes).toEqual([['A'], undefined])
  expect(f.timers.size).toBe(0)
})

test('idle evidence with an unresolved response retries that exact owner without inferring completion', async () => {
  const f = fixture(), id = 'outcome-pending'
  f.context.streams[id] = live()
  f.context.reconcileNativeSessionRuntime = row => {
    if (row.sessionId === id) (f.context.streams[id] as any).runtimeEvidence = { status: 'idle', activeFlags: [], outcomePending: true }
  }
  f.context.readRuntime = async () => ({ workingSessionIds: [], snapshots: [{ sessionId: id, status: 'idle' }] })
  f.actions.scheduleSessionRuntimeAudit({ sessionId: id })
  while (f.timers.size) await f.flush()
  expect(f.calls.scopes).toEqual(Array.from({ length: 6 }, () => [id]))
  expect(f.context.streams[id].running).toBe(true)
  expect(f.context.streams[id].activeTurnId).toBe('turn-one')
  expect(f.calls.catalog).toBe(0)
})

test('unscoped audits inspect locally running sessions omitted from active host bindings and settle on explicit terminal snapshots', async () => {
  const f = fixture(), id = 'device:remote-host:retired-session'
  f.context.streams[id] = live('turn-3')
  f.actions.setSessionRunning(id, true)
  f.context.reconcileNativeSessionRuntime = row => {
    if (row.sessionId === id && row.turn?.status === 'completed') {
      f.context.runningSessions.delete(id)
      f.context.streams = { ...f.context.streams, [id]: { ...idle(), lastTerminalStatus: 'completed' } }
    }
  }
  f.context.readRuntime = async ids => ids?.includes(id)
    ? {
        workingSessionIds: [],
        snapshots: [{ sessionId: id, status: 'notLoaded', turn: { id: 'turn-4', status: 'completed', startedAt: 20, completedAt: 30 } }],
      }
    : { workingSessionIds: [] }
  await f.actions.auditSessionRuntimeState()
  expect(f.calls.scopes).toEqual([undefined, [id]])
  expect(f.context.runningSessions.has(id)).toBe(false)
  expect(f.context.streams[id]?.running).toBe(false)
  expect(f.calls.catalog).toBe(0)
})

test('catalog working-flag disagreements schedule targeted runtime inspection instead of trusting list metadata directly', async () => {
  const f = fixture(), stuckId = 'device:remote-host:stuck-chat', startedId = 'device:remote-host:started-chat'
  f.context.streams[stuckId] = live('turn-3')
  f.actions.setSessionRunning(stuckId, true)
  f.actions.syncSidebarWorkingFromSessions([
    { id: stuckId, isWorking: false },
    { id: startedId, isWorking: true },
  ])
  expect(f.context.runningSessions.has(stuckId)).toBe(true)
  expect(f.timers.size).toBe(1)
  await f.flush()
  expect(f.calls.scopes).toEqual([[stuckId, startedId]])
})

test('hydrated idle remote transcripts mark stale once when online catalog recency advances past loaded turns', () => {
  const marked: string[] = []
  const node = ast.statements.find(value => isFunctionDeclaration(value) && value.name?.text === 'reconcileHydratedRemoteHistoryFreshness')
  if (!node) throw Error('Missing function: reconcileHydratedRemoteHistoryFreshness')
  const code = transpileModule(source.slice(node.pos, node.end), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText
  const streams: Record<string, any> = {
    'device:remote-host:stale-chat': {
      history: [{ role: 'user', uuid: 'u1' }],
      running: false,
      provisional: false,
      historyLoading: false,
      turnStartedAtMs: { t1: 1_000 },
      turnFinishedAtMs: { t1: 2_000 },
    },
    'device:remote-host:fresh-chat': {
      history: [{ role: 'user', uuid: 'u2' }],
      running: false,
      provisional: false,
      historyLoading: false,
      turnStartedAtMs: { t2: 9_000 },
      turnFinishedAtMs: { t2: 9_960 },
    },
  }
  let hostStatus = 'reconnecting'
  const vmContext = {
    syncedSessionCatalogUpdatedAt: new Map<string, number>(),
    chatStreamStore: { getState: () => ({ sessions: streams }) },
    cachedDevices: () => ({ hosts: [{ id: 'remote-host', status: hostStatus }] }),
    parseDeviceIdentity: (id: string) => id.startsWith('device:remote-host:')
      ? { hostId: 'remote-host', value: id.slice('device:remote-host:'.length) }
      : null,
    markSessionHistoryStale: (id: string) => { marked.push(id) },
  }
  const reconcile = runInNewContext(`${code}; reconcileHydratedRemoteHistoryFreshness`, vmContext) as (rows: any[]) => void
  const list = [
    { id: 'device:remote-host:stale-chat', updatedAt: 10_000, hostStatus: 'online' },
    { id: 'device:remote-host:fresh-chat', updatedAt: 10_000, hostStatus: 'online' },
  ]
  reconcile(list)
  expect(marked).toEqual([])
  hostStatus = 'online'
  reconcile(list)
  expect(marked).toEqual(['device:remote-host:stale-chat'])
  reconcile(list)
  expect(marked).toEqual(['device:remote-host:stale-chat'])
})

