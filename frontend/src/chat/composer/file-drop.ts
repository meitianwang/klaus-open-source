/**
 * Pure helpers for window-wide file drag-and-drop routing and overlay hygiene.
 *
 * Kept separate from chat.ts so every local drop zone (group rooms, modals,
 * question cards, appearance pickers) can share the same visibility and
 * overlay cleanup rules without bloating the main entry chunk.
 */

const BLOCKING_MODAL_SELECTOR = [
  '[aria-modal="true"]',
  'dialog[open]',
  '.klaus-dialog-overlay',
  '.kls-modal-overlay',
].join(',')

const LOCAL_DROPZONE_SELECTOR = [
  '#project-modal-dropzone',
  '#sk-dropzone',
  '[data-bot-appearance-picker="true"]',
].join(',')

function isElementRendered(element: Element | null | undefined): boolean {
  if (!element) return false
  if ((element as HTMLElement).hidden) return false
  const win = element.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  if (win && typeof win.getComputedStyle === 'function') {
    const style = win.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}

/** Hide the full-window drop overlay so native WebContentsViews resume promptly. */
export function hideGlobalDropOverlay(doc?: Document | null): void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : null)
  targetDoc?.getElementById?.('drop-overlay')?.classList?.remove?.('active')
}

/**
 * Return the Bot group room host ONLY when a group room is genuinely active and visible.
 *
 * #bot-group-room-host has no `hidden` attribute in index.html; its visibility is
 * controlled by `.active` (`display: none` -> `display: flex`). Matching `:not([hidden])`
 * previously matched the invisible container on every non-group screen and swallowed drops.
 */
export function findActiveBotGroupHost(
  doc: Pick<Document, 'querySelector'> | null | undefined,
  activeGroupId?: string | null,
): HTMLElement | null {
  if (activeGroupId === null) return null
  const host = doc?.querySelector?.<HTMLElement>('#bot-group-room-host.active:not([hidden])') ?? null
  if (!host) return null
  if (!isElementRendered(host)) return null
  return host
}

/**
 * Resolve a side-task composer wrapper from a drop point across both right and left docks,
 * including drops anywhere inside the side-chat panel rather than only the small input box.
 */
export function findSideComposerTarget(target: Element | null | undefined): HTMLElement | null {
  if (!target || typeof target.closest !== 'function') return null
  const direct = target.closest('#side-input-wrapper')
    ?? target.closest('#left-side-input-wrapper')
  if (direct) return direct as HTMLElement
  const panel = target.closest('#side-chat-panel, #left-side-chat-panel')
  if (!panel || (panel as HTMLElement).hidden) return null
  const wrapper = panel.querySelector?.<HTMLElement>('#side-input-wrapper, #left-side-input-wrapper') ?? null
  return wrapper
}

/** Determine whether a document dragleave event actually exited the window viewport. */
export function isDropLeavingWindow(
  event: { clientX?: number; clientY?: number; relatedTarget?: EventTarget | null },
  win?: { innerWidth?: number; innerHeight?: number } | null,
): boolean {
  if (event.relatedTarget !== null && event.relatedTarget !== undefined) return false
  const width = win?.innerWidth
  const height = win?.innerHeight
  if (
    typeof event.clientX === 'number'
    && typeof event.clientY === 'number'
    && typeof width === 'number'
    && typeof height === 'number'
    && Number.isFinite(event.clientX)
    && Number.isFinite(event.clientY)
    && width > 0
    && height > 0
  ) {
    return event.clientX <= 0 || event.clientY <= 0 || event.clientX >= width || event.clientY >= height
  }
  return true
}

export interface WindowDragOverDecision {
  accept: boolean
  showOverlay: boolean
  clearInternalDrag: boolean
}

function targetIsEditable(target: EventTarget | null | undefined): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false
  const el = target as Element
  return Boolean(el.closest('textarea, input, [contenteditable="true"], [contenteditable=""]'))
}

