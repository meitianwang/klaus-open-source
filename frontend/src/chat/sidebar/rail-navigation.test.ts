import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'bun:test'
test('Maximized file panel clears the titlebar controls', () => {
  const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../css/styles.css'), 'utf8')
  for (const name of ['titlebar-session-title', 'titlebar-right']) {
    expect(css).toMatch(new RegExp('body\\.artifacts-maximized \\.' + name + ',[^{}]*\\{\\s*display: none;'))
  }
  expect(css).toMatch(/body\.sidebar-collapsed\.artifacts-maximized \.artifacts-panel > \.artifacts-header \{\s*min-height: var\(--titlebar-height\);\s*padding-left: calc\(160px - var\(--primary-rail-width\)\);/)
})

import { I18N } from '../../i18n/messages'
import { PRIMARY_RAIL_WIDTH, computeWorkspaceWidth } from '../panel-layout'
import { chatFunctionFixture } from '../test-support/chat-function-fixture'
import {
  classifySessionModuleOwner,
  pickLatestUnreadModuleSession,
  decidePrimaryRailClick,
  extensionButtonIdForView,
  isExtensionSubView,
  promoteRememberedChatsTarget,
  railSectionTitleKey,
  recycleRememberedChatsSessionToDraft,
  resolvePrimaryRailSection,
  resolveRestoredChatsSurface,
  type PrimaryRailSection,
  type RememberedChatsDraftTarget,
  type RememberedChatsTarget,
} from './rail-navigation'
import {
  CHANNEL_ROWS,
  formatCronSessionTitle,
  cronHistoryRows,
  isModuleGroupOpen,
  reconcileModuleExpansionOnSessions,
  toggleModuleGroupExpansion,
  parseMemoryIndexMarkdown,
  stripChannelTitlePrefix,
} from './secondary-module-panes'

describe('two-level primary rail navigation', () => {
  test('resolves the active rail section from settings, non-chat views, and channel/friend/cron sessions', () => {
    expect(resolvePrimaryRailSection(null, false)).toBe('chats')
    expect(resolvePrimaryRailSection(null, false, true)).toBe('channels')
    expect(resolvePrimaryRailSection(null, false, 'channels')).toBe('channels')
    expect(resolvePrimaryRailSection(null, false, 'friends')).toBe('friends')
    expect(resolvePrimaryRailSection(null, false, 'cron')).toBe('cron')
    expect(resolvePrimaryRailSection('profile', false)).toBe('chats')
    expect(resolvePrimaryRailSection(null, true, true)).toBe('settings')
    expect(resolvePrimaryRailSection(null, true, 'friends')).toBe('settings')
    expect(resolvePrimaryRailSection(null, true, 'cron')).toBe('settings')
    expect(resolvePrimaryRailSection('cron', true)).toBe('settings')
    expect(resolvePrimaryRailSection('mcp', false)).toBe('extensions')
    expect(resolvePrimaryRailSection('skills', false)).toBe('extensions')
    expect(resolvePrimaryRailSection('plugins', false)).toBe('extensions')
    expect(resolvePrimaryRailSection('slashCommands', false)).toBe('extensions')
    expect(resolvePrimaryRailSection('agents', false)).toBe('extensions')
    expect(resolvePrimaryRailSection('cron', false)).toBe('cron')
    expect(resolvePrimaryRailSection('channels', false)).toBe('channels')
    expect(resolvePrimaryRailSection('memory', false)).toBe('memory')
    expect(resolvePrimaryRailSection('teamCollaboration', false)).toBe('teamCollaboration')
    expect(resolvePrimaryRailSection('friends', false)).toBe('friends')
    expect(resolvePrimaryRailSection('bots', false)).toBe('bots')
    expect(resolvePrimaryRailSection(null, false, 'bots')).toBe('bots')
  })

  test('classifies native and metadata-backed module sessions', () => {
    expect(classifySessionModuleOwner(null)).toBe('chats')
    expect(classifySessionModuleOwner({ friendGroupId: 'f' }, true)).toBe('channels')
    expect(classifySessionModuleOwner({ friendGroupId: 'f', automation: { taskId: 'a' } })).toBe('friends')
    expect(classifySessionModuleOwner({ host_metadata: { friendTask: {} } })).toBe('friends')
    expect(classifySessionModuleOwner({ hostMetadata: { automation: {} } })).toBe('cron')
    expect(classifySessionModuleOwner({ threadSource: 'automation' })).toBe('cron')
    expect(classifySessionModuleOwner({ threadSource: 'bot' })).toBe('bots')
    expect(classifySessionModuleOwner({ hostMetadata: { threadSource: 'bot' } })).toBe('bots')
    // Sessions dispatched by a peer Bot into projects or regular chats stay in Chats.
    expect(classifySessionModuleOwner({ initiatedByBotId: 'dev-bot' })).toBe('chats')
    expect(classifySessionModuleOwner({ hostMetadata: { initiatedByBotId: 'dev-bot' } })).toBe('chats')
  })

  test('picks the latest unread candidate without mutating the input', () => {
    const old = { id: 'old', updatedAt: 1 }
    const latest = { id: 'new', updatedAt: 2 }
    const candidates = [old, latest]
    expect(pickLatestUnreadModuleSession(candidates)).toBe(latest)
    expect(pickLatestUnreadModuleSession(candidates, latest.id)).toBe(old)
    expect(pickLatestUnreadModuleSession([])).toBeNull()
    expect(candidates).toEqual([old, latest])
  })

  test('rail clicks activate inactive sections and only jump to unread in the active section', () => {
    const unreadCandidates = [{ id: 'old', updatedAt: 1 }, { id: 'new', updatedAt: 2 }]
    for (const clicked of ['chats', 'bots', 'channels', 'cron', 'friends', 'settings', 'memory', 'extensions', 'teamCollaboration'] as const) {
      for (const sidebarCollapsed of [true, false]) {
        const base = { clicked, sidebarCollapsed }
        const result = { nextCollapsed: false, targetSection: clicked }
        const currentSection = clicked === 'settings' ? 'chats' : 'settings'
        expect(decidePrimaryRailClick({ ...base, currentSection, unreadCandidates }))
          .toEqual({ ...result, kind: 'activate-section', unreadSessionId: null })
        expect(decidePrimaryRailClick({ ...base, currentSection: clicked, unreadCandidates }))
          .toEqual({ ...result, kind: 'jump-unread', unreadSessionId: 'new' })
        expect(decidePrimaryRailClick({ ...base, currentSection: clicked, unreadCandidates, openChatSessionId: 'new' }))
          .toEqual({ ...result, kind: 'jump-unread', unreadSessionId: 'old' })
        expect(decidePrimaryRailClick({ ...base, currentSection: clicked, unreadCandidates: [] }))
          .toEqual({ ...result, kind: 'noop', unreadSessionId: null })
      }
    }
  })

  test('maps extension subviews to their sub-navigation button ids', () => {
    expect(isExtensionSubView('slashCommands')).toBe(true)
    expect(isExtensionSubView('cron')).toBe(false)
    expect(extensionButtonIdForView('slashCommands')).toBe('btn-slash-commands')
    expect(extensionButtonIdForView('mcp')).toBe('btn-mcp')
  })

  test('workspace width accounts for the 48px primary rail when the secondary pane is collapsed', () => {
    expect(PRIMARY_RAIL_WIDTH).toBe(48)
    expect(computeWorkspaceWidth(1280, true, 300, PRIMARY_RAIL_WIDTH)).toBe(980)
    expect(computeWorkspaceWidth(1280, false, 300, PRIMARY_RAIL_WIDTH)).toBe(1232)
  })

  test('maps every rail section to a translated topbar title key in both locales', () => {
    const sections: PrimaryRailSection[] = [
      'chats',
      'bots',
      'extensions',
      'cron',
      'channels',
      'memory',
      'teamCollaboration',
      'friends',
      'settings',
    ]
    for (const section of sections) {
      const key = railSectionTitleKey(section)
      expect(I18N.en[key]).toBeTruthy()
      expect(I18N.zh[key]).toBeTruthy()
    }
    expect(I18N.zh[railSectionTitleKey('chats')]).toBe('会话')
  })

  test('every channel row icon in the secondary pane resolves to an existing asset in frontend/public', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const publicDir = resolve(here, '../../../public')
    expect(CHANNEL_ROWS.length).toBe(8)
    for (const row of CHANNEL_ROWS) {
      expect(existsSync(resolve(publicDir, row.icon))).toBe(true)
    }
  })

  test('every literal translation key used in secondary-module-panes exists in both locales', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(resolve(here, './secondary-module-panes.tsx'), 'utf8')
    const literalKeys = Array.from(src.matchAll(/\bt\(\s*'([a-z0-9_]+)'\s*\)/g), match => match[1])
    expect(literalKeys.length).toBeGreaterThan(10)
    for (const key of literalKeys) {
      expect(I18N.en[key]).toBeTruthy()
      expect(I18N.zh[key]).toBeTruthy()
    }
  })

  test('every Icon name used in secondary-module-panes is registered in icons/library.ts', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const src = readFileSync(resolve(here, './secondary-module-panes.tsx'), 'utf8')
    const libSrc = readFileSync(resolve(here, '../../icons/library.ts'), 'utf8')
    const iconNames = Array.from(src.matchAll(/<Icon\s+name="([^"]+)"/g), match => match[1])
    expect(iconNames.length).toBeGreaterThan(5)
    for (const iconName of iconNames) {
      expect(libSrc).toContain(`'${iconName}':`)
    }
  })

  test('parses MEMORY.md index bullets and ignores traversal paths', () => {
    const md = [
      '# Project Memory',
      '- [Architecture Map](architecture-map.md) — module boundaries',
      '- [Sidebar Notes](./sidebar-notes.md) - layout details',
      '- [Unsafe](../secret.md) — ignored',
    ].join('\n')
    expect(parseMemoryIndexMarkdown(md, 'agent-memory')).toEqual([
      { path: 'agent-memory/architecture-map.md', title: 'Architecture Map', hook: 'module boundaries' },
      { path: 'agent-memory/sidebar-notes.md', title: 'Sidebar Notes', hook: 'layout details' },
    ])
  })

  test('strips redundant channel label prefix from channel conversation titles', () => {
    expect(stripChannelTitlePrefix('Feishu / Lark · 产品研发周报群', 'Feishu / Lark')).toBe('产品研发周报群')
    expect(stripChannelTitlePrefix('日常研发同步', 'WeChat')).toBe('日常研发同步')
  })

  test('labels scheduled conversations by local creation time across renames and reuse', () => {
    const createdAt = new Date(2026, 0, 2, 9, 5).getTime()
    const updatedAt = new Date(2026, 11, 17, 18, 42).getTime()
    for (const title of ['Daily check', 'Previous name', 'Daily check · Summary', 'Custom title']) {
      const session = { title, createdAt, updatedAt }
      expect(formatCronSessionTitle(session)).toBe('01-02 09:05')
    }
    expect(formatCronSessionTitle({ updatedAt })).toBe('12-17 18:42')
    expect(formatCronSessionTitle({ updatedAt: 0 })).toBe('—')
  })
  test('reused chats show each recorded local trigger once and only the latest row carries indicators', () => {
    const session = { id: 'shared', taskId: 't', title: 'old', updatedAt: 1, working: true, waitingInput: false, unread: true }
    const task = { id: 't', reuseSession: true, schedule: '* * * * *', prompt: '', enabled: true }
    const latest = { taskId: 't', id: 2, sessionId: 'shared', startedAt: new Date(2026, 11, 19, 10, 5).getTime() }
    const rows = cronHistoryRows(task, [session], [
      latest, latest, { ...latest, id: 3, sessionId: 'archived' }, { ...latest, id: 4, sessionId: '' },
      { ...latest, id: 1, startedAt: latest.startedAt - 3600000 }, { ...latest, id: 5, startedAt: 0 },
    ])
    expect(rows.map(row => [row.title, row.working, row.unread])).toEqual([
      ['12-19 10:05', true, true], ['12-19 09:05', false, false], ['—', false, false],
    ])
    expect(cronHistoryRows(task, [session], [])).toEqual([session])
    expect(cronHistoryRows({ ...task, reuseSession: false }, [session], [latest])).toEqual([session])
  })

  test('index.html mounts the topbar section title and omits duplicate settings from user-menu', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const html = readFileSync(resolve(here, '../../../index.html'), 'utf8')
    expect(html).toContain('id="sidebar-top-title"')
    expect(html).not.toContain('id="menu-settings"')
    for (const module of ['chats', 'bots', 'channels', 'cron', 'friends']) {
      const badge = html.match(new RegExp(`<span\\b[^>]*id="rail-${module}-badge"[^>]*>`))?.[0]
      expect(badge).toContain('primary-rail-badge')
      expect(badge).toContain('hidden')
      expect(badge).not.toMatch(/(?:title|data-klaus-tip)=/)
    }
  })

  test('scheduled-task and friend group rows omit redundant subtitles, count pills, and detail run history', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const panesSrc = readFileSync(resolve(here, './secondary-module-panes.tsx'), 'utf8')
    const cronSection = panesSrc.slice(panesSrc.indexOf('function CronSecondaryPane'), panesSrc.indexOf('function ChannelsSecondaryPane'))
    expect(cronSection).not.toContain('humanizeSchedule')
    expect(cronSection).not.toContain('styles.rowMeta')
    expect(cronSection).not.toContain('styles.countBadge')

    const friendsSection = panesSrc.slice(panesSrc.indexOf('function FriendsSecondaryPane'), panesSrc.indexOf('function formatBotSidebarTime'))
    const friendsScroll = friendsSection.slice(friendsSection.indexOf('<div className={styles.scroll}>'))
    expect(friendsScroll).not.toContain('styles.countBadge')

    const cronPageSrc = readFileSync(resolve(here, '../../pages/cron/CronPage.tsx'), 'utf8')
    expect(cronPageSrc).not.toContain('cron-detail-runs')
    expect(cronPageSrc).not.toContain('cron_previous_runs')

    const channelsSection = panesSrc.slice(panesSrc.indexOf('function ChannelsSecondaryPane'), panesSrc.indexOf('function MemorySecondaryPane'))
    expect(channelsSection).not.toContain('styles.dotOk')
    expect(channelsSection).not.toContain('{channelSessions.length}')
    expect(channelsSection).toContain('formatChannelUnreadBadge(sumChannelUnreadCount(channelSessions))')
  })

  test('win32 and darwin fullscreen titlebar controls align with the 48px primary rail', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const css = readFileSync(resolve(here, '../../../css/styles.css'), 'utf8')
    const rule = (selector: string): string => {
      const start = css.indexOf(selector)
      expect(start).toBeGreaterThanOrEqual(0)
      const end = css.indexOf('}', start)
      expect(end).toBeGreaterThan(start)
      return css.slice(start, end)
    }

    const controls = rule('.platform-win32 .app-titlebar-controls,\n.platform-darwin.window-fullscreen .app-titlebar-controls {')
    expect(controls).toContain('padding-left: calc((var(--primary-rail-width) - 28px) / 2);')

    const topTitle = rule('.platform-win32 .sidebar-top-title,\n.platform-darwin.window-fullscreen .sidebar-top-title {')
    expect(topTitle).toContain('margin-left: calc((var(--primary-rail-width) - 28px) / 2 + var(--sidebar-gutter));')

    const collapsedSearch = rule('.platform-win32 body.sidebar-collapsed .titlebar-search-btn,\n.platform-darwin.window-fullscreen body.sidebar-collapsed .titlebar-search-btn {')
    expect(collapsedSearch).toContain('left: calc(var(--primary-rail-width) + var(--sidebar-gutter));')

    const collapsedTitle = rule('.platform-win32 body.sidebar-collapsed .titlebar-session-title,\n.platform-darwin.window-fullscreen body.sidebar-collapsed .titlebar-session-title {')
    expect(collapsedTitle).toContain('left: calc(var(--primary-rail-width) + var(--sidebar-gutter) + 40px);')

    // Regression guard: prevent pre-rail offsets from returning or an unscoped
    // .window-fullscreen rule from overriding .platform-win32 on Windows F11.
    expect(css).not.toContain('.platform-win32 body.sidebar-collapsed .titlebar-search-btn {\n  left: 34px;')
    expect(css).not.toContain('.window-fullscreen body.sidebar-collapsed .titlebar-search-btn {\n  left: 48px;')
  })
})


