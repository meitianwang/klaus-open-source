// Side tasks: tabs in the right #artifacts-panel (side-chat mode).
// The transcript and composer are the SAME components as the main chat, driven
// by chat.js's ChatSurface abstraction (window.klausSideSurface* hooks + the
// cloned #input-wrapper). This module owns the side-task family (create / close /
// switch), the unavailable-state banner, the side-rail entry, and pointing
// the shared side surface at the active side task. The tabs themselves are
// rendered by panels/panel-tabs.tsx, which owns the whole strip.
//
//（迁自 js/side-tasks.js：纯数据面+显隐开关，无 HTML 建造，TS 化原样收编。）
import { selectSideTaskQuoteTarget, type SideTaskQuotePanel } from '../../../../contracts/side-task-quotes'
import { getSessionStream, prepareEphemeralSessionStream } from '../stream-store'

const w = () => window as any

interface SideTask {
  id: string
  parentSessionId: string
  title?: string
  initialTitleIndex?: number | null
  createdAt: number
  expiresAt?: number
  sideTaskStatus?: 'starting' | 'active' | 'closing' | 'failed'
}

const api = w().klaus
const artifactsPanel = document.getElementById('artifacts-panel')
const panel = document.getElementById('side-chat-panel')
const messagesEl = document.getElementById('side-messages')
const composerHost = document.getElementById('side-composer-host')
const emptyEl = document.getElementById('side-chat-empty')
const expiredEl = document.getElementById('side-chat-expired')
const recreateBtn = document.getElementById('side-chat-recreate')
const newButton = document.getElementById('side-task-new') as HTMLButtonElement | null

const tasks = new Map<string, SideTask>()
let parentId: string | null = null
let parentReady = false
let expiredSessionId: string | null = null
let activeSideId: string | null = null
let leftSideId: string | null = null
type SidePlacement = 'left' | 'right'
const placements = new Map<string, SidePlacement>()
let refreshSequence = 0
let navigationRevision = 0
let activationRevision = 0
let pendingSequence = 0
let familyNavigationRevision = -1
let familyRead: Promise<void> | null = null
let titleRevision = 0
const titleUpdates = new Map<string, { revision: number; title: string }>()
interface PendingPanel {
  id: string
  sessionId: string | null
  navigationRevision: number
  previousSideId: string | null
  titleIndex: number
  resolvedSideId: string | null
  cancelled: boolean
  kind: 'loading' | 'creating'
  promise: Promise<unknown>
}
let opening: PendingPanel | null = null
let creation: PendingPanel | null = null
const readyParents = new Set<string>()
const eligibilityReads = new Map<string, Promise<boolean>>()
// Per-session side-chat state: remembers which side task was active and
// whether the panel was open for each parent session the user has visited.
// Lets us auto-restore the same view on switch-back so the user doesn't have
// to reopen the panel every time they navigate away and back.
const stateBySession = new Map<string, { activeSideId: string | null; leftSideId: string | null; wasOpen: boolean }>()

const text = (key: string): string => w().tt?.(key) || key
const currentId = (): string | null => w().getCurrentSessionId?.() || null
const showError = (error: unknown) => {
  const message = String((error as any)?.message || error)
  if (w().klausDialog?.alert) w().klausDialog.alert(message)
  else window.alert(message)
}

function find(sessionId: string) {
  return tasks.get(sessionId) || null
}

function panelOpen() {
  return artifactsPanel?.getAttribute('data-mode') === 'side-chat'
    && !artifactsPanel.classList.contains('collapsed')
}

// Remember (or forget) this session's side-chat state so switch-back can
// reopen the same view. Called whenever activeSideId or panel visibility
// changes, and again right before the session itself changes.
function saveStateFor(sessionId: string | null) {
  if (!sessionId) return
  const wasOpen = panelOpen()
  const active = activeSideId && tasks.has(activeSideId) ? activeSideId : null
  if (wasOpen || active || leftSideId) stateBySession.set(sessionId, { activeSideId: active, leftSideId, wasOpen })
  else stateBySession.delete(sessionId)
}

