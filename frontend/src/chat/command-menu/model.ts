// Command menu model: the pure logic behind the global search panel.
// Kept DOM-free so it can be unit-tested under `bun test`.
//
// State machine:
//   - mode `root` without chat-search intent (⌘K): unified placeholder; empty
//     query lists a "Recent chats" group (max 7), saved "Workspaces & projects"
//     (max 6), and the "Quick actions" group; typing fuzzy-matches across chats,
//     saved workspaces/projects, and all commands;
//   - mode `root` WITH chat-search intent (header search button): the chat
//     placeholder, a "Chats" group whose empty-query fallback is pinned then
//     recent chats, plus saved "Workspaces & projects" and "Quick actions";
//   - sub-views (`files`, `model`, `thinking`, `theme`): in-panel secondary lists
//     with live filtering and `Escape` returning to `root`.

import type { SessionSearchHighlightSpan, SessionSearchHitRole } from '../../../../contracts/session-search'
import { matchScore, matchFragments, type MatchFragment } from './matcher'

export type CommandMenuMode = 'root' | 'files' | 'model' | 'thinking' | 'theme'

export function isSubViewMode(mode: CommandMenuMode): boolean {
  return mode !== 'root'
}

export interface CommandMenuSession {
  id: string
  title: string
  /** Right-hand description: project / workspace name (e.g. "klaus"). */
  projectLabel: string | null
  pinned: boolean
  updatedAt: number
  /** Optional local workspace id for current-workspace filtering. */
  workspaceId?: string | null
  /** Optional normalized local project root for current-workspace filtering. */
  projectRoot?: string | null
}

export type CommandMenuArchiveScope = 'active' | 'all' | 'archived'
export type CommandMenuWorkspaceScope = 'all' | 'current'
export type CommandMenuDeviceScope = 'all' | 'local'

export interface CommandMenuExtendedScope {
  thinking: boolean
  toolUse: boolean
  subagent: boolean
}

export const DEFAULT_EXTENDED_SCOPE: CommandMenuExtendedScope = {
  thinking: false,
  toolUse: false,
  subagent: false,
}

const DEFAULT_BASE_ROLES: SessionSearchHitRole[] = ['title', 'user', 'assistant', 'tool_result', 'summary']

const INLINE_SCOPE_PREFIX_MAP: Record<string, SessionSearchHitRole> = {
  'in:thinking': 'thinking',
  'in:tool': 'tool_use',
  'in:tool_use': 'tool_use',
  'in:subagent': 'subagent',
}

/**
 * Parse optional inline scope prefixes (`in:thinking`, `in:tool`, `in:subagent`)
 * out of a raw search input without mutating literal query text elsewhere.
 */
export function parseInlineScopeQuery(raw: string): { query: string; roles: SessionSearchHitRole[] } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  const roles: SessionSearchHitRole[] = []
  const kept: string[] = []
  for (const token of tokens) {
    const mapped = INLINE_SCOPE_PREFIX_MAP[token.toLowerCase()]
    if (mapped) {
      if (!roles.includes(mapped)) roles.push(mapped)
    } else {
      kept.push(token)
    }
  }
  return { query: kept.join(' '), roles }
}

/**
 * Combine toggle-pill extended scope and inline `in:*` prefixes into the RPC `roles` array.
 * Returns `undefined` when only the default base roles are active (lets engine use its default).
 */
export function buildSearchRoles(
  extended: CommandMenuExtendedScope,
  inlineRoles: readonly SessionSearchHitRole[] = [],
): SessionSearchHitRole[] | undefined {
  if (inlineRoles.length > 0) {
    return [...inlineRoles]
  }
  if (!extended.thinking && !extended.toolUse && !extended.subagent) {
    return undefined
  }
  const roles: SessionSearchHitRole[] = [...DEFAULT_BASE_ROLES]
  if (extended.thinking) roles.push('thinking')
  if (extended.toolUse) roles.push('tool_use')
  if (extended.subagent) roles.push('subagent')
  return roles
}