describe('secondary module group expansion', () => {
  test('opens populated groups by default and only opens the designated empty group', () => {
    expect(isModuleGroupOpen({}, 'task-a', true)).toBe(true)
    expect(isModuleGroupOpen({ 'task-a': true }, 'task-a', false)).toBe(false)
    expect(isModuleGroupOpen({ 'task-a': false }, 'task-a', false, 'task-a')).toBe(true)
    expect(isModuleGroupOpen({}, 'task-a', false, 'task-b')).toBe(false)
  })

  test('toggles task and removed-task groups independently', () => {
    const removed = '__removed_cron_tasks__'
    const first = toggleModuleGroupExpansion({}, 'task-a')
    const both = toggleModuleGroupExpansion(first, removed)
    expect(both).toEqual({ 'task-a': false, [removed]: false })
    expect(toggleModuleGroupExpansion(both, 'task-a')).toEqual({ 'task-a': true, [removed]: false })
  })

  test('preserves folds unless navigation enters a session owned by that group', () => {
    const expansion = { 'task-a': false, '__removed_cron_tasks__': false }
    let state = reconcileModuleExpansionOnSessions({ expansion, lastActiveChatId: undefined }, 'session-a', 'task-a')
    expect(state).toEqual({ expansion, lastActiveChatId: 'session-a' })
    state = reconcileModuleExpansionOnSessions(state, 'session-a', 'task-a')
    expect(state.expansion).toBe(expansion)
    state = reconcileModuleExpansionOnSessions(state, null, undefined)
    expect(state).toEqual({ expansion, lastActiveChatId: null })
    state = reconcileModuleExpansionOnSessions(state, 'session-b', 'task-b')
    expect(state.expansion).toBe(expansion)
    state = reconcileModuleExpansionOnSessions(state, 'session-a', 'task-a')
    expect(state.expansion).toEqual({ 'task-a': true, '__removed_cron_tasks__': false })
  })
})

