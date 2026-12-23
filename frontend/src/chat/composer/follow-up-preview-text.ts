import {
  isBotWorkerWakeupEnvelope,
  isBotWorkerWakeupMessage,
  parseDelegationEnvelope,
  stripTrailingHostSystemReminders,
} from '../../../../contracts/thread-delegation'
import { parseSelectedTextEnvelope } from '../../../../contracts/selected-text-envelope'
import { ttCount } from '../../app/i18n'
import { followUpExtText, type FollowUpQueueExtKey } from '../../i18n/follow-up-queue-messages'
import type { QueueSnapshotEvent } from '../engine-events'
import {
  clampQueueCharacters,
  collapseQueuePreviewLine,
  MAX_QUEUE_PREVIEW_CHARS,
} from './follow-up-line-collapse'

export { collapseQueuePreviewLine, MAX_QUEUE_PREVIEW_CHARS }

const MAX_WAKEUP_TITLE_CHARS = 56

const ZH_WORKER_WAKEUP_HEAD_RE = /^任务「([^\r\n」]+)」(已完成本轮处理|因模型额度或限流暂时挂起等待|执行出错|正在等待你的确认)/u
const EN_WORKER_WAKEUP_HEAD_RE = /^Task "([^\r\n"]+)" (completed this turn|is paused waiting for usage or rate limits to reset|encountered an error|is waiting for your confirmation)/u
const ZH_WORKER_BATCH_HEAD_RE = /^以下\s*(\d+)\s*个后台任务/u
const EN_WORKER_BATCH_HEAD_RE = /^The following\s+(\d+)\s+background tasks\b/i

export interface EngineFollowUpRow {
  id: string
  text: string
  fullText?: string
  reserved: boolean
  removable?: boolean
  /** True when `summary` or `selectionCount` describes the row instead of markdown `text`. */
  summaryOnly?: true
  /** Preformatted single-line summary (e.g. background wakeup status or delegated selection summary). */
  summary?: string
  /** How many quoted selections a summary-only row carries. */
  selectionCount?: number
  /** Suppress the hover/focus full-message popover for internal background status rows. */
  previewDisabled?: true
}

function clampWakeupTitle(rawTitle: string): string {
  const clean = rawTitle.replace(/\s+/g, ' ').trim()
  return clampQueueCharacters(clean, MAX_WAKEUP_TITLE_CHARS)
}

/**
 * Format an internal Bot background wakeup (`botWorkerWakeup`) into a compact,
 * single-line plain-text status summary without exposing raw envelopes or long reports.
 */
export function formatBotWakeupQueueSummary(wakeupInput: string): string {
  const body = stripTrailingHostSystemReminders(typeof wakeupInput === 'string' ? wakeupInput : '').trim()
  if (!body) return followUpExtText('follow_up_wakeup_generic')

  const zhBatch = ZH_WORKER_BATCH_HEAD_RE.exec(body)
  if (zhBatch?.[1]) {
    return followUpExtText('follow_up_wakeup_subtask_batch').replace('{count}', zhBatch[1])
  }
  const enBatch = EN_WORKER_BATCH_HEAD_RE.exec(body)
  if (enBatch?.[1]) {
    return followUpExtText('follow_up_wakeup_subtask_batch').replace('{count}', enBatch[1])
  }

  const zhMatch = ZH_WORKER_WAKEUP_HEAD_RE.exec(body)
  if (zhMatch?.[1] && zhMatch[2]) {
    const title = clampWakeupTitle(zhMatch[1])
    const kindKey: FollowUpQueueExtKey = zhMatch[2] === '已完成本轮处理'
      ? 'follow_up_wakeup_subtask_done'
      : zhMatch[2] === '执行出错'
        ? 'follow_up_wakeup_subtask_failed'
        : zhMatch[2] === '正在等待你的确认'
          ? 'follow_up_wakeup_subtask_needs_you'
          : 'follow_up_wakeup_subtask_usage_limit'
    return followUpExtText(kindKey).replace('{title}', title)
  }

  const enMatch = EN_WORKER_WAKEUP_HEAD_RE.exec(body)
  if (enMatch?.[1] && enMatch[2]) {
    const title = clampWakeupTitle(enMatch[1])
    const kindKey: FollowUpQueueExtKey = enMatch[2] === 'completed this turn'
      ? 'follow_up_wakeup_subtask_done'
      : enMatch[2] === 'encountered an error'
        ? 'follow_up_wakeup_subtask_failed'
        : enMatch[2] === 'is waiting for your confirmation'
          ? 'follow_up_wakeup_subtask_needs_you'
          : 'follow_up_wakeup_subtask_usage_limit'
    return followUpExtText(kindKey).replace('{title}', title)
  }

  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>
      if (typeof parsed?.followupCheckId === 'string' && typeof parsed?.title === 'string' && parsed.title.trim()) {
        return followUpExtText('follow_up_wakeup_followup_check').replace('{title}', clampWakeupTitle(parsed.title))
      }
      if (typeof parsed?.task === 'string' && parsed.task.trim()) {
        const key: FollowUpQueueExtKey = parsed.status === 'failed'
          ? 'follow_up_wakeup_scheduled_failed'
          : 'follow_up_wakeup_scheduled_done'
        return followUpExtText(key).replace('{title}', clampWakeupTitle(parsed.task))
      }
    } catch {
      // Fall through to generic wakeup label when JSON is malformed.
    }
  }

  return followUpExtText('follow_up_wakeup_generic')
}