export interface CommandMenuScopeContext {
  workspaceId?: string
  projectRoot?: string
  label: string
}

export interface CommandMenuContentHit {
  sessionId: string
  title: string
  projectLabel: string | null
  archived: boolean
  role: SessionSearchHitRole
  snippet: string
  highlightSpans?: SessionSearchHighlightSpan[]
  matches: number
  turnId?: string
  messageUuid?: string
  matchedAt?: number
  subagentId?: string
  subagentTitle?: string
  deviceId?: string
  deviceName?: string
  searchQuery?: string
  updatedAt: number
  rawSession: Record<string, unknown>
}

export interface SnippetPart {
  text: string
  hit: boolean
}

export interface CommandMenuLocation {
  /** Stable key: `ws:<id>` for multi-root workspaces, normalized path for projects. */
  key: string
  kind: 'workspace' | 'project'
  /** Workspace ID for workspaces, normalized folder path for single-directory projects. */
  id: string
  name: string
  /** Short human-readable path or root-count summary shown on the right. */
  pathSummary: string
  roots: string[]
  /** Extra search strings (full path, member folder names) matched alongside `name`. */
  keywords?: string[]
}

export interface RawWorkspaceRecord {
  id?: unknown
  name?: unknown
  roots?: unknown
}

export interface RawProjectRecord {
  path?: unknown
  label?: unknown
}

export interface CommandMenuCommand {
  id: string
  title: string
  /** Optional right-hand state summary (e.g. active model or theme). */
  subtitle?: string
  /** Extra search keywords matched alongside the command title. */
  keywords?: string[]
  icon: string
  /** Whether selecting this action enters an in-panel sub-view instead of closing. */
  opensSubView?: boolean
  run(): void
}

export interface CommandMenuOption {
  id: string
  label: string
  description?: string
  keywords?: string[]
  icon?: string
  active?: boolean
  disabled?: boolean
  select(): void
}

export interface FileSearchResult {
  path: string
  name: string
}

/** When a query is long enough to search, and whether to include content results. */
export interface ChatSearchPlan {
  includeContentResults: boolean
  maxResults: number
}

export const ROOT_MIN_QUERY_LENGTH = 2
export const ROOT_CONTENT_QUERY_LENGTH = 3
export const ROOT_MAX_RESULTS = 9
export const CHATS_MAX_RESULTS = 9
/** The recent-chats group in plain root mode caps at seven rows. */
export const RECENT_GROUP_LIMIT = 7
/** Default cap for the saved workspaces & projects group when the query is empty. */
export const LOCATIONS_EMPTY_LIMIT = 6
/** Cap for fuzzy-matched workspaces & projects when searching. */
export const LOCATIONS_SEARCH_LIMIT = 8

export function chatSearchPlan(mode: CommandMenuMode, chatSearchIntent: boolean, query: string): ChatSearchPlan | null {
  if (mode !== 'root') return null
  const trimmed = query.trim()
  if (chatSearchIntent) {
    return { includeContentResults: trimmed.length > 0, maxResults: CHATS_MAX_RESULTS }
  }
  return trimmed.length < ROOT_MIN_QUERY_LENGTH
    ? null
    : { includeContentResults: trimmed.length >= ROOT_CONTENT_QUERY_LENGTH, maxResults: ROOT_MAX_RESULTS }
}

/**
 * Whether cross-session message body search should run for the current query
 * and filter state. Supports immediate body search when chat-search intent or
 * explicit archive/workspace filters are active, and permits 2-character
 * non-ASCII queries (e.g. CJK terms) in plain root mode.
 */
export function shouldRunContentSearch(
  mode: CommandMenuMode,
  chatSearchIntent: boolean,
  query: string,
  archiveScope: CommandMenuArchiveScope = 'active',
  workspaceScope: CommandMenuWorkspaceScope = 'all',
): boolean {
  if (mode !== 'root') return false
  const trimmed = query.trim()
  if (trimmed.length === 0) return false
  if (chatSearchIntent || archiveScope !== 'active' || workspaceScope !== 'all') return true
  if (trimmed.length >= ROOT_CONTENT_QUERY_LENGTH) return true
  return trimmed.length >= ROOT_MIN_QUERY_LENGTH && /[^\x00-\x7f]/.test(trimmed)
}

