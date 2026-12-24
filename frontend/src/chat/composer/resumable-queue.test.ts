import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createSourceFile, forEachChild, isFunctionDeclaration, ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { Window } from 'happy-dom'
import { applyComposerSubmitState, composerSubmitState } from './submit-state'
import { isUnconfirmedQueueRow, summarizeResumableQueue } from './resumable-queue'
import { followUpQueueExtEn, followUpQueueExtZh, registerFollowUpQueueMessages } from '../../i18n/follow-up-queue-messages'
import { I18N } from '../../i18n/messages'
import { createSidePaneComposerFixture } from '../test-support/side-pane-composer-fixture'

let engineFollowUpRows: typeof import('../engine-follow-up-queue').engineFollowUpRows
let hadWindow = false
let prevWindow: unknown

beforeAll(async () => {
  hadWindow = 'window' in globalThis
  prevWindow = (globalThis as any).window
  if (!hadWindow) {
    ;(globalThis as any).window = {
      currentLang: 'en',
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
    }
  }
  ;({ engineFollowUpRows } = await import('../engine-follow-up-queue'))
})

afterAll(() => {
  if (!hadWindow) delete (globalThis as any).window
  else (globalThis as any).window = prevWindow
})

const chatSource = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')

function extractChatFunctions(names: readonly string[]): string {
  const ast = createSourceFile('chat.ts', chatSource, ScriptTarget.ESNext, true)
  const wanted = new Set(names)
  const chunks: string[] = []
  function visit(node: any) {
    if (isFunctionDeclaration(node) && node.name?.text && wanted.has(node.name.text)) {
      chunks.push(node.getText(ast))
    }
    forEachChild(node, visit)
  }
  visit(ast)
  return chunks.join('\n')
}

