import type { ComposerTextControl } from './contenteditable-control'
import type { ComposerDocumentSnapshot } from './document-model'
import { extractPolishPayload, polishErrorMessageKey, reconstructPolishedDocument } from './draft-polish-core'
import { draftPolishText } from './draft-polish-copy'
import styles from './draft-polish.module.css'

export interface DraftPolishResponse {
  ok: boolean
  text?: string
  errorCode?: string
  source?: string
  modelId?: string
}

export interface DraftPolishDeps {
  button: HTMLButtonElement
  input: HTMLElement
  statusStack: HTMLElement | null
  control: () => ComposerTextControl | null
  sessionId: () => string | null
  attachments: () => string[]
  isBlocked?: () => boolean
  polish: (request: {
    sessionId?: string
    text: string
    tokens?: Array<{ placeholder: string; label: string }>
    attachments?: string[]
    operationId: string
  }) => Promise<DraftPolishResponse>
  cancel: (operationId?: string) => Promise<unknown>
  afterApply?: () => void
  notify?: (message: string, tone: 'info' | 'error') => void
  text?: (key: string) => string
  icons?: {
    sparkle: string
    undo: string
  }
}

export interface DraftPolishController {
  sync(): void
  trigger(): Promise<void>
  restore(): boolean
  cancel(): void
  dismissUndo(): void
  dispose(): void
  state(): { polishing: boolean; canUndo: boolean }
}

interface ActiveRequest {
  operationId: string
  sessionKey: string
  revision: number
  historyGeneration: number | undefined
}

interface UndoEntry {
  sessionKey: string
  beforeSnapshot: ComposerDocumentSnapshot
}

const WELCOME_SESSION_KEY = '__welcome__'

function sessionKeyOf(sessionId: string | null): string {
  const trimmed = (sessionId || '').trim()
  return trimmed || WELCOME_SESSION_KEY
}

let requestSeq = 0
function nextOperationId(): string {
  requestSeq += 1
  return `req-${Date.now()}-${requestSeq}`
}

