// Global command menu: the panel behind the header search button and ⌘K.
//
// State machine:
//   - root without chat-search intent: unified placeholder; empty query lists
//     "Recent chats" (max 7 rows), saved "Workspaces & projects" (max 6 rows),
//     and "Quick actions"; typing fuzzy-matches across all three groups;
//   - root WITH chat-search intent (the titlebar search button): chat
//     placeholder, a "Chats" group whose empty-query fallback is pinned then
//     recent chats, plus saved "Workspaces & projects" and "Quick actions";
//   - sub-views (`files`, `model`, `thinking`, `theme`): secondary lists inside
//     the same dialog with live filtering and `Escape` returning to `root`.
// Fuzzy matching and ranking come from ./matcher, never a plain substring filter.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  SessionSearchCancelResponse,
  SessionSearchIndexStatus,
  SessionSearchRemoteFailure,
  SessionSearchRequest,
  SessionSearchResponse,
} from '../../../../contracts/session-search'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import { useCommandMenuExtText, type CommandMenuExtKey } from '../../i18n/command-menu-ext-messages'
import type { MainModelPaletteSnapshot } from '../composer/model-select'
import { WorkspaceFileSearchSession } from '../composer/workspace-file-search-session'
import { matchFragments } from './matcher'
import {
  DEFAULT_EXTENDED_SCOPE,
  LOCATIONS_EMPTY_LIMIT,
  LOCATIONS_SEARCH_LIMIT,
  QUICK_ACTION_IDS,
  RECENT_GROUP_LIMIT,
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
  shouldRunContentSearch,
  splitHighlightSpans,
  splitSessionGroups,
  type CommandMenuArchiveScope,
  type CommandMenuCommand,
  type CommandMenuContentHit,
  type CommandMenuDeviceScope,
  type CommandMenuExtendedScope,
  type CommandMenuLocation,
  type CommandMenuMode,
  type CommandMenuOption,
  type CommandMenuRow,
  type CommandMenuScopeContext,
  type CommandMenuSection,
  type CommandMenuSession,
  type CommandMenuWorkspaceScope,
  type FileSearchResult,
} from './model'
import {
  buildQuickActionCommands,
  currentThemeChoice,
  readModelPaletteOptions,
  readModelPaletteSnapshot,
  readThemePaletteOptions,
  readThinkingPaletteOptions,
  type ThemeChoice,
} from './providers'
import styles from './command-menu.module.css'

export interface CommandMenuDeps {
  sessions(): CommandMenuSession[]
  locations?(): CommandMenuLocation[]
  currentScope?(): CommandMenuScopeContext | null
  projectLabelForSession?(session: Record<string, unknown>): string | null
  searchSessions?(request: SessionSearchRequest): Promise<SessionSearchResponse>
  searchIndexStatus?(): Promise<SessionSearchIndexStatus>
  cancelSearch?(operationId: string): Promise<SessionSearchCancelResponse>
  hasRemoteDevices?(): boolean
  switchSession(id: string): void
  openSearchHit?(hit: CommandMenuContentHit): void
  openLocation?(location: CommandMenuLocation): void
  newChat(): void
  openFolder(): void
  openFile(path: string): void
  modelSnapshot?(): MainModelPaletteSnapshot | null
  selectModel?(value: string): void
  selectThinkingLevel?(level: string): void
  themeChoice?(): ThemeChoice
  selectTheme?(choice: ThemeChoice): void
  keybindingActions?(): Record<string, (() => void) | undefined> | undefined
  searchDebounceMs?: number
}

interface Props {
  open: boolean
  mode: CommandMenuMode
  chatSearchIntent: boolean
  query: string
  highlighted: number | null
  deps: CommandMenuDeps
  initialArchiveScope?: CommandMenuArchiveScope
  initialWorkspaceScope?: CommandMenuWorkspaceScope
  onQueryChange(query: string): void
  onModeChange(mode: CommandMenuMode): void
  onHighlightedChange(index: number | null): void
  onRowsChange?(rows: CommandMenuRow[]): void
  onClose(): void
}

function HighlightedTitle({ title, query }: { title: string; query: string }) {
  const fragments = useMemo(() => matchFragments(title, query), [title, query])
  if (!fragments || query.trim().length === 0) return <>{title}</>
  const parts: { text: string; hit: boolean }[] = []
  let cursor = 0
  for (const fragment of fragments) {
    if (fragment.startOffset > cursor) parts.push({ text: title.slice(cursor, fragment.startOffset), hit: false })
    parts.push({ text: title.slice(fragment.startOffset, fragment.endOffset), hit: true })
    cursor = fragment.endOffset
  }
  if (cursor < title.length) parts.push({ text: title.slice(cursor), hit: false })
  return (
    <>
      {parts.map((part, index) => part.hit
        ? <span key={index} className={styles['cm-hit']}>{part.text}</span>
        : <span key={index}>{part.text}</span>)}
    </>
  )
}

function HighlightedSnippet({
  snippet,
  spans,
  query,
}: {
  snippet: string
  spans?: CommandMenuContentHit['highlightSpans']
  query: string
}) {
  const parts = useMemo(() => splitHighlightSpans(snippet, spans, query), [snippet, spans, query])
  return (
    <>
      {parts.map((part, index) => part.hit
        ? <mark key={index} className={styles['cm-snippet-hit']}>{part.text}</mark>
        : <span key={index}>{part.text}</span>)}
    </>
  )
}

function roleLabelKey(role: CommandMenuContentHit['role']): CommandMenuExtKey {
  if (role === 'title') return 'cm_role_title'
  if (role === 'user') return 'cm_role_user'
  if (role === 'tool_result' || role === 'tool') return 'cm_role_tool'
  if (role === 'summary') return 'cm_role_summary'
  if (role === 'thinking') return 'cm_role_thinking'
  if (role === 'tool_use') return 'cm_role_tool_use'
  if (role === 'subagent') return 'cm_role_subagent'
  return 'cm_role_assistant'
}

