export type RewindScopeChoice = 'conversation' | 'both'

export interface RewindPreviewSnapshot {
  canRewind: boolean
  files: string[]
  droppedTurns: number
  error?: string
}

export interface RewindPreviewFetchResult {
  preview: RewindPreviewSnapshot | null
  error?: string
}

export interface RewindDialogSession {
  setPreview(preview: RewindPreviewSnapshot | null): void
  setSubmitting(): void
  close(): void
  isClosed(): boolean
  isSubmitting(): boolean
  readonly decision: Promise<RewindScopeChoice | null>
}

const ESC_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

const esc = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ESC_MAP[ch] ?? ch)

function tr(key: string, fallback: string, vars?: Record<string, string | number>): string {
  const win = typeof window !== 'undefined' ? (window as any) : undefined
  const raw = typeof win?.tt === 'function' ? win.tt(key) : key
  let text = typeof raw === 'string' && raw !== key ? raw : fallback
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}

export function normalizeRewindPreview(raw: unknown): RewindPreviewSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.canRewind !== 'boolean' || !Array.isArray(rec.files)) return null
  const files = rec.files
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim())
  const droppedTurns =
    typeof rec.droppedTurns === 'number' && Number.isFinite(rec.droppedTurns)
      ? rec.droppedTurns
      : 0
  return {
    canRewind: rec.canRewind,
    files,
    droppedTurns,
    ...(typeof rec.error === 'string' && rec.error ? { error: rec.error } : {}),
  }
}

export async function fetchRewindPreviewResult(
  api: any,
  sessionId: string,
  messageUuid: string,
  turnId?: string,
): Promise<RewindPreviewFetchResult> {
  const fn = api?.chat?.rewindPreview
  if (typeof fn !== 'function') return { preview: null }
  try {
    const raw = turnId
      ? await fn(sessionId, messageUuid, turnId)
      : await fn(sessionId, messageUuid)
    return { preview: normalizeRewindPreview(raw) }
  } catch (err: any) {
    return { preview: null, error: String(err?.message || err || '') }
  }
}

export async function fetchRewindPreview(
  api: any,
  sessionId: string,
  messageUuid: string,
  turnId?: string,
): Promise<RewindPreviewSnapshot | null> {
  const res = await fetchRewindPreviewResult(api, sessionId, messageUuid, turnId)
  return res.preview
}

function ensureDialogRoot(doc: Document): HTMLElement {
  let root = doc.getElementById('klaus-dialog-root')
  if (!root) {
    root = doc.createElement('div')
    root.id = 'klaus-dialog-root'
    doc.body.appendChild(root)
  }
  return root
}

const MAX_VISIBLE_FILES = 6