/**
 * Decide how the document-level dragover handler should react to a drag payload.
 *
 * - External `Files`, `text/uri-list`, or `image/*` payloads always accept and show the
 *   overlay (and clear stale `internalWindowDragActive` in case an internal drag node
 *   unmounted before firing `dragend`).
 * - Pure `text/html` drags (such as dragging an embedded image from a browser without
 *   `Files`) are accepted so `drop` can run the HTML `<img>` recovery path, while plain
 *   text drags into editable fields retain native browser editing behavior.
 */
export function classifyWindowDragOver(
  types: readonly string[],
  internalWindowDragActive: boolean,
  target?: EventTarget | null,
): WindowDragOverDecision {
  const hasFiles = types.includes('Files')
  const hasUri = types.includes('text/uri-list')
  const hasImageMime = types.some(type => type.toLowerCase().startsWith('image/'))
  if (hasFiles || hasImageMime) {
    return { accept: true, showOverlay: true, clearInternalDrag: internalWindowDragActive }
  }
  if (hasUri && !internalWindowDragActive) {
    return { accept: true, showOverlay: true, clearInternalDrag: false }
  }
  if (!internalWindowDragActive && types.includes('text/html')) {
    const hasPlainText = types.includes('text/plain')
    if (!hasPlainText || !targetIsEditable(target)) {
      return { accept: true, showOverlay: false, clearInternalDrag: false }
    }
  }
  return { accept: false, showOverlay: false, clearInternalDrag: false }
}

export interface WindowFileDropSurfaceState {
  doc?: Pick<Document, 'getElementById' | 'querySelector' | 'querySelectorAll'> | null
  currentNonChatView?: string | null
  activeBotGroupRoomId?: string | null
  workspaceMainActive?: boolean
  diffViewActive?: boolean
  target?: Element | null
}

function hasVisibleBlockingModal(
  doc: Pick<Document, 'querySelectorAll'> | null | undefined,
): boolean {
  if (!doc || typeof doc.querySelectorAll !== 'function') return false
  const modals = doc.querySelectorAll(BLOCKING_MODAL_SELECTOR)
  for (const modal of Array.from(modals)) {
    if (isElementRendered(modal)) return true
  }
  return false
}

/**
 * Determine whether the current screen has an active chat surface that can accept
 * a window-level file drop (normal/project/Bot 1v1/Friends chats, active Bot group
 * rooms, or visible side-task panels). Non-chat pages (Settings, Skills, Plugins,
 * Friends directory, Memory, etc.) and modal overlays must not light up the chat drop
 * overlay or silently attach files to a hidden conversation.
 */
export function canAcceptWindowFileDrop(state: WindowFileDropSurfaceState): boolean {
  const { doc, target } = state
  if (target && typeof target.closest === 'function') {
    if (target.closest(LOCAL_DROPZONE_SELECTOR)) return false
    if (target.closest('.inline-user-edit')) return false
  }
  if (hasVisibleBlockingModal(doc)) return false
  if (findSideComposerTarget(target)) return true
  if (findActiveBotGroupHost(doc, state.activeBotGroupRoomId)) return true
  const settingsOpen = Boolean(doc?.getElementById?.('settings-view')?.classList?.contains?.('active'))
  if (settingsOpen) return false
  if (state.currentNonChatView) return false
  if (state.workspaceMainActive) return false
  if (state.diffViewActive) return false
  return true
}

/**
 * Extract the native filesystem path for a dropped File, preferring Electron's
 * preload `webUtils.getPathForFile` bridge over the removed legacy `File.path`.
 */
export function extractLocalFilePath(
  file: File | null | undefined,
  localFilePathFn?: ((file: File) => string) | null,
): string {
  if (!file) return ''
  try {
    const bridged = typeof localFilePathFn === 'function' ? localFilePathFn(file) : ''
    if (bridged && !bridged.includes('\0')) return bridged
  } catch {
    // Fall through to legacy property fallback for non-Electron environments/tests.
  }
  const legacy = (file as File & { path?: unknown }).path
  return typeof legacy === 'string' && legacy && !legacy.includes('\0') ? legacy : ''
}
