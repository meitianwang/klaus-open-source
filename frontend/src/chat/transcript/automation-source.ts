// Provenance caption for a user row the scheduler authored on the user's behalf.
//
// A scheduled run sends its prompt through the host: no composer typed it, so the
// bubble carries a display snapshot (`localRender`) with `origin: 'automation'`
// and the task identity. The transcript shows one small caption line above that
// bubble — the same shape as the delegation label row — so a reopened run still
// reads as machine-triggered rather than as something the user typed.

/** The display-snapshot fields a scheduled send stamps onto its user row. */
export interface AutomationSource {
  origin: 'automation'
  taskName?: string
  taskId?: string
  runId?: number
  triggerType?: string
}

export function automationSourceFromLocalRender(localRender: unknown): AutomationSource | null {
  if (!localRender || typeof localRender !== 'object' || Array.isArray(localRender)) return null
  const render = localRender as { origin?: unknown }
  if (render.origin !== 'automation') return null
  return localRender as AutomationSource
}

/**
 * `Scheduled task · Daily report`, or the bare scheduled label when the snapshot
 * carries no task name. Null for every row a human (or a friend, or a channel)
 * authored: the caption is provenance, not decoration.
 */
export function automationMessageLabel(localRender: unknown, scheduledLabel: string): string | null {
  const source = automationSourceFromLocalRender(localRender)
  if (!source) return null
  const taskName = String(source.taskName ?? '').trim()
  return taskName ? `${scheduledLabel} · ${taskName}` : scheduledLabel
}

/** The display-snapshot fields an external messaging channel stamps onto its user row. */
export interface ChannelMessageSource {
  origin: 'channel'
  channelId?: string
  channelName?: string
  chatType?: string
  senderLabel?: string
}

export function channelSourceFromLocalRender(localRender: unknown): ChannelMessageSource | null {
  if (!localRender || typeof localRender !== 'object' || Array.isArray(localRender)) return null
  const render = localRender as { origin?: unknown }
  if (render.origin !== 'channel') return null
  return localRender as ChannelMessageSource
}

/**
 * `From WeChat` / `来自 WeChat`, or `From Feishu · Alice` when a distinct human
 * sender label accompanies the channel snapshot. Null for composer-authored rows.
 */
export function channelMessageLabel(localRender: unknown, channelLabelTemplate: string): string | null {
  const source = channelSourceFromLocalRender(localRender)
  if (!source) return null
  const channelName = String(source.channelName || source.channelId || '').trim()
  if (!channelName) return null
  const base = channelLabelTemplate.includes('{channel}')
    ? channelLabelTemplate.replace('{channel}', channelName)
    : `${channelLabelTemplate} ${channelName}`
  const sender = String(source.senderLabel ?? '').trim()
  return sender ? `${base} · ${sender}` : base
}

/** The display-snapshot fields a Bot Needs You reply stamps onto its user row. */
export interface BotNeedsYouReplySource {
  origin: 'bot-needs-you'
  itemTitle?: string
  itemId?: string
}

export function botNeedsYouReplySourceFromLocalRender(localRender: unknown): BotNeedsYouReplySource | null {
  if (!localRender || typeof localRender !== 'object' || Array.isArray(localRender)) return null
  const render = localRender as { origin?: unknown }
  if (render.origin !== 'bot-needs-you') return null
  return localRender as BotNeedsYouReplySource
}

/**
 * `Reply · Confirm release` / `回复 · 确认发布` above a user reply bubble
 * dispatched from a Bot Needs You card. Returns null when no item title is
 * present or for rows authored outside that surface.
 */
export function botNeedsYouReplyLabel(localRender: unknown, replyLabel: string): string | null {
  const source = botNeedsYouReplySourceFromLocalRender(localRender)
  if (!source) return null
  const itemTitle = String(source.itemTitle ?? '').trim()
  if (!itemTitle) return null
  return `${replyLabel} · ${itemTitle}`
}