export function mountDraftPolish(deps: DraftPolishDeps): DraftPolishController {
  const { button, input, statusStack } = deps
  const doc = button.ownerDocument
  const win = doc.defaultView
  const resolveText = (key: string): string => deps.text
    ? deps.text(key)
    : draftPolishText(key, (win as { currentLang?: string } | null)?.currentLang)
  let active: ActiveRequest | null = null
  let undoEntry: UndoEntry | null = null
  let applyingInternal = false
  let disposed = false

  // Status/undo bar lives inside #composer-status-stack so it shares the
  // composer's existing single-frame rail aesthetics.
  let barEl: HTMLElement | null = null
  let barLabelEl: HTMLElement | null = null
  let undoBtnEl: HTMLButtonElement | null = null
  let dismissBtnEl: HTMLButtonElement | null = null

  const ensureBar = (): HTMLElement | null => {
    if (!statusStack) return null
    if (barEl && barEl.parentElement === statusStack) return barEl
    const row = doc.createElement('div')
    row.id = 'draft-polish-bar'
    row.className = `composer-status-row ${styles.bar}`
    row.setAttribute('role', 'status')
    row.setAttribute('aria-live', 'polite')
    row.hidden = true

    const main = doc.createElement('span')
    main.className = styles['bar-main']

    const icon = doc.createElement('span')
    icon.className = styles['bar-icon']
    icon.setAttribute('aria-hidden', 'true')
    if (deps.icons?.sparkle) icon.innerHTML = deps.icons.sparkle

    const label = doc.createElement('span')
    label.className = styles['bar-label']
    main.append(icon, label)

    const actions = doc.createElement('span')
    actions.className = styles['bar-actions']

    const undoBtn = doc.createElement('button')
    undoBtn.type = 'button'
    undoBtn.id = 'draft-polish-undo'
    undoBtn.className = styles['undo-btn']
    if (deps.icons?.undo) {
      const undoIcon = doc.createElement('span')
      undoIcon.setAttribute('aria-hidden', 'true')
      undoIcon.style.display = 'inline-flex'
      undoIcon.innerHTML = deps.icons.undo
      undoBtn.append(undoIcon)
    }
    const undoText = doc.createElement('span')
    undoText.dataset.draftPolishUndoLabel = '1'
    undoText.textContent = resolveText('draft_polish_undo')
    undoBtn.append(undoText)
    undoBtn.addEventListener('click', () => { restore() })

    const dismissBtn = doc.createElement('button')
    dismissBtn.type = 'button'
    dismissBtn.id = 'draft-polish-dismiss'
    dismissBtn.className = styles['dismiss-btn']
    dismissBtn.setAttribute('aria-label', resolveText('draft_polish_dismiss'))
    dismissBtn.textContent = '×'
    dismissBtn.addEventListener('click', () => { dismissUndo() })

    actions.append(undoBtn, dismissBtn)
    row.append(main, actions)
    statusStack.append(row)

    barEl = row
    barLabelEl = label
    undoBtnEl = undoBtn
    dismissBtnEl = dismissBtn
    return row
  }

  const hasDraftProse = (): boolean => {
    const control = deps.control()
    if (!control) return false
    const snapshot = control.snapshotDocument()
    return extractPolishPayload(snapshot).hasProse
  }

  const syncBar = () => {
    const visible = Boolean(undoEntry && undoEntry.sessionKey === sessionKeyOf(deps.sessionId()))
    if (!visible) {
      if (barEl) barEl.hidden = true
      return
    }
    const bar = ensureBar()
    if (!bar) return
    if (barLabelEl) barLabelEl.textContent = resolveText('draft_polish_done')
    const labelSpan = undoBtnEl?.querySelector<HTMLElement>('[data-draft-polish-undo-label]')
    if (labelSpan) labelSpan.textContent = resolveText('draft_polish_undo')
    if (dismissBtnEl) dismissBtnEl.setAttribute('aria-label', resolveText('draft_polish_dismiss'))
    bar.hidden = false
  }

  const syncButton = () => {
    const polishing = Boolean(active)
    const blocked = deps.isBlocked?.() === true
    const hasProse = polishing ? true : hasDraftProse()
    button.dataset.polishState = polishing ? 'polishing' : 'idle'
    button.setAttribute('aria-busy', polishing ? 'true' : 'false')
    button.setAttribute('aria-disabled', (!polishing && (!hasProse || blocked)) ? 'true' : 'false')
    const label = resolveText(polishing ? 'draft_polish_cancel' : 'draft_polish_action')
    button.setAttribute('aria-label', label)
    button.setAttribute('title', label)
  }

  const sync = () => {
    if (disposed) return
    syncButton()
    syncBar()
  }

  const cancelInFlight = () => {
    if (!active) return
    const operationId = active.operationId
    active = null
    syncButton()
    void Promise.resolve(deps.cancel(operationId)).catch(() => {})
  }

  const dismissUndo = () => {
    undoEntry = null
    syncBar()
  }

  const restore = (): boolean => {
    if (disposed || !undoEntry) return false
    const key = sessionKeyOf(deps.sessionId())
    if (undoEntry.sessionKey !== key) {
      undoEntry = null
      syncBar()
      return false
    }
    const control = deps.control()
    if (!control) return false
    const snapshot = undoEntry.beforeSnapshot
    if (active) cancelInFlight()
    applyingInternal = true
    let restored = false
    try {
      restored = control.applyDocumentSnapshot
        ? control.applyDocumentSnapshot(snapshot)
        : control.restoreDocument(snapshot)
    } finally {
      applyingInternal = false
    }
    if (!restored) return false
    undoEntry = null
    deps.afterApply?.()
    sync()
    input.focus?.()
    return true
  }

  const trigger = async (): Promise<void> => {
    if (disposed) return
    if (active) {
      cancelInFlight()
      return
    }
    if (deps.isBlocked?.() === true) {
      deps.notify?.(resolveText('draft_polish_busy'), 'info')
      return
    }
    const control = deps.control()
    if (!control) return
    const beforeSnapshot = control.snapshotDocument()
    const payload = extractPolishPayload(beforeSnapshot)
    if (!payload.hasProse) {
      deps.notify?.(resolveText('draft_polish_empty'), 'info')
      return
    }

    const sessionId = deps.sessionId()
    const captured: ActiveRequest = {
      operationId: nextOperationId(),
      sessionKey: sessionKeyOf(sessionId),
      revision: control.revision,
      historyGeneration: control.historyGeneration,
    }
    active = captured
    syncButton()

    let response: DraftPolishResponse
    try {
      response = await deps.polish({
        sessionId: sessionId || undefined,
        text: payload.text,
        tokens: payload.tokenHints,
        attachments: deps.attachments(),
        operationId: captured.operationId,
      })
    } catch {
      response = { ok: false, errorCode: 'failed' }
    }

    // Stale-result guard: bail silently if cancelled, superseded, edited, sent, or switched.
    if (disposed || active !== captured) return
    const liveControl = deps.control()
    if (
      !liveControl
      || sessionKeyOf(deps.sessionId()) !== captured.sessionKey
      || liveControl.revision !== captured.revision
      || liveControl.historyGeneration !== captured.historyGeneration
    ) {
      active = null
      syncButton()
      return
    }

    active = null
    if (!response || response.ok !== true || typeof response.text !== 'string') {
      const code = response?.errorCode || 'failed'
      if (code !== 'cancelled') {
        deps.notify?.(resolveText(polishErrorMessageKey(code)), 'error')
      }
      syncButton()
      return
    }

    const reconstructed = reconstructPolishedDocument(payload, response.text)
    if (!reconstructed.ok) {
      const tone = reconstructed.errorCode === 'no_change' ? 'info' : 'error'
      deps.notify?.(resolveText(polishErrorMessageKey(reconstructed.errorCode)), tone)
      syncButton()
      return
    }

    applyingInternal = true
    let applied = false
    try {
      applied = liveControl.applyDocumentSnapshot
        ? liveControl.applyDocumentSnapshot(reconstructed.snapshot)
        : liveControl.restoreDocument(reconstructed.snapshot)
    } finally {
      applyingInternal = false
    }
    if (!applied) {
      deps.notify?.(resolveText('draft_polish_failed'), 'error')
      syncButton()
      return
    }

    undoEntry = {
      sessionKey: captured.sessionKey,
      beforeSnapshot,
    }
    deps.afterApply?.()
    sync()
  }

  const onButtonClick = (event: MouseEvent) => {
    event.preventDefault()
    void trigger()
  }

  const onInput = () => {
    if (disposed) return
    if (!applyingInternal && active) {
      cancelInFlight()
    }
    syncButton()
  }

  const onSessionChange = () => {
    if (disposed) return
    if (active) cancelInFlight()
    if (undoEntry) undoEntry = null
    sync()
  }

  button.addEventListener('click', onButtonClick)
  input.addEventListener('input', onInput)
  win?.addEventListener('klaus:session-change', onSessionChange)
  win?.addEventListener('klaus:lang-change', sync)
  const revisionObserver = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
      if (disposed || applyingInternal) return
      if (active) cancelInFlight()
      syncButton()
    })
    : null
  revisionObserver?.observe(input, { attributes: true, attributeFilter: ['data-klaus-document-revision', 'contenteditable', 'disabled'] })
  sync()

  return {
    sync,
    trigger,
    restore,
    cancel: cancelInFlight,
    dismissUndo,
    state: () => ({ polishing: Boolean(active), canUndo: Boolean(undoEntry && undoEntry.sessionKey === sessionKeyOf(deps.sessionId())) }),
    dispose() {
      if (disposed) return
      disposed = true
      if (active) cancelInFlight()
      button.removeEventListener('click', onButtonClick)
      input.removeEventListener('input', onInput)
      win?.removeEventListener('klaus:session-change', onSessionChange)
      win?.removeEventListener('klaus:lang-change', sync)
      revisionObserver?.disconnect()
      barEl?.remove()
      barEl = null
      barLabelEl = null
      undoBtnEl = null
      dismissBtnEl = null
      undoEntry = null
    },
  }
}