export function renderRewindPreviewBodyHtml(
  preview: RewindPreviewSnapshot | null | 'loading',
  initialScope: RewindScopeChoice = 'conversation',
): string {
  if (preview === 'loading') {
    const checkingLabel = tr('rewind_dialog_checking_files', 'Checking workspace file snapshots…')
    return `
      <div class="rewind-loading-note" role="status" aria-live="polite">
        <span class="klaus-dialog-spinner rewind-inline-spinner" aria-hidden="true"></span>
        <span>${esc(checkingLabel)}</span>
      </div>
    `
  }

  if (!preview) {
    const unavailableText = tr(
      'rewind_dialog_preview_unavailable',
      'Could not check workspace file snapshots right now. You can still rewind the conversation without modifying files.',
    )
    return `<div class="rewind-fallback-note">${esc(unavailableText)}</div>`
  }

  const hasFileRestore = preview.canRewind && preview.files.length > 0
  const selectedScope: RewindScopeChoice = hasFileRestore ? initialScope : 'conversation'

  if (hasFileRestore) {
    const count = preview.files.length
    const groupLabel = tr('rewind_dialog_scope_group_label', 'Rewind scope')
    const convTitle = tr('rewind_dialog_scope_conversation_title', 'Conversation only')
    const convDesc = tr(
      'rewind_dialog_scope_conversation_desc',
      'Keep current workspace files on disk unchanged.',
    )
    const bothTitle = tr('rewind_dialog_scope_both_title', 'Conversation and workspace files')
    const bothDesc = tr(
      'rewind_dialog_scope_both_desc',
      'Restore {count} modified workspace file(s) to the snapshot taken before this message.',
      { count },
    )
    const filesHeading = tr(
      'rewind_dialog_files_heading',
      'Workspace files to restore ({count})',
      { count },
    )
    const visibleFiles = preview.files.slice(0, MAX_VISIBLE_FILES)
    const hiddenCount = Math.max(0, count - visibleFiles.length)
    const moreLabel = hiddenCount
      ? tr('rewind_dialog_files_more', '+{count} more file(s)', { count: hiddenCount })
      : ''

    return `
      <div class="rewind-scope-group" role="radiogroup" aria-label="${esc(groupLabel)}">
        <button type="button" class="rewind-scope-option${selectedScope === 'conversation' ? ' is-selected' : ''}" role="radio" aria-checked="${selectedScope === 'conversation' ? 'true' : 'false'}" data-rewind-scope="conversation">
          <span class="rewind-scope-radio" aria-hidden="true"><span class="rewind-scope-radio-dot"></span></span>
          <span class="rewind-scope-copy">
            <span class="rewind-scope-title">${esc(convTitle)}</span>
            <span class="rewind-scope-desc">${esc(convDesc)}</span>
          </span>
        </button>
        <button type="button" class="rewind-scope-option${selectedScope === 'both' ? ' is-selected' : ''}" role="radio" aria-checked="${selectedScope === 'both' ? 'true' : 'false'}" data-rewind-scope="both">
          <span class="rewind-scope-radio" aria-hidden="true"><span class="rewind-scope-radio-dot"></span></span>
          <span class="rewind-scope-copy">
            <span class="rewind-scope-title">${esc(bothTitle)}</span>
            <span class="rewind-scope-desc">${esc(bothDesc)}</span>
          </span>
        </button>
      </div>
      <div class="rewind-files-box">
        <div class="rewind-files-heading">${esc(filesHeading)}</div>
        <ul class="rewind-files-list">
          ${visibleFiles.map((file) => `<li class="rewind-files-item">${esc(file)}</li>`).join('')}
        </ul>
        ${moreLabel ? `<div class="rewind-files-more">${esc(moreLabel)}</div>` : ''}
      </div>
    `
  }

  const noticeText = preview.canRewind
    ? tr(
        'rewind_dialog_no_file_changes',
        'No workspace file differences were detected between now and this message snapshot. Files on disk will remain unchanged.',
      )
    : tr(
        'rewind_dialog_no_checkpoint',
        'No workspace file snapshot is available for this point. Only conversation history will be rewound; files on disk remain unchanged.',
      )
  return `<div class="rewind-fallback-note">${esc(noticeText)}</div>`
}

export function renderRewindDialogCardHtml(
  preview: RewindPreviewSnapshot | null | 'loading',
  initialScope: RewindScopeChoice = 'conversation',
): string {
  const hasFileRestore = !!preview && preview !== 'loading' && preview.canRewind && preview.files.length > 0
  const selectedScope: RewindScopeChoice = hasFileRestore ? initialScope : 'conversation'
  const title = tr('rewind_dialog_title', 'Rewind to This Message')
  const desc = tr(
    'rewind_dialog_desc',
    'This message and its attachments will return to your input box, and later messages will be removed from conversation context.',
  )
  const cancelLabel = tr('cancel', 'Cancel')
  const confirmConv = tr('rewind_dialog_confirm_conversation', 'Rewind Conversation')
  const confirmBoth = tr('rewind_dialog_confirm_both', 'Rewind & Restore Files')
  const confirmLabel = selectedScope === 'both' ? confirmBoth : confirmConv
  const stateAttr = preview === 'loading' ? 'loading-preview' : 'ready'
  const bodySection = renderRewindPreviewBodyHtml(preview, selectedScope)

  return `
    <div class="klaus-dialog-backdrop"></div>
    <div class="klaus-dialog-card rewind-dialog-card" role="dialog" aria-modal="true" aria-labelledby="rewind-dialog-title" data-rewind-state="${stateAttr}">
      <div class="klaus-dialog-title" id="rewind-dialog-title"><span>${esc(title)}</span></div>
      <div class="klaus-dialog-message rewind-dialog-lead">${esc(desc)}</div>
      <div class="rewind-dialog-body" data-rewind-body>${bodySection}</div>
      <div class="klaus-dialog-footer">
        <button class="klaus-dialog-btn klaus-dialog-cancel" type="button">${esc(cancelLabel)}</button>
        <button class="klaus-dialog-btn klaus-dialog-confirm${selectedScope === 'both' ? ' klaus-dialog-danger' : ''}" type="button" data-confirm-conv="${esc(confirmConv)}" data-confirm-both="${esc(confirmBoth)}">${esc(confirmLabel)}</button>
      </div>
    </div>
  `
}