function createMainComposerHarness() {
  const dom = new Window({ url: 'https://example.invalid/' })
  const document = dom.document
  const btnSend = document.createElement('button') as unknown as HTMLButtonElement
  btnSend.id = 'send'
  const inputEl = document.createElement('div') as unknown as HTMLTextAreaElement & { value: string }
  inputEl.value = ''
  document.body.append(btnSend as any, inputEl as any)

  const calls = {
    resumeClientQueue: [] as Array<{ sessionId: string; dispatch: boolean }>,
    deliverQueuedFollowUp: [] as Array<{ sessionId: string; rowId: string }>,
    continueCalls: [] as string[],
    sendCalls: [] as any[],
    stopCalls: [] as string[],
  }
  const clientQueueBySession = new Map<string, any>()
  const engineQueueBySession = new Map<string, any>()
  const runningSessions = new Set<string>()
  const stoppingSessions = new Set<string>()
  const continuingSessions = new Set<string>()
  const clientQueueMutationsInFlight = new Set<string>()
  const archivedSessions = new Set<string>()

  const extracted = extractChatFunctions([
    'clientQueueFor',
    'clientQueueSnapshotFor',
    'clientQueueMutationKey',
    'clientQueueMutationPending',
    'sessionResumableQueueSummary',
    'sessionQueueResuming',
    'resumeIdleSessionQueue',
  ])

  const updateSendStart = chatSource.indexOf('function updateSendBtn()')
  const updateSendEnd = chatSource.indexOf('\n// ==================== Input events ====================', updateSendStart)
  const keydownAnchor = chatSource.indexOf("if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {", updateSendEnd)
  const keydownEnd = chatSource.indexOf('  }\n})', keydownAnchor) + '  }'.length
  const clickAnchor = chatSource.indexOf("btnSend.addEventListener('click', () => {", keydownEnd)
  const clickEnd = chatSource.indexOf('\n})', clickAnchor) + '\n})'.length

  const harnessCode = transpileModule(`
${extracted}
${chatSource.slice(updateSendStart, updateSendEnd)}
function handleEnterKey(e) {
  ${chatSource.slice(keydownAnchor, keydownEnd)}
}
${chatSource.slice(clickAnchor, clickEnd)};
({
  updateSendBtn,
  handleEnterKey,
  sessionResumableQueueSummary,
  sessionQueueResuming,
  resumeIdleSessionQueue,
});
`, {
    compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS },
  }).outputText

  const state = {
    busy: false,
    continueOffered: false,
    pendingFiles: [] as any[],
    pendingSendAfterUpload: null as any,
    currentSessionId: 'session-main' as string | null,
  }

  const win: any = {
    get currentSessionId() { return state.currentSessionId },
    set currentSessionId(v: string | null) { state.currentSessionId = v },
    isSessionRunning: (id: string) => runningSessions.has(id),
  }

  const context: any = {
    window: win,
    document,
    btnSend,
    inputEl,
    composerSubmitState,
    applyComposerSubmitState,
    summarizeResumableQueue,
    engineFollowUpRows,
    clientQueueBySession,
    engineQueueBySession,
    runningSessions,
    stoppingSessions,
    continuingSessions,
    clientQueueMutationsInFlight,
    sidePaneRuntimes: new Map(),
    voiceChatUi: undefined,
    maximizedComposer: undefined,
    composerPredictions: undefined,
    creatingGoalSessions: new Set<string | null>(),
    composerContinueSessionId: null as string | null,
    composerContinueOffered: false,
    followUpQueueMode: 'queue',
    get busy() { return state.busy },
    set busy(v: boolean) { state.busy = v },
    get pendingFiles() { return state.pendingFiles },
    set pendingFiles(v: any[]) { state.pendingFiles = v },
    get pendingSendAfterUpload() { return state.pendingSendAfterUpload },
    hasComposerText: () => Boolean(inputEl.value.trim()),
    hasUploadInFlight: () => false,
    currentPendingComposerSubmission: () => null,
    composerContinueMode: () => !state.busy && !inputEl.value.trim() && state.pendingFiles.length === 0 && state.continueOffered,
    stopEscArmed: () => false,
    getSessionStream: () => ({ running: state.busy }),
    findKnownSession: (id: string | null) => id ? { id, archived: archivedSessions.has(id) } : null,
    hiddenLocallySentSteers: () => undefined,
    syncGoalContinueAffordance: undefined,
    updateFriendComposeControls: () => {},
    composerReferenceEntries: () => [],
    friendComposeContext: { intent: 'request' },
    friendSendInFlight: false,
    hasFriendQuoteInstruction: () => false,
    tt: (key: string) => key,
    resumeClientQueue: (sessionId: string, dispatch = true) => {
      calls.resumeClientQueue.push({ sessionId, dispatch })
      return Promise.resolve({ ok: true })
    },
    deliverQueuedFollowUp: (sessionId: string, row: { id: string }) => {
      calls.deliverQueuedFollowUp.push({ sessionId, rowId: row.id })
      return Promise.resolve()
    },
    requestTurnContinue: (sessionId: string) => { calls.continueCalls.push(sessionId) },
    requestTurnStop: (sessionId: string) => { calls.stopCalls.push(sessionId) },
    send: (opts?: any) => { calls.sendCalls.push(opts ?? {}) },
  }

  const api = runInNewContext(harnessCode, context)
  return {
    api,
    btnSend,
    inputEl,
    state,
    calls,
    clientQueueBySession,
    engineQueueBySession,
    runningSessions,
    stoppingSessions,
    continuingSessions,
    clientQueueMutationsInFlight,
    archivedSessions,
  }
}

