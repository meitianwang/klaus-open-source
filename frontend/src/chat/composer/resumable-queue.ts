export interface ResumableClientQueueRow {
  id: string
  pausedReason: string | null
  dispatching: boolean
  unconfirmed?: boolean
  item?: { followUpState?: string } | null
}

export interface ResumableClientQueueSnapshot {
  interrupted?: boolean
  rows: readonly ResumableClientQueueRow[]
}

export interface ResumableQueueSummary {
  /** Number of queued entries that can be resumed from an idle, empty composer. */
  count: number
  /** True when `clientQueueResume(sessionId, true)` can resume engine pending or interrupted/deliverable client rows. */
  canResumeQueue: boolean
  /** First non-unconfirmed delivery-failed client row to retry when no engine/interrupted/deliverable rows exist. */
  firstFailedRowId: string | null
}

export function isUnconfirmedQueueRow(row: ResumableClientQueueRow): boolean {
  return row.unconfirmed === true || row.item?.followUpState === 'unconfirmed'
}

/**
 * Count queued items that can be resumed when a conversation is idle and the composer is empty.
 *
 * Includes engine-owned pending items (such as Bot `readOnly` background wakeup entries and
 * unconsumed follow-ups left after a stop) as well as non-unconfirmed, non-dispatching client
 * queue rows. Excludes `unconfirmed` rows so an ambiguous delivery is never auto-resubmitted.
 */
export function summarizeResumableQueue(input: {
  running: boolean
  archived?: boolean
  enginePendingCount: number
  clientSnapshot: ResumableClientQueueSnapshot | null | undefined
}): ResumableQueueSummary {
  if (input.running || input.archived) {
    return { count: 0, canResumeQueue: false, firstFailedRowId: null }
  }
  const engineCount = Math.max(0, Math.floor(input.enginePendingCount || 0))
  const rows = input.clientSnapshot?.rows ?? []
  let interruptedOrReadyCount = 0
  let failedCount = 0
  let firstFailedRowId: string | null = null
  for (const row of rows) {
    if (row.dispatching || isUnconfirmedQueueRow(row)) continue
    if (row.pausedReason) {
      failedCount += 1
      if (!firstFailedRowId) firstFailedRowId = row.id
    } else {
      interruptedOrReadyCount += 1
    }
  }
  const count = engineCount + interruptedOrReadyCount + failedCount
  const canResumeQueue = engineCount > 0 || interruptedOrReadyCount > 0
  return {
    count,
    canResumeQueue,
    firstFailedRowId: canResumeQueue ? null : firstFailedRowId,
  }
}
