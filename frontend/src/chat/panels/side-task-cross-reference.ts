import type { QuoteSourceMetadata } from '../../../../contracts/selected-text-envelope'

/** Matches the conversation link target grammar in shared/composer-reference-scan.ts. */
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const PENDING_SIDE_TASK_PREFIX = 'pending-side-'
const MAX_CONVERSATION_LABEL_CHARS = 180

export const SIDE_TASK_DROP_TARGET_CLASS = 'is-side-task-drop-target'
export const SIDE_TASK_DROP_HINT_ATTR = 'data-side-task-drop-hint'

export interface SideTaskTabLike {
  kind: string
  key: string
  title?: string
  pending?: boolean
}

export interface SideTaskRecordLike {
  id: string
  parentSessionId?: string
  title?: string
  sideTaskStatus?: 'starting' | 'active' | 'closing' | 'failed'
}

export interface SideTaskConversationReference {
  kind: 'conversation'
  id: string
  name: string
  value: string
}

export function isReferencableSideTask(tab: SideTaskTabLike | null | undefined): tab is SideTaskTabLike {
  if (!tab || tab.kind !== 'side-task' || tab.pending) return false
  const id = String(tab.key || '')
  if (!id || id.startsWith(PENDING_SIDE_TASK_PREFIX)) return false
  return CONVERSATION_ID_RE.test(id)
}

/**
 * Strip characters that break the Markdown `[label](klaus:conversation/id)` link grammar
 * while keeping titles readable on both the pill and the model-facing request.
 */
export function sanitizeConversationLabel(raw: string | undefined | null, fallback = 'Side task'): string {
  const cleaned = String(raw || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/\s+/g, ' ')
    .trim()
  const base = cleaned || fallback
  const chars = Array.from(base)
  if (chars.length <= MAX_CONVERSATION_LABEL_CHARS) return base
  return chars.slice(0, MAX_CONVERSATION_LABEL_CHARS - 1).join('').trimEnd() + '…'
}

export function buildSideTaskConversationReference(
  id: string,
  title: string | undefined | null,
  fallbackTitle = 'Side task',
): SideTaskConversationReference | null {
  const cleanId = String(id || '')
  if (!cleanId || cleanId.startsWith(PENDING_SIDE_TASK_PREFIX) || !CONVERSATION_ID_RE.test(cleanId)) return null
  const label = sanitizeConversationLabel(title, sanitizeConversationLabel(fallbackTitle, 'Side task'))
  return {
    kind: 'conversation',
    id: cleanId,
    name: label,
    value: `[${label}](klaus:conversation/${cleanId})`,
  }
}

export interface SideTaskReferenceDropDeps {
  currentSessionId: string | null | undefined
  isArchived: () => boolean
  findSideTask?: (id: string) => SideTaskRecordLike | null | undefined
  getSideTaskTitle?: (id: string) => string | undefined
  fallbackTitle: string
  insertReference: (reference: SideTaskConversationReference) => boolean
}

export function isSideTaskOwnedBySession(
  task: SideTaskRecordLike | null | undefined,
  currentSessionId: string | null | undefined,
): boolean {
  if (!task || !currentSessionId) return false
  if (task.parentSessionId && task.parentSessionId !== currentSessionId) return false
  if (task.sideTaskStatus && task.sideTaskStatus !== 'active') return false
  return true
}

export function handleSideTaskReferenceDrop(
  tab: SideTaskTabLike | null | undefined,
  deps: SideTaskReferenceDropDeps,
): boolean {
  if (!isReferencableSideTask(tab)) return false
  if (!deps.currentSessionId || deps.isArchived()) return false
  if (deps.findSideTask) {
    const task = deps.findSideTask(tab.key)
    if (!isSideTaskOwnedBySession(task, deps.currentSessionId)) return false
  }
  const title = deps.getSideTaskTitle?.(tab.key) || tab.title || deps.fallbackTitle
  const reference = buildSideTaskConversationReference(tab.key, title, deps.fallbackTitle)
  if (!reference) return false
  return deps.insertReference(reference)
}

export interface SideTaskQuoteToMainDeps {
  currentSessionId: string | null | undefined
  isArchived: () => boolean
  findSideTask: (id: string) => SideTaskRecordLike | null | undefined
  getSideTaskTitle?: (id: string) => string | undefined
  getPlacement?: (id: string) => 'left' | 'right'
  showParent?: () => void
  fallbackTitle: string
  appendQuote: (text: string, source: QuoteSourceMetadata) => boolean
}

