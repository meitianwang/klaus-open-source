import { createRoot } from 'react-dom/client'
import { Fragment, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  inspectMemoryIndexBudget,
  type MemoryIndexBudget,
} from '../../../../contracts/memory-index-budget'
import { useT } from '../../i18n'
import { formatMemoryIndexBudgetCompactMeta } from '../../i18n/memory-index-budget-messages'
import { Icon } from '../../components/Icon'
import { CRON_PAGE_RELOAD_EVENT, confirmDeleteCronTask, cronRunErrorText, sortTasksFlat, type CronStatus, type CronTask, type CronRun } from '../../pages/cron/data'
import { isChannelConfigured, type ChannelPresentationState } from '../../pages/channels/channel-state'
import { MEMORY_DREAM_EVENT, getSelectedMemoryFile, normalizeMemorySelectionKey, selectMemoryFile, subscribeMemorySelection, getCurrentDream, type DreamRun } from '../../pages/memory/data'
import '../../pages/team-collaboration/i18n'
import { COLLABORATION_REFRESH, allPages, request as collaborationRequest, useCollaborationRoute, type CollaborationProject } from '../../pages/team-collaboration/data'
import { FriendAvatar } from '../../pages/friends/FriendsDialog'
import { BotAvatar, BotGroupAvatar } from '../../pages/bots/BotAvatar'
import {
  computeBotMetrics,
  computeGroupWaitingCount,
  confirmAndDeleteBot,
  confirmAndDissolveBotGroup,
  openBotCreateView,
  openBotGroupCreateView,
  openBotGroupRoom,
  openBotGroupSettingsInPanel,
  openBotHomeChat,
  openBotOverlaySubMode,
  refreshBotGroupsList,
  refreshBotsList,
  reorderBotGroupsList,
  reorderBotsList,
  updateBotGroupProfile,
  updateBotProfile,
  useBotsState,
} from '../../pages/bots/store'
import { friendDisplayName } from '../../pages/friends/display-name'
import type { SessionInfo } from '../engine-events'
import { startGuestSignin } from './guest-signin'
import { InlineRenameInput, useInlineRenameForRow } from './inline-rename'
import type { PrimaryRailSection } from './rail-navigation'
import sidebarStyles from './sidebar.module.css'
import styles from './secondary-module-panes.module.css'

export const RAIL_SECTION_CHANGE_EVENT = 'klaus:rail-section-change'
export const CRON_SIDEBAR_SYNC_EVENT = 'klaus:cron-sidebar-sync'
export const CRON_SIDEBAR_ACTION_EVENT = 'klaus:cron-sidebar-action'
export const CRON_SIDEBAR_SESSIONS_EVENT = 'klaus:cron-sidebar-sessions'
export const CRON_SIDEBAR_SELECT_EMPTY_EVENT = 'klaus:cron-sidebar-select-empty'
export const CHANNELS_SIDEBAR_SYNC_EVENT = 'klaus:channels-sidebar-sync'
export const CHANNELS_SIDEBAR_OPEN_EVENT = 'klaus:channels-sidebar-open'
export const CHANNELS_SIDEBAR_SESSIONS_EVENT = 'klaus:channels-sidebar-sessions'
export const CHANNELS_SIDEBAR_SELECT_EMPTY_EVENT = 'klaus:channels-sidebar-select-empty'
export const MEMORY_SIDEBAR_SYNC_EVENT = 'klaus:memory-sidebar-sync'
export const MEMORY_SIDEBAR_FILTER_EVENT = 'klaus:memory-sidebar-filter'
export const FRIENDS_SIDEBAR_SYNC_EVENT = 'klaus:friends-sidebar-sync'
export const FRIENDS_SIDEBAR_ACTION_EVENT = 'klaus:friends-sidebar-action'
export const FRIENDS_SIDEBAR_SESSIONS_EVENT = 'klaus:friends-sidebar-sessions'
export const SIDEBAR_REVEAL_SESSION_EVENT = 'klaus:sidebar-reveal-session'
export interface PendingSidebarReveal {
  module: 'chats' | 'bots' | 'channels' | 'friends' | 'cron'
  sessionId: string
}

function flushPendingSidebarScroll(module: PendingSidebarReveal['module']): boolean {
  const state = window as Window & { __klausPendingSidebarReveal?: PendingSidebarReveal | null }
  const pending = state.__klausPendingSidebarReveal
  if (pending?.module !== module) return false
  const rows = document.getElementById('sidebar-secondary')?.querySelectorAll<HTMLElement>('[data-session-id]')
  const hit = Array.from(rows ?? []).find(row => row.dataset.sessionId === pending.sessionId)
  if (!hit) return false
  state.__klausPendingSidebarReveal = null
  hit.scrollIntoView?.({ block: 'nearest' })
  return true
}

function listenForSidebarReveal(
  module: PendingSidebarReveal['module'],
  reveal: (sessionId: string) => boolean,
) {
  const state = window as Window & { __klausPendingSidebarReveal?: PendingSidebarReveal | null }
  const consume = (event?: Event) => {
    const detail = (event as CustomEvent<PendingSidebarReveal> | undefined)?.detail
    if (detail?.module === module) state.__klausPendingSidebarReveal = detail
    const request = detail?.module === module ? detail : state.__klausPendingSidebarReveal
    if (request?.module !== module || !reveal(request.sessionId)) return
    if (!flushPendingSidebarScroll(module)) {
      requestAnimationFrame(() => {
        if (!flushPendingSidebarScroll(module)) requestAnimationFrame(() => { flushPendingSidebarScroll(module) })
      })
    }
  }
  consume()
  window.addEventListener(SIDEBAR_REVEAL_SESSION_EVENT, consume)
  return { consume, dispose: () => window.removeEventListener(SIDEBAR_REVEAL_SESSION_EVENT, consume) }
}

export const FRIENDS_SIDEBAR_SELECT_EMPTY_EVENT = 'klaus:friends-sidebar-select-empty'

interface CronSyncState {
  tasks: CronTask[]
  status: CronStatus
  statusFilter?: 'all' | 'enabled' | 'paused'
  selectedId?: string
  emptyTaskId?: string | null
}

export interface CronSessionItem {
  runId?: number
  id: string
  taskId: string
  title: string
  updatedAt: number
  unread: boolean
  working: boolean
  waitingInput: boolean
}

export interface CronSessionsSnapshot {
  tasks?: CronTask[]
  sessionsByTask: Record<string, CronSessionItem[]>
  orphanSessions: CronSessionItem[]
  activeSessionId: string | null
  inSetupView: boolean
}

export interface ChannelRowMeta {
  id: string
  label: string
  icon: string
  requiredKeys: string[]
}

export interface ChannelSessionItem {
  id: string
  channelId: string
  title: string
  updatedAt: number
  unread: boolean
  unreadCount?: number
  working: boolean
  waitingInput?: boolean
}

export function sumChannelUnreadCount(
  sessions: readonly Pick<ChannelSessionItem, 'unread' | 'unreadCount'>[],
): number {
  let total = 0
  for (const item of sessions) {
    const count = typeof item.unreadCount === 'number' ? item.unreadCount : (item.unread ? 1 : 0)
    if (count > 0) total += count
  }
  return total
}

export function formatChannelUnreadBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null
  const whole = Math.floor(count)
  return whole > 99 ? '99+' : String(whole)
}

export interface ChannelSessionsSnapshot {
  sessionsByChannel: Record<string, ChannelSessionItem[]>
  activeSessionId: string | null
  inSetupView: boolean
}

// Keep icon filenames byte-identical to buildChannelDefs() in ChannelsPage.tsx.
export const CHANNEL_ROWS: readonly ChannelRowMeta[] = [
  { id: 'wechat', label: 'WeChat', icon: 'wechat-icon.png', requiredKeys: [] },
  { id: 'wecom', label: 'WeCom', icon: 'wecom-icon.png', requiredKeys: ['bot_id', 'secret'] },
  { id: 'qq', label: 'QQ', icon: 'qq-icon.png', requiredKeys: ['app_id', 'client_secret'] },
  { id: 'feishu', label: 'Feishu / Lark', icon: 'feishu.png', requiredKeys: ['app_id', 'app_secret'] },
  { id: 'dingtalk', label: 'DingTalk', icon: 'dingtalk.png', requiredKeys: ['client_id', 'client_secret'] },
  { id: 'telegram', label: 'Telegram', icon: 'telegram-icon.png', requiredKeys: ['bot_token'] },
  { id: 'discord', label: 'Discord', icon: 'discord-icon.svg', requiredKeys: ['bot_token'] },
  { id: 'whatsapp', label: 'WhatsApp', icon: 'whatsapp-icon.png', requiredKeys: [] },
]

export interface MemorySidebarFileEntry {
  path: string
  title: string
  hook: string
}

export function parseMemoryIndexMarkdown(markdown: string, dirPrefix = ''): MemorySidebarFileEntry[] {
  const entries: MemorySidebarFileEntry[] = []
  const seen = new Set<string>()
  const normalizedPrefix = dirPrefix ? `${dirPrefix.replace(/\/+$/, '')}/` : ''
  for (const line of markdown.split('\n')) {
    const bullet = line.match(/^\s*[-*]\s+(.+)$/)?.[1]
    if (!bullet) continue
    const links = [...bullet.matchAll(/\[([^\]]+)\]\(([^)\s#]+\.md)(?:#[^)\s]*)?\)/g)]
    const last = links.at(-1)
    if (!last) continue
    const hook = bullet.slice(last.index! + last[0].length).match(/^\s*[—–-]\s*(.+)$/)?.[1].trim() ?? ''
    for (const [, label, rawPath] of links) {
      const relPath = rawPath.replace(/^\.\//, '')
      if (!relPath || relPath.includes('..') || /^(?:[\w+.-]+:|\/)|\\/.test(relPath) || /^MEMORY\.md$/i.test(relPath)) continue
      const path = `${normalizedPrefix}${relPath}`
      if (seen.has(path)) continue
      seen.add(path)
      entries.push({ path, title: label.trim(), hook })
    }
  }
  return entries
}

export function stripChannelTitlePrefix(title: string, channelLabel: string): string {
  const trimmed = (title || '').trim()
  const prefix = `${channelLabel} · `
  if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
    return trimmed.slice(prefix.length).trim()
  }
  return trimmed
}

export function formatCronSessionTitle(session: Pick<SessionInfo, 'createdAt' | 'updatedAt'>): string {
  const timestampMs = session.createdAt || session.updatedAt
  const date = new Date(timestampMs)
  if (!Number.isFinite(date.getTime()) || timestampMs <= 0) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

type SidebarRun = Pick<CronRun, 'taskId' | 'sessionId' | 'startedAt'> & { id: number }

export function cronHistoryRows(task: CronTask, sessions: CronSessionItem[], runs: SidebarRun[]) {
  const bySession = new Map<string, SidebarRun[]>()
  const seen = new Set<number>()
  for (const run of runs) {
    if (run.taskId !== task.id || !run.sessionId || !Number.isSafeInteger(run.id) || seen.has(run.id)) continue
    seen.add(run.id)
    const rows = bySession.get(run.sessionId) ?? []
    rows.push(run)
    bySession.set(run.sessionId, rows)
  }
  // Only the live session catalog can authorize a navigable row. Pruned
  // histories retain a single session fallback, including legacy chats.
  const uniqueSessions = new Map(sessions.map(session => [session.id, session]))
  return [...uniqueSessions.values()].flatMap(session => {
    const history = bySession.get(session.id)
    if (!history || (!task.reuseSession && history.length === 1)) return [session]
    history.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || b.id - a.id)
    return history.map((run, index) => ({
      ...session,
      runId: run.id,
      updatedAt: run.startedAt || 0,
      title: formatCronSessionTitle({ createdAt: run.startedAt, updatedAt: 0 }),
      working: index === 0 && session.working,
      unread: index === 0 && session.unread,
      waitingInput: index === 0 && session.waitingInput,
    }))
  }).sort((a, b) => b.updatedAt - a.updatedAt || (b.runId ?? 0) - (a.runId ?? 0))
}

function readInitialCronSessionsSnapshot(): CronSessionsSnapshot {
  const cached = (window as unknown as { __klausCronSidebarSessions?: CronSessionsSnapshot }).__klausCronSidebarSessions
  return cached || { sessionsByTask: {}, orphanSessions: [], activeSessionId: null, inSetupView: true }
}

function readInitialChannelSessionsSnapshot(): ChannelSessionsSnapshot {
  const cached = (window as unknown as { __klausChannelSidebarSessions?: ChannelSessionsSnapshot }).__klausChannelSidebarSessions
  return cached || { sessionsByChannel: {}, activeSessionId: null, inSetupView: true }
}

const ORPHAN_CRON_GROUP_ID = '__removed_cron_tasks__'

type ModuleSidebarGroupScope = 'cron' | 'channels' | 'friends'
type ModuleGroupExpansionMap = Record<string, boolean>
type ModuleExpansionState = { expansion: ModuleGroupExpansionMap; lastActiveChatId: string | null | undefined }

export function parseModuleGroupExpansionMap(raw: unknown): ModuleGroupExpansionMap {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return {} }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === 'boolean'))
}