export function engineRowPreview(modelText: string): { text: string; summaryOnly: boolean; selectionCount: number } {
  const parsed = parseSelectedTextEnvelope(modelText)
  if (!parsed) return { text: modelText, summaryOnly: false, selectionCount: 0 }
  const request = parsed.message.trim()
  const selectionCount = parsed.selectedTextAttachments.length
  if (request) return { text: request, summaryOnly: false, selectionCount }
  return { text: '', summaryOnly: true, selectionCount }
}

export function engineFollowUpRows(
  snapshot: Pick<QueueSnapshotEvent, 'status' | 'items'> | undefined,
  hidden?: ReadonlySet<string>,
): EngineFollowUpRow[] {
  if (snapshot?.status !== 'authoritative') return []
  return snapshot.items.flatMap<EngineFollowUpRow>(row => {
    const message = row.message
    if (!message?.uuid || message.agentId || message.agent_id || message.isMeta || message.is_meta
      || message.mode === 'task-notification' || !['pending', 'reserved'].includes(String(row.state))) return []
    if (hidden?.has(message.uuid)) return []

    const value = message.value
    const joined = typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => {
      const block = part as { type?: string; text?: string; mimeType?: string; harnessEnvelope?: string }
      if (block?.harnessEnvelope === 'system-reminder') return ''
      if (block?.type === 'text') return block.text === '<!-- klaus-steered-message -->' ? '' : block.text || ''
      if (block?.type === 'image') return '[Image]'
      if (block?.type === 'document') return '[Document]'
      return ''
    }).filter(Boolean).join('\n') : ''

    const cleanedJoined = stripTrailingHostSystemReminders(joined)
    const text = cleanedJoined.trim()
    if (!text) return []

    const envelope = parseDelegationEnvelope(text)
    const displayMetadata = message.displayMetadata && typeof message.displayMetadata === 'object' && !Array.isArray(message.displayMetadata)
      ? message.displayMetadata
      : undefined
    const isWakeup = displayMetadata?.botWorkerWakeup === true
      || isBotWorkerWakeupEnvelope(envelope)
      || isBotWorkerWakeupMessage(text, displayMetadata)

    if (isWakeup) {
      return [{
        id: message.uuid,
        text: '',
        fullText: '',
        reserved: row.state === 'reserved',
        removable: false,
        summaryOnly: true,
        summary: formatBotWakeupQueueSummary(envelope?.input ?? cleanedJoined),
        previewDisabled: true,
      }]
    }

    const canRemove = row.state === 'pending' && row.mutable === true
    if (message.delivery === 'delegation' || envelope !== null) {
      const delegationBody = envelope?.input ?? cleanedJoined
      const preview = engineRowPreview(delegationBody)
      if (preview.summaryOnly) {
        return [{
          id: message.uuid,
          text: '',
          fullText: '',
          reserved: row.state === 'reserved',
          ...(canRemove ? { removable: true } : {}),
          summaryOnly: true,
          selectionCount: preview.selectionCount,
          summary: followUpExtText('follow_up_delegation_prefix').replace(
            '{text}',
            ttCount('follow_up_summary_selections', preview.selectionCount),
          ),
        }]
      }
      const singleLine = collapseQueuePreviewLine(preview.text)
      const prefixed = collapseQueuePreviewLine(
        followUpExtText('follow_up_delegation_prefix').replace('{text}', singleLine),
      )
      return [{
        id: message.uuid,
        text: prefixed,
        fullText: preview.text.trim(),
        reserved: row.state === 'reserved',
        ...(canRemove ? { removable: true } : {}),
      }]
    }

    // Keep UNTRIMMED `cleanedJoined` for selected-text parsing so quote-only
    // envelopes preserve their trailing newline request separator.
    const preview = engineRowPreview(cleanedJoined)
    if (preview.summaryOnly) {
      return [{
        id: message.uuid,
        text: '',
        reserved: row.state === 'reserved',
        ...(canRemove ? { removable: true } : {}),
        summaryOnly: true,
        selectionCount: preview.selectionCount,
      }]
    }

    const singleLine = collapseQueuePreviewLine(preview.text)
    return [{
      id: message.uuid,
      text: singleLine,
      fullText: preview.text.trim(),
      reserved: row.state === 'reserved',
      ...(canRemove ? { removable: true } : {}),
    }]
  })
}
