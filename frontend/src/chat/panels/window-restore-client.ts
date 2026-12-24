// Renderer-side coordinator for closed-window restoration, per-window state
// reporting, evicted-window localStorage cleanup, and browser-surface focus
// detection for layered Cmd/Ctrl+Shift+T routing.
// Lives under chat/panels/ so Rollup routes it into `composer-modules` rather
// than the main desktop bundle.

import type {
  ReopenClosedActionResult,
  WindowConsumeRestoreReply,
  WindowRendererStateReport,
  WindowRestoreBootstrap,
} from '../../../../contracts/window-restore'
import { windowStateKey } from '../../app/window-state'
import { windowRestoreText } from '../../i18n/window-restore-messages'

export interface RestorableSessionCandidate {
  id: string
  archived?: boolean
}

export type RestoredSessionResolution =
  | { kind: 'session'; sessionId: string }
  | { kind: 'fallback-new-chat'; reason: 'session-unavailable'; workdir: string | null; workspaceId: string | null }
  | { kind: 'new-chat'; workdir: string | null; workspaceId: string | null; workdirFallback?: boolean }

export function pruneEvictedWindowStorage(
  evictedWindowIds: readonly string[],
  storage: Storage | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null,
): number {
  if (!storage || !Array.isArray(evictedWindowIds) || evictedWindowIds.length === 0) return 0
  const prefixes = evictedWindowIds
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    .map(id => `klaus.window.${id}.`)
  if (prefixes.length === 0) return 0
  const keysToRemove: string[] = []
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i)
    if (!key) continue
    if (prefixes.some(prefix => key.startsWith(prefix))) {
      keysToRemove.push(key)
    }
  }
  for (const key of keysToRemove) {
    try {
      storage.removeItem(key)
    } catch {
      // Ignore quota/storage errors during opportunistic cleanup.
    }
  }
  return keysToRemove.length
}

/**
 * True when keyboard focus is inside the built-in browser panel chrome
 * (address bar, tab strip, toolbar, or embedded container) so Cmd/Ctrl+Shift+T
 * reopens a closed browser tab before falling back to closed windows.
 */
export function isBrowserSurfaceFocused(doc: Document | null | undefined = typeof document !== 'undefined' ? document : null): boolean {
  if (!doc) return false
  const active = doc.activeElement as HTMLElement | null
  if (!active) return false
  if (active.id === 'browser-url-input') return true
  if (typeof active.closest === 'function') {
    if (active.closest('#browser-panel, [data-panel="browser"], [data-browser-surface="true"], .browser-panel, .browser-toolbar, .browser-tabs')) {
      return true
    }
  }
  return false
}

export function resolveRestoredSessionTarget(
  bootstrap: WindowRestoreBootstrap,
  sessions: readonly RestorableSessionCandidate[],
  availableLocations?: { workdirs?: ReadonlySet<string>; workspaceIds?: ReadonlySet<string> },
): RestoredSessionResolution {
  const workdirCandidate = typeof bootstrap.workdir === 'string' && bootstrap.workdir.trim()
    ? bootstrap.workdir.trim()
    : null
  const workspaceCandidate = typeof bootstrap.workspaceId === 'string' && bootstrap.workspaceId.trim()
    ? bootstrap.workspaceId.trim()
    : null
  const workdirValid = workdirCandidate !== null
    && (!availableLocations?.workdirs || availableLocations.workdirs.size === 0 || availableLocations.workdirs.has(workdirCandidate))
  const workspaceValid = workspaceCandidate !== null
    && (!availableLocations?.workspaceIds || availableLocations.workspaceIds.size === 0 || availableLocations.workspaceIds.has(workspaceCandidate))
  const safeWorkdir = workdirValid ? workdirCandidate : null
  const safeWorkspaceId = workspaceValid ? workspaceCandidate : null
  const workdirFallback = Boolean((workdirCandidate && !workdirValid) || (workspaceCandidate && !workspaceValid))

  const requestedSessionId = typeof bootstrap.activeSessionId === 'string' && bootstrap.activeSessionId.trim()
    ? bootstrap.activeSessionId.trim()
    : null
  if (requestedSessionId) {
    const match = sessions.find(item => item.id === requestedSessionId && item.archived !== true)
    if (match) {
      return { kind: 'session', sessionId: match.id }
    }
    return {
      kind: 'fallback-new-chat',
      reason: 'session-unavailable',
      workdir: safeWorkdir,
      workspaceId: safeWorkspaceId,
    }
  }

  return {
    kind: 'new-chat',
    workdir: safeWorkdir,
    workspaceId: safeWorkspaceId,
    ...(workdirFallback ? { workdirFallback: true } : {}),
  }
}