describe('resumable queue summary & composer submit state', () => {
  test('registers bilingual tooltip copy in i18n-ext without touching base dictionaries', () => {
    registerFollowUpQueueMessages()
    expect(followUpQueueExtEn.submit_tooltip_resume_queue).toBe('Resume queued messages')
    expect(followUpQueueExtEn.submit_tooltip_resuming_queue).toBe('Resuming queued messages…')
    expect(followUpQueueExtZh.submit_tooltip_resume_queue).toBe('恢复排队任务')
    expect(followUpQueueExtZh.submit_tooltip_resuming_queue).toBe('正在恢复排队任务…')
    expect((I18N.en as Record<string, string>).submit_tooltip_resume_queue).toBe(followUpQueueExtEn.submit_tooltip_resume_queue)
    expect((I18N.zh as Record<string, string>).submit_tooltip_resume_queue).toBe(followUpQueueExtZh.submit_tooltip_resume_queue)
  })

  test('counts engine pending rows and non-unconfirmed client rows while excluding unconfirmed/running/archived states', () => {
    expect(isUnconfirmedQueueRow({ id: 'a', pausedReason: null, dispatching: false, unconfirmed: true })).toBe(true)
    expect(isUnconfirmedQueueRow({ id: 'b', pausedReason: null, dispatching: false, item: { followUpState: 'unconfirmed' } })).toBe(true)
    expect(isUnconfirmedQueueRow({ id: 'c', pausedReason: null, dispatching: false })).toBe(false)

    // Interrupted client queue with 2 paused rows.
    expect(summarizeResumableQueue({
      running: false,
      enginePendingCount: 0,
      clientSnapshot: {
        interrupted: true,
        rows: [
          { id: 'r1', pausedReason: null, dispatching: false },
          { id: 'r2', pausedReason: null, dispatching: false },
        ],
      },
    })).toEqual({ count: 2, canResumeQueue: true, firstFailedRowId: null })

    // Bot readOnly wakeup row sitting in the engine pending queue while idle.
    expect(summarizeResumableQueue({
      running: false,
      enginePendingCount: 1,
      clientSnapshot: null,
    })).toEqual({ count: 1, canResumeQueue: true, firstFailedRowId: null })

    // Only unconfirmed rows -> never counted as auto-resumable.
    expect(summarizeResumableQueue({
      running: false,
      enginePendingCount: 0,
      clientSnapshot: {
        interrupted: false,
        rows: [
          { id: 'u1', pausedReason: 'Delivery unconfirmed', dispatching: false, unconfirmed: true },
          { id: 'u2', pausedReason: null, dispatching: false, item: { followUpState: 'unconfirmed' } },
        ],
      },
    })).toEqual({ count: 0, canResumeQueue: false, firstFailedRowId: null })

    // Delivery-failed non-unconfirmed client row -> falls back to delivering the head row.
    expect(summarizeResumableQueue({
      running: false,
      enginePendingCount: 0,
      clientSnapshot: {
        interrupted: false,
        rows: [
          { id: 'u1', pausedReason: 'Delivery unconfirmed', dispatching: false, unconfirmed: true },
          { id: 'f1', pausedReason: 'Rate limited', dispatching: false },
        ],
      },
    })).toEqual({ count: 1, canResumeQueue: false, firstFailedRowId: 'f1' })

    // Running or archived -> 0.
    expect(summarizeResumableQueue({
      running: true,
      enginePendingCount: 2,
      clientSnapshot: { interrupted: true, rows: [{ id: 'r1', pausedReason: null, dispatching: false }] },
    })).toEqual({ count: 0, canResumeQueue: false, firstFailedRowId: null })

    expect(summarizeResumableQueue({
      running: false,
      archived: true,
      enginePendingCount: 1,
      clientSnapshot: { interrupted: true, rows: [{ id: 'r1', pausedReason: null, dispatching: false }] },
    })).toEqual({ count: 0, canResumeQueue: false, firstFailedRowId: null })
  })

  test('activates composer primary button in resume-queue mode and preserves continue/send/busy semantics', () => {
    const base = {
      ownerReady: true,
      running: false,
      stopping: false,
      hasContent: false,
      uploading: false,
      waitingForUpload: false,
      continueOffered: false,
      continuing: false,
      followUpMode: 'queue',
    }

    // Idle + empty + paused queue -> active resume-queue state.
    const idlePaused = composerSubmitState({ ...base, resumableQueueCount: 2 })
    expect(idlePaused.resumingQueue).toBe(true)
    expect(idlePaused.continuing).toBe(false)
    expect(idlePaused.disabled).toBe(false)
    expect(idlePaused.label).toBe('submit_tooltip_resume_queue')

    // Interrupted turn + paused queue -> resume-queue takes precedence over plain continue.
    const interruptedWithQueue = composerSubmitState({ ...base, continueOffered: true, resumableQueueCount: 1 })
    expect(interruptedWithQueue.resumingQueue).toBe(true)
    expect(interruptedWithQueue.continuing).toBe(false)
    expect(interruptedWithQueue.disabled).toBe(false)
    expect(interruptedWithQueue.label).toBe('submit_tooltip_resume_queue')

    // Resume mutation in flight -> disabled spinner state.
    const resumingInFlight = composerSubmitState({ ...base, resumableQueueCount: 1, resumingQueue: true })
    expect(resumingInFlight.resumingQueue).toBe(true)
    expect(resumingInFlight.resumingQueuePending).toBe(true)
    expect(resumingInFlight.disabled).toBe(true)
    expect(resumingInFlight.label).toBe('submit_tooltip_resuming_queue')

    // Interrupted turn with NO paused queue -> keeps plain continue behavior.
    const plainContinue = composerSubmitState({ ...base, continueOffered: true, resumableQueueCount: 0 })
    expect(plainContinue.resumingQueue).toBe(false)
    expect(plainContinue.continuing).toBe(true)
    expect(plainContinue.disabled).toBe(false)
    expect(plainContinue.label).toBe('submit_tooltip_continue')

    // Idle + typed content + paused queue -> normal Send button.
    const typedWithQueue = composerSubmitState({ ...base, hasContent: true, resumableQueueCount: 2 })
    expect(typedWithQueue.resumingQueue).toBe(false)
    expect(typedWithQueue.disabled).toBe(false)
    expect(typedWithQueue.label).toBe('submit_tooltip_send')

    // Idle + empty + no queue -> stays disabled.
    const idleEmpty = composerSubmitState({ ...base, resumableQueueCount: 0 })
    expect(idleEmpty.resumingQueue).toBe(false)
    expect(idleEmpty.disabled).toBe(true)
    expect(idleEmpty.label).toBe('submit_tooltip_send')

    // Running -> never enters resume-queue mode.
    const runningState = composerSubmitState({ ...base, running: true, resumableQueueCount: 3 })
    expect(runningState.resumingQueue).toBe(false)
    expect(runningState.busy).toBe(true)
    expect(runningState.label).toBe('submit_tooltip_stop')

    // DOM class and tooltip application.
    const dom = new Window({ url: 'https://example.invalid/' })
    const btn = dom.document.createElement('button') as unknown as HTMLButtonElement
    applyComposerSubmitState(btn, idlePaused, key => key, { tooltip: true })
    expect(btn.disabled).toBe(false)
    expect(btn.classList.contains('resume-queue')).toBe(true)
    expect(btn.classList.contains('continue')).toBe(false)
    expect(btn.getAttribute('aria-label')).toBe('submit_tooltip_resume_queue')
    expect(btn.title).toBe('submit_tooltip_resume_queue')
  })
})