// ── Panel entry ───────────────────────────────────────────────────────────
function pendingPanel() {
  return [creation, opening].find(request => request && !request.cancelled
    && request.sessionId === currentId() && request.navigationRevision === navigationRevision) || null
}

function requestIsCurrent(request: PendingPanel) {
  return !request.cancelled && request.sessionId === currentId()
    && request.navigationRevision === navigationRevision && panelOpen()
}

function cancelPending() {
  for (const request of new Set([opening, creation])) {
    if (!request) continue
    request.cancelled = true
    w().klausSideComposerDiscard?.(request.id)
  }
  opening = null
  creation = null
  activationRevision++
}

function newPending(kind: PendingPanel['kind']): PendingPanel {
  const right = w().KlausPanelTabs?.sideTaskQuotePanels?.().find((panel: SideTaskQuotePanel) => panel.placement === 'right')
  return {
    id: `pending-side-${++pendingSequence}`, sessionId: currentId(), navigationRevision,
    previousSideId: activeSideId && tasks.has(activeSideId) ? activeSideId : null,
    titleIndex: (right?.tabs.length ?? tasks.size) + 1, resolvedSideId: null,
    cancelled: false, kind, promise: Promise.resolve(),
  }
}

async function openFromRail() {
  const pending = pendingPanel()
  if (pending) { w().openArtifactsPanel?.('side-chat'); render(); await pending.promise; return }
  // An already known family does not need a listing round trip before opening.
  if (parentId === currentId()) {
    if (activeSideId && tasks.has(activeSideId)) {
      w().openArtifactsPanel?.('side-chat')
      const activated = setActive(activeSideId)
      void refresh(currentId()).catch(showError)
      await activated
      return
    }
    if ([...tasks.keys()].every(id => placements.get(id) === 'left') && canCreate()) { await create(); return }
  }
  const request = newPending('loading')
  opening = request
  w().openArtifactsPanel?.('side-chat')
  if (parentId === request.sessionId && activeSideId && tasks.has(activeSideId)) {
    void setActive(activeSideId).catch(showError)
  } else {
    activeSideId = request.id
    w().klausSideSurfaceClear?.('right')
    w().klausSideComposerPrepare?.(request.id, request.sessionId)
  }
  render()
  request.promise = (async () => {
    try {
      await refresh(request.sessionId)
      if (!requestIsCurrent(request)) return
      if (opening !== request) { await request.promise; return }
      const existing = activeSideId && tasks.has(activeSideId) ? activeSideId
        : [...tasks.values()].filter(task => placements.get(task.id) !== 'left').sort((a, b) => a.createdAt - b.createdAt)[0]?.id
      if (existing) {
        await w().klausSideComposerPromote?.(request.id, existing, false)
        if (!requestIsCurrent(request)) return
        await setActive(existing)
        if (requestIsCurrent(request) && activeSideId === existing) request.resolvedSideId = existing
      } else if (canCreate()) await create()
      else activeSideId = null
    } finally {
      if (opening === request) {
        opening = null
        w().klausSideComposerDiscard?.(request.id)
        if (activeSideId === request.id) activeSideId = null
        render()
      }
    }
  })()
  await request.promise
}

function canCreate() {
  return familyNavigationRevision === navigationRevision && !!parentId && parentReady && !creation
}

