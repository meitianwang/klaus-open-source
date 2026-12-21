import type { Node as DocumentNode } from 'prosemirror-model'
import {
  composerDocumentSchema,
  restoreComposerDocument,
  snapshotComposerDocument,
  type ComposerDocumentSnapshot,
} from './document-model'

export interface PolishTokenRecord {
  placeholder: string
  label: string
  attrs: Record<string, unknown>
}

export interface PolishPayload {
  text: string
  prefix: string
  tokens: PolishTokenRecord[]
  tokenHints: Array<{ placeholder: string; label: string }>
  hasProse: boolean
}

export type PolishReconstructResult =
  | { ok: true; snapshot: ComposerDocumentSnapshot; text: string }
  | { ok: false; errorCode: 'empty_draft' | 'no_change' | 'tokens_changed' | 'invalid_response' }

function describeToken(attrs: Record<string, unknown>): string {
  const data = attrs.data && typeof attrs.data === 'object' ? attrs.data as Record<string, unknown> : null
  const kind = typeof data?.kind === 'string' ? data.kind : 'reference'
  const rawLabel = typeof attrs.label === 'string' && attrs.label.trim()
    ? attrs.label.trim()
    : typeof data?.name === 'string' && data.name.trim()
      ? data.name.trim()
      : typeof attrs.value === 'string'
        ? attrs.value.trim()
        : ''
  const label = rawLabel.replace(/\s+/g, ' ').slice(0, 120)
  return label ? `${kind}: ${label}` : kind
}

function choosePlaceholderPrefix(source: string): string {
  let prefix = 'KLS_REF_'
  while (source.includes(`[[${prefix}`)) prefix += 'X'
  return prefix
}

function extractNodeText(
  node: DocumentNode,
  nextPlaceholder: (attrs: Record<string, unknown>) => string,
): string {
  if (node.isText) return node.text || ''
  if (node.type.name === 'hard_break') return '\n'
  if (node.type.name === 'composer_token') {
    return nextPlaceholder(node.attrs as Record<string, unknown>)
  }
  const parts: string[] = []
  node.forEach(child => {
    parts.push(extractNodeText(child, nextPlaceholder))
  })
  return parts.join(node.isTextblock ? '' : '\n\n')
}

/**
 * Extracts editable prose from a composer snapshot while replacing every
 * atomic inline token (file pills, quotes, browser tabs, commands, etc.) with
 * a unique collision-free placeholder so the model cannot damage token data.
 */