test('extracts multiple memory links with their shared note and rejects invalid entries', () => {
  expect(parseMemoryIndexMarkdown([
    '* [A](a.md#first)、[B](./b.md) — Shared note',
    '- [Duplicate](a.md) [Index](MEMORY.md) [Remote](https://example.org/c.md)',
  ].join('\n'), 'agent-memory')).toEqual([
    { path: 'agent-memory/a.md', title: 'A', hook: 'Shared note' },
    { path: 'agent-memory/b.md', title: 'B', hook: 'Shared note' },
  ])
})

test('bot home sessions stay owned by bots module while dispatched sessions jump to chats with return context', async () => {
  const {
    applyBotsSnapshot,
    getBotsState,
    isBotHomeSession,
    jumpFromBotToSession,
    openBotHomeChat,
    renderBotCreatedThreadListHtml,
  } = await import('../../pages/bots')

  applyBotsSnapshot({
    seededDefault: true,
    order: ['default', 'bot-video'],
    bots: [
      {
        id: 'default',
        name: '默认 Bot',
        glyph: 'bot',
        tone: 'cobalt',
        description: '通用入口',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-default',
        createdAt: 1,
        updatedAt: 1,
        soulMarkdown: '',
        botDir: '/tmp/bots/default',
        memoryPath: '/tmp/bots/default/MEMORY.md',
      },
      {
        id: 'bot-video',
        name: '视频剪辑 Bot',
        glyph: 'video',
        tone: 'ember',
        description: '短视频分镜与剪辑',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-video',
        createdAt: 2,
        updatedAt: 2,
        soulMarkdown: '',
        botDir: '/tmp/bots/bot-video',
        memoryPath: '/tmp/bots/bot-video/MEMORY.md',
      },
    ],
  })

  // Home sessions match by homeSessionId, botDir, or threadSource, never regular project, automation, or channel sessions.
  expect(isBotHomeSession('home-video', null)).toBe(true)
  expect(isBotHomeSession('other-id', { workdir: '/tmp/bots/default' })).toBe(true)
  expect(isBotHomeSession('other-id', { threadSource: 'bot' })).toBe(true)
  expect(isBotHomeSession('cron-run-1', { threadSource: 'automation', workdir: '/tmp/bots/default' })).toBe(false)
  expect(isBotHomeSession('ch-msg-1', { threadSource: 'channel', workdir: '/tmp/bots/default' })).toBe(false)
  expect(isBotHomeSession('task-103', { workdir: '/tmp/workspace/klaus' })).toBe(false)

  let begunSessionId: string | null = 'unset'
  let openedSessionId: string | null = null
  let jumpedSessionId: string | null = null
  const hadPrevWin = 'window' in globalThis
  const prevWin = (globalThis as any).window
  ;(globalThis as any).window = {
    ...(prevWin || {}),
    currentLang: 'zh',
    klausBeginBotHomeNavigation: (id: string | null) => { begunSessionId = id },
    klausOpenBotChatSession: (id: string) => { openedSessionId = id },
    klausJumpToChatSessionFromBot: (id: string) => { jumpedSessionId = id },
    getKnownSessionInfo: (id: string) => id === 'task-103'
      ? { id: 'task-103', title: '新版桌面端多 Bot 演示分镜稿', workdir: '/tmp/docs/钉钉文档', isWorking: false }
      : null,
  }
  try {
    await openBotHomeChat('bot-video')
    expect(begunSessionId).toBe('home-video')
    expect(openedSessionId).toBe('home-video')
    expect(getBotsState().railSection).toBe('bots')
    expect(resolvePrimaryRailSection(null, false, classifySessionModuleOwner({ threadSource: 'bot' }))).toBe('bots')

    const cardHtml = renderBotCreatedThreadListHtml(['task-103'])
    expect(cardHtml).toContain('新版桌面端多 Bot 演示分镜稿')
    expect(cardHtml).toContain('钉钉文档')
    expect(cardHtml).toContain('data-created-thread-id="task-103"')

    jumpFromBotToSession('task-103', 'bot-video')
    expect(jumpedSessionId).toBe('task-103')
  } finally {
    if (hadPrevWin) (globalThis as any).window = prevWin
    else delete (globalThis as any).window
  }
})

