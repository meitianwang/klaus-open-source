export interface MathSpan {
  from: number
  to: number
  value: string
  display: boolean
}

const FORBIDDEN_BEFORE_BRACKET_OPEN = /[A-Za-z0-9_/:\\^]/
const FORBIDDEN_AFTER_PAREN_CLOSE = /[\\/$*+?{|]/
const FORBIDDEN_AFTER_BRACKET_CLOSE = /[([\\/]/
const ANGLE_DESTINATION = /^(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$|\/?[A-Za-z][A-Za-z0-9-]*(?:\s|\/|$)|[!?])/

function isNewlineChar(ch: string): boolean {
  return ch === '\n' || ch === '\r'
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function isWhitespace(ch: string): boolean {
  return /\s/.test(ch)
}

function countPrecedingBackslashes(text: string, index: number): number {
  let count = 0
  let cursor = index - 1
  while (cursor >= 0 && text[cursor] === '\\') {
    count++
    cursor--
  }
  return count
}

function angleDestinationEnd(text: string, start: number): number | null {
  const close = text.indexOf('>', start + 1)
  if (close < 0) return null
  const value = text.slice(start + 1, close)
  if (/[\r\n]/.test(value)) return null
  if (!ANGLE_DESTINATION.test(value)) return null
  return close + 1
}

function linkDestinationEnd(text: string, bracketIndex: number): number | null {
  let cursor = bracketIndex + 1
  if (cursor >= text.length || text[cursor] !== '(') return null
  let depth = 1
  cursor++
  while (cursor < text.length) {
    if (text[cursor] === '\\') {
      cursor += 2
      continue
    }
    if (text[cursor] === '(') depth++
    else if (text[cursor] === ')') {
      depth--
      if (depth === 0) return cursor + 1
    }
    cursor++
  }
  return null
}

function isLineLeadingAt(text: string, index: number): boolean {
  let cursor = index - 1
  let spaces = 0
  while (cursor >= 0 && text[cursor] !== '\n' && text[cursor] !== '\r') {
    const ch = text[cursor]
    if (ch === ' ') {
      spaces++
      cursor--
    } else if (ch === '\t') {
      spaces += 4
      cursor--
    } else if (ch === '>') {
      // Allow optional blockquote markers (`> `) before line-leading math in containers.
      let q = cursor - 1
      while (q >= 0 && (text[q] === ' ' || text[q] === '\t' || text[q] === '>')) q--
      if (q < 0 || text[q] === '\n' || text[q] === '\r') return spaces <= 3
      return false
    } else {
      return false
    }
  }
  return spaces <= 3
}

function isRestOfLineHorizontalSpace(text: string, index: number): boolean {
  let cursor = index
  while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') {
    if (text[cursor] !== ' ' && text[cursor] !== '\t') return false
    cursor++
  }
  return true
}

function isClosingLineIndentedOnly(text: string, closeStart: number): boolean {
  let cursor = closeStart - 1
  while (cursor >= 0 && text[cursor] !== '\n' && text[cursor] !== '\r') {
    const ch = text[cursor]
    if (ch !== ' ' && ch !== '\t' && ch !== '>') return false
    cursor--
  }
  return true
}

function stripBlockQuotePrefixes(value: string): string {
  if (!value.includes('\n')) return value
  return value
    .split('\n')
    .map((line, idx) => (idx === 0 ? line : line.replace(/^[ \t]*>[ \t]?/, '')))
    .join('\n')
}

/**
 * Match a standalone block math token (`$$...$$` or `\[...\]`) anchored at the
 * beginning of `src` (up to 3 leading spaces, optional horizontal trailing spaces
 * on the closing delimiter line).
 */
export function matchStandaloneBlockMath(src: string): { raw: string; value: string } | null {
  let indent = 0
  while (indent < src.length && src[indent] === ' ') indent++
  if (indent > 3) return null
  const isDollar = src.startsWith('$$', indent)
  const isBracket = !isDollar && src.startsWith('\\[', indent)
  if (!isDollar && !isBracket) return null

  const openEnd = indent + 2
  let cursor = openEnd
  while (cursor < src.length) {
    const ch = src[cursor]
    if (ch === '\r') return null
    if (ch === '\\') {
      if (isBracket && src[cursor + 1] === ']') {
        const afterClose = cursor + 2
        let lineEnd = afterClose
        while (lineEnd < src.length && src[lineEnd] !== '\n' && src[lineEnd] !== '\r') {
          if (src[lineEnd] !== ' ' && src[lineEnd] !== '\t') {
            lineEnd = -1
            break
          }
          lineEnd++
        }
        if (lineEnd >= 0 && (lineEnd === src.length || src[lineEnd] === '\n')) {
          const inner = src.slice(openEnd, cursor)
          const trimmed = inner.trim()
          if (!trimmed) return null
          let rawEnd = lineEnd
          while (rawEnd < src.length && src[rawEnd] === '\n') rawEnd++
          return { raw: src.slice(0, rawEnd), value: trimmed }
        }
      }
      cursor += 2
      continue
    }
    if (isDollar && ch === '$' && src[cursor + 1] === '$') {
      const afterClose = cursor + 2
      let lineEnd = afterClose
      while (lineEnd < src.length && src[lineEnd] !== '\n' && src[lineEnd] !== '\r') {
        if (src[lineEnd] !== ' ' && src[lineEnd] !== '\t') {
          lineEnd = -1
          break
        }
        lineEnd++
      }
      if (lineEnd >= 0 && (lineEnd === src.length || src[lineEnd] === '\n')) {
        const inner = src.slice(openEnd, cursor)
        const trimmed = inner.trim()
        if (!trimmed) return null
        let rawEnd = lineEnd
        while (rawEnd < src.length && src[rawEnd] === '\n') rawEnd++
        return { raw: src.slice(0, rawEnd), value: trimmed }
      }
    }
    cursor++
  }
  return null
}

// Only protect an unfinished tail within this inline run. Another formula,
// a code span or a link must still reach its own tokenizer.
export function unfinishedMathLength(prefix: string, src: string): number {
  const display = src.startsWith('$$') || src.startsWith('\\[')
  const bracket = src[0] === '\\'
  const opener = display || bracket ? 2 : 1
  if (bracket && (FORBIDDEN_BEFORE_BRACKET_OPEN.test(prefix.slice(-1)) || (display && prefix.endsWith(']')))) return 0
  if (opener === 1 && (!src[1] || /[\s\d]/.test(src[1]))) return 0
  const multiline = display && isRestOfLineHorizontalSpace(src, opener)
  const fallback = opener === 2 ? 2 : 0
  for (let i = opener; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\\') {
      if (src[i + 1] && '()[]'.includes(src[i + 1])) return fallback
      i++
    } else if (ch === '$') {
      return display && !bracket && i === src.length - 1 ? src.length : fallback
    } else if (ch === '`' || (ch === ']' && src[i + 1] === '(')) {
      return fallback
    } else if (isNewlineChar(ch) && !multiline) {
      return i
    }
  }
  return src.length
}

/**
 * Try matching a math expression at exact `offset` within `fullText`, respecting
 * preceding context (odd backslashes and five-fold lexical guards).
 */
export function matchMathAt(
  fullText: string,
  offset: number,
  options?: { allowMultilineDisplay?: boolean; excludedRanges?: readonly { from: number; to: number }[] },
): MathSpan | null {
  const allowMultiline = options?.allowMultilineDisplay ?? true
  const excluded = options?.excludedRanges
  const isExcluded = (pos: number) => excluded?.some(r => pos >= r.from && pos < r.to) ?? false
  if (offset < 0 || offset >= fullText.length || isExcluded(offset)) return null

  const backslashes = countPrecedingBackslashes(fullText, offset)
  const ch = fullText[offset]

  if (ch === '$') {
    if (backslashes % 2 === 1) return null
    const isDisplay = fullText[offset + 1] === '$'
    const start = isDisplay ? offset + 2 : offset + 1
    if (start >= fullText.length) return null
    if (!isDisplay && (isWhitespace(fullText[start]) || fullText[start] === '$')) return null

    if (isDisplay) {
      // Single-line `$$...$$` first
      let end = start
      while (end < fullText.length && !isNewlineChar(fullText[end])) {
        if (isExcluded(end)) break
        if (fullText[end] === '\\') {
          if (end + 1 >= fullText.length || isNewlineChar(fullText[end + 1])) break
          end += 2
          continue
        }
        if (fullText[end] === '$' && fullText[end + 1] === '$') {
          const inner = fullText.slice(start, end).trim()
          if (inner.length > 0) {
            return { from: offset, to: end + 2, value: inner, display: true }
          }
          break
        }
        end++
      }
      // Multiline `$$...$$` fallback when `$$` opens on its own line (e.g. lazy list continuation or blockquote)
      if (allowMultiline && isLineLeadingAt(fullText, offset) && isRestOfLineHorizontalSpace(fullText, start)) {
        let mEnd = start
        while (mEnd < fullText.length) {
          if (fullText[mEnd] === '\r' || isExcluded(mEnd)) break
          if (fullText[mEnd] === '\\') {
            mEnd += 2
            continue
          }
          if (
            fullText[mEnd] === '$' &&
            fullText[mEnd + 1] === '$' &&
            isClosingLineIndentedOnly(fullText, mEnd) &&
            isRestOfLineHorizontalSpace(fullText, mEnd + 2)
          ) {
            const inner = stripBlockQuotePrefixes(fullText.slice(start, mEnd)).trim()
            if (inner.length > 0) {
              return { from: offset, to: mEnd + 2, value: inner, display: true }
            }
          }
          mEnd++
        }
      }
      return null
    }

    // Single-dollar `$...$`
    let end = start
    while (end < fullText.length && !isNewlineChar(fullText[end])) {
      if (isExcluded(end)) break
      if (fullText[end] === '\\') {
        if (end + 1 >= fullText.length || isNewlineChar(fullText[end + 1])) break
        end += 2
        continue
      }
      if (fullText[end] === '$') {
        const after = end + 1
        // A price followed by an escaped dollar is prose, even if a later
        // fragment supplies a trailing dollar.
        if (isAsciiDigit(fullText[start]) && /^\d+(?:[.,]\d+)*\s+\\\$/.test(fullText.slice(start, end))) return null
        if (
          end > start &&
          !isWhitespace(fullText[end - 1]) &&
          (after >= fullText.length || !isAsciiDigit(fullText[after]))
        ) {
          return { from: offset, to: after, value: fullText.slice(start, end), display: false }
        }
        return null
      }
      end++
    }
    return null
  }

  if (ch === '\\' && (fullText[offset + 1] === '(' || fullText[offset + 1] === '[')) {
    // `offset` points to the `\` right before `(` or `[`. Total consecutive backslashes = backslashes + 1, must be odd -> backslashes % 2 === 0.
    if (backslashes % 2 !== 0) return null
    const kind = fullText[offset + 1]
    const isDisplay = kind === '['
    const beforeIndex = offset - backslashes - 1
    if (beforeIndex >= 0) {
      const prevChar = fullText[beforeIndex]
      if (FORBIDDEN_BEFORE_BRACKET_OPEN.test(prevChar)) return null
      if (isDisplay && prevChar === ']') return null
    }

    const start = offset + 2
    if (start >= fullText.length) return null
    const closeChar = isDisplay ? ']' : ')'

    // Single-line `\(...\)` or `\[...\]`
    let end = start
    while (end < fullText.length && !isNewlineChar(fullText[end])) {
      if (isExcluded(end)) break
      if (fullText[end] === '\\') {
        const nextChar = fullText[end + 1]
        if (nextChar === undefined || isNewlineChar(nextChar)) break
        if (nextChar === closeChar) {
          const after = end + 2
          const nextAfter = after < fullText.length ? fullText[after] : ''
          const forbidden = isDisplay
            ? (nextAfter !== '' && FORBIDDEN_AFTER_BRACKET_CLOSE.test(nextAfter))
            : (nextAfter !== '' && FORBIDDEN_AFTER_PAREN_CLOSE.test(nextAfter))
          if (forbidden) return null
          const inner = fullText.slice(start, end).trim()
          if (!inner) return null
          return {
            from: offset,
            to: after,
            value: isDisplay ? inner : fullText.slice(start, end).trim(),
            display: isDisplay,
          }
        }
        end += 2
        continue
      }
      end++
    }

    // Multiline `\[...\]` fallback when `\[` opens on its own line
    if (isDisplay && allowMultiline && isLineLeadingAt(fullText, offset) && isRestOfLineHorizontalSpace(fullText, start)) {
      let mEnd = start
      while (mEnd < fullText.length) {
        if (fullText[mEnd] === '\r' || isExcluded(mEnd)) break
        if (fullText[mEnd] === '\\') {
          if (
            fullText[mEnd + 1] === ']' &&
            isClosingLineIndentedOnly(fullText, mEnd) &&
            isRestOfLineHorizontalSpace(fullText, mEnd + 2)
          ) {
            const inner = stripBlockQuotePrefixes(fullText.slice(start, mEnd)).trim()
            if (inner.length > 0) {
              return { from: offset, to: mEnd + 2, value: inner, display: true }
            }
          }
          mEnd += 2
          continue
        }
        mEnd++
      }
    }
    return null
  }

  return null
}

/**
 * Scan inline/container Markdown text for `$`, `$$`, `\(...\)` and `\[...\]` spans,
 * skipping code spans, raw HTML tags, autolinks, link destinations and optional excluded AST ranges.
 */
export function scanMarkdownMathSpans(
  text: string,
  options?: { allowMultilineDisplay?: boolean; excludedRanges?: readonly { from: number; to: number }[] },
): MathSpan[] {
  const spans: MathSpan[] = []
  const excluded = options?.excludedRanges
  const findExcluded = (pos: number) => excluded?.find(r => pos >= r.from && pos < r.to)

  let cursor = 0
  while (cursor < text.length) {
    const hit = findExcluded(cursor)
    if (hit) {
      cursor = hit.to
      continue
    }
    const ch = text[cursor]
    if (ch === '\\') {
      if (text[cursor + 1] === '(' || text[cursor + 1] === '[') {
        const match = matchMathAt(text, cursor, options)
        if (match) {
          spans.push(match)
          cursor = match.to
          continue
        }
      }
      cursor += 2
      continue
    }
    if (ch === '`') {
      let ticks = 0
      while (cursor + ticks < text.length && text[cursor + ticks] === '`') ticks++
      const start = cursor + ticks
      let end = start
      let closed = false
      while (end < text.length) {
        if (text[end] === '`') {
          let run = 0
          while (end + run < text.length && text[end + run] === '`') run++
          if (run === ticks) {
            cursor = end + run
            closed = true
            break
          }
          end += run
        } else {
          end++
        }
      }
      if (!closed) cursor = start
      continue
    }
    if (ch === '<') {
      const angleEnd = angleDestinationEnd(text, cursor)
      if (angleEnd !== null) {
        cursor = angleEnd
        continue
      }
    }
    if (ch === ']') {
      const destEnd = linkDestinationEnd(text, cursor)
      if (destEnd !== null) {
        cursor = destEnd
        continue
      }
    }
    if (ch === '$') {
      const match = matchMathAt(text, cursor, options)
      if (match) {
        spans.push(match)
        cursor = match.to
        continue
      }
      // Never retry the second half of an unfinished display opener as inline math.
      if (text[cursor + 1] === '$') cursor++
    }
    cursor++
  }
  return spans
}