/**
 * Whether the interactive DOM rewind dialog can open immediately on click.
 * Unit tests that intercept `window.klausDialog.confirmRewind` or run without
 * a DOM body keep using the contract hook path instead.
 */
export function canUseInteractiveRewindDialog(): boolean {
  const win = typeof window !== 'undefined' ? (window as any) : undefined
  if (typeof win?.klausDialog?.confirmRewind === 'function') return false
  const doc: Document | undefined = typeof document !== 'undefined' ? document : undefined
  return !!doc && typeof doc.createElement === 'function' && !!doc.body
}

/**
 * Open the rewind dialog immediately (in loading or ready state) and keep it
 * visible with a busy spinner while the confirmed rewind RPC executes.
 */
export function openRewindDialog(
  initialPreview: RewindPreviewSnapshot | null | 'loading' = 'loading',
): RewindDialogSession {
  const doc = document
  const root = ensureDialogRoot(doc)
  const overlay = doc.createElement('div')
  overlay.className = 'klaus-dialog-overlay'
  overlay.innerHTML = renderRewindDialogCardHtml(initialPreview, 'conversation')
  root.appendChild(overlay)
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => setTimeout(cb, 0)
  raf(() => overlay.classList.add('active'))

  const card = overlay.querySelector<HTMLElement>('.rewind-dialog-card')!
  const bodyEl = overlay.querySelector<HTMLElement>('[data-rewind-body]')!
  const confirmBtn = overlay.querySelector<HTMLButtonElement>('.klaus-dialog-confirm')!
  const cancelBtn = overlay.querySelector<HTMLButtonElement>('.klaus-dialog-cancel')!

  let hasFileRestore = !!initialPreview && initialPreview !== 'loading' && initialPreview.canRewind && initialPreview.files.length > 0
  let selectedScope: RewindScopeChoice = 'conversation'
  let phase: 'loading-preview' | 'ready' | 'submitting' | 'closed' = initialPreview === 'loading' ? 'loading-preview' : 'ready'
  let optionButtons: HTMLButtonElement[] = []
  let decided = false
  let resolveDecision!: (choice: RewindScopeChoice | null) => void

  const decision = new Promise<RewindScopeChoice | null>((resolve) => {
    resolveDecision = resolve
  })

  const settleDecision = (choice: RewindScopeChoice | null) => {
    if (decided) return
    decided = true
    resolveDecision(choice)
  }

  const applyScope = (next: RewindScopeChoice) => {
    if (!hasFileRestore || phase === 'submitting' || phase === 'closed') return
    selectedScope = next
    for (const btn of optionButtons) {
      const active = btn.dataset.rewindScope === next
      btn.classList.toggle('is-selected', active)
      btn.setAttribute('aria-checked', active ? 'true' : 'false')
    }
    confirmBtn.textContent =
      next === 'both'
        ? confirmBtn.dataset.confirmBoth || 'Rewind & Restore Files'
        : confirmBtn.dataset.confirmConv || 'Rewind Conversation'
    confirmBtn.classList.toggle('klaus-dialog-danger', next === 'both')
  }

  const bindScopeOptions = () => {
    optionButtons = Array.from(bodyEl.querySelectorAll<HTMLButtonElement>('[data-rewind-scope]'))
    for (const btn of optionButtons) {
      btn.addEventListener('click', () => {
        if (phase === 'submitting' || phase === 'closed') return
        const scope = btn.dataset.rewindScope === 'both' ? 'both' : 'conversation'
        applyScope(scope)
      })
      btn.addEventListener('keydown', (e: KeyboardEvent) => {
        if (!hasFileRestore || phase === 'submitting' || phase === 'closed') return
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          e.preventDefault()
          const next: RewindScopeChoice = selectedScope === 'conversation' ? 'both' : 'conversation'
          applyScope(next)
          const target = optionButtons.find((item) => item.dataset.rewindScope === next)
          target?.focus()
        }
      })
    }
  }

  bindScopeOptions()

  const close = () => {
    if (phase === 'closed') return
    phase = 'closed'
    overlay.style.pointerEvents = 'none'
    overlay.classList.remove('active')
    doc.removeEventListener('keydown', onKey, true)
    setTimeout(() => overlay.remove(), 160)
    settleDecision(null)
  }

  const setSubmitting = () => {
    if (phase === 'closed' || phase === 'submitting') return
    phase = 'submitting'
    card.dataset.rewindState = 'submitting'
    confirmBtn.disabled = true
    cancelBtn.disabled = true
    for (const btn of optionButtons) btn.disabled = true
    confirmBtn.classList.add('klaus-dialog-loading')
    confirmBtn.setAttribute('aria-busy', 'true')
    const rewindingLabel = tr('rewind_dialog_rewinding', 'Rewinding…')
    confirmBtn.innerHTML = `<span class="klaus-dialog-spinner" aria-hidden="true"></span><span>${esc(rewindingLabel)}</span>`
  }

  const confirm = () => {
    if (phase === 'closed' || phase === 'submitting') return
    const choice = selectedScope
    setSubmitting()
    settleDecision(choice)
  }

  const setPreview = (preview: RewindPreviewSnapshot | null) => {
    if (phase !== 'loading-preview') return
    phase = 'ready'
    hasFileRestore = !!(preview && preview.canRewind && preview.files.length > 0)
    selectedScope = 'conversation'
    card.dataset.rewindState = 'ready'
    bodyEl.innerHTML = renderRewindPreviewBodyHtml(preview, selectedScope)
    bindScopeOptions()
  }

  const onKey = (e: KeyboardEvent) => {
    if (phase === 'submitting') {
      if (e.key === 'Escape' || e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
    } else if (e.key === 'Enter') {
      const activeEl = doc.activeElement
      if (activeEl === cancelBtn) {
        e.preventDefault()
        e.stopPropagation()
        close()
        return
      }
      e.preventDefault()
      e.stopPropagation()
      confirm()
    }
  }

  doc.addEventListener('keydown', onKey, true)
  overlay.querySelector('.klaus-dialog-backdrop')?.addEventListener('click', () => {
    if (phase !== 'submitting') close()
  })
  cancelBtn.addEventListener('click', () => {
    if (phase !== 'submitting') close()
  })
  confirmBtn.addEventListener('click', confirm)

  setTimeout(() => {
    if (phase !== 'closed') confirmBtn.focus()
  }, 0)

  return {
    setPreview,
    setSubmitting,
    close,
    isClosed: () => phase === 'closed',
    isSubmitting: () => phase === 'submitting',
    decision,
  }
}

export async function promptRewindScope(
  preview: RewindPreviewSnapshot | null,
): Promise<RewindScopeChoice | null> {
  const win = typeof window !== 'undefined' ? (window as any) : undefined

  // Allow unit tests to intercept structured rewind prompts cleanly.
  if (preview && typeof win?.klausDialog?.confirmRewind === 'function') {
    return win.klausDialog.confirmRewind(preview)
  }

  const doc: Document | undefined = typeof document !== 'undefined' ? document : undefined

  // In non-DOM unit tests (or when preview transport is absent), fall back to
  // the standard klausDialog.confirm hook so contract vectors stay lightweight.
  if (!preview || !doc || typeof doc.createElement !== 'function' || !doc.body) {
    const ok = await win?.klausDialog?.confirm?.({
      message: tr(
        'msg_rewind_confirm',
        'Rewind the conversation to before this message? Files on disk will remain unchanged, the message and its attachments return to your input box, and later messages will be removed from context.',
      ),
    })
    return ok ? 'conversation' : null
  }

  const dialog = openRewindDialog(preview)
  const choice = await dialog.decision
  dialog.close()
  return choice
}
