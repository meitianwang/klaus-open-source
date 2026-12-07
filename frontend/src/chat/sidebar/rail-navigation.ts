// Primary rail navigation activates modules without collapsing the secondary sidebar.

export type PrimaryRailSection =
  | 'chats'
  | 'bots'
  | 'teamCollaboration'
  | 'extensions'
  | 'channels'
  | 'cron'
  | 'memory'
  | 'friends'
  | 'settings'

export type ExtensionSubView = 'mcp' | 'skills' | 'plugins' | 'slashCommands' | 'agents'

export type SessionModuleOwner = 'chats' | 'bots' | 'channels' | 'friends' | 'cron'

export interface SessionOwnerProbe {
  id?: string | null
  threadSource?: string | null
  botId?: string | null
  botRole?: string | null
  initiatedByBotId?: string | null
  friendGroupId?: string | null
  automation?: { taskId?: string | null } | null
  hostMetadata?: Record<string, unknown> | null
  host_metadata?: Record<string, unknown> | null
}

export function classifySessionModuleOwner(session: SessionOwnerProbe | null | undefined, isChannel = false): SessionModuleOwner {
  if (isChannel) return 'channels'
  if (!session) return 'chats'
  const meta = session.hostMetadata ?? session.host_metadata
  if (session.threadSource === 'bot' || meta?.threadSource === 'bot') return 'bots'
  if (session.friendGroupId || session.threadSource === 'friend' || meta?.threadSource === 'friend'
    || meta?.friendTask || meta?.friend || meta?.friendPeerName) return 'friends'
  if (session.threadSource === 'automation' || session.automation?.taskId
    || meta?.threadSource === 'automation' || meta?.automation) return 'cron'
  return 'chats'
}

export function pickLatestUnreadModuleSession<T extends { id: string; updatedAt?: number }>(
  candidates: readonly T[], openChatSessionId?: string | null,
): T | null {
  const ordered = [...candidates].sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
  return (openChatSessionId ? ordered.find(item => item.id !== openChatSessionId) : undefined) ?? ordered[0] ?? null
}

const EXTENSION_VIEWS = new Set<string>(['mcp', 'skills', 'plugins', 'slashCommands', 'agents'])

export function isExtensionSubView(view: string | null | undefined): view is ExtensionSubView {
  return typeof view === 'string' && EXTENSION_VIEWS.has(view)
}

export function extensionButtonIdForView(view: ExtensionSubView): string {
  if (view === 'slashCommands') return 'btn-slash-commands'
  return `btn-${view}`
}

export function resolvePrimaryRailSection(
  nonChatView: string | null | undefined,
  settingsOpen: boolean,
  sessionOwner: boolean | SessionModuleOwner = 'chats',
): PrimaryRailSection {
  if (settingsOpen) return 'settings'
  if (isExtensionSubView(nonChatView)) return 'extensions'
  if (
    nonChatView === 'bots'
    || nonChatView === 'teamCollaboration'
    || nonChatView === 'channels'
    || nonChatView === 'cron'
    || nonChatView === 'memory'
    || nonChatView === 'friends'
  ) {
    return nonChatView
  }
  if (sessionOwner === true || sessionOwner === 'channels') return 'channels'
  if (sessionOwner === 'bots') return 'bots'
  if (sessionOwner === 'friends') return 'friends'
  if (sessionOwner === 'cron') return 'cron'
  return 'chats'
}

const RAIL_SECTION_TITLE_KEYS: Record<PrimaryRailSection, string> = {
  chats: 'sidebar_section_chats',
  bots: 'bots',
  teamCollaboration: 'tc_nav',
  extensions: 'extensions',
  channels: 'channels',
  cron: 'cron',
  memory: 'memory',
  friends: 'friends',
  settings: 'settings',
}

export function railSectionTitleKey(section: PrimaryRailSection): string {
  return RAIL_SECTION_TITLE_KEYS[section] || 'sidebar_section_chats'
}

export interface PrimaryRailClickDecision {
  kind: 'jump-unread' | 'activate-section' | 'noop'
  nextCollapsed: false
  targetSection: PrimaryRailSection
  unreadSessionId: string | null
}

