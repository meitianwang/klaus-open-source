// The Novel Studio workbench runs in an isolated native WebContentsView over this host container.
import type { NovelStudioHostActionPayload, NovelStudioOpenPayload } from '../../bridge/novel-studio-api'
import { createNativeEditorPanel, type NativeEditorBounds, type NativeEditorPanelEnvironment } from './native-editor-panel'

export type NovelStudioPanelEnvironment = NativeEditorPanelEnvironment
export function createNovelStudioPanel(env: NovelStudioPanelEnvironment) {
  return createNativeEditorPanel(env, {
    title: 'novel_studio_title',
    openFailed: 'novel_studio_open_failed',
    backgroundPending: 'novel_studio_background_pending',
  })
}

export function novelStudioPanelBounds(rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'> | null | undefined): NativeEditorBounds | null {
  if (!rect) return null
  const { left: x, top: y, width, height } = rect
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

export const NOVEL_STUDIO_PANEL_PREFERRED_WIDTH = 920
export const NOVEL_STUDIO_PANEL_MIN_MAIN_WIDTH = 420

export function preferredNovelStudioPanelWidth(currentWidth: number, workspaceWidth: number): number | null {
  if (!Number.isFinite(workspaceWidth) || workspaceWidth <= 0) return null
  const maxPanel = Math.max(360, Math.round(workspaceWidth - NOVEL_STUDIO_PANEL_MIN_MAIN_WIDTH))
  const target = Math.min(NOVEL_STUDIO_PANEL_PREFERRED_WIDTH, maxPanel)
  const current = Number.isFinite(currentWidth) && currentWidth > 0 ? currentWidth : 460
  return target > current + 0.5 ? target : null
}

const w = () => window as any
let controller: ReturnType<typeof createNovelStudioPanel> | undefined
let boundsFrame = 0
const DISMISSED_STORAGE_PREFIX = 'klaus.novelStudio.dismissed.'
const sessionNovelStudios = new Map<string, { id: string; title: string }>()
const visitedNovelSessions = new Set<string>()

function isNovelStudioDismissed(sessionId: string, id: string): boolean {
  if (!sessionId || !id) return false
  try {
    return localStorage.getItem(`${DISMISSED_STORAGE_PREFIX}${sessionId}`) === id
  } catch {
    return false
  }
}

function setNovelStudioDismissed(sessionId: string, id: string | null): void {
  if (!sessionId) return
  try {
    if (id) localStorage.setItem(`${DISMISSED_STORAGE_PREFIX}${sessionId}`, id)
    else localStorage.removeItem(`${DISMISSED_STORAGE_PREFIX}${sessionId}`)
  } catch {
    /* Storage quota or unavailable storage must not block panel navigation. */
  }
}

function shouldAutoOpenDiscoveredNovelStudio(sessionId: string, id: string): boolean {
  if (isNovelStudioDismissed(sessionId, id)) return false
  try {
    const raw = localStorage.getItem(`klaus.panelTabs.${sessionId}`)
    if (!raw) return true
    const parsed = JSON.parse(raw) as {
      tabs?: Array<{ kind?: string; key?: string }>
      topology?: { open?: boolean }
    }
    const hasSavedTab = Array.isArray(parsed?.tabs)
      && parsed.tabs.some(entry => entry?.kind === 'novel-studio' && entry?.key === id)
    if (!hasSavedTab) return true
    return parsed?.topology?.open !== false
  } catch {
    return true
  }
}

export function scheduleNovelStudioBoundsSync(): void {
  if (boundsFrame) return
  boundsFrame = requestAnimationFrame(() => { boundsFrame = 0; void controller?.syncBounds() })
}

export function hideNovelStudioPanel(): Promise<void> {
  return controller?.hide() ?? Promise.resolve()
}

export function initNovelStudioPanel(hooks?: {
  stagePrompt?(prompt: string): void
  openFileInWorkspace?(absPath: string): void
  openDiffPanel?(): void
}): void {
  if (controller) return
  const panel = document.getElementById('artifacts-panel')
  const host = document.getElementById('novel-studio-panel-host')
  const text = (key: string) => w().tt?.(key) || key
  controller = createNovelStudioPanel({
    api: () => w().klaus?.novelStudio,
    currentSession: () => w().getCurrentSessionId?.() || '',
    visible: () => !!host && panel?.getAttribute('data-mode') === 'novel-studio' && !panel.classList.contains('collapsed')
      && !w().settingsVisible && (typeof host.getClientRects !== 'function' || host.getClientRects().length > 0)
      && document.visibilityState !== 'hidden',
    bounds: () => novelStudioPanelBounds(host?.getBoundingClientRect()),
    layout: () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    openMode: () => w().openArtifactsPanel?.('novel-studio'),
    openTab: payload => w().KlausPanelTabs?.openNovelStudio?.(payload) ?? Promise.resolve(false),
    toast: message => w().showToast?.(message),
    text,
    schedule: scheduleNovelStudioBoundsSync,
    host: () => host,
  })
  const surface = controller
  async function autoAttachSessionNovelStudio(sessionId: string): Promise<void> {
    if (!sessionId || sessionId.startsWith('__') || sessionId.startsWith('bot-group:') || sessionId.startsWith('draft:')) return
    if (sessionId !== w().getCurrentSessionId?.()) return
    const res = await w().klaus?.novelStudio?.list?.(sessionId).catch(() => null)
    if (!res || !Array.isArray(res.novelWorkspaces) || sessionId !== w().getCurrentSessionId?.()) return
    const first = res.novelWorkspaces[0]
    if (!first?.id) {
      sessionNovelStudios.delete(sessionId)
      return
    }
    sessionNovelStudios.set(sessionId, { id: first.id, title: first.title || text('novel_studio_title') })
    w().KlausPanelTabs?.render?.()
    if (visitedNovelSessions.has(sessionId)) return
    if (typeof w().KlausPanelTabs?.openNovelStudio !== 'function') return
    visitedNovelSessions.add(sessionId)
    if (!shouldAutoOpenDiscoveredNovelStudio(sessionId, first.id)) return
    await w().KlausPanelTabs.openNovelStudio({ id: first.id, title: first.title, sessionId })
  }

  w().klausActivateNovelStudioPanel = surface.activate
  w().klausHideNovelStudioPanel = surface.hide
  w().klausCloseNovelStudioPanel = async (id = '') => {
    const session = w().getCurrentSessionId?.() || surface.state().activeSession || ''
    const targetId = id || surface.state().activeId || sessionNovelStudios.get(session)?.id || ''
    if (session && targetId) setNovelStudioDismissed(session, targetId)
    await surface.close(id)
  }
  w().klausActiveNovelStudioId = () => surface.state().activeId
  w().klausSuspendNovelStudioForOverlay = surface.suspend
  w().klausResumeNovelStudioAfterOverlay = surface.resume
  w().klausNovelStudioDiagnostics = surface.state
  w().klausNovelStudioResumeId = surface.resumeId
  w().klausSessionNovelStudioInfo = (sessionId?: string) =>
    sessionNovelStudios.get(sessionId || w().getCurrentSessionId?.() || '') ?? null
  w().klausOpenNovelStudioPanel = async (id = '', sessionId?: string) => {
    const session = sessionId || w().getCurrentSessionId?.() || ''
    if (!session || session !== w().getCurrentSessionId?.()) return false
    setNovelStudioDismissed(session, null)
    const result = await w().klaus?.novelStudio?.open(id || '', session)
    if (!result?.ok) w().showToast?.(result?.error || text('novel_studio_open_failed'))
    return result?.ok === true
  }
  w().klaus?.novelStudio?.onOpenPanel((payload: NovelStudioOpenPayload) => {
    if (payload?.sessionId && payload?.id) {
      setNovelStudioDismissed(payload.sessionId, null)
      sessionNovelStudios.set(payload.sessionId, { id: payload.id, title: payload.title || text('novel_studio_title') })
      visitedNovelSessions.add(payload.sessionId)
    }
    void surface.onOpen(payload)
  })
  w().klaus?.novelStudio?.onHostAction?.((payload: NovelStudioHostActionPayload) => {
    if (!payload || payload.sessionId !== w().getCurrentSessionId?.()) return
    if (payload.kind === 'chat-prompt' && payload.prompt) {
      if (hooks?.stagePrompt) hooks.stagePrompt(payload.prompt)
      else {
        const input = document.getElementById('chat-input') as HTMLTextAreaElement | null
        if (input) {
          input.value = payload.prompt
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.focus()
        }
      }
    } else if (payload.kind === 'open-in-files' && payload.path) {
      if (hooks?.openFileInWorkspace) hooks.openFileInWorkspace(payload.path)
      else if (typeof w().klausOpenWorkspaceFilePath === 'function') w().klausOpenWorkspaceFilePath(payload.path)
      else w().openArtifactsPanel?.('workspace')
    } else if (payload.kind === 'open-changes') {
      if (hooks?.openDiffPanel) hooks.openDiffPanel()
      else w().openArtifactsPanel?.('diff')
    }
  })
  window.addEventListener('klaus:session-change', event => {
    const nextSessionId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId || ''
    void (async () => {
      await surface.sessionChanged(nextSessionId)
      await autoAttachSessionNovelStudio(nextSessionId)
    })()
  })
  if (host && typeof ResizeObserver !== 'undefined') new ResizeObserver(scheduleNovelStudioBoundsSync).observe(host)
  window.addEventListener('resize', scheduleNovelStudioBoundsSync)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void surface.hide()
    else scheduleNovelStudioBoundsSync()
  })
  void surface.hide()
  const initialSessionId = w().getCurrentSessionId?.() || ''
  if (initialSessionId) {
    void autoAttachSessionNovelStudio(initialSessionId)
  }
}
