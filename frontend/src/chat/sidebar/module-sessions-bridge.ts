import type { SessionInfo } from '../engine-events'
import type { SessionWaitingKind } from './attention'
import { classifySessionModuleOwner } from './rail-navigation'
import {
  CHANNELS_SIDEBAR_SESSIONS_EVENT,
  CRON_SIDEBAR_SESSIONS_EVENT,
  FRIENDS_SIDEBAR_SESSIONS_EVENT,
  formatCronSessionTitle,
  type ChannelSessionItem,
  type ChannelSessionsSnapshot,
  type CronSessionItem,
  type CronSessionsSnapshot,
  type FriendConversationItem,
  type FriendGroupItem,
  type FriendSidebarSessionsSnapshot,
} from './secondary-module-panes'
import {
  findBotById,
  getBotsState,
  isInternalBotMemberOrLookSession,
  syncBotSessionsProjection,
  type BotDispatchedSessionInfo,
} from '../../pages/bots'
import { parseDeviceIdentity } from '../../../bridge/remote-identity'
import type { BotGlyph, BotTone } from '../../../../shared/bots'

export interface SecondarySidebarSyncContext {
  sessions: SessionInfo[]
  activeSessionId: string | null
  currentNonChatView: string | null
  friendsEnabled: boolean
  friendDirectory: Array<{
    id: string
    userId?: string
    name: string
    avatarUrl?: string | null
    online?: boolean
    peerAllowsAgentTasks?: boolean
  }>
  cronTasks: Array<{
    id: string
    name?: string | null
    schedule: string
    prompt?: string
    enabled: boolean
    deleteAfterRun?: boolean
  }>
  reconcileChannels?: () => void
  detectChannelPrefix: (id: string, session: SessionInfo) => string | null
  channelSessionUnreadCount: (id: string) => number
  isSidebarSessionWorking: (id: string) => boolean
  isSidebarSessionCompleteUnread: (id: string) => boolean
  sidebarSessionWait: (id: string) => { count: number; kind: SessionWaitingKind | null; snooze: unknown }
  sessionDisplayTitle: (session: SessionInfo) => string
  isSidebarFriendSessionVisible: (session: SessionInfo) => boolean
  friendWantReply: (id: string) => boolean
  friendUnreadCount: (id: string) => number
  friendGroupThreadTitle: (title: string, friendshipId: string, metadata?: Record<string, unknown>) => string
  friendGroupAttentionCount: (friendshipId: string) => number
  isWorktreeSessionWorkdir: (workdir?: string | null) => boolean
}