/**
 * Split a plain-text snippet into literal ASCII-case-insensitive match spans
 * for safe React rendering (never parses HTML or regex syntax).
 */
export function splitLiteralHighlight(text: string, query: string): SnippetPart[] {
  if (!text) return []
  const needle = query.trim()
  if (!needle) return [{ text, hit: false }]
  const lowerText = text.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  if (!lowerNeedle) return [{ text, hit: false }]
  const parts: SnippetPart[] = []
  let cursor = 0
  while (cursor < text.length) {
    const idx = lowerText.indexOf(lowerNeedle, cursor)
    if (idx === -1) {
      parts.push({ text: text.slice(cursor), hit: false })
      break
    }
    if (idx > cursor) parts.push({ text: text.slice(cursor, idx), hit: false })
    parts.push({ text: text.slice(idx, idx + needle.length), hit: true })
    cursor = idx + needle.length
  }
  return parts
}

/**
 * Split a snippet using pre-computed UTF-16 `highlightSpans` from the engine,
 * falling back to literal substring matching when spans are omitted or invalid.
 */
export function splitHighlightSpans(
  text: string,
  spans: readonly SessionSearchHighlightSpan[] | undefined,
  fallbackQuery: string,
): SnippetPart[] {
  if (!text) return []
  if (!spans || spans.length === 0) return splitLiteralHighlight(text, fallbackQuery)
  const sorted = [...spans]
    .filter(span => Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start)
    .map(span => ({
      start: Math.max(0, Math.min(text.length, Math.floor(span.start))),
      end: Math.max(0, Math.min(text.length, Math.floor(span.end))),
    }))
    .filter(span => span.end > span.start)
    .sort((a, b) => a.start - b.start)
  if (sorted.length === 0) return splitLiteralHighlight(text, fallbackQuery)
  const parts: SnippetPart[] = []
  let cursor = 0
  for (const span of sorted) {
    const start = Math.max(cursor, span.start)
    if (span.end <= start) continue
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false })
    parts.push({ text: text.slice(start, span.end), hit: true })
    cursor = span.end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return parts
}

/** Filter in-memory active sessions by the optional current workspace/project scope. */
export function filterSessionsByScope(
  sessions: readonly CommandMenuSession[],
  workspaceScope: CommandMenuWorkspaceScope,
  currentScope: CommandMenuScopeContext | null,
): CommandMenuSession[] {
  if (workspaceScope !== 'current' || !currentScope) return [...sessions]
  if (currentScope.workspaceId) {
    return sessions.filter(session => session.workspaceId === currentScope.workspaceId)
  }
  if (currentScope.projectRoot) {
    const target = pathCompareKey(currentScope.projectRoot)
    return sessions.filter(session => {
      if (!session.projectRoot) return false
      const key = pathCompareKey(session.projectRoot)
      return key === target || key.startsWith(`${target}/`) || key.startsWith(`${target}\\`)
    })
  }
  return [...sessions]
}

/** The reserved "import" query that suppresses command matching. */
export function isImportQuery(query: string, importActive: boolean): boolean {
  return importActive && query.trim().toLowerCase() === 'import'
}

/** Best fuzzy score across a row's searchable values; 0 = no match. */
export function rowSearchScore(values: string[], query: string): number {
  const trimmed = query.trim()
  if (trimmed.length === 0) return 1
  let best = matchScore(values[0] ?? '', trimmed)
  for (const extra of values.slice(1)) best = Math.max(best, matchScore(extra, trimmed))
  return best
}

function normalizePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('ssh://')) {
    const rest = trimmed.slice('ssh://'.length)
    const slash = rest.indexOf('/')
    if (slash < 0) return trimmed
    return `ssh://${rest.slice(0, slash)}${rest.slice(slash).replace(/\/+$/, '') || '/'}`
  }
  if (/^[a-zA-Z]:[/\\]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    const cleaned = trimmed.replace(/[\\/]+$/, '')
    return /^[a-zA-Z]:$/.test(cleaned) ? `${cleaned}\\` : cleaned
  }
  return trimmed.replace(/\/+$/, '') || '/'
}

