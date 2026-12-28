// Command menu pure-logic tests: the search plan, ranking and
// keyboard-navigation rules live in model.ts / matcher.ts so they can be
// pinned without a DOM.
import { describe, expect, test } from 'bun:test'
import { matchFragments, matchScore } from './matcher'
import {
  CHATS_MAX_RESULTS,
  DEFAULT_EXTENDED_SCOPE,
  QUICK_ACTION_IDS,
  RECENT_GROUP_LIMIT,
  buildCommandMenuLocations,
  buildSearchRoles,
  chatSearchPlan,
  filterCommands,
  filterOptions,
  filterSessionsByScope,
  flattenRows,
  isImportQuery,
  isSubViewMode,
  parseInlineScopeQuery,
  rankLocations,
  rankSessions,
  rowSearchScore,
  shortenDisplayPath,
  shouldRunContentSearch,
  splitHighlightSpans,
  splitLiteralHighlight,
  splitSessionGroups,
  type CommandMenuCommand,
  type CommandMenuOption,
  type CommandMenuSection,
  type CommandMenuSession,
} from './model'
import { buildQuickActionCommands } from './providers'

const session = (id: string, title: string, extra: Partial<CommandMenuSession> = {}): CommandMenuSession => ({
  id, title, projectLabel: null, pinned: false, updatedAt: Number(id), ...extra,
})

describe('chatSearchPlan', () => {
  test('root mode needs two characters before searching', () => {
    expect(chatSearchPlan('root', false, '')).toBeNull()
    expect(chatSearchPlan('root', false, 'a')).toBeNull()
    expect(chatSearchPlan('root', false, 'ab')).toEqual({ includeContentResults: false, maxResults: 9 })
    expect(chatSearchPlan('root', false, 'abc')).toEqual({ includeContentResults: true, maxResults: 9 })
  })
  test('chat-search intent searches from the first character', () => {
    expect(chatSearchPlan('root', true, '')).toEqual({ includeContentResults: false, maxResults: CHATS_MAX_RESULTS })
    expect(chatSearchPlan('root', true, 'a')).toEqual({ includeContentResults: true, maxResults: CHATS_MAX_RESULTS })
  })
  test('files mode never plans a chat search', () => {
    expect(chatSearchPlan('files', false, 'anything')).toBeNull()
  })
})

describe('fuzzy matcher', () => {
  test('scores substring and camel-hump matches above zero', () => {
    expect(matchScore('修复 Google 和 GitHub 登录', 'google')).toBeGreaterThan(0)
    expect(matchScore('FixFooBar', 'ffb')).toBeGreaterThan(0)
    expect(matchScore('command menu', 'cm')).toBeGreaterThan(0)
  })
  test('rejects non-matching queries', () => {
    expect(matchScore('修复 Google 和 GitHub 登录', 'zzz')).toBe(0)
    expect(matchScore('abc', 'abcd')).toBe(0)
    expect(matchScore('anything', '')).toBe(0)
  })
  test('fragments cover the matched characters for highlighting', () => {
    const fragments = matchFragments('FixFooBar', 'fb')
    expect(fragments).not.toBeNull()
    const covered = fragments!.map(f => 'FixFooBar'.slice(f.startOffset, f.endOffset)).join('')
    expect(covered.toLowerCase()).toBe('fb')
  })
  test('rowSearchScore takes the best value and treats empty query as match', () => {
    expect(rowSearchScore(['New chat', 'new chat'], '')).toBe(1)
    expect(rowSearchScore(['Open folder', 'open folder'], 'folder')).toBeGreaterThan(0)
    expect(rowSearchScore(['Open folder'], 'zzz')).toBe(0)
  })
})

describe('session ranking', () => {
  const sessions = [
    session('3', '排查本地未推送代码', { pinned: true, updatedAt: 3 }),
    session('1', '修复 Google 和 GitHub 登录', { updatedAt: 9 }),
    session('2', '全面对齐 Electron 客户端工具', { updatedAt: 5 }),
  ]
  test('empty query lists pinned first then recency', () => {
    const ranked = rankSessions(sessions, '', 9)
    expect(ranked.map(r => r.session.id)).toEqual(['3', '1', '2'])
    expect(ranked.every(r => r.fragments === null)).toBe(true)
  })
  test('a query ranks by fuzzy score and drops misses', () => {
    const ranked = rankSessions(sessions, 'google', 9)
    expect(ranked.map(r => r.session.id)).toEqual(['1'])
    expect(ranked[0].fragments).not.toBeNull()
  })
  test('respects the result cap', () => {
    const many = Array.from({ length: 20 }, (_, i) => session(String(i), `chat ${i}`))
    expect(rankSessions(many, '', 9).length).toBe(9)
  })
  test('splitSessionGroups separates pinned from recent', () => {
    const groups = splitSessionGroups(rankSessions(sessions, '', 9))
    expect(groups.pinned.map(r => r.session.id)).toEqual(['3'])
    expect(groups.recent.map(r => r.session.id)).toEqual(['1', '2'])
  })
  test('recent group cap is seven', () => {
    expect(RECENT_GROUP_LIMIT).toBe(7)
  })
})

