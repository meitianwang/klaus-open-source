// Shared contract for the `::created-thread{…}` inline directive.
//
// The host tells the model to emit this line in its final response
// (`threadCoordinationDirective` in main/services/session-init.ts, and the
// `create_thread` tool description); the renderer parses it into a clickable card
// that opens the conversation just created (`postProcessHtml` in
// frontend/src/chat/transcript/TranscriptView.tsx). The syntax therefore has to be
// spelled the same way on both sides, which is why it lives here rather than being
// duplicated as a literal in each — the same reason `thread-delegation.ts` exists.
//
// The directive is deliberately NOT a general-purpose templating feature. It is
// one name with one or two attributes, parsed from model-authored text, which is
// untrusted input: everything that does not match exactly is left alone as visible
// text. Swallowing text the model wrote is worse than showing a directive that did
// not parse.

/** The directive name, without the `::` prefix. */
export const CREATED_THREAD_DIRECTIVE = 'created-thread'

/** The full directive prefix, used for scanning raw text. */
export const CREATED_THREAD_PREFIX = `::${CREATED_THREAD_DIRECTIVE}`

/** The required attribute naming the created conversation. */
export const CREATED_THREAD_ID_ATTRIBUTE = 'threadId'

/** Optional attribute naming the remote computer that owns the created conversation. */
export const CREATED_THREAD_HOST_ID_ATTRIBUTE = 'hostId'

/** A directive recognized in a line of model output. */
export interface CreatedThreadDirective {
  /** The conversation to open. */
  threadId: string
  /** Optional remote host id when the conversation lives on another computer. */
  hostId?: string
  /** The full matched text, so the caller can remove exactly what was consumed. */
  matched: string
}

/**
 * One directive on its own line: `::created-thread{threadId="…"}` or
 * `::created-thread{threadId="…" hostId="…"}`.
 *
 * - Requires the whole line to be the directive; a directive glued into prose is
 *   left as text so surrounding sentences are never silently deleted.
 * - Attribute values are double-quoted and may contain any character except a
 *   double quote and a newline.
 * - Accepts only `threadId` (required, 1..512 chars) and optional `hostId`
 *   (1..128 chars), in either order, rejecting unknown or duplicate attributes.
 */
const DIRECTIVE_OUTER_RE = /^::created-thread\{([^}\n]+)\}[ \t]*$/
const DIRECTIVE_ATTR_RE = /^([A-Za-z][A-Za-z0-9]*)="([^"\n]*)"/

/**
 * Parse one line of model output.
 *
 * Returns null when the line is not exactly one well-formed directive, so the
 * caller keeps the line as ordinary text.
 */
export function parseCreatedThreadDirective(line: string): CreatedThreadDirective | null {
  if (typeof line !== 'string') return null
  const trimmed = line.trim()
  if (!trimmed.startsWith(CREATED_THREAD_PREFIX)) return null
  const outer = DIRECTIVE_OUTER_RE.exec(trimmed)
  if (!outer) return null

  let rest = outer[1]!
  let threadId: string | undefined
  let hostId: string | undefined

  while (rest.length > 0) {
    const attr = DIRECTIVE_ATTR_RE.exec(rest)
    if (!attr) return null
    const name = attr[1]!
    const value = attr[2]!
    if (name === CREATED_THREAD_ID_ATTRIBUTE) {
      if (threadId !== undefined || value.length < 1 || value.length > 512 || !value.trim()) return null
      threadId = value
    } else if (name === CREATED_THREAD_HOST_ID_ATTRIBUTE) {
      if (hostId !== undefined || value.length < 1 || value.length > 128 || !value.trim()) return null
      hostId = value
    } else {
      return null
    }
    rest = rest.slice(attr[0].length)
    if (rest.length > 0) {
      if (!/^[ \t]+/.test(rest)) return null
      rest = rest.replace(/^[ \t]+/, '')
      if (rest.length === 0) return null
    }
  }

  if (!threadId) return null
  return hostId !== undefined
    ? { threadId, hostId, matched: trimmed }
    : { threadId, matched: trimmed }
}

/**
 * Authoritative conversation reference observed from a same-turn thread tool result
 * (`create_thread`, `send_message_to_thread`, `fork_thread`).
 */
export interface AuthoritativeThreadRef {
  threadId: string
  /** Optional remote host id (omitted when the conversation lives on the local host). */
  hostId?: string
  /** Normalized source tool name when known. */
  toolName?: string
}

