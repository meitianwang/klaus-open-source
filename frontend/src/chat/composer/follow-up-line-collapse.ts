import { stripTrailingHostSystemReminders } from '../../../../contracts/thread-delegation'

export const MAX_QUEUE_PREVIEW_CHARS = 200

const HORIZONTAL_RULE_LINE_RE = /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/
const GFM_TABLE_DELIMITER_LINE_RE = /^\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)+\s*\|?$/
const CODE_FENCE_LINE_RE = /^(?:`{3,}|~{3,})/
const PIPE_TABLE_ROW_RE = /^\|.*\|$/

export function clampQueueCharacters(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  if (maxChars <= 1) return value.slice(0, maxChars)
  let prefix = value.slice(0, maxChars - 1).trimEnd()
  const backticks = (prefix.match(/`/g) || []).length
  if (backticks % 2 === 1) {
    prefix = prefix.length + 2 <= maxChars ? `${prefix}\`` : `${prefix.slice(0, Math.max(0, maxChars - 2)).trimEnd()}\``
  }
  return `${prefix}…`
}

/**
 * Collapse multi-line Markdown (including horizontal rules, GFM pipe tables,
 * code fences, and blank lines) into a safe single-line preview capped at
 * `maxChars`, while leaving ordinary single-line inputs intact.
 */
export function collapseQueuePreviewLine(rawText: string, maxChars = MAX_QUEUE_PREVIEW_CHARS): string {
  if (typeof rawText !== 'string') return ''
  const stripped = stripTrailingHostSystemReminders(rawText).replace(/\r\n?/g, '\n')
  if (!stripped.includes('\n')) {
    const trimmed = stripped.trim()
    if (!trimmed || HORIZONTAL_RULE_LINE_RE.test(trimmed)) return ''
    return clampQueueCharacters(trimmed, maxChars)
  }

  const rawLines = stripped.split('\n')
  const hasTableDelimiter = rawLines.some(line => GFM_TABLE_DELIMITER_LINE_RE.test(line.trim()))
  const segments: string[] = []

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim()
    if (!trimmed) continue
    if (HORIZONTAL_RULE_LINE_RE.test(trimmed)) continue
    if (GFM_TABLE_DELIMITER_LINE_RE.test(trimmed)) continue
    if (CODE_FENCE_LINE_RE.test(trimmed)) continue

    let normalized = trimmed
    if (PIPE_TABLE_ROW_RE.test(normalized) || (hasTableDelimiter && normalized.includes('|'))) {
      normalized = normalized
        .replace(/^\|+|\|+$/g, '')
        .split('|')
        .map(cell => cell.trim())
        .filter(Boolean)
        .join(' · ')
    } else if (i > 0 || !normalized.includes('@')) {
      normalized = normalized
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s*/, '')
        .replace(/^[-*+]\s+/, '')
    }

    normalized = normalized.replace(/\s+/g, ' ').trim()
    if (!normalized) continue
    segments.push(normalized)
    if (segments.join(' ').length >= maxChars + 32) break
  }

  const joined = segments.join(' ').replace(/\s+/g, ' ').trim()
  return clampQueueCharacters(joined, maxChars)
}
