import type { BotDetail, BotGroupSummary } from '../../../../shared/bots'

export type BotRailActiveTarget =
  | { kind: 'bot'; botId: string }
  | { kind: 'group'; groupId: string }

export interface BotsRailClickDecisionInput {
  alreadyOnBots: boolean
  activeTarget: BotRailActiveTarget | null
  activeBotId: string | null
  activeGroupId: string | null
  bots: readonly Pick<BotDetail, 'id'>[]
  groups: readonly Pick<BotGroupSummary, 'id'>[]
  attnGroupId: string | null
  attnBotId: string | null
}

export type BotsRailClickDecision =
  | { kind: 'group'; groupId: string }
  | { kind: 'bot'; botId: string; openHomeTab: boolean }

/**
 * Choose which Bot surface the primary rail "Bots" button should open.
 *
 * - Returning from another rail section (`!alreadyOnBots`): restore the user's
 *   last active Bot surface (group room or individual Bot) first, so unread badges
 *   on unrelated Bots or groups do not hijack the user away from their active room.
 * - Clicking while already on the Bots rail (`alreadyOnBots`): cycle to the next
 *   attention-needing group or Bot, falling back to the current target.
 */
export function resolveBotsRailClickTarget(input: BotsRailClickDecisionInput): BotsRailClickDecision {
  const target = input.activeTarget
  const activeTargetGroupId =
    target?.kind === 'group' && input.groups.some(g => g.id === target.groupId)
      ? target.groupId
      : null
  const activeTargetBotId =
    target?.kind === 'bot' && input.bots.some(b => b.id === target.botId)
      ? target.botId
      : null
  const activeGroupValidId =
    input.activeGroupId && input.groups.some(g => g.id === input.activeGroupId)
      ? input.activeGroupId
      : null

  if (!input.alreadyOnBots) {
    if (activeTargetGroupId) {
      return { kind: 'group', groupId: activeTargetGroupId }
    }
    if (activeTargetBotId) {
      return { kind: 'bot', botId: activeTargetBotId, openHomeTab: false }
    }
    if (input.attnGroupId) {
      return { kind: 'group', groupId: input.attnGroupId }
    }
    if (input.attnBotId) {
      return { kind: 'bot', botId: input.attnBotId, openHomeTab: true }
    }
    if (input.activeBotId && input.bots.some(b => b.id === input.activeBotId)) {
      return { kind: 'bot', botId: input.activeBotId, openHomeTab: false }
    }
    if (activeGroupValidId) {
      return { kind: 'group', groupId: activeGroupValidId }
    }
    return { kind: 'bot', botId: input.bots[0]?.id ?? 'default', openHomeTab: false }
  }

  if (input.attnGroupId) {
    return { kind: 'group', groupId: input.attnGroupId }
  }
  if (input.attnBotId) {
    return { kind: 'bot', botId: input.attnBotId, openHomeTab: true }
  }
  if (activeTargetGroupId) {
    return { kind: 'group', groupId: activeTargetGroupId }
  }
  const fallbackBotId = input.activeBotId ?? input.bots[0]?.id ?? 'default'
  return { kind: 'bot', botId: fallbackBotId, openHomeTab: false }
}

export interface GroupScrollSyncInput {
  enteringGroup: boolean
  stickToBottom: boolean
  pendingPrependScrollHeight: number | null
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface GroupScrollSyncResult {
  nextStickToBottom: boolean
  nextScrollTop: number | null
  consumePrepend: boolean
  needsSettlingFrame: boolean
}

/**
 * Pure scroll reconciliation rule for BotGroupRoom:
 * - Entering or switching into a visible group room always resets stick-to-bottom
 *   synchronously before positioning (fixing both the useEffect-after-useLayoutEffect
 *   race and same-group re-entry keeping a stale false flag).
 * - Prepending earlier history preserves the user's viewport anchor instead of
 *   snapping back to the bottom.
 * - When the container has not yet been laid out (`scrollHeight <= 0` or
 *   `clientHeight <= 0`), requests a settling frame / ResizeObserver pass rather
 *   than treating `scrollTop = 0` as settled.
 */
export function computeGroupScrollSync(input: GroupScrollSyncInput): GroupScrollSyncResult {
  if (input.enteringGroup) {
    const laidOut = input.scrollHeight > 0 && input.clientHeight > 0
    return {
      nextStickToBottom: true,
      nextScrollTop: laidOut ? input.scrollHeight : null,
      consumePrepend: true,
      needsSettlingFrame: true,
    }
  }
  if (input.pendingPrependScrollHeight !== null) {
    const delta = Math.max(0, input.scrollHeight - input.pendingPrependScrollHeight)
    return {
      nextStickToBottom: input.stickToBottom,
      nextScrollTop: input.scrollTop + delta,
      consumePrepend: true,
      needsSettlingFrame: false,
    }
  }
  if (input.stickToBottom) {
    const laidOut = input.scrollHeight > 0 && input.clientHeight > 0
    return {
      nextStickToBottom: true,
      nextScrollTop: laidOut ? input.scrollHeight : null,
      consumePrepend: false,
      needsSettlingFrame: !laidOut,
    }
  }
  return {
    nextStickToBottom: false,
    nextScrollTop: null,
    consumePrepend: false,
    needsSettlingFrame: false,
  }
}

/** Distance-from-bottom threshold used to keep auto-scroll pinned during updates. */
export const GROUP_STICK_TO_BOTTOM_PX = 72
export const GROUP_JUMP_BOTTOM_PX = 140

export function computeGroupScrollMetrics(el: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): { valid: boolean; stickToBottom: boolean; showJumpBottom: boolean } {
  if (el.clientHeight <= 0 || el.scrollHeight <= 0) {
    return { valid: false, stickToBottom: true, showJumpBottom: false }
  }
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight
  return {
    valid: true,
    stickToBottom: dist < GROUP_STICK_TO_BOTTOM_PX,
    showJumpBottom: dist > GROUP_JUMP_BOTTOM_PX,
  }
}
