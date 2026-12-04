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

// Parsing stops here on purpose. Whether a directive line became its own
// paragraph, and whether a fenced block is code, are decided by the markdown
// renderer — so the renderer walks its own DOM and feeds each candidate's
// `textContent` to `parseCreatedThreadDirective`. Re-implementing fence or
// paragraph rules here would create a second parser that can disagree with
// `marked`, and a disagreement shows up either as protocol syntax leaked into
// the transcript or as a card raised for a directive the user was merely
// discussing. `textContent` (never `innerHTML`) is what makes `&quot;` come back
// decoded and match the syntax above.