export interface WindowRestoreClientDeps {
  readState(): WindowRendererStateReport
  getSessions(): readonly RestorableSessionCandidate[]
  getAvailableLocations?: () => { workdirs?: ReadonlySet<string>; workspaceIds?: ReadonlySet<string> }
  applyLayout?(bootstrap: WindowRestoreBootstrap): void
  switchSession(sessionId: string): Promise<boolean | void>
  enterNewChatState(options?: { workdir?: string | null; workspaceId?: string | null }): void
  openBrowserPanel?(): void
  showNotice?(message: string): void
  consumeRestoreState?: () => Promise<WindowConsumeRestoreReply | null | undefined>
  reportState?: (report: WindowRendererStateReport) => Promise<unknown> | void
  reopenClosed?: (options?: { preferBrowserTab?: boolean; conversationId?: string }) => Promise<ReopenClosedActionResult | null | undefined>
  openNewWindow?: () => Promise<unknown>
  storage?: Storage | null
}

export function isWindowRestoreLaunch(): boolean {
  if (typeof location === 'undefined' || typeof location.search !== 'string') return true
  return new URLSearchParams(location.search).get('restoreWindow') === '1'
}

export interface WindowRestoreClientHandle {
  isRestoreLaunch(): boolean
  bootstrap(): Promise<boolean>
  pruneEvictedInBackground(): void
  reportNow(): void
  scheduleReport(): void
  runReopenClosed(options?: { preferBrowserTab?: boolean }): Promise<ReopenClosedActionResult>
  runNewWindow(): Promise<void>
  dispose(): void
}