describe('main composer idle queue resume wiring', () => {
  test('activates #send and routes click & Enter to resumeClientQueue when idle empty with paused client queue', () => {
    const h = createMainComposerHarness()
    h.state.continueOffered = true
    h.clientQueueBySession.set('session-main', {
      revision: 3,
      interrupted: true,
      rows: [{ id: 'row-1', pausedReason: null, dispatching: false, item: { displayText: 'Next step' } }],
    })

    h.api.updateSendBtn()
    expect(h.btnSend.disabled).toBe(false)
    expect(h.btnSend.classList.contains('resume-queue')).toBe(true)
    expect(h.btnSend.classList.contains('continue')).toBe(false)

    h.btnSend.click()
    expect(h.calls.resumeClientQueue).toEqual([{ sessionId: 'session-main', dispatch: true }])
    expect(h.calls.continueCalls).toEqual([])
    expect(h.calls.sendCalls).toEqual([])

    let prevented = false
    h.api.handleEnterKey({ key: 'Enter', shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, preventDefault() { prevented = true } })
    expect(prevented).toBe(true)
    expect(h.calls.resumeClientQueue).toHaveLength(2)
    expect(h.calls.continueCalls).toEqual([])
  })

  test('activates #send for Bot readOnly wakeup item in engine queue and resumes via Enter and click', () => {
    const h = createMainComposerHarness()
    h.engineQueueBySession.set('session-main', {
      status: 'authoritative',
      items: [{
        state: 'pending',
        mutable: false,
        message: {
          uuid: 'bot-wakeup-1',
          value: '任务「构建检查」已完成本轮处理',
          displayMetadata: { botWorkerWakeup: true },
        },
      }],
    })

    h.api.updateSendBtn()
    expect(h.btnSend.disabled).toBe(false)
    expect(h.btnSend.classList.contains('resume-queue')).toBe(true)

    h.api.handleEnterKey({ key: 'Enter', shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, preventDefault() {} })
    expect(h.calls.resumeClientQueue).toEqual([{ sessionId: 'session-main', dispatch: true }])
  })

  test('keeps #send disabled for unconfirmed-only rows and routes non-empty input to normal send', () => {
    const h = createMainComposerHarness()
    h.clientQueueBySession.set('session-main', {
      revision: 1,
      interrupted: false,
      rows: [{ id: 'row-u', pausedReason: 'Unconfirmed', dispatching: false, unconfirmed: true, item: { followUpState: 'unconfirmed' } }],
    })

    h.api.updateSendBtn()
    expect(h.btnSend.disabled).toBe(true)
    expect(h.btnSend.classList.contains('resume-queue')).toBe(false)

    h.clientQueueBySession.set('session-main', {
      revision: 2,
      interrupted: true,
      rows: [{ id: 'row-1', pausedReason: null, dispatching: false, item: { displayText: 'Queued' } }],
    })
    h.inputEl.value = 'Fresh message'
    h.api.updateSendBtn()
    expect(h.btnSend.disabled).toBe(false)
    expect(h.btnSend.classList.contains('resume-queue')).toBe(false)
    expect(h.btnSend.getAttribute('aria-label')).toBe('submit_tooltip_send')

    h.btnSend.click()
    expect(h.calls.sendCalls).toHaveLength(1)
    expect(h.calls.resumeClientQueue).toEqual([])
  })

  test('falls back to deliverQueuedFollowUp when only a delivery-failed non-unconfirmed client row exists', () => {
    const h = createMainComposerHarness()
    h.clientQueueBySession.set('session-main', {
      revision: 4,
      interrupted: false,
      rows: [{ id: 'row-failed', pausedReason: 'Temporary failure', dispatching: false, item: { displayText: 'Retry me' } }],
    })

    h.api.updateSendBtn()
    expect(h.btnSend.disabled).toBe(false)
    expect(h.btnSend.classList.contains('resume-queue')).toBe(true)

    h.btnSend.click()
    expect(h.calls.deliverQueuedFollowUp).toEqual([{ sessionId: 'session-main', rowId: 'row-failed' }])
    expect(h.calls.resumeClientQueue).toEqual([])
  })
})