export function handleSideTaskQuoteToMain(
  text: string,
  sideSessionId: string,
  deps: SideTaskQuoteToMainDeps,
): boolean {
  const normalized = String(text || '')
  if (!normalized.trim()) return false
  const cleanId = String(sideSessionId || '')
  if (!cleanId || cleanId.startsWith(PENDING_SIDE_TASK_PREFIX)) return false
  if (!deps.currentSessionId || deps.isArchived()) return false
  const task = deps.findSideTask(cleanId)
  if (!isSideTaskOwnedBySession(task, deps.currentSessionId)) return false
  const rawTitle = deps.getSideTaskTitle?.(cleanId) || task?.title || deps.fallbackTitle
  const title = sanitizeConversationLabel(rawTitle, sanitizeConversationLabel(deps.fallbackTitle, 'Side task'))
  if (deps.getPlacement?.(cleanId) === 'left') deps.showParent?.()
  return deps.appendQuote(normalized, {
    kind: 'side-task',
    title,
    sessionId: cleanId,
  })
}

export function isMainComposerElement(target: EventTarget | null, composerWrapper: Element | null): boolean {
  if (!composerWrapper || !target) return false
  return composerWrapper === target || composerWrapper.contains(target as Node)
}

export function isComposerVisibleForDrop(composerWrapper: HTMLElement | null): boolean {
  if (!composerWrapper || composerWrapper.hidden || composerWrapper.closest('[hidden], [inert]')) return false
  const main = composerWrapper.closest('#main') as HTMLElement | null
  if (main?.dataset.leftSideSession) return false
  return true
}

export function setComposerDropHighlight(composerWrapper: HTMLElement | null, active: boolean, hint?: string) {
  if (!composerWrapper) return
  if (active) {
    composerWrapper.classList.add(SIDE_TASK_DROP_TARGET_CLASS)
    if (hint) composerWrapper.setAttribute(SIDE_TASK_DROP_HINT_ATTR, hint)
  } else {
    composerWrapper.classList.remove(SIDE_TASK_DROP_TARGET_CLASS)
    composerWrapper.removeAttribute(SIDE_TASK_DROP_HINT_ATTR)
  }
}

export interface SideTaskDropZoneOptions {
  getComposerWrapper: () => HTMLElement | null
  getDraggedTab: (dataTransfer: DataTransfer | null) => SideTaskTabLike | null
  canDropTab?: (tab: SideTaskTabLike) => boolean
  getHint: () => string
  onDropTab: (tab: SideTaskTabLike) => void
  onDragFinished: () => void
}

/**
 * Intercept side-task tab drags hovering over the main composer so dropping
 * onto the composer inserts a conversation reference instead of splitting panes.
 */
export function attachSideTaskComposerDropZone(doc: Document, options: SideTaskDropZoneOptions): () => void {
  let highlighted: HTMLElement | null = null
  const clearHighlight = () => {
    setComposerDropHighlight(highlighted, false)
    highlighted = null
  }

  const onDragOver = (event: DragEvent) => {
    const composer = options.getComposerWrapper()
    if (!composer || !isMainComposerElement(event.target, composer) || !isComposerVisibleForDrop(composer)) {
      if (highlighted) clearHighlight()
      return
    }
    const tab = options.getDraggedTab(event.dataTransfer)
    if (!isReferencableSideTask(tab) || options.canDropTab?.(tab) === false) {
      if (highlighted) clearHighlight()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (highlighted !== composer) clearHighlight()
    highlighted = composer
    setComposerDropHighlight(composer, true, options.getHint())
  }

  const onDragLeave = (event: DragEvent) => {
    if (!highlighted) return
    const related = event.relatedTarget as Node | null
    if (related && highlighted.contains(related)) return
    clearHighlight()
  }

  const onDrop = (event: DragEvent) => {
    const composer = options.getComposerWrapper()
    clearHighlight()
    if (!composer || !isMainComposerElement(event.target, composer) || !isComposerVisibleForDrop(composer)) return
    const tab = options.getDraggedTab(event.dataTransfer)
    if (!isReferencableSideTask(tab) || options.canDropTab?.(tab) === false) return
    event.preventDefault()
    event.stopPropagation()
    options.onDragFinished()
    options.onDropTab(tab)
  }

  const onDragEnd = () => {
    clearHighlight()
  }

  doc.addEventListener('dragover', onDragOver, true)
  doc.addEventListener('dragleave', onDragLeave, true)
  doc.addEventListener('drop', onDrop, true)
  doc.addEventListener('dragend', onDragEnd, true)
  return () => {
    clearHighlight()
    doc.removeEventListener('dragover', onDragOver, true)
    doc.removeEventListener('dragleave', onDragLeave, true)
    doc.removeEventListener('drop', onDrop, true)
    doc.removeEventListener('dragend', onDragEnd, true)
  }
}
