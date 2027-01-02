import { useSyncExternalStore } from 'react'
import { questionAnswerKey } from '../../../../contracts/user-questions'
import {
  readPendingAsyncQuestionTurnId,
  resolvePendingApprovalPrompt,
  resolvePendingAsyncQuestionPrompt,
  type SessionPendingPromptItem,
} from '../../chat/approval-prompts-bridge'
import { isTurnInProgressRefusal } from '../../chat/send-refusal'
import { userFacingHostErrorText } from '../../chat/friendly-errors'
import { t as tGlobal } from '../../i18n'
import { dismissActiveFieldInfo } from './FieldInfoButton'
import {
  parseWorkerSessionKey,
  type BotActivitySnapshot,
  BotAutomationSummary,
  BotCreateInput,
  BotDetail,
  BotGlyph,
  BotGroupCreateInput,
  BotGroupListSnapshot,
  BotGroupMessage,
  BotGroupPushEvent,
  BotGroupQuote,
  BotGroupRoomDetail,
  BotGroupSendInput,
  BotGroupSummary,
  BotGroupUpdateInput,
  BotItem,
  BotItemUpsertInput,
  BotListSnapshot,
  BotMemorySnapshot,
  BotProactiveWatchSnapshot,
  BotProactiveWatchSuggestTopicsResult,
  BotTemplateId,
  BotTidyUpState,
  BotTone,
  BotTrackedWorkerSummary,
  BotUpdateInput,
  BotUpNextSnapshot,
  BotFollowupChecksSnapshot,
} from '../../../../shared/bots'

export type BotViewSubMode = 'chat' | 'group' | 'tasks' | 'settings' | 'create' | 'create-group'
export type BotPanelTabMode = 'bot-home' | 'bot-chats' | 'bot-persona' | 'workspace'
export type BotActiveTarget =
  | { kind: 'bot'; botId: string }
  | { kind: 'group'; groupId: string }

export const BOT_GROUP_SCOPE_PREFIX = 'bot-group:'

export function botGroupScopeId(groupId: string): string {
  return `${BOT_GROUP_SCOPE_PREFIX}${groupId}`
}

export function parseBotGroupScopeId(scopeId: string | null | undefined): string | null {
  if (typeof scopeId !== 'string' || !scopeId.startsWith(BOT_GROUP_SCOPE_PREFIX)) return null
  const id = scopeId.slice(BOT_GROUP_SCOPE_PREFIX.length).trim()
  return id || null
}

export interface BotDispatchedSessionInfo {
  id: string
  botId: string
  botName: string
  botTone: BotTone
  botGlyph: BotGlyph
  botAvatarUrl?: string | null
  title: string
  projectName: string | null
  channelId?: string | null
  channelName?: string | null
  workdir: string | null
  gitBranch: string | null
  isWorktree: boolean
  isAutomation?: boolean
  hostId?: string | null
  hostName?: string | null
  remoteOffline?: boolean
  updatedAt: number
  working: boolean
  waiting: boolean
  waitingKind: 'approval' | 'input' | null
  unread: boolean
  unreadCount?: number
}

export interface BotGroupAttachmentDraft {
  path: string
  name: string
  previewUrl?: string
  isImage?: boolean
  mime?: string
  size?: number
  kind?: 'file' | 'pasted-text'
  pastedPreview?: string
  characterCount?: number
}

export interface BotGroupComposerDraft {
  text: string
  attachments: BotGroupAttachmentDraft[]
  quotes?: BotGroupQuote[]
}

export type BotManualLookFeedback =
  | { kind: 'up_to_date'; runId: string }
  | { kind: 'failed'; runId: string; timedOut: boolean }

export interface BotsClientState {
  loaded: boolean
  bots: BotDetail[]
  order: string[]
  groupsLoaded: boolean
  groups: BotGroupSummary[]
  groupOrder: string[]
  activeBotId: string | null
  activeGroupId: string | null
  activeTarget: BotActiveTarget | null
  roomsByGroupId: Record<string, BotGroupRoomDetail>
  draftsByGroupId: Record<string, BotGroupComposerDraft>
  subMode: BotViewSubMode
  createTemplateId: BotTemplateId | null
  dispatchedSessions: BotDispatchedSessionInfo[]
  homeSessionStatusById: Record<string, { working: boolean; waiting: boolean; unread: boolean; updatedAt: number }>
  ackTaskUnreadByBotId: Record<string, Record<string, number>>
  activityByBotId: Record<string, BotActivitySnapshot>
  submittedDecisions?: Record<string, Record<string, number>>
  manualLookFeedbackByBotId: Record<string, BotManualLookFeedback | undefined>
  panelMode: string
  panelOpen: boolean
  settingsOpenInPanel: boolean
  railSection: string
}

const BOT_ACK_TASK_UNREAD_STORAGE_KEY = 'klaus_bots_ack_task_unread_v1'

function loadStoredBotAckTaskUnread(): Record<string, Record<string, number>> {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(BOT_ACK_TASK_UNREAD_STORAGE_KEY) : null
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, Record<string, number>> = {}
    for (const [botId, inner] of Object.entries(parsed as Record<string, unknown>)) {
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue
      const row: Record<string, number> = {}
      for (const [taskId, count] of Object.entries(inner as Record<string, unknown>)) {
        if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
          row[taskId] = Math.floor(count)
        }
      }
      if (Object.keys(row).length > 0) out[botId] = row
    }
    return out
  } catch {
    return {}
  }
}

function persistBotAckTaskUnread(next: Record<string, Record<string, number>>): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(BOT_ACK_TASK_UNREAD_STORAGE_KEY, JSON.stringify(next))
    }
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

function effectiveTaskUnreadUnits(task: BotDispatchedSessionInfo): number {
  if (!task.unread || task.waiting || task.working) return 0
  return typeof task.unreadCount === 'number' && task.unreadCount > 0 ? Math.floor(task.unreadCount) : 1
}

let state: BotsClientState = {
  loaded: false,
  bots: [],
  order: [],
  groupsLoaded: false,
  groups: [],
  groupOrder: [],
  activeBotId: null,
  activeGroupId: null,
  activeTarget: null,
  roomsByGroupId: {},
  draftsByGroupId: {},
  subMode: 'chat',
  createTemplateId: null,
  dispatchedSessions: [],
  homeSessionStatusById: {},
  ackTaskUnreadByBotId: loadStoredBotAckTaskUnread(),
  activityByBotId: {},
  manualLookFeedbackByBotId: {},
  panelMode: 'bot-home',
  panelOpen: false,
  settingsOpenInPanel: false,
  railSection: 'chats',
}

const listeners = new Set<() => void>()
let botSurfaceNavSeq = 0