async function create(): Promise<string | null> {
  if (creation && requestIsCurrent(creation)) return await creation.promise as string | null
  if (!canCreate()) { render(); return null }
  const family = parentId!
  const request = opening && requestIsCurrent(opening) ? opening : newPending('creating')
  if (opening === request) opening = null
  request.kind = 'creating'
  creation = request
  activeSideId = request.id
  expiredSessionId = null
  w().openArtifactsPanel?.('side-chat')
  w().klausSideSurfaceClear?.('right')
  w().klausSideComposerPrepare?.(request.id, family)
  render()
  let createdTask: SideTask | null = null
  request.promise = (async () => {
    try {
      const task: SideTask = await api.session.createSideTask(family, { initialTitleIndex: request.titleIndex })
      if (!task || typeof task.id !== 'string' || !task.id) throw new Error(text('side_task_create_failed'))
      createdTask = task
      if (!requestIsCurrent(request) || parentId !== family || activeSideId !== request.id) {
        const closed = await closeSideTask(task.id)
        if (closed?.ok !== true) throw new Error(closed?.error || text('side_task_close_failed'))
        return null
      }
      await w().klausSideComposerPromote?.(request.id, task.id)
      if (!requestIsCurrent(request) || parentId !== family || activeSideId !== request.id) {
        const closed = await closeSideTask(task.id)
        if (closed?.ok !== true) throw new Error(closed?.error || text('side_task_close_failed'))
        return null
      }
      // A listing started before the fork must not erase the newly returned task.
      refreshSequence++
      prepareEphemeralSessionStream(task.id)
      knownSideIds.add(task.id)
      tasks.set(task.id, task)
      creation = null
      await setActive(task.id)
      if (requestIsCurrent(request) && activeSideId === task.id) request.resolvedSideId = task.id
      return task.id
    } catch (error) {
      if (!createdTask && !requestIsCurrent(request)) return null
      if (requestIsCurrent(request) && activeSideId === request.id) {
        activeSideId = request.previousSideId && tasks.has(request.previousSideId) ? request.previousSideId : null
        if (activeSideId) void setActive(activeSideId).catch(showError)
      }
      throw error
    } finally {
      w().klausSideComposerDiscard?.(request.id)
      if (creation === request) {
        creation = null
        if (activeSideId === request.id) { activeSideId = null; w().klausSideSurfaceClear?.('right') }
      }
      if (request.navigationRevision === navigationRevision) render()
    }
  })()
  return await request.promise as string | null
}

async function closeSideTask(id: string) {
  await w().klausStopVoiceChatForSession?.(id)
  return api.session.closeSideTask(id)
}

const closingTasks = new Map<string, Promise<boolean>>()
const SKIP_CLOSE_CONFIRMATION = 'klaus.skip-side-chat-close-confirmation'

function hasSubmittedTurns(id: string): boolean {
  const stream = getSessionStream(id)
  return Object.keys(stream.turnShells).length > 0 || Object.keys(stream.turnStatuses).length > 0
    || !!stream.history?.some(message => message.role === 'user')
    || stream.liveUnits.some(unit => unit.type === 'live-user')
}

async function confirmClose(id: string): Promise<boolean> {
  if (!hasSubmittedTurns(id)) return true
  try { if (w().localStorage?.getItem(SKIP_CLOSE_CONFIRMATION) === '1') return true } catch {}
  const choice = await w().klausDialog?.confirm({
    title: text('side_task_close_title'), message: text('side_task_close_message'),
    confirmText: text('side_task_close_confirm'), cancelText: text('cancel'), danger: true,
    checkbox: { label: text('side_task_close_skip') },
  })
  if (choice?.confirmed !== true) return false
  if (choice.checked) { try { w().localStorage?.setItem(SKIP_CLOSE_CONFIRMATION, '1') } catch {} }
  return true
}

function close(task: SideTask): Promise<boolean> {
  const existing = closingTasks.get(task.id)
  if (existing) return existing
  const request = closeConfirmed(task).finally(() => { closingTasks.delete(task.id) })
  closingTasks.set(task.id, request)
  return request
}

async function closeConfirmed(task: SideTask): Promise<boolean> {
  const navigation = navigationRevision
  if (!await confirmClose(task.id)) return false
  const result = await closeSideTask(task.id)
  if (result?.ok !== true) throw new Error(result?.error || text('side_task_close_failed'))
  // Free the slot + registration in chat.js so the DOM doesn't linger and
  // subsequent events for this id stop being dispatched anywhere.
  w().klausSideSurfaceRemove?.(task.id)
  knownSideIds.delete(task.id)
  unreadSideIds.delete(task.id)
  placements.delete(task.id)
  if (navigation !== navigationRevision) return true
  if (leftSideId === task.id) { leftSideId = null; w().klausSideSurfaceShowParent?.() }
  tasks.delete(task.id)
  if (activeSideId === task.id) activationRevision++
  if (activeSideId === task.id) activeSideId = null
  // Discarding the last side task leaves side-chat mode; where the panel goes
  // next is the strip's call (it falls back to the Monitor tab), so this only
  // clears the shared surface.
  if (tasks.size === 0) { exitPanel(); return true }
  render()
  return true
}