const AUTHORITATIVE_THREAD_TOOLS = new Set([
  'create_thread',
  'send_message_to_thread',
  'fork_thread',
])

const CREATED_THREAD_TOOLS = new Set([
  'create_thread',
  'fork_thread',
])

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PLACEHOLDER_ID_RE = /^(?:\.{2,}|<[^>\n]+>|\[[^\]\n]+\]|thread[_-]?id|new[_-]?thread|session[_-]?id|uuid|id|tbd|todo|placeholder)$/i

function normalizeThreadToolName(rawName: unknown): string {
  if (typeof rawName !== 'string') return ''
  const lower = rawName.trim().toLowerCase()
  const withoutFn = lower.startsWith('functions.') || lower.startsWith('functions_') ? lower.slice(10) : lower
  return withoutFn.replace(/^(?:threads)(?:__|\.)/, '')
}

function normalizeRemoteHostId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toLowerCase() === 'local' || trimmed.length > 128) return undefined
  return trimmed
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  const direct = asPlainObject(value)
  if (direct) return direct
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return asPlainObject(parsed)
  } catch {
    return null
  }
}

function extractResultPayloadObject(rawResult: unknown): Record<string, unknown> | null {
  if (typeof rawResult === 'string') return parseJsonRecord(rawResult)
  const obj = asPlainObject(rawResult)
  if (!obj) return null
  if (obj.is_error === true || obj.isError === true) return null
  if (typeof obj.threadId === 'string') return obj
  if (typeof obj.content === 'string') {
    const parsed = parseJsonRecord(obj.content)
    if (parsed) return parsed
  }
  if (typeof obj.text === 'string') {
    const parsed = parseJsonRecord(obj.text)
    if (parsed) return parsed
  }
  if (Array.isArray(obj.content)) {
    const texts: string[] = []
    for (const block of obj.content) {
      const item = asPlainObject(block)
      if (!item || item.type !== 'text' || typeof item.text !== 'string') continue
      const directBlock = parseJsonRecord(item.text)
      if (directBlock && typeof directBlock.threadId === 'string') return directBlock
      texts.push(item.text)
    }
    if (texts.length > 0) {
      const joined = parseJsonRecord(texts.join('\n'))
      if (joined) return joined
    }
  }
  return null
}

/**
 * Extract an authoritative `(threadId, hostId)` pair from a thread tool invocation.
 *
 * Accepts raw JSON strings, tool_result envelopes, or already-parsed objects from
 * `create_thread`, `send_message_to_thread`, and `fork_thread` (including indirect
 * `call_mcp_tool` wrappers). Returns null for errors or unrelated tools.
 */
export function extractAuthoritativeThreadRef(
  toolName: unknown,
  rawResult: unknown,
  rawInput?: unknown,
): AuthoritativeThreadRef | null {
  let effectiveName = normalizeThreadToolName(toolName)
  let effectiveInput = asPlainObject(rawInput) ?? parseJsonRecord(rawInput)
  if (effectiveName === 'call_mcp_tool' && effectiveInput) {
    const innerName = normalizeThreadToolName(effectiveInput.name)
    if (innerName) {
      effectiveName = innerName
      effectiveInput = asPlainObject(effectiveInput.arguments) ?? parseJsonRecord(effectiveInput.arguments)
    }
  }
  if (!AUTHORITATIVE_THREAD_TOOLS.has(effectiveName)) return null

  const payload = extractResultPayloadObject(rawResult)
  if (!payload) return null
  if (payload.is_error === true || payload.isError === true) return null
  if (payload.delivered === 'removed') return null

  const threadId = typeof payload.threadId === 'string' ? payload.threadId.trim() : ''
  if (!threadId || threadId.length > 512 || threadId.startsWith('__') || /["\r\n]/.test(threadId)) {
    return null
  }

  const targetObj = asPlainObject(effectiveInput?.target)
  const hostId = normalizeRemoteHostId(payload.hostId)
    ?? normalizeRemoteHostId(effectiveInput?.hostId)
    ?? normalizeRemoteHostId(targetObj?.hostId)

  return {
    threadId,
    ...(hostId ? { hostId } : {}),
    toolName: effectiveName,
  }
}

/** Format a well-formed `::created-thread{...}` directive line. */
export function formatCreatedThreadDirective(threadId: string, hostId?: string): string {
  const remoteHost = normalizeRemoteHostId(hostId)
  return remoteHost
    ? `${CREATED_THREAD_PREFIX}{${CREATED_THREAD_ID_ATTRIBUTE}="${threadId}" ${CREATED_THREAD_HOST_ID_ATTRIBUTE}="${remoteHost}"}`
    : `${CREATED_THREAD_PREFIX}{${CREATED_THREAD_ID_ATTRIBUTE}="${threadId}"}`
}

/** Bounded Damerau-Levenshtein (optimal string alignment) distance. Returns `maxDistance + 1` when exceeded. */
function boundedEditDistance(a: string, b: string, maxDistance: number): number {
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1
  if (a === b) return 0
  if (m === 0) return n <= maxDistance ? n : maxDistance + 1
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1

  let prevPrev = new Array<number>(n + 1).fill(0)
  let prev = new Array<number>(n + 1)
  let curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j

  for (let i = 1; i <= m; i++) {
    curr[0] = i
    let rowMin = curr[0]!
    const ai = a.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1)
      const cost = ai === bj ? 0 : 1
      let best = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      )
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        best = Math.min(best, prevPrev[j - 2]! + 1)
      }
      curr[j] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > maxDistance) return maxDistance + 1
    const swap = prevPrev
    prevPrev = prev
    prev = curr
    curr = swap
  }
  return prev[n]! <= maxDistance ? prev[n]! : maxDistance + 1
}

