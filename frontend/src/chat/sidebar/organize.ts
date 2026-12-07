// Pure sidebar organization, custom sections, project pinning, top-level
// section ordering, and expandable-list windowing rules.
//
// Four organization modes decide how non-pinned, non-custom-section
// conversations are grouped:
//
//   - `project` (default): local and connected-remote projects share one
//     unified, reorderable Projects section above Recent, while projectless
//     conversations from all connected computers merge into Recent.
//   - `folder`: groups conversations by their actual working folder on disk
//     (using the origin repository root for managed Git worktrees so worktree
//     conversations stay under their repository folder; conversations running
//     in internal scratch directories without a user folder appear in Recent).
//   - `connection`: groups conversations by computer (`conn:local` plus each
//     connected `conn:host:<hostId>`), ordered by `connectionOrder`. Falls back
//     to `project` when no remote computer is currently connected while keeping
//     the stored preference intact.
//   - `list`: hides grouped folders and merges all non-pinned, non-custom
//     conversations into one flat Recent list.

import {
  SIDEBAR_ORGANIZE_MODES,
  SIDEBAR_SECTION_KEYS,
  SIDEBAR_SORT_MODES,
  customSectionIdFromKey,
  customSectionKey,
  isCustomSectionKey,
  type CustomSectionKey,
  type SidebarOrganizeMode,
  type SidebarSectionKey,
  type SidebarSortMode,
  type TopLevelSidebarSectionKey,
} from '../../../../contracts/sidebar-collapse'
import { arrayMove, parseStoredOrder, reconcileOrder } from './project-order'

export {
  SIDEBAR_ORGANIZE_MODES,
  SIDEBAR_SORT_MODES,
  customSectionIdFromKey,
  customSectionKey,
  isCustomSectionKey,
  type CustomSectionKey,
  type SidebarOrganizeMode,
  type SidebarSortMode,
  type TopLevelSidebarSectionKey,
}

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
const LOCAL_FOLDER_GROUP_PREFIX = 'folder:local:'
const REMOTE_FOLDER_GROUP_PREFIX = 'folder:host:'

export interface CustomSidebarSection {
  id: string
  name: string
  /** Ordered item tokens (`thread:<sessionId>` or `project:<projectKey>`). */
  itemKeys: string[]
}

export interface SidebarPreferences {
  mode: SidebarOrganizeMode
  sortMode: SidebarSortMode
  pinnedSortMode: 'manual' | 'updated_at'
  sectionOrder: TopLevelSidebarSectionKey[]
  projectListExpanded: boolean
  connectionOrder: string[]
  customSections: CustomSidebarSection[]
  pinnedProjectKeys: string[]
  pinnedThreadOrder: string[]
  recentThreadOrder: string[]
  projectThreadOrders: Record<string, string[]>
}

export const DEFAULT_SIDEBAR_PREFERENCES: SidebarPreferences = {
  mode: 'project',
  sortMode: 'updated_at',
  pinnedSortMode: 'manual',
  sectionOrder: [...SIDEBAR_SECTION_KEYS],
  projectListExpanded: false,
  connectionOrder: [],
  customSections: [],
  pinnedProjectKeys: [],
  pinnedThreadOrder: [],
  recentThreadOrder: [],
  projectThreadOrders: {},
}

export function isSidebarOrganizeMode(value: unknown): value is SidebarOrganizeMode {
  return typeof value === 'string' && (SIDEBAR_ORGANIZE_MODES as readonly string[]).includes(value)
}

export function isSidebarSortMode(value: unknown): value is SidebarSortMode {
  return typeof value === 'string' && (SIDEBAR_SORT_MODES as readonly string[]).includes(value)
}

function parseCustomSections(raw: unknown): CustomSidebarSection[] {
  if (!Array.isArray(raw)) return []
  const out: CustomSidebarSection[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rec = entry as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const name = typeof rec.name === 'string' ? rec.name.trim().slice(0, 120) : ''
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const itemKeys = parseStoredOrder(rec.itemKeys).filter(
      token => token.startsWith('thread:') || token.startsWith('project:'),
    )
    out.push({ id, name, itemKeys })
  }
  return out
}