describe('command filtering', () => {
  const commands: CommandMenuCommand[] = [
    { id: 'newChat', title: '新聊天', keywords: ['new chat'], icon: 'edit', run: () => {} },
    { id: 'openFolder', title: '打开文件夹', keywords: ['open folder'], icon: 'folder-open', run: () => {} },
    { id: 'searchFiles', title: '搜索文件', keywords: ['search files'], icon: 'search', run: () => {} },
  ]
  test('empty query keeps every command', () => {
    expect(filterCommands(commands, '').map(c => c.id)).toEqual(['newChat', 'openFolder', 'searchFiles'])
  })
  test('a query keeps only matches, best first', () => {
    expect(filterCommands(commands, 'folder').map(c => c.id)).toEqual(['openFolder'])
    expect(filterCommands(commands, 'zzz')).toEqual([])
  })
  test('the reserved import query is recognized', () => {
    expect(isImportQuery('import', true)).toBe(true)
    expect(isImportQuery('import', false)).toBe(false)
  })
})

describe('saved workspaces & projects locations', () => {
  test('distinguishes multi-root workspaces from single-directory projects and deduplicates cleanly', () => {
    const locations = buildCommandMenuLocations(
      [
        { id: 'ws-main', name: 'Core Platform', roots: ['/Users/alice/workspace/api/', '/Users/alice/workspace/web', '/Users/alice/workspace/api'] },
        { id: 'ws-main', name: 'Duplicate Workspace', roots: ['/Users/alice/workspace/other'] },
      ],
      [
        { path: '/Users/alice/workspace/api/' },
        { path: '/Users/alice/workspace/web', label: 'Web Frontend' },
        { path: '/Users/alice/workspace/mobile/' },
        { path: '/Users/alice/workspace/mobile' },
      ],
      { '/Users/alice/workspace/mobile': 'Mobile App' },
    )

    expect(locations.map(loc => `${loc.kind}:${loc.id}:${loc.name}`)).toEqual([
      'workspace:ws-main:Core Platform',
      'project:/Users/alice/workspace/web:Web Frontend',
      'project:/Users/alice/workspace/mobile:Mobile App',
    ])
    expect(locations[0].roots).toEqual(['/Users/alice/workspace/api', '/Users/alice/workspace/web'])
    expect(locations[0].pathSummary).toBe('~/workspace/api +1')
    expect(locations[2].pathSummary).toBe('~/workspace/mobile')
  })

  test('shortens deep home paths cleanly', () => {
    expect(shortenDisplayPath('/Users/alice/work/engineering/platform/packages/service-gateway')).toBe('~/…/packages/service-gateway')
  })

  test('fuzzy-matches workspace names, project names, and member folder keywords', () => {
    const locations = buildCommandMenuLocations(
      [{ id: 'ws-1', name: 'Payments Suite', roots: ['/Users/alice/src/billing-api', '/Users/alice/src/checkout-ui'] }],
      [{ path: '/Users/alice/src/docs-portal', label: 'Docs Portal' }],
    )

    expect(rankLocations(locations, '', 6).map(r => r.location.id)).toEqual(['ws-1', '/Users/alice/src/docs-portal'])
    expect(rankLocations(locations, 'pay', 6).map(r => r.location.id)).toEqual(['ws-1'])
    expect(rankLocations(locations, 'checkout', 6).map(r => r.location.id)).toEqual(['ws-1'])
    expect(rankLocations(locations, 'docs', 6).map(r => r.location.id)).toEqual(['/Users/alice/src/docs-portal'])
    expect(rankLocations(locations, 'zzz', 6)).toEqual([])
  })
})