describe('side composer idle queue resume wiring', () => {
  test('activates side send button and routes click & Enter to resumeIdleSessionQueue instead of plain continue', async () => {
    const fixture = createSidePaneComposerFixture()
    try {
      const resumed: string[] = []
      fixture.context.sessionResumableQueueSummary = (id: string | null) =>
        id === 'side-1' ? { count: 1, canResumeQueue: true, firstFailedRowId: null } : { count: 0, canResumeQueue: false, firstFailedRowId: null }
      fixture.context.resumeIdleSessionQueue = (id: string | null) => {
        if (id !== 'side-1') return false
        resumed.push(id)
        return true
      }

      const runtime = fixture.vmApi.sidePaneRuntimes.get('left')
      const messages = fixture.document.getElementById('left-side-messages')!
      runtime.bindViewport(messages)
      runtime.setSession('side-1')
      runtime.setVisible(true)
      runtime.root.hidden = false
      runtime.refresh()

      const sendBtn = fixture.button('left') as HTMLButtonElement
      const input = fixture.input('left') as HTMLElement
      expect(sendBtn.disabled).toBe(false)
      expect(sendBtn.classList.contains('resume-queue')).toBe(true)
      expect(sendBtn.getAttribute('aria-label')).toBe('submit_tooltip_resume_queue')

      sendBtn.click()
      expect(resumed).toEqual(['side-1'])
      expect(fixture.calls.submissions).toEqual([])

      const enter = new fixture.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      input.dispatchEvent(enter)
      expect(resumed).toEqual(['side-1', 'side-1'])
      expect(fixture.calls.submissions).toEqual([])
    } finally {
      await fixture.destroy()
    }
  })
})