export function extractPolishPayload(snapshot: ComposerDocumentSnapshot): PolishPayload {
  const document = restoreComposerDocument(snapshot)
  if (!document) {
    return { text: '', prefix: 'KLS_REF_', tokens: [], tokenHints: [], hasProse: false }
  }
  const serialized = JSON.stringify(snapshot)
  const prefix = choosePlaceholderPrefix(serialized)
  const tokens: PolishTokenRecord[] = []
  const tokenHints: Array<{ placeholder: string; label: string }> = []
  const nextPlaceholder = (attrs: Record<string, unknown>) => {
    const placeholder = `[[${prefix}${tokens.length}]]`
    const label = describeToken(attrs)
    const clonedAttrs = JSON.parse(JSON.stringify(attrs)) as Record<string, unknown>
    tokens.push({ placeholder, label, attrs: clonedAttrs })
    tokenHints.push({ placeholder, label })
    return placeholder
  }
  const blocks: string[] = []
  let proseText = ''
  document.forEach(child => {
    if (child.type.name === 'code_block') {
      const lang = typeof child.attrs.params === 'string' ? child.attrs.params : ''
      const code = child.textContent
      blocks.push(`\`\`\`${lang}\n${code}\n\`\`\``)
      proseText += code
      return
    }
    const block = extractNodeText(child, nextPlaceholder)
    blocks.push(block)
    proseText += stripPlaceholders(block, prefix)
  })
  const text = blocks.join('\n\n')
  const hasProse = proseText.trim().length > 0
  return { text, prefix, tokens, tokenHints, hasProse }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripPlaceholders(value: string, prefix: string): string {
  const pattern = new RegExp(`\\[\\[${escapeRegExp(prefix)}\\d+\\]\\]`, 'g')
  return value.replace(pattern, '')
}

function normalizeForComparison(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim()
}

/**
 * Validates that every original token placeholder survived verbatim exactly
 * once with no invented placeholders, then rebuilds a valid ProseMirror
 * document snapshot carrying the exact original token attributes.
 */
export function reconstructPolishedDocument(
  payload: PolishPayload,
  rawOutput: string,
): PolishReconstructResult {
  const normalizedRaw = normalizeForComparison(rawOutput)
  if (!normalizedRaw) return { ok: false, errorCode: 'invalid_response' }
  const normalizedOriginal = normalizeForComparison(payload.text)
  const outerFenceMatch = !normalizedOriginal.includes('```')
    ? normalizedRaw.match(/^```(?:text|markdown|md|plain|plaintext)?[ \t]*\n([\s\S]*?)\n```$/i)
    : null
  const normalized = outerFenceMatch && !outerFenceMatch[1].includes('```')
    ? normalizeForComparison(outerFenceMatch[1])
    : normalizedRaw
  if (!normalized) return { ok: false, errorCode: 'invalid_response' }
  if (normalized === normalizedOriginal) {
    return { ok: false, errorCode: 'no_change' }
  }

  const placeholderRe = new RegExp(`\\[\\[${escapeRegExp(payload.prefix)}\\d+\\]\\]`, 'g')
  const expected = new Map(payload.tokens.map(token => [token.placeholder, token]))
  const seenCounts = new Map<string, number>()
  for (const match of normalized.matchAll(placeholderRe)) {
    const tokenText = match[0]
    if (!expected.has(tokenText)) return { ok: false, errorCode: 'tokens_changed' }
    seenCounts.set(tokenText, (seenCounts.get(tokenText) ?? 0) + 1)
  }
  for (const token of payload.tokens) {
    if (seenCounts.get(token.placeholder) !== 1) {
      return { ok: false, errorCode: 'tokens_changed' }
    }
  }

  const paragraphNodes: DocumentNode[] = []
  let restoredTokenCount = 0
  const appendProseChunk = (chunk: string) => {
    const children: DocumentNode[] = []
    const appendLine = (line: string) => {
      if (!line) return
      let cursor = 0
      placeholderRe.lastIndex = 0
      for (let match = placeholderRe.exec(line); match; match = placeholderRe.exec(line)) {
        if (match.index > cursor) {
          children.push(composerDocumentSchema.text(line.slice(cursor, match.index)))
        }
        const record = expected.get(match[0])!
        children.push(composerDocumentSchema.nodes.composer_token.create(record.attrs))
        restoredTokenCount += 1
        cursor = match.index + match[0].length
      }
      if (cursor < line.length) {
        children.push(composerDocumentSchema.text(line.slice(cursor)))
      }
    }
    const lines = chunk.split('\n')
    for (const [index, line] of lines.entries()) {
      if (index > 0) children.push(composerDocumentSchema.nodes.hard_break.create())
      appendLine(line)
    }
    paragraphNodes.push(composerDocumentSchema.nodes.paragraph.create(null, children))
  }
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)\n```/g
  let blockCursor = 0
  for (const match of normalized.matchAll(fenceRe)) {
    const start = match.index ?? 0
    const before = normalized.slice(blockCursor, start).trim()
    if (before) {
      for (const chunk of before.split(/\n{2,}/)) appendProseChunk(chunk)
    }
    const lang = match[1].trim()
    const code = match[2]
    const codeNode = composerDocumentSchema.nodes.code_block.create(
      lang ? { params: lang } : null,
      code ? composerDocumentSchema.text(code) : null,
    )
    paragraphNodes.push(codeNode)
    blockCursor = start + match[0].length
  }
  const tail = normalized.slice(blockCursor).trim()
  if (tail) {
    for (const chunk of tail.split(/\n{2,}/)) appendProseChunk(chunk)
  }
  if (restoredTokenCount !== payload.tokens.length) {
    return { ok: false, errorCode: 'tokens_changed' }
  }

  try {
    const doc = composerDocumentSchema.nodes.doc.create(
      null,
      paragraphNodes.length ? paragraphNodes : [composerDocumentSchema.nodes.paragraph.create()],
    )
    const snapshot = snapshotComposerDocument(doc)
    return { ok: true, snapshot, text: normalized }
  } catch {
    return { ok: false, errorCode: 'invalid_response' }
  }
}

export function polishErrorMessageKey(code: string): string {
  switch (code) {
    case 'empty_draft': return 'draft_polish_empty'
    case 'draft_too_long': return 'draft_polish_too_long'
    case 'engine_unavailable': return 'draft_polish_engine_unavailable'
    case 'model_unavailable': return 'draft_polish_model_unavailable'
    case 'model_auth_failed': return 'draft_polish_model_auth_failed'
    case 'rate_limited': return 'draft_polish_rate_limited'
    case 'timeout': return 'draft_polish_timeout'
    case 'tokens_changed': return 'draft_polish_tokens_changed'
    case 'no_change': return 'draft_polish_no_change'
    case 'invalid_response': return 'draft_polish_invalid_response'
    default: return 'draft_polish_failed'
  }
}