export function normalizeSectionOrder(
  raw: unknown,
  customSections: readonly CustomSidebarSection[] = [],
): TopLevelSidebarSectionKey[] {
  const activeKeys: TopLevelSidebarSectionKey[] = [
    ...SIDEBAR_SECTION_KEYS,
    ...customSections.map(section => customSectionKey(section.id)),
  ]
  const validSet = new Set<string>(activeKeys)
  const stored = parseStoredOrder(raw).filter(
    (key): key is TopLevelSidebarSectionKey => validSet.has(key),
  )
  const kept: TopLevelSidebarSectionKey[] = []
  const seen = new Set<string>()
  for (const key of stored) {
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(key)
  }
  const missingBuiltins: SidebarSectionKey[] = []
  const missingCustom: CustomSectionKey[] = []
  for (const key of activeKeys) {
    if (seen.has(key)) continue
    if (isCustomSectionKey(key)) missingCustom.push(key)
    else missingBuiltins.push(key)
  }
  const withBuiltins = [...kept, ...missingBuiltins]
  if (!missingCustom.length) return withBuiltins
  const projectsIdx = withBuiltins.indexOf('projects')
  if (projectsIdx >= 0) {
    return [
      ...withBuiltins.slice(0, projectsIdx),
      ...missingCustom,
      ...withBuiltins.slice(projectsIdx),
    ]
  }
  return [...withBuiltins, ...missingCustom]
}

export function parseSidebarPreferences(raw: unknown): SidebarPreferences {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const customSections = parseCustomSections(source.customSections)
  const projectThreadOrders: Record<string, string[]> = {}
  if (source.projectThreadOrders && typeof source.projectThreadOrders === 'object' && !Array.isArray(source.projectThreadOrders)) {
    for (const [key, value] of Object.entries(source.projectThreadOrders as Record<string, unknown>)) {
      const trimmed = key.trim()
      if (!trimmed) continue
      const parsed = parseStoredOrder(value)
      if (parsed.length) projectThreadOrders[trimmed] = parsed
    }
  }
  return {
    mode: isSidebarOrganizeMode(source.mode) ? source.mode : DEFAULT_SIDEBAR_PREFERENCES.mode,
    sortMode: isSidebarSortMode(source.sortMode) ? source.sortMode : DEFAULT_SIDEBAR_PREFERENCES.sortMode,
    pinnedSortMode: source.pinnedSortMode === 'updated_at' ? 'updated_at' : 'manual',
    sectionOrder: normalizeSectionOrder(source.sectionOrder, customSections),
    projectListExpanded: source.projectListExpanded === true,
    connectionOrder: parseStoredOrder(source.connectionOrder),
    customSections,
    pinnedProjectKeys: parseStoredOrder(source.pinnedProjectKeys),
    pinnedThreadOrder: parseStoredOrder(source.pinnedThreadOrder),
    recentThreadOrder: parseStoredOrder(source.recentThreadOrder),
    projectThreadOrders,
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

function normalizeFolderDisplayPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/\/+$/u, '') : trimmed
}

export function folderGroupKey(folderPath: string, hostId?: string | null): string {
  const clean = normalizeFolderDisplayPath(folderPath)
  if (hostId && hostId !== 'local') {
    return `${REMOTE_FOLDER_GROUP_PREFIX}${encodeURIComponent(hostId)}:${clean}`
  }
  return `${LOCAL_FOLDER_GROUP_PREFIX}${clean}`
}

export function parseFolderGroupKey(
  key: string | null | undefined,
): { hostId: string | null; path: string } | null {
  if (!key) return null
  if (key.startsWith(LOCAL_FOLDER_GROUP_PREFIX)) {
    const path = key.slice(LOCAL_FOLDER_GROUP_PREFIX.length).trim()
    return path ? { hostId: null, path } : null
  }
  if (key.startsWith(REMOTE_FOLDER_GROUP_PREFIX)) {
    const rest = key.slice(REMOTE_FOLDER_GROUP_PREFIX.length)
    const sep = rest.indexOf(':')
    if (sep <= 0) return null
    const hostId = decodeURIComponent(rest.slice(0, sep))
    const path = rest.slice(sep + 1).trim()
    return hostId && path ? { hostId, path } : null
  }
  return null
}

/** Determine the real disk folder a session belongs to under `folder` grouping.
 *  Managed Git worktree sessions resolve to their origin repository folder so
 *  worktree threads stay grouped with their repository; internal scratch
 *  directories (`/.klaus/sessions/<id>`) without a user folder return null and
 *  appear in Recent. */