// Leave side-chat mode: clear the shared side surface and drop the active-task
// state. The panel itself stays open — the strip decides which tab takes
// over (it falls back to Monitor), so the panel must not collapse from here or
// it would flash shut and immediately reopen.
function exitPanel() {
  activeSideId = null
  w().klausSideSurfaceClear?.('right')
  render()
  saveStateFor(currentId())
}

async function setActive(sideId: string) {
  if (placements.get(sideId) === 'left') {
    const navigation = navigationRevision
    const owner = currentId()
    leftSideId = sideId
    try { await w().klausSideSurfaceActivate?.(sideId, 'left') }
    catch (error) {
      if (navigation === navigationRevision && leftSideId === sideId) throw error
      return
    }
    if (navigation !== navigationRevision || leftSideId !== sideId) return
    render()
    saveStateFor(owner)
    return
  }
  const revision = ++activationRevision
  const navigation = navigationRevision
  const previousSideId = activeSideId
  activeSideId = sideId
  expiredSessionId = null
  try {
    // Bind before exposing the composer; a TTL renewal must not keep it on the old tab.
    const activated = w().klausSideSurfaceActivate?.(sideId)
    render()
    saveStateFor(currentId())
    await activated
    if (revision !== activationRevision || navigation !== navigationRevision) return
    if (tasks.has(sideId)) {
      void api.session.touchSideTask(sideId).then((touched: { ok?: boolean; error?: string }) => {
        if (revision !== activationRevision || navigation !== navigationRevision || activeSideId !== sideId) return
        if (touched?.ok !== true) {
          tasks.delete(sideId)
          w().klausSideSurfaceRemove?.(sideId)
          render()
          showError(new Error(touched?.error || text('side_task_expired')))
        }
      }).catch((error: unknown) => {
        if (revision === activationRevision && navigation === navigationRevision && activeSideId === sideId) showError(error)
      })
    }
  } catch (error) {
    if (revision !== activationRevision || navigation !== navigationRevision) return
    activeSideId = previousSideId && tasks.has(previousSideId) ? previousSideId : null
    if (activeSideId) w().klausSideSurfaceActivate?.(activeSideId)
    else w().klausSideSurfaceClear?.('right')
    render()
    throw error
  }
}

const knownSideIds = new Set<string>()
const unreadSideIds = new Set<string>()

function sideIsVisible(id: string): boolean {
  return document.visibilityState !== 'hidden' && (placements.get(id) === 'left'
    ? id === leftSideId : id === activeSideId && panelOpen())
}

// The transcript owns messages; the tab mirrors its working and unread state.
function onEngineEvent(event: { sessionId?: string; type?: string; title?: string } | null) {
  const sid = event?.sessionId
  const title = event?.title
  if (sid && event?.type === 'session_title_updated' && typeof title === 'string' && (tasks.has(sid) || familyRead)) {
    titleUpdates.set(sid, { revision: ++titleRevision, title })
    if (tasks.has(sid)) {
      Object.assign(tasks.get(sid)!, { title, initialTitleIndex: null })
      render()
    }
  }
  if (sid && event?.type === 'user_message') {
    readyParents.add(sid)
    if (sid === parentId) { parentReady = true; render() }
  }
  if (!sid || !knownSideIds.has(sid)) return
  if (event?.type === 'done' && !sideIsVisible(sid)) unreadSideIds.add(sid)
  if (tasks.has(sid) && ['user_message', 'session_runtime_status', 'done', 'interrupted', 'api_error'].includes(event?.type || '')) render()
  if (sid === activeSideId && (event?.type === 'done' || event?.type === 'interrupted')) {
    refresh(currentId()).catch((error: unknown) => w().showToast?.(String((error as any)?.message || error)))
  }
}

