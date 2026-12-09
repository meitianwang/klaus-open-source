export type ApprovalReturnOrigin =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'new-chat' }

export interface ApprovalReturnBanner {
  readonly targetSessionId: string
  readonly origin: ApprovalReturnOrigin
}

/**
 * Window after switching into a conversation during which asynchronously
 * hydrated pending approvals (for example `restorePendingPermissions` arriving
 * right after an OS notification deep-link) still count as pre-existing wait
 * state rather than a newly arrived request during normal conversation work.
 */
export const APPROVAL_RETURN_HYDRATION_WINDOW_MS = 1500

interface PendingEntry {
  targetSessionId: string
  origin: ApprovalReturnOrigin
  switchedAtMs: number
  armed: boolean
  sawWaiting: boolean
  readyToReturn: boolean
}

function sameOriginTarget(origin: ApprovalReturnOrigin, targetSessionId: string): boolean {
  return origin.kind === 'session' && origin.sessionId === targetSessionId
}

/**
 * Tracks whether the user jumped out of an active conversation (or an unsent
 * new-chat draft) specifically to handle a parked approval or question in
 * another conversation, and surfaces a non-intrusive one-click return banner
 * once all parked requests in that destination conversation are resolved.
 */
export class ApprovalReturnTracker {
  private entry: PendingEntry | null = null

  beginSwitch(params: {
    fromSessionId: string | null
    fromHasNewChatDraft?: boolean
    toSessionId: string
    targetWaitingCount: number
    nowMs?: number
  }): void {
    const { fromSessionId, fromHasNewChatDraft = false, toSessionId, targetWaitingCount, nowMs = Date.now() } = params
    if (!toSessionId || fromSessionId === toSessionId) return

    let origin: ApprovalReturnOrigin | null = null
    if (this.entry && this.entry.armed && this.entry.targetSessionId === fromSessionId) {
      // Chained jump across multiple waiting conversations (A -> B -> C) preserves A as the return destination.
      origin = this.entry.origin
    } else if (fromSessionId) {
      origin = { kind: 'session', sessionId: fromSessionId }
    } else if (fromHasNewChatDraft) {
      origin = { kind: 'new-chat' }
    }

    if (!origin || sameOriginTarget(origin, toSessionId)) {
      this.entry = null
      return
    }

    const waitingNow = targetWaitingCount > 0
    this.entry = {
      targetSessionId: toSessionId,
      origin,
      switchedAtMs: nowMs,
      armed: waitingNow,
      sawWaiting: waitingNow,
      readyToReturn: false,
    }
  }

  observeWaitCount(sessionId: string | null, waitingCount: number, nowMs: number = Date.now()): void {
    const cur = this.entry
    if (!cur || !sessionId || cur.targetSessionId !== sessionId) return

    if (waitingCount > 0) {
      if (!cur.armed) {
        if (nowMs - cur.switchedAtMs > APPROVAL_RETURN_HYDRATION_WINDOW_MS) return
        cur.armed = true
      }
      cur.sawWaiting = true
      cur.readyToReturn = false
      return
    }

    if (cur.armed && cur.sawWaiting) {
      cur.readyToReturn = true
    }
  }

  clear(): void {
    this.entry = null
  }

  clearIfTarget(sessionId: string | null | undefined): void {
    if (!sessionId || !this.entry) return
    if (this.entry.targetSessionId === sessionId) {
      this.entry = null
    }
  }

  visibleBanner(params: {
    activeSessionId: string | null
    activeWaitingCount: number
    availableSessionIds: ReadonlySet<string>
    nowMs?: number
  }): ApprovalReturnBanner | null {
    const { activeSessionId, activeWaitingCount, availableSessionIds, nowMs = Date.now() } = params
    this.observeWaitCount(activeSessionId, activeWaitingCount, nowMs)
    const cur = this.entry
    if (!cur || !cur.armed || !cur.readyToReturn) return null
    if (!activeSessionId || cur.targetSessionId !== activeSessionId) return null
    if (activeWaitingCount > 0) return null
    if (cur.origin.kind === 'session' && !availableSessionIds.has(cur.origin.sessionId)) {
      this.entry = null
      return null
    }
    return {
      targetSessionId: cur.targetSessionId,
      origin: cur.origin,
    }
  }
}