function dedupeAuthoritativeRefs(refs: readonly AuthoritativeThreadRef[]): AuthoritativeThreadRef[] {
  const byId = new Map<string, AuthoritativeThreadRef>()
  for (const ref of refs) {
    const threadId = typeof ref?.threadId === 'string' ? ref.threadId.trim() : ''
    if (!threadId || threadId.length > 512 || threadId.startsWith('__') || /["\r\n]/.test(threadId)) continue
    const hostId = normalizeRemoteHostId(ref.hostId)
    const toolName = normalizeThreadToolName(ref.toolName) || undefined
    const existing = byId.get(threadId)
    if (!existing) {
      byId.set(threadId, { threadId, ...(hostId ? { hostId } : {}), ...(toolName ? { toolName } : {}) })
    } else {
      const mergedHost = existing.hostId ?? hostId
      const mergedTool = CREATED_THREAD_TOOLS.has(existing.toolName ?? '')
        ? existing.toolName
        : (toolName ?? existing.toolName)
      byId.set(threadId, { threadId, ...(mergedHost ? { hostId: mergedHost } : {}), ...(mergedTool ? { toolName: mergedTool } : {}) })
    }
  }
  return [...byId.values()]
}

function hostCompatible(directiveHostId: string | undefined, refHostId: string | undefined): boolean {
  const dHost = normalizeRemoteHostId(directiveHostId)
  const rHost = normalizeRemoteHostId(refHostId)
  if (!dHost || !rHost) return true
  return dHost === rHost
}

/**
 * Reconcile `::created-thread{...}` directive lines in assistant text against
 * authoritative `(threadId, hostId)` results returned by thread tools in the same turn.
 *
 * - Exact matches keep their `threadId` and fill in any missing remote `hostId`.
 * - Mistyped IDs that have a unique high-confidence match against a same-turn
 *   authoritative ID (for example 1–3 char UUID typos/transpositions, matching
 *   8-char prefix with small deviation or prefix truncation, or a placeholder/
 *   partially matching ID when the turn created a single unreferenced thread)
 *   are corrected to the authoritative `threadId` and remote `hostId`.
 * - Unrelated valid thread IDs, ambiguous matches, prose-embedded text, and
 *   fenced code blocks are left untouched.
 */
export function reconcileCreatedThreadDirectiveIds(
  text: string,
  authoritativeRefs: readonly AuthoritativeThreadRef[],
): string {
  if (typeof text !== 'string' || !text.includes(CREATED_THREAD_PREFIX) || authoritativeRefs.length === 0) {
    return text
  }
  const refs = dedupeAuthoritativeRefs(authoritativeRefs)
  if (refs.length === 0) return text

  const lineEnding = text.includes('\r\n') ? '\r\n' : '\n'
  const rawLines = text.split(/\r?\n/)

  interface ParsedLineEntry {
    index: number
    leading: string
    trailing: string
    directive: CreatedThreadDirective
    exactRef: AuthoritativeThreadRef | null
  }

  const parsedEntries: ParsedLineEntry[] = []
  let activeFence: { char: '`' | '~'; len: number } | null = null

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const ch = marker[0] as '`' | '~'
      if (!activeFence) {
        activeFence = { char: ch, len: marker.length }
      } else if (activeFence.char === ch && marker.length >= activeFence.len && /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        activeFence = null
      }
      continue
    }
    if (activeFence) continue

    const directive = parseCreatedThreadDirective(line)
    if (!directive) continue

    const exactRef = refs.find(ref =>
      hostCompatible(directive.hostId, ref.hostId)
      && (ref.threadId === directive.threadId
        || (UUID_LIKE_RE.test(ref.threadId) && UUID_LIKE_RE.test(directive.threadId)
          && ref.threadId.toLowerCase() === directive.threadId.toLowerCase())),
    ) ?? null

    const leadingMatch = /^[ \t]*/.exec(line)
    const trailingMatch = /[ \t]*$/.exec(line)
    parsedEntries.push({
      index: i,
      leading: leadingMatch?.[0] ?? '',
      trailing: trailingMatch?.[0] ?? '',
      directive,
      exactRef,
    })
  }

  if (parsedEntries.length === 0) return text

  const alreadyCitedIds = new Set<string>(
    parsedEntries
      .filter(entry => entry.exactRef !== null)
      .map(entry => entry.exactRef!.threadId),
  )
  const unresolvedCount = parsedEntries.filter(entry => entry.exactRef === null).length
  const createdRefs = refs.filter(ref => CREATED_THREAD_TOOLS.has(ref.toolName ?? ''))
  const singleUncitedCreated = createdRefs.length === 1 && !alreadyCitedIds.has(createdRefs[0]!.threadId)
    ? createdRefs[0]!
    : null

  let changed = false
  for (const entry of parsedEntries) {
    const { directive } = entry
    let resolved: AuthoritativeThreadRef | null = entry.exactRef

    if (!resolved) {
      const dLower = directive.threadId.toLowerCase()
      const candidates: Array<{ ref: AuthoritativeThreadRef; dist: number }> = []

      for (const ref of refs) {
        if (!hostCompatible(directive.hostId, ref.hostId)) continue
        const rLower = ref.threadId.toLowerCase()
        const dist = boundedEditDistance(dLower, rLower, 6)
        const samePrefix8 = dLower.length >= 8 && rLower.length >= 8 && dLower.slice(0, 8) === rLower.slice(0, 8)
        const isLongId = dLower.length >= 16 && rLower.length >= 16
        const isPrefixTruncation = samePrefix8 && rLower.startsWith(dLower)
        const highConfidence = (isLongId && dist <= 3) || (samePrefix8 && (isPrefixTruncation || dist <= 6))
        if (highConfidence) {
          candidates.push({ ref, dist: isPrefixTruncation ? 0 : dist })
        }
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.dist - b.dist)
        const best = candidates[0]!
        const second = candidates[1]
        if (!second || best.dist < second.dist) {
          resolved = best.ref
        }
      } else if (
        singleUncitedCreated
        && unresolvedCount === 1
        && hostCompatible(directive.hostId, singleUncitedCreated.hostId)
      ) {
        const cLower = singleUncitedCreated.threadId.toLowerCase()
        const isPlaceholder = PLACEHOLDER_ID_RE.test(directive.threadId)
        const sharesPrefix4 = dLower.length >= 4 && cLower.length >= 4 && dLower.slice(0, 4) === cLower.slice(0, 4)
        const dist = boundedEditDistance(dLower, cLower, 6)
        if (isPlaceholder || sharesPrefix4 || dist <= 6) {
          resolved = singleUncitedCreated
        }
      }
    }

    if (!resolved) continue
    const nextHostId = normalizeRemoteHostId(directive.hostId) ?? resolved.hostId
    const nextDirective = formatCreatedThreadDirective(resolved.threadId, nextHostId)
    const nextLine = `${entry.leading}${nextDirective}${entry.trailing}`
    if (nextLine !== rawLines[entry.index]) {
      rawLines[entry.index] = nextLine
      changed = true
    }
  }

  return changed ? rawLines.join(lineEnding) : text
}

// Parsing stops here on purpose. Whether a directive line became its own
// paragraph, and whether a fenced block is code, are decided by the markdown
// renderer — so the renderer walks its own DOM and feeds each candidate's
// `textContent` to `parseCreatedThreadDirective`. Re-implementing fence or
// paragraph rules here would create a second parser that can disagree with
// `marked`, and a disagreement shows up either as protocol syntax leaked into
// the transcript or as a card raised for a directive the user was merely
// discussing. `textContent` (never `innerHTML`) is what makes `&quot;` come back
// decoded and match the syntax above.