// ── Render (tab descriptors go to the strip; body handled here) ────────
function render() {
  if (!panel) return
  const pending = pendingPanel()
  const pendingActive = pending?.id === activeSideId
  const expired = !!activeSideId && !pendingActive && !tasks.has(activeSideId)
  if (expired) expiredSessionId = activeSideId

  // Hand the family to the strip in creation order, with per-task attention.
  const ordered = [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt)
  if (activeSideId && sideIsVisible(activeSideId)) unreadSideIds.delete(activeSideId)
  if (leftSideId && sideIsVisible(leftSideId)) unreadSideIds.delete(leftSideId)
  const titleOf = (task: SideTask) => task.initialTitleIndex != null ? defaultTitle(task.initialTitleIndex) : task.title ?? text('side_task_untitled')
  const tabs = ordered.map(task => ({
    id: task.id,
    title: titleOf(task),
    badge: '', running: getSessionStream(task.id).running, unread: unreadSideIds.has(task.id), placement: placements.get(task.id) || 'right',
  }))
  if (pending) tabs.push({ id: pending.id, title: defaultTitle(pending.titleIndex), badge: '', running: false, unread: false, placement: 'right' })
  w().KlausPanelTabs?.syncSideTasks?.(tabs, activeSideId, leftSideId)
  panel.setAttribute('aria-busy', String(!!pendingActive))

  // Body: the shared transcript + composer show when a side task is active;
  // otherwise the expired banner or the empty hint takes their place.
  const hasActive = !!activeSideId && tasks.has(activeSideId)
  if (expiredEl) expiredEl.hidden = !expired
  if (messagesEl) messagesEl.hidden = !hasActive && !pendingActive
  if (composerHost) composerHost.hidden = !hasActive && !pendingActive
  if (emptyEl) {
    emptyEl.hidden = hasActive || pendingActive || expired
    if (!emptyEl.hidden) emptyEl.textContent = addHint()
  }

  // Side-rail entry mirrors the create gate by being PRESENT or ABSENT: the
  // markup ships it hidden and it appears once the parent turn lands. A greyed
  // button plus a tooltip explaining why it cannot be used is noise on a rail
  // this narrow, and the `+` menu reads the same gate to decide whether to list
  // the entry at all, so the two surfaces are never out of step.
  if (newButton) {
    newButton.hidden = !canCreate()
    // Named after the surface, like its `+` menu entry and its tab label: the
    // button itself already reads as "create", so the label doesn't repeat it.
    newButton.setAttribute('aria-label', text('side_task_untitled'))
  }
}

function defaultTitle(index: number) {
  const label = text('side_task_untitled')
  return index === 1 ? label : `${label} ${index}`
}

function addHint() {
  if (!parentId || !parentReady) return text('side_task_empty_hint')
  return text('side_task_untitled')
}

// ── Sync with the main session's side-task family ────────────────────────
function isUnsupportedHistoryPageError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /unsupported|unknown\s+channel|not\s+allowed|not\s+found.*session:history-page/i.test(message)
}

async function readParentHistorySummary(sessionId: string): Promise<any> {
  if (typeof api.session.historyPage === 'function') {
    try {
      return await api.session.historyPage(sessionId, { limit: 1, itemsView: 'summary' })
    } catch (error) {
      if (!isUnsupportedHistoryPageError(error)) throw error
    }
  }
  return api.session.history(sessionId)
}

async function parentHasUserMessage(sessionId: string): Promise<boolean> {
  if (readyParents.has(sessionId)) return true
  const loaded = w().klausSideTaskHasUserMessage?.(sessionId)
  if (loaded === true) { readyParents.add(sessionId); return true }
  if (loaded === false) return false
  const existing = eligibilityReads.get(sessionId)
  if (existing) return existing
  const request = (async () => {
    const raw = await readParentHistorySummary(sessionId)
    const history: Array<{ role?: string }> = Array.isArray(raw) ? raw : (raw?.messages ?? [])
    if (history.some(message => message?.role === 'user')) readyParents.add(sessionId)
    return readyParents.has(sessionId)
  })().finally(() => { if (eligibilityReads.get(sessionId) === request) eligibilityReads.delete(sessionId) })
  eligibilityReads.set(sessionId, request)
  return request
}