export function createWindowRestoreClient(deps: WindowRestoreClientDeps): WindowRestoreClientHandle {
  let reportTimer: ReturnType<typeof setTimeout> | null = null
  let lastSerialized = ''

  const sendReport = (force = false): void => {
    if (reportTimer !== null) {
      clearTimeout(reportTimer)
      reportTimer = null
    }
    const reportFn = deps.reportState
      ?? (typeof window !== 'undefined' ? (window as any).klaus?.window?.reportState : undefined)
    if (typeof reportFn !== 'function') return
    try {
      const snapshot = deps.readState()
      const serialized = JSON.stringify(snapshot)
      if (!force && serialized === lastSerialized) return
      lastSerialized = serialized
      void Promise.resolve(reportFn(snapshot)).catch(() => {})
    } catch {
      // Never allow state reporting to break user interaction.
    }
  }

  const scheduleReport = (): void => {
    if (reportTimer !== null) clearTimeout(reportTimer)
    reportTimer = setTimeout(() => {
      reportTimer = null
      sendReport(false)
    }, 150)
  }

  const onPageHide = (): void => { sendReport(true) }
  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') sendReport(true)
  }

  if (typeof window !== 'undefined') {
    ;(window as any).klausIsBrowserSurfaceFocused = () => isBrowserSurfaceFocused(typeof document !== 'undefined' ? document : null)
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', onPageHide)
      window.addEventListener('beforeunload', onPageHide)
    }
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  const bootstrap = async (): Promise<boolean> => {
    const consume = deps.consumeRestoreState
      ?? (typeof window !== 'undefined' ? (window as any).klaus?.window?.consumeRestoreState : undefined)
    if (typeof consume !== 'function') return false
    let reply: WindowConsumeRestoreReply | null | undefined
    try {
      reply = await consume()
    } catch {
      return false
    }
    if (!reply) return false
    if (Array.isArray(reply.evictedWindowIds) && reply.evictedWindowIds.length > 0) {
      pruneEvictedWindowStorage(reply.evictedWindowIds, deps.storage)
    }
    const payload = reply.bootstrap
    if (!payload) return false

    const storage = deps.storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
    if (storage) {
      try {
        if (typeof payload.sidebarCollapsed === 'boolean') {
          storage.setItem(windowStateKey('klaus_sidebar_collapsed'), payload.sidebarCollapsed ? '1' : '0')
        }
        if (typeof payload.sidebarWidth === 'number' && Number.isFinite(payload.sidebarWidth)) {
          storage.setItem(windowStateKey('klaus_sidebar_width'), String(Math.round(payload.sidebarWidth)))
        }
        if (typeof payload.rightPanelWidth === 'number' && Number.isFinite(payload.rightPanelWidth)) {
          storage.setItem(windowStateKey('klaus_artifacts_panel_width'), String(Math.round(payload.rightPanelWidth)))
        }
      } catch {
        // Ignore storage errors when applying restored layout.
      }
    }
    try {
      deps.applyLayout?.(payload)
    } catch {
      // Layout recovery must never block opening the window.
    }

    const resolution = resolveRestoredSessionTarget(
      payload,
      deps.getSessions(),
      deps.getAvailableLocations?.(),
    )
    if (resolution.kind === 'session') {
      try {
        const opened = await deps.switchSession(resolution.sessionId)
        if (opened === false) {
          deps.enterNewChatState({ workdir: null, workspaceId: null })
          deps.showNotice?.(windowRestoreText('window_restore_session_unavailable'))
        }
      } catch {
        deps.enterNewChatState({ workdir: null, workspaceId: null })
        deps.showNotice?.(windowRestoreText('window_restore_session_unavailable'))
      }
    } else if (resolution.kind === 'fallback-new-chat') {
      deps.enterNewChatState({ workdir: resolution.workdir, workspaceId: resolution.workspaceId })
      deps.showNotice?.(windowRestoreText('window_restore_session_unavailable'))
    } else {
      deps.enterNewChatState({ workdir: resolution.workdir, workspaceId: resolution.workspaceId })
      if (resolution.workdirFallback) {
        deps.showNotice?.(windowRestoreText('window_restore_workdir_unavailable'))
      }
    }

    if (payload.browser?.visible && deps.openBrowserPanel) {
      try {
        deps.openBrowserPanel()
      } catch {
        // Non-fatal: browser panel may not be available in every view.
      }
    }
    sendReport(true)
    return true
  }

  const runReopenClosed = async (options?: { preferBrowserTab?: boolean }): Promise<ReopenClosedActionResult> => {
    const reopenFn = deps.reopenClosed
      ?? (typeof window !== 'undefined' ? (window as any).klaus?.window?.reopenClosed : undefined)
    if (typeof reopenFn !== 'function') return { ok: false, action: 'none' }
    const preferBrowserTab = options?.preferBrowserTab ?? isBrowserSurfaceFocused()
    const currentState = (() => {
      try { return deps.readState() } catch { return { activeSessionId: null } }
    })()
    const result = await reopenFn({
      preferBrowserTab,
      ...(currentState.activeSessionId ? { conversationId: currentState.activeSessionId } : {}),
    })
    return result ?? { ok: true, action: 'none' }
  }

  const runNewWindow = async (): Promise<void> => {
    const openFn = deps.openNewWindow
      ?? (typeof window !== 'undefined' ? (window as any).klaus?.window?.openNew : undefined)
    if (typeof openFn === 'function') await openFn()
  }

  const dispose = (): void => {
    if (reportTimer !== null) {
      clearTimeout(reportTimer)
      reportTimer = null
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('beforeunload', onPageHide)
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }

  const pruneEvictedInBackground = (): void => {
    const consume = deps.consumeRestoreState
      ?? (typeof window !== 'undefined' ? (window as any).klaus?.window?.consumeRestoreState : undefined)
    if (typeof consume !== 'function') return
    void Promise.resolve(consume())
      .then(reply => {
        if (reply && Array.isArray(reply.evictedWindowIds) && reply.evictedWindowIds.length > 0) {
          pruneEvictedWindowStorage(reply.evictedWindowIds, deps.storage)
        }
      })
      .catch(() => {})
  }

  return {
    isRestoreLaunch: isWindowRestoreLaunch,
    bootstrap,
    pruneEvictedInBackground,
    reportNow: () => sendReport(true),
    scheduleReport,
    runReopenClosed,
    runNewWindow,
    dispose,
  }
}