function pathCompareKey(path: string): string {
  const normalized = normalizePath(path)
  return /^[a-zA-Z]:[/\\]/.test(normalized) || normalized.startsWith('\\\\')
    ? normalized.toLowerCase()
    : normalized
}

export function basenameOfPath(path: string): string {
  const normalized = normalizePath(path)
  if (!normalized || normalized === '/') return normalized
  const parts = normalized.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? normalized
}

export function shortenDisplayPath(path: string): string {
  const normalized = normalizePath(path)
  if (!normalized) return ''
  // Shorten macOS / Linux home directory prefixes (`/Users/<name>` or `/home/<name>`) to `~`.
  const shortened = normalized.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
  if (shortened.length <= 44) return shortened
  const segments = shortened.split('/').filter(Boolean)
  if (segments.length >= 3) {
    const prefix = shortened.startsWith('~') ? '~' : ''
    return `${prefix ? `${prefix}/…/` : '…/'}${segments.slice(-2).join('/')}`
  }
  return `…${shortened.slice(-42)}`
}

/**
 * Normalize and deduplicate saved local workspaces (multi-root workspace sets)
 * and saved local single-directory projects for the command menu.
 */
export function buildCommandMenuLocations(
  workspaces: readonly RawWorkspaceRecord[],
  projects: readonly RawProjectRecord[],
  labels?: Record<string, string>,
): CommandMenuLocation[] {
  const result: CommandMenuLocation[] = []
  const seenKeys = new Set<string>()
  const workspaceMemberKeys = new Set<string>()

  for (const raw of workspaces) {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : ''
    if (!id) continue
    const key = `ws:${id}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const rawRoots = Array.isArray(raw?.roots) ? raw.roots : []
    const roots = [...new Set(rawRoots
      .filter((item): item is string => typeof item === 'string')
      .map(normalizePath)
      .filter(Boolean))]
    for (const root of roots) workspaceMemberKeys.add(pathCompareKey(root))
    const rawName = typeof raw?.name === 'string' ? raw.name.trim() : ''
    const name = rawName || (roots[0] ? basenameOfPath(roots[0]) : id)
    const primary = roots[0] ? shortenDisplayPath(roots[0]) : ''
    const pathSummary = roots.length > 1
      ? (primary ? `${primary} +${roots.length - 1}` : `${roots.length}`)
      : primary
    const keywords = [
      ...roots,
      ...roots.map(basenameOfPath),
      'workspace',
    ]
    result.push({
      key,
      kind: 'workspace',
      id,
      name,
      pathSummary,
      roots,
      keywords,
    })
  }

  for (const raw of projects) {
    const rawPath = typeof raw?.path === 'string' ? raw.path : ''
    const path = normalizePath(rawPath)
    if (!path) continue
    const compare = pathCompareKey(path)
    if (seenKeys.has(compare)) continue
    const explicitLabel = (typeof raw?.label === 'string' ? raw.label.trim() : '')
      || (labels && typeof labels[path] === 'string' ? labels[path]!.trim() : '')
    // Avoid duplicating bare workspace member folders unless explicitly labeled.
    if (workspaceMemberKeys.has(compare) && !explicitLabel) continue
    seenKeys.add(compare)
    const name = explicitLabel || basenameOfPath(path) || path
    const pathSummary = shortenDisplayPath(path)
    result.push({
      key: path,
      kind: 'project',
      id: path,
      name,
      pathSummary,
      roots: [path],
      keywords: [path, basenameOfPath(path), 'project'],
    })
  }

  return result
}

export interface RankedSession {
  session: CommandMenuSession
  score: number
  fragments: MatchFragment[] | null
}

/**
 * Chat results for the current query. An empty query falls back to
 * pinned-then-recent ordering; a query ranks by fuzzy title score and
 * breaks ties by recency, capped at the search plan's maxResults.
 */
export function rankSessions(sessions: CommandMenuSession[], query: string, limit: number): RankedSession[] {
  const trimmed = query.trim()
  if (trimmed.length === 0) {
    const pinned = sessions.filter(s => s.pinned).sort((a, b) => b.updatedAt - a.updatedAt)
    const rest = sessions.filter(s => !s.pinned).sort((a, b) => b.updatedAt - a.updatedAt)
    return [...pinned, ...rest].slice(0, limit).map(session => ({ session, score: 0, fragments: null }))
  }
  const ranked: RankedSession[] = []
  for (const session of sessions) {
    const score = matchScore(session.title, trimmed)
    if (score > 0) ranked.push({ session, score, fragments: matchFragments(session.title, trimmed) })
  }
  ranked.sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt)
  return ranked.slice(0, limit)
}

export interface RankedLocation {
  location: CommandMenuLocation
  score: number
  fragments: MatchFragment[] | null
}

/**
 * Rank saved workspaces and projects for the current query.
 * Empty query preserves saved sidebar/registry order up to `limit`.
 */
export function rankLocations(locations: readonly CommandMenuLocation[], query: string, limit: number): RankedLocation[] {
  const trimmed = query.trim()
  if (trimmed.length === 0) {
    return locations.slice(0, limit).map(location => ({ location, score: 0, fragments: null }))
  }
  const ranked: RankedLocation[] = []
  for (const location of locations) {
    const nameScore = matchScore(location.name, trimmed)
    const extraScore = rowSearchScore([location.pathSummary, ...(location.keywords ?? [])], trimmed)
    // Prefer direct name hits over path-only hits.
    const score = nameScore > 0 ? nameScore + 1000 : extraScore
    if (score > 0) {
      ranked.push({
        location,
        score,
        fragments: nameScore > 0 ? matchFragments(location.name, trimmed) : null,
      })
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.location.name.localeCompare(b.location.name))
  return ranked.slice(0, limit)
}

/** Pinned group first, then recents, for the empty-query chat list. */
export function splitSessionGroups(results: RankedSession[]): { pinned: RankedSession[]; recent: RankedSession[] } {
  return {
    pinned: results.filter(r => r.session.pinned),
    recent: results.filter(r => !r.session.pinned),
  }
}

export function filterCommands(commands: CommandMenuCommand[], query: string): CommandMenuCommand[] {
  const trimmed = query.trim()
  if (trimmed.length === 0) return commands
  return commands
    .map(command => ({
      command,
      score: rowSearchScore([command.title, command.subtitle ?? '', ...(command.keywords ?? [])], trimmed),
    }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(entry => entry.command)
}

export function filterOptions(options: readonly CommandMenuOption[], query: string): CommandMenuOption[] {
  const trimmed = query.trim()
  if (trimmed.length === 0) return [...options]
  return options
    .map(option => ({
      option,
      score: rowSearchScore([option.label, option.description ?? '', ...(option.keywords ?? [])], trimmed),
    }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(entry => entry.option)
}

/** Quick actions shown under the "Quick actions" heading on an empty query. */
export const QUICK_ACTION_IDS = [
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
]

/** A flat, keyboard-navigable row list: section headers are not rows. */
export type CommandMenuRow =
  | { kind: 'session'; session: CommandMenuSession; fragments: MatchFragment[] | null }
  | { kind: 'contentHit'; hit: CommandMenuContentHit }
  | { kind: 'location'; location: CommandMenuLocation; fragments: MatchFragment[] | null }
  | { kind: 'command'; command: CommandMenuCommand }
  | { kind: 'option'; option: CommandMenuOption }
  | { kind: 'file'; file: FileSearchResult }

export interface CommandMenuSection {
  key: string
  label: string | null
  loading?: boolean
  rows: CommandMenuRow[]
}

export function flattenRows(sections: CommandMenuSection[]): CommandMenuRow[] {
  return sections.flatMap(section => section.rows)
}