export function resolveSessionFolderPath(params: {
  workdir?: string | null
  worktreeOrigin?: string | null
  projectRoot?: string | null
  projectless?: boolean
}): string | null {
  const candidate = normalizeFolderDisplayPath(
    params.worktreeOrigin?.trim() || params.workdir?.trim() || (!params.projectless ? params.projectRoot?.trim() : '') || '',
  )
  if (!candidate) return null
  const normalizedSlashes = candidate.replace(/\\/gu, '/')
  if (/\/\.klaus\/sessions(?:\/|$)/u.test(normalizedSlashes)) return null
  return candidate
}

// --- Custom section & project pinning placement helpers ---

export function threadCustomSectionId(
  prefs: Pick<SidebarPreferences, 'customSections'>,
  threadId: string,
): string | null {
  const token = `thread:${threadId}`
  const found = prefs.customSections.find(section => section.itemKeys.includes(token))
  return found ? found.id : null
}

export function projectCustomSectionId(
  prefs: Pick<SidebarPreferences, 'customSections'>,
  projectKey: string,
): string | null {
  const token = `project:${projectKey}`
  const found = prefs.customSections.find(section => section.itemKeys.includes(token))
  return found ? found.id : null
}

export function isProjectPinned(
  prefs: Pick<SidebarPreferences, 'pinnedProjectKeys'>,
  projectKey: string,
): boolean {
  return prefs.pinnedProjectKeys.includes(projectKey)
}

function insertToken(
  items: readonly string[],
  token: string,
  placement?: { beforeToken?: string | null; afterToken?: string | null; append?: boolean },
): string[] {
  const stripped = items.filter(entry => entry !== token)
  if (placement?.beforeToken) {
    const idx = stripped.indexOf(placement.beforeToken)
    if (idx >= 0) return [...stripped.slice(0, idx), token, ...stripped.slice(idx)]
  }
  if (placement?.afterToken) {
    const idx = stripped.indexOf(placement.afterToken)
    if (idx >= 0) return [...stripped.slice(0, idx + 1), token, ...stripped.slice(idx + 1)]
  }
  return placement?.append ? [...stripped, token] : [token, ...stripped]
}

export function withCreatedCustomSection(
  prefs: SidebarPreferences,
  params: { id: string; name: string; afterSectionKey?: TopLevelSidebarSectionKey | null },
): SidebarPreferences {
  const cleanName = params.name.trim().slice(0, 120)
  if (!params.id.trim() || !cleanName) return prefs
  if (prefs.customSections.some(sec => sec.id === params.id)) return prefs
  const created: CustomSidebarSection = { id: params.id.trim(), name: cleanName, itemKeys: [] }
  const nextCustom = [...prefs.customSections, created]
  const key = customSectionKey(created.id)
  let nextOrder = [...prefs.sectionOrder]
  if (params.afterSectionKey) {
    const anchor = nextOrder.indexOf(params.afterSectionKey)
    if (anchor >= 0) {
      nextOrder = [...nextOrder.slice(0, anchor + 1), key, ...nextOrder.slice(anchor + 1)]
    } else {
      nextOrder.push(key)
    }
  } else {
    const projIdx = nextOrder.indexOf('projects')
    if (projIdx >= 0) {
      nextOrder = [...nextOrder.slice(0, projIdx), key, ...nextOrder.slice(projIdx)]
    } else {
      nextOrder.push(key)
    }
  }
  return {
    ...prefs,
    customSections: nextCustom,
    sectionOrder: normalizeSectionOrder(nextOrder, nextCustom),
  }
}

export function withRenamedCustomSection(
  prefs: SidebarPreferences,
  sectionId: string,
  name: string,
): SidebarPreferences {
  const clean = name.trim().slice(0, 120)
  if (!clean) return prefs
  return {
    ...prefs,
    customSections: prefs.customSections.map(sec => (sec.id === sectionId ? { ...sec, name: clean } : sec)),
  }
}

export function withDeletedCustomSection(
  prefs: SidebarPreferences,
  sectionId: string,
): SidebarPreferences {
  const key = customSectionKey(sectionId)
  const nextCustom = prefs.customSections.filter(sec => sec.id !== sectionId)
  return {
    ...prefs,
    customSections: nextCustom,
    sectionOrder: normalizeSectionOrder(
      prefs.sectionOrder.filter(entry => entry !== key),
      nextCustom,
    ),
  }
}