function refresh(sessionId: string | null): Promise<void> {
  const reading = refreshFamily(sessionId)
  familyRead = reading
  void reading.then(() => { if (familyRead === reading) familyRead = null }, () => { if (familyRead === reading) familyRead = null })
  return reading
}

async function refreshFamily(sessionId: string | null) {
  const sequence = ++refreshSequence
  const titlesAtStart = titleRevision
  if (!sessionId) {
    leftSideId = null
    parentId = null
    parentReady = false
    tasks.clear()
    familyNavigationRevision = navigationRevision
    if (activeSideId) { activeSideId = null; w().klausSideSurfaceClear?.() }
    render()
    return
  }
  const known = w().getKnownSessionInfo?.(sessionId)
  if (known?.engine && known.engine !== 'klaus' && !tasks.has(sessionId)) {
    parentId = null
    parentReady = false
    tasks.clear()
    familyNavigationRevision = navigationRevision
    if (activeSideId) { activeSideId = null; w().klausSideSurfaceClear?.() }
    render()
    return
  }
  const knownTask = tasks.get(sessionId)
  // A side task is listed by its PARENT id. When the active session is a side
  // task we already track, query its parent's family — never the side task's
  // own id (the backend matches it against no parent and returns empty).
  const listParent = knownTask ? knownTask.parentSessionId : sessionId
  const listed: SideTask[] = await api.session.listSideTasks(listParent)
  if (!Array.isArray(listed)) throw new Error(text('side_task_load_failed'))
  if (sequence !== refreshSequence) return
  const nextParent = listed.find(task => task.id === sessionId)?.parentSessionId || listed[0]?.parentSessionId || (knownTask ? listParent : sessionId)
  // Eligibility is monotonic after the first user message. Reuse the transcript
  // store before asking the host for a summary page solely for this gate. If the
  // parent's history cannot be read right now (missing, deleted, or offline),
  // keep the rail gate closed without popping a modal over the main transcript's
  // own load-failure banner.
  let ready = false
  try {
    ready = await parentHasUserMessage(nextParent)
  } catch {
    ready = false
  }
  if (sequence !== refreshSequence) return
  const familyChanged = nextParent !== parentId || familyNavigationRevision !== navigationRevision
  const saved = familyChanged ? stateBySession.get(sessionId) : undefined
  tasks.clear()
  for (const task of listed) {
    const updated = titleUpdates.get(task.id)
    prepareEphemeralSessionStream(task.id)
    knownSideIds.add(task.id)
    tasks.set(task.id, updated && updated.revision > titlesAtStart ? { ...task, title: updated.title, initialTitleIndex: null } : task)
  }
  for (const id of titleUpdates.keys()) if (!tasks.has(id)) titleUpdates.delete(id)
  parentId = nextParent
  parentReady = ready || readyParents.has(nextParent)
  if (familyChanged) {
    // Restore both selections before publishing the new family generation. A
    // navigation during async surface activation must save a complete snapshot.
    if (!pendingPanel() && saved?.activeSideId && tasks.has(saved.activeSideId)) activeSideId = saved.activeSideId
    leftSideId = saved?.leftSideId && tasks.has(saved.leftSideId) ? saved.leftSideId : null
  }
  familyNavigationRevision = navigationRevision
  if (familyChanged) {
    // The main session (family) changed — the previously-open side task belongs
    // to the old family; reset to the new family instead of mistaking the
    // switch for an expiry.
    expiredSessionId = null
    if ((!activeSideId || !tasks.has(activeSideId)) && activeSideId !== pendingPanel()?.id) {
      activeSideId = null
      w().klausSideSurfaceClear?.('right')
    }
    // Restore whatever side task was open last time we were on this parent.
    // restoreArtifactsPanelForChatView (in chat.js) already put the panel
    // back in side-chat mode; here we activate the remembered tab so its
    // transcript actually paints.
    if (!pendingPanel() && saved?.activeSideId && tasks.has(saved.activeSideId)) {
      void setActive(saved.activeSideId).catch(showError)
    }
    if (saved?.leftSideId && tasks.has(saved.leftSideId)) void setActive(saved.leftSideId).catch(showError)
  } else if (activeSideId && activeSideId !== pendingPanel()?.id && !tasks.has(activeSideId) && panelOpen()) {
    // Same family, but the open side task vanished from the listing: it was
    // closed elsewhere or swept by the idle TTL. Free its slot too so we
    // don't leak a DOM the user can never reach.
    expiredSessionId = activeSideId
    w().klausSideSurfaceRemove?.(activeSideId)
  }
  if (leftSideId && !tasks.has(leftSideId)) {
    w().klausSideSurfaceRemove?.(leftSideId)
    leftSideId = null
    w().klausSideSurfaceShowParent?.()
  }
  render()
}