export function isModuleGroupOpen(map: Readonly<ModuleGroupExpansionMap>, groupId: string, hasSessions: boolean, openEmptyGroupId?: string | null): boolean {
  if (!hasSessions) return openEmptyGroupId === groupId
  return typeof map[groupId] === 'boolean' ? map[groupId] : true
}

export function toggleModuleGroupExpansion(map: Readonly<ModuleGroupExpansionMap>, groupId: string): ModuleGroupExpansionMap {
  return { ...map, [groupId]: !isModuleGroupOpen(map, groupId, true) }
}

export function revealModuleGroupExpansion(map: Readonly<ModuleGroupExpansionMap>, groupId: string): ModuleGroupExpansionMap {
  return map[groupId] === false ? { ...map, [groupId]: true } : map
}

export function reconcileModuleExpansionOnSessions(state: ModuleExpansionState, activeChatId: string | null, ownerGroupId: string | undefined): ModuleExpansionState {
  const shouldReveal = state.lastActiveChatId !== undefined && activeChatId && activeChatId !== state.lastActiveChatId && ownerGroupId
  return {
    expansion: shouldReveal ? revealModuleGroupExpansion(state.expansion, ownerGroupId) : state.expansion,
    lastActiveChatId: activeChatId,
  }
}

function createModuleExpansionStore(scope: ModuleSidebarGroupScope) {
  const key = `klaus_${scope}_group_expansion_v1`
  const listeners = new Set<() => void>()
  let state: ModuleExpansionState | undefined
  let lastProcessedDetail: object | undefined
  const read = (): ModuleExpansionState => {
    if (!state) {
      let expansion: ModuleGroupExpansionMap = {}
      try { expansion = parseModuleGroupExpansionMap(window.localStorage.getItem(key)) } catch {}
      state = { expansion, lastActiveChatId: undefined }
    }
    return state
  }
  const update = (next: ModuleExpansionState) => {
    const changed = read().expansion !== next.expansion
    state = next
    if (!changed) return
    try { window.localStorage.setItem(key, JSON.stringify(next.expansion)) } catch {}
    listeners.forEach(listener => listener())
  }
  return {
    getSnapshot: () => read().expansion,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    toggle(groupId: string) { update({ ...read(), expansion: toggleModuleGroupExpansion(read().expansion, groupId) }) },
    reveal(groupId: string) { update({ ...read(), expansion: revealModuleGroupExpansion(read().expansion, groupId) }) },
    reconcile(detail: object, activeId: string | null, owner: string | undefined) {
      if (detail === lastProcessedDetail) return
      lastProcessedDetail = detail
      update(reconcileModuleExpansionOnSessions(read(), activeId, owner))
    },
    reset() {
      state = undefined
      lastProcessedDetail = undefined
      try { window.localStorage.removeItem(key) } catch {}
      listeners.forEach(listener => listener())
    },
  }
}

const moduleExpansionStores = {
  cron: createModuleExpansionStore('cron'),
  channels: createModuleExpansionStore('channels'),
  friends: createModuleExpansionStore('friends'),
}

function useModuleGroupExpansion(scope: ModuleSidebarGroupScope) {
  const store = moduleExpansionStores[scope]
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}

function toggleScopedModuleGroup(scope: ModuleSidebarGroupScope, groupId: string) {
  moduleExpansionStores[scope].toggle(groupId)
}

function revealScopedModuleGroup(scope: ModuleSidebarGroupScope, groupId: string) {
  moduleExpansionStores[scope].reveal(groupId)
}

export function resetModuleGroupExpansionForTests(): void {
  Object.values(moduleExpansionStores).forEach(store => store.reset())
}

function findCronGroup(snap: CronSessionsSnapshot, sessionId: string) {
  return Object.entries(snap.sessionsByTask).find(([, rows]) => rows.some(row => row.id === sessionId))?.[0] ?? (snap.orphanSessions.some(row => row.id === sessionId) ? ORPHAN_CRON_GROUP_ID : undefined)
}

function reconcileCronExpansion(detail: CronSessionsSnapshot) {
  const activeId = detail.inSetupView ? null : detail.activeSessionId
  moduleExpansionStores.cron.reconcile(detail, activeId, activeId ? findCronGroup(detail, activeId) : undefined)
}

function SecondarySessionSubRow({
  sessionId,
  rowKey,
  title,
  editableTitle,
  active,
  dotClassName,
  onSelect,
}: {
  sessionId: string
  rowKey: string
  title: string
  editableTitle?: string
  active: boolean
  dotClassName: string | null
  onSelect: () => void
}) {
  const activeRename = useInlineRenameForRow(sessionId, rowKey)
  if (activeRename) {
    return (
      <div
        data-session-id={sessionId}
        data-rename-row-key={rowKey}
        className={`${styles.subRow} ${styles.subRowRenaming}${active ? ` ${styles.subRowActive}` : ''}`}
      >
        {dotClassName && <span className={dotClassName} aria-hidden="true" />}
        <InlineRenameInput
          key={activeRename.id}
          rename={activeRename}
          className={styles.subRowRenameInput}
        />
      </div>
    )
  }
  return (
    <button
      type="button"
      data-session-id={sessionId}
      data-rename-row-key={rowKey}
      className={`${styles.subRow}${active ? ` ${styles.subRowActive}` : ''}`}
      onClick={onSelect}
      onDoubleClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        ;(window as unknown as {
          klausStartSidebarSessionRename?: (id: string, row: HTMLElement | null, initialTitleOverride?: string) => void
        }).klausStartSidebarSessionRename?.(sessionId, e.currentTarget, editableTitle)
      }}
      onContextMenu={(e) => {
        ;(window as unknown as {
          klausShowSessionContextMenu?: (
            ev: MouseEvent,
            id: string,
            row: HTMLElement | null,
            initialTitleOverride?: string,
          ) => void
        }).klausShowSessionContextMenu?.(e.nativeEvent, sessionId, e.currentTarget, editableTitle)
      }}
    >
      {dotClassName && <span className={dotClassName} aria-hidden="true" />}
      <span className={styles.subRowTitle}>{title}</span>
    </button>
  )
}