export function runSecondarySidebarSync(ctx: SecondarySidebarSyncContext): void {
  ctx.reconcileChannels?.()
  const sessionsByChannel: Record<string, ChannelSessionItem[]> = {}
  for (const session of ctx.sessions) {
    if (session.archived) continue
    const channelId = ctx.detectChannelPrefix(session.id, session)
    if (!channelId) continue
    const bucket = sessionsByChannel[channelId] || (sessionsByChannel[channelId] = [])
    const unreadCount = ctx.channelSessionUnreadCount(session.id)
    bucket.push({
      id: session.id,
      channelId,
      title: ctx.sessionDisplayTitle(session),
      updatedAt: session.updatedAt || 0,
      unread: unreadCount > 0,
      unreadCount,
      working: ctx.isSidebarSessionWorking(session.id),
      waitingInput: ctx.sidebarSessionWait(session.id).count > 0,
    })
  }
  for (const list of Object.values(sessionsByChannel)) {
    list.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  const channelPayload: ChannelSessionsSnapshot = {
    sessionsByChannel,
    activeSessionId: ctx.activeSessionId,
    inSetupView: ctx.currentNonChatView === 'channels',
  }
  ;(window as unknown as { __klausChannelSidebarSessions?: ChannelSessionsSnapshot }).__klausChannelSidebarSessions = channelPayload
  window.dispatchEvent(new CustomEvent(CHANNELS_SIDEBAR_SESSIONS_EVENT, { detail: channelPayload }))

  if (!ctx.friendsEnabled) {
    const emptyFriends: FriendSidebarSessionsSnapshot = {
      groups: [],
      activeSessionId: ctx.activeSessionId,
      inManagementView: ctx.currentNonChatView === 'friends',
    }
    ;(window as unknown as { __klausFriendSidebarSessions?: FriendSidebarSessionsSnapshot }).__klausFriendSidebarSessions = emptyFriends
    window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_SESSIONS_EVENT, { detail: emptyFriends }))
  } else {
    const sessionsByFriend = new Map<string, FriendConversationItem[]>()
    for (const session of ctx.sessions) {
      if (session.archived) continue
      const friendshipId = session.friendGroupId
      if (!friendshipId) continue
      if (!ctx.isSidebarFriendSessionVisible(session)) continue
      let bucket = sessionsByFriend.get(friendshipId)
      if (!bucket) {
        bucket = []
        sessionsByFriend.set(friendshipId, bucket)
      }
      const wait = ctx.sidebarSessionWait(session.id)
      const waitingInput = wait.count > 0 && wait.snooze === null
      const awaitingReply = ctx.friendWantReply(session.id)
      const unread = ctx.isSidebarSessionCompleteUnread(session.id) || ctx.friendUnreadCount(session.id) > 0
      bucket.push({
        id: session.id,
        friendshipId,
        title: ctx.friendGroupThreadTitle(ctx.sessionDisplayTitle(session), friendshipId, session.hostMetadata),
        updatedAt: session.updatedAt || 0,
        unread,
        working: ctx.isSidebarSessionWorking(session.id),
        waitingInput,
        awaitingReply,
      })
    }
    const groups: FriendGroupItem[] = ctx.friendDirectory.map(friend => {
      const list = (sessionsByFriend.get(friend.id) || []).sort((a, b) => b.updatedAt - a.updatedAt)
      const updatedAt = list.length > 0 ? list[0]!.updatedAt : 0
      return {
        id: friend.id,
        name: friend.name,
        avatarUrl: friend.avatarUrl ?? undefined,
        online: Boolean(friend.online),
        peerAllowsAgentTasks: Boolean(friend.peerAllowsAgentTasks),
        attentionCount: ctx.friendGroupAttentionCount(friend.id),
        updatedAt,
        sessions: list,
      }
    })
    const friendPayload: FriendSidebarSessionsSnapshot = {
      groups,
      activeSessionId: ctx.activeSessionId,
      inManagementView: ctx.currentNonChatView === 'friends',
    }
    ;(window as unknown as { __klausFriendSidebarSessions?: FriendSidebarSessionsSnapshot }).__klausFriendSidebarSessions = friendPayload
    window.dispatchEvent(new CustomEvent(FRIENDS_SIDEBAR_SESSIONS_EVENT, { detail: friendPayload }))
  }

  const knownTasks = new Map(ctx.cronTasks.map(task => [task.id, task]))
  const sessionsByTask: Record<string, CronSessionItem[]> = {}
  const orphanSessions: CronSessionItem[] = []
  for (const session of ctx.sessions) {
    if (session.archived) continue
    if (classifySessionModuleOwner(session, !!ctx.detectChannelPrefix(session.id, session)) !== 'cron') continue
    const metadata = session.hostMetadata ?? (session as unknown as { host_metadata?: Record<string, unknown> }).host_metadata
    const metaAutomation = (metadata && 'automation' in metadata ? metadata.automation : null) as { taskId?: string; taskName?: string } | null
    const rawTaskId = session.automation?.taskId ?? metaAutomation?.taskId
    const taskId = typeof rawTaskId === 'string' && rawTaskId ? rawTaskId : ''
    const task = taskId ? knownTasks.get(taskId) : undefined
    const taskName = task?.name || session.automation?.taskName || metaAutomation?.taskName || taskId
    const wait = ctx.sidebarSessionWait(session.id)
    const item: CronSessionItem = {
      id: session.id,
      taskId,
      title: formatCronSessionTitle(ctx.sessionDisplayTitle(session), taskName, session.createdAt || session.updatedAt),
      updatedAt: session.updatedAt,
      unread: ctx.isSidebarSessionCompleteUnread(session.id),
      working: ctx.isSidebarSessionWorking(session.id),
      waitingInput: wait.count > 0,
    }
    if (taskId && knownTasks.has(taskId)) {
      ;(sessionsByTask[taskId] ||= []).push(item)
    } else {
      orphanSessions.push(item)
    }
  }
  for (const list of Object.values(sessionsByTask)) {
    list.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  orphanSessions.sort((a, b) => b.updatedAt - a.updatedAt)
  const cronPayload: CronSessionsSnapshot = {
    tasks: ctx.cronTasks.map(task => ({ id: task.id, name: task.name ?? undefined, schedule: task.schedule, prompt: task.prompt ?? '', enabled: task.enabled, deleteAfterRun: task.deleteAfterRun })),
    sessionsByTask,
    orphanSessions,
    activeSessionId: ctx.activeSessionId,
    inSetupView: ctx.currentNonChatView === 'cron',
  }
  ;(window as unknown as { __klausCronSidebarSessions?: CronSessionsSnapshot }).__klausCronSidebarSessions = cronPayload
  window.dispatchEvent(new CustomEvent(CRON_SIDEBAR_SESSIONS_EVENT, { detail: cronPayload }))

  syncBotsProjectionOnly(ctx)
}