describe('sub-views and quick action providers', () => {
  test('all secondary modes disable chat search and report as sub-views', () => {
    expect(isSubViewMode('root')).toBe(false)
    for (const mode of ['files', 'model', 'thinking', 'theme'] as const) {
      expect(isSubViewMode(mode)).toBe(true)
      expect(chatSearchPlan(mode, false, 'hello')).toBeNull()
      expect(chatSearchPlan(mode, true, 'hello')).toBeNull()
    }
  })

  test('filters sub-view options by label, description, and keywords', () => {
    const options: CommandMenuOption[] = [
      { id: 'm1', label: 'Claude Sonnet', description: 'Fast', keywords: ['anthropic'], select: () => {} },
      { id: 'm2', label: 'Gemini Pro', description: 'Reasoning', keywords: ['google'], select: () => {} },
    ]
    expect(filterOptions(options, '').map(o => o.id)).toEqual(['m1', 'm2'])
    expect(filterOptions(options, 'gem').map(o => o.id)).toEqual(['m2'])
    expect(filterOptions(options, 'anthropic').map(o => o.id)).toEqual(['m1'])
    expect(filterOptions(options, 'nope')).toEqual([])
  })

  test('builds quick actions conditionally from active capabilities and marks sub-view entries', () => {
    const entered: string[] = []
    const full = buildQuickActionCommands({
      newChat: () => {},
      openFolder: () => {},
      enterMode: mode => entered.push(mode),
      modelSnapshot: {
        disabled: false,
        loading: false,
        unavailable: false,
        currentModelValue: 'custom:sonnet',
        currentModelLabel: 'Sonnet 4',
        currentThinkingLabel: 'Medium',
        models: [{ value: 'custom:sonnet', label: 'Sonnet 4', active: true, available: true }],
        thinkingLevels: [
          { value: 'low', label: 'Low', active: false },
          { value: 'medium', label: 'Medium', active: true },
        ],
      },
      themeChoice: 'dark',
      canSwitchTheme: true,
      keybindingActions: {
        newProject: () => {},
        toggleSidebar: () => {},
        toggleWorkPanel: () => {},
        settings: () => {},
        keyboardShortcuts: () => {},
        newWindow: () => {},
        reopenClosedWindow: () => {},
      },
    })

    const ids = full.map(c => c.id)
    expect(ids).toEqual([
      'newChat',
      'switchModel',
      'thinkingLevel',
      'newProject',
      'openFolder',
      'searchFiles',
      'appearanceTheme',
      'toggleSidebar',
      'toggleWorkPanel',
      'openSettings',
      'keyboardShortcuts',
      'newWindow',
      'reopenClosedWindow',
    ])
    for (const id of ids) expect(QUICK_ACTION_IDS).toContain(id)
    expect(filterCommands(full, 'new window').map(c => c.id)).toContain('newWindow')
    expect(filterCommands(full, '恢复').map(c => c.id)).toContain('reopenClosedWindow')
    expect(full.find(c => c.id === 'switchModel')?.opensSubView).toBe(true)
    expect(full.find(c => c.id === 'thinkingLevel')?.opensSubView).toBe(true)
    expect(full.find(c => c.id === 'appearanceTheme')?.opensSubView).toBe(true)
    expect(full.find(c => c.id === 'switchModel')?.subtitle).toBe('Sonnet 4')

    full.find(c => c.id === 'switchModel')?.run()
    full.find(c => c.id === 'thinkingLevel')?.run()
    full.find(c => c.id === 'appearanceTheme')?.run()
    expect(entered).toEqual(['model', 'thinking', 'theme'])

    // Gracefully omits model / thinking actions when unavailable or unsupported.
    const minimal = buildQuickActionCommands({
      newChat: () => {},
      openFolder: () => {},
      enterMode: () => {},
      modelSnapshot: {
        disabled: false,
        loading: false,
        unavailable: false,
        currentModelValue: 'custom:fast',
        currentModelLabel: 'Fast',
        currentThinkingLabel: '',
        models: [{ value: 'custom:fast', label: 'Fast', active: true, available: true }],
        thinkingLevels: [],
      },
      themeChoice: 'system',
      canSwitchTheme: false,
      keybindingActions: {},
    })
    expect(minimal.map(c => c.id)).toEqual(['newChat', 'switchModel', 'openFolder', 'searchFiles'])
  })
})