function remoteFailureReasonKey(reason: SessionSearchRemoteFailure['reason']): CommandMenuExtKey {
  if (reason === 'offline') return 'cm_remote_reason_offline'
  if (reason === 'timeout') return 'cm_remote_reason_timeout'
  if (reason === 'unsupported') return 'cm_remote_reason_unsupported'
  return 'cm_remote_reason_error'
}

export function CommandMenu({
  open, mode, chatSearchIntent, query, highlighted, deps,
  initialArchiveScope = 'active', initialWorkspaceScope = 'all',
  onQueryChange, onModeChange, onHighlightedChange, onRowsChange, onClose,
}: Props) {
  const t = useT()
  const te = useCommandMenuExtText()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [fileResults, setFileResults] = useState<FileSearchResult[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const fileSessionRef = useRef<WorkspaceFileSearchSession | null>(null)

  const [archiveScope, setArchiveScope] = useState<CommandMenuArchiveScope>(initialArchiveScope)
  const [workspaceScope, setWorkspaceScope] = useState<CommandMenuWorkspaceScope>(initialWorkspaceScope)
  const [extendedScope, setExtendedScope] = useState<CommandMenuExtendedScope>(DEFAULT_EXTENDED_SCOPE)
  const [deviceScope, setDeviceScope] = useState<CommandMenuDeviceScope>('all')
  const [contentHits, setContentHits] = useState<CommandMenuContentHit[]>([])
  const [contentLoading, setContentLoading] = useState(false)
  const [contentLoadingMore, setContentLoadingMore] = useState(false)
  const [contentError, setContentError] = useState<string | null>(null)
  const [contentHasMore, setContentHasMore] = useState(false)
  const [contentNextCursor, setContentNextCursor] = useState<string | null>(null)
  const [contentComplete, setContentComplete] = useState(true)
  const [remoteFailures, setRemoteFailures] = useState<SessionSearchRemoteFailure[]>([])
  const [remoteBannerExpanded, setRemoteBannerExpanded] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const [indexStatus, setIndexStatus] = useState<SessionSearchIndexStatus | null>(null)
  const [indexPollTrigger, setIndexPollTrigger] = useState(0)
  const searchSeqRef = useRef(0)
  const activeOpIdRef = useRef<string | null>(null)

  const cancelActiveSearch = useCallback(() => {
    const opId = activeOpIdRef.current
    activeOpIdRef.current = null
    if (opId) {
      void deps.cancelSearch?.(opId).catch(() => {})
    }
  }, [deps])

  // Reset filter pills cleanly each time the panel reopens.
  useEffect(() => {
    if (!open) {
      searchSeqRef.current += 1
      cancelActiveSearch()
      setContentHits(prev => (prev.length === 0 ? prev : []))
      setContentLoading(false)
      setContentLoadingMore(false)
      setContentError(null)
      setContentHasMore(false)
      setContentNextCursor(null)
      setContentComplete(true)
      setRemoteFailures(prev => (prev.length === 0 ? prev : []))
      setRemoteBannerExpanded(false)
      setArchiveScope(initialArchiveScope)
      setWorkspaceScope(initialWorkspaceScope)
      setExtendedScope(DEFAULT_EXTENDED_SCOPE)
      setDeviceScope('all')
    }
  }, [open, initialArchiveScope, initialWorkspaceScope, cancelActiveSearch])

  const sessions = useMemo(() => (open ? deps.sessions() : []), [open, deps, query])
  const locations = useMemo(() => (open ? (deps.locations?.() ?? []) : []), [open, deps, query])
  const currentScope = useMemo(
    () => (open ? (deps.currentScope?.() ?? null) : null),
    [open, deps],
  )
  const effectiveWorkspaceScope: CommandMenuWorkspaceScope = currentScope ? workspaceScope : 'all'
  const scopedSessions = useMemo(
    () => filterSessionsByScope(sessions, effectiveWorkspaceScope, currentScope),
    [sessions, effectiveWorkspaceScope, currentScope],
  )
  const modelSnapshot = useMemo(
    () => (open ? (deps.modelSnapshot ? deps.modelSnapshot() : readModelPaletteSnapshot()) : null),
    [open, deps, mode, query],
  )
  const themeChoice = useMemo<ThemeChoice>(
    () => (open ? (deps.themeChoice ? deps.themeChoice() : currentThemeChoice()) : 'system'),
    [open, deps, mode, query],
  )

  const parsedInput = useMemo(() => parseInlineScopeQuery(query), [query])
  const effectiveQuery = parsedInput.query
  const effectiveRoles = useMemo(
    () => buildSearchRoles(extendedScope, parsedInput.roles),
    [extendedScope, parsedInput.roles],
  )
  const hasRemoteDevices = useMemo(() => {
    if (!open) return false
    if (typeof deps.hasRemoteDevices === 'function') return deps.hasRemoteDevices()
    const cached = typeof window !== 'undefined' ? (window as any).klaus?.remoteDesktop?.cachedDevices?.() : null
    return Array.isArray(cached?.hosts) && cached.hosts.length > 0
  }, [open, deps])
  const trimmed = effectiveQuery
  const plan = chatSearchPlan(mode, chatSearchIntent, effectiveQuery)
  const contentSearchActive = shouldRunContentSearch(mode, chatSearchIntent, effectiveQuery, archiveScope, effectiveWorkspaceScope)
  const showFilterBar = open && mode === 'root' && (
    chatSearchIntent
    || query.trim().length > 0
    || archiveScope !== 'active'
    || effectiveWorkspaceScope !== 'all'
    || extendedScope.thinking
    || extendedScope.toolUse
    || extendedScope.subagent
  )

  const ranked = useMemo(
    () => archiveScope === 'archived'
      ? []
      : rankSessions(scopedSessions, mode === 'root' ? query : '', plan?.maxResults ?? scopedSessions.length),
    [archiveScope, scopedSessions, query, mode, plan?.maxResults],
  )

  const rankedLocations = useMemo(() => {
    if (mode !== 'root') return []
    const limit = trimmed.length > 0 ? LOCATIONS_SEARCH_LIMIT : LOCATIONS_EMPTY_LIMIT
    return rankLocations(locations, query, limit)
  }, [locations, mode, query, trimmed])

  const enterSubView = useCallback((nextMode: CommandMenuMode) => {
    onModeChange(nextMode)
    onQueryChange('')
  }, [onModeChange, onQueryChange])

  const returnToRoot = useCallback(() => {
    onModeChange('root')
    onQueryChange('')
  }, [onModeChange, onQueryChange])

  const commands = useMemo<CommandMenuCommand[]>(() => {
    if (mode !== 'root') return []
    const canSwitchTheme = Boolean(deps.selectTheme || (typeof window !== 'undefined' && typeof (window as any).setAppearanceThemeChoice === 'function'))
    const all = buildQuickActionCommands({
      newChat: () => deps.newChat(),
      openFolder: () => deps.openFolder(),
      enterMode: enterSubView,
      modelSnapshot,
      themeChoice,
      keybindingActions: deps.keybindingActions?.(),
      canSwitchTheme,
    })
    if (isImportQuery(query, false)) return []
    return filterCommands(all, trimmed.length > 0 ? query : '')
  }, [mode, query, trimmed, deps, enterSubView, modelSnapshot, themeChoice])

  const quickActions = useMemo(
    () => commands.filter(command => QUICK_ACTION_IDS.includes(command.id)),
    [commands],
  )

  const subViewOptions = useMemo<CommandMenuOption[]>(() => {
    if (!open) return []
    if (mode === 'model') {
      const select = (value: string) => { deps.selectModel?.(value) }
      const raw = deps.modelSnapshot
        ? (modelSnapshot && !modelSnapshot.disabled && !modelSnapshot.loading
          ? modelSnapshot.models.map(item => ({
            id: item.value,
            label: item.label,
            description: !item.available
              ? (item.reason || te('cm_unavailable_tag'))
              : item.active
                ? te('cm_current_tag')
                : item.description,
            keywords: [item.value, item.description ?? ''].filter(Boolean),
            icon: 'sparkle',
            active: item.active,
            disabled: !item.available,
            select: () => { if (item.available) select(item.value) },
          }))
          : [])
        : readModelPaletteOptions(select)
      return filterOptions(raw, query)
    }
    if (mode === 'thinking') {
      const select = (level: string) => { deps.selectThinkingLevel?.(level) }
      const raw = deps.modelSnapshot
        ? (modelSnapshot && !modelSnapshot.disabled && !modelSnapshot.loading
          ? modelSnapshot.thinkingLevels.map(level => ({
            id: level.value,
            label: level.label,
            description: level.active ? te('cm_current_tag') : undefined,
            keywords: [level.value, level.label],
            icon: 'plan',
            active: level.active,
            select: () => select(level.value),
          }))
          : [])
        : readThinkingPaletteOptions(select)
      return filterOptions(raw, query)
    }
    if (mode === 'theme') {
      const select = (choice: ThemeChoice) => { deps.selectTheme?.(choice) }
      const entries: Array<{ id: ThemeChoice; label: string; desc: string; icon: string; keywords: string[] }> = [
        { id: 'system', label: te('cm_theme_system'), desc: te('cm_theme_system_desc'), icon: 'chat-theme-choice-2', keywords: ['system', 'auto', 'theme', '系统', '自动'] },
        { id: 'light', label: te('cm_theme_light'), desc: te('cm_theme_light_desc'), icon: 'chat-theme-choice-3', keywords: ['light', 'day', 'theme', '浅色', '明亮'] },
        { id: 'dark', label: te('cm_theme_dark'), desc: te('cm_theme_dark_desc'), icon: 'chat-theme-choice', keywords: ['dark', 'night', 'theme', '深色', '暗色'] },
      ]
      const raw: CommandMenuOption[] = deps.themeChoice
        ? entries.map(entry => ({
          id: entry.id,
          label: entry.label,
          description: themeChoice === entry.id ? te('cm_current_tag') : entry.desc,
          keywords: entry.keywords,
          icon: entry.icon,
          active: themeChoice === entry.id,
          select: () => select(entry.id),
        }))
        : readThemePaletteOptions(select)
      return filterOptions(raw, query)
    }
    return []
  }, [open, mode, query, deps, modelSnapshot, themeChoice, te])

  // Files mode: drive a persistent workspace search session, exactly like the
  // composer @-menu's file group. The tree is walked once when files mode is
  // entered; each keystroke only re-ranks that snapshot.
  useEffect(() => {
    if (!open || mode !== 'files') {
      const previous = fileSessionRef.current
      fileSessionRef.current = null
      setFileResults([])
      setFilesLoading(false)
      if (previous) void previous.close()
      return
    }
    if (fileSessionRef.current) return
    const engine = (window as any).klaus?.engine
    if (!engine) return
    const sessionId = (window as any).currentSessionId ?? null
    const session = new WorkspaceFileSearchSession(engine, sessionId)
    fileSessionRef.current = session
    return () => {
      if (fileSessionRef.current === session) fileSessionRef.current = null
      void session.close()
    }
  }, [open, mode])

  useEffect(() => {
    const session = fileSessionRef.current
    if (!open || mode !== 'files' || !session || trimmed.length === 0) { setFileResults([]); setFilesLoading(false); return }
    let cancelled = false
    setFilesLoading(true)
    session.search(trimmed, 40)
      .then((hits) => {
        if (cancelled) return
        setFileResults(hits.map((hit) => ({ path: String(hit.rel ?? ''), name: String(hit.name ?? hit.rel ?? '') })))
      })
      .catch(() => { if (!cancelled) setFileResults([]) })
      .finally(() => { if (!cancelled) setFilesLoading(false) })
    return () => { cancelled = true }
  }, [open, mode, trimmed])

  // Cross-session full-text message search with debounce, cancellation, and monotonic anti-race sequence.
  const tRef = useRef(t)
  tRef.current = t
  const teRef = useRef(te)
  teRef.current = te
  useEffect(() => {
    const seq = ++searchSeqRef.current
    cancelActiveSearch()
    if (!open || !contentSearchActive || typeof deps.searchSessions !== 'function') {
      setContentHits(prev => (prev.length === 0 ? prev : []))
      setContentLoading(false)
      setContentLoadingMore(false)
      setContentError(null)
      setContentHasMore(false)
      setContentNextCursor(null)
      setContentComplete(true)
      setRemoteFailures(prev => (prev.length === 0 ? prev : []))
      return
    }
    setContentLoading(true)
    setContentLoadingMore(false)
    setContentError(null)
    setContentNextCursor(null)
    setContentComplete(true)
    const delayMs = deps.searchDebounceMs ?? 200
    const timer = window.setTimeout(() => {
      if (seq !== searchSeqRef.current) return
      const opId = `cm-${Date.now().toString(36)}-${seq}`
      activeOpIdRef.current = opId
      const req: SessionSearchRequest = {
        query: trimmed,
        limit: 20,
        archiveScope,
        operationId: opId,
        includeRemote: deviceScope === 'all' && effectiveWorkspaceScope === 'all',
        ...(effectiveRoles ? { roles: effectiveRoles } : {}),
        ...(effectiveWorkspaceScope === 'current' && currentScope?.workspaceId ? { workspaceId: currentScope.workspaceId } : {}),
        ...(effectiveWorkspaceScope === 'current' && !currentScope?.workspaceId && currentScope?.projectRoot ? { projectRoot: currentScope.projectRoot } : {}),
      }
      void deps.searchSessions!(req)
        .then((res) => {
          if (seq !== searchSeqRef.current) return
          if (activeOpIdRef.current === opId) activeOpIdRef.current = null
          if (res.cancelled) {
            setContentLoading(false)
            return
          }
          const mapped: CommandMenuContentHit[] = (res.items ?? []).map((item) => {
            const raw = (item.session ?? {}) as Record<string, unknown>
            const id = typeof raw.id === 'string' ? raw.id : ''
            const rawTitle = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : tRef.current('new_chat')
            const projectLabel = deps.projectLabelForSession
              ? deps.projectLabelForSession(raw)
              : (typeof raw.projectLabel === 'string' ? raw.projectLabel : null)
            const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : (typeof raw.createdAt === 'number' ? raw.createdAt : 0)
            return {
              sessionId: id,
              title: rawTitle,
              projectLabel,
              archived: item.isArchived === true || raw.archived === true,
              role: item.role,
              snippet: item.snippet,
              ...(item.highlightSpans?.length ? { highlightSpans: item.highlightSpans } : {}),
              matches: item.matches,
              ...(item.turnId ? { turnId: item.turnId } : {}),
              ...(item.messageUuid ? { messageUuid: item.messageUuid } : {}),
              ...(item.matchedAt !== undefined ? { matchedAt: item.matchedAt } : {}),
              ...(item.subagentId ? { subagentId: item.subagentId } : {}),
              ...(item.subagentTitle ? { subagentTitle: item.subagentTitle } : {}),
              ...(item.deviceId ? { deviceId: item.deviceId } : {}),
              ...(item.deviceName ? { deviceName: item.deviceName } : {}),
              searchQuery: trimmed,
              updatedAt,
              rawSession: raw,
            }
          }).filter(hit => Boolean(hit.sessionId))
          setContentHits(mapped)
          setContentHasMore(res.hasMore === true)
          setContentNextCursor(typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null)
          setContentComplete(res.complete !== false)
          setRemoteFailures(Array.isArray(res.remoteFailures) ? res.remoteFailures : [])
          if (res.indexState === 'building' || res.indexState === 'degraded') {
            setIndexPollTrigger(n => n + 1)
          }
          setContentError(null)
          setContentLoading(false)
        })
        .catch((err: unknown) => {
          if (seq !== searchSeqRef.current) return
          if (activeOpIdRef.current === opId) activeOpIdRef.current = null
          setContentHits(prev => (prev.length === 0 ? prev : []))
          setContentHasMore(false)
          setContentNextCursor(null)
          setContentComplete(true)
          setRemoteFailures([])
          setContentError(err instanceof Error && err.message ? err.message : teRef.current('cm_search_error'))
          setContentLoading(false)
        })
    }, delayMs)
    return () => {
      window.clearTimeout(timer)
      if (seq === searchSeqRef.current) cancelActiveSearch()
    }
  }, [open, contentSearchActive, trimmed, archiveScope, effectiveWorkspaceScope, currentScope, effectiveRoles, deviceScope, retryNonce, deps, cancelActiveSearch])

  const sections = useMemo<CommandMenuSection[]>(() => {
    const out: CommandMenuSection[] = []
    if (mode === 'files') {
      out.push({ key: 'files', label: null, loading: filesLoading, rows: fileResults.map(file => ({ kind: 'file', file })) })
      return out
    }
    if (mode === 'model' || mode === 'thinking' || mode === 'theme') {
      if (subViewOptions.length > 0) {
        out.push({
          key: mode,
          label: null,
          rows: subViewOptions.map(option => ({ kind: 'option' as const, option })),
        })
      }
      return out
    }
    // Chats group: title matches / pinned-recent fallback (hidden when strictly filtering archived-only).
    if (plan !== null && archiveScope !== 'archived') {
      const groups = splitSessionGroups(ranked)
      const chatRows: CommandMenuRow[] = [
        ...groups.pinned.map(r => ({ kind: 'session' as const, session: r.session, fragments: r.fragments })),
        ...groups.recent.map(r => ({ kind: 'session' as const, session: r.session, fragments: r.fragments })),
      ]
      if (chatRows.length > 0 || trimmed.length === 0) {
        out.push({ key: 'chats', label: t('command_menu_chats_group'), rows: chatRows })
      }
    } else if (trimmed.length === 0 && !chatSearchIntent && archiveScope !== 'archived') {
      // Plain root, empty query: recent chats capped at seven.
      const recent = rankSessions(scopedSessions.filter(session => !session.pinned), '', RECENT_GROUP_LIMIT)
      if (recent.length > 0) {
        out.push({
          key: 'recent',
          label: t('command_menu_recent_group'),
          rows: recent.map(r => ({ kind: 'session' as const, session: r.session, fragments: null })),
        })
      }
    }
    // Cross-session message body matches.
    if (contentSearchActive && (contentHits.length > 0 || contentLoading || contentError)) {
      out.push({
        key: 'contentHits',
        label: te('cm_group_message_matches'),
        loading: contentLoading || undefined,
        rows: contentHits.map(hit => ({ kind: 'contentHit' as const, hit })),
      })
    }
    // Saved workspaces & projects group: searchable in both unified and chat-search modes.
    if (rankedLocations.length > 0 && archiveScope !== 'archived') {
      out.push({
        key: 'locations',
        label: te('cm_group_locations'),
        rows: rankedLocations.map(r => ({ kind: 'location' as const, location: r.location, fragments: r.fragments })),
      })
    }
    // Quick actions: always listed in active/all scope, filtered by the query like every other group.
    if (quickActions.length > 0 && archiveScope !== 'archived') {
      out.push({
        key: 'suggested',
        label: t('command_menu_suggested_group'),
        rows: quickActions.map(command => ({ kind: 'command' as const, command })),
      })
    }
    return out
  }, [mode, trimmed, chatSearchIntent, archiveScope, ranked, rankedLocations, scopedSessions, quickActions, subViewOptions, plan, contentSearchActive, contentHits, contentLoading, contentError, fileResults, filesLoading, t, te])

  const rows = useMemo(() => flattenRows(sections), [sections])

  useEffect(() => { onRowsChange?.(rows) }, [rows, onRowsChange])

  useEffect(() => {
    onHighlightedChange(rows.length > 0 ? Math.min(highlighted ?? 0, rows.length - 1) : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length, open, mode, chatSearchIntent])

  useEffect(() => {
    if (open) requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select() })
  }, [open, mode, chatSearchIntent])

  useEffect(() => {
    if (highlighted == null || !listRef.current) return
    listRef.current.querySelector<HTMLElement>(`[data-cm-row="${highlighted}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [highlighted, rows])

  const selectRow = useCallback((row: CommandMenuRow) => {
    if (row.kind === 'session') {
      onClose()
      deps.switchSession(row.session.id)
      return
    }
    if (row.kind === 'contentHit') {
      onClose()
      if (deps.openSearchHit) deps.openSearchHit(row.hit)
      else deps.switchSession(row.hit.sessionId)
      return
    }
    if (row.kind === 'location') {
      onClose()
      deps.openLocation?.(row.location)
      return
    }
    if (row.kind === 'command') {
      if (row.command.opensSubView || row.command.id === 'searchFiles') {
        row.command.run()
      } else {
        onClose()
        row.command.run()
      }
      return
    }
    if (row.kind === 'option') {
      if (row.option.disabled) return
      onClose()
      row.option.select()
      return
    }
    onClose()
    deps.openFile(row.file.path)
  }, [deps, onClose])

  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    // While an input method composition is active, Enter, Escape and arrows belong to the IME.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (isSubViewMode(mode)) returnToRoot()
      else onClose()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (rows.length === 0) return
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const current = highlighted ?? -1
      onHighlightedChange((current + delta + rows.length) % rows.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const row = highlighted != null ? rows[highlighted] : null
      if (row) selectRow(row)
    }
  }, [mode, rows, highlighted, returnToRoot, onClose, onHighlightedChange, selectRow])

  useEffect(() => {
    if (!open || mode !== 'root') {
      setIndexStatus(null)
      return
    }
    const readStatus = deps.searchIndexStatus
      ?? (typeof window !== 'undefined' && typeof (window as any).klaus?.sessions?.searchIndexStatus === 'function'
        ? () => (window as any).klaus.sessions.searchIndexStatus() as Promise<SessionSearchIndexStatus>
        : null)
    if (!readStatus) return
    let cancelled = false
    let timer: number | null = null
    const poll = () => {
      void readStatus().then((status) => {
        if (cancelled || !status) return
        setIndexStatus(status)
        if (status.state === 'building') {
          timer = window.setTimeout(poll, 1200)
        }
      }).catch(() => {})
    }
    poll()
    return () => {
      cancelled = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [open, mode, deps.searchIndexStatus, indexPollTrigger])

  if (!open) return null

  const subViewHeaderTitle = mode === 'files'
    ? t('command_menu_search_files')
    : mode === 'model'
      ? te('cm_group_models')
      : mode === 'thinking'
        ? te('cm_group_thinking')
        : mode === 'theme'
          ? te('cm_group_theme')
          : null

  const placeholder = mode === 'files'
    ? t('command_menu_file_placeholder')
    : mode === 'model'
      ? te('cm_placeholder_model')
      : mode === 'thinking'
        ? te('cm_placeholder_thinking')
        : mode === 'theme'
          ? te('cm_placeholder_theme')
          : chatSearchIntent
            ? t('command_menu_chat_placeholder')
            : t('command_menu_unified_placeholder')

  const showEmpty = rows.length === 0 && !filesLoading && !contentLoading && !contentError
  const emptyText = mode === 'model'
    ? (trimmed ? t('command_menu_no_results') : te('cm_empty_models'))
    : mode === 'thinking'
      ? (trimmed ? t('command_menu_no_results') : te('cm_empty_thinking'))
      : mode === 'root' && archiveScope === 'archived' && trimmed.length === 0
        ? te('cm_search_min_hint')
        : mode === 'root' && sessions.length === 0 && locations.length === 0 && quickActions.length === 0
          ? t('command_menu_no_chats')
          : t('command_menu_no_results')

  const selectArchiveScope = (next: CommandMenuArchiveScope) => {
    setArchiveScope(next)
    onHighlightedChange(0)
    inputRef.current?.focus()
  }

  const toggleWorkspaceScope = (next: CommandMenuWorkspaceScope) => {
    setWorkspaceScope(next)
    onHighlightedChange(0)
    inputRef.current?.focus()
  }

  return createPortal(
    <div className={styles['cm-overlay']} onPointerDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={styles['cm-dialog']}
        role="dialog"
        aria-modal="true"
        aria-label={t('command_menu_title')}
        data-cm-mode={mode}
        onKeyDown={onKeyDown}
      >
        {subViewHeaderTitle ? (
          <div className={styles['cm-subview-bar']}>
            <button
              type="button"
              className={styles['cm-subview-back']}
              aria-label={te('cm_back_aria')}
              onClick={returnToRoot}
            >
              <Icon name="back" size={14} />
            </button>
            <span className={styles['cm-subview-title']}>{subViewHeaderTitle}</span>
            <span className={styles['cm-subview-hint']}>{te('cm_esc_back_hint')}</span>
          </div>
        ) : null}
        <input
          ref={inputRef}
          className={styles['cm-input']}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-menu-list"
          aria-autocomplete="list"
          placeholder={placeholder}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={event => { onQueryChange(event.target.value); onHighlightedChange(0) }}
        />
        {showFilterBar ? (
          <div className={styles['cm-filter-bar']} data-cm-filter-bar="1">
            <div className={styles['cm-filter-group']} role="group" aria-label={te('cm_filter_archive_aria')}>
              {(['active', 'all', 'archived'] as const).map(scope => (
                <button
                  key={scope}
                  type="button"
                  data-cm-archive-scope={scope}
                  className={`${styles['cm-filter-pill']}${archiveScope === scope ? ` ${styles['cm-filter-pill-active']}` : ''}`}
                  aria-pressed={archiveScope === scope}
                  onClick={() => selectArchiveScope(scope)}
                >
                  <span className={styles['cm-filter-pill-label']}>
                    {scope === 'active' ? te('cm_filter_active') : scope === 'all' ? te('cm_filter_all') : te('cm_filter_archived')}
                  </span>
                </button>
              ))}
            </div>
            {currentScope ? (
              <div className={styles['cm-filter-group']} role="group" aria-label={te('cm_filter_workspace_aria')}>
                <button
                  type="button"
                  data-cm-workspace-scope="all"
                  className={`${styles['cm-filter-pill']}${effectiveWorkspaceScope === 'all' ? ` ${styles['cm-filter-pill-active']}` : ''}`}
                  aria-pressed={effectiveWorkspaceScope === 'all'}
                  onClick={() => toggleWorkspaceScope('all')}
                >
                  <span className={styles['cm-filter-pill-label']}>{te('cm_filter_all_workspaces')}</span>
                </button>
                <button
                  type="button"
                  data-cm-workspace-scope="current"
                  className={`${styles['cm-filter-pill']}${effectiveWorkspaceScope === 'current' ? ` ${styles['cm-filter-pill-active']}` : ''}`}
                  aria-pressed={effectiveWorkspaceScope === 'current'}
                  onClick={() => toggleWorkspaceScope('current')}
                >
                  <Icon name={currentScope.workspaceId ? 'project-sb-workspace' : 'folder'} size={12} />
                  <span className={styles['cm-filter-pill-label']}>
                    {te('cm_filter_current_workspace', { name: currentScope.label })}
                  </span>
                </button>
              </div>
            ) : null}
            {hasRemoteDevices || remoteFailures.length > 0 ? (
              <div className={styles['cm-filter-group']} role="group" aria-label={te('cm_filter_device_aria')}>
                <button
                  type="button"
                  data-cm-device-scope="all"
                  className={`${styles['cm-filter-pill']}${deviceScope === 'all' ? ` ${styles['cm-filter-pill-active']}` : ''}`}
                  aria-pressed={deviceScope === 'all'}
                  onClick={() => { setDeviceScope('all'); onHighlightedChange(0); inputRef.current?.focus() }}
                >
                  <span className={styles['cm-filter-pill-label']}>{te('cm_filter_device_all')}</span>
                </button>
                <button
                  type="button"
                  data-cm-device-scope="local"
                  className={`${styles['cm-filter-pill']}${deviceScope === 'local' ? ` ${styles['cm-filter-pill-active']}` : ''}`}
                  aria-pressed={deviceScope === 'local'}
                  onClick={() => { setDeviceScope('local'); onHighlightedChange(0); inputRef.current?.focus() }}
                >
                  <span className={styles['cm-filter-pill-label']}>{te('cm_filter_device_local')}</span>
                </button>
              </div>
            ) : null}
            <div className={styles['cm-filter-group']} role="group" aria-label={te('cm_filter_scope_aria')}>
              {([
                ['thinking', 'cm_scope_thinking'],
                ['toolUse', 'cm_scope_tool_use'],
                ['subagent', 'cm_scope_subagent'],
              ] as const).map(([key, labelKey]) => {
                const pressed = extendedScope[key]
                return (
                  <button
                    key={key}
                    type="button"
                    data-cm-ext-scope={key}
                    className={`${styles['cm-filter-pill']}${pressed ? ` ${styles['cm-filter-pill-active']}` : ''}`}
                    aria-pressed={pressed}
                    onClick={() => {
                      setExtendedScope(prev => ({ ...prev, [key]: !prev[key] }))
                      onHighlightedChange(0)
                      inputRef.current?.focus()
                    }}
                  >
                    <span className={styles['cm-filter-pill-label']}>{te(labelKey)}</span>
                  </button>
                )
              })}
            </div>
            {indexStatus && (indexStatus.state === 'building' || indexStatus.state === 'degraded') ? (
              <span
                className={styles['cm-index-status']}
                data-cm-index-state={indexStatus.state}
                role="status"
                aria-live="polite"
              >
                {indexStatus.state === 'building' ? (
                  <>
                    <span className={styles['cm-spinner']} aria-hidden="true" />
                    <span>
                      {te('cm_search_index_building', {
                        indexed: indexStatus.indexedSessions,
                        total: Math.max(indexStatus.totalSessions, indexStatus.indexedSessions),
                      })}
                    </span>
                  </>
                ) : (
                  <span>{te('cm_search_index_degraded')}</span>
                )}
              </span>
            ) : null}
          </div>
        ) : null}
        {showFilterBar && remoteFailures.length > 0 ? (
          <div className={styles['cm-remote-banner']} data-cm-remote-banner="1" role="status" aria-live="polite">
            <button
              type="button"
              className={styles['cm-remote-banner-toggle']}
              aria-expanded={remoteBannerExpanded}
              onClick={() => setRemoteBannerExpanded(v => !v)}
            >
              <span>{te('cm_remote_degraded_summary', { count: remoteFailures.length })}</span>
              <Icon name={remoteBannerExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
            </button>
            {remoteBannerExpanded ? (
              <div className={styles['cm-remote-banner-list']}>
                {remoteFailures.map(failure => (
                  <span key={`${failure.hostId}:${failure.reason}`} className={styles['cm-remote-banner-chip']}>
                    <span>{failure.deviceName || failure.hostId}</span>
                    <span>·</span>
                    <span>{te(remoteFailureReasonKey(failure.reason))}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div ref={listRef} id="command-menu-list" className={styles['cm-list']} role="listbox">
          {sections.map(section => (
            <section key={section.key} className={styles['cm-section']} data-cm-section={section.key}>
              {section.label !== null && (
                <div className={styles['cm-section-label']}>
                  <span>{section.label}</span>
                  {section.loading ? <span className={styles['cm-spinner']} aria-hidden="true" /> : null}
                </div>
              )}
              {section.key === 'contentHits' && contentError ? (
                <div className={`${styles['cm-status-row']} ${styles['cm-status-error']}`} role="alert" data-cm-search-error="1">
                  <span>{te('cm_search_error')}</span>
                  <button
                    type="button"
                    className={styles['cm-retry-btn']}
                    onClick={() => setRetryNonce(n => n + 1)}
                  >
                    {te('cm_search_retry')}
                  </button>
                </div>
              ) : null}
              {section.key === 'contentHits' && contentLoading && section.rows.length === 0 ? (
                <div className={styles['cm-status-row']} data-cm-search-loading="1">
                  <span>{te('cm_searching_messages')}</span>
                </div>
              ) : null}
              {section.rows.map(row => {
                const index = rows.indexOf(row)
                const active = index === highlighted
                const rowClass = `${styles['cm-row']}${active ? ` ${styles['cm-row-active']}` : ''}`
                if (row.kind === 'session') {
                  return (
                    <button
                      key={`s-${row.session.id}`}
                      type="button"
                      data-cm-row={index}
                      className={rowClass}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.session.title} query={mode === 'root' ? query : ''} />
                      </span>
                      {row.session.projectLabel ? <span className={styles['cm-row-desc']}>{row.session.projectLabel}</span> : null}
                    </button>
                  )
                }
                if (row.kind === 'contentHit') {
                  const hit = row.hit
                  return (
                    <button
                      key={`m-${hit.sessionId}:${hit.subagentId ?? ''}:${hit.messageUuid ?? ''}:${hit.turnId ?? ''}:${index}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-content-hit={hit.sessionId}
                      data-cm-archived={hit.archived ? '1' : '0'}
                      data-cm-device={hit.deviceId ?? 'local'}
                      data-cm-subagent={hit.subagentId ?? ''}
                      className={`${rowClass} ${styles['cm-content-row']}`}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-content-header']}>
                        <span className={styles['cm-content-title']}>
                          <HighlightedTitle title={hit.title} query={mode === 'root' ? trimmed : ''} />
                        </span>
                        <span className={styles['cm-content-meta']}>
                          {hit.deviceName ? (
                            <span className={styles['cm-device-badge']} data-cm-device-badge="1">{hit.deviceName}</span>
                          ) : null}
                          <span className={styles['cm-role-badge']}>{te(roleLabelKey(hit.role))}</span>
                          {hit.subagentTitle ? (
                            <span className={styles['cm-subagent-badge']}>{hit.subagentTitle}</span>
                          ) : null}
                          {hit.matches > 1 ? (
                            <span className={styles['cm-count-badge']}>{te('cm_matches_count', { count: hit.matches })}</span>
                          ) : null}
                          {hit.archived ? (
                            <span className={styles['cm-archived-badge']}>{te('cm_badge_archived')}</span>
                          ) : null}
                          {hit.projectLabel ? (
                            <span className={styles['cm-content-project']}>{hit.projectLabel}</span>
                          ) : null}
                        </span>
                      </span>
                      <span className={styles['cm-content-snippet']} data-cm-snippet="1">
                        <HighlightedSnippet snippet={hit.snippet} spans={hit.highlightSpans} query={trimmed} />
                      </span>
                    </button>
                  )
                }
                if (row.kind === 'location') {
                  const isWorkspace = row.location.kind === 'workspace'
                  const badge = isWorkspace ? te('cm_badge_workspace') : te('cm_badge_project')
                  const rootDetail = isWorkspace && row.location.roots.length > 0
                    ? te(row.location.roots.length === 1 ? 'cm_workspace_folders_one' : 'cm_workspace_folders_many', { count: row.location.roots.length })
                    : ''
                  const desc = isWorkspace
                    ? (row.location.pathSummary ? `${rootDetail} · ${row.location.pathSummary}` : rootDetail)
                    : row.location.pathSummary
                  return (
                    <button
                      key={`l-${row.location.key}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-location-kind={row.location.kind}
                      className={rowClass}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-row-icon']}>
                        <Icon name={isWorkspace ? 'project-sb-workspace' : 'folder'} size={16} />
                      </span>
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.location.name} query={query} />
                      </span>
                      <span className={`${styles['cm-kind-badge']}${isWorkspace ? ` ${styles['cm-kind-badge-workspace']}` : ''}`}>
                        {badge}
                      </span>
                      {desc ? <span className={styles['cm-row-desc']}>{desc}</span> : null}
                    </button>
                  )
                }
                if (row.kind === 'command') {
                  return (
                    <button
                      key={`c-${row.command.id}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-command={row.command.id}
                      className={rowClass}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-row-icon']}><Icon name={row.command.icon} size={16} /></span>
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.command.title} query={query} />
                      </span>
                      {row.command.subtitle ? <span className={styles['cm-row-desc']}>{row.command.subtitle}</span> : null}
                      {row.command.opensSubView ? (
                        <span className={styles['cm-row-chevron']} aria-hidden="true">
                          <Icon name="chevron-right" size={14} />
                        </span>
                      ) : null}
                    </button>
                  )
                }
                if (row.kind === 'option') {
                  const optionClass = `${rowClass}${row.option.disabled ? ` ${styles['cm-row-disabled']}` : ''}`
                  return (
                    <button
                      key={`o-${row.option.id}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-option={row.option.id}
                      className={optionClass}
                      role="option"
                      aria-selected={active}
                      aria-disabled={row.option.disabled || undefined}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      {row.option.icon ? (
                        <span className={styles['cm-row-icon']}><Icon name={row.option.icon} size={16} /></span>
                      ) : null}
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.option.label} query={query} />
                      </span>
                      {row.option.description ? <span className={styles['cm-row-desc']}>{row.option.description}</span> : null}
                      {row.option.active ? (
                        <span className={styles['cm-row-check']} aria-hidden="true">
                          <Icon name="check" size={14} />
                        </span>
                      ) : null}
                    </button>
                  )
                }
                return (
                  <button
                    key={`f-${row.file.path}`}
                    type="button"
                    data-cm-row={index}
                    className={rowClass}
                    role="option"
                    aria-selected={active}
                    onPointerMove={() => onHighlightedChange(index)}
                    onClick={() => selectRow(row)}
                  >
                    <span className={styles['cm-row-icon']}><Icon name="workspace-file" size={16} /></span>
                    <span className={styles['cm-row-title']}>
                      <HighlightedTitle title={row.file.name} query={query} />
                    </span>
                    <span className={styles['cm-row-desc']}>{row.file.path}</span>
                  </button>
                )
              })}
              {section.key === 'contentHits' && (!contentComplete || contentHasMore) && section.rows.length > 0 ? (
                <div className={styles['cm-more-hint']} data-cm-has-more="1">
                  <span>
                    {!contentComplete
                      ? te('cm_search_budget_partial')
                      : te('cm_search_has_more', { count: section.rows.length })}
                  </span>
                  {contentNextCursor && typeof deps.searchSessions === 'function' ? (
                    <button
                      type="button"
                      className={styles['cm-load-more-btn']}
                      disabled={contentLoadingMore}
                      onClick={() => {
                        const seq = searchSeqRef.current
                        const cursor = contentNextCursor
                        if (!cursor || contentLoadingMore) return
                        setContentLoadingMore(true)
                        const opId = `cm-more-${Date.now().toString(36)}-${seq}`
                        activeOpIdRef.current = opId
                        void deps.searchSessions!({
                          query: trimmed,
                          limit: 20,
                          cursor,
                          archiveScope,
                          operationId: opId,
                          includeRemote: false,
                          ...(effectiveRoles ? { roles: effectiveRoles } : {}),
                          ...(effectiveWorkspaceScope === 'current' && currentScope?.workspaceId ? { workspaceId: currentScope.workspaceId } : {}),
                          ...(effectiveWorkspaceScope === 'current' && !currentScope?.workspaceId && currentScope?.projectRoot ? { projectRoot: currentScope.projectRoot } : {}),
                        })
                          .then((res) => {
                            if (seq !== searchSeqRef.current) return
                            if (activeOpIdRef.current === opId) activeOpIdRef.current = null
                            if (!res.cancelled) {
                              const nextMapped: CommandMenuContentHit[] = (res.items ?? []).map((item) => {
                                const raw = (item.session ?? {}) as Record<string, unknown>
                                const id = typeof raw.id === 'string' ? raw.id : ''
                                const rawTitle = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : tRef.current('new_chat')
                                const projectLabel = deps.projectLabelForSession
                                  ? deps.projectLabelForSession(raw)
                                  : (typeof raw.projectLabel === 'string' ? raw.projectLabel : null)
                                const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : (typeof raw.createdAt === 'number' ? raw.createdAt : 0)
                                return {
                                  sessionId: id,
                                  title: rawTitle,
                                  projectLabel,
                                  archived: item.isArchived === true || raw.archived === true,
                                  role: item.role,
                                  snippet: item.snippet,
                                  ...(item.highlightSpans?.length ? { highlightSpans: item.highlightSpans } : {}),
                                  matches: item.matches,
                                  ...(item.turnId ? { turnId: item.turnId } : {}),
                                  ...(item.messageUuid ? { messageUuid: item.messageUuid } : {}),
                                  ...(item.matchedAt !== undefined ? { matchedAt: item.matchedAt } : {}),
                                  ...(item.subagentId ? { subagentId: item.subagentId } : {}),
                                  ...(item.subagentTitle ? { subagentTitle: item.subagentTitle } : {}),
                                  ...(item.deviceId ? { deviceId: item.deviceId } : {}),
                                  ...(item.deviceName ? { deviceName: item.deviceName } : {}),
                                  searchQuery: trimmed,
                                  updatedAt,
                                  rawSession: raw,
                                }
                              }).filter(hit => Boolean(hit.sessionId))
                              setContentHits(prev => {
                                const seen = new Set(prev.map(h => `${h.sessionId}:${h.messageUuid ?? ''}:${h.turnId ?? ''}`))
                                return [...prev, ...nextMapped.filter(h => !seen.has(`${h.sessionId}:${h.messageUuid ?? ''}:${h.turnId ?? ''}`))]
                              })
                              setContentHasMore(res.hasMore === true)
                              setContentNextCursor(typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null)
                              setContentComplete(res.complete !== false)
                            }
                            setContentLoadingMore(false)
                          })
                          .catch(() => {
                            if (seq === searchSeqRef.current) setContentLoadingMore(false)
                          })
                      }}
                    >
                      {te('cm_search_load_more')}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </section>
          ))}
          {showEmpty && (
            <div className={styles['cm-empty']}>{emptyText}</div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