export function withThreadMovedToSection(
  prefs: SidebarPreferences,
  params: {
    threadId: string
    targetSection: 'pinned' | 'default' | CustomSectionKey
    beforeToken?: string | null
    afterToken?: string | null
    append?: boolean
  },
): { prefs: SidebarPreferences; pinned: boolean } {
  const token = `thread:${params.threadId}`
  const strippedCustom = prefs.customSections.map(sec => ({
    ...sec,
    itemKeys: sec.itemKeys.filter(entry => entry !== token),
  }))

  if (params.targetSection === 'pinned') {
    const cleanBefore = params.beforeToken?.startsWith('thread:')
      ? params.beforeToken.slice('thread:'.length)
      : params.beforeToken
    const cleanAfter = params.afterToken?.startsWith('thread:')
      ? params.afterToken.slice('thread:'.length)
      : params.afterToken
    return {
      pinned: true,
      prefs: {
        ...prefs,
        customSections: strippedCustom,
        pinnedThreadOrder: insertToken(prefs.pinnedThreadOrder, params.threadId, {
          beforeToken: cleanBefore,
          afterToken: cleanAfter,
          append: params.append,
        }),
      },
    }
  }

  if (params.targetSection === 'default') {
    const cleanBefore = params.beforeToken?.startsWith('thread:')
      ? params.beforeToken.slice('thread:'.length)
      : params.beforeToken
    const cleanAfter = params.afterToken?.startsWith('thread:')
      ? params.afterToken.slice('thread:'.length)
      : params.afterToken
    return {
      pinned: false,
      prefs: {
        ...prefs,
        customSections: strippedCustom,
        pinnedThreadOrder: prefs.pinnedThreadOrder.filter(id => id !== params.threadId),
        ...(cleanBefore || cleanAfter
          ? {
              recentThreadOrder: insertToken(prefs.recentThreadOrder, params.threadId, {
                beforeToken: cleanBefore,
                afterToken: cleanAfter,
                append: params.append,
              }),
            }
          : {}),
      },
    }
  }

  const targetId = customSectionIdFromKey(params.targetSection)
  if (!targetId || !strippedCustom.some(sec => sec.id === targetId)) {
    return { prefs, pinned: false }
  }
  return {
    pinned: false,
    prefs: {
      ...prefs,
      pinnedThreadOrder: prefs.pinnedThreadOrder.filter(id => id !== params.threadId),
      customSections: strippedCustom.map(sec =>
        sec.id === targetId
          ? {
              ...sec,
              itemKeys: insertToken(sec.itemKeys, token, {
                beforeToken: params.beforeToken,
                afterToken: params.afterToken,
                append: params.append,
              }),
            }
          : sec,
      ),
    },
  }
}

export function withProjectMovedToSection(
  prefs: SidebarPreferences,
  params: {
    projectKey: string
    targetSection: 'pinned' | 'projects' | CustomSectionKey
    beforeToken?: string | null
    afterToken?: string | null
    append?: boolean
  },
): SidebarPreferences {
  const token = `project:${params.projectKey}`
  const strippedCustom = prefs.customSections.map(sec => ({
    ...sec,
    itemKeys: sec.itemKeys.filter(entry => entry !== token),
  }))
  const strippedPinned = prefs.pinnedProjectKeys.filter(key => key !== params.projectKey)

  if (params.targetSection === 'pinned') {
    const cleanBefore = params.beforeToken?.startsWith('project:')
      ? params.beforeToken.slice('project:'.length)
      : params.beforeToken
    const cleanAfter = params.afterToken?.startsWith('project:')
      ? params.afterToken.slice('project:'.length)
      : params.afterToken
    return {
      ...prefs,
      customSections: strippedCustom,
      pinnedProjectKeys: insertToken(strippedPinned, params.projectKey, {
        beforeToken: cleanBefore,
        afterToken: cleanAfter,
        append: params.append,
      }),
    }
  }

  if (params.targetSection === 'projects') {
    return {
      ...prefs,
      pinnedProjectKeys: strippedPinned,
      customSections: strippedCustom,
    }
  }

  const targetId = customSectionIdFromKey(params.targetSection)
  if (!targetId || !strippedCustom.some(sec => sec.id === targetId)) return prefs
  return {
    ...prefs,
    pinnedProjectKeys: strippedPinned,
    customSections: strippedCustom.map(sec =>
      sec.id === targetId
        ? {
            ...sec,
            itemKeys: insertToken(sec.itemKeys, token, {
              beforeToken: params.beforeToken,
              afterToken: params.afterToken,
              append: params.append,
            }),
          }
        : sec,
    ),
  }
}

