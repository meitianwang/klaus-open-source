import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { DraftSessionPromotion } from '../draft-session-promotion'
import { GoalInteractionClock } from '../goals/draft-review'
import { createGoalSubmissionGate } from '../goal-creation'
import { normalizeComposerDraft } from '../composer/slash-draft'
import { clientMessageId as userMessageClientId } from '../../../../contracts/message-identity'
import { runContextRowVisible } from '../run-context'
import { transcriptChromeState, transcriptContentPresence } from '../transcript/chrome-state'
import {
  applyProvisionalSessionTitle,
  automationSourceLabel,
  isPinnedSession,
  isPlaceholderSessionTitle,
  partitionSidebarSessions,
  preserveVisibleSessionTitle,
  provisionalSessionTitle,
  provisionalTitleForPayload,
} from './model'
import {
  SIDEBAR_SECTION_KEYS,
  hasMoreProjectThreads,
  isProjectOpen,
  isSectionCollapsed,
  mergeCollapsedBadge,
  parseSectionsCollapsed,
  placeProvisionalProjectRow,
  projectThreadWindow,
  readProjectExpansion,
  reduceCollapsedBadge,
  revealDecision,
  withProjectExpansion,
  withSectionCollapsed,
} from './collapse'
import { projectWorkdirComparisonKey, reconcileOrder } from './project-order'
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  LIST_MODE_PREVIEW_LIMIT,
  PROJECT_LIST_PREVIEW_LIMIT,
  RECENT_PAGE_STEP,
  RECENT_PREVIEW_LIMIT,
  connectionGroupKey,
  customSectionIdFromKey,
  customSectionKey,
  effectiveOrganizeMode,
  folderGroupKey,
  isCustomSectionKey,
  parseConnectionGroupKey,
  parseFolderGroupKey,
  recentPaginationMode,
  resolveSessionFolderPath,
  windowExpandableList,
} from './organize'
import { sessionAttentionState } from './attention'
import { sortSectionRows } from './sort'
import { chatFunctionFixture } from '../test-support/chat-function-fixture'