function win(): any {
  return typeof window !== 'undefined' ? window : undefined
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function subscribeBotsState(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getBotsState(): BotsClientState {
  return state
}

export function useBotsState(): BotsClientState {
  return useSyncExternalStore(subscribeBotsState, getBotsState, getBotsState)
}

function notifyBadgesAndStrip(): void {
  win()?.klausSyncBotsBadges?.()
  win()?.KlausPanelTabs?.syncBotScope?.()
}

const toastedBotErrors = new WeakSet<object>()
let lastPrimitiveToastKey = ''
let lastPrimitiveToastAt = 0

export function notifyBotActionErrorOnce(error: unknown): void {
  if (error && typeof error === 'object') {
    if (toastedBotErrors.has(error)) return
    toastedBotErrors.add(error)
  } else {
    const now = Date.now()
    const key = String(error ?? '').trim()
    if (key && key === lastPrimitiveToastKey && now - lastPrimitiveToastAt < 300) return
    lastPrimitiveToastKey = key
    lastPrimitiveToastAt = now
  }
  const message = formatBotUserFacingError(error)
  if (!message) return
  win()?.showToast?.(message)
}

export function applyBotsSnapshot(snapshot: BotListSnapshot): void {
  const nextActive = state.activeBotId && snapshot.bots.some(b => b.id === state.activeBotId)
    ? state.activeBotId
    : (snapshot.bots[0]?.id ?? null)
  const botMap = new Map(snapshot.bots.map(b => [b.id, b]))
  const validIds = new Set(botMap.keys())
  const nextActivity: Record<string, BotActivitySnapshot> = {}
  for (const [id, act] of Object.entries(state.activityByBotId)) {
    if (validIds.has(id)) nextActivity[id] = act
  }
  const nextAckUnread: Record<string, Record<string, number>> = {}
  for (const [id, map] of Object.entries(state.ackTaskUnreadByBotId)) {
    if (validIds.has(id)) nextAckUnread[id] = map
  }
  const nextManualFeedback: Record<string, BotManualLookFeedback | undefined> = {}
  for (const [id, fb] of Object.entries(state.manualLookFeedbackByBotId)) {
    if (validIds.has(id) && fb) nextManualFeedback[id] = fb
  }
  for (const id of [...manualLookWatchByBotId.keys()]) {
    if (!validIds.has(id)) clearManualLookTimersAndWatch(id)
  }
  for (const id of [...manualLookFeedbackTimers.keys()]) {
    if (!validIds.has(id)) clearManualLookTimersAndWatch(id)
  }
  const syncSummaryMembers = (group: BotGroupSummary): BotGroupSummary => ({
    ...group,
    memberSnapshots: group.memberSnapshots.map(ms => {
      const live = botMap.get(ms.botId)
      if (!live) return ms
      return {
        ...ms,
        name: live.name,
        tone: live.tone,
        glyph: live.glyph,
        avatarDataUrl: live.avatarDataUrl ?? null,
        description: live.description,
        paused: live.paused,
      }
    }),
  })
  const nextGroups = state.groups.map(syncSummaryMembers)
  const nextRooms: Record<string, BotGroupRoomDetail> = {}
  for (const [gid, room] of Object.entries(state.roomsByGroupId)) {
    nextRooms[gid] = {
      ...room,
      group: syncSummaryMembers(room.group),
    }
  }
  const nextTarget: BotActiveTarget | null = state.activeTarget?.kind === 'group'
    ? state.activeTarget
    : nextActive
      ? { kind: 'bot', botId: nextActive }
      : null
  state = {
    ...state,
    loaded: true,
    bots: snapshot.bots,
    order: snapshot.order,
    groups: nextGroups,
    roomsByGroupId: nextRooms,
    activeBotId: nextActive,
    activeTarget: nextTarget,
    ackTaskUnreadByBotId: nextAckUnread,
    activityByBotId: nextActivity,
    submittedDecisions: Object.fromEntries(
      Object.entries(state.submittedDecisions ?? {}).filter(([botId]) => validIds.has(botId)),
    ),
    manualLookFeedbackByBotId: nextManualFeedback,
    ...(snapshot.bots.length === 0 && state.subMode !== 'create' ? { subMode: 'create' as const } : {}),
  }
  for (const bot of snapshot.bots) {
    if (isBotHomeCurrentlyVisible(bot)) {
      acknowledgeBotHomeSeen(bot.id)
    }
  }
  emit()
  notifyBadgesAndStrip()
  if (nextActive) {
    // A new push can arrive while an older snapshot is still in flight.
    if (activityInflight.has(nextActive)) pendingActivityRefresh.add(nextActive)
    else void refreshBotActivity(nextActive)
  }
}

export function applyBotGroupsSnapshot(snapshot: BotGroupListSnapshot): void {
  const validIds = new Set(snapshot.groups.map(g => g.id))
  const nextRooms: Record<string, BotGroupRoomDetail> = {}
  for (const [gid, room] of Object.entries(state.roomsByGroupId)) {
    if (!validIds.has(gid)) continue
    const summary = snapshot.groups.find(g => g.id === gid)
    nextRooms[gid] = summary ? { ...room, group: summary } : room
  }
  const activeStillExists = Boolean(state.activeGroupId && validIds.has(state.activeGroupId))
  const nextActiveGroupId = activeStillExists ? state.activeGroupId : (snapshot.groups[0]?.id ?? null)
  const lostActiveGroup = state.subMode === 'group' && !activeStillExists
  state = {
    ...state,
    groupsLoaded: true,
    groups: snapshot.groups,
    groupOrder: snapshot.order,
    activeGroupId: nextActiveGroupId,
    roomsByGroupId: nextRooms,
    ...(lostActiveGroup
      ? {
          subMode: 'chat' as const,
          activeTarget: state.activeBotId ? { kind: 'bot', botId: state.activeBotId } : null,
        }
      : {}),
  }
  emit()
  notifyBadgesAndStrip()
}

export function formatBotUserFacingError(error: unknown, fallback?: string): string {
  const formatted = userFacingHostErrorText(error, tGlobal)
  return formatted || fallback || tGlobal('chat_error_generic')
}

export function handleBotGroupPushEvent(event: BotGroupPushEvent): void {
  if (!event || typeof event !== 'object') return
  if (event.type === 'groups-changed') {
    applyBotGroupsSnapshot(event.snapshot)
    return
  }
  if (event.type === 'room-updated') {
    const existingRoom = state.roomsByGroupId[event.groupId]
    const nextGroups = state.groups.some(g => g.id === event.groupId)
      ? state.groups.map(g => (g.id === event.groupId ? event.group : g))
      : [event.group, ...state.groups]
    let nextMessages = existingRoom?.messages ?? []
    if (event.message) {
      const idx = nextMessages.findIndex(m => m.id === event.message!.id)
      nextMessages = idx >= 0
        ? nextMessages.map((m, i) => (i === idx ? event.message! : m))
        : [...nextMessages, event.message].sort((a, b) => a.sequence - b.sequence)
    }
    const viewingThisGroup = state.railSection === 'bots'
      && state.subMode === 'group'
      && state.activeGroupId === event.groupId
    state = {
      ...state,
      groups: nextGroups,
      roomsByGroupId: {
        ...state.roomsByGroupId,
        [event.groupId]: {
          group: viewingThisGroup ? { ...event.group, unreadCount: 0 } : event.group,
          messages: nextMessages,
          hasEarlier: existingRoom?.hasEarlier ?? false,
        },
      },
    }
    if (viewingThisGroup && event.group.unreadCount > 0 && win()?.klaus?.bots?.markGroupRead) {
      void win().klaus.bots.markGroupRead({ id: event.groupId, viewing: true }).catch(() => {})
    }
    emit()
    notifyBadgesAndStrip()
    return
  }
  if (event.type === 'turn-delta') {
    const existingRoom = state.roomsByGroupId[event.groupId]
    if (!existingRoom) return
    const nextMessages = existingRoom.messages.map(msg => {
      if (msg.id !== event.messageId) return msg
      return {
        ...msg,
        turns: msg.turns.map(turn => {
          if (turn.turnId !== event.turnId) return turn
          return {
            ...turn,
            status: event.status,
            text: event.text,
            createdThreadIds: event.createdThreadIds,
            ...(event.activities ? { activities: event.activities } : {}),
            ...(event.error ? { error: formatBotUserFacingError(event.error) } : {}),
          }
        }),
      }
    })
    state = {
      ...state,
      roomsByGroupId: {
        ...state.roomsByGroupId,
        [event.groupId]: {
          ...existingRoom,
          messages: nextMessages,
        },
      },
    }
    emit()
  }
}

let loadInflight: Promise<BotListSnapshot | null> | null = null

export async function refreshBotsList(): Promise<BotListSnapshot | null> {
  if (!win()?.klaus?.bots?.list) return null
  if (loadInflight) return loadInflight
  loadInflight = win().klaus.bots.list()
    .then((snapshot: BotListSnapshot) => {
      applyBotsSnapshot(snapshot)
      return snapshot
    })
    .catch(() => null)
    .finally(() => {
      loadInflight = null
    })
  return loadInflight
}

let groupsInflight: Promise<BotGroupListSnapshot | null> | null = null

export async function refreshBotGroupsList(): Promise<BotGroupListSnapshot | null> {
  if (!win()?.klaus?.bots?.listGroups) return null
  if (groupsInflight) return groupsInflight
  groupsInflight = win().klaus.bots.listGroups()
    .then((snapshot: BotGroupListSnapshot) => {
      applyBotGroupsSnapshot(snapshot)
      return snapshot
    })
    .catch(() => null)
    .finally(() => {
      groupsInflight = null
    })
  return groupsInflight
}

export async function loadBotGroupRoom(
  groupId: string,
  options?: { beforeSequence?: number },
): Promise<BotGroupRoomDetail | null> {
  if (!groupId || !win()?.klaus?.bots?.groupRoom) return null
  try {
    const detail: BotGroupRoomDetail = await win().klaus.bots.groupRoom({
      id: groupId,
      ...(options?.beforeSequence !== undefined ? { beforeSequence: options.beforeSequence } : {}),
    })
    const prev = state.roomsByGroupId[groupId]
    const mergedMessages = options?.beforeSequence !== undefined && prev
      ? [...detail.messages, ...prev.messages.filter(m => !detail.messages.some(d => d.id === m.id))]
          .sort((a, b) => a.sequence - b.sequence)
      : detail.messages
    state = {
      ...state,
      groups: state.groups.map(g => (g.id === groupId ? detail.group : g)),
      roomsByGroupId: {
        ...state.roomsByGroupId,
        [groupId]: {
          group: detail.group,
          messages: mergedMessages,
          hasEarlier: detail.hasEarlier,
        },
      },
    }
    emit()
    notifyBadgesAndStrip()
    return state.roomsByGroupId[groupId]!
  } catch {
    return null
  }
}

const activityInflight = new Map<string, Promise<BotActivitySnapshot | null>>()
const pendingActivityRefresh = new Set<string>()
const MANUAL_LOOK_UP_TO_DATE_TTL_MS = 5000
const manualLookWatchByBotId = new Map<string, { baselineRunId: string | null; baselineLookedAt: number }>()
const manualLookFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearManualLookFeedbackTimer(botId: string): void {
  const existing = manualLookFeedbackTimers.get(botId)
  if (existing !== undefined) {
    clearTimeout(existing)
    manualLookFeedbackTimers.delete(botId)
  }
}

function clearManualLookTimersAndWatch(botId: string): void {
  clearManualLookFeedbackTimer(botId)
  manualLookWatchByBotId.delete(botId)
}

function scheduleManualUpToDateExpiry(botId: string, runId: string): void {
  clearManualLookFeedbackTimer(botId)
  const timer = setTimeout(() => {
    manualLookFeedbackTimers.delete(botId)
    const current = state.manualLookFeedbackByBotId[botId]
    if (current?.kind === 'up_to_date' && current.runId === runId) {
      state = {
        ...state,
        manualLookFeedbackByBotId: {
          ...state.manualLookFeedbackByBotId,
          [botId]: undefined,
        },
      }
      emit()
    }
  }, MANUAL_LOOK_UP_TO_DATE_TTL_MS)
  ;(timer as any).unref?.()
  manualLookFeedbackTimers.set(botId, timer)
}

function computeNextManualLookFeedback(
  botId: string,
  upNext: BotUpNextSnapshot | undefined,
): BotManualLookFeedback | undefined {
  const current = state.manualLookFeedbackByBotId[botId]
  if (!upNext) return current
  if (upNext.state.running) {
    clearManualLookFeedbackTimer(botId)
    return undefined
  }
  const watch = manualLookWatchByBotId.get(botId)
  const outcome = upNext.state.lastManualOutcome
  if (watch && outcome && outcome.runId !== watch.baselineRunId) {
    manualLookWatchByBotId.delete(botId)
    clearManualLookFeedbackTimer(botId)
    if (outcome.status === 'failed') {
      return {
        kind: 'failed',
        runId: outcome.runId,
        timedOut: Boolean(outcome.timedOut),
      }
    }
    if (outcome.addedCount === 0) {
      scheduleManualUpToDateExpiry(botId, outcome.runId)
      return {
        kind: 'up_to_date',
        runId: outcome.runId,
      }
    }
    return undefined
  }
  if (
    current?.kind === 'failed'
    && !upNext.state.error
    && (upNext.state.lastLookedAt ?? 0) > 0
    && !outcome
  ) {
    return undefined
  }
  return current
}

export function dismissBotManualLookFeedback(botId: string): void {
  clearManualLookTimersAndWatch(botId)
  if (!state.manualLookFeedbackByBotId[botId]) return
  state = {
    ...state,
    manualLookFeedbackByBotId: {
      ...state.manualLookFeedbackByBotId,
      [botId]: undefined,
    },
  }
  emit()
}

function projectNameFromRemoteWorkdir(workdir: string | null | undefined): string | null {
  if (!workdir || !workdir.trim()) return null
  const normalized = workdir.trim().replace(/[\\/]+$/, '')
  if (!normalized || /[\\/]sessions[\\/][^\\/]+$/i.test(normalized) || /[\\/]bots[\\/][^\\/]+$/i.test(normalized)) {
    return null
  }
  return normalized.split(/[\\/]/).filter(Boolean).pop() || null
}

function mergeTrackedRemoteWorkers(
  baseDispatched: BotDispatchedSessionInfo[],
  activityByBotId: Record<string, BotActivitySnapshot>,
  bots: BotDetail[],
): BotDispatchedSessionInfo[] {
  const byId = new Map<string, BotDispatchedSessionInfo>()
  for (const row of baseDispatched) byId.set(row.id, { ...row })
  const botById = new Map<string, BotDetail>()
  for (const bot of bots) botById.set(bot.id, bot)

  for (const [botId, activity] of Object.entries(activityByBotId)) {
    const workers = activity?.trackedWorkers
    if (!Array.isArray(workers) || workers.length === 0) continue
    const bot = botById.get(botId)
    for (const worker of workers) {
      if (!worker.hostId || worker.hostId === 'local') continue
      const existing = byId.get(worker.id)
      const workerWorking = worker.status === 'working'
      const workerWaiting = worker.status === 'needs_input'
      if (existing) {
        byId.set(worker.id, {
          ...existing,
          hostId: worker.hostId,
          hostName: worker.hostName ?? existing.hostName ?? null,
          remoteOffline: Boolean(worker.remoteOffline),
          title: existing.title || worker.title || existing.id,
          projectName: existing.projectName ?? projectNameFromRemoteWorkdir(worker.workdir),
          workdir: existing.workdir ?? worker.workdir ?? null,
          working: existing.working || workerWorking,
          waiting: existing.waiting || workerWaiting,
          waitingKind: existing.waitingKind ?? (workerWaiting ? 'input' : null),
          updatedAt: Math.max(existing.updatedAt || 0, worker.updatedAt || 0),
        })
        continue
      }
      byId.set(worker.id, {
        id: worker.id,
        botId,
        botName: bot?.name || botId,
        botTone: (bot?.tone || 'cobalt') as BotTone,
        botGlyph: (bot?.glyph || 'bot') as BotGlyph,
        botAvatarUrl: bot?.avatarDataUrl ?? null,
        title: worker.title || worker.threadId,
        projectName: projectNameFromRemoteWorkdir(worker.workdir),
        workdir: worker.workdir ?? null,
        gitBranch: null,
        isWorktree: false,
        hostId: worker.hostId,
        hostName: worker.hostName ?? null,
        remoteOffline: Boolean(worker.remoteOffline),
        updatedAt: worker.updatedAt || 0,
        working: workerWorking,
        waiting: workerWaiting,
        waitingKind: workerWaiting ? 'input' : null,
        unread: false,
        unreadCount: 0,
      })
    }
  }

  return Array.from(byId.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

// Preserve newer questions and replies if an earlier request finishes last.
function reconcileBotItems(botId: string, before: BotItem[] | undefined, incoming: BotItem[]): BotItem[] {
  const current = state.activityByBotId[botId]?.items
  if (!current) return incoming
  const original = current !== before ? new Set(before?.map(item => item.id)) : null
  const byId = new Map(current.map(item => [item.id, item]))
  const merged: BotItem[] = []
  for (const item of incoming) {
    const latest = byId.get(item.id)
    if (!latest && original?.has(item.id)) continue
    byId.delete(item.id)
    merged.push(latest && latest.updatedAt > item.updatedAt ? latest : item)
  }
  if (!original || !byId.size) return merged
  const added = [...byId.values()].filter(item => !original.has(item.id))
  return [...added, ...merged]
}

export async function refreshBotActivity(botId: string | null | undefined): Promise<BotActivitySnapshot | null> {
  if (!botId || !win()?.klaus?.bots?.activity) return null
  const existing = activityInflight.get(botId)
  if (existing) return existing
  const before = state.activityByBotId[botId]?.items
  const promise = win().klaus.bots.activity({ id: botId })
    .then((snapshot: BotActivitySnapshot) => {
      if (!snapshot || !state.bots.some(b => b.id === botId)) return null
      const activity = { ...snapshot, items: reconcileBotItems(botId, before, snapshot.items) }
      const nextFeedback = computeNextManualLookFeedback(botId, activity.upNext)
      const nextActivityByBotId = {
        ...state.activityByBotId,
        [botId]: activity,
      }
      const nextDispatched = mergeTrackedRemoteWorkers(state.dispatchedSessions, nextActivityByBotId, state.bots)
      state = {
        ...state,
        activityByBotId: nextActivityByBotId,
        dispatchedSessions: nextDispatched,
        manualLookFeedbackByBotId: {
          ...state.manualLookFeedbackByBotId,
          [botId]: nextFeedback,
        },
      }
      const liveBot = findBotById(botId)
      if (isBotHomeCurrentlyVisible(liveBot) && unseenSuggestionsCount(botId, state) > 0) {
        void markBotUpNextSeen(botId)
      }
      emit()
      notifyBadgesAndStrip()
      return activity
    })
    .catch(() => null)
    .finally(() => {
      activityInflight.delete(botId)
      if (pendingActivityRefresh.delete(botId) && state.activeBotId === botId) void refreshBotActivity(botId)
    })
  activityInflight.set(botId, promise)
  return promise
}

export async function refreshAllBotsActivity(): Promise<void> {
  await Promise.all(state.bots.map(bot => refreshBotActivity(bot.id)))
}

function applyUpNextForBot(botId: string, upNext: BotUpNextSnapshot): void {
  const existing = state.activityByBotId[botId]
  if (!existing) {
    void refreshBotActivity(botId)
    return
  }
  const nextFeedback = computeNextManualLookFeedback(botId, upNext)
  state = {
    ...state,
    activityByBotId: {
      ...state.activityByBotId,
      [botId]: {
        ...existing,
        upNext,
      },
    },
    manualLookFeedbackByBotId: {
      ...state.manualLookFeedbackByBotId,
      [botId]: nextFeedback,
    },
  }
  const liveBot = findBotById(botId)
  if (isBotHomeCurrentlyVisible(liveBot) && unseenSuggestionsCount(botId, state) > 0) {
    void markBotUpNextSeen(botId)
  }
  emit()
  notifyBadgesAndStrip()
}

export async function triggerBotLookNow(botId: string): Promise<void> {
  if (!win()?.klaus?.bots?.lookNow) return
  const prevUpNext = state.activityByBotId[botId]?.upNext
  clearManualLookFeedbackTimer(botId)
  manualLookWatchByBotId.set(botId, {
    baselineRunId: prevUpNext?.state.lastManualOutcome?.runId ?? null,
    baselineLookedAt: prevUpNext?.state.lastLookedAt ?? 0,
  })
  if (state.manualLookFeedbackByBotId[botId]) {
    state = {
      ...state,
      manualLookFeedbackByBotId: {
        ...state.manualLookFeedbackByBotId,
        [botId]: undefined,
      },
    }
    emit()
  }
  try {
    const upNext = await win().klaus.bots.lookNow({ botId })
    applyUpNextForBot(botId, upNext)
  } catch (error: any) {
    clearManualLookTimersAndWatch(botId)
    const msg = String(error?.message || error || '')
    state = {
      ...state,
      manualLookFeedbackByBotId: {
        ...state.manualLookFeedbackByBotId,
        [botId]: {
          kind: 'failed',
          runId: `look-err-${Date.now()}`,
          timedOut: /timed out/i.test(msg),
        },
      },
    }
    emit()
  }
}

const stoppingLookBotIds = new Set<string>()
const dismissingSuggestionKeys = new Set<string>()

export async function stopBotLookRun(botId: string): Promise<void> {
  if (stoppingLookBotIds.has(botId)) return
  clearManualLookTimersAndWatch(botId)
  const existing = state.activityByBotId[botId]
  const prevUpNextState = existing?.upNext?.state
  const hadFeedback = Boolean(state.manualLookFeedbackByBotId[botId])
  const shouldOptimisticallyStop = Boolean(prevUpNextState?.running)
  if (hadFeedback || shouldOptimisticallyStop) {
    state = {
      ...state,
      ...(shouldOptimisticallyStop && existing?.upNext
        ? {
            activityByBotId: {
              ...state.activityByBotId,
              [botId]: {
                ...existing,
                upNext: {
                  ...existing.upNext,
                  state: {
                    ...existing.upNext.state,
                    running: false,
                    runningTrigger: undefined,
                  },
                },
              },
            },
          }
        : {}),
      ...(hadFeedback
        ? {
            manualLookFeedbackByBotId: {
              ...state.manualLookFeedbackByBotId,
              [botId]: undefined,
            },
          }
        : {}),
    }
    emit()
    notifyBadgesAndStrip()
  }
  if (!win()?.klaus?.bots?.stopLook) return
  stoppingLookBotIds.add(botId)
  try {
    const upNext = await win().klaus.bots.stopLook({ botId })
    applyUpNextForBot(botId, upNext)
  } catch (error) {
    if (shouldOptimisticallyStop && prevUpNextState) {
      const cur = state.activityByBotId[botId]
      if (cur?.upNext && !cur.upNext.state.running) {
        state = {
          ...state,
          activityByBotId: {
            ...state.activityByBotId,
            [botId]: {
              ...cur,
              upNext: {
                ...cur.upNext,
                state: prevUpNextState,
              },
            },
          },
        }
        emit()
        notifyBadgesAndStrip()
      }
    }
    notifyBotActionErrorOnce(error)
    throw error
  } finally {
    stoppingLookBotIds.delete(botId)
  }
}

export async function dismissBotSuggestion(botId: string, suggestionId: string): Promise<void> {
  if (!win()?.klaus?.bots?.dismissSuggestion) return
  const lockKey = `${botId}:${suggestionId}`
  if (dismissingSuggestionKeys.has(lockKey)) return
  dismissingSuggestionKeys.add(lockKey)

  const existing = state.activityByBotId[botId]
  const prevItem = existing?.upNext?.items?.find(item => item.id === suggestionId) ?? null
  if (existing?.upNext && prevItem && prevItem.status === 'open') {
    state = {
      ...state,
      activityByBotId: {
        ...state.activityByBotId,
        [botId]: {
          ...existing,
          upNext: {
            ...existing.upNext,
            items: existing.upNext.items.map(item =>
              item.id === suggestionId ? { ...item, status: 'dismissed' as const } : item,
            ),
          },
        },
      },
    }
    emit()
    notifyBadgesAndStrip()
  }

  try {
    const upNext = await win().klaus.bots.dismissSuggestion({ botId, suggestionId })
    applyUpNextForBot(botId, upNext)
  } catch (error) {
    if (prevItem) {
      const cur = state.activityByBotId[botId]
      if (cur?.upNext) {
        state = {
          ...state,
          activityByBotId: {
            ...state.activityByBotId,
            [botId]: {
              ...cur,
              upNext: {
                ...cur.upNext,
                items: cur.upNext.items.map(item =>
                  item.id === suggestionId ? prevItem : item,
                ),
              },
            },
          },
        }
        emit()
        notifyBadgesAndStrip()
      }
    }
    notifyBotActionErrorOnce(error)
    throw error
  } finally {
    dismissingSuggestionKeys.delete(lockKey)
  }
}

export async function cancelBotFollowupCheck(
  botId: string,
  checkId: string,
): Promise<BotFollowupChecksSnapshot | null> {
  if (!win()?.klaus?.bots?.cancelFollowupCheck) return null
  const res = await win().klaus.bots.cancelFollowupCheck({ botId, checkId })
  const existing = state.activityByBotId[botId]
  if (existing && res?.followupChecks) {
    state = {
      ...state,
      activityByBotId: {
        ...state.activityByBotId,
        [botId]: {
          ...existing,
          followupChecks: res.followupChecks,
        },
      },
    }
    emit()
  }
  return res?.followupChecks ?? null
}

function applyProactiveWatchForBot(botId: string, snapshot: BotProactiveWatchSnapshot | undefined): void {
  if (!snapshot) return
  const existing = state.activityByBotId[botId]
  if (!existing) {
    void refreshBotActivity(botId)
    return
  }
  state = {
    ...state,
    activityByBotId: {
      ...state.activityByBotId,
      [botId]: {
        ...existing,
        proactiveWatch: snapshot,
      },
    },
  }
  emit()
}

export async function suggestBotProactiveWatchTopics(
  botId: string,
): Promise<BotProactiveWatchSuggestTopicsResult> {
  if (!win()?.klaus?.bots?.suggestProactiveWatchTopics) {
    return { botId, topics: [] }
  }
  return win().klaus.bots.suggestProactiveWatchTopics({ botId })
}

export async function runBotProactiveWatchNow(
  botId: string,
): Promise<BotProactiveWatchSnapshot | null> {
  if (!win()?.klaus?.bots?.runProactiveWatchNow) return null
  const res = await win().klaus.bots.runProactiveWatchNow({ botId })
  applyProactiveWatchForBot(botId, res?.proactiveWatch)
  return res?.proactiveWatch ?? null
}

export async function stopBotProactiveWatch(
  botId: string,
): Promise<BotProactiveWatchSnapshot | null> {
  if (!win()?.klaus?.bots?.stopProactiveWatch) return null
  const res = await win().klaus.bots.stopProactiveWatch({ botId })
  applyProactiveWatchForBot(botId, res?.proactiveWatch)
  return res?.proactiveWatch ?? null
}

const mutingWatchKeys = new Set<string>()

export async function muteBotProactiveWatch(args: {
  botId: string
  kind: 'topic' | 'domain'
  value: string
  label?: string
  unmute?: boolean
}): Promise<BotProactiveWatchSnapshot | null> {
  if (!win()?.klaus?.bots?.muteProactiveWatch) return null
  const lockKey = `${args.botId}:${args.kind}:${args.value}:${Boolean(args.unmute)}`
  if (mutingWatchKeys.has(lockKey)) return state.activityByBotId[args.botId]?.proactiveWatch ?? null
  mutingWatchKeys.add(lockKey)

  const existingWatch = state.activityByBotId[args.botId]?.proactiveWatch
  const prevActiveMutes = existingWatch?.activeMutes
  if (args.unmute && existingWatch && Array.isArray(prevActiveMutes)) {
    const filteredActive = prevActiveMutes.filter(entry => !(entry.kind === args.kind && entry.value === args.value))
    if (filteredActive.length !== prevActiveMutes.length) {
      applyProactiveWatchForBot(args.botId, {
        ...existingWatch,
        activeMutes: filteredActive,
      })
    }
  }

  try {
    const res = await win().klaus.bots.muteProactiveWatch(args)
    applyProactiveWatchForBot(args.botId, res?.proactiveWatch)
    return res?.proactiveWatch ?? null
  } catch (error) {
    const curWatch = state.activityByBotId[args.botId]?.proactiveWatch
    if (args.unmute && curWatch && Array.isArray(prevActiveMutes)) {
      applyProactiveWatchForBot(args.botId, {
        ...curWatch,
        activeMutes: prevActiveMutes,
      })
    }
    notifyBotActionErrorOnce(error)
    throw error
  } finally {
    mutingWatchKeys.delete(lockKey)
  }
}

function nextClientMessageUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`
}

interface StagedOptimisticSessionMessage {
  clientMessageId: string
  readonly wasSteered: boolean
  settleAccepted: (actualSessionId?: string | null) => void
  upgradeToSteer: () => void
  rollback: () => void
}

function stageOptimisticSessionUserMessage(
  sessionId: string | null | undefined,
  text: string,
  localRender?: Record<string, unknown>,
): StagedOptimisticSessionMessage {
  const clientMessageId = nextClientMessageUuid()
  const targetId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : ''
  const stageBridge = win()?.__klausStageProgrammaticUserMessage
    ?? (globalThis as any).__klausStageProgrammaticUserMessage
  if (!targetId || !text || typeof stageBridge !== 'function') {
    return {
      clientMessageId,
      wasSteered: false,
      settleAccepted: () => {},
      upgradeToSteer: () => {},
      rollback: () => {},
    }
  }
  const handle: StagedOptimisticSessionMessage = stageBridge(targetId, text, clientMessageId, localRender)
  win()?.klausSyncTranscriptChromeForSession?.(targetId)
  return {
    clientMessageId: handle.clientMessageId,
    get wasSteered() {
      return handle.wasSteered
    },
    settleAccepted: (actualSessionId?: string | null) => {
      handle.settleAccepted(actualSessionId)
    },
    upgradeToSteer: () => {
      handle.upgradeToSteer()
      win()?.klausSyncTranscriptChromeForSession?.(targetId)
    },
    rollback: () => {
      handle.rollback()
      win()?.klausSyncTranscriptChromeForSession?.(targetId)
    },
  }
}

function isTargetSessionCurrentlyRunning(sessionId: string | null | undefined): boolean {
  const targetId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : ''
  if (!targetId) return false
  if (state.homeSessionStatusById[targetId]?.working === true) return true
  if (typeof win()?.klausIsSessionBusy === 'function' && win().klausIsSessionBusy(targetId) === true) {
    return true
  }
  const streamRunningBridge = win()?.__klausIsProgrammaticTargetSessionRunning
    ?? (globalThis as any).__klausIsProgrammaticTargetSessionRunning
  if (typeof streamRunningBridge === 'function' && streamRunningBridge(targetId) === true) {
    return true
  }
  return false
}

function canEnqueueSessionFollowUp(): boolean {
  return (
    typeof win()?.klausQueueProgrammaticFollowUp === 'function'
    || typeof win()?.klaus?.chat?.clientQueueAdd === 'function'
    || typeof win()?.klaus?.chat?.followUp === 'function'
  )
}

interface ProgrammaticMessageDisplayOptions {
  displayText?: string
  localRender?: Record<string, unknown>
}

async function enqueueSessionFollowUp(
  sessionId: string,
  messageText: string,
  clientMessageId?: string,
  display?: ProgrammaticMessageDisplayOptions,
): Promise<void> {
  const resolvedDisplayText = typeof display?.displayText === 'string' ? display.displayText : messageText
  const extraLocalRender = display?.localRender
  if (typeof win()?.klausQueueProgrammaticFollowUp === 'function') {
    await win().klausQueueProgrammaticFollowUp(sessionId, messageText, {
      clientMessageId,
      ...(typeof display?.displayText === 'string' ? { displayText: display.displayText } : {}),
      ...(extraLocalRender ? { localRender: extraLocalRender } : {}),
    })
    return
  }
  if (typeof win()?.klaus?.chat?.clientQueueAdd === 'function') {
    const id = typeof clientMessageId === 'string' && clientMessageId.trim()
      ? clientMessageId.trim()
      : nextClientMessageUuid()
    const displayMetadata = {
      ...(extraLocalRender ?? {}),
      clientMessageId: id,
      displayText: resolvedDisplayText,
    }
    const queueItem = {
      id,
      source: 'local' as const,
      editing: false,
      text: messageText,
      finalText: messageText,
      displayText: resolvedDisplayText,
      media: [],
      liveAttachments: [],
      selectedTextAttachments: [],
      pastedCards: [],
      clientMessageId: id,
      displayMetadata,
      createdAt: Date.now(),
    }
    const queueResult = await win().klaus.chat.clientQueueAdd(sessionId, id, queueItem)
    if (queueResult && typeof queueResult === 'object' && queueResult.ok === false) {
      throw new Error(
        typeof queueResult.error === 'string' && queueResult.error
          ? formatBotUserFacingError(queueResult.error, tGlobal('follow_up_failed'))
          : tGlobal('follow_up_failed'),
      )
    }
    return
  }
  if (typeof win()?.klaus?.chat?.followUp === 'function') {
    const steerId = typeof clientMessageId === 'string' && clientMessageId.trim()
      ? clientMessageId.trim()
      : nextClientMessageUuid()
    const followUpResult = await win().klaus.chat.followUp(sessionId, messageText, undefined, {
      ...(extraLocalRender ?? {}),
      clientMessageId: steerId,
      displayText: resolvedDisplayText,
      steerMessageId: steerId,
    })
    if (followUpResult && typeof followUpResult === 'object' && followUpResult.ok === false) {
      throw new Error(
        typeof followUpResult.error === 'string' && followUpResult.error
          ? formatBotUserFacingError(followUpResult.error, tGlobal('follow_up_failed'))
          : tGlobal('follow_up_failed'),
      )
    }
    return
  }
  throw new Error(tGlobal('follow_up_failed'))
}

export async function acceptBotSuggestion(botId: string, suggestionId: string): Promise<void> {
  if (!win()?.klaus?.bots?.startSuggestion) return
  const bot = state.bots.find(b => b.id === botId) ?? null
  const suggestion = state.activityByBotId[botId]?.upNext?.items?.find(
    item => item.id === suggestionId && item.status === 'open',
  ) ?? null
  const homeBusy = isTargetSessionCurrentlyRunning(bot?.homeSessionId ?? null)
  const staged = homeBusy
    ? null
    : stageOptimisticSessionUserMessage(bot?.homeSessionId ?? null, suggestion?.ask ?? '', {
        origin: 'bot-suggestion',
        composerAuthored: false,
      })
  const clientMessageId = staged?.clientMessageId ?? nextClientMessageUuid()
  let res: { suggestion: unknown; sessionId: string; sent: boolean; queued?: boolean; upNext: BotUpNextSnapshot }
  try {
    res = await win().klaus.bots.startSuggestion({
      botId,
      suggestionId,
      sendImmediately: true,
      clientMessageId,
    })
  } catch (error) {
    staged?.rollback()
    throw error
  }
  if (res.queued === true) {
    staged?.rollback()
  } else {
    staged?.settleAccepted(res.sessionId)
  }
  applyUpNextForBot(botId, res.upNext)
  await openBotHomeChat(botId)
}

export async function markBotUpNextSeen(botId: string): Promise<void> {
  const existing = state.activityByBotId[botId]
  if (existing?.upNext) {
    let maxCreatedAt = Math.max(Date.now(), existing.upNext.state.seenAt || 0)
    for (const item of existing.upNext.items) {
      if (item.status === 'open' && item.createdAt > maxCreatedAt) maxCreatedAt = item.createdAt
    }
    if (maxCreatedAt > (existing.upNext.state.seenAt || 0)) {
      state = {
        ...state,
        activityByBotId: {
          ...state.activityByBotId,
          [botId]: {
            ...existing,
            upNext: {
              ...existing.upNext,
              state: {
                ...existing.upNext.state,
                seenAt: maxCreatedAt,
              },
            },
          },
        },
      }
      emit()
      notifyBadgesAndStrip()
    }
  }
  if (!win()?.klaus?.bots?.markUpNextSeen) return
  const upNext = await win().klaus.bots.markUpNextSeen({ botId })
  applyUpNextForBot(botId, upNext)
}

function applyTidyUpForBot(botId: string, tidyUp: BotTidyUpState | undefined): void {
  if (!tidyUp) return
  const existing = state.activityByBotId[botId]
  if (!existing) {
    void refreshBotActivity(botId)
    return
  }
  state = {
    ...state,
    activityByBotId: {
      ...state.activityByBotId,
      [botId]: {
        ...existing,
        tidyUp,
      },
    },
  }
  emit()
}

export async function triggerBotMemoryTidyNow(botId: string): Promise<BotMemorySnapshot | null> {
  if (!win()?.klaus?.bots?.writeMemory) return null
  try {
    const mem: BotMemorySnapshot = await win().klaus.bots.writeMemory({ id: botId, action: 'tidy-now' })
    applyTidyUpForBot(botId, mem.tidyUp)
    return mem
  } catch (error) {
    await refreshBotActivity(botId).catch(() => {})
    throw error
  }
}

const stoppingTidyBotIds = new Set<string>()

export async function stopBotMemoryTidyRun(botId: string): Promise<BotMemorySnapshot | null> {
  if (!win()?.klaus?.bots?.writeMemory) return null
  if (stoppingTidyBotIds.has(botId)) return null
  stoppingTidyBotIds.add(botId)

  const prevTidy = state.activityByBotId[botId]?.tidyUp
  if (prevTidy?.running) {
    applyTidyUpForBot(botId, { ...prevTidy, running: false })
  }

  try {
    const mem: BotMemorySnapshot = await win().klaus.bots.writeMemory({ id: botId, action: 'tidy-stop' })
    applyTidyUpForBot(botId, mem.tidyUp)
    return mem
  } catch (error) {
    if (prevTidy?.running && state.activityByBotId[botId]?.tidyUp && !state.activityByBotId[botId]?.tidyUp?.running) {
      applyTidyUpForBot(botId, prevTidy)
    }
    notifyBotActionErrorOnce(error)
    throw error
  } finally {
    stoppingTidyBotIds.delete(botId)
  }
}

function executionItemLinkRank(
  item: Pick<BotItem, 'linkedSessionIds'> & Partial<Pick<BotItem, 'purpose' | 'needsYouReason' | 'linkedAutomationIds'>>,
): number | null {
  if (item.purpose === 'decision' || item.needsYouReason === 'decision') return null
  const sessionCount = item.linkedSessionIds.length
  const hasAutomations = (item.linkedAutomationIds?.length ?? 0) > 0
  if (item.purpose === 'execution' && sessionCount === 1 && !hasAutomations) return 0
  if (item.purpose === 'execution' && !hasAutomations) return 1
  if (sessionCount <= 1) return 2
  return 3
}

export function findLinkedItemForDispatchedSession(
  threadId: string,
  s: BotsClientState = state,
): BotItem | null {
  if (!threadId) return null
  const parsed = parseWorkerSessionKey(threadId)
  const candidateKeys = new Set<string>([threadId])
  if (parsed.sessionKey) candidateKeys.add(parsed.sessionKey)
  if (!parsed.isRemote && parsed.threadId) candidateKeys.add(parsed.threadId)

  let bestItem: BotItem | null = null
  let bestRank = Number.POSITIVE_INFINITY
  for (const act of Object.values(s.activityByBotId)) {
    for (const item of act.items) {
      if (!item.linkedSessionIds.some(id => candidateKeys.has(id))) continue
      const rank = executionItemLinkRank(item)
      if (rank === null) continue
      if (
        rank < bestRank
        || (rank === bestRank && bestItem && item.updatedAt > bestItem.updatedAt)
      ) {
        bestItem = item
        bestRank = rank
      }
    }
  }
  return bestItem
}

export function findTrackedWorkerForDispatchedSession(
  threadId: string,
  s: BotsClientState = state,
): BotTrackedWorkerSummary | null {
  if (!threadId) return null
  const parsed = parseWorkerSessionKey(threadId)
  for (const act of Object.values(s.activityByBotId)) {
    const workers = act.trackedWorkers
    if (!Array.isArray(workers)) continue
    const found = workers.find(worker => (
      worker.id === threadId
      || (parsed.sessionKey && worker.id === parsed.sessionKey)
      || (!parsed.isRemote && parsed.threadId && worker.threadId === parsed.threadId)
    ))
    if (found) return found
  }
  return null
}

export type BotCardStatusBadgeKind =
  | 'waiting'
  | 'rate_waiting'
  | 'working'
  | 'failed'
  | 'stopped'
  | 'done'
  | 'unknown'

export function resolveBotCardStatusBadge(input: {
  waiting?: boolean
  working?: boolean
  hasSessionRecord?: boolean
  linkedItem?: (Pick<BotItem, 'status' | 'needsYouReason'> & Partial<Pick<BotItem, 'purpose' | 'linkedSessionIds'>>) | null
  trackedWorker?: Pick<BotTrackedWorkerSummary, 'status' | 'usageLimitResetAt'> | null
  nowMs?: number
}): { kind: BotCardStatusBadgeKind; labelKey: string } {
  const now = input.nowMs ?? Date.now()
  const itemSessionCount = input.linkedItem?.linkedSessionIds?.length ?? 0
  const itemIsDecision = input.linkedItem?.purpose === 'decision' || input.linkedItem?.needsYouReason === 'decision'
  const itemTracksSingleExecution =
    Boolean(input.linkedItem)
    && !itemIsDecision
    && (input.linkedItem?.purpose === 'execution' || itemSessionCount <= 1)
  const itemTracksSingleSession = Boolean(input.linkedItem) && !itemIsDecision && itemSessionCount <= 1
  const exclusiveItemCanceled = itemTracksSingleExecution && input.linkedItem?.status === 'canceled'
  const exclusiveItemDone = itemTracksSingleExecution && input.linkedItem?.status === 'done'
  const exclusiveItemClosed = exclusiveItemCanceled || exclusiveItemDone

  if (input.waiting || (input.trackedWorker?.status === 'needs_input' && !exclusiveItemClosed)) {
    return { kind: 'waiting', labelKey: 'bots_card_status_waiting' }
  }
  if (input.working || input.trackedWorker?.status === 'working') {
    return { kind: 'working', labelKey: 'bots_card_status_working' }
  }
  const workerRateLimitExpired =
    input.trackedWorker?.status === 'waiting'
    && typeof input.trackedWorker.usageLimitResetAt === 'number'
    && Number.isFinite(input.trackedWorker.usageLimitResetAt)
    && input.trackedWorker.usageLimitResetAt > 0
    && input.trackedWorker.usageLimitResetAt <= now

  if (input.trackedWorker) {
    if (input.trackedWorker.status === 'waiting') {
      if (!exclusiveItemClosed && !workerRateLimitExpired) {
        return { kind: 'rate_waiting', labelKey: 'bots_item_status_waiting' }
      }
      if (exclusiveItemCanceled || workerRateLimitExpired) {
        return { kind: 'stopped', labelKey: 'bots_card_status_stopped' }
      }
      return { kind: 'done', labelKey: 'bots_card_status_done' }
    }
    if (input.trackedWorker.status === 'failed') {
      return { kind: 'failed', labelKey: 'bots_card_status_failed' }
    }
    if (input.trackedWorker.status === 'stopped') {
      return { kind: 'stopped', labelKey: 'bots_card_status_stopped' }
    }
    return { kind: 'done', labelKey: 'bots_card_status_done' }
  }

  if (itemTracksSingleSession && input.linkedItem?.status === 'waiting') {
    return { kind: 'rate_waiting', labelKey: 'bots_item_status_waiting' }
  }
  if (
    itemTracksSingleExecution
    && input.linkedItem?.status === 'needs_you'
    && input.linkedItem.needsYouReason === 'worker_failed'
  ) {
    return { kind: 'failed', labelKey: 'bots_card_status_failed' }
  }
  if (exclusiveItemCanceled) {
    return { kind: 'stopped', labelKey: 'bots_card_status_stopped' }
  }
  if (!input.linkedItem && input.hasSessionRecord !== true) {
    return { kind: 'unknown', labelKey: '' }
  }
  return { kind: 'done', labelKey: 'bots_card_status_done' }
}

export type BotDispatchedSessionDisplayStatus =
  | 'waiting'
  | 'rate_waiting'
  | 'needs_you'
  | 'working'
  | 'failed'
  | 'stopped'
  | 'canceled'
  | 'done'

export function resolveDispatchedSessionDisplayStatus(
  row: Pick<BotDispatchedSessionInfo, 'id' | 'botId' | 'working' | 'waiting'>,
  s: BotsClientState = state,
  nowMs: number = Date.now(),
): BotDispatchedSessionDisplayStatus {
  if (row.waiting) return 'waiting'
  if (row.working) return 'working'
  const linkedItem = findLinkedItemForDispatchedSession(row.id, s)
  const trackedWorker = findTrackedWorkerForDispatchedSession(row.id, s)
  const itemSessionCount = linkedItem?.linkedSessionIds.length ?? 0
  const itemIsDecision = linkedItem?.purpose === 'decision' || linkedItem?.needsYouReason === 'decision'
  const itemTracksSingleExecution =
    Boolean(linkedItem)
    && !itemIsDecision
    && (linkedItem?.purpose === 'execution' || itemSessionCount <= 1)
  const itemTracksSingleSession = Boolean(linkedItem) && !itemIsDecision && itemSessionCount <= 1
  const exclusiveItemCanceled = itemTracksSingleExecution && linkedItem?.status === 'canceled'
  const exclusiveItemDone = itemTracksSingleExecution && linkedItem?.status === 'done'
  const exclusiveItemClosed = exclusiveItemCanceled || exclusiveItemDone

  if (trackedWorker) {
    if (trackedWorker.status === 'needs_input') {
      if (!exclusiveItemClosed) return 'waiting'
      return exclusiveItemCanceled ? 'canceled' : 'done'
    }
    if (trackedWorker.status === 'working') return 'working'
    if (trackedWorker.status === 'waiting') {
      if (exclusiveItemCanceled) return 'canceled'
      if (exclusiveItemDone) return 'done'
      const expired =
        typeof trackedWorker.usageLimitResetAt === 'number'
        && Number.isFinite(trackedWorker.usageLimitResetAt)
        && trackedWorker.usageLimitResetAt > 0
        && trackedWorker.usageLimitResetAt <= nowMs
      return expired ? 'stopped' : 'rate_waiting'
    }
    if (trackedWorker.status === 'failed') {
      return itemTracksSingleExecution && linkedItem?.status === 'needs_you' ? 'needs_you' : 'failed'
    }
    if (trackedWorker.status === 'stopped') {
      return exclusiveItemCanceled ? 'canceled' : 'stopped'
    }
    return 'done'
  }

  if (linkedItem && itemTracksSingleExecution) {
    if (linkedItem.status === 'needs_you') return 'needs_you'
    if (itemTracksSingleSession && linkedItem.status === 'waiting') return 'rate_waiting'
    if (linkedItem.status === 'canceled') return 'canceled'
    if (linkedItem.status === 'done') return 'done'
  }
  const automations = s.activityByBotId[row.botId]?.automations ?? []
  const matchingAuto = automations.find(a => a.lastRun?.sessionId === row.id) ?? null
  if (matchingAuto?.lastRun?.status === 'failed') return 'needs_you'
  if (matchingAuto?.lastRun?.status === 'stopped') return 'canceled'
  return 'done'
}

export type BotNeedsYouQuickAction =
  | { kind: 'open_session'; targetSessionId: string }
  | { kind: 'retry_automation'; automation: BotAutomationSummary }
  | { kind: 'retry_worker'; targetSessionId: string }
  | { kind: 'confirm' }

export function resolveNeedsYouQuickAction(
  botId: string,
  item: Pick<BotItem, 'linkedSessionIds'> & Partial<Pick<BotItem, 'linkedAutomationIds' | 'needsYouReason' | 'notes'>>,
  linkedInfo?: Pick<BotDispatchedSessionInfo, 'id' | 'waiting'> | null,
  activity?: BotActivitySnapshot | null,
): BotNeedsYouQuickAction {
  const linkedSessionId = item.linkedSessionIds[0] ?? null
  if (linkedSessionId && linkedInfo?.waiting === true) {
    return { kind: 'open_session', targetSessionId: linkedSessionId }
  }
  const linkedAutomationIds = item.linkedAutomationIds ?? []
  if (linkedAutomationIds.length > 0 && item.needsYouReason !== 'decision') {
    const automations = activity?.automations ?? state.activityByBotId[botId]?.automations ?? []
    const linkedAutomation = linkedAutomationIds
      .map(id => automations.find(a => a.id === id))
      .find((a): a is BotAutomationSummary => Boolean(a))
      ?? null
    const looksLikeAutomationFailure =
      item.needsYouReason === 'automation_failed'
      || linkedAutomation?.lastRun?.status === 'failed'
      || Boolean(item.notes?.some(n => n.role === 'system' && n.text.startsWith('Scheduled run failed:')))
    if (linkedAutomation && looksLikeAutomationFailure) {
      return { kind: 'retry_automation', automation: linkedAutomation }
    }
  }
  if (linkedSessionId && item.needsYouReason === 'worker_failed') {
    return { kind: 'retry_worker', targetSessionId: linkedSessionId }
  }
  return { kind: 'confirm' }
}

export function formatNeedsYouOptionReply(
  selectedLabels: readonly string[],
  otherText = '',
  multiSelect = false,
): string {
  const labels = selectedLabels.map(s => s.trim()).filter(Boolean)
  const custom = otherText.trim()
  if (labels.length === 0) return custom
  const isZh = (win()?.currentLang ?? 'en') === 'zh'
  const sep = isZh ? '、' : ', '
  const parts = multiSelect && custom ? [...labels, custom] : labels
  return `${tGlobal('bots_home_options_selected_prefix')}${parts.join(sep)}`
}

export async function respondToLiveWorkerAskPrompt(
  sessionId: string,
  prompt: SessionPendingPromptItem,
  selectedRawLabels: readonly string[],
  otherText = '',
): Promise<{ answered: true }> {
  const rawQuestions = Array.isArray(prompt.req.toolInput?.questions) ? prompt.req.toolInput.questions : []
  const firstQuestion = rawQuestions.length === 1 && rawQuestions[0] && typeof rawQuestions[0] === 'object'
    ? (rawQuestions[0] as { id?: string; question?: string; multiSelect?: boolean })
    : null
  if (!firstQuestion || typeof firstQuestion.question !== 'string' || !firstQuestion.question.trim()) {
    throw new Error(tGlobal('bots_home_options_submit_failed'))
  }
  const selected = selectedRawLabels.map(s => s.trim()).filter(Boolean)
  const custom = firstQuestion.multiSelect === true || selected.length === 0 ? otherText.trim() : ''
  const parts = [...selected, custom].filter(Boolean)
  if (parts.length === 0) {
    throw new Error(tGlobal('bots_home_options_submit_failed'))
  }
  const answerValue = parts.join(', ')
  const answers: Record<string, string> = {
    [questionAnswerKey({ id: firstQuestion.id, question: firstQuestion.question })]: answerValue,
  }
  const req = prompt.req
  if (req.responseChannel === 'async-question') {
    const turnId = (typeof req.turnId === 'string' && req.turnId.trim())
      || readPendingAsyncQuestionTurnId(sessionId, req.requestId)
      || ''
    if (!turnId) {
      throw new Error(tGlobal('bots_home_options_submit_failed'))
    }
    const clientResponseId = crypto.randomUUID()
    const asyncResult = await win()?.klaus?.question?.answer?.(
      sessionId,
      req.requestId,
      turnId,
      clientResponseId,
      answers,
    )
    if (!asyncResult || asyncResult.accepted !== true) {
      const errMsg = typeof asyncResult?.error === 'string' && asyncResult.error.trim()
        ? `${tGlobal('bots_home_options_submit_failed')}${formatBotUserFacingError(asyncResult.error)}`
        : tGlobal('bots_home_options_submit_failed')
      throw new Error(errMsg)
    }
    const resolvedState = asyncResult.state === 'pending'
      || asyncResult.state === 'answered'
      || asyncResult.state === 'expired'
      || asyncResult.state === 'cancelled'
      ? asyncResult.state
      : 'answered'
    resolvePendingAsyncQuestionPrompt({
      sessionId,
      requestId: req.requestId,
      turnId,
      state: resolvedState,
      answers,
    })
    win()?.untrackApprovalRequest?.(req.requestId)
    resolvePendingApprovalPrompt(sessionId, req.requestId, { mode: 'submitted', answers })
    return { answered: true }
  }
  const result = req.responseChannel === 'elicit'
    ? await win()?.klaus?.elicit?.respond?.(req.requestId, { kind: 'answers', answers })
    : await win()?.klaus?.permission?.respond?.(req.requestId, 'allow', undefined, {
        ...(req.toolInput ?? {}),
        answers,
      })
  if (result?.ok === false) {
    const errMsg = typeof result?.error === 'string' && result.error.trim()
      ? `${tGlobal('bots_home_options_submit_failed')}${formatBotUserFacingError(result.error)}`
      : tGlobal('bots_home_options_submit_failed')
    throw new Error(errMsg)
  }
  win()?.untrackApprovalRequest?.(req.requestId)
  resolvePendingApprovalPrompt(sessionId, req.requestId, { mode: 'submitted', answers })
  return { answered: true }
}

export function syncBotPanelSurfaceState(mode: string, open: boolean): void {
  if (state.panelMode === mode && state.panelOpen === open) return
  state = { ...state, panelMode: mode, panelOpen: open }
  emit()
}

export function setBotSettingsOpenInPanel(open: boolean): void {
  if (state.settingsOpenInPanel === open) return
  state = { ...state, settingsOpenInPanel: open }
  emit()
}

export function syncBotsRailSection(section: string): void {
  if (section !== 'bots') {
    botSurfaceNavSeq++
    dismissActiveFieldInfo()
  }
  if (state.railSection === section) return
  state = { ...state, railSection: section }
  emit()
  if (section === 'bots') {
    void refreshAllBotsActivity()
    void refreshBotGroupsList()
  }
}

function isBotHomeCurrentlyVisible(bot: BotDetail | null | undefined): boolean {
  if (!bot?.homeSessionId) return false
  const checkOpen = win()?.klausIsSessionOpenInChatView
  if (typeof checkOpen === 'function') {
    return Boolean(checkOpen(bot.homeSessionId))
  }
  return state.railSection === 'bots'
    && state.subMode === 'chat'
    && state.activeBotId === bot.id
    && win()?.currentSessionId === bot.homeSessionId
}

export function acknowledgeBotHomeSeen(
  botId: string | null | undefined,
  options?: { notify?: boolean },
): boolean {
  if (!botId) return false
  const bot = state.bots.find(b => b.id === botId)
  if (!bot) return false
  const homeId = bot.homeSessionId ?? null
  const home = homeId ? state.homeSessionStatusById[homeId] : undefined
  const prevBotAck = state.ackTaskUnreadByBotId[bot.id] ?? {}
  let nextBotAck: Record<string, number> | null = null
  let clearedDispatched = false
  const nextDispatched = state.dispatchedSessions.map(item => {
    if (item.botId !== bot.id) return item
    const units = effectiveTaskUnreadUnits(item)
    if (units > (prevBotAck[item.id] ?? 0)) {
      if (!nextBotAck) nextBotAck = { ...prevBotAck }
      nextBotAck[item.id] = units
    }
    if (!item.channelId && item.unread && !item.waiting && !item.working) {
      clearedDispatched = true
      return { ...item, unread: false, unreadCount: 0 }
    }
    return item
  })
  const hadHomeUnread = Boolean(home?.unread)
  const nextHomeStatus = hadHomeUnread && homeId
    ? {
        ...state.homeSessionStatusById,
        [homeId]: { ...home!, unread: false },
      }
    : state.homeSessionStatusById
  const ackChanged = nextBotAck !== null && JSON.stringify(nextBotAck) !== JSON.stringify(prevBotAck)
  if (ackChanged || clearedDispatched || hadHomeUnread) {
    const nextAckAll = { ...state.ackTaskUnreadByBotId }
    if (nextBotAck && Object.keys(nextBotAck).length > 0) {
      nextAckAll[bot.id] = nextBotAck
    } else if (nextBotAck) {
      delete nextAckAll[bot.id]
    }
    if (ackChanged) persistBotAckTaskUnread(nextAckAll)
    state = {
      ...state,
      ackTaskUnreadByBotId: ackChanged ? nextAckAll : state.ackTaskUnreadByBotId,
      dispatchedSessions: clearedDispatched ? nextDispatched : state.dispatchedSessions,
      homeSessionStatusById: nextHomeStatus,
    }
    emit()
    if (options?.notify) notifyBadgesAndStrip()
  }
  win()?.klausMarkBotSessionsSeen?.(bot.id, homeId)
  if (unseenSuggestionsCount(bot.id, state) > 0) {
    void markBotUpNextSeen(bot.id)
  }
  return ackChanged || clearedDispatched || hadHomeUnread
}

function clampAckTaskUnreadForProjection(
  dispatched: readonly BotDispatchedSessionInfo[],
  currentAck: Record<string, Record<string, number>>,
): { next: Record<string, Record<string, number>>; changed: boolean } {
  if (Object.keys(currentAck).length === 0) return { next: currentAck, changed: false }
  const unitsByBotAndTask = new Map<string, Map<string, number>>()
  for (const item of dispatched) {
    let inner = unitsByBotAndTask.get(item.botId)
    if (!inner) {
      inner = new Map()
      unitsByBotAndTask.set(item.botId, inner)
    }
    inner.set(item.id, effectiveTaskUnreadUnits(item))
  }
  let changed = false
  const next: Record<string, Record<string, number>> = {}
  for (const [botId, botAck] of Object.entries(currentAck)) {
    const liveTasks = unitsByBotAndTask.get(botId)
    const nextRow: Record<string, number> = {}
    for (const [taskId, acked] of Object.entries(botAck)) {
      const liveUnits = liveTasks?.get(taskId) ?? 0
      const clamped = Math.min(acked, liveUnits)
      if (clamped !== acked) changed = true
      if (clamped > 0) nextRow[taskId] = clamped
    }
    if (Object.keys(nextRow).length > 0) {
      next[botId] = nextRow
    } else {
      changed = true
    }
  }
  return changed ? { next, changed: true } : { next: currentAck, changed: false }
}

export function syncBotSessionsProjection(input: {
  dispatched: BotDispatchedSessionInfo[]
  homeStatus: Record<string, { working: boolean; waiting: boolean; unread: boolean; updatedAt: number }>
  currentSessionId: string | null
}): void {
  const prevById = new Map<string, BotDispatchedSessionInfo>()
  for (const prev of state.dispatchedSessions) prevById.set(prev.id, prev)
  const botsNeedingActivityRefresh = new Set<string>()
  for (const row of input.dispatched) {
    const prev = prevById.get(row.id)
    if (prev && ((prev.working && !row.working) || prev.waiting !== row.waiting)) {
      botsNeedingActivityRefresh.add(row.botId)
    }
  }
  const matchedBot = input.currentSessionId && state.subMode === 'chat'
    ? state.bots.find(b => b.homeSessionId === input.currentSessionId)
    : null
  const botSwitched = Boolean(matchedBot && state.activeBotId !== matchedBot.id)
  const mergedDispatched = mergeTrackedRemoteWorkers(input.dispatched, state.activityByBotId, state.bots)
  const clampedAck = clampAckTaskUnreadForProjection(mergedDispatched, state.ackTaskUnreadByBotId)
  if (clampedAck.changed) persistBotAckTaskUnread(clampedAck.next)
  state = {
    ...state,
    dispatchedSessions: mergedDispatched,
    homeSessionStatusById: input.homeStatus,
    ackTaskUnreadByBotId: clampedAck.next,
    ...(botSwitched && matchedBot
      ? {
          activeBotId: matchedBot.id,
          activeTarget: { kind: 'bot', botId: matchedBot.id },
          settingsOpenInPanel: false,
        }
      : {}),
  }
  if (matchedBot && isBotHomeCurrentlyVisible(matchedBot)) {
    const m = computeBotMetrics(matchedBot, state)
    if (m.unreadCount > 0 || m.unseenSuggestions > 0) {
      acknowledgeBotHomeSeen(matchedBot.id)
    }
  }
  emit()
  if (botSwitched && matchedBot) {
    botsNeedingActivityRefresh.add(matchedBot.id)
  }
  for (const botId of botsNeedingActivityRefresh) {
    void refreshBotActivity(botId)
  }
}

export function findBotById(botId: string | null | undefined): BotDetail | null {
  if (!botId) return null
  return state.bots.find(bot => bot.id === botId) ?? null
}

export function findBotGroupById(groupId: string | null | undefined): BotGroupSummary | null {
  if (!groupId) return null
  return state.groups.find(g => g.id === groupId) ?? null
}

export function findBotByHomeSessionId(sessionId: string | null | undefined): BotDetail | null {
  if (!sessionId) return null
  return state.bots.find(bot => bot.homeSessionId === sessionId) ?? null
}

export function isInternalBotMemberOrLookSession(
  sessionId: string | null | undefined,
  session?: { botRole?: string | null; hostMetadata?: Record<string, unknown> | null } | null,
  s: BotsClientState = state,
): boolean {
  if (!sessionId) return false
  const role = session?.botRole ?? session?.hostMetadata?.botRole
  if (role === 'group-member' || role === 'look-around' || role === 'tidy-up' || role === 'followup-check' || role === 'proactive-watch') return true
  return s.groups.some(g => g.members.some(m => m.sessionId === sessionId))
}

export function isBotHomeSession(
  sessionId: string | null | undefined,
  session?: { threadSource?: string | null; botRole?: string | null; hostMetadata?: Record<string, unknown> | null; workdir?: string | null } | null,
): boolean {
  if (parseBotGroupScopeId(sessionId)) return true
  const effectiveSource = session?.threadSource ?? (typeof session?.hostMetadata?.threadSource === 'string' ? session.hostMetadata.threadSource : null)
  if (effectiveSource === 'bot') return true
  if (effectiveSource === 'automation' || effectiveSource === 'channel' || Boolean(session?.hostMetadata?.automation)) return false
  if (sessionId && state.bots.some(bot => bot.homeSessionId === sessionId)) return true
  if (isInternalBotMemberOrLookSession(sessionId, session)) return true
  const workdir = typeof session?.workdir === 'string' && session.workdir.trim()
    ? session.workdir.trim().replace(/[\\/]+$/, '')
    : null
  if (workdir && state.bots.some(bot => bot.botDir && bot.botDir.replace(/[\\/]+$/, '') === workdir)) {
    return true
  }
  return false
}

export function activeNeedsYouItems(botId: string, s: BotsClientState = state, now = Date.now()): BotItem[] {
  const items = s.activityByBotId[botId]?.items ?? []
  const submitted = s.submittedDecisions?.[botId]
  return items.filter(item => item.status === 'needs_you'
    && (!item.snoozedUntil || item.snoozedUntil <= now)
    && !(submitted && submitted[item.id] >= item.updatedAt))
}

// Update the card and both attention counts in the same event as the chat bubble.
// Keep the answered revision hidden through delayed activity and ledger responses.
function setSubmittedDecision(botId: string, itemId: string, revision: number | undefined): void {
  const submitted = { ...state.submittedDecisions?.[botId] }
  if (revision === undefined) delete submitted[itemId]
  else submitted[itemId] = revision
  state = { ...state, submittedDecisions: { ...state.submittedDecisions, [botId]: submitted } }
  emit()
  notifyBadgesAndStrip()
}

export function unseenSuggestionsCount(botId: string, s: BotsClientState = state): number {
  const upNext = s.activityByBotId[botId]?.upNext
  if (!upNext) return 0
  const seenAt = upNext.state.seenAt || 0
  return upNext.items.filter(item => item.status === 'open' && item.createdAt > seenAt).length
}

export interface BotAggregateMetrics {
  waitingCount: number
  workingCount: number
  homeWorking: boolean
  unreadCount: number
  unseenSuggestions: number
  totalTasks: number
  latestActivityAt: number
}

export function computeBotMetrics(bot: BotDetail, s: BotsClientState = state): BotAggregateMetrics {
  const tasks = s.dispatchedSessions.filter(item => item.botId === bot.id)
  const home = bot.homeSessionId ? s.homeSessionStatusById[bot.homeSessionId] : undefined
  const needsYou = activeNeedsYouItems(bot.id, s)
  const coveredSessions = new Set<string>()
  for (const item of needsYou) {
    for (const sid of item.linkedSessionIds) coveredSessions.add(sid)
  }
  const extraWaitingTasks = tasks.filter(t => t.waiting && !coveredSessions.has(t.id)).length
  const waitingCount = needsYou.length + extraWaitingTasks + (home?.waiting ? 1 : 0)
  const runningAutos = (s.activityByBotId[bot.id]?.automations ?? []).filter(a =>
    a.running && !tasks.some(row => row.id === a.lastRun?.sessionId && row.working && !row.waiting)).length
  const homeWorking = Boolean(home?.working && !home?.waiting)
  // Quiet background look-around runs stay scoped to the Up Next section and
  // are excluded from both homeWorking and workingCount. Sidebar Bot rows spin
  // only for homeWorking so they stay aligned with the center composer, while
  // workingCount still aggregates dispatched workers and automations for the
  // right-panel coordination status badge.
  const workingCount = tasks.filter(t => t.working && !t.waiting).length + (homeWorking ? 1 : 0) + runningAutos
  const ackMap = s.ackTaskUnreadByBotId[bot.id]
  const taskUnreadCount = tasks.filter(t => {
    const units = effectiveTaskUnreadUnits(t)
    if (units <= 0) return false
    return units > (ackMap?.[t.id] ?? 0)
  }).length
  const unreadCount = (home?.unread ? 1 : 0) + taskUnreadCount
  const unseenSuggestions = unseenSuggestionsCount(bot.id, s)
  let latestActivityAt = Math.max(bot.updatedAt || 0, home?.updatedAt || 0)
  for (const t of tasks) {
    if (t.updatedAt > latestActivityAt) latestActivityAt = t.updatedAt
  }
  for (const item of s.activityByBotId[bot.id]?.items ?? []) {
    if (item.updatedAt > latestActivityAt) latestActivityAt = item.updatedAt
  }
  return {
    waitingCount,
    workingCount,
    homeWorking,
    unreadCount,
    unseenSuggestions,
    totalTasks: tasks.length,
    latestActivityAt,
  }
}

export function computeGroupWaitingCount(group: BotGroupSummary, s: BotsClientState = state): number {
  let memberSessionWaiting = 0
  for (const member of group.members) {
    if (s.homeSessionStatusById[member.sessionId]?.waiting) {
      memberSessionWaiting += 1
    }
  }
  return memberSessionWaiting
}

export function computeTotalBotsAttention(s: BotsClientState = state): { waitingTotal: number; unreadTotal: number } {
  let waitingTotal = 0
  let unreadTotal = 0
  for (const bot of s.bots) {
    const m = computeBotMetrics(bot, s)
    waitingTotal += m.waitingCount
    if (m.waitingCount === 0 && (m.unreadCount > 0 || m.unseenSuggestions > 0)) unreadTotal += 1
  }
  for (const group of s.groups) {
    const groupWait = computeGroupWaitingCount(group, s)
    waitingTotal += groupWait
    if (groupWait === 0 && group.unreadCount > 0) unreadTotal += 1
  }
  return { waitingTotal, unreadTotal }
}

export function attentionBadgeForSession(sessionId: string | null | undefined, s: BotsClientState = state): string {
  const groupId = parseBotGroupScopeId(sessionId)
  if (groupId) {
    const group = s.groups.find(g => g.id === groupId)
    if (!group) return ''
    let waiting = computeGroupWaitingCount(group, s)
    for (const member of group.members) {
      const bot = s.bots.find(b => b.id === member.botId)
      if (bot) waiting += computeBotMetrics(bot, s).waitingCount
    }
    return waiting > 0 ? String(waiting) : ''
  }
  const bot = findBotByHomeSessionId(sessionId)
  if (!bot) return ''
  const metrics = computeBotMetrics(bot, s)
  return metrics.waitingCount > 0 ? String(metrics.waitingCount) : ''
}

export async function openBotHomeChat(
  botId: string,
  options?: { panelTab?: BotPanelTabMode; openSettings?: boolean },
): Promise<void> {
  const navSeq = ++botSurfaceNavSeq
  dismissActiveFieldInfo()
  if (!state.loaded) await refreshBotsList()
  if (navSeq !== botSurfaceNavSeq) return
  const target = state.bots.find(b => b.id === botId) ?? state.bots[0] ?? null
  if (!target) {
    openBotCreateView()
    return
  }
  const preMetrics = computeBotMetrics(target, state)
  const homeHadUnread = Boolean(target.homeSessionId && state.homeSessionStatusById[target.homeSessionId]?.unread)
  const autoChatsTab: BotPanelTabMode | undefined =
    preMetrics.waitingCount === 0 && preMetrics.unreadCount > 0 && !homeHadUnread
      ? 'bot-chats'
      : undefined
  const preferredTab = options?.panelTab ?? (options?.openSettings ? 'bot-persona' : autoChatsTab)
  state = {
    ...state,
    activeBotId: target.id,
    activeTarget: { kind: 'bot', botId: target.id },
    subMode: 'chat',
    settingsOpenInPanel: false,
    railSection: 'bots',
    ...(preferredTab ? { panelMode: preferredTab, panelOpen: true } : {}),
  }
  emit()
  acknowledgeBotHomeSeen(target.id)
  win()?.klausBeginBotHomeNavigation?.(target.homeSessionId ?? null)
  let sessionId = target.homeSessionId
  if (!sessionId && win()?.klaus?.bots?.ensureHomeSession) {
    const ensured = await win().klaus.bots.ensureHomeSession({ id: target.id })
    sessionId = ensured.sessionId
    await refreshBotsList()
    if (navSeq !== botSurfaceNavSeq) return
    acknowledgeBotHomeSeen(target.id)
  }
  void refreshBotActivity(target.id)
  if (sessionId && navSeq === botSurfaceNavSeq) {
    win()?.klausOpenBotChatSession?.(sessionId, preferredTab)
  }
}

export async function resetBotHomeChat(botId: string): Promise<string | null> {
  if (!botId || !win()?.klaus?.bots?.ensureHomeSession) return null
  const navSeq = ++botSurfaceNavSeq
  dismissActiveFieldInfo()
  const ensured = await win().klaus.bots.ensureHomeSession({ id: botId, reset: true })
  await refreshBotsList()
  void refreshBotActivity(botId)
  if (navSeq !== botSurfaceNavSeq) return ensured.sessionId ?? null
  if (ensured.sessionId) {
    win()?.klausBeginBotHomeNavigation?.(ensured.sessionId)
    win()?.klausOpenBotChatSession?.(ensured.sessionId)
  }
  return ensured.sessionId ?? null
}

export async function openBotGroupRoom(
  groupId: string,
  options?: { panelTab?: BotPanelTabMode },
): Promise<void> {
  const navSeq = ++botSurfaceNavSeq
  dismissActiveFieldInfo()
  if (!state.groupsLoaded) await refreshBotGroupsList()
  if (navSeq !== botSurfaceNavSeq) return
  const group = state.groups.find(g => g.id === groupId) ?? state.groups[0] ?? null
  if (!group) {
    openBotGroupCreateView()
    return
  }
  state = {
    ...state,
    activeGroupId: group.id,
    activeTarget: { kind: 'group', groupId: group.id },
    subMode: 'group',
    settingsOpenInPanel: false,
    railSection: 'bots',
    groups: state.groups.map(g => (g.id === group.id ? { ...g, unreadCount: 0 } : g)),
  }
  win()?.klausOpenBotGroupRoomSurface?.(group.id, options?.panelTab)
  emit()
  notifyBadgesAndStrip()
  await loadBotGroupRoom(group.id)
  if (navSeq !== botSurfaceNavSeq) return
  for (const member of group.members) {
    void refreshBotActivity(member.botId)
  }
}

export function openBotSettingsInPanel(botId?: string): void {
  const targetId = botId ?? state.activeBotId ?? state.bots[0]?.id
  if (!targetId) return
  void openBotHomeChat(targetId, { panelTab: 'bot-persona' })
}

export function openBotGroupSettingsInPanel(groupId?: string): void {
  const targetId = groupId ?? state.activeGroupId ?? state.groups[0]?.id
  if (!targetId) return
  void openBotGroupRoom(targetId, { panelTab: 'bot-persona' })
}

export function openBotOverlaySubMode(
  subMode: Exclude<BotViewSubMode, 'chat' | 'group'>,
  options?: { botId?: string; templateId?: BotTemplateId | null },
): void {
  if (subMode === 'settings') {
    openBotSettingsInPanel(options?.botId)
    return
  }
  if (subMode === 'tasks') {
    const targetId = options?.botId ?? state.activeBotId ?? state.bots[0]?.id
    if (targetId) void openBotHomeChat(targetId, { panelTab: 'bot-chats' })
    return
  }
  botSurfaceNavSeq++
  dismissActiveFieldInfo()
  state = {
    ...state,
    ...(options?.botId ? { activeBotId: options.botId } : {}),
    subMode,
    createTemplateId: options?.templateId ?? (subMode === 'create' ? 'dev' : null),
  }
  emit()
  win()?.klausOpenBotsOverlayView?.()
}

export function openBotCreateView(templateId: BotTemplateId | null = 'dev'): void {
  openBotOverlaySubMode('create', { templateId })
}

export function openBotGroupCreateView(): void {
  openBotOverlaySubMode('create-group')
}

export function returnFromBotsCreateOverlay(): void {
  if (state.activeTarget?.kind === 'group' && state.activeGroupId && state.groups.some(g => g.id === state.activeGroupId)) {
    void openBotGroupRoom(state.activeGroupId)
    return
  }
  const botId = state.activeBotId ?? state.bots[0]?.id
  if (botId) {
    void openBotHomeChat(botId)
  }
}

export function pickNextAttentionBotId(excludeBotId?: string | null, s: BotsClientState = state): string | null {
  const waiting = s.bots.filter(b => computeBotMetrics(b, s).waitingCount > 0)
  const otherWaiting = excludeBotId ? waiting.find(b => b.id !== excludeBotId) : undefined
  if (otherWaiting) return otherWaiting.id
  if (waiting[0]) return waiting[0].id
  const unread = s.bots.filter(b => {
    const m = computeBotMetrics(b, s)
    return m.unreadCount > 0 || m.unseenSuggestions > 0
  })
  const otherUnread = excludeBotId ? unread.find(b => b.id !== excludeBotId) : undefined
  return otherUnread?.id ?? unread[0]?.id ?? null
}

export async function createBotAndOpen(input: BotCreateInput): Promise<BotDetail | null> {
  if (!win()?.klaus?.bots?.create) return null
  const created = await win().klaus.bots.create(input)
  applyBotsSnapshot(created.snapshot)
  await openBotHomeChat(created.bot.id)
  return created.bot
}

export async function createBotGroupAndOpen(input: BotGroupCreateInput): Promise<BotGroupSummary | null> {
  if (!win()?.klaus?.bots?.createGroup) return null
  const created = await win().klaus.bots.createGroup(input)
  applyBotGroupsSnapshot(created.snapshot)
  await openBotGroupRoom(created.group.id)
  return created.group
}

export async function updateBotGroupProfile(input: BotGroupUpdateInput): Promise<BotGroupSummary | null> {
  if (!win()?.klaus?.bots?.updateGroup) return null
  const prevGroup = state.groups.find(g => g.id === input.id) ?? null
  if (prevGroup && (input.name !== undefined || input.avatarDataUrl !== undefined || input.replyMode !== undefined)) {
    state = {
      ...state,
      groups: state.groups.map(g =>
        g.id === input.id
          ? {
              ...g,
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.avatarDataUrl !== undefined ? { avatarDataUrl: input.avatarDataUrl ?? undefined } : {}),
              ...(input.replyMode !== undefined ? { replyMode: input.replyMode } : {}),
            }
          : g,
      ),
    }
    emit()
  }
  try {
    const updated = await win().klaus.bots.updateGroup(input)
    applyBotGroupsSnapshot(updated.snapshot)
    return updated.group
  } catch (error) {
    if (prevGroup) {
      state = {
        ...state,
        groups: state.groups.map(g => (g.id === input.id ? prevGroup : g)),
      }
      emit()
    }
    notifyBotActionErrorOnce(error)
    throw error
  }
}

export async function deleteBotGroupRoom(groupId: string): Promise<void> {
  if (!win()?.klaus?.bots?.deleteGroup) return
  const wasActive = state.subMode === 'group' && state.activeGroupId === groupId
  const snapshot = await win().klaus.bots.deleteGroup({ id: groupId })
  applyBotGroupsSnapshot(snapshot)
  if (wasActive) {
    if (snapshot.groups.length > 0) {
      await openBotGroupRoom(snapshot.groups[0]!.id)
    } else if (state.bots.length > 0) {
      await openBotHomeChat(state.activeBotId ?? state.bots[0]!.id)
    } else {
      openBotCreateView('dev')
    }
  }
}

let dissolveConfirmOpen = false

export async function confirmAndDissolveBotGroup(group: Pick<BotGroupSummary, 'id' | 'name'>): Promise<boolean> {
  const w = win()
  if (dissolveConfirmOpen || typeof w?.klausDialog?.confirm !== 'function') return false
  dissolveConfirmOpen = true
  try {
    const displayName = group.name.trim() || tGlobal('bots_section_groups')
    let executed = false
    const confirmed = await w.klausDialog.confirm({
      title: tGlobal('bots_group_dissolve_title').replace('{name}', displayName),
      message: tGlobal('bots_group_dissolve_desc'),
      confirmText: tGlobal('bots_group_dissolve'),
      danger: true,
      onConfirm: async () => {
        try {
          await deleteBotGroupRoom(group.id)
          executed = true
          return true
        } catch (error: any) {
          w?.showToast?.(formatBotUserFacingError(error))
          return false
        }
      },
    })
    if (!confirmed) return false
    if (!executed) {
      try {
        await deleteBotGroupRoom(group.id)
      } catch (error: any) {
        w?.showToast?.(formatBotUserFacingError(error))
        return false
      }
    }
    return true
  } finally {
    dissolveConfirmOpen = false
  }
}

export function pickNextAttentionGroupId(excludeGroupId?: string | null, s: BotsClientState = state): string | null {
  const waiting = s.groups.filter(g => computeGroupWaitingCount(g, s) > 0)
  const otherWaiting = excludeGroupId ? waiting.find(g => g.id !== excludeGroupId) : undefined
  if (otherWaiting) return otherWaiting.id
  if (!excludeGroupId && waiting[0]) return waiting[0].id
  const unread = s.groups.filter(g => g.unreadCount > 0)
  const otherUnread = excludeGroupId ? unread.find(g => g.id !== excludeGroupId) : undefined
  if (otherUnread) return otherUnread.id
  if (!excludeGroupId && unread[0]) return unread[0].id
  return waiting[0]?.id ?? unread[0]?.id ?? null
}

export function noteBotGroupSurfaceHidden(groupId: string | null | undefined): void {
  if (!groupId) return
  if (win()?.klaus?.bots?.markGroupRead) {
    void win().klaus.bots.markGroupRead({ id: groupId, viewing: false }).catch(() => {})
  }
  if (state.subMode === 'group' && state.activeGroupId === groupId) {
    state = { ...state, subMode: 'chat' }
    emit()
  }
}

export function getBotGroupDraft(groupId: string | null | undefined, s: BotsClientState = state): BotGroupComposerDraft {
  if (!groupId) return { text: '', attachments: [], quotes: [] }
  const existing = s.draftsByGroupId[groupId]
  if (!existing) return { text: '', attachments: [], quotes: [] }
  return {
    text: existing.text,
    attachments: existing.attachments,
    quotes: existing.quotes ?? [],
  }
}

export function setBotGroupDraft(groupId: string, draft: BotGroupComposerDraft): void {
  if (!groupId) return
  const quotes = draft.quotes ?? []
  const trimmedEmpty = !draft.text && draft.attachments.length === 0 && quotes.length === 0
  if (trimmedEmpty && !state.draftsByGroupId[groupId]) return
  const nextDrafts = { ...state.draftsByGroupId }
  if (trimmedEmpty) delete nextDrafts[groupId]
  else {
    nextDrafts[groupId] = {
      text: draft.text,
      attachments: draft.attachments,
      ...(quotes.length > 0 ? { quotes } : {}),
    }
  }
  state = { ...state, draftsByGroupId: nextDrafts }
  emit()
}

export async function retryBotGroupTurn(
  groupId: string,
  messageId: string,
  botId?: string,
): Promise<BotGroupMessage | null> {
  if (!groupId || !messageId || !win()?.klaus?.bots?.sendGroupMessage) return null
  const result = await win().klaus.bots.sendGroupMessage({
    groupId,
    retryMessageId: messageId,
    ...(botId ? { retryBotId: botId } : {}),
  })
  if (result?.message) {
    handleBotGroupPushEvent({
      type: 'room-updated',
      groupId,
      group: result.group,
      message: result.message,
    })
    return result.message
  }
  return null
}

function reorderByIds<T extends { id: string }>(items: T[], order: string[]): T[] {
  if (!items.length || !order.length) return items
  const byId = new Map(items.map(item => [item.id, item]))
  const ordered: T[] = []
  for (const id of order) {
    const found = byId.get(id)
    if (found) {
      ordered.push(found)
      byId.delete(id)
    }
  }
  for (const remaining of byId.values()) ordered.push(remaining)
  return ordered
}

export async function reorderBotGroupsList(order: string[]): Promise<void> {
  if (!win()?.klaus?.bots?.reorderGroups) return
  const prevGroups = state.groups
  state = { ...state, groups: reorderByIds(prevGroups, order) }
  emit()
  try {
    const snapshot = await win().klaus.bots.reorderGroups({ order })
    applyBotGroupsSnapshot(snapshot)
  } catch (error) {
    state = { ...state, groups: prevGroups }
    emit()
    notifyBotActionErrorOnce(error)
    throw error
  }
}

export async function sendBotGroupMessage(input: BotGroupSendInput): Promise<BotGroupMessage | null> {
  if (!win()?.klaus?.bots?.sendGroupMessage) return null
  const res = await win().klaus.bots.sendGroupMessage(input)
  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId: input.groupId,
    group: res.group,
    message: res.message,
  })
  return res.message
}

export async function stopBotGroupExecution(groupId: string, botId?: string): Promise<void> {
  if (!win()?.klaus?.bots?.stopGroup) return
  const res = await win().klaus.bots.stopGroup({ groupId, ...(botId ? { botId } : {}) })
  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId,
    group: res.group,
  })
}

export async function updateBotProfile(input: BotUpdateInput): Promise<BotDetail | null> {
  if (!win()?.klaus?.bots?.update) return null
  const prevBot = state.bots.find(b => b.id === input.id) ?? null
  const hasOptimisticField = Boolean(
    prevBot && (
      input.paused !== undefined
      || input.name !== undefined
      || input.description !== undefined
      || input.tone !== undefined
      || input.glyph !== undefined
    ),
  )
  if (hasOptimisticField && prevBot) {
    state = {
      ...state,
      bots: state.bots.map(b =>
        b.id === input.id
          ? {
              ...b,
              ...(input.paused !== undefined ? { paused: input.paused } : {}),
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.description !== undefined ? { description: input.description } : {}),
              ...(input.tone !== undefined ? { tone: input.tone } : {}),
              ...(input.glyph !== undefined ? { glyph: input.glyph } : {}),
            }
          : b,
      ),
    }
    emit()
    notifyBadgesAndStrip()
  }
  try {
    const updated = await win().klaus.bots.update(input)
    applyBotsSnapshot(updated.snapshot)
    await refreshBotActivity(updated.bot.id)
    return updated.bot
  } catch (error) {
    if (hasOptimisticField && prevBot) {
      state = {
        ...state,
        bots: state.bots.map(b => (b.id === input.id ? prevBot : b)),
      }
      emit()
      notifyBadgesAndStrip()
    }
    notifyBotActionErrorOnce(error)
    throw error
  }
}

export async function deleteBotProfile(botId: string): Promise<void> {
  if (!win()?.klaus?.bots?.delete) return
  const wasActiveBot = state.subMode !== 'group' && state.activeBotId === botId
  const prevGroupId = state.subMode === 'group' ? state.activeGroupId : null
  const snapshot: BotListSnapshot = await win().klaus.bots.delete({ id: botId })
  applyBotsSnapshot(snapshot)
  await refreshBotGroupsList()
  if (prevGroupId && state.groups.some(g => g.id === prevGroupId)) {
    return
  }
  if (!wasActiveBot && state.subMode === 'chat' && state.activeBotId && snapshot.bots.some(b => b.id === state.activeBotId)) {
    return
  }
  if (snapshot.bots.length > 0) {
    await openBotHomeChat(snapshot.bots[0]!.id)
  } else {
    openBotCreateView('dev')
  }
}

let deleteBotConfirmOpen = false

export async function confirmAndDeleteBot(bot: Pick<BotDetail, 'id' | 'name'>): Promise<boolean> {
  const w = win()
  if (deleteBotConfirmOpen || typeof w?.klausDialog?.confirm !== 'function') return false
  deleteBotConfirmOpen = true
  try {
    const displayName = bot.name.trim() || tGlobal('bots')
    let executed = false
    const confirmed = await w.klausDialog.confirm({
      title: tGlobal('bots_settings_delete_title').replace('{name}', displayName),
      message: tGlobal('bots_settings_delete_desc'),
      confirmText: tGlobal('bots_settings_delete_btn'),
      danger: true,
      onConfirm: async () => {
        try {
          await deleteBotProfile(bot.id)
          executed = true
          return true
        } catch (error: any) {
          w?.showToast?.(formatBotUserFacingError(error))
          return false
        }
      },
    })
    if (!confirmed) return false
    if (!executed) {
      try {
        await deleteBotProfile(bot.id)
      } catch (error: any) {
        w?.showToast?.(formatBotUserFacingError(error))
        return false
      }
    }
    return true
  } finally {
    deleteBotConfirmOpen = false
  }
}

export async function reorderBotsList(order: string[]): Promise<void> {
  if (!win()?.klaus?.bots?.reorder) return
  const prevBots = state.bots
  state = { ...state, bots: reorderByIds(prevBots, order) }
  emit()
  try {
    const snapshot = await win().klaus.bots.reorder({ order })
    applyBotsSnapshot(snapshot)
  } catch (error) {
    state = { ...state, bots: prevBots }
    emit()
    notifyBotActionErrorOnce(error)
    throw error
  }
}

export async function upsertBotItem(
  input: BotItemUpsertInput,
  options?: { silentErrorToast?: boolean },
): Promise<BotItem | null> {
  if (!win()?.klaus?.bots?.upsertItem) return null
  const before = state.activityByBotId[input.botId]?.items
  const prevItem = input.id && before ? (before.find(item => item.id === input.id) ?? null) : null
  if (prevItem && state.activityByBotId[input.botId]) {
    const curActivity = state.activityByBotId[input.botId]!
    const optimisticItem: BotItem = {
      ...prevItem,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.question !== undefined ? { question: input.question } : {}),
      ...(input.options !== undefined ? { options: input.options ?? undefined } : {}),
      ...(input.multiSelect !== undefined ? { multiSelect: input.multiSelect ?? undefined } : {}),
      ...(input.needsYouReason !== undefined ? { needsYouReason: input.needsYouReason } : {}),
      ...(input.snoozedUntil !== undefined ? { snoozedUntil: input.snoozedUntil } : {}),
    }
    state = {
      ...state,
      activityByBotId: {
        ...state.activityByBotId,
        [input.botId]: {
          ...curActivity,
          items: curActivity.items.map(item => (item.id === prevItem.id ? optimisticItem : item)),
        },
      },
    }
    emit()
    notifyBadgesAndStrip()
  }

  try {
    const res = await win().klaus.bots.upsertItem(input)
    const existing = state.activityByBotId[input.botId]
    if (existing) {
      state = {
        ...state,
        activityByBotId: {
          ...state.activityByBotId,
          [input.botId]: { ...existing, items: reconcileBotItems(input.botId, before, res.items) },
        },
      }
      emit()
      notifyBadgesAndStrip()
    } else {
      void refreshBotActivity(input.botId)
    }
    return res.item
  } catch (error) {
    if (prevItem && state.activityByBotId[input.botId]) {
      const curActivity = state.activityByBotId[input.botId]!
      state = {
        ...state,
        activityByBotId: {
          ...state.activityByBotId,
          [input.botId]: {
            ...curActivity,
            items: curActivity.items.map(item => (item.id === prevItem.id ? prevItem : item)),
          },
        },
      }
      emit()
      notifyBadgesAndStrip()
    }
    if (!options?.silentErrorToast) {
      notifyBotActionErrorOnce(error)
    }
    throw error
  }
}

function isSessionNotFoundError(error: unknown): boolean {
  const err = error as {
    code?: unknown
    message?: unknown
    data?: { code?: unknown; error?: { code?: unknown; message?: unknown } } | null
    error?: { code?: unknown; message?: unknown } | null
  } | null | undefined
  const code = typeof err?.code === 'string'
    ? err.code
    : typeof err?.data?.code === 'string'
      ? err.data.code
      : typeof err?.data?.error?.code === 'string'
        ? err.data.error.code
        : typeof err?.error?.code === 'string'
          ? err.error.code
          : ''
  if (code === 'SESSION_NOT_FOUND' || code === 'UNKNOWN_SESSION' || code === 'NOT_FOUND') return true
  const message = typeof error === 'string'
    ? error
    : typeof err?.message === 'string'
      ? err.message
      : typeof err?.data?.error?.message === 'string'
        ? err.data.error.message
        : ''
  return /session .+ not found|unknown session/i.test(message)
}

async function deliverNeedsYouMessageToSession(
  targetSessionId: string,
  messageText: string,
  display?: ProgrammaticMessageDisplayOptions,
): Promise<{ queued: boolean }> {
  if (isTargetSessionCurrentlyRunning(targetSessionId) && canEnqueueSessionFollowUp()) {
    await enqueueSessionFollowUp(targetSessionId, messageText, undefined, display)
    return { queued: true }
  }
  const resolvedDisplayText = typeof display?.displayText === 'string' ? display.displayText : messageText
  const extraLocalRender = display?.localRender
  if (typeof win()?.klaus?.chat?.send === 'function') {
    const optimisticLocalRender = extraLocalRender || resolvedDisplayText !== messageText
      ? { ...(extraLocalRender ?? {}), displayText: resolvedDisplayText }
      : undefined
    const staged = stageOptimisticSessionUserMessage(targetSessionId, messageText, optimisticLocalRender)
    const displayMetadata = {
      ...(extraLocalRender ?? {}),
      clientMessageId: staged.clientMessageId,
      displayText: resolvedDisplayText,
    }
    try {
      await win().klaus.chat.send(targetSessionId, messageText, undefined, displayMetadata)
      staged.settleAccepted(targetSessionId)
      return { queued: false }
    } catch (error) {
      staged.rollback()
      if (isTurnInProgressRefusal(error) && canEnqueueSessionFollowUp()) {
        await enqueueSessionFollowUp(targetSessionId, messageText, staged.clientMessageId, display)
        return { queued: true }
      }
      throw error
    }
  }
  await enqueueSessionFollowUp(targetSessionId, messageText, undefined, display)
  return { queued: true }
}

export async function replyToBotNeedsYouItem(
  bot: Pick<BotDetail, 'id' | 'homeSessionId'>,
  item: Pick<BotItem, 'id' | 'title' | 'linkedSessionIds'> & Partial<Pick<BotItem, 'updatedAt' | 'purpose' | 'linkedAutomationIds' | 'needsYouReason' | 'notes' | 'options' | 'multiSelect'>>,
  replyText = '',
  linkedInfo?: Pick<BotDispatchedSessionInfo, 'id' | 'waiting'> | null,
  selectedOptions?: readonly string[],
): Promise<{
  targetSessionId: string | null
  sentToWorker: boolean
  requiresSessionInteraction?: boolean
  queued?: boolean
  retriedAutomationId?: string
}> {
  const quickAction = resolveNeedsYouQuickAction(bot.id, item, linkedInfo ?? null)
  if (quickAction.kind === 'open_session') {
    // Active approval / interactive prompt cards on a running Worker cannot be
    // answered via `chat:send` (which rejects with TURN_IN_PROGRESS). Keep the
    // item intact so the user opens the Worker conversation (or answers a live
    // single-question ask via `respondToLiveWorkerAskPrompt`).
    return { targetSessionId: quickAction.targetSessionId, sentToWorker: false, requiresSessionInteraction: true }
  }

  const chosenOptions = (selectedOptions ?? []).map(s => s.trim()).filter(Boolean)
  const trimmed = replyText.trim()
  const formattedUserChoice = chosenOptions.length > 0
    ? formatNeedsYouOptionReply(chosenOptions, trimmed, item.multiSelect === true)
    : trimmed

  // One-click retry on a failed scheduled task triggers the task directly when
  // no custom instruction or option choice was provided. Host `onAutomationRunStarted`
  // transitions the item atomically before `send()` so immediate failures never
  // race back to `working`.
  if (!formattedUserChoice && quickAction.kind === 'retry_automation' && typeof win()?.klaus?.settings?.cron?.runNow === 'function') {
    const res = await win().klaus.settings.cron.runNow(quickAction.automation.id)
    if (!res || res.ok !== true) {
      const errMsg = typeof res?.error === 'string' && res.error.trim()
        ? formatBotUserFacingError(res.error, tGlobal('bots_home_retry_failed'))
        : tGlobal('bots_home_retry_failed')
      throw new Error(errMsg)
    }
    const newSessionId = typeof res.sessionId === 'string' && res.sessionId.trim()
      ? res.sessionId.trim()
      : null
    await refreshBotActivity(bot.id)
    return {
      targetSessionId: newSessionId,
      sentToWorker: false,
      retriedAutomationId: quickAction.automation.id,
    }
  }

  // One-click retry on a failed Worker session reuses the bubble-free checkpoint
  // continuation pipeline (`chat:continue`) instead of inserting a synthetic
  // user message bubble, and re-arms Bot wakeup tracking via `replyTargetSessionId`.
  // If the Worker session was deleted, fall back cleanly to the Bot's home chat.
  if (!formattedUserChoice && quickAction.kind === 'retry_worker') {
    const externalContinue = win()?.klausContinueSessionTurn
    const directContinue = win()?.klaus?.chat?.continueTurn
    if (typeof externalContinue === 'function' || typeof directContinue === 'function') {
      try {
        if (typeof externalContinue === 'function') {
          await externalContinue(quickAction.targetSessionId, { showErrorToast: false })
        } else {
          const res = await directContinue(quickAction.targetSessionId)
          if (res && res.ok === false) {
            const errMsg = typeof res.error === 'string' && res.error.trim()
              ? formatBotUserFacingError(res.error, tGlobal('bots_home_retry_failed'))
              : tGlobal('bots_home_retry_failed')
            throw new Error(errMsg)
          }
        }
        await upsertBotItem({
          botId: bot.id,
          id: item.id,
          status: 'working',
          question: null,
          options: null,
          multiSelect: null,
          needsYouReason: null,
          snoozedUntil: null,
          replyTargetSessionId: quickAction.targetSessionId,
        }, { silentErrorToast: true })
        return {
          targetSessionId: quickAction.targetSessionId,
          sentToWorker: true,
        }
      } catch (error) {
        if (!isSessionNotFoundError(error)) {
          throw error
        }
      }
    }
  }

  const effectiveReply = formattedUserChoice
    || (quickAction.kind === 'retry_automation' || quickAction.kind === 'retry_worker'
      ? tGlobal('bots_home_default_retry_prompt')
      : tGlobal('bots_home_default_confirm_prompt'))

  let targetSessionId: string | null = bot.homeSessionId ?? null
  if (!targetSessionId && win()?.klaus?.bots?.ensureHomeSession) {
    const ensured = await win().klaus.bots.ensureHomeSession({ id: bot.id })
    targetSessionId = ensured?.sessionId ?? null
    void refreshBotsList()
  }

  if (!targetSessionId || (!win()?.klaus?.chat?.send && !canEnqueueSessionFollowUp())) {
    throw new Error(tGlobal('bots_reply_unavailable'))
  }
  const decision = item.purpose === 'decision' || (!item.purpose && item.needsYouReason === 'decision')
    || (item.id.startsWith('run-') && !!item.linkedAutomationIds?.length)
  const revision = decision ? item.updatedAt : undefined
  const previous = state.submittedDecisions?.[bot.id]?.[item.id]
  if (revision !== undefined) {
    const latest = state.activityByBotId[bot.id]?.items.find(row => row.id === item.id)
    if ((previous !== undefined && previous >= revision) || (latest && latest.updatedAt > revision)) {
      return { targetSessionId, sentToWorker: false }
    }
    setSubmittedDecision(bot.id, item.id, revision)
  }

  const messageText = `[Re: ${item.title}] ${effectiveReply}`
  const trimmedItemTitle = item.title.trim()
  let queued: boolean
  try {
    const delivery = await deliverNeedsYouMessageToSession(
      targetSessionId,
      messageText,
      trimmedItemTitle
        ? {
            displayText: effectiveReply,
            localRender: {
              origin: 'bot-needs-you',
              itemTitle: trimmedItemTitle,
              ...(item.id ? { itemId: item.id } : {}),
            },
          }
        : undefined,
    )
    queued = delivery.queued
  } catch (error) {
    if (revision !== undefined && state.submittedDecisions?.[bot.id]?.[item.id] === revision) {
      setSubmittedDecision(bot.id, item.id, previous)
    }
    throw error
  }

  try {
    await upsertBotItem({
      botId: bot.id,
      id: item.id,
      ...(revision !== undefined ? { expectedUpdatedAt: revision } : {}),
      status: decision ? 'done' : 'working',
      question: null,
      options: null,
      multiSelect: null,
      needsYouReason: null,
      snoozedUntil: null,
      note: effectiveReply,
      noteRole: 'user',
      replyTargetSessionId: null,
    }, { silentErrorToast: true })
  } catch (error) {
    // A bookkeeping failure after acceptance must not invite a duplicate send.
    if (!decision) throw error
    throw new Error(tGlobal('bots_reply_sent_sync_failed'))
  }
  return { targetSessionId, sentToWorker: false, ...(queued ? { queued: true } : {}) }
}

const deletingItemKeys = new Set<string>()

export async function deleteBotItem(botId: string, itemId: string): Promise<void> {
  if (!win()?.klaus?.bots?.deleteItem) return
  const lockKey = `${botId}:${itemId}`
  if (deletingItemKeys.has(lockKey)) return
  deletingItemKeys.add(lockKey)

  const before = state.activityByBotId[botId]?.items
  const removedIndex = before ? before.findIndex(item => item.id === itemId) : -1
  const removedItem = removedIndex >= 0 && before ? before[removedIndex]! : null
  if (removedItem && state.activityByBotId[botId]) {
    const curActivity = state.activityByBotId[botId]!
    state = {
      ...state,
      activityByBotId: {
        ...state.activityByBotId,
        [botId]: {
          ...curActivity,
          items: curActivity.items.filter(item => item.id !== itemId),
        },
      },
    }
    emit()
    notifyBadgesAndStrip()
  }

  try {
    const res = await win().klaus.bots.deleteItem({ botId, id: itemId })
    const existing = state.activityByBotId[botId]
    if (existing) {
      state = {
        ...state,
        activityByBotId: {
          ...state.activityByBotId,
          [botId]: { ...existing, items: reconcileBotItems(botId, before, res.items) },
        },
      }
      emit()
      notifyBadgesAndStrip()
    }
  } catch (error) {
    if (removedItem && state.activityByBotId[botId]) {
      const curActivity = state.activityByBotId[botId]!
      if (!curActivity.items.some(item => item.id === itemId)) {
        const nextItems = [...curActivity.items]
        const insertAt = Math.min(Math.max(0, removedIndex), nextItems.length)
        nextItems.splice(insertAt, 0, removedItem)
        state = {
          ...state,
          activityByBotId: {
            ...state.activityByBotId,
            [botId]: {
              ...curActivity,
              items: nextItems,
            },
          },
        }
        emit()
        notifyBadgesAndStrip()
      }
    }
    notifyBotActionErrorOnce(error)
    throw error
  } finally {
    deletingItemKeys.delete(lockKey)
  }
}

export async function toggleBotSystemConnector(botId: string, connectorId: string, enabled: boolean): Promise<void> {
  if (!win()?.klaus?.bots?.setConnector) return
  const before = state.activityByBotId[botId]?.items
  const res = await win().klaus.bots.setConnector({ botId, connectorId, enabled })
  const nextBots = state.bots.map(b => (b.id === res.bot.id ? res.bot : b))
  state = {
    ...state,
    bots: nextBots,
    activityByBotId: {
      ...state.activityByBotId,
      [botId]: { ...res.activity, items: reconcileBotItems(botId, before, res.activity.items) },
    },
  }
  emit()
  notifyBadgesAndStrip()
}

export function jumpFromBotToSession(sessionId: string, _botId?: string | null, item?: BotItem): void {
  const run = item?.linkedAutomationIds.length && /^run-(\d+)$/.exec(item.id)
  if (run) win()?.klausJumpToChatSessionFromBot?.(sessionId, Number(run[1]))
  else win()?.klausJumpToChatSessionFromBot?.(sessionId)
}
