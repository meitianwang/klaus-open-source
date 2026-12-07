// Sidebar sort modes.
//
// The sort menu offers Priority, Manual order, and chronological ("Last updated").
// Priority ranks by attention state — waiting > unread > active > idle — ties
// broken by recency, then applies that order INSIDE every section (pinned,
// channels, custom sections, project groups, recent) rather than reshuffling
// sections themselves. Manual order preserves explicit user-curated item lists,
// placing newly created items without a recorded slot at the top so fresh chats
// remain immediately visible.

import { SIDEBAR_SORT_MODES, type SidebarSortMode } from '../../../../contracts/sidebar-collapse'
import { ATTENTION_RANK, type SessionAttentionState } from './attention'

export { SIDEBAR_SORT_MODES, type SidebarSortMode }

export interface SortableAttention {
  attention: SessionAttentionState
  recencyAt: number
}

export function compareByAttentionState(left: SortableAttention, right: SortableAttention): number {
  const rank = ATTENTION_RANK[left.attention] - ATTENTION_RANK[right.attention]
  if (rank !== 0) return rank
  return right.recencyAt - left.recencyAt
}

/** Order items according to an explicit manual key sequence.
 *  When `manualOrder` is empty, the incoming order is preserved verbatim.
 *  When `manualOrder` is non-empty, items not yet present in `manualOrder`
 *  appear first (in their incoming recency order) so newly created chats
 *  surface at the top rather than sinking below older manually arranged rows. */
export function orderItemsManually<T>(
  rows: readonly T[],
  manualOrder: readonly string[],
  keyOf: (row: T) => string,
): T[] {
  if (!manualOrder.length || rows.length <= 1) return [...rows]
  const byKey = new Map<string, T>()
  for (const row of rows) {
    const key = keyOf(row)
    if (!byKey.has(key)) byKey.set(key, row)
  }
  const recordedSet = new Set(manualOrder)
  const unrecorded: T[] = []
  for (const row of rows) {
    if (!recordedSet.has(keyOf(row))) unrecorded.push(row)
  }
  const orderedRecorded: T[] = []
  const placed = new Set<string>()
  for (const key of manualOrder) {
    if (placed.has(key)) continue
    const found = byKey.get(key)
    if (found !== undefined) {
      placed.add(key)
      orderedRecorded.push(found)
    }
  }
  return [...unrecorded, ...orderedRecorded]
}

/** Sort one section's rows under a mode. Non-mutating. */
export function sortSectionRows<T extends SortableAttention>(
  rows: readonly T[],
  mode: SidebarSortMode,
  options?: {
    manualOrder?: readonly string[]
    idOf?: (row: T) => string
  },
): T[] {
  if (mode === 'manual' && options?.idOf) {
    return orderItemsManually(rows, options.manualOrder ?? [], options.idOf)
  }
  const copy = [...rows]
  if (mode === 'priority') copy.sort(compareByAttentionState)
  return copy
}

const SORT_MODE_KEY = 'klaus_sidebar_sort_mode'

export function readStoredSortMode(): SidebarSortMode {
  try {
    const raw = localStorage.getItem(SORT_MODE_KEY)
    if (raw === 'priority' || raw === 'manual') return raw
    return 'updated_at'
  } catch {
    return 'updated_at'
  }
}

export function storeSortMode(mode: SidebarSortMode): void {
  try {
    if (mode === 'priority' || mode === 'manual') localStorage.setItem(SORT_MODE_KEY, mode)
    else localStorage.removeItem(SORT_MODE_KEY)
  } catch { /* first paint mirror only; a failed write keeps the session mode */ }
}