describe('cross-session content search helpers', () => {
  test('shouldRunContentSearch gates plain root, CJK, chat-search intent, and explicit filters', () => {
    expect(shouldRunContentSearch('root', false, '')).toBe(false)
    expect(shouldRunContentSearch('root', false, 'ab')).toBe(false)
    expect(shouldRunContentSearch('root', false, 'abc')).toBe(true)
    expect(shouldRunContentSearch('root', false, '死锁')).toBe(true)
    expect(shouldRunContentSearch('root', true, 'a')).toBe(true)
    expect(shouldRunContentSearch('root', false, 'a', 'archived', 'all')).toBe(true)
    expect(shouldRunContentSearch('root', false, 'a', 'active', 'current')).toBe(true)
    expect(shouldRunContentSearch('files', true, 'anything')).toBe(false)
  })

  test('splitLiteralHighlight matches ASCII case-insensitively and preserves literal metacharacters and HTML safely', () => {
    expect(splitLiteralHighlight('Fixed Token refresh and TOKEN retry', 'token')).toEqual([
      { text: 'Fixed ', hit: false },
      { text: 'Token', hit: true },
      { text: ' refresh and ', hit: false },
      { text: 'TOKEN', hit: true },
      { text: ' retry', hit: false },
    ])
    // Regex metacharacters and HTML tags stay literal plain text.
    const xss = '<script>alert("foo.*")</script>'
    expect(splitLiteralHighlight(xss, 'foo.*')).toEqual([
      { text: '<script>alert("', hit: false },
      { text: 'foo.*', hit: true },
      { text: '")</script>', hit: false },
    ])
  })

  test('splitHighlightSpans slices UTF-16 spans directly and falls back cleanly when omitted', () => {
    const snippet = '🔥 连接池 deadlock 修复'
    // UTF-16 offset of '连接池': surrogate pair (2) + space (1) = 3..6
    expect(splitHighlightSpans(snippet, [{ start: 3, end: 6 }], 'ignored')).toEqual([
      { text: '🔥 ', hit: false },
      { text: '连接池', hit: true },
      { text: ' deadlock 修复', hit: false },
    ])
    expect(splitHighlightSpans(snippet, undefined, 'deadlock')).toEqual([
      { text: '🔥 连接池 ', hit: false },
      { text: 'deadlock', hit: true },
      { text: ' 修复', hit: false },
    ])
  })

  test('filterSessionsByScope isolates workspaceId and projectRoot without matching sibling prefixes', () => {
    const items: CommandMenuSession[] = [
      session('1', 'Alpha ws', { workspaceId: 'ws-a', projectRoot: '/repo/alpha' }),
      session('2', 'Alpha sub', { projectRoot: '/repo/alpha/pkg' }),
      session('3', 'Alpha sibling', { projectRoot: '/repo/alpha-two' }),
      session('4', 'Beta ws', { workspaceId: 'ws-b', projectRoot: '/repo/beta' }),
    ]
    expect(filterSessionsByScope(items, 'all', { workspaceId: 'ws-a', label: 'Alpha' }).map(s => s.id))
      .toEqual(['1', '2', '3', '4'])
    expect(filterSessionsByScope(items, 'current', { workspaceId: 'ws-a', label: 'Alpha' }).map(s => s.id))
      .toEqual(['1'])
    expect(filterSessionsByScope(items, 'current', { projectRoot: '/repo/alpha', label: 'alpha' }).map(s => s.id))
      .toEqual(['1', '2'])
  })

  test('flattenRows includes contentHit rows in keyboard order', () => {
    const sections: CommandMenuSection[] = [
      {
        key: 'contentHits',
        label: 'Message matches',
        rows: [{
          kind: 'contentHit',
          hit: {
            sessionId: 's-1',
            title: 'Session One',
            projectLabel: 'klaus',
            archived: true,
            role: 'assistant',
            snippet: '…matched needle…',
            matches: 2,
            messageUuid: 'u-1',
            updatedAt: 100,
            rawSession: { id: 's-1', archived: true },
          },
        }],
      },
    ]
    expect(flattenRows(sections).map(r => r.kind)).toEqual(['contentHit'])
  })

  test('parseInlineScopeQuery and buildSearchRoles handle inline prefixes and toggle switches cleanly', () => {
    expect(parseInlineScopeQuery('in:thinking deadlock')).toEqual({
      query: 'deadlock',
      roles: ['thinking'],
    })
    expect(parseInlineScopeQuery('IN:TOOL in:subagent connection pool')).toEqual({
      query: 'connection pool',
      roles: ['tool_use', 'subagent'],
    })
    expect(parseInlineScopeQuery('plain query')).toEqual({
      query: 'plain query',
      roles: [],
    })
    expect(buildSearchRoles(DEFAULT_EXTENDED_SCOPE, [])).toBeUndefined()
    expect(buildSearchRoles({ thinking: true, toolUse: false, subagent: true }, [])).toEqual([
      'title', 'user', 'assistant', 'tool_result', 'summary', 'thinking', 'subagent',
    ])
    expect(buildSearchRoles({ thinking: true, toolUse: true, subagent: true }, ['subagent'])).toEqual([
      'subagent',
    ])
  })
})