// ── Wiring ────────────────────────────────────────────────────────────────
newButton?.addEventListener('click', () => openFromRail().catch(showError))
recreateBtn?.addEventListener('click', () => create().catch(showError))

window.addEventListener('klaus:session-change', (event) => {
  // Snapshot the outgoing session's state so switching back later can
  // restore the same side tab / panel visibility. Must run BEFORE refresh
  // resets activeSideId / tasks for the new family.
  if (parentId && familyNavigationRevision === navigationRevision) saveStateFor(parentId)
  const revision = ++navigationRevision
  const sessionId = (event as CustomEvent).detail?.sessionId ?? null
  cancelPending()
  activeSideId = null
  leftSideId = null
  w().klausSideSurfaceClear?.()
  void refresh(sessionId).catch(error => {
    if (revision === navigationRevision && sessionId === currentId()) showError(error)
  })
})
// The rail button's label/tooltip is written from JS, so the DOM walk in
// applyI18n cannot reach it: without this it kept the previous language's
// wording until the next unrelated render.
window.addEventListener('klaus:lang-change', () => render())
document.addEventListener?.('visibilitychange', () => render())

;(window as any).KlausSideTasks = {
  find,
  getTitle: (id: string): string | undefined => {
    const task = tasks.get(id)
    return task ? (task.initialTitleIndex != null ? defaultTitle(task.initialTitleIndex) : task.title ?? text('side_task_untitled')) : undefined
  },
  refresh,
  onEngineEvent,
  openFromRail,
  getActiveSideId: (placement: SidePlacement = 'right') => {
    const id = placement === 'left' ? leftSideId : activeSideId
    return id && tasks.has(id) ? id : null
  },
  // The strip renders the `+` menu; whether a side-task entry belongs in it at
  // all, and what creating one does, live here.
  canCreate,
  create,
  // Called by the strip when a side-task tab is clicked or closed.
  activateById: async (sideId: string) => {
    if (pendingPanel()?.id === sideId) { w().openArtifactsPanel?.('side-chat'); return }
    if (!tasks.has(sideId)) return
    cancelPending()
    if (placements.get(sideId) !== 'left') w().openArtifactsPanel?.('side-chat')
    await setActive(sideId)
  },
  moveTo: async (sideId: string, placement: SidePlacement) => {
    if (!tasks.has(sideId) || !['left', 'right'].includes(placement)) return false
    const navigation = navigationRevision
    placements.set(sideId, placement)
    await w().klausSideSurfaceMove?.(sideId, placement)
    if (navigation !== navigationRevision || !tasks.has(sideId)) return false
    if (placement === 'left') {
      leftSideId = sideId
      if (activeSideId === sideId) {
        activeSideId = [...tasks.keys()].find(id => id !== sideId && placements.get(id) !== 'left') ?? null
        if (activeSideId) await w().klausSideSurfaceActivate?.(activeSideId, 'right')
        else w().klausSideSurfaceClear?.('right')
      }
    } else {
      if (leftSideId === sideId) { leftSideId = null; w().klausSideSurfaceShowParent?.() }
      activeSideId = sideId
      w().openArtifactsPanel?.('side-chat')
    }
    render()
    saveStateFor(currentId())
    return true
  },
  showParent: () => { leftSideId = null; w().klausSideSurfaceShowParent?.(); render(); saveStateFor(currentId()) },
  placementOf: (id: string): SidePlacement => placements.get(id) || 'right',
  // A queued request always starts in a fresh side conversation with the same parent context.
  createForQueued: async (sourceSessionId: string): Promise<string | null> => {
    if (sourceSessionId !== currentId()) return null
    const navigation = navigationRevision
    await (familyRead ?? refresh(sourceSessionId))
    if (sourceSessionId !== currentId() || navigation !== navigationRevision || creation) return null
    const sideId = await create()
    return sourceSessionId === currentId() && navigation === navigationRevision ? sideId : null
  },
  // Reuse a visible side tab in panel/strip order before starting another fork.
  askWithSelection: async (text: string): Promise<boolean> => {
    text = text.trim()
    if (!text) return false
    const sessionId = currentId()
    const navigation = navigationRevision
    if (!pendingPanel() && familyNavigationRevision !== navigation) {
      await (familyRead ?? refresh(sessionId))
      if (sessionId !== currentId() || navigation !== navigationRevision) return false
    }
    const pending = pendingPanel()
    const panels: SideTaskQuotePanel[] = w().KlausPanelTabs?.sideTaskQuotePanels?.() || []
    const existing = selectSideTaskQuoteTarget(panels, id => {
      if (pending?.id === id) return true
      const task = tasks.get(id)
      return familyNavigationRevision === navigation && !!task && (task.sideTaskStatus == null || task.sideTaskStatus === 'active')
    })
    let target: string | null = null
    if (existing && pending?.id === existing) {
      w().openArtifactsPanel?.('side-chat')
      activeSideId = existing
      w().klausSideComposerPrepare?.(pending.id, pending.sessionId)
      render()
      w().klausSideComposerAddSelection?.(text)
      // The pending draft owns the quote while its opening/fork resolves.
      await pending.promise
      return sessionId === currentId() && navigation === navigationRevision
        && !pending.cancelled && !!pending.resolvedSideId && activeSideId === pending.resolvedSideId
        && tasks.has(activeSideId) && w().klausSideSurfaceSessionId?.() === activeSideId && panelOpen()
    } else if (existing) {
      cancelPending()
      w().openArtifactsPanel?.('side-chat')
      await setActive(existing)
      target = existing
    } else if (canCreate() || (creation && requestIsCurrent(creation))) {
      const created = create()
      // The client draft exists synchronously; quoting does not wait for the fork.
      if (pendingPanel()?.id === activeSideId) {
        w().klausSideComposerAddSelection?.(text)
        target = await created
        return !!target && sessionId === currentId() && navigation === navigationRevision && activeSideId === target
          && w().klausSideSurfaceSessionId?.() === target && panelOpen()
      }
      target = await created
    } else {
      return false
    }
    if (!target || sessionId !== currentId() || navigation !== navigationRevision || activeSideId !== target
      || !tasks.has(target) || w().klausSideSurfaceSessionId?.() !== target || !panelOpen()) return false
    w().klausSideComposerAddSelection?.(text)
    return true
  },
  closeById: async (sideId: string) => {
    const pending = pendingPanel()
    if (pending?.id === sideId) {
      const previous = pending.previousSideId
      cancelPending()
      if (previous && tasks.has(previous)) await setActive(previous)
      else exitPanel()
      return
    }
    const task = tasks.get(sideId)
    if (!task) return
    return close(task)
  },
  // Consulted synchronously by chat.js's restoreArtifactsPanelForChatView so
  // the panel keeps its side-chat mode across session switches instead of
  // snapping back to 'monitor' every time.
  wasSideChatOpenFor: (sessionId: string) => !!stateBySession.get(sessionId)?.wasOpen,
}
