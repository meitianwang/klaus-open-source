import { describe, expect, test } from 'bun:test'
import vectors from '../../../../contracts/vectors/sidebar-organize-vectors.json'
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  PROJECT_LIST_PREVIEW_LIMIT,
  RECENT_PREVIEW_LIMIT,
  connectionGroupKey,
  customSectionKey,
  effectiveOrganizeMode,
  folderGroupKey,
  isProjectPinned,
  mergeReorderedSubset,
  moveSectionInOrder,
  parseConnectionGroupKey,
  parseFolderGroupKey,
  parseSidebarPreferences,
  projectCustomSectionId,
  recentPaginationMode,
  resolveSessionFolderPath,
  revealTargetForMode,
  threadCustomSectionId,
  windowExpandableList,
  withCreatedCustomSection,
  withDeletedCustomSection,
  withProjectMovedToSection,
  withRenamedCustomSection,
  withReorderedSectionItems,
  withThreadMovedToSection,
  type SidebarOrganizeMode,
  type TopLevelSidebarSectionKey,
} from './organize'
import { orderItemsManually } from './sort'

describe('sidebar organize & pagination contract vectors', () => {
  test('effective organize mode supports project, folder, connection fallback, and list', () => {
    for (const entry of vectors.effectiveMode) {
      expect(effectiveOrganizeMode(entry.stored as SidebarOrganizeMode, entry.hasRemote)).toBe(entry.effective)
    }
  })

  test('Recent switches between infiniteScroll at the bottom and button pagination when another section sits below', () => {
    for (const entry of vectors.recentPaginationMode) {
      expect(recentPaginationMode(entry.visibleSections as TopLevelSidebarSectionKey[])).toBe(entry.mode)
    }
  })

  test('expandable list windowing honors cap, single-orphan rule, forced active row, and reveal-all Show less', () => {
    const cap = vectors.windowing.recentCapAtTen
    const capItems = Array.from({ length: cap.count }, (_, idx) => `r${idx + 1}`)
    const capRes = windowExpandableList(capItems, { maxItems: cap.maxItems, expanded: cap.expanded, page: cap.page })
    expect(capRes.rows.length).toBe(cap.expectedVisible)
    expect(capRes.more).toBe(cap.more)
    expect(capRes.canShowLess).toBe(cap.canShowLess)
    expect(RECENT_PREVIEW_LIMIT).toBe(10)
    expect(PROJECT_LIST_PREVIEW_LIMIT).toBe(5)

    const orphan = vectors.windowing.singleOrphanRevealsAll
    const orphanItems = Array.from({ length: orphan.count }, (_, idx) => `r${idx + 1}`)
    const orphanRes = windowExpandableList(orphanItems, { maxItems: orphan.maxItems, expanded: orphan.expanded, page: orphan.page })
    expect(orphanRes.rows.length).toBe(orphan.expectedVisible)
    expect(orphanRes.more).toBe(orphan.more)

    const two = vectors.windowing.twoRemainingTruncates
    const twoItems = Array.from({ length: two.count }, (_, idx) => `r${idx + 1}`)
    const twoRes = windowExpandableList(twoItems, { maxItems: two.maxItems, expanded: two.expanded, page: two.page })
    expect(twoRes.rows.length).toBe(two.expectedVisible)
    expect(twoRes.more).toBe(two.more)

    const forced = vectors.windowing.forcedActiveBeyondWindow
    const forcedRes = windowExpandableList(forced.items, {
      maxItems: forced.maxItems,
      expanded: forced.expanded,
      isForced: item => item === forced.forced,
    })
    expect(forcedRes.rows).toEqual(forced.expectedRows)
    expect(forcedRes.more).toBe(forced.more)

    const forcedOrphan = vectors.windowing.forcedActiveLeavingSingleOrphanRevealsAll
    const forcedOrphanRes = windowExpandableList(forcedOrphan.items, {
      maxItems: forcedOrphan.maxItems,
      expanded: forcedOrphan.expanded,
      isForced: item => item === forcedOrphan.forced,
    })
    expect(forcedOrphanRes.rows).toEqual(forcedOrphan.expectedRows)
    expect(forcedOrphanRes.more).toBe(forcedOrphan.more)

    const proj = vectors.windowing.projectListRevealAllAndShowLess
    const projItems = Array.from({ length: proj.count }, (_, idx) => `p${idx + 1}`)
    const collapsedProj = windowExpandableList(projItems, {
      maxItems: proj.maxItems,
      expanded: false,
      revealAllOnExpand: true,
      showLessButton: true,
    })
    expect(collapsedProj.rows.length).toBe(proj.collapsedExpected.visible)
    expect(collapsedProj.more).toBe(proj.collapsedExpected.more)
    expect(collapsedProj.canShowLess).toBe(proj.collapsedExpected.canShowLess)

    const expandedProj = windowExpandableList(projItems, {
      maxItems: proj.maxItems,
      expanded: true,
      revealAllOnExpand: true,
      showLessButton: true,
    })
    expect(expandedProj.rows.length).toBe(proj.expandedExpected.visible)
    expect(expandedProj.more).toBe(proj.expandedExpected.more)
    expect(expandedProj.canShowLess).toBe(proj.expandedExpected.canShowLess)
  })

  test('multiple required rows preserve order and the remaining count controls pagination', () => {
    const items = ['a', 'b', 'running', 'input', 'unread', 'approval', 'current']
    const result = windowExpandableList(items, { maxItems: 2, expanded: false, isForced: id => ['b', 'input', 'approval', 'current'].includes(id) })
    expect(result.rows).toEqual(['a', 'b', 'input', 'approval', 'current'])
    expect(result.total - result.rows.length).toBe(2)
    expect(result.more).toBe(true)
    const expanded = windowExpandableList(items, {
      maxItems: 2, expanded: true, showLessButton: true, isForced: id => id !== 'running',
    })
    expect(expanded.rows).toEqual(items)
    expect(expanded.canShowLess).toBe(false)
  })

  test('subset drag reorder updates visible slots without dropping or scrambling off-window items', () => {
    const sub = vectors.subsetReorder
    expect(mergeReorderedSubset(sub.full, sub.visible, sub.reorderedVisible)).toEqual(sub.expected)
  })

  test('section reorder moves visible sections including custom sections while preserving hidden canonical keys', () => {
    const moved = moveSectionInOrder(
      ['pinned', 'channels', 'custom:s1', 'projects', 'recent'],
      ['pinned', 'custom:s1', 'projects', 'recent'],
      'recent',
      -1,
      [{ id: 's1', name: 'Focus', itemKeys: [] }],
    )
    expect(moved).toEqual(['pinned', 'channels', 'custom:s1', 'recent', 'projects'])
    expect(recentPaginationMode(['pinned', 'custom:s1', 'recent', 'projects'])).toBe('button')
  })

  test('connection and folder group keys round-trip and folder resolution handles worktrees and scratch folders', () => {
    expect(parseConnectionGroupKey(connectionGroupKey(null))).toEqual({ kind: 'local', hostId: null })
    expect(parseConnectionGroupKey(connectionGroupKey('mac-studio'))).toEqual({ kind: 'remote', hostId: 'mac-studio' })
    expect(parseConnectionGroupKey('bogus')).toBeNull()

    expect(parseFolderGroupKey(folderGroupKey('/Users/dev/repo'))).toEqual({ hostId: null, path: '/Users/dev/repo' })
    expect(parseFolderGroupKey(folderGroupKey('/Users/dev/repo', 'mac-mini'))).toEqual({
      hostId: 'mac-mini',
      path: '/Users/dev/repo',
    })

    for (const entry of vectors.folderResolution) {
      expect(resolveSessionFolderPath(entry)).toBe(entry.expected)
    }

    const manual = vectors.manualOrder
    expect(orderItemsManually(manual.incoming, manual.recorded, id => id)).toEqual(manual.expected)
  })

  test('preferences sanitize malformed inputs and support custom section lifecycle and project pinning exclusivity', () => {
    expect(parseSidebarPreferences(null)).toEqual(DEFAULT_SIDEBAR_PREFERENCES)
    expect(parseSidebarPreferences({
      mode: 'connection',
      sortMode: 'manual',
      pinnedSortMode: 'updated_at',
      sectionOrder: ['recent', 'projects', 'bogus'],
      projectListExpanded: true,
      connectionOrder: ['conn:host:mac', 42, 'conn:local'],
    })).toEqual({
      ...DEFAULT_SIDEBAR_PREFERENCES,
      mode: 'connection',
      sortMode: 'manual',
      pinnedSortMode: 'updated_at',
      sectionOrder: ['recent', 'projects', 'pinned', 'channels'],
      projectListExpanded: true,
      connectionOrder: ['conn:host:mac', 'conn:local'],
    })

    let prefs = withCreatedCustomSection(DEFAULT_SIDEBAR_PREFERENCES, { id: 'sec-1', name: 'Release' })
    expect(prefs.sectionOrder).toEqual(['pinned', 'channels', 'custom:sec-1', 'projects', 'recent'])

    prefs = withRenamedCustomSection(prefs, 'sec-1', 'Launch')
    expect(prefs.customSections[0]?.name).toBe('Launch')

    const movedThread = withThreadMovedToSection(prefs, {
      threadId: 't-1',
      targetSection: customSectionKey('sec-1'),
    })
    prefs = movedThread.prefs
    expect(movedThread.pinned).toBe(false)
    expect(threadCustomSectionId(prefs, 't-1')).toBe('sec-1')

    const pinnedThread = withThreadMovedToSection(prefs, {
      threadId: 't-1',
      targetSection: 'pinned',
    })
    prefs = pinnedThread.prefs
    expect(pinnedThread.pinned).toBe(true)
    expect(threadCustomSectionId(prefs, 't-1')).toBeNull()
    expect(prefs.pinnedThreadOrder).toEqual(['t-1'])

    prefs = withProjectMovedToSection(prefs, {
      projectKey: 'ws:alpha',
      targetSection: customSectionKey('sec-1'),
    })
    expect(projectCustomSectionId(prefs, 'ws:alpha')).toBe('sec-1')
    expect(isProjectPinned(prefs, 'ws:alpha')).toBe(false)

    prefs = withProjectMovedToSection(prefs, {
      projectKey: 'ws:alpha',
      targetSection: 'pinned',
    })
    expect(projectCustomSectionId(prefs, 'ws:alpha')).toBeNull()
    expect(isProjectPinned(prefs, 'ws:alpha')).toBe(true)

    prefs = withReorderedSectionItems(prefs, 'recent', ['t-3', 't-2'])
    expect(prefs.recentThreadOrder).toEqual(['t-3', 't-2'])

    prefs = withDeletedCustomSection(prefs, 'sec-1')
    expect(prefs.customSections).toEqual([])
    expect(prefs.sectionOrder).toEqual(['pinned', 'channels', 'projects', 'recent'])
  })

  test('reveal targets map conversations to the right section and group container in every mode', () => {
    for (const entry of vectors.revealTargets) {
      expect(revealTargetForMode({
        mode: entry.mode as SidebarOrganizeMode,
        pinned: entry.pinned,
        hostId: entry.hostId,
        projectKey: entry.projectKey,
        folderPath: (entry as { folderPath?: string | null }).folderPath,
        customSectionId: (entry as { customSectionId?: string | null }).customSectionId,
        projectPinned: (entry as { projectPinned?: boolean }).projectPinned,
        projectCustomSectionId: (entry as { projectCustomSectionId?: string | null }).projectCustomSectionId,
      })).toEqual(entry.expected as { section: TopLevelSidebarSectionKey; groupKey: string | null })
    }
  })
})
