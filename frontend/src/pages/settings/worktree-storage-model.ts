export interface WorktreeConversation {
  id: string; workdir?: string; workspaceId?: string; projectRoot?: string
  parentSessionId?: string; parentThreadId?: string; ephemeral?: boolean
  sidebarPinnedAt?: number; pinned?: boolean; isWorking?: boolean; updatedAt?: number
  title?: string; name?: string
}

export function worktreeContains(root: string, path: string): boolean {
  const normalize = (value: string) => {
    const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
    return /^[A-Za-z]:\//.test(normalized) ? normalized.toLocaleLowerCase() : normalized
  }
  const base = normalize(root), target = normalize(path)
  return target === base || target.startsWith(`${base}/`)
}

export function worktreePinned(row: WorktreeConversation): boolean {
  return row.pinned === true || Number(row.sidebarPinnedAt) > 0
}

export function worktreeConversations(path: string, rows: WorktreeConversation[]): WorktreeConversation[] {
  return rows.filter(row => !!row.workdir && worktreeContains(path, row.workdir) && !row.ephemeral
    && (worktreePinned(row) || !(row.parentSessionId || row.parentThreadId)))
}

export function worktreeSource(rows: WorktreeConversation[]): WorktreeConversation | undefined {
  return rows.find(worktreePinned) ?? rows[0]
}

export type WorktreeDeleteErrorKey =
  | 'worktrees_delete_pinned'
  | 'worktrees_delete_in_use'
  | 'worktrees_delete_unmount'
  | 'worktrees_delete_unverified'
  | 'worktrees_delete_error'

const UNVERIFIED_WORKTREE_PATTERNS = [
  'not a managed worktree',
  'not a linked worktree',
  'not a managed linked worktree',
  'managed worktree repository changed',
  'cannot resolve main repository',
  'cannot snapshot special filesystem entry',
  'snapshot directory is inside the worktree',
  'worktree changed during removal',
  'worktree changed during compression',
  'worktree changed during snapshot',
  'worktree changed after snapshot',
  'worktree index changed after snapshot',
] as const

/**
 * Map host worktree deletion failures to localized settings copy keys so raw
 * exception strings and filesystem paths are never rendered in UI toasts.
 */
export function worktreeDeleteErrorKey(detail: unknown): WorktreeDeleteErrorKey {
  const raw = detail instanceof Error
    ? detail.message
    : typeof (detail as { message?: unknown })?.message === 'string'
      ? String((detail as { message: string }).message)
      : detail === undefined || detail === null
        ? ''
        : String(detail)
  const normalized = raw.toLowerCase()
  if (normalized.includes('worktree-pinned')) return 'worktrees_delete_pinned'
  if (normalized.includes('worktree-in-use') || normalized.includes('active conversations changed during worktree removal')) {
    return 'worktrees_delete_in_use'
  }
  if (normalized.includes('manually unmount') || normalized.includes('cannot safely remove')) {
    return 'worktrees_delete_unmount'
  }
  if (UNVERIFIED_WORKTREE_PATTERNS.some(pattern => normalized.includes(pattern))) {
    return 'worktrees_delete_unverified'
  }
  return 'worktrees_delete_error'
}