;(globalThis as unknown as { window?: Record<string, unknown> }).window = {
  ...((globalThis as unknown as { window?: Record<string, unknown> }).window || {}),
  addEventListener() {},
}
const store = await import('../stream-store')

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function createSidebarSendHarness(options: {
  projectRoot?: string
  workspace?: { id: string; name: string; roots: string[] }
  initialExpansion: Record<string, boolean>
  initialSectionsCollapsed?: Record<string, boolean>
  existingTitles?: string[]
  commitSessionRename?: (id: string, title: string) => void
}) {
  const root = options.projectRoot ?? '/repo/klaus'
  const workspace = options.workspace ?? null
  const snapshots: any[] = []
  const creation = deferred<any>()

  const existingSessions = (options.existingTitles ?? ['Earlier chat 1', 'Earlier chat 2', 'Earlier chat 3', 'Earlier chat 4']).map((title, index) => ({
    id: `existing-${index + 1}`,
    title,
    createdAt: 1000 - index,
    updatedAt: 1000 - index,
    workdir: workspace ? workspace.roots[0]! : root,
    ...(workspace ? { workspaceId: workspace.id } : {}),
  }))

  let draft = normalizeComposerDraft('Investigate collapsed project send')
  let welcome = normalizeComposerDraft('')

  const c: Record<string, any> = {
    crypto: { randomUUID },
    Date,
    console,
    CustomEvent: class { constructor(public type: string, public detail: any) {} },
    flushSync: (fn: () => void) => fn(),
    window: {
      currentSessionId: null as string | null,
      klaus: { browserUse: { setConversation: async () => {} } },
      dispatchEvent: () => c.draftPromotion.navigate(),
      KlausPanelTabs: { promoteDraftSession() {} },
    },
    klausApi: {
      session: {
        new: async () => creation.promise,
        delete: async () => {},
      },
    },
    draftPromotion: new DraftSessionPromotion(),
    goalInteractions: new GoalInteractionClock(),
    promoteInflight: null,
    creatingGoalSessions: createGoalSubmissionGate(),
    preparingSubmissions: createGoalSubmissionGate(),
    sessions: [...existingSessions],
    projectRoots: [root],
    projectLabels: { [root]: 'klaus' },
    projectWorkspaces: workspace ? [workspace] : [],
    sidebarProjectExpansion: { ...options.initialExpansion },
    sidebarSectionsCollapsed: parseSectionsCollapsed(options.initialSectionsCollapsed ?? null),
    sidebarPreferences: { ...DEFAULT_SIDEBAR_PREFERENCES, sectionOrder: [...DEFAULT_SIDEBAR_PREFERENCES.sectionOrder], connectionOrder: [] },
    recentPaginationState: { expanded: false, page: 0 },
    lastRenderedFullProjectKeys: [] as string[],
    lastRenderedVisibleProjectKeys: [] as string[],
    lastRenderedVisibleSectionKeys: [...DEFAULT_SIDEBAR_PREFERENCES.sectionOrder],
    projectExpansionRevision: 0,
    sectionsCollapsedRevision: 0,
    projectExpansionQueue: { commit() {} },
    sectionsCollapsedQueue: { commit() {} },
    expandedProjectThreadLists: new Set<string>(),
    projectThreadPages: new Map<string, number>(),
    closingProjectThreadLists: new Set<string>(),
    openingProjectThreadLists: new Set<string>(),
    sidebarProjectOrderPending: null,
    sidebarProjectOrder: [],
    sidebarSortMode: 'updated_at',
    sidebarSortMenuOpen: false,
    sidebarActivityOpen: false,
    sidebarFrame: undefined as number | undefined,
    lastSidebarContent: '',
    requestAnimationFrame: (callback: () => void): number | undefined => { callback(); return undefined },
    currentNonChatView: false,
    activeProjectWorkdir: workspace ? null : root,
    pendingNewChatWorkdir: workspace ? workspace.roots[0]! : root,
    pendingNewChatProjectRoot: workspace ? null : root,
    pendingNewChatWorkspaceId: workspace ? workspace.id : null,
    pendingNewChatCustomSectionId: null as string | null,
    pendingSubmissionCustomSections: new Map<string, string>(),
    worktreeProjectRootCache: new Map<string, string>(),
    welcomeWorkMode: null,
    draftOnlySessionIds: new Set<string>(),
    runningSessions: new Set<string>(),
    sidebarListedWorkingSessions: new Set<string>(),
    sidebarCompletedSessions: new Set<string>(),
    pendingPermissionsBySession: new Map(),
    pendingElicitsBySession: new Map(),
    pendingComposerSubmissions: new Map(),
    sidePendingSubmissionIds: new Set<string>(),
    cancelledComposerAdmissions: new Map(),
    submittedTurnSessionIds: new Set<string>(),
    promotedSessionRenderKeys: new Map<string, string>(),
    provisionalClientTitles: new Set<string>(),
    sessionTitleVersions: new Map<string, number>(),
    visiblePendingSubmissionId: null as string | null,
    sessionDrafts: new Map(),
    busy: false,
    btnSend: { disabled: false, classList: { add() {}, remove() {} } },
    welcomeEl: { style: { display: 'flex' } },
    messagesEl: { style: { display: 'none' } },
    composerContextRowEl: { hidden: false },
    sidebarApi: {
      render: (snapshot: any) => { snapshots.push(structuredClone(snapshot)) },
    },
    // Pure imports & helpers referenced by the production functions under test
    ...store,
    runContextRowVisible,
    transcriptChromeState,
    transcriptContentPresence,
    userMessageClientId,
    automationSourceLabel,
    applyProvisionalSessionTitle,
    isPinnedSession,
    isPlaceholderSessionTitle,
    partitionSidebarSessions,
    preserveVisibleSessionTitle,
    provisionalSessionTitle,
    provisionalTitleForPayload,
    clearPendingSubmissionRecovery() {},
    discardPendingUserTurn: store.discardPendingUserTurn,
    unmountReactTranscript() {},
    syncBusyForCurrentSession() {},
    syncMainTranscriptChrome() {},
    sideRuntimeForSession: () => null,
    commitSessionRename: options.commitSessionRename,
    clearUnsentSubmission() {},
    SIDEBAR_SECTION_KEYS,
  hasMoreProjectThreads,
    isProjectOpen,
    isSectionCollapsed,
    mergeCollapsedBadge,
    placeProvisionalProjectRow,
    projectThreadWindow,
    readProjectExpansion,
    reduceCollapsedBadge,
    revealDecision,
    withProjectExpansion,
    withSectionCollapsed,
    reconcileOrder,
    projectWorkdirComparisonKey,
    DEFAULT_SIDEBAR_PREFERENCES,
    LIST_MODE_PREVIEW_LIMIT,
    PROJECT_LIST_PREVIEW_LIMIT,
    RECENT_PAGE_STEP,
    RECENT_PREVIEW_LIMIT,
    connectionGroupKey,
    customSectionIdFromKey,
    customSectionKey,
    effectiveOrganizeMode,
    folderGroupKey,
    isCustomSectionKey,
    parseConnectionGroupKey,
    parseFolderGroupKey,
    recentPaginationMode,
    resolveSessionFolderPath,
    windowExpandableList,
    sessionAttentionState,
    cachedDevices: () => ({ hosts: [] }),
    sortDevicesDeterministically: (hosts: any[]) => hosts,
    deviceDisplayName: (id: string) => id,
    resolveCanonicalProjectRoot: (w: string | null) => w,
    isBotHomeSession: () => false,
    getDraftDevice: () => null,
    sortSectionRows,
    normalizeProjectWorkdir: (w: string | null | undefined) => (w ? String(w).replace(/\/+$/, '') : null),
    basenameOf: (p: string) => p.split('/').filter(Boolean).pop() || p,
    workspaceContainerKey: (id: string) => `ws:${id}`,
    workspaceIdFromKey: (key: string | null) => (key && key.startsWith('ws:') ? key.slice(3) : null),
    workspacePrimaryRoot: (id: string | null) => (workspace && id === workspace.id ? workspace.roots[0] || null : null),
    friendshipIdFromKey: () => null,
    friendGroupKey: (id: string) => `friend:${id}`,
    friendRowsForSidebar: () => [],
    friendConversationSessions: () => [],
    friendGroupAttentionCount: () => 0,
    friendGroupThreadTitle: (title: string) => title,
    isSidebarFriendSessionVisible: () => true,
    getFriendsFeatureEnabled: () => false,
    sharedFriendUnread: () => ({ countOf: () => 0, wantReplyOf: () => false }),
    pendingFriendTaskForSession: () => null,
    detectChannelPrefix: () => null,
    isSshProjectWorkdir: () => false,
    isWorktreeSessionWorkdir: () => false,
    sessionBranchIconHtml: () => '',
    projectStateKey: (key: string | null) => (key ? String(key).replace(/\/+$/, '') : null),
    sessionProjectKey: (s: any) => (s.workspaceId ? null : (s.projectRoot || s.workdir || null)),
    sessionWorkdir: (id: string) => c.sessions.find((s: any) => s.id === id)?.workdir || null,
    findKnownSession: (id: string | null) => c.sessions.find((s: any) => s.id === id),
    sidebarSessionWorking: ({ turnRunning, listedWorking, pendingSubmission }: { turnRunning: boolean; listedWorking: boolean; pendingSubmission?: boolean }) =>
      turnRunning || listedWorking || pendingSubmission === true,
    sidebarSessionWait: () => ({ count: 0, kind: 'approval', snooze: null }),
    firstInputRequestId: () => null,
    canEditProjectForCurrentConversation: () => !c.window.currentSessionId || c.draftOnlySessionIds.has(c.window.currentSessionId),
    currentEditableWorkspaceId: () => (!c.window.currentSessionId ? c.pendingNewChatWorkspaceId : null),
    composedInputDraft: () => draft,
    setDraft: (target: string, value: unknown) => { c.sessionDrafts.set(target, normalizeComposerDraft(value)) },
    setWelcomeDraft: (value: unknown) => { welcome = normalizeComposerDraft(value) },
    clearComposerAfterSubmit: () => { draft = normalizeComposerDraft('') },
    normalizeComposerReferences: (_text: string, refs: any[]) => refs || [],
    buildOutgoingPayload: (text: string) => ({
      text,
      finalText: text,
      displayText: text,
      media: [],
      liveAttachments: [],
      pastedCards: [],
      selectedTextAttachments: [],
      sentSlashCommand: null,
      composerReferences: [],
      createdAt: Date.now(),
    }),
    mainScrollController: {
      clearPendingLatestTurnPlacement() {},
      resetForConversation() {},
      prepareLatestTurnPlacement() {},
      movePendingLatestTurnPlacement() {},
    },
    mountReactTranscript() {},
    showTranscriptSurface: () => {
      c.welcomeEl.style.display = 'none'
      c.messagesEl.style.display = 'block'
    },
    seedPromotedComposerPreferences() {},
    saveRunModeForDraft() {},
    forgetRunModeForDraft() {},
    updateGoalIndicator() {},
    updateSpecBanner() {},
    syncTopModeButtons() {},
    updateScrollToBottomBtn() {},
    refreshWorkdirButton() {},
    renderFollowUpQueue() {},
    renderTaskPanel() {},
    refreshTasksForSession: async () => {},
    updateSendBtn() {},
    syncTitlebarSessionTitle() {},
    syncSidebarToolbar() {},
    renderSidebarActivityView() {},
    persistExpandedProjectThreadLists() {},
    tt: (key: string) => key,
  }

  const api = chatFunctionFixture<{
    renderSessionList(): void
    beginPendingComposerSubmission(draft: any, files: any[], slash: any, token: string, goalMode?: boolean): any
    ensureSession(pending?: any): Promise<string | null>
    acceptPendingComposerSubmission(pending: any): void
    dismissPendingComposerSubmission(pending: any): void
    applySessionTitleUpdate(sessionId: string, title: string): boolean
    setProjectThreadListOpen(workdir: string | null, open: boolean): void
  }>([
    'regularLocalSessions',
    'groupedLocalSessions',
    'projectlessConversationSessions',
    'remoteProjectlessConversationSessions',
    'connectedRemoteHostsForSidebar',
    'activeSidebarOrganizeMode',
    'isChatOwnedSidebarSession',
    'connectionConversationSessions',
    'resolveSessionFolderTarget',
    'folderConversationSessions',
    'customSectionThreadSet',
    'customSectionProjectSet',
    'decorateUngroupedSessionRow',
    'selectedProjectWorkdir',
    'draftProjectWorkdir',
    'projectRowsFromSessions',
    'projectConversationSessions',
    'workspaceConversationSessions',
    'isProjectThreadListOpen',
    'setProjectThreadListOpen',
    'commitProjectExpansion',
    'isSidebarSectionCollapsed',
    'projectShowMoreState',
    'projectCollapsedBadge',
    'sectionCollapsedBadge',
    'sidebarSessionActivity',
    'sectionSessionIdsForBadge',
    'projectGroupSessionIds',
    'hasActivePendingSubmissionForSession',
    'isVisiblePendingTargetSession',
    'seedProvisionalSessionTitle',
    'revertUnacceptedProvisionalSessionTitle',
    'isSidebarSessionWorking',
    'isSidebarSessionCompleteUnread',
    'sessionMessagePresence',
    'sessionDisplayTitle',
    'applySessionTitleUpdate',
    'sidebarSessionRowSpec',
    'projectThreadsWindow',
    'workspaceRowsForSidebar',
    'orderProjectRows',
    'sortSessionRows',
    'buildSidebarSnapshot',
    'renderSessionList',
    'renderSessionListFrame',
    'syncComposerContextRowVisibility',
    'currentPendingComposerSubmission',
    'createPendingComposerSubmissionRecord',
    'beginPendingComposerSubmission',
    'promotePendingComposerSubmission',
    'reconcileCancelledComposerAdmissions',
    'acceptPendingComposerSubmission',
    'dismissPendingComposerSubmission',
    'ensureSession',
  ], c, '{ renderSessionList, beginPendingComposerSubmission, ensureSession, acceptPendingComposerSubmission, dismissPendingComposerSubmission, applySessionTitleUpdate, setProjectThreadListOpen }')

  // Mirror the global stream-store subscription that marks promoted sessions running
  // and synchronously re-renders the sidebar list inside flushSync.
  const unsubscribe = store.chatStreamStore.subscribe((state, previousState) => {
    for (const [sessionId, nextStream] of Object.entries(state.sessions)) {
      if (nextStream?.provisional || previousState.sessions[sessionId]?.provisional) continue
      const wasRunning = !!previousState.sessions[sessionId]?.running
      const nowRunning = !!nextStream?.running
      if (nowRunning !== wasRunning) {
        if (nowRunning) c.runningSessions.add(sessionId)
        else c.runningSessions.delete(sessionId)
        api.renderSessionList()
      }
    }
  })

  return {
    api,
    state: c,
    snapshots,
    resolveSessionNew: (info: any) => creation.resolve(info),
    cleanup: () => unsubscribe(),
    draftText: () => welcome.text,
  }
}

