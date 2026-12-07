// Pure sidebar organization, top-level section ordering, and expandable-list
// windowing rules.
//
// Three organization modes decide how non-pinned conversations are grouped:
//
//   - `project` (default): local and connected-remote projects/workspaces share
//     one unified, reorderable Projects section above Recent, while projectless
//     conversations from all connected computers merge into Recent.
//   - `connection`: the grouped section switches to Devices/Connections, with
//     one expandable group per computer (`conn:local` plus each connected
//     `conn:host:<hostId>`), ordered by `connectionOrder`. All non-pinned
//     conversations live under their computer group (5 preview rows, +10 per
//     Show more), leaving Recent empty. If no remote computer is currently
//     connected, the effective mode falls back to `project` while keeping the
//     stored preference intact.
//   - `list`: hides grouped folders and merges all non-pinned conversations
//     into one flat chronological or priority-sorted Recent list.
//
// Expandable lists (`Recent` and the `Projects` folder list) share one window
// rule (`windowExpandableList`):
//
//   - Never hide a single remaining item behind a "Show more" control:
//     truncation applies only when at least two items remain outside the window.
//   - An active/forced item lying beyond the window is appended once; if doing
//     so leaves only one hidden item, the remaining item is revealed too.
//   - `Recent` selects `infiniteScroll` when it is the last visible top-level
//     section in the sidebar, and automatically switches to `button` mode
//     (`10` rows + "Show more" / "Show less") whenever another visible section
//     sits below it so lower sections are never pushed out of reach.

import {
  SIDEBAR_ORGANIZE_MODES,
  SIDEBAR_SECTION_KEYS,
  type SidebarOrganizeMode,
  type SidebarSectionKey,
} from '../../../../contracts/sidebar-collapse'
import { arrayMove, parseStoredOrder, reconcileOrder } from './project-order'

export { SIDEBAR_ORGANIZE_MODES, type SidebarOrganizeMode }

/** Preview rows shown in Recent when grouped sections are active. */
export const RECENT_PREVIEW_LIMIT = 10
/** Preview rows shown in Recent when flat `list` mode is active. */
export const LIST_MODE_PREVIEW_LIMIT = 20
/** Additional rows revealed per step in Recent (scroll page or button press). */
export const RECENT_PAGE_STEP = 10
/** Project folders shown in Projects before expanding the full folder list. */
export const PROJECT_LIST_PREVIEW_LIMIT = 5

export const LOCAL_CONNECTION_GROUP_KEY = 'conn:local'
const REMOTE_CONNECTION_GROUP_PREFIX = 'conn:host:'

export interface SidebarPreferences {
  mode: SidebarOrganizeMode
  sectionOrder: SidebarSectionKey[]
  projectListExpanded: boolean
  connectionOrder: string[]
}

export const DEFAULT_SIDEBAR_PREFERENCES: SidebarPreferences = {
  mode: 'project',
  sectionOrder: [...SIDEBAR_SECTION_KEYS],
  projectListExpanded: false,
  connectionOrder: [],
}

export function isSidebarOrganizeMode(value: unknown): value is SidebarOrganizeMode {
  return typeof value === 'string' && (SIDEBAR_ORGANIZE_MODES as readonly string[]).includes(value)
}

export function normalizeSectionOrder(raw: unknown): SidebarSectionKey[] {
  const stored = parseStoredOrder(raw).filter(
    (key): key is SidebarSectionKey => (SIDEBAR_SECTION_KEYS as readonly string[]).includes(key),
  )
  return reconcileOrder(stored, SIDEBAR_SECTION_KEYS) as SidebarSectionKey[]
}

export function parseSidebarPreferences(raw: unknown): SidebarPreferences {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    mode: isSidebarOrganizeMode(source.mode) ? source.mode : DEFAULT_SIDEBAR_PREFERENCES.mode,
    sectionOrder: normalizeSectionOrder(source.sectionOrder),
    projectListExpanded: source.projectListExpanded === true,
    connectionOrder: parseStoredOrder(source.connectionOrder),
  }
}

/** Resolve the rendered organization mode. When `connection` was chosen earlier
 *  but no remote computer is currently connected, render as `project` without
 *  erasing the stored preference. */
export function effectiveOrganizeMode(
  storedMode: SidebarOrganizeMode,
  hasRemoteConnections: boolean,
): SidebarOrganizeMode {
  if (storedMode === 'connection' && !hasRemoteConnections) return 'project'
  return storedMode
}

export function connectionGroupKey(hostId: string | null | undefined): string {
  return hostId ? `${REMOTE_CONNECTION_GROUP_PREFIX}${hostId}` : LOCAL_CONNECTION_GROUP_KEY
}

export function parseConnectionGroupKey(
  key: string | null | undefined,
): { kind: 'local'; hostId: null } | { kind: 'remote'; hostId: string } | null {
  if (!key) return null
  if (key === LOCAL_CONNECTION_GROUP_KEY) return { kind: 'local', hostId: null }
  if (key.startsWith(REMOTE_CONNECTION_GROUP_PREFIX)) {
    const hostId = key.slice(REMOTE_CONNECTION_GROUP_PREFIX.length).trim()
    return hostId ? { kind: 'remote', hostId } : null
  }
  return null
}