const CHANNEL_DISPLAY_NAMES: Record<string, string> = {
  wechat: 'WeChat',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  discord: 'Discord',
  feishu: 'Feishu',
  dingtalk: 'DingTalk',
  wecom: 'WeCom',
  qq: 'QQ',
}

function channelDisplayName(channelId: string): string {
  return CHANNEL_DISPLAY_NAMES[channelId] || channelId
}

export function syncBotsProjectionOnly(ctx: Pick<
  SecondarySidebarSyncContext,
  'sessions' | 'activeSessionId' | 'sidebarSessionWait' | 'isSidebarSessionWorking' | 'isSidebarSessionCompleteUnread' | 'sessionDisplayTitle' | 'isWorktreeSessionWorkdir'
> & Partial<Pick<SecondarySidebarSyncContext, 'detectChannelPrefix' | 'channelSessionUnreadCount'>>): void {
  const botsSnap = getBotsState()
  const botByHome = new Map<string, { id: string; name: string; tone: BotTone; glyph: BotGlyph; avatarDataUrl?: string | null }>()
  const botByChannel = new Map<string, { id: string; name: string; tone: BotTone; glyph: BotGlyph; avatarDataUrl?: string | null }>()
  for (const b of botsSnap.bots) {
    const summary = { id: b.id, name: b.name, tone: b.tone, glyph: b.glyph, avatarDataUrl: b.avatarDataUrl }
    if (b.homeSessionId) botByHome.set(b.homeSessionId, summary)
    for (const ch of b.boundChannels || []) {
      if (ch) botByChannel.set(ch, summary)
    }
  }
  const remoteWorkerByKey = new Map<string, { botId: string; hostId: string; hostName: string | null; remoteOffline: boolean }>()
  for (const [botId, activity] of Object.entries(botsSnap.activityByBotId)) {
    for (const worker of activity?.trackedWorkers ?? []) {
      if (worker.hostId && worker.hostId !== 'local') {
        remoteWorkerByKey.set(worker.id, {
          botId,
          hostId: worker.hostId,
          hostName: worker.hostName ?? null,
          remoteOffline: Boolean(worker.remoteOffline),
        })
      }
    }
    for (const item of activity?.items ?? []) {
      for (const sid of item.linkedSessionIds ?? []) {
        const parsed = parseDeviceIdentity(sid)
        if (parsed && !remoteWorkerByKey.has(sid)) {
          remoteWorkerByKey.set(sid, {
            botId,
            hostId: parsed.hostId,
            hostName: null,
            remoteOffline: false,
          })
        }
      }
    }
  }
  const dispatched: BotDispatchedSessionInfo[] = []
  const homeStatus: Record<string, { working: boolean; waiting: boolean; unread: boolean; updatedAt: number }> = {}
  for (const s of ctx.sessions) {
    if (s.archived) continue
    const remoteIdentity = parseDeviceIdentity(s.id)
    if (remoteIdentity) {
      const tracked = remoteWorkerByKey.get(s.id)
      // A remote computer's own `initiatedByBotId` belongs to that computer's
      // local Bot namespace (for example both machines may have a `default`
      // Bot). Only claim a remote session for a local Bot when THIS computer's
      // Bot explicitly tracks it in `trackedWorkers` or item `linkedSessionIds`.
      const remoteBotId = tracked?.botId ?? null
      if (!remoteBotId) continue
      const wait = ctx.sidebarSessionWait(s.id)
      const working = ctx.isSidebarSessionWorking(s.id)
      const unread = ctx.isSidebarSessionCompleteUnread(s.id)
      const knownBot = findBotById(remoteBotId)
      const rawProjRoot = s.projectRoot || (s.workdir && !ctx.isWorktreeSessionWorkdir(s.workdir) ? s.workdir : null)
      const normalizedProjRoot = rawProjRoot ? rawProjRoot.trim().replace(/[\\/]+$/, '') : null
      const projName = normalizedProjRoot
        ? normalizedProjRoot.split(/[\\/]/).filter(Boolean).pop() || null
        : null
      dispatched.push({
        id: s.id,
        botId: remoteBotId,
        botName: knownBot?.name || s.initiatedByBotName || s.hostMetadata?.initiatedByBotName || remoteBotId,
        botTone: (knownBot?.tone || s.initiatedByBotTone || s.hostMetadata?.initiatedByBotTone || 'cobalt') as BotTone,
        botGlyph: (knownBot?.glyph || s.initiatedByBotGlyph || s.hostMetadata?.initiatedByBotGlyph || 'bot') as BotGlyph,
        botAvatarUrl: knownBot?.avatarDataUrl ?? null,
        title: ctx.sessionDisplayTitle(s),
        projectName: projName,
        workdir: s.workdir || null,
        gitBranch: s.gitBranch || null,
        isWorktree: ctx.isWorktreeSessionWorkdir(s.workdir),
        hostId: remoteIdentity.hostId,
        hostName: tracked?.hostName ?? null,
        remoteOffline: tracked?.remoteOffline ?? false,
        updatedAt: s.updatedAt || 0,
        working,
        waiting: wait.count > 0,
        waitingKind: wait.count > 0 ? wait.kind : null,
        unread,
        unreadCount: unread ? 1 : 0,
      })
      continue
    }
    const wait = ctx.sidebarSessionWait(s.id)
    const working = ctx.isSidebarSessionWorking(s.id)
    const unread = ctx.isSidebarSessionCompleteUnread(s.id)
    const internalBotSession = isInternalBotMemberOrLookSession(s.id, s, botsSnap)
    if (s.threadSource === 'bot' || s.hostMetadata?.threadSource === 'bot' || botByHome.has(s.id) || internalBotSession) {
      homeStatus[s.id] = {
        working,
        waiting: wait.count > 0,
        unread: internalBotSession ? false : unread,
        updatedAt: s.updatedAt || 0,
      }
      continue
    }
    const rawMetaChannel = s.hostMetadata?.channel
    const metaChannel = typeof rawMetaChannel === 'object' && rawMetaChannel !== null && !Array.isArray(rawMetaChannel)
      ? (rawMetaChannel as Record<string, unknown>)
      : null
    const detectedChannel = ctx.detectChannelPrefix?.(s.id, s)
      || (typeof metaChannel?.channelId === 'string' ? metaChannel.channelId : null)
      || (typeof rawMetaChannel === 'string' ? rawMetaChannel : null)
    if (s.threadSource === 'channel' || s.hostMetadata?.threadSource === 'channel' || detectedChannel) {
      const chatType = typeof metaChannel?.chatType === 'string' ? metaChannel.chatType : null
      // Direct messages on Bot-bound channels run directly in the Bot's home
      // conversation; only group channel conversations surface as separate items.
      if (chatType === 'direct' || chatType === 'private') continue
      const ownerFromChannel = detectedChannel ? botByChannel.get(detectedChannel) : undefined
      const fallbackBotId = !botsSnap.loaded
        ? ((typeof metaChannel?.botId === 'string' ? metaChannel.botId : null)
          || s.initiatedByBotId
          || (typeof s.hostMetadata?.initiatedByBotId === 'string' ? s.hostMetadata.initiatedByBotId : null))
        : null
      const channelBotId = ownerFromChannel?.id || fallbackBotId
      if (!channelBotId) continue
      const knownBot = ownerFromChannel || findBotById(channelBotId)
      const chName = detectedChannel ? channelDisplayName(detectedChannel) : null
      const rawChannelUnread = ctx.channelSessionUnreadCount?.(s.id) ?? 0
      const channelUnreadCount = rawChannelUnread > 0 ? rawChannelUnread : (unread ? 1 : 0)
      const channelUnread = channelUnreadCount > 0
      dispatched.push({
        id: s.id,
        botId: channelBotId,
        botName: knownBot?.name || s.initiatedByBotName || (typeof s.hostMetadata?.initiatedByBotName === 'string' ? s.hostMetadata.initiatedByBotName : null) || channelBotId,
        botTone: (knownBot?.tone || s.initiatedByBotTone || s.hostMetadata?.initiatedByBotTone || 'cobalt') as BotTone,
        botGlyph: (knownBot?.glyph || s.initiatedByBotGlyph || s.hostMetadata?.initiatedByBotGlyph || 'bot') as BotGlyph,
        botAvatarUrl: knownBot?.avatarDataUrl ?? null,
        title: ctx.sessionDisplayTitle(s),
        projectName: chName,
        channelId: detectedChannel,
        channelName: chName,
        workdir: s.workdir || null,
        gitBranch: null,
        isWorktree: false,
        updatedAt: s.updatedAt || 0,
        working,
        waiting: wait.count > 0,
        waitingKind: wait.count > 0 ? wait.kind : null,
        unread: channelUnread,
        unreadCount: channelUnreadCount,
      })
      continue
    }
    const delegatedParent = s.delegatedFrom || s.hostMetadata?.delegatedFrom || null
    const parentBot = delegatedParent ? botByHome.get(delegatedParent) : undefined
    const botId = s.initiatedByBotId || s.hostMetadata?.initiatedByBotId || parentBot?.id || null
    if (!botId) continue
    const knownBot = findBotById(botId)
    const isAutomation = Boolean(
      s.threadSource === 'automation'
      || s.hostMetadata?.threadSource === 'automation'
      || s.automation
      || (s.hostMetadata as Record<string, unknown> | undefined)?.automation,
    )
    const rawProjRoot = s.projectRoot || (s.workdir && !ctx.isWorktreeSessionWorkdir(s.workdir) ? s.workdir : null)
    const normalizedProjRoot = rawProjRoot ? rawProjRoot.trim().replace(/[\\/]+$/, '') : null
    const normalizedBotDir = knownBot?.botDir ? knownBot.botDir.trim().replace(/[\\/]+$/, '') : null
    const isInternalBotDir = Boolean(
      normalizedProjRoot && (
        (normalizedBotDir && normalizedProjRoot === normalizedBotDir)
        || /[\\/]\.klaus[\\/]bots(?:[\\/][^\\/]+)?$/i.test(normalizedProjRoot)
      ),
    )
    const projName = normalizedProjRoot && !isInternalBotDir
      ? normalizedProjRoot.split(/[\\/]/).filter(Boolean).pop() || null
      : null
    dispatched.push({
      id: s.id,
      botId,
      botName: knownBot?.name || s.initiatedByBotName || s.hostMetadata?.initiatedByBotName || parentBot?.name || botId,
      botTone: (knownBot?.tone || s.initiatedByBotTone || s.hostMetadata?.initiatedByBotTone || parentBot?.tone || 'cobalt') as BotTone,
      botGlyph: (knownBot?.glyph || s.initiatedByBotGlyph || s.hostMetadata?.initiatedByBotGlyph || parentBot?.glyph || 'bot') as BotGlyph,
      botAvatarUrl: knownBot?.avatarDataUrl ?? parentBot?.avatarDataUrl ?? null,
      title: ctx.sessionDisplayTitle(s),
      projectName: projName,
      workdir: s.workdir || null,
      gitBranch: s.gitBranch || null,
      isWorktree: ctx.isWorktreeSessionWorkdir(s.workdir),
      isAutomation,
      updatedAt: s.updatedAt || 0,
      working,
      waiting: wait.count > 0,
      waitingKind: wait.count > 0 ? wait.kind : null,
      unread,
      unreadCount: unread ? 1 : 0,
    })
  }
  for (const b of botsSnap.bots) {
    const hid = b.homeSessionId
    if (!hid || homeStatus[hid]) continue
    const wait = ctx.sidebarSessionWait(hid)
    homeStatus[hid] = {
      working: ctx.isSidebarSessionWorking(hid),
      waiting: wait.count > 0,
      unread: ctx.isSidebarSessionCompleteUnread(hid),
      updatedAt: b.updatedAt || 0,
    }
  }
  dispatched.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  syncBotSessionsProjection({
    dispatched,
    homeStatus,
    currentSessionId: ctx.activeSessionId,
  })
}