describe('sending a new chat into a sidebar project group', () => {
  test('a burst schedules one frame and unchanged rows skip the next render', () => {
    const harness = createSidebarSendHarness({ initialExpansion: {} })
    const frames: Array<() => void> = []
    harness.state.requestAnimationFrame = (callback: () => void) => frames.push(callback)
    try {
      for (let i = 0; i < 100; i++) harness.api.renderSessionList()
      expect(frames).toHaveLength(1)
      frames.shift()!()
      expect(harness.snapshots).toHaveLength(1)
      harness.api.renderSessionList()
      frames.shift()!()
      expect(harness.snapshots).toHaveLength(1)
    } finally {
      harness.cleanup()
    }
  })

  test('project pagination keeps the current chat and every pending request without expanding all activity', () => {
    const harness = createSidebarSendHarness({ initialExpansion: { '/repo/klaus': true }, existingTitles: Array.from({ length: 10 }, (_, i) => 'chat ' + i) })
    const state = harness.state
    const pending = new Set(['existing-2', 'existing-7', 'existing-9'])
    state.sidebarSessionWait = (id: string) => ({ count: pending.has(id) ? 1 : 0, kind: id === 'existing-7' ? 'input' : 'approval', snooze: null })
    state.window.currentSessionId = 'existing-10'
    state.runningSessions.add('existing-6')
    state.sidebarCompletedSessions.add('existing-8')
    try {
      harness.api.renderSessionList()
      const threads = () => harness.snapshots.at(-1)!.projects.rows[0].threads
      expect(threads().rows.map((row: any) => row.id)).toEqual([1, 2, 3, 4, 5, 7, 9, 10].map(i => 'existing-' + i))
      expect(threads().more).toBe(true)
      pending.add('existing-6')
      pending.add('existing-8')
      harness.api.renderSessionList()
      expect(threads().rows).toHaveLength(10)
      expect(threads().more).toBe(false)
    } finally {
      harness.cleanup()
    }
  })

  test('promotes a manual provisional title and removes a dismissed failed row', async () => {
    const commits: string[][] = []
    const harness = createSidebarSendHarness({ initialExpansion: { '/repo/klaus': true }, existingTitles: [],
      commitSessionRename: (...args) => { commits.push(args) } })
    const begin = () => harness.api.beginPendingComposerSubmission(normalizeComposerDraft('Original'), [], null, '0:0')
    const rows = () => harness.snapshots.at(-1)!.projects.rows.flatMap((p: any) => p.threads?.rows ?? [])
    try {
      const failed = begin()
      failed.phase = 'failed'
      harness.api.renderSessionList()
      expect(rows().some((row: any) => row.id === failed.viewId)).toBe(true)
      harness.api.dismissPendingComposerSubmission(failed)
      expect(rows().some((row: any) => row.id === failed.viewId)).toBe(false)

      const pending = begin()
      pending.userRenamed = true
      pending.provisionalTitle = 'Custom Architecture Name'
      harness.api.renderSessionList()
      expect(rows().find((row: any) => row.id === pending.viewId)?.title).toBe(pending.provisionalTitle)
      const promotion = harness.api.ensureSession(pending)
      harness.resolveSessionNew({ id: 'real-1', title: 'New Chat', createdAt: 2000, updatedAt: 2000, workdir: '/repo/klaus' })
      await promotion
      harness.api.renderSessionList()
      expect(rows().find((row: any) => row.id === 'real-1')?.title).toBe(pending.provisionalTitle)
      expect(commits).toEqual([['real-1', 'Custom Architecture Name']])
    } finally {
      harness.cleanup()
    }
  })

  test('an explicitly collapsed project stays collapsed across send and session promotion without flashing a single-item list', async () => {
    const harness = createSidebarSendHarness({
      projectRoot: '/repo/klaus',
      initialExpansion: { '/repo/klaus': false },
    })
    try {
      // Stage 0: New-chat draft targeting the collapsed project.
      harness.api.renderSessionList()
      const draftSnap = harness.snapshots.at(-1)!
      const draftProject = draftSnap.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(draftProject.expanded).toBe(false)
      expect(draftProject.threads).toBeNull()
      expect(draftProject.collapsedBadge).toBeNull()
      expect(draftProject.active).toBe(true)

      // Stage 1: User clicks Send (provisional submission created before session:new resolves).
      const pending = harness.api.beginPendingComposerSubmission(
        normalizeComposerDraft('Investigate collapsed project send'),
        [],
        null,
        '0:0',
        false,
      )
      const sendSnap = harness.snapshots.at(-1)!
      const sendProject = sendSnap.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(sendProject.expanded).toBe(false)
      expect(sendProject.threads).toBeNull()
      expect(sendProject.collapsedBadge).toBe('loading')
      expect(sendProject.active).toBe(false)

      // Stage 2: session:new resolves and promotes the provisional submission to a real session.
      const promotion = harness.api.ensureSession(pending)
      harness.resolveSessionNew({
        id: 'created-session-1',
        title: 'New Chat',
        createdAt: 2000,
        updatedAt: 2000,
        workdir: '/repo/klaus',
      })
      const createdId = await promotion
      expect(createdId).toBe('created-session-1')

      const promotedSnap = harness.snapshots.at(-1)!
      const promotedProject = promotedSnap.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(promotedProject.expanded).toBe(false)
      expect(promotedProject.threads).toBeNull()
      expect(promotedProject.collapsedBadge).toBe('loading')
      expect(promotedProject.active).toBe(false)

      // Stage 3: Unfolding the group manually shows the new chat (with drafted title) alongside all existing chats.
      harness.api.setProjectThreadListOpen('/repo/klaus', true)
      harness.api.renderSessionList()
      const unfoldedProject = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(unfoldedProject.expanded).toBe(true)
      expect(unfoldedProject.threads.rows.map((row: any) => row.id)).toEqual([
        'created-session-1',
        'existing-1',
        'existing-2',
        'existing-3',
        'existing-4',
      ])
      expect(unfoldedProject.threads.rows[0].title).toBe('Investigate collapsed project send')
    } finally {
      harness.cleanup()
    }
  })

  test('an explicitly collapsed workspace container stays collapsed with a loading badge across send and promotion', async () => {
    const harness = createSidebarSendHarness({
      workspace: { id: 'ws-1', name: 'Workspace One', roots: ['/repo/klaus', '/repo/extra'] },
      initialExpansion: { 'ws:ws-1': false },
    })
    try {
      const pending = harness.api.beginPendingComposerSubmission(
        normalizeComposerDraft('Workspace task'),
        [],
        null,
        '0:0',
        false,
      )
      const sendWorkspace = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === 'ws:ws-1')
      expect(sendWorkspace.expanded).toBe(false)
      expect(sendWorkspace.threads).toBeNull()
      expect(sendWorkspace.collapsedBadge).toBe('loading')

      const promotion = harness.api.ensureSession(pending)
      harness.resolveSessionNew({
        id: 'created-ws-session',
        title: 'New Chat',
        createdAt: 2000,
        updatedAt: 2000,
        workdir: '/repo/klaus',
        workspaceId: 'ws-1',
      })
      await promotion

      const promotedWorkspace = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === 'ws:ws-1')
      expect(promotedWorkspace.expanded).toBe(false)
      expect(promotedWorkspace.threads).toBeNull()
      expect(promotedWorkspace.collapsedBadge).toBe('loading')
    } finally {
      harness.cleanup()
    }
  })

  test('an open project at the 5-row preview limit keeps 5 rows and its drafted title across promotion', async () => {
    const harness = createSidebarSendHarness({
      projectRoot: '/repo/klaus',
      initialExpansion: { '/repo/klaus': true },
      existingTitles: ['Chat 1', 'Chat 2', 'Chat 3', 'Chat 4', 'Chat 5'],
    })
    try {
      const pending = harness.api.beginPendingComposerSubmission(
        normalizeComposerDraft('Keep preview window steady'),
        [],
        null,
        '0:0',
        false,
      )
      const sendProject = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(sendProject.expanded).toBe(true)
      expect(sendProject.threads.rows).toHaveLength(5)
      expect(sendProject.threads.rows[0].title).toBe('Keep preview window steady')
      expect(sendProject.threads.more).toBe(true)

      const promotion = harness.api.ensureSession(pending)
      harness.resolveSessionNew({
        id: 'created-open-session',
        title: 'New Chat',
        createdAt: 2000,
        updatedAt: 2000,
        workdir: '/repo/klaus',
      })
      await promotion

      const promotedProject = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(promotedProject.expanded).toBe(true)
      expect(promotedProject.threads.rows).toHaveLength(5)
      expect(promotedProject.threads.rows[0].id).toBe('created-open-session')
      expect(promotedProject.threads.rows[0].title).toBe('Keep preview window steady')
      expect(promotedProject.threads.more).toBe(true)
    } finally {
      harness.cleanup()
    }
  })

  test('keeps sent message title, active state, working spinner, and stable renderKey across send, promotion, turn acceptance, and AI title replacement', async () => {
    const harness = createSidebarSendHarness({
      projectRoot: '/repo/klaus',
      initialExpansion: { '/repo/klaus': true },
      existingTitles: [],
    })
    try {
      harness.snapshots.length = 0
      const pending = harness.api.beginPendingComposerSubmission(
        normalizeComposerDraft('Fix sidebar title rollback after send'),
        [],
        null,
        '0:0',
        false,
      )
      const pendingViewId = pending.viewId
      expect(pendingViewId.startsWith('pending:')).toBe(true)

      const promotion = harness.api.ensureSession(pending)
      harness.resolveSessionNew({
        id: 'created-title-session',
        title: 'New Chat',
        createdAt: 2000,
        updatedAt: 2000,
        workdir: '/repo/klaus',
      })
      await promotion

      // Simulate chat.send acknowledgement (which removes `pending` from pendingComposerSubmissions
      // BEFORE the model finishes generating the AI title).
      harness.api.acceptPendingComposerSubmission(pending)
      harness.api.renderSessionList()

      // Every intermediate snapshot from send through promotion and acceptance must:
      // 1) Render exactly 1 row (never duplicate pending + real rows inside flushSync)
      // 2) Keep the sent message title (never revert to 'new_chat' / 'New Chat')
      // 3) Keep active=true and working=true continuously
      // 4) Keep the stable renderKey equal to pendingViewId once promoted
      // Acceptance leaves the promoted row unchanged, so only two renders are needed.
      expect(harness.snapshots.map(snap => snap.projects.rows.find((row: any) => row.key === '/repo/klaus').threads.rows[0].id))
        .toEqual([pendingViewId, 'created-title-session'])
      for (const snap of harness.snapshots) {
        const project = snap.projects.rows.find((row: any) => row.key === '/repo/klaus')
        expect(project.threads.rows).toHaveLength(1)
        const row = project.threads.rows[0]
        expect(row.title).toBe('Fix sidebar title rollback after send')
        expect(row.active).toBe(true)
        expect(row.working).toBe(true)
        expect(row.leadState).toBe('working')
        expect(row.renderKey ?? row.id).toBe(pendingViewId)
      }

      // When the host publishes the generated AI title, the row updates in place with the same renderKey.
      expect(harness.api.applySessionTitleUpdate('created-title-session', 'Smooth sidebar title transition')).toBe(true)
      const finalProject = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === '/repo/klaus')
      expect(finalProject.threads.rows).toHaveLength(1)
      expect(finalProject.threads.rows[0].title).toBe('Smooth sidebar title transition')
      expect(finalProject.threads.rows[0].renderKey).toBe(pendingViewId)
      expect(finalProject.threads.rows[0].active).toBe(true)
      expect(finalProject.threads.rows[0].working).toBe(true)
    } finally {
      harness.cleanup()
    }
  })

  test('sending the first message in an already-created untitled draft session immediately sets and retains the message title', () => {
    const harness = createSidebarSendHarness({
      projectRoot: '/repo/klaus',
      initialExpansion: { '/repo/klaus': true },
      existingTitles: [],
    })
    try {
      harness.state.sessions = [{
        id: 'existing-draft-session',
        title: 'New Chat',
        createdAt: 1500,
        updatedAt: 1500,
        workdir: '/repo/klaus',
      }]
      harness.state.draftOnlySessionIds.add('existing-draft-session')
      harness.state.window.currentSessionId = 'existing-draft-session'
      harness.snapshots.length = 0

      const pending = harness.api.beginPendingComposerSubmission(
        normalizeComposerDraft('First prompt in pre-created draft'),
        [],
        null,
        '0:0',
        false,
      )
      const afterSend = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === '/repo/klaus').threads.rows[0]
      expect(afterSend.title).toBe('First prompt in pre-created draft')
      expect(afterSend.working).toBe(true)

      harness.api.acceptPendingComposerSubmission(pending)
      harness.api.renderSessionList()
      const afterAccept = harness.snapshots.at(-1)!.projects.rows.find((row: any) => row.key === '/repo/klaus').threads.rows[0]
      expect(afterAccept.title).toBe('First prompt in pre-created draft')
    } finally {
      harness.cleanup()
    }
  })
})