function CronSecondaryPane() {
  const t = useT()
  const [tasks, setTasks] = useState<CronTask[]>(() => readInitialCronSessionsSnapshot().tasks ?? [])
  const [status, setStatus] = useState<CronStatus>({ nextRuns: {}, running: [] })
  const [filter, setFilter] = useState<'all' | 'enabled' | 'paused'>('all')
  const [sessionsSnap, setSessionsSnap] = useState<CronSessionsSnapshot>(readInitialCronSessionsSnapshot)
  const [selectedEmptyTaskId, setSelectedEmptyTaskId] = useState<string | null>(null)
  const [openEmptyTaskId, setOpenEmptyTaskId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ taskId: string; x: number; y: number } | null>(null)
  const expansionMap = useModuleGroupExpansion('cron')
  const [history, setHistory] = useState(new Map<string, SidebarRun[]>())
  const [selectedRun, setSelectedRun] = useState<number>()
  const historyVersion = JSON.stringify(Object.values(sessionsSnap.sessionsByTask).flat()
    .map(item => [item.id, item.working]))
  useEffect(() => {
    const api = window.klaus?.settings?.cron
    if (!api?.runs || historyVersion === '[]') return
    let disposed = false
    const load = async () => {
      const rows = new Map<string, SidebarRun[]>()
      const limit = 1000
      let offset = 0
      while (!disposed) {
        const page = await api.runs({ limit, offset }) as SidebarRun[]
        if (!Array.isArray(page)) return
        for (const { id, sessionId, taskId, startedAt } of page) {
          const group = rows.get(taskId) ?? []
          group.push({ id, sessionId, taskId, startedAt })
          rows.set(taskId, group)
        }
        offset += page.length
        if (page.length < limit) break
      }
      if (!disposed) setHistory(rows)
    }
    void load().catch(error => console.warn('Scheduled history unavailable', error))
    return () => { disposed = true }
  }, [historyVersion, tasks])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setContextMenu(null)
    }
    window.addEventListener('click', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [contextMenu])

  const loadCronState = useCallback(() => {
    const api = (window as unknown as {
      klaus?: {
        settings?: {
          cron?: {
            list?: () => Promise<CronTask[] | { tasks?: CronTask[] }>
            status?: () => Promise<CronStatus>
          }
        }
      }
    }).klaus?.settings?.cron
    void Promise.all([api?.list?.(), api?.status?.()])
      .then(([listRes, statusRes]) => {
        const list = Array.isArray(listRes) ? listRes : Array.isArray(listRes?.tasks) ? listRes.tasks : null
        if (list) setTasks(list)
        if (statusRes) setStatus(statusRes)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    let latestSnapshot = readInitialCronSessionsSnapshot()
    reconcileCronExpansion(latestSnapshot)
    loadCronState()
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<CronSyncState>).detail
      if (!detail) return
      if (Array.isArray(detail.tasks)) setTasks(detail.tasks)
      if (detail.status) setStatus(detail.status)
      if ('emptyTaskId' in detail) {
        const nextEmpty = detail.emptyTaskId ?? null
        if (!nextEmpty) setOpenEmptyTaskId(null)
        setSelectedEmptyTaskId(nextEmpty)
      }
    }
    const reveal = listenForSidebarReveal('cron', sessionId => {
      const groupId = findCronGroup(latestSnapshot, sessionId)
      if (!groupId) return false
      setFilter('all')
      setOpenEmptyTaskId(null)
      setSelectedEmptyTaskId(null)
      revealScopedModuleGroup('cron', groupId)
      return true
    })
    const onSessions = (event: Event) => {
      const detail = (event as CustomEvent<CronSessionsSnapshot>).detail
      if (!detail) return
      if (Array.isArray(detail.tasks) && detail.tasks.length > 0) {
        setTasks(prev => prev.length > 0 ? prev : detail.tasks!)
      }
      latestSnapshot = detail
      reconcileCronExpansion(detail)
      setSessionsSnap(detail)
      reveal.consume()
      if (!detail.inSetupView) {
        setOpenEmptyTaskId(null)
        setSelectedEmptyTaskId(null)
      }
    }
    window.addEventListener(CRON_SIDEBAR_SYNC_EVENT, onSync)
    window.addEventListener(CRON_SIDEBAR_SESSIONS_EVENT, onSessions)
    return () => {
      reveal.dispose()
      window.removeEventListener(CRON_SIDEBAR_SYNC_EVENT, onSync)
      window.removeEventListener(CRON_SIDEBAR_SESSIONS_EVENT, onSessions)
    }
  }, [loadCronState])

  useEffect(() => {
    const unsubscribe = (window as any).klaus?.on?.appPreferencesChanged?.((payload?: { key?: string }) => {
      if (payload?.key === 'cron') void loadCronState()
    })
    return () => { unsubscribe?.() }
  }, [loadCronState])
  useEffect(() => {
    if (openEmptyTaskId && openEmptyTaskId !== ORPHAN_CRON_GROUP_ID && !tasks.some(task => task.id === openEmptyTaskId)) setOpenEmptyTaskId(null)
    if (selectedEmptyTaskId && !tasks.some(task => task.id === selectedEmptyTaskId)) setSelectedEmptyTaskId(null)
  }, [tasks, openEmptyTaskId, selectedEmptyTaskId])

  useEffect(() => { flushPendingSidebarScroll('cron') }, [tasks, sessionsSnap, expansionMap, openEmptyTaskId, filter])

  const enabledCount = tasks.filter(task => !!task.enabled).length
  const setupNavActive = sessionsSnap.inSetupView && !selectedEmptyTaskId

  const openSetupOverview = () => {
    setOpenEmptyTaskId(null)
    setSelectedEmptyTaskId(null)
    ;(window as unknown as { klausOpenCronSetup?: () => void }).klausOpenCronSetup?.()
    window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { taskId: null } }))
  }

  const switchCronSession = (sessionId: string, runId?: number) => {
    setSelectedRun(runId)
    setOpenEmptyTaskId(null)
    setSelectedEmptyTaskId(null)
    window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { taskId: null } }))
    void window.klausSwitchSession?.(sessionId, runId)
  }

  const handleTaskGroupClick = (taskId: string, taskSessions: CronSessionItem[]) => {
    if (taskSessions.length > 0) {
      toggleScopedModuleGroup('cron', taskId)
      return
    }
    if (openEmptyTaskId === taskId) {
      setOpenEmptyTaskId(null)
      if (selectedEmptyTaskId === taskId) {
        setSelectedEmptyTaskId(null)
        window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { taskId: null } }))
      }
      return
    }
    setOpenEmptyTaskId(taskId)
    setSelectedEmptyTaskId(taskId)
    ;(window as unknown as { klausOpenCronSetup?: () => void }).klausOpenCronSetup?.()
    window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { taskId } }))
  }

  const sidebarCronPendingRef = useRef<Set<string>>(new Set())

  const runTaskFromSidebar = async (task: CronTask) => {
    const lockKey = `run:${task.id}`
    if (sidebarCronPendingRef.current.has(lockKey)) return
    sidebarCronPendingRef.current.add(lockKey)
    const win = window as any
    try {
      const res = await win.klaus?.settings?.cron?.runNow?.(task.id)
      if (!res?.ok) {
        const message = res?.error ? cronRunErrorText(res.error, t, { model: task.model }) : t('cron_run_failed')
        throw new Error(message)
      }
      win.showToast?.(t('cron_run_started'))
      win.surfaceCronRunInSidebar?.(task.id)
      loadCronState()
      window.dispatchEvent(new CustomEvent(CRON_PAGE_RELOAD_EVENT))
    } catch (error: any) {
      const raw = typeof error?.message === 'string' ? error.message : ''
      win.showToast?.(raw ? cronRunErrorText(raw, t, { model: task.model }) : t('cron_run_failed'), { tone: 'danger' })
      loadCronState()
      window.dispatchEvent(new CustomEvent(CRON_PAGE_RELOAD_EVENT))
    } finally {
      sidebarCronPendingRef.current.delete(lockKey)
    }
  }

  const toggleTaskFromSidebar = async (task: CronTask) => {
    const lockKey = `toggle:${task.id}`
    if (sidebarCronPendingRef.current.has(lockKey)) return
    sidebarCronPendingRef.current.add(lockKey)
    const win = window as any
    const nextEnabled = !task.enabled
    setTasks(prev => prev.map(item => (item.id === task.id ? { ...item, enabled: nextEnabled } : item)))
    try {
      const res = await win.klaus?.settings?.cron?.upsert?.({ ...task, enabled: nextEnabled, updatedAt: Date.now() })
      if (res?.ok === false) throw new Error(res.error || t('settings_failed'))
      loadCronState()
      window.dispatchEvent(new CustomEvent(CRON_PAGE_RELOAD_EVENT))
    } catch (error: any) {
      setTasks(prev => prev.map(item => (item.id === task.id ? { ...item, enabled: task.enabled } : item)))
      win.showToast?.(error?.message || t('settings_failed'), { tone: 'danger' })
    } finally {
      sidebarCronPendingRef.current.delete(lockKey)
    }
  }

  const editTaskFromSidebar = (task: CronTask) => {
    setOpenEmptyTaskId(null)
    setSelectedEmptyTaskId(null)
    const detail = { type: 'edit', taskId: task.id }
    ;(window as any).__klausPendingCronSidebarAction = detail
    ;(window as unknown as { klausOpenCronSetup?: () => void }).klausOpenCronSetup?.()
    window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { taskId: null } }))
    window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_ACTION_EVENT, { detail }))
  }

  const deleteTaskFromSidebar = async (task: CronTask) => {
    await confirmDeleteCronTask(task, {
      translate: t,
      onDeleted: () => {
        setTasks(prev => prev.filter(item => item.id !== task.id))
        setOpenEmptyTaskId(prev => (prev === task.id ? null : prev))
        setSelectedEmptyTaskId(prev => (prev === task.id ? null : prev))
        loadCronState()
        window.dispatchEvent(new CustomEvent(CRON_PAGE_RELOAD_EVENT))
      },
    })
  }

  const visibleTasks = sortTasksFlat(
    tasks.filter(task => {
      if (filter === 'enabled') return !!task.enabled
      if (filter === 'paused') return !task.enabled
      return true
    }),
    status,
  )

  const showOrphans = filter === 'all' && sessionsSnap.orphanSessions.length > 0

  return (
    <div className={styles.pane}>
      <div className={styles.navBlock}>
        <button
          type="button"
          className={`${styles.row}${setupNavActive ? ` ${styles.rowActive}` : ''}`}
          onClick={openSetupOverview}
        >
          <Icon name="settings-nav-preferences" />
          <span>{t('cron_setup_nav')}</span>
          {tasks.length > 0 && <span className={styles.barMeta}>{enabledCount}/{tasks.length}</span>}
        </button>
      </div>
      <div className={styles.divider} />

      <div className={styles.pills}>
        {(['all', 'enabled', 'paused'] as const).map(f => (
          <button
            key={f}
            type="button"
            className={`${styles.pill}${filter === f ? ` ${styles.pillActive}` : ''}`}
            onClick={() => setFilter(f)}
          >
            {t(`cron_filter_${f}`)}
          </button>
        ))}
      </div>

      <div className={styles.scroll}>
        {visibleTasks.length === 0 && !showOrphans ? (
          <div className={styles.empty}>
            {filter !== 'all' ? t('cron_search_empty') : t('no_cron')}
          </div>
        ) : (
          <>
            {visibleTasks.map(task => {
              const taskSessions = cronHistoryRows(task, sessionsSnap.sessionsByTask[task.id] || [], history.get(task.id) ?? [])
              const current = taskSessions.find(row => row.id === sessionsSnap.activeSessionId && row.runId === selectedRun)
                ?? taskSessions.find(row => row.id === sessionsSnap.activeSessionId)
              const running = status.running.includes(task.id) || taskSessions.some(s => s.working)
              const isOpen = isModuleGroupOpen(expansionMap, task.id, taskSessions.length > 0, openEmptyTaskId)
              const hasActiveSession = !sessionsSnap.inSetupView && taskSessions.some(s => s.id === sessionsSnap.activeSessionId)
              const isEmptySelected = sessionsSnap.inSetupView && selectedEmptyTaskId === task.id
              const rowHighlighted = isEmptySelected || (hasActiveSession && !isOpen)
              const label = task.name || task.id
              return (
                <div key={task.id} className={styles.channelGroup}>
                  <button
                    type="button"
                    className={`${styles.row}${rowHighlighted ? ` ${styles.rowActive}` : ''}`}
                    aria-expanded={isOpen}
                    onClick={() => handleTaskGroupClick(task.id, taskSessions)}
                    onContextMenu={e => {
                      e.preventDefault()
                      setContextMenu({ taskId: task.id, x: e.clientX, y: e.clientY })
                    }}
                  >
                    <span
                      className={`${styles.dot}${running ? ` ${styles.dotBusy}` : task.enabled ? ` ${styles.dotOk}` : ''}`}
                      aria-hidden="true"
                    />
                    <span className={styles.rowStack}>
                      <span className={styles.rowLabel}>{label}</span>
                    </span>
                    <span className={`${styles.chevron}${isOpen ? ` ${styles.chevronOpen}` : ''}`} aria-hidden="true">
                      <Icon name="chevron-down" />
                    </span>
                  </button>
                  {isOpen && (
                    <div className={styles.subList}>
                      {taskSessions.length === 0 ? (
                        <div className={styles.subEmpty}>{t('ch_no_sessions_short')}</div>
                      ) : taskSessions.map(item => {
                        const isCurrent = !sessionsSnap.inSetupView && current === item
                        const rowKey = `cron:${task.id}:${item.id}${item.runId ? `:${item.runId}` : ''}`
                        const dotClass = (item.working || item.waitingInput || item.unread)
                          ? `${styles.dot} ${item.working ? styles.dotBusy : styles.dotAttn}`
                          : null
                        return (
                          <SecondarySessionSubRow
                            key={rowKey}
                            sessionId={item.id}
                            rowKey={rowKey}
                            title={item.title}
                            active={isCurrent}
                            dotClassName={dotClass}
                            onSelect={() => switchCronSession(item.id, item.runId)}
                          />
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}

            {showOrphans && (() => {
              const orphanSessions = sessionsSnap.orphanSessions
              const isOpen = isModuleGroupOpen(expansionMap, ORPHAN_CRON_GROUP_ID, orphanSessions.length > 0, openEmptyTaskId)
              const hasActiveSession = !sessionsSnap.inSetupView && orphanSessions.some(s => s.id === sessionsSnap.activeSessionId)
              const rowHighlighted = hasActiveSession && !isOpen
              return (
                <div className={styles.channelGroup}>
                  <button
                    type="button"
                    className={`${styles.row}${rowHighlighted ? ` ${styles.rowActive}` : ''}`}
                    aria-expanded={isOpen}
                    onClick={() => handleTaskGroupClick(ORPHAN_CRON_GROUP_ID, orphanSessions)}
                  >
                    <span className={styles.dot} aria-hidden="true" />
                    <span className={styles.rowStack}>
                      <span className={styles.rowLabel}>{t('cron_deleted_tasks_group')}</span>
                    </span>
                    <span className={`${styles.chevron}${isOpen ? ` ${styles.chevronOpen}` : ''}`} aria-hidden="true">
                      <Icon name="chevron-down" />
                    </span>
                  </button>
                  {isOpen && (
                    <div className={styles.subList}>
                      {orphanSessions.map(item => {
                        const isCurrent = !sessionsSnap.inSetupView && sessionsSnap.activeSessionId === item.id
                        const dotClass = (item.working || item.waitingInput || item.unread)
                          ? `${styles.dot} ${item.working ? styles.dotBusy : styles.dotAttn}`
                          : null
                        return (
                          <SecondarySessionSubRow
                            key={item.id}
                            sessionId={item.id}
                            rowKey={`cron:orphan:${item.id}`}
                            title={item.title}
                            active={isCurrent}
                            dotClassName={dotClass}
                            onSelect={() => switchCronSession(item.id)}
                          />
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })()}
          </>
        )}
      </div>

      {contextMenu && (() => {
        const targetTask = tasks.find(item => item.id === contextMenu.taskId)
        if (!targetTask) return null
        const clampedTop = Math.min(contextMenu.y, Math.max(8, window.innerHeight - 160))
        return (
          <div
            className={styles.botContextMenu}
            style={{ left: `${Math.min(contextMenu.x, 220)}px`, top: `${clampedTop}px` }}
            onClick={e => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                void runTaskFromSidebar(targetTask)
              }}
            >
              {t('cron_run_now')}
            </button>
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                void toggleTaskFromSidebar(targetTask)
              }}
            >
              {targetTask.enabled ? t('cron_disable') : t('cron_enable')}
            </button>
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                editTaskFromSidebar(targetTask)
              }}
            >
              {t('cron_edit')}
            </button>
            <button
              type="button"
              className={`${styles.botContextItem} ${styles.botContextDanger}`}
              onClick={() => {
                setContextMenu(null)
                void deleteTaskFromSidebar(targetTask)
              }}
            >
              {t('delete_title')}
            </button>
          </div>
        )
      })()}
    </div>
  )
}

function findChannelGroup(snap: ChannelSessionsSnapshot, sessionId: string) {
  return Object.entries(snap.sessionsByChannel).find(([, rows]) => rows.some(row => row.id === sessionId))?.[0]
}

function reconcileChannelExpansion(detail: ChannelSessionsSnapshot) {
  const activeId = detail.inSetupView ? null : detail.activeSessionId
  moduleExpansionStores.channels.reconcile(detail, activeId, activeId ? findChannelGroup(detail, activeId) : undefined)
}

function ChannelsSecondaryPane() {
  const t = useT()
  const [filter, setFilter] = useState<'all' | 'active' | 'connected'>('all')
  const [states, setStates] = useState<Map<string, ChannelPresentationState>>(new Map())
  const [sessionsSnap, setSessionsSnap] = useState<ChannelSessionsSnapshot>(readInitialChannelSessionsSnapshot)
  const [selectedEmptyChannelId, setSelectedEmptyChannelId] = useState<string | null>(null)
  const [openEmptyChannelId, setOpenEmptyChannelId] = useState<string | null>(null)
  const expansionMap = useModuleGroupExpansion('channels')

  const loadChannels = useCallback(() => {
    const api = (window as unknown as { klaus?: { channels?: { list?: () => Promise<Array<ChannelPresentationState & { id: string }>> } } }).klaus?.channels
    void api?.list?.()
      .then(list => {
        if (!Array.isArray(list)) return
        setStates(new Map(list.map(entry => [entry.id, entry])))
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    let latestSnapshot = readInitialChannelSessionsSnapshot()
    reconcileChannelExpansion(latestSnapshot)
    loadChannels()
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ channels?: Array<ChannelPresentationState & { id: string }>; emptyChannelId?: string | null }>).detail
      if (Array.isArray(detail?.channels)) {
        setStates(new Map(detail.channels.map(entry => [entry.id, entry])))
      }
      if (detail && 'emptyChannelId' in detail) {
        const nextEmpty = detail.emptyChannelId ?? null
        if (!nextEmpty) setOpenEmptyChannelId(null)
        setSelectedEmptyChannelId(nextEmpty)
      }
    }
    const reveal = listenForSidebarReveal('channels', sessionId => {
      const groupId = findChannelGroup(latestSnapshot, sessionId)
      if (!groupId) return false
      setFilter('all')
      setOpenEmptyChannelId(null)
      setSelectedEmptyChannelId(null)
      revealScopedModuleGroup('channels', groupId)
      return true
    })
    const onSessions = (event: Event) => {
      const detail = (event as CustomEvent<ChannelSessionsSnapshot>).detail
      if (!detail) return
      latestSnapshot = detail
      reconcileChannelExpansion(detail)
      setSessionsSnap(detail)
      reveal.consume()
      if (!detail.inSetupView) {
        setOpenEmptyChannelId(null)
        setSelectedEmptyChannelId(null)
      }
    }
    window.addEventListener(CHANNELS_SIDEBAR_SYNC_EVENT, onSync)
    window.addEventListener(CHANNELS_SIDEBAR_SESSIONS_EVENT, onSessions)
    return () => {
      reveal.dispose()
      window.removeEventListener(CHANNELS_SIDEBAR_SYNC_EVENT, onSync)
      window.removeEventListener(CHANNELS_SIDEBAR_SESSIONS_EVENT, onSessions)
    }
  }, [loadChannels])

  useEffect(() => { flushPendingSidebarScroll('channels') }, [sessionsSnap, expansionMap, openEmptyChannelId, filter])

  const connectedCount = CHANNEL_ROWS.filter(row => isChannelConfigured(states.get(row.id), row.requiredKeys)).length
  const setupNavActive = sessionsSnap.inSetupView && !selectedEmptyChannelId

  const openSetupOverview = () => {
    setOpenEmptyChannelId(null)
    setSelectedEmptyChannelId(null)
    ;(window as unknown as { klausOpenChannelsSetup?: () => void }).klausOpenChannelsSetup?.()
    window.dispatchEvent(new CustomEvent(CHANNELS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { channelId: null } }))
  }

  const switchChannelSession = (sessionId: string) => {
    setOpenEmptyChannelId(null)
    setSelectedEmptyChannelId(null)
    window.dispatchEvent(new CustomEvent(CHANNELS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { channelId: null } }))
    void (window as unknown as { klausSwitchSession?: (id: string) => Promise<void> | void }).klausSwitchSession?.(sessionId)
  }

  const handleChannelClick = (row: ChannelRowMeta) => {
    const channelSessions = sessionsSnap.sessionsByChannel[row.id] || []
    if (channelSessions.length > 0) {
      toggleScopedModuleGroup('channels', row.id)
      return
    }
    if (openEmptyChannelId === row.id) {
      setOpenEmptyChannelId(null)
      if (selectedEmptyChannelId === row.id) {
        setSelectedEmptyChannelId(null)
        window.dispatchEvent(new CustomEvent(CHANNELS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { channelId: null } }))
      }
      return
    }
    setOpenEmptyChannelId(row.id)
    setSelectedEmptyChannelId(row.id)
    ;(window as unknown as { klausOpenChannelsSetup?: () => void }).klausOpenChannelsSetup?.()
    window.dispatchEvent(new CustomEvent(CHANNELS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { channelId: row.id } }))
  }

  const rows = CHANNEL_ROWS.filter(row => {
    const channelSessions = sessionsSnap.sessionsByChannel[row.id] || []
    if (filter === 'active') return channelSessions.length > 0
    if (filter === 'connected') return isChannelConfigured(states.get(row.id), row.requiredKeys)
    return true
  })

  return (
    <div className={styles.pane}>
      <div className={styles.navBlock}>
        <button
          type="button"
          className={`${styles.row}${setupNavActive ? ` ${styles.rowActive}` : ''}`}
          onClick={openSetupOverview}
        >
          <Icon name="settings-nav-preferences" />
          <span>{t('ch_setup_nav')}</span>
          <span className={styles.barMeta}>{connectedCount}/{CHANNEL_ROWS.length}</span>
        </button>
      </div>
      <div className={styles.divider} />

      <div className={styles.pills}>
        <button
          type="button"
          className={`${styles.pill}${filter === 'all' ? ` ${styles.pillActive}` : ''}`}
          onClick={() => setFilter('all')}
        >
          {t('cron_filter_all')}
        </button>
        <button
          type="button"
          className={`${styles.pill}${filter === 'active' ? ` ${styles.pillActive}` : ''}`}
          onClick={() => setFilter('active')}
        >
          {t('ch_filter_with_chats')}
        </button>
        <button
          type="button"
          className={`${styles.pill}${filter === 'connected' ? ` ${styles.pillActive}` : ''}`}
          onClick={() => setFilter('connected')}
        >
          {t('ch_connected')}
        </button>
      </div>

      <div className={styles.scroll}>
        {rows.length === 0 ? (
          <div className={styles.empty}>{t('ch_no_sessions_short')}</div>
        ) : rows.map(row => {
          const channelSessions = sessionsSnap.sessionsByChannel[row.id] || []
          const unreadBadge = formatChannelUnreadBadge(sumChannelUnreadCount(channelSessions))
          const isOpen = isModuleGroupOpen(expansionMap, row.id, channelSessions.length > 0, openEmptyChannelId)
          const hasActiveSession = !sessionsSnap.inSetupView && channelSessions.some(s => s.id === sessionsSnap.activeSessionId)
          const isEmptySelected = sessionsSnap.inSetupView && selectedEmptyChannelId === row.id
          const rowHighlighted = isEmptySelected || (hasActiveSession && !isOpen)
          return (
            <div key={row.id} className={styles.channelGroup}>
              <button
                type="button"
                className={`${styles.row}${rowHighlighted ? ` ${styles.rowActive}` : ''}`}
                aria-expanded={isOpen}
                onClick={() => handleChannelClick(row)}
              >
                <img src={row.icon} alt="" className={styles.channelIcon} />
                <span className={styles.rowStack}>
                  <span className={styles.rowLabel}>{row.label}</span>
                </span>
                {unreadBadge && (
                  <span className={styles.countBadge}>{unreadBadge}</span>
                )}
                <span className={`${styles.chevron}${isOpen ? ` ${styles.chevronOpen}` : ''}`} aria-hidden="true">
                  <Icon name="chevron-down" />
                </span>
              </button>
              {isOpen && (
                <div className={styles.subList}>
                  {channelSessions.length === 0 ? (
                    <div className={styles.subEmpty}>{t('ch_no_sessions_short')}</div>
                  ) : channelSessions.map(item => {
                    const active = !sessionsSnap.inSetupView && item.id === sessionsSnap.activeSessionId
                    const displayTitle = stripChannelTitlePrefix(item.title, row.label)
                    const dotClass = (item.working || item.waitingInput || item.unread)
                      ? `${styles.dot}${item.working ? ` ${styles.dotBusy}` : ` ${styles.dotAttn}`}`
                      : null
                    return (
                      <SecondarySessionSubRow
                        key={item.id}
                        sessionId={item.id}
                        rowKey={`channel:${row.id}:${item.id}`}
                        title={displayTitle}
                        editableTitle={displayTitle}
                        active={active}
                        dotClassName={dotClass}
                        onSelect={() => switchChannelSession(item.id)}
                      />
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface MemoryGroup {
  dir: string
  label: string
  indexPath: string
  entries: MemorySidebarFileEntry[]
  indexBudget?: MemoryIndexBudget
}

let cachedMemoryGroups: MemoryGroup[] | null = null
let inFlightMemoryGroups: Promise<MemoryGroup[]> | null = null

export function resetMemorySidebarCacheForTests(): void {
  cachedMemoryGroups = null
  inFlightMemoryGroups = null
}

export function loadMemoryGroups(refresh = false): Promise<MemoryGroup[]> {
  if (!refresh && inFlightMemoryGroups) return inFlightMemoryGroups
  if (!refresh && cachedMemoryGroups) return Promise.resolve(cachedMemoryGroups)
  const api = window.klaus
  const readFile = api?.memory?.readFile
  if (!readFile) return Promise.resolve([])
  const request = (async () => {
    const candidates = [{ dir: 'agent-memory', label: '' }]
    try {
      const projects = await api.projects?.list()
      for (const item of Array.isArray(projects?.roots) ? projects.roots : []) {
        const rootPath = typeof item === 'string' ? item : item?.path
        if (!rootPath) continue
        const dir = `projects/${rootPath.replace(/[^A-Za-z0-9]/g, '-')}/memory`
        const label = rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
        if (!candidates.some(candidate => candidate.dir === dir)) candidates.push({ dir, label })
      }
    } catch {}
    const results = await Promise.all(candidates.map(async candidate => {
      const indexPath = `${candidate.dir}/MEMORY.md`
      try {
        const result = await readFile(indexPath)
        if (result?.ok && typeof result.content === 'string' && result.content.trim()) {
          const indexBudget = result.indexBudget && typeof result.indexBudget === 'object'
            ? (result.indexBudget as MemoryIndexBudget)
            : inspectMemoryIndexBudget(result.content, typeof result.size === 'number' ? result.size : undefined)
          return { ...candidate, indexPath, indexBudget, entries: parseMemoryIndexMarkdown(result.content, candidate.dir) }
        }
      } catch {}
      return null
    }))
    const seen = new Set<string>()
    return results.flatMap(group => group ? [{ ...group, entries: group.entries.filter(entry => {
      if (seen.has(entry.path)) return false
      seen.add(entry.path)
      return true
    }) }] : [])
  })().then(groups => {
    if (inFlightMemoryGroups === request) {
      cachedMemoryGroups = groups
      inFlightMemoryGroups = null
    }
    return groups
  })
  inFlightMemoryGroups = request
  return request
}

if (typeof window !== 'undefined') {
  setTimeout(() => {
    if (typeof window !== 'undefined' && window.klaus?.memory?.readFile) void loadMemoryGroups()
  }, 100)
}

function MemorySecondaryPane() {
  const t = useT()
  const [dream, setDream] = useState<DreamRun | null>(() => getCurrentDream())
  const [groups, setGroups] = useState(() => cachedMemoryGroups)
  const selectedFile = useSyncExternalStore(subscribeMemorySelection, getSelectedMemoryFile)
  const selectedKey = selectedFile ? normalizeMemorySelectionKey(selectedFile) : null
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!selectedKey) return
    Array.from(scrollRef.current?.querySelectorAll<HTMLElement>('[data-memory-path]') ?? [])
      .find(row => row.dataset.memoryPath === selectedKey)?.scrollIntoView?.({ block: 'nearest' })
  }, [groups, selectedKey])
  useEffect(() => {
    let generation = 0
    const load = (refresh = false) => {
      const current = ++generation
      void loadMemoryGroups(refresh).then(next => { if (generation === current) setGroups(next) })
    }
    load()
    const onDream = (event: Event) => {
      const next = (event as CustomEvent<DreamRun | null>).detail
      setDream(next)
      if (next && next.status !== 'running') load(true)
    }
    window.addEventListener(MEMORY_DREAM_EVENT, onDream)
    return () => {
      generation++
      window.removeEventListener(MEMORY_DREAM_EVENT, onDream)
    }
  }, [])

  const rowClass = (key: string | null) => `${styles.row}${selectedKey === key ? ` ${styles.rowActive}` : ''}`
  return (
    <div className={styles.pane}>
      {dream?.status === 'running' && <div className={styles.statusCard}>
        <span className={`${styles.dot} ${styles.dotBusy}`} aria-hidden="true" />
        <span>{t('memory_dream_title')}</span>
      </div>}
      <div className={styles.navBlock}>
        <button type="button" data-memory-overview="true" className={rowClass(null)} onClick={() => selectMemoryFile(null)}>
          <Icon name="sb-nav-memory" /><span>{t('memory_history')}</span>
        </button>
      </div>
      <div className={styles.divider} />
      <div className={styles.scroll} ref={scrollRef}>
        {groups === null && <div className={styles.groupLabel}>{t('context_cat_memory')}</div>}
        {groups?.length === 0 && <><div className={styles.groupLabel}>{t('context_cat_memory')}</div><div className={styles.empty}>{t('memory_sidebar_files_empty')}</div></>}
        {groups?.map(group => <Fragment key={group.dir}>
          <div className={styles.groupLabel}>{groups.length > 1 && group.label ? `${t('context_cat_memory')} · ${group.label}` : t('context_cat_memory')}</div>
          <button type="button" data-memory-path={group.indexPath} className={rowClass(group.indexPath)} onClick={() => selectMemoryFile(group.indexPath)}>
            <Icon name="overview-ref-memory" />
            <span className={styles.rowStack}>
              <span className={styles.rowLabel}>{t('memory_file_label_index')}</span>
              <span className={styles.rowMeta}>
                {group.indexBudget?.exceeded
                  ? `MEMORY.md · ${formatMemoryIndexBudgetCompactMeta(group.indexBudget, t)}`
                  : 'MEMORY.md'}
              </span>
            </span>
            {group.indexBudget?.exceeded ? (
              <span className={styles.memoryWarnBadge} data-memory-index-badge="exceeded">{t('memory_index_budget_badge')}</span>
            ) : null}
          </button>
          {group.entries.map(entry => <button type="button" key={entry.path} data-memory-path={entry.path} className={rowClass(entry.path)} onClick={() => selectMemoryFile(entry.path)}>
            <Icon name="chat-file" />
            <span className={styles.rowStack}><span className={styles.rowLabel}>{entry.title}</span>{entry.hook && <span className={styles.rowMeta}>{entry.hook}</span>}</span>
          </button>)}
        </Fragment>)}
      </div>
    </div>
  )
}

function TeamCollaborationSecondaryPane() {
  const t = useT()
  const { route, navigate } = useCollaborationRoute()
  const [projects, setProjects] = useState<CollaborationProject[]>([])

  const loadProjects = useCallback(() => {
    void allPages(cursor => collaborationRequest({ type: 'projects.list', archived: route.archived, cursor, limit: 100 }))
      .then(list => setProjects(list))
      .catch(() => setProjects([]))
  }, [route.archived])

  useEffect(() => {
    loadProjects()
    window.addEventListener(COLLABORATION_REFRESH, loadProjects)
    return () => window.removeEventListener(COLLABORATION_REFRESH, loadProjects)
  }, [loadProjects])

  return (
    <div className={styles.pane}>
      <div className={styles.pillsBar}>
        <div className={styles.pillsInline}>
          <button
            type="button"
            className={`${styles.pill}${!route.archived ? ` ${styles.pillActive}` : ''}`}
            onClick={() => navigate({ ...route, projectId: null, archived: false, inviteToken: null })}
          >
            {t('tc_active')}
          </button>
          <button
            type="button"
            className={`${styles.pill}${route.archived ? ` ${styles.pillActive}` : ''}`}
            onClick={() => navigate({ ...route, projectId: null, archived: true, inviteToken: null })}
          >
            {t('tc_archived')}
          </button>
        </div>
      </div>

      <div className={styles.scroll}>
        {projects.length === 0 ? (
          <div className={styles.empty}>
            {route.archived ? t('tc_archived_empty') : t('tc_empty')}
          </div>
        ) : projects.map(project => (
          <button
            key={project.id}
            type="button"
            className={`${styles.row}${route.projectId === project.id ? ` ${styles.rowActive}` : ''}`}
            onClick={() => navigate({ ...route, projectId: project.id, archived: !!project.archivedAt, inviteToken: null })}
          >
            <Icon name="folder" />
            <span className={styles.rowStack}>
              <span className={styles.rowLabel}>{project.name}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  )
}

export interface FriendDirectorySyncItem {
  id: string
  userId?: string
  name: string
  avatarUrl?: string | null
  online?: boolean
  peerAllowsAgentTasks?: boolean
}

export interface FriendConversationItem {
  id: string
  friendshipId: string
  title: string
  updatedAt: number
  unread: boolean
  working: boolean
  waitingInput: boolean
  awaitingReply: boolean
}

export interface FriendGroupItem {
  id: string
  name: string
  avatarUrl?: string | null
  online?: boolean
  peerAllowsAgentTasks?: boolean
  attentionCount: number
  updatedAt: number
  sessions: FriendConversationItem[]
}

export interface FriendSidebarSessionsSnapshot {
  groups: FriendGroupItem[]
  activeSessionId: string | null
  inManagementView: boolean
}

interface FriendsSidebarSyncDetail {
  accepted: number
  requests: number
  signedIn?: boolean
  acceptedFriends?: FriendDirectorySyncItem[]
  emptyFriendId?: string | null
}

function readInitialFriendSessionsSnapshot(): FriendSidebarSessionsSnapshot {
  const cached = (window as unknown as { __klausFriendSidebarSessions?: FriendSidebarSessionsSnapshot }).__klausFriendSidebarSessions
  return cached || { groups: [], activeSessionId: null, inManagementView: true }
}

function findFriendGroup(snap: FriendSidebarSessionsSnapshot, sessionId: string) {
  return snap.groups.find(group => group.sessions.some(row => row.id === sessionId))?.id
}

function reconcileFriendExpansion(detail: FriendSidebarSessionsSnapshot) {
  const activeId = detail.inManagementView ? null : detail.activeSessionId
  moduleExpansionStores.friends.reconcile(detail, activeId, activeId ? findFriendGroup(detail, activeId) : undefined)
}

function FriendsSecondaryPane() {
  const t = useT()
  const [requestsCount, setRequestsCount] = useState(0)
  const [signedIn, setSignedIn] = useState<boolean | null>(null)
  const [signingIn, setSigningIn] = useState(false)
  const [activeManagementSection, setActiveManagementSection] = useState<'list' | 'requests'>('list')
  const [filter, setFilter] = useState<'all' | 'active' | 'attention'>('all')
  const [selectedEmptyFriendId, setSelectedEmptyFriendId] = useState<string | null>(null)
  const [sessionsSnap, setSessionsSnap] = useState<FriendSidebarSessionsSnapshot>(readInitialFriendSessionsSnapshot)
  const [fallbackFriends, setFallbackFriends] = useState<FriendDirectorySyncItem[]>([])
  const [openEmptyFriendId, setOpenEmptyFriendId] = useState<string | null>(null)
  const expansionMap = useModuleGroupExpansion('friends')

  const loadFriendsList = useCallback(() => {
    const api = (window as unknown as {
      klaus?: {
        friends?: {
          list?: () => Promise<{
            signedIn?: boolean
            friends?: Array<{
              id?: string
              userId?: string
              displayName?: string
              remark?: string
              email?: string
              avatarUrl?: string | null
              status?: string
              online?: boolean
              peerAllowsAgentTasks?: boolean
            }>
          } | null | undefined>
        }
      }
    }).klaus?.friends
    void api?.list?.()
      .then(snapshot => {
        if (!snapshot) return
        if (typeof snapshot.signedIn === 'boolean') setSignedIn(snapshot.signedIn)
        const rows = Array.isArray(snapshot.friends) ? snapshot.friends : []
        setRequestsCount(rows.filter(r => r?.id && r.status !== 'accepted').length)
        setFallbackFriends(
          rows
            .filter((r): r is NonNullable<typeof r> & { id: string } => Boolean(r?.id && r.status === 'accepted'))
            .map(r => ({
              id: r.id,
              userId: r.userId,
              name: friendDisplayName(r),
              avatarUrl: r.avatarUrl,
              online: r.online,
              peerAllowsAgentTasks: r.peerAllowsAgentTasks,
            })),
        )
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    let latestSnapshot = readInitialFriendSessionsSnapshot()
    reconcileFriendExpansion(latestSnapshot)
    loadFriendsList()
    const authApi = (window as unknown as {
      klaus?: {
        klausAuth?: { status?: () => Promise<{ loggedIn?: boolean } | null | undefined> }
        on?: {
          klausAuthUpdated?: (cb: (payload: { user?: unknown }) => void) => () => void
          friendsChanged?: (cb: () => void) => () => void
        }
      }
    }).klaus
    void authApi?.klausAuth?.status?.()
      .then(res => {
        if (res && typeof res.loggedIn === 'boolean') setSignedIn(prev => prev ?? res.loggedIn!)
      })
      .catch(() => {})
    const offAuth = authApi?.on?.klausAuthUpdated?.(payload => {
      setSignedIn(Boolean(payload?.user))
      setSigningIn(false)
      loadFriendsList()
    })
    const offFriends = authApi?.on?.friendsChanged?.(() => {
      loadFriendsList()
    })
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<FriendsSidebarSyncDetail>).detail
      if (!detail) return
      if (typeof detail.requests === 'number') setRequestsCount(detail.requests)
      if (typeof detail.signedIn === 'boolean') setSignedIn(detail.signedIn)
      if (Array.isArray(detail.acceptedFriends)) setFallbackFriends(detail.acceptedFriends)
      if ('emptyFriendId' in detail) {
        const nextEmpty = detail.emptyFriendId ?? null
        if (!nextEmpty) setOpenEmptyFriendId(null)
        setSelectedEmptyFriendId(nextEmpty)
      }
    }
    const reveal = listenForSidebarReveal('friends', sessionId => {
      const groupId = findFriendGroup(latestSnapshot, sessionId)
      if (!groupId) return false
      setFilter('all')
      setOpenEmptyFriendId(null)
      setSelectedEmptyFriendId(null)
      revealScopedModuleGroup('friends', groupId)
      return true
    })
    const onSessions = (event: Event) => {
      const detail = (event as CustomEvent<FriendSidebarSessionsSnapshot>).detail
      if (!detail) return
      latestSnapshot = detail
      reconcileFriendExpansion(detail)
      setSessionsSnap(detail)
      reveal.consume()
      if (!detail.inManagementView) {
        setOpenEmptyFriendId(null)
        setSelectedEmptyFriendId(null)
      }
    }
    window.addEventListener(FRIENDS_SIDEBAR_SYNC_EVENT, onSync)
    window.addEventListener(FRIENDS_SIDEBAR_SESSIONS_EVENT, onSessions)
    return () => {
      offAuth?.()
      offFriends?.()
      reveal.dispose()
      window.removeEventListener(FRIENDS_SIDEBAR_SYNC_EVENT, onSync)
      window.removeEventListener(FRIENDS_SIDEBAR_SESSIONS_EVENT, onSessions)
    }
  }, [loadFriendsList])

  useEffect(() => { flushPendingSidebarScroll('friends') }, [fallbackFriends, sessionsSnap, expansionMap, openEmptyFriendId, filter])

  const mergedGroups: FriendGroupItem[] = (() => {
    if (sessionsSnap.groups.length === 0 && fallbackFriends.length === 0) return []
    const byId = new Map<string, FriendGroupItem>()
    for (const group of sessionsSnap.groups) {
      byId.set(group.id, group)
    }
    for (const friend of fallbackFriends) {
      const existing = byId.get(friend.id)
      if (existing) {
        byId.set(friend.id, {
          ...existing,
          name: friend.name || existing.name,
          avatarUrl: friend.avatarUrl ?? existing.avatarUrl,
          online: friend.online ?? existing.online,
          peerAllowsAgentTasks: friend.peerAllowsAgentTasks ?? existing.peerAllowsAgentTasks,
        })
      } else {
        byId.set(friend.id, {
          id: friend.id,
          name: friend.name,
          avatarUrl: friend.avatarUrl,
          online: friend.online,
          peerAllowsAgentTasks: friend.peerAllowsAgentTasks,
          attentionCount: 0,
          updatedAt: 0,
          sessions: [],
        })
      }
    }
    return [...byId.values()].sort((a, b) => {
      if ((a.sessions.length > 0) !== (b.sessions.length > 0)) {
        return a.sessions.length > 0 ? -1 : 1
      }
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.name.localeCompare(b.name)
    })
  })()

  const openManagementView = (section: 'list' | 'requests') => {
    setActiveManagementSection(section)
    setOpenEmptyFriendId(null)
    setSelectedEmptyFriendId(null)
    ;(window as unknown as { klausOpenFriendsManagement?: () => void }).klausOpenFriendsManagement?.()
    window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { friendId: null } }))
    window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_ACTION_EVENT, { detail: { action: section } }))
  }

  const switchFriendSession = (sessionId: string) => {
    setOpenEmptyFriendId(null)
    setSelectedEmptyFriendId(null)
    window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { friendId: null } }))
    void (window as unknown as { klausSwitchSession?: (id: string) => Promise<void> | void }).klausSwitchSession?.(sessionId)
  }

  const handleFriendGroupClick = (group: FriendGroupItem) => {
    if (group.sessions.length > 0) {
      toggleScopedModuleGroup('friends', group.id)
      return
    }
    if (openEmptyFriendId === group.id) {
      setOpenEmptyFriendId(null)
      if (selectedEmptyFriendId === group.id) {
        setSelectedEmptyFriendId(null)
        window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { friendId: null } }))
      }
      return
    }
    setOpenEmptyFriendId(group.id)
    setSelectedEmptyFriendId(group.id)
    ;(window as unknown as { klausOpenFriendsManagement?: () => void }).klausOpenFriendsManagement?.()
    window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_SELECT_EMPTY_EVENT, { detail: { friendId: group.id } }))
  }

  const handleGuestSignIn = () => {
    if (signingIn) return
    setSigningIn(true)
    void startGuestSignin().finally(() => setSigningIn(false))
  }

  const filteredGroups = mergedGroups.filter(group => {
    if (filter === 'active') return group.sessions.length > 0
    if (filter === 'attention') {
      return (!sessionsSnap.inManagementView && group.sessions.some(s => s.id === sessionsSnap.activeSessionId)) || group.attentionCount > 0 || group.sessions.some(s => s.waitingInput || s.awaitingReply || s.unread)
    }
    return true
  })

  const manageListActive = sessionsSnap.inManagementView && activeManagementSection === 'list' && !selectedEmptyFriendId
  const manageRequestsActive = sessionsSnap.inManagementView && activeManagementSection === 'requests' && !selectedEmptyFriendId

  return (
    <div className={styles.pane}>
      <div className={styles.navBlock}>
        <button
          type="button"
          className={`${styles.row}${manageListActive ? ` ${styles.rowActive}` : ''}`}
          onClick={() => openManagementView('list')}
        >
          <Icon name="sb-nav-friends" />
          <span>{t('friends_manage_nav')}</span>
          {mergedGroups.length > 0 && <span className={styles.barMeta}>{mergedGroups.length}</span>}
        </button>

        {requestsCount > 0 && (
          <button
            type="button"
            className={`${styles.row}${manageRequestsActive ? ` ${styles.rowActive}` : ''}`}
            onClick={() => openManagementView('requests')}
          >
            <Icon name="sidebar-activity" />
            <span>{t('friends_requests')}</span>
            <span className={`${styles.countBadge} ${styles.countBadgeAttn}`}>{requestsCount}</span>
          </button>
        )}
      </div>
      <div className={styles.divider} />

      {signedIn !== false && (
        <div className={styles.pills}>
          <button
            type="button"
            className={`${styles.pill}${filter === 'all' ? ` ${styles.pillActive}` : ''}`}
            onClick={() => setFilter('all')}
          >
            {t('cron_filter_all')}
          </button>
          <button
            type="button"
            className={`${styles.pill}${filter === 'active' ? ` ${styles.pillActive}` : ''}`}
            onClick={() => setFilter('active')}
          >
            {t('ch_filter_with_chats')}
          </button>
          <button
            type="button"
            className={`${styles.pill}${filter === 'attention' ? ` ${styles.pillActive}` : ''}`}
            onClick={() => setFilter('attention')}
          >
            {t('friends_filter_attention')}
          </button>
        </div>
      )}

      <div className={styles.scroll}>
        {signedIn === false && mergedGroups.length === 0 ? (
          !sessionsSnap.inManagementView ? (
            <div className={styles.guestCard}>
              <p className={styles.guestCardText}>{t('friends_sign_in')}</p>
              <button
                type="button"
                className={styles.guestCardBtn}
                disabled={signingIn}
                onClick={handleGuestSignIn}
              >
                {t(signingIn ? 'friends_sign_in_pending' : 'friends_sign_in_action')}
              </button>
            </div>
          ) : (
            <div className={styles.empty}>{t('friends_empty')}</div>
          )
        ) : filteredGroups.length === 0 ? (
          <div className={styles.empty}>
            {mergedGroups.length === 0 ? t('friends_empty') : t('ch_no_sessions_short')}
          </div>
        ) : filteredGroups.map(group => {
          const isOpen = isModuleGroupOpen(expansionMap, group.id, group.sessions.length > 0, openEmptyFriendId)
          const hasActiveSession = !sessionsSnap.inManagementView && group.sessions.some(s => s.id === sessionsSnap.activeSessionId)
          const isEmptySelected = sessionsSnap.inManagementView && selectedEmptyFriendId === group.id
          const rowHighlighted = isEmptySelected || (hasActiveSession && !isOpen)
          return (
            <div key={group.id} className={styles.channelGroup}>
              <button
                type="button"
                className={`${styles.row}${rowHighlighted ? ` ${styles.rowActive}` : ''}`}
                aria-expanded={isOpen}
                onClick={() => handleFriendGroupClick(group)}
              >
                <span className={styles.friendAvatarSlot}>
                  <FriendAvatar small name={group.name} url={group.avatarUrl ?? null} />
                  {group.online && <span className={styles.friendOnlineDot} aria-hidden="true" />}
                </span>
                <span className={styles.rowStack}>
                  <span className={styles.rowLabel}>{group.name}</span>
                </span>
                <span className={`${styles.chevron}${isOpen ? ` ${styles.chevronOpen}` : ''}`} aria-hidden="true">
                  <Icon name="chevron-down" />
                </span>
              </button>
              {isOpen && (
                <div className={styles.subList}>
                  {group.sessions.length === 0 ? (
                    <div className={styles.subEmpty}>{t('ch_no_sessions_short')}</div>
                  ) : group.sessions.map(item => {
                    const isCurrent = !sessionsSnap.inManagementView && sessionsSnap.activeSessionId === item.id
                    const dotClass = (item.working || item.waitingInput || item.awaitingReply || item.unread)
                      ? `${styles.dot} ${item.working ? styles.dotOk : styles.dotAttn}`
                      : null
                    return (
                      <SecondarySessionSubRow
                        key={item.id}
                        sessionId={item.id}
                        rowKey={`friend:${group.id}:${item.id}`}
                        title={item.title}
                        active={isCurrent}
                        dotClassName={dotClass}
                        onSelect={() => switchFriendSession(item.id)}
                      />
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function formatBotSidebarTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (sec < 60) return 'now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h`
  return `${Math.floor(hr / 24)}d`
}

const BOTS_SIDEBAR_SECTIONS_KEY = 'klaus_bots_sidebar_sections_v1'

export interface BotsSidebarSectionsCollapseState {
  groups: boolean
  bots: boolean
}

export function parseBotsSidebarSectionsCollapse(raw: unknown): BotsSidebarSectionsCollapseState {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { return { groups: false, bots: false } }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { groups: false, bots: false }
  const obj = raw as Record<string, unknown>
  return {
    groups: obj.groups === true,
    bots: obj.bots === true,
  }
}

export function BotsSecondaryPane() {
  const t = useT()
  const snap = useBotsState()
  const [sectionsCollapsed, setSectionsCollapsed] = useState<BotsSidebarSectionsCollapseState>(() => {
    try {
      return parseBotsSidebarSectionsCollapse(localStorage.getItem(BOTS_SIDEBAR_SECTIONS_KEY))
    } catch {
      return { groups: false, bots: false }
    }
  })
  const [draggingItem, setDraggingItem] = useState<{ kind: 'bot' | 'group'; id: string } | null>(null)
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const [renamingTarget, setRenamingTarget] = useState<{ kind: 'bot' | 'group'; id: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [contextMenu, setContextMenu] = useState<
    | { kind: 'bot'; botId: string; x: number; y: number }
    | { kind: 'group'; groupId: string; x: number; y: number }
    | null
  >(null)
  const [hintDismissed, setHintDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('klaus_bots_starter_hint_dismissed') === '1'
    } catch {
      return false
    }
  })

  const persistCollapsed = (next: BotsSidebarSectionsCollapseState) => {
    setSectionsCollapsed(next)
    try {
      localStorage.setItem(BOTS_SIDEBAR_SECTIONS_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage errors in private contexts.
    }
  }

  const toggleSection = (key: 'groups' | 'bots') => {
    persistCollapsed({
      ...sectionsCollapsed,
      [key]: !sectionsCollapsed[key],
    })
  }

  useEffect(() => {
    if (!snap.loaded) void refreshBotsList()
    if (!snap.groupsLoaded) void refreshBotGroupsList()
  }, [snap.loaded, snap.groupsLoaded])

  // Auto-reveal the section containing the newly opened group or Bot conversation,
  // and dismiss any transient context menu left open from another row.
  useEffect(() => {
    setContextMenu(null)
    if (snap.subMode === 'group' && snap.activeGroupId && sectionsCollapsed.groups) {
      persistCollapsed({ ...sectionsCollapsed, groups: false })
    } else if (snap.subMode === 'chat' && snap.activeBotId && sectionsCollapsed.bots) {
      persistCollapsed({ ...sectionsCollapsed, bots: false })
    }
  }, [snap.subMode, snap.activeGroupId, snap.activeBotId])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('blur', close)
    }
  }, [contextMenu])

  const commitRename = async () => {
    const target = renamingTarget
    const trimmed = renameDraft.trim()
    setRenamingTarget(null)
    if (!target || !trimmed) return
    try {
      if (target.kind === 'group') {
        await updateBotGroupProfile({ id: target.id, name: trimmed })
      } else {
        await updateBotProfile({ id: target.id, name: trimmed })
      }
    } catch {
      // Handled by store rollback and error toast.
    }
  }

  const moveBotByOffset = (botId: string, delta: -1 | 1) => {
    const ids = snap.bots.map(item => item.id)
    const idx = ids.indexOf(botId)
    const targetIdx = idx + delta
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return
    const next = [...ids]
    const [moved] = next.splice(idx, 1)
    next.splice(targetIdx, 0, moved)
    void reorderBotsList(next).catch(() => {})
  }

  const moveGroupByOffset = (groupId: string, delta: -1 | 1) => {
    const ids = snap.groups.map(item => item.id)
    const idx = ids.indexOf(groupId)
    const targetIdx = idx + delta
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return
    const next = [...ids]
    const [moved] = next.splice(idx, 1)
    next.splice(targetIdx, 0, moved)
    void reorderBotGroupsList(next).catch(() => {})
  }

  const handleDropOn = (kind: 'bot' | 'group', targetId: string) => {
    const source = draggingItem
    setDraggingItem(null)
    setDropTargetId(null)
    if (!source || source.kind !== kind || source.id === targetId) return
    if (kind === 'group') {
      const ids = snap.groups.map(item => item.id)
      const from = ids.indexOf(source.id)
      const to = ids.indexOf(targetId)
      if (from < 0 || to < 0) return
      const next = [...ids]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      void reorderBotGroupsList(next).catch(() => {})
      return
    }
    const ids = snap.bots.map(item => item.id)
    const from = ids.indexOf(source.id)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    const next = [...ids]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    void reorderBotsList(next).catch(() => {})
  }

  const dismissStarterHint = () => {
    setHintDismissed(true)
    try {
      localStorage.setItem('klaus_bots_starter_hint_dismissed', '1')
    } catch {
      // Ignore storage errors in private contexts.
    }
  }

  const groupsWaitingTotal = snap.groups.reduce((acc, g) => acc + computeGroupWaitingCount(g, snap), 0)
  const groupsRunningCount = snap.groups.filter(g => g.workingBotIds.length > 0).length
  const groupsUnreadTotal = snap.groups.reduce((acc, g) => acc + (g.unreadCount || 0), 0)

  let botsWaitingTotal = 0
  let botsWorkingTotal = 0
  let botsUnreadTotal = 0
  for (const bot of snap.bots) {
    const m = computeBotMetrics(bot, snap)
    botsWaitingTotal += m.waitingCount
    if (m.homeWorking) botsWorkingTotal += 1
    if (m.unreadCount > 0 || m.unseenSuggestions > 0) botsUnreadTotal += 1
  }

  return (
    <div className={styles.pane} data-bots-secondary-pane="true">
      <div className={styles.scroll}>
        <div className={sidebarStyles['unified-sidebar']}>
          {/* Section 1: Collapsible Multi-Bot Groups (above all regular Bots) */}
          <section className={sidebarStyles['sidebar-task-section']} data-bots-section="groups">
            <div className={sidebarStyles['sidebar-section-head']}>
              <button
                type="button"
                className={sidebarStyles['sidebar-section-toggle'] + (sectionsCollapsed.groups ? ' is-collapsed' : '')}
                data-section-toggle="groups"
                aria-expanded={sectionsCollapsed.groups ? 'false' : 'true'}
                onClick={() => toggleSection('groups')}
              >
                <span className={sidebarStyles['sidebar-section-label']}>{t('bots_section_groups')}</span>
                <span aria-hidden="true" className={sidebarStyles['sidebar-section-chevron']}>
                  <Icon name="chat-sidebar-chevron" />
                </span>
              </button>

              {sectionsCollapsed.groups && (groupsWaitingTotal > 0 || groupsRunningCount > 0 || groupsUnreadTotal > 0) && (
                <span className={sidebarStyles['sidebar-section-badge']}>
                  {groupsWaitingTotal > 0 ? (
                    <span className={styles.botAttnPill}>{groupsWaitingTotal}</span>
                  ) : groupsRunningCount > 0 ? (
                    <span className={styles.botSpinner} aria-hidden="true" />
                  ) : (
                    <span className={styles.botAttnPill}>{groupsUnreadTotal}</span>
                  )}
                </span>
              )}

              <button
                type="button"
                className={sidebarStyles['sidebar-section-action']}
                aria-label={t('bots_group_new')}
                data-action-new-bot-group="true"
                onClick={e => {
                  e.stopPropagation()
                  openBotGroupCreateView()
                }}
              >
                <Icon name="plus" />
              </button>
            </div>

            {!sectionsCollapsed.groups && (
              snap.groups.length === 0 ? (
                <button
                  type="button"
                  className={sidebarStyles['project-empty-add']}
                  onClick={() => openBotGroupCreateView()}
                >
                  <span className={sidebarStyles['project-empty-add-icon']} aria-hidden="true">
                    <Icon name="plus" />
                  </span>
                  <span>{t('bots_group_empty_cta')}</span>
                </button>
              ) : (
                snap.groups.map(group => {
                  const isSelected = snap.subMode === 'group' && snap.activeGroupId === group.id
                  const isRenaming = renamingTarget?.kind === 'group' && renamingTarget.id === group.id
                  const isDragging = draggingItem?.kind === 'group' && draggingItem.id === group.id
                  const isDropTarget = dropTargetId === `group:${group.id}`
                  const groupWaiting = computeGroupWaitingCount(group, snap)
                  return (
                    <div
                      key={group.id}
                      className={`${styles.botRowWrap}${isDragging ? ` ${styles.botRowDragging}` : ''}${isDropTarget ? ` ${styles.botRowDropTarget}` : ''}`}
                      draggable={!isRenaming}
                      onDragStart={e => {
                        setDraggingItem({ kind: 'group', id: group.id })
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragOver={e => {
                        if (!draggingItem || draggingItem.kind !== 'group' || draggingItem.id === group.id) return
                        e.preventDefault()
                        setDropTargetId(`group:${group.id}`)
                      }}
                      onDragLeave={() => {
                        if (dropTargetId === `group:${group.id}`) setDropTargetId(null)
                      }}
                      onDrop={e => {
                        e.preventDefault()
                        handleDropOn('group', group.id)
                      }}
                      onDragEnd={() => {
                        setDraggingItem(null)
                        setDropTargetId(null)
                      }}
                    >
                      <button
                        type="button"
                        data-bot-group-id={group.id}
                        aria-current={isSelected ? 'page' : undefined}
                        className={`${styles.row}${isSelected ? ` ${styles.rowActive}` : ''}`}
                        onClick={() => {
                          if (!isRenaming) void openBotGroupRoom(group.id)
                        }}
                        onDoubleClick={e => {
                          e.preventDefault()
                          e.stopPropagation()
                          setRenameDraft(group.name)
                          setRenamingTarget({ kind: 'group', id: group.id })
                        }}
                        onContextMenu={e => {
                          e.preventDefault()
                          setContextMenu({ kind: 'group', groupId: group.id, x: e.clientX, y: e.clientY })
                        }}
                      >
                        <BotGroupAvatar members={group.memberSnapshots} avatarUrl={group.avatarDataUrl} size={22} />
                        {isRenaming ? (
                          <input
                            type="text"
                            className={styles.rowLabel}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              border: '1px solid var(--accent)',
                              borderRadius: '4px',
                              padding: '1px 6px',
                              background: 'var(--bg)',
                              color: 'var(--fg)',
                              font: 'inherit',
                              outline: 'none',
                            }}
                            autoFocus
                            value={renameDraft}
                            onClick={e => e.stopPropagation()}
                            onChange={e => setRenameDraft(e.target.value)}
                            onBlur={() => void commitRename()}
                            onKeyDown={e => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                void commitRename()
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                setRenamingTarget(null)
                              }
                            }}
                          />
                        ) : (
                          <span className={styles.rowStack}>
                            <span className={styles.rowLabel}>{group.name}</span>
                          </span>
                        )}

                        {!isRenaming && (
                          groupWaiting > 0 ? (
                            <span className={styles.botAttnPill}>{groupWaiting}</span>
                          ) : group.workingBotIds.length > 0 ? (
                            <span className={styles.botSpinner} aria-hidden="true" />
                          ) : group.unreadCount > 0 ? (
                            <span className={styles.botAttnPill}>{group.unreadCount}</span>
                          ) : group.updatedAt > 0 ? (
                            <span className={styles.botTime}>
                              {formatBotSidebarTime(group.updatedAt)}
                            </span>
                          ) : null
                        )}
                      </button>
                    </div>
                  )
                })
              )
            )}
          </section>

          {/* Section 2: Collapsible Individual Bots */}
          <section className={sidebarStyles['sidebar-task-section']} data-bots-section="bots">
            <div className={sidebarStyles['sidebar-section-head']}>
              <button
                type="button"
                className={sidebarStyles['sidebar-section-toggle'] + (sectionsCollapsed.bots ? ' is-collapsed' : '')}
                data-section-toggle="bots"
                aria-expanded={sectionsCollapsed.bots ? 'false' : 'true'}
                onClick={() => toggleSection('bots')}
              >
                <span className={sidebarStyles['sidebar-section-label']}>{t('bots_section_bots')}</span>
                <span aria-hidden="true" className={sidebarStyles['sidebar-section-chevron']}>
                  <Icon name="chat-sidebar-chevron" />
                </span>
              </button>

              {sectionsCollapsed.bots && (botsWaitingTotal > 0 || botsWorkingTotal > 0 || botsUnreadTotal > 0) && (
                <span className={sidebarStyles['sidebar-section-badge']}>
                  {botsWaitingTotal > 0 ? (
                    <span className={styles.botAttnPill}>{botsWaitingTotal}</span>
                  ) : botsWorkingTotal > 0 ? (
                    <span className={styles.botSpinner} data-bot-spinner="true" aria-hidden="true" />
                  ) : (
                    <span className={`${styles.dot} ${styles.dotAttn}`} aria-hidden="true" />
                  )}
                </span>
              )}

              <button
                type="button"
                className={sidebarStyles['sidebar-section-action']}
                aria-label={t('bots_new')}
                data-action-new-bot="true"
                onClick={e => {
                  e.stopPropagation()
                  openBotCreateView('dev')
                }}
              >
                <Icon name="plus" />
              </button>
            </div>

            {!sectionsCollapsed.bots && (
              snap.bots.length === 0 ? (
                <div className={styles.empty}>{t('bots_empty_sidebar')}</div>
              ) : (
                snap.bots.map(bot => {
                  const metrics = computeBotMetrics(bot, snap)
                  const isSelected = snap.subMode === 'chat' && snap.activeBotId === bot.id
                  const isRenaming = renamingTarget?.kind === 'bot' && renamingTarget.id === bot.id
                  const isDragging = draggingItem?.kind === 'bot' && draggingItem.id === bot.id
                  const isDropTarget = dropTargetId === `bot:${bot.id}`
                  return (
                    <div
                      key={bot.id}
                      className={`${styles.botRowWrap}${isDragging ? ` ${styles.botRowDragging}` : ''}${isDropTarget ? ` ${styles.botRowDropTarget}` : ''}`}
                      draggable={!isRenaming}
                      onDragStart={e => {
                        setDraggingItem({ kind: 'bot', id: bot.id })
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragOver={e => {
                        if (!draggingItem || draggingItem.kind !== 'bot' || draggingItem.id === bot.id) return
                        e.preventDefault()
                        setDropTargetId(`bot:${bot.id}`)
                      }}
                      onDragLeave={() => {
                        if (dropTargetId === `bot:${bot.id}`) setDropTargetId(null)
                      }}
                      onDrop={e => {
                        e.preventDefault()
                        handleDropOn('bot', bot.id)
                      }}
                      onDragEnd={() => {
                        setDraggingItem(null)
                        setDropTargetId(null)
                      }}
                    >
                      <button
                        type="button"
                        data-bot-id={bot.id}
                        aria-current={isSelected ? 'page' : undefined}
                        className={`${styles.row}${isSelected ? ` ${styles.rowActive}` : ''}`}
                        onClick={() => {
                          if (!isRenaming) void openBotHomeChat(bot.id)
                        }}
                        onDoubleClick={e => {
                          e.preventDefault()
                          e.stopPropagation()
                          setRenameDraft(bot.name)
                          setRenamingTarget({ kind: 'bot', id: bot.id })
                        }}
                        onContextMenu={e => {
                          e.preventDefault()
                          setContextMenu({ kind: 'bot', botId: bot.id, x: e.clientX, y: e.clientY })
                        }}
                      >
                        <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={22} />
                        {isRenaming ? (
                          <input
                            type="text"
                            className={styles.rowLabel}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              border: '1px solid var(--accent)',
                              borderRadius: '4px',
                              padding: '1px 6px',
                              background: 'var(--bg)',
                              color: 'var(--fg)',
                              font: 'inherit',
                              outline: 'none',
                            }}
                            autoFocus
                            value={renameDraft}
                            onClick={e => e.stopPropagation()}
                            onChange={e => setRenameDraft(e.target.value)}
                            onBlur={() => void commitRename()}
                            onKeyDown={e => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                void commitRename()
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                setRenamingTarget(null)
                              }
                            }}
                          />
                        ) : (
                          <span className={styles.rowStack}>
                            <span className={styles.rowLabel}>{bot.name}</span>
                          </span>
                        )}

                        {!isRenaming && (
                          metrics.waitingCount > 0 ? (
                            <span className={styles.botAttnPill}>{metrics.waitingCount}</span>
                          ) : bot.paused ? (
                            <span className={styles.botTime}>{t('bots_panel_status_paused')}</span>
                          ) : metrics.homeWorking ? (
                            <span className={styles.botSpinner} data-bot-spinner="true" aria-hidden="true" />
                          ) : (metrics.unreadCount > 0 || metrics.unseenSuggestions > 0) ? (
                            <span className={`${styles.dot} ${styles.dotAttn}`} aria-hidden="true" />
                          ) : metrics.latestActivityAt > 0 ? (
                            <span className={styles.botTime}>{formatBotSidebarTime(metrics.latestActivityAt)}</span>
                          ) : null
                        )}
                      </button>
                    </div>
                  )
                })
              )
            )}
          </section>
        </div>

        {!sectionsCollapsed.bots && snap.bots.length === 1 && snap.groups.length === 0 && !hintDismissed && (
          <div className={styles.botHintCard}>
            <div className={styles.botHintHead}>
              <span>{t('bots_starter_hint_title')}</span>
              <button
                type="button"
                className={styles.botHintClose}
                aria-label={t('bots_create_cancel')}
                onClick={dismissStarterHint}
              >
                ×
              </button>
            </div>
            <p className={styles.botHintBody}>{t('bots_starter_hint_body')}</p>
            <button
              type="button"
              className={styles.botHintBtn}
              onClick={() => openBotCreateView('video')}
            >
              {t('bots_starter_hint_action')}
            </button>
          </div>
        )}
      </div>

      {contextMenu?.kind === 'group' && (() => {
        const targetGroup = snap.groups.find(item => item.id === contextMenu.groupId)
        if (!targetGroup) return null
        const idx = snap.groups.findIndex(item => item.id === targetGroup.id)
        return (
          <div
            className={styles.botContextMenu}
            style={{ left: `${Math.min(contextMenu.x, 220)}px`, top: `${contextMenu.y}px` }}
            onClick={e => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                setRenameDraft(targetGroup.name)
                setRenamingTarget({ kind: 'group', id: targetGroup.id })
              }}
            >
              {t('bots_rename')}
            </button>
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                openBotGroupSettingsInPanel(targetGroup.id)
              }}
            >
              {t('bots_group_manage')}
            </button>
            {idx > 0 && (
              <button
                type="button"
                className={styles.botContextItem}
                onClick={() => {
                  setContextMenu(null)
                  moveGroupByOffset(targetGroup.id, -1)
                }}
              >
                {t('bots_move_up')}
              </button>
            )}
            {idx < snap.groups.length - 1 && (
              <button
                type="button"
                className={styles.botContextItem}
                onClick={() => {
                  setContextMenu(null)
                  moveGroupByOffset(targetGroup.id, 1)
                }}
              >
                {t('bots_move_down')}
              </button>
            )}
            <button
              type="button"
              className={`${styles.botContextItem} ${styles.botContextDanger}`}
              onClick={() => {
                setContextMenu(null)
                void confirmAndDissolveBotGroup(targetGroup)
              }}
            >
              {t('bots_group_dissolve')}
            </button>
          </div>
        )
      })()}

      {contextMenu?.kind === 'bot' && (() => {
        const targetBot = snap.bots.find(item => item.id === contextMenu.botId)
        if (!targetBot) return null
        const idx = snap.bots.findIndex(item => item.id === targetBot.id)
        return (
          <div
            className={styles.botContextMenu}
            style={{ left: `${Math.min(contextMenu.x, 220)}px`, top: `${contextMenu.y}px` }}
            onClick={e => e.stopPropagation()}
          >
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                setRenameDraft(targetBot.name)
                setRenamingTarget({ kind: 'bot', id: targetBot.id })
              }}
            >
              {t('bots_rename')}
            </button>
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                void updateBotProfile({ id: targetBot.id, paused: !targetBot.paused }).catch(() => {})
              }}
            >
              {targetBot.paused ? t('bots_panel_resume') : t('bots_panel_pause')}
            </button>
            <button
              type="button"
              className={styles.botContextItem}
              onClick={() => {
                setContextMenu(null)
                openBotOverlaySubMode('settings', { botId: targetBot.id })
              }}
            >
              {t('bots_tab_settings')}
            </button>
            {idx > 0 && (
              <button
                type="button"
                className={styles.botContextItem}
                onClick={() => {
                  setContextMenu(null)
                  moveBotByOffset(targetBot.id, -1)
                }}
              >
                {t('bots_move_up')}
              </button>
            )}
            {idx < snap.bots.length - 1 && (
              <button
                type="button"
                className={styles.botContextItem}
                onClick={() => {
                  setContextMenu(null)
                  moveBotByOffset(targetBot.id, 1)
                }}
              >
                {t('bots_move_down')}
              </button>
            )}
            <button
              type="button"
              className={`${styles.botContextItem} ${styles.botContextDanger}`}
              onClick={() => {
                setContextMenu(null)
                void confirmAndDeleteBot(targetBot)
              }}
            >
              {t('bots_settings_delete_btn')}
            </button>
          </div>
        )
      })()}
    </div>
  )
}

function SecondaryModulePanes() {
  const [section, setSection] = useState<PrimaryRailSection>(() => {
    const attr = document.getElementById('sidebar')?.getAttribute('data-rail-section') as PrimaryRailSection | null
    return attr || 'chats'
  })

  useEffect(() => {
    const onSection = (event: Event) => {
      const next = (event as CustomEvent<{ section: PrimaryRailSection }>).detail?.section
      if (next) setSection(next)
    }
    reconcileCronExpansion(readInitialCronSessionsSnapshot())
    const onCronSessions = (event: Event) => {
      const detail = (event as CustomEvent<CronSessionsSnapshot>).detail
      if (detail) reconcileCronExpansion(detail)
    }
    window.addEventListener(CRON_SIDEBAR_SESSIONS_EVENT, onCronSessions)
    reconcileChannelExpansion(readInitialChannelSessionsSnapshot())
    const onChannelsSessions = (event: Event) => {
      const detail = (event as CustomEvent<ChannelSessionsSnapshot>).detail
      if (detail) reconcileChannelExpansion(detail)
    }
    window.addEventListener(CHANNELS_SIDEBAR_SESSIONS_EVENT, onChannelsSessions)
    reconcileFriendExpansion(readInitialFriendSessionsSnapshot())
    const onFriendsSessions = (event: Event) => {
      const detail = (event as CustomEvent<FriendSidebarSessionsSnapshot>).detail
      if (detail) reconcileFriendExpansion(detail)
    }
    window.addEventListener(FRIENDS_SIDEBAR_SESSIONS_EVENT, onFriendsSessions)
    window.addEventListener(RAIL_SECTION_CHANGE_EVENT, onSection)
    return () => {
      window.removeEventListener(RAIL_SECTION_CHANGE_EVENT, onSection)
      window.removeEventListener(CRON_SIDEBAR_SESSIONS_EVENT, onCronSessions)
      window.removeEventListener(CHANNELS_SIDEBAR_SESSIONS_EVENT, onChannelsSessions)
      window.removeEventListener(FRIENDS_SIDEBAR_SESSIONS_EVENT, onFriendsSessions)
    }
  }, [])

  if (section === 'bots') return <BotsSecondaryPane />
  if (section === 'cron') return <CronSecondaryPane />
  if (section === 'channels') return <ChannelsSecondaryPane />
  if (section === 'memory') return <MemorySecondaryPane />
  if (section === 'teamCollaboration') return <TeamCollaborationSecondaryPane />
  if (section === 'friends') return <FriendsSecondaryPane />
  return null
}

let mountedHost: Element | null = null

export function mountSecondaryModulePanes(): void {
  const host = document.getElementById('sidebar-module-panes')
  if (!host || mountedHost === host) return
  mountedHost = host
  createRoot(host).render(<SecondaryModulePanes />)
}