export function withReorderedSectionItems(
  prefs: SidebarPreferences,
  containerKey: 'pinned-threads' | 'pinned-projects' | 'recent' | CustomSectionKey | `project:${string}`,
  orderedIds: readonly string[],
): SidebarPreferences {
  if (containerKey === 'pinned-threads') {
    return {
      ...prefs,
      pinnedThreadOrder: reconcileOrder(orderedIds, [...new Set([...orderedIds, ...prefs.pinnedThreadOrder])]),
    }
  }
  if (containerKey === 'pinned-projects') {
    return {
      ...prefs,
      pinnedProjectKeys: reconcileOrder(orderedIds, prefs.pinnedProjectKeys),
    }
  }
  if (containerKey === 'recent') {
    return {
      ...prefs,
      recentThreadOrder: reconcileOrder(orderedIds, [...new Set([...orderedIds, ...prefs.recentThreadOrder])]),
    }
  }
  if (containerKey.startsWith('project:')) {
    const projectKey = containerKey.slice('project:'.length)
    const prev = prefs.projectThreadOrders[projectKey] ?? []
    return {
      ...prefs,
      projectThreadOrders: {
        ...prefs.projectThreadOrders,
        [projectKey]: reconcileOrder(orderedIds, [...new Set([...orderedIds, ...prev])]),
      },
    }
  }
  const customId = customSectionIdFromKey(containerKey)
  if (!customId) return prefs
  return {
    ...prefs,
    customSections: prefs.customSections.map(sec =>
      sec.id === customId
        ? { ...sec, itemKeys: reconcileOrder(orderedIds, sec.itemKeys) }
        : sec,
    ),
  }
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
  sectionOrder: readonly TopLevelSidebarSectionKey[],
  visibleSectionKeys: readonly TopLevelSidebarSectionKey[],
  section: TopLevelSidebarSectionKey,
  delta: -1 | 1,
  customSections: readonly CustomSidebarSection[] = [],
): TopLevelSidebarSectionKey[] {
  const normalized = normalizeSectionOrder(sectionOrder, customSections)
  const index = visibleSectionKeys.indexOf(section)
  if (index === -1) return normalized
  const nextIndex = index + delta
  if (nextIndex < 0 || nextIndex >= visibleSectionKeys.length) {
    return normalized
  }
  const reorderedVisible = arrayMove(visibleSectionKeys, index, nextIndex)
  return mergeReorderedSubset(normalized, visibleSectionKeys, reorderedVisible) as TopLevelSidebarSectionKey[]
}

export type RecentPaginationMode = 'infiniteScroll' | 'button'

/** `Recent` uses infinite scroll only when it sits at the very bottom of the
 *  visible top-level sections. Any section below `Recent` switches `Recent` to
 *  bounded button pagination so lower sections remain reachable without
 *  scrolling through every conversation. */
export function recentPaginationMode(
  visibleSectionKeys: readonly TopLevelSidebarSectionKey[],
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
  section: TopLevelSidebarSectionKey
  groupKey: string | null
}

/** Which top-level section and group container hold a conversation or draft
 *  under the active organization mode. */
export function revealTargetForMode(params: {
  mode: SidebarOrganizeMode
  pinned: boolean
  hostId: string | null
  projectKey: string | null
  folderPath?: string | null
  customSectionId?: string | null
  projectPinned?: boolean
  projectCustomSectionId?: string | null
}): SidebarRevealTarget {
  if (params.pinned) return { section: 'pinned', groupKey: null }
  if (params.customSectionId) return { section: customSectionKey(params.customSectionId), groupKey: null }
  if (params.mode === 'list') return { section: 'recent', groupKey: null }
  if (params.mode === 'connection') {
    return { section: 'projects', groupKey: connectionGroupKey(params.hostId) }
  }
  if (params.mode === 'folder') {
    if (params.folderPath) {
      return { section: 'projects', groupKey: folderGroupKey(params.folderPath, params.hostId) }
    }
    return { section: 'recent', groupKey: null }
  }
  if (params.projectKey) {
    if (params.projectPinned) return { section: 'pinned', groupKey: params.projectKey }
    if (params.projectCustomSectionId) {
      return { section: customSectionKey(params.projectCustomSectionId), groupKey: params.projectKey }
    }
    return { section: 'projects', groupKey: params.projectKey }
  }
  return { section: 'recent', groupKey: null }
}
