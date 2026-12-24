export type RewindScopeChoice = 'conversation' | 'both'

export interface RewindPreviewSnapshot {
  canRewind: boolean
  files: string[]
  droppedTurns: number
  error?: string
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

export async function fetchRewindPreview(
  api: any,
  sessionId: string,
  messageUuid: string,
  turnId?: string,
): Promise<RewindPreviewSnapshot | null> {
  const fn = api?.chat?.rewindPreview
  if (typeof fn !== 'function') return null
  try {
    const raw = turnId
      ? await fn(sessionId, messageUuid, turnId)
      : await fn(sessionId, messageUuid)
    return normalizeRewindPreview(raw)
  } catch {
    return null
  }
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

export function renderRewindDialogCardHtml(
  preview: RewindPreviewSnapshot,
  initialScope: RewindScopeChoice = 'conversation',
): string {
  const hasFileRestore = preview.canRewind && preview.files.length > 0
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

  let bodySection = ''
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

    bodySection = `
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
  } else {
    const noticeText = preview.canRewind
      ? tr(
          'rewind_dialog_no_file_changes',
          'No workspace file differences were detected between now and this message snapshot. Files on disk will remain unchanged.',
        )
      : tr(
          'rewind_dialog_no_checkpoint',
          'No workspace file snapshot is available for this point. Only conversation history will be rewound; files on disk remain unchanged.',
        )
    bodySection = `<div class="rewind-fallback-note">${esc(noticeText)}</div>`
  }

  return `
    <div class="klaus-dialog-backdrop"></div>
    <div class="klaus-dialog-card rewind-dialog-card" role="dialog" aria-modal="true" aria-labelledby="rewind-dialog-title">
      <div class="klaus-dialog-title" id="rewind-dialog-title"><span>${esc(title)}</span></div>
      <div class="klaus-dialog-message rewind-dialog-lead">${esc(desc)}</div>
      ${bodySection}
      <div class="klaus-dialog-footer">
        <button class="klaus-dialog-btn klaus-dialog-cancel" type="button">${esc(cancelLabel)}</button>
        <button class="klaus-dialog-btn klaus-dialog-confirm${selectedScope === 'both' ? ' klaus-dialog-danger' : ''}" type="button" data-confirm-conv="${esc(confirmConv)}" data-confirm-both="${esc(confirmBoth)}">${esc(confirmLabel)}</button>
      </div>
    </div>
  `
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

  const hasFileRestore = preview.canRewind && preview.files.length > 0
  let selectedScope: RewindScopeChoice = 'conversation'

  return new Promise<RewindScopeChoice | null>((resolve) => {
    const root = ensureDialogRoot(doc)
    const overlay = doc.createElement('div')
    overlay.className = 'klaus-dialog-overlay'
    overlay.innerHTML = renderRewindDialogCardHtml(preview, selectedScope)
    root.appendChild(overlay)
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => setTimeout(cb, 0)
    raf(() => overlay.classList.add('active'))

    const confirmBtn = overlay.querySelector<HTMLButtonElement>('.klaus-dialog-confirm')!
    const cancelBtn = overlay.querySelector<HTMLButtonElement>('.klaus-dialog-cancel')!
    const optionButtons = Array.from(overlay.querySelectorAll<HTMLButtonElement>('[data-rewind-scope]'))

    const applyScope = (next: RewindScopeChoice) => {
      if (!hasFileRestore) return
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

    for (const btn of optionButtons) {
      btn.addEventListener('click', () => {
        const scope = btn.dataset.rewindScope === 'both' ? 'both' : 'conversation'
        applyScope(scope)
      })
      btn.addEventListener('keydown', (e: KeyboardEvent) => {
        if (!hasFileRestore) return
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          e.preventDefault()
          const next: RewindScopeChoice = selectedScope === 'conversation' ? 'both' : 'conversation'
          applyScope(next)
          const target = optionButtons.find((item) => item.dataset.rewindScope === next)
          target?.focus()
        }
      })
    }

    let closed = false
    const close = (result: RewindScopeChoice | null) => {
      if (closed) return
      closed = true
      overlay.classList.remove('active')
      doc.removeEventListener('keydown', onKey, true)
      setTimeout(() => overlay.remove(), 160)
      resolve(result)
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close(null)
      } else if (e.key === 'Enter') {
        const activeEl = doc.activeElement
        if (activeEl === cancelBtn) {
          e.preventDefault()
          e.stopPropagation()
          close(null)
          return
        }
        e.preventDefault()
        e.stopPropagation()
        close(selectedScope)
      }
    }

    doc.addEventListener('keydown', onKey, true)
    overlay.querySelector('.klaus-dialog-backdrop')?.addEventListener('click', () => close(null))
    cancelBtn.addEventListener('click', () => close(null))
    confirmBtn.addEventListener('click', () => close(selectedScope))

    setTimeout(() => {
      confirmBtn.focus()
    }, 0)
  })
}