export interface RememberedChatsDraftTarget {
  workdir: string | null
  projectRoot: string | null
  workspaceId: string | null
  customSectionId: string | null
  hostId: string | null
  activeProjectWorkdir: string | null
  welcomeWorkMode: 'orchestrate' | 'ultra' | 'off' | null
}

export type RememberedChatsTarget =
  | { kind: 'session'; sessionId: string; wasArchived?: boolean }
  | { kind: 'pending-submission'; submissionId: string; viewId: string; draft: RememberedChatsDraftTarget }
  | { kind: 'draft'; draft: RememberedChatsDraftTarget }

export type PendingChatsSubmissionStatus =
  | { status: 'promoted'; sessionId: string }
  | { status: 'active'; viewId: string }
  | { status: 'missing' }

export type RestoredChatsSurfaceDecision =
  | { action: 'switch-session'; sessionId: string }
  | { action: 'restore-draft'; draft: RememberedChatsDraftTarget }
  | { action: 'new-chat-default' }

export function promoteRememberedChatsTarget(
  remembered: RememberedChatsTarget | null,
  submissionId: string,
  promotedSessionId: string,
): RememberedChatsTarget | null {
  if (
    remembered?.kind === 'pending-submission'
    && remembered.submissionId === submissionId
    && promotedSessionId
  ) {
    return { kind: 'session', sessionId: promotedSessionId, wasArchived: false }
  }
  return remembered
}

export function recycleRememberedChatsSessionToDraft(
  remembered: RememberedChatsTarget | null,
  recycledSessionId: string,
  draft: RememberedChatsDraftTarget,
): RememberedChatsTarget | null {
  if (remembered?.kind === 'session' && remembered.sessionId === recycledSessionId) {
    return { kind: 'draft', draft }
  }
  return remembered
}

export function resolveRestoredChatsSurface(input: {
  remembered: RememberedChatsTarget | null
  canRestoreSession: (sessionId: string, allowArchived: boolean) => boolean
  resolvePendingSubmission?: (submissionId: string) => PendingChatsSubmissionStatus
  fallbackSessionId: string | null
}): RestoredChatsSurfaceDecision {
  const { remembered, canRestoreSession, resolvePendingSubmission, fallbackSessionId } = input
  if (remembered?.kind === 'session') {
    if (canRestoreSession(remembered.sessionId, Boolean(remembered.wasArchived))) {
      return { action: 'switch-session', sessionId: remembered.sessionId }
    }
  } else if (remembered?.kind === 'pending-submission') {
    const pending = resolvePendingSubmission?.(remembered.submissionId) ?? { status: 'missing' as const }
    if (pending.status === 'promoted' && canRestoreSession(pending.sessionId, false)) {
      return { action: 'switch-session', sessionId: pending.sessionId }
    }
    if (pending.status === 'active' && pending.viewId) {
      return { action: 'switch-session', sessionId: pending.viewId }
    }
    return { action: 'restore-draft', draft: remembered.draft }
  } else if (remembered?.kind === 'draft') {
    return { action: 'restore-draft', draft: remembered.draft }
  }
  if (fallbackSessionId) {
    return { action: 'switch-session', sessionId: fallbackSessionId }
  }
  return { action: 'new-chat-default' }
}

export function decidePrimaryRailClick<T extends { id: string; updatedAt?: number }>(input: {
  clicked: PrimaryRailSection
  currentSection: PrimaryRailSection
  sidebarCollapsed: boolean
  unreadCandidates?: readonly T[]
  openChatSessionId?: string | null
}): PrimaryRailClickDecision {
  if (input.clicked !== input.currentSection) {
    return {
      kind: 'activate-section',
      nextCollapsed: false,
      targetSection: input.clicked,
      unreadSessionId: null,
    }
  }
  const target = pickLatestUnreadModuleSession(input.unreadCandidates ?? [], input.openChatSessionId)
  return {
    kind: target ? 'jump-unread' : 'noop',
    nextCollapsed: false,
    targetSection: input.clicked,
    unreadSessionId: target?.id ?? null,
  }
}
