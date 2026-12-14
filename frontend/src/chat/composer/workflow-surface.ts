/** Cloned side composers accept messages and attachments without main workflow controls. */
export function removeSideWorkflowControls(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('#side-slash-menu, #side-composer-plus-menu, #side-composer-plus-submenu, #side-action-dots-host, #side-device-availability, #side-worktree-availability, #side-approval-return-bar, #side-spec-banner, #side-goal-indicator, #side-planning-input-panel, #side-planning-decision-panel, #side-plan-mode-badge, #side-execution-mode-select, #side-goal-mode-badge, #side-spec-mode-badge')
    .forEach(element => element.remove())
}

export interface GoalSurfaceSession {
  role?: string
  archived?: boolean
  threadSource?: string | null
  botRole?: string | null
  goalPursuitEligible?: boolean
  friendGroupId?: string | null
  hostMetadata?: { threadSource?: string; botRole?: string; botCoordinatorId?: string; friendTask?: unknown }
}

export function isBotCoordinatorSessionRecord(session: GoalSurfaceSession | null | undefined): boolean {
  if (!session) return false
  if (session.threadSource === 'automation' || session.hostMetadata?.threadSource === 'automation') return false
  if (session.threadSource === 'bot' || session.hostMetadata?.threadSource === 'bot') return true
  if (session.botRole || session.hostMetadata?.botRole) return true
  return typeof session.hostMetadata?.botCoordinatorId === 'string' && session.hostMetadata.botCoordinatorId.trim().length > 0
}

/** Execution modes (orchestrate/parallel) belong to direct worker chats, never Bot coordinators. */
export function executionModeSurfaceEligible(session: GoalSurfaceSession | null | undefined, isBotSession = false): boolean {
  return !isBotSession && !isBotCoordinatorSessionRecord(session)
}

/** Plan/Spec mode belongs to direct execution chats, never Bot coordinators. */
export function planSurfaceEligible(session: GoalSurfaceSession | null | undefined, isBotSession = false): boolean {
  return !isBotSession && !isBotCoordinatorSessionRecord(session)
}

/** Existing local goals keep controls that can stop or clear their work. */
export function goalSurfaceControlsAvailable(session: GoalSurfaceSession | null | undefined, externalChannel: boolean, isBotSession = false): boolean {
  return !externalChannel && !isBotSession && !isBotCoordinatorSessionRecord(session) && session?.role !== 'side_task' && session?.archived !== true && session?.threadSource !== 'automation'
}

/** Pursuit is confined to ordinary conversations and never extends a bounded task. */
export function goalSurfaceEligible(session: GoalSurfaceSession | null | undefined, externalChannel: boolean, isBotSession = false): boolean {
  return goalSurfaceControlsAvailable(session, externalChannel, isBotSession) && session?.goalPursuitEligible !== false && session?.threadSource !== 'friend'
    && session?.hostMetadata?.threadSource !== 'friend' && !session?.hostMetadata?.friendTask && !session?.friendGroupId
}