/** Substitute a reordered visible subset back into the complete key list so
 *  items hidden below a pagination fold retain their relative positions. */
export function mergeReorderedSubset(
  fullOrder: readonly string[],
  visibleSubset: readonly string[],
  nextVisibleSubset: readonly string[],
): string[] {
  if (visibleSubset.length !== nextVisibleSubset.length) {
    return reconcileOrder(nextVisibleSubset, fullOrder)
  }
  const visibleSet = new Set(visibleSubset)
  if (visibleSet.size !== visibleSubset.length) {
    return reconcileOrder(nextVisibleSubset, fullOrder)
  }
  for (const key of nextVisibleSubset) {
    if (!visibleSet.has(key)) return reconcileOrder(nextVisibleSubset, fullOrder)
  }
  let cursor = 0
  return fullOrder.map((key) => {
    if (!visibleSet.has(key)) return key
    const replacement = nextVisibleSubset[cursor]
    cursor += 1
    return replacement ?? key
  })
}

/** Move one visible top-level section up or down among the currently visible
 *  sections, then map that visible order back into the full section order. */
export function moveSectionInOrder(
  sectionOrder: readonly SidebarSectionKey[],
  visibleSectionKeys: readonly SidebarSectionKey[],
  section: SidebarSectionKey,
  delta: -1 | 1,
): SidebarSectionKey[] {
  const index = visibleSectionKeys.indexOf(section)
  if (index === -1) return normalizeSectionOrder(sectionOrder)
  const nextIndex = index + delta
  if (nextIndex < 0 || nextIndex >= visibleSectionKeys.length) {
    return normalizeSectionOrder(sectionOrder)
  }
  const reorderedVisible = arrayMove(visibleSectionKeys, index, nextIndex)
  return mergeReorderedSubset(normalizeSectionOrder(sectionOrder), visibleSectionKeys, reorderedVisible) as SidebarSectionKey[]
}

export type RecentPaginationMode = 'infiniteScroll' | 'button'

/** `Recent` uses infinite scroll only when it sits at the very bottom of the
 *  visible top-level sections. Any section below `Recent` switches `Recent` to
 *  bounded button pagination so lower sections remain reachable without
 *  scrolling through every conversation. */
export function recentPaginationMode(
  visibleSectionKeys: readonly SidebarSectionKey[],
): RecentPaginationMode {
  if (visibleSectionKeys.length === 0) return 'infiniteScroll'
  return visibleSectionKeys[visibleSectionKeys.length - 1] === 'recent'
    ? 'infiniteScroll'
    : 'button'
}

export interface ExpandableWindowOptions<T> {
  maxItems: number
  expanded: boolean
  page?: number
  step?: number
  revealAllOnExpand?: boolean
  showLessButton?: boolean
  isForced?: (item: T) => boolean
}

export interface ExpandableWindowResult<T> {
  rows: T[]
  more: boolean
  canShowLess: boolean
  total: number
}

export function windowExpandableList<T>(
  items: readonly T[],
  options: ExpandableWindowOptions<T>,
): ExpandableWindowResult<T> {
  const total = items.length
  const maxItems = Math.max(1, options.maxItems)
  const step = Math.max(1, options.step ?? RECENT_PAGE_STEP)
  const page = options.expanded ? Math.max(1, options.page ?? 1) : 0
  const rawLimit = options.revealAllOnExpand && options.expanded
    ? total
    : maxItems + (options.expanded ? step * page : 0)

  // Single-orphan rule: never truncate to hide just 1 remaining item.
  if (total <= rawLimit || total - rawLimit <= 1) {
    return {
      rows: [...items],
      more: false,
      canShowLess: Boolean(options.showLessButton && options.expanded && total > maxItems + 1),
      total,
    }
  }

  const head = items.slice(0, rawLimit)
  const forced = options.isForced ? items.slice(rawLimit).find(options.isForced) : undefined
  const candidate = forced === undefined ? head : [...head, forced]

  // If appending the forced active row leaves only 1 hidden item, show all items.
  if (total - candidate.length <= 1) {
    return {
      rows: [...items],
      more: false,
      canShowLess: Boolean(options.showLessButton && options.expanded && total > maxItems + 1),
      total,
    }
  }

  return {
    rows: candidate,
    more: true,
    canShowLess: false,
    total,
  }
}

export interface SidebarRevealTarget {
  section: SidebarSectionKey
  groupKey: string | null
}

/** Which top-level section and group container hold a conversation or draft
 *  under the active organization mode. */
export function revealTargetForMode(params: {
  mode: SidebarOrganizeMode
  pinned: boolean
  hostId: string | null
  projectKey: string | null
}): SidebarRevealTarget {
  if (params.pinned) return { section: 'pinned', groupKey: null }
  if (params.mode === 'list') return { section: 'recent', groupKey: null }
  if (params.mode === 'connection') {
    return { section: 'projects', groupKey: connectionGroupKey(params.hostId) }
  }
  if (params.projectKey) return { section: 'projects', groupKey: params.projectKey }
  return { section: 'recent', groupKey: null }
}
