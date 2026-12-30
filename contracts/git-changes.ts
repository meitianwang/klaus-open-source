/** Selects a repository comparison without changing its checkout or refs. */
export type DiffSource = 'branch' | 'uncommitted' | 'unstaged' | 'staged' | 'commit' | 'last-turn'
export interface DiffOptions {
  source?: DiffSource
  /** Branch totals without file snapshots for the checkout badge. */
  statsOnly?: boolean
  repositoryRoot?: string | null
  baseBranch?: string | null
  commitSha?: string | null
  turnId?: string | null
  previousPath?: string
  entryId?: string
  expectedBaseRevision?: string | null
  expectedHeadRevision?: string | null
  /** Include complete, bounded text snapshots when the comparison can supply them. */
  includeContents?: boolean
  /** Reject details when the selected file changed after its summary was read. */
  expectedSnapshotId?: string
}

/** Shell and extension tools can write even when they report an error. */
export function affectsDiffSummary(event: Record<string, unknown>): boolean {
  if (event.type === 'tool_end') {
    if (event.skipped === true) return false
    return typeof event.toolName !== 'string' || !/^(read|glob|grep|ls|file_search|web_search|web_fetch)$/i.test(event.toolName)
  }
  return event.type === 'workspace:changed' || event.type === 'workspace:invalidated'
    || event.type === 'diff_update' || event.type === 'done'
}