describe('chat rail restoration across Bot and module switches', () => {
  const sampleDraft: RememberedChatsDraftTarget = {
    workdir: '/workspace/alpha',
    projectRoot: '/workspace/alpha',
    workspaceId: null,
    customSectionId: 'sec-1',
    hostId: null,
    activeProjectWorkdir: '/workspace/alpha',
    welcomeWorkMode: 'ultra',
  }

  test('resolves remembered sessions, pending submissions, recycled empty shells, and drafts before falling back', () => {
    // Restores the exact previously active session rather than falling back to sessions[0].
    expect(resolveRestoredChatsSurface({
      remembered: { kind: 'session', sessionId: 'older-chat', wasArchived: false },
      canRestoreSession: id => id === 'older-chat' || id === 'newest-chat',
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'switch-session', sessionId: 'older-chat' })

    // Falls back cleanly when the remembered session was deleted or newly archived while away.
    expect(resolveRestoredChatsSurface({
      remembered: { kind: 'session', sessionId: 'deleted-chat', wasArchived: false },
      canRestoreSession: (id, allowArchived) => id === 'newest-chat' || (id === 'archived-chat' && allowArchived),
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'switch-session', sessionId: 'newest-chat' })

    // Preserves an archived session that the user had explicitly opened before switching rails.
    expect(resolveRestoredChatsSurface({
      remembered: { kind: 'session', sessionId: 'archived-chat', wasArchived: true },
      canRestoreSession: (id, allowArchived) => id === 'archived-chat' && allowArchived,
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'switch-session', sessionId: 'archived-chat' })

    // Pending submission: active -> viewId, promoted -> real sessionId, cancelled -> draft.
    const pendingTarget: RememberedChatsTarget = {
      kind: 'pending-submission',
      submissionId: 'sub-1',
      viewId: 'pending:sub-1',
      draft: sampleDraft,
    }
    expect(resolveRestoredChatsSurface({
      remembered: pendingTarget,
      canRestoreSession: () => true,
      resolvePendingSubmission: () => ({ status: 'active', viewId: 'pending:sub-1' }),
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'switch-session', sessionId: 'pending:sub-1' })

    const promoted = promoteRememberedChatsTarget(pendingTarget, 'sub-1', 'real-session-9')
    expect(resolveRestoredChatsSurface({
      remembered: promoted,
      canRestoreSession: id => id === 'real-session-9',
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'switch-session', sessionId: 'real-session-9' })

    expect(resolveRestoredChatsSurface({
      remembered: pendingTarget,
      canRestoreSession: () => true,
      resolvePendingSubmission: () => ({ status: 'missing' }),
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'restore-draft', draft: sampleDraft })

    // Recycled empty shell converts to draft instead of jumping to an unrelated older session.
    const recycled = recycleRememberedChatsSessionToDraft(
      { kind: 'session', sessionId: 'empty-shell', wasArchived: false },
      'empty-shell',
      sampleDraft,
    )
    expect(resolveRestoredChatsSurface({
      remembered: recycled,
      canRestoreSession: () => false,
      fallbackSessionId: 'newest-chat',
    })).toEqual({ action: 'restore-draft', draft: sampleDraft })

    // Empty workspace with no remembered state enters default new chat.
    expect(resolveRestoredChatsSurface({
      remembered: null,
      canRestoreSession: () => false,
      fallbackSessionId: null,
    })).toEqual({ action: 'new-chat-default' })
  })

  test('production chat.ts closures restore the exact pre-Bot session, draft, and scroll position', async () => {
    const switchedTo: string[] = []
    const enteredDrafts: Array<{ workdir?: string | null; workspaceId?: string | null } | undefined> = []
    let scrollTop = 360
    let settingsActive = false
    let scrollHandler: (() => void) | null = null
    const sidebarAttrs = new Map<string, string>([['data-rail-section', 'chats']])
    const bodyAttrs = new Map<string, string>([['data-rail-section', 'chats']])

    const context: Record<string, any> = {
      activePrimaryRailSection: 'chats' as PrimaryRailSection,
      lastChatsSurfaceTarget: null as RememberedChatsTarget | null,
      lastChatsSidebarScrollTop: 0,
      chatsSidebarRevealDepth: 0,
      chatsSidebarScrollRestoringDepth: 0,
      sidebarScrollHideTimer: 0,
      pendingBotHomeNavigation: false,
      pendingBotHomeSessionId: null as string | null,
      activeBotGroupRoomId: null as string | null,
      switchingTargetSessionId: null as string | null,
      currentNonChatView: null as string | null,
      sidebarCollapsed: false,
      pendingNewChatWorkdir: null as string | null,
      pendingNewChatProjectRoot: null as string | null,
      pendingNewChatWorkspaceId: null as string | null,
      pendingNewChatCustomSectionId: null as string | null,
      activeProjectWorkdir: '/workspace/beta' as string | null,
      welcomeWorkMode: 'off' as 'orchestrate' | 'ultra' | 'off',
      visiblePendingSubmissionId: null as string | null,
      pendingComposerSubmissions: new Map<string, any>(),
      sessionDeletePending: new Set<string>(),
      sessions: [
        { id: 'chat-newest', title: 'Newest task', workdir: '/workspace/alpha', updatedAt: 500, archived: false },
        { id: 'chat-selected', title: 'Selected task', workdir: '/workspace/beta', updatedAt: 200, archived: false },
        { id: 'home-bot-1', title: 'Default Bot', workdir: '/tmp/bots/default', threadSource: 'bot', updatedAt: 900, archived: false },
      ],
      archivedSessions: [] as any[],
      window: {
        currentSessionId: 'chat-selected' as string | null,
        __klausPendingSidebarReveal: null,
        dispatchEvent: () => true,
        clearTimeout: () => {},
        setTimeout: () => 0,
      },
      document: {
        body: {
          setAttribute: (k: string, v: string) => bodyAttrs.set(k, v),
        },
        getElementById: (id: string) => {
          if (id === 'settings-view') return { classList: { contains: () => settingsActive } }
          if (id === 'sidebar') return { setAttribute: (k: string, v: string) => sidebarAttrs.set(k, v) }
          if (id === 'sidebar-top-title') return { setAttribute() {}, textContent: '' }
          if (id === 'sidebar-secondary') {
            return {
              querySelector: () => ({
                scrollIntoView: () => { scrollTop = 480 },
              }),
            }
          }
          if (id === 'sidebar-scroll') {
            return {
              dataset: {},
              clientHeight: 520,
              classList: { add() {}, remove() {} },
              addEventListener: (type: string, fn: () => void) => {
                if (type === 'scroll') scrollHandler = fn
              },
              get scrollTop() { return scrollTop },
              set scrollTop(next: number) { scrollTop = next },
            }
          }
          return null
        },
        querySelector: (sel: string) => (sel === '.sidebar-scroll' ? context.document.getElementById('sidebar-scroll') : null),
        querySelectorAll: () => [],
      },
      CustomEvent: class {
        type: string
        detail: unknown
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type
          this.detail = init?.detail
        }
      },
      RAIL_SECTION_CHANGE_EVENT: 'klaus:rail-section-change',
      SIDEBAR_REVEAL_SESSION_EVENT: 'klaus:sidebar-reveal-session',
      classifySessionModuleOwner,
      resolvePrimaryRailSection,
      railSectionTitleKey,
      resolveRestoredChatsSurface,
      promoteRememberedChatsTarget,
      recycleRememberedChatsSessionToDraft,
      tt: (k: string) => k,
      activeBotGroupScope: () => (context.activeBotGroupRoomId ? `bot-group:${context.activeBotGroupRoomId}` : null),
      findKnownSession: (id: string) =>
        context.sessions.find((s: any) => s.id === id) ?? context.archivedSessions.find((s: any) => s.id === id) ?? null,
      isBotHomeSession: (id: string | null | undefined, s?: any) =>
        id === 'home-bot-1' || s?.threadSource === 'bot' || String(s?.workdir || '').startsWith('/tmp/bots/'),
      isChatOwnedSidebarSession: (s: any) =>
        s.id !== 'home-bot-1' && s?.threadSource !== 'bot' && !String(s?.workdir || '').startsWith('/tmp/bots/'),
      detectChannelPrefix: () => null,
      getFriendsFeatureEnabled: () => false,
      isSidebarFriendSessionVisible: () => false,
      isSidebarSessionWaiting: () => false,
      isSidebarSessionCompleteUnread: (id: string) => id === 'home-bot-1',
      channelSessionUnreadCount: () => 0,
      sharedFriendUnread: () => ({ countOf: () => 0 }),
      parseDeviceIdentity: () => null,
      connectedRemoteHostsForSidebar: () => [],
      regularLocalSessions: () => context.sessions,
      normalizeProjectWorkdir: (v: string | null | undefined) => v || null,
      projectIdentityForWorkdir: (v: string | null | undefined) => v || null,
      getDraftDevice: () => null,
      setDraftDevice: () => {},
      deviceLocationController: null,
      setActiveProjectWorkdir: (dir: string | null) => { context.activeProjectWorkdir = dir },
      updateWorkModeBadges: () => {},
      renderSessionList: () => {},
      refreshWorkdirButton: () => {},
      closeSidebarActivityView: () => {},
      setSidebarCollapsedExplicit: (next: boolean) => { context.sidebarCollapsed = next },
      isPinnedSession: () => false,
      setSidebarSectionCollapsed: () => {},
      sessionProjectKey: (s: any) => s?.workdir ?? null,
      syncBotsRailSection: () => {},
      returnToConversationsView: () => {
        context.currentNonChatView = null
        context.activeBotGroupRoomId = null
      },
      setDraft: () => {},
      composedInputDraft: () => ({ text: '' }),
      sessionWorkdir: (id: string) => context.sessions.find((s: any) => s.id === id)?.workdir ?? null,
      draftProjectWorkdir: () => context.pendingNewChatWorkdir,
      switchSession: async (id: string) => {
        switchedTo.push(id)
        context.window.currentSessionId = id
        api.syncPrimaryRailState()
      },
      enterNewChatState: (opts?: { workdir?: string | null; workspaceId?: string | null }) => {
        enteredDrafts.push(opts)
        context.window.currentSessionId = null
        context.pendingNewChatWorkdir = opts?.workdir ?? null
        context.pendingNewChatWorkspaceId = opts?.workspaceId ?? null
        api.syncPrimaryRailState()
      },
    }

    const api = chatFunctionFixture<{
      effectiveRailSessionId(): string | null
      detectIntrinsicSessionModuleOwner(id: string | null | undefined): string
      detectSessionModuleOwner(id: string | null | undefined): string
      isConnectedOrLocalSidebarSession(id: string): boolean
      currentChatsDraftSnapshot(): RememberedChatsDraftTarget
      captureCurrentChatsSurfaceTarget(): void
      notePromotedPendingChatsSubmission(submissionId: string, sessionId: string): void
      noteDiscardedEmptyChatsSession(sessionId: string, session: any): void
      canRestoreChatsSession(sessionId: string, allowArchived: boolean): boolean
      firstFallbackChatsSessionId(): string | null
      restoreChatsSidebarScrollPosition(): void
      finishChatsSidebarSessionReveal(sessionId: string): void
      scrollSidebarSessionRowIntoView(sessionId: string): void
      jumpToModuleUnreadSession(module: string, sessionId: string): void
      initSidebarScrollbars(): void
      restoreRememberedChatsSurface(remembered: RememberedChatsTarget | null): void
      syncPrimaryRailState(): void
      unreadCandidatesForRailModule(module: string): any[]
      newChatTargetFromCurrentSelection(): { workdir: string | null; workspaceId?: string | null }
    }>([
      'effectiveRailSessionId',
      'detectIntrinsicSessionModuleOwner',
      'detectSessionModuleOwner',
      'isConnectedOrLocalSidebarSession',
      'currentChatsDraftSnapshot',
      'captureCurrentChatsSurfaceTarget',
      'notePromotedPendingChatsSubmission',
      'noteDiscardedEmptyChatsSession',
      'canRestoreChatsSession',
      'firstFallbackChatsSessionId',
      'restoreChatsSidebarScrollPosition',
      'finishChatsSidebarSessionReveal',
      'scrollSidebarSessionRowIntoView',
      'jumpToModuleUnreadSession',
      'initSidebarScrollbars',
      'restoreRememberedChatsSurface',
      'syncPrimaryRailState',
      'unreadCandidatesForRailModule',
      'newChatTargetFromCurrentSelection',
    ], context)

    api.initSidebarScrollbars()

    // 1. Capture active non-top session 'chat-selected' and sidebar scrollTop=360 before switching to Bots.
    api.syncPrimaryRailState()
    expect(context.lastChatsSurfaceTarget).toEqual({
      kind: 'session',
      sessionId: 'chat-selected',
      wasArchived: false,
    })

    // Bot home unread must never leak into 'chats' unread candidates or new-chat workdir inheritance.
    expect(api.unreadCandidatesForRailModule('chats')).toEqual([])

    // Switch to Bot home session (Chromium resets hidden pane scrollTop to 0; Bot also dispatches a newer task).
    api.captureCurrentChatsSurfaceTarget()
    context.pendingBotHomeNavigation = true
    context.pendingBotHomeSessionId = 'home-bot-1'
    api.syncPrimaryRailState()
    scrollTop = 0
    context.window.currentSessionId = 'home-bot-1'
    context.pendingBotHomeNavigation = false
    context.pendingBotHomeSessionId = null
    context.sessions.unshift({
      id: 'bot-dispatched-worker',
      title: 'Dispatched worker',
      workdir: '/workspace/alpha',
      initiatedByBotId: 'default',
      updatedAt: 1200,
      archived: false,
    })
    expect(api.newChatTargetFromCurrentSelection()).toEqual({ workdir: null })

    // Switching back to Chats restores 'chat-selected' (NOT 'bot-dispatched-worker' or 'chat-newest') and scrollTop=360.
    api.restoreRememberedChatsSurface(context.lastChatsSurfaceTarget)
    await Promise.resolve()
    expect(switchedTo).toEqual(['chat-selected'])
    expect(context.window.currentSessionId).toBe('chat-selected')
    expect(scrollTop).toBe(360)

    // 2. Switching from a New Chat draft on /workspace/gamma (with welcomeWorkMode='ultra') to Bots and back restores the draft.
    context.window.currentSessionId = null
    context.pendingNewChatWorkdir = '/workspace/gamma'
    context.pendingNewChatProjectRoot = '/workspace/gamma'
    context.welcomeWorkMode = 'ultra'
    scrollTop = 210
    api.syncPrimaryRailState()

    // Simulate entering Bot Group Room (currentSessionId stays null, activeBotGroupRoomId set).
    api.captureCurrentChatsSurfaceTarget()
    context.activeBotGroupRoomId = 'grp-1'
    api.syncPrimaryRailState()
    scrollTop = 0
    context.welcomeWorkMode = 'off'

    switchedTo.length = 0
    api.restoreRememberedChatsSurface(context.lastChatsSurfaceTarget)
    expect(switchedTo).toEqual([])
    expect(enteredDrafts).toEqual([{ workdir: '/workspace/gamma', workspaceId: null }])
    expect(context.window.currentSessionId).toBeNull()
    expect(context.pendingNewChatWorkdir).toBe('/workspace/gamma')
    expect(context.welcomeWorkMode).toBe('ultra')
    expect(scrollTop).toBe(210)

    // 3. Unread reveal jump in Chats clears __klausPendingSidebarReveal and does not poison later Bot -> Chat scroll restoration.
    api.jumpToModuleUnreadSession('chats', 'chat-selected')
    await Promise.resolve()
    expect(context.window.__klausPendingSidebarReveal).toBeNull()
    expect(context.chatsSidebarRevealDepth).toBe(0)
    expect(scrollTop).toBe(480)
    expect(context.lastChatsSidebarScrollTop).toBe(480)

    // Scroll to 315, switch to Bots (pane hidden -> scrollTop clamped to 0), then switch back with an intermediate clamped scroll event.
    scrollTop = 315
    ;(scrollHandler as (() => void) | null)?.()
    expect(context.lastChatsSidebarScrollTop).toBe(315)
    context.pendingBotHomeNavigation = true
    context.pendingBotHomeSessionId = 'home-bot-1'
    api.syncPrimaryRailState()
    scrollTop = 0
    context.window.currentSessionId = 'home-bot-1'
    context.pendingBotHomeNavigation = false
    context.pendingBotHomeSessionId = null

    const origSwitch = context.switchSession
    context.switchSession = async (id: string) => {
      switchedTo.push(id)
      // Simulate Chromium clamping scrollTop before project rows expand during async switchSession.
      scrollTop = 40
      ;(scrollHandler as (() => void) | null)?.()
      await Promise.resolve()
      context.window.currentSessionId = id
      api.syncPrimaryRailState()
    }
    api.restoreRememberedChatsSurface(context.lastChatsSurfaceTarget)
    await Promise.resolve()
    await Promise.resolve()
    expect(context.window.currentSessionId).toBe('chat-selected')
    expect(context.lastChatsSidebarScrollTop).toBe(315)
    expect(scrollTop).toBe(315)
    context.switchSession = origSwitch

    // 4. Opening Settings after toggling welcomeWorkMode still captures the updated Chats draft before visiting Bots.
    context.window.currentSessionId = null
    context.pendingNewChatWorkdir = '/workspace/delta'
    context.pendingNewChatProjectRoot = '/workspace/delta'
    context.welcomeWorkMode = 'off'
    api.syncPrimaryRailState()
    context.welcomeWorkMode = 'orchestrate'
    settingsActive = true
    api.syncPrimaryRailState()
    expect(context.lastChatsSurfaceTarget).toEqual({
      kind: 'draft',
      draft: {
        workdir: '/workspace/delta',
        projectRoot: '/workspace/delta',
        workspaceId: null,
        customSectionId: null,
        hostId: null,
        activeProjectWorkdir: '/workspace/beta',
        welcomeWorkMode: 'orchestrate',
      },
    })
  })
})

