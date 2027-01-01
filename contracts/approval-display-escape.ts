export interface SanitizedDisplayText {
  text: string
  escaped: boolean
}

function decodeUtf16CodePoints(source: string): number[] {
  const cps: number[] = []
  let index = 0
  while (index < source.length) {
    const unit = source.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < source.length) {
      const low = source.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        cps.push(0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00))
        index += 2
        continue
      }
    }
    cps.push(unit)
    index += 1
  }
  return cps
}

function isEmojiZwjModifier(cp: number): boolean {
  return cp === 0xfe0e || cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff)
}

function isEmojiZwjPictograph(cp: number): boolean {
  return (
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2b00 && cp <= 0x2bff) ||
    (cp >= 0x1f000 && cp <= 0x1faff && !(cp >= 0x1f3fb && cp <= 0x1f3ff))
  )
}

function isValidEmojiZwjAt(cps: readonly number[], index: number): boolean {
  if (cps[index] !== 0x200d) return false
  const right = cps[index + 1]
  if (right === undefined || !isEmojiZwjPictograph(right) || index === 0) return false
  let left = index - 1
  let skipped = 0
  while (skipped < 2 && isEmojiZwjModifier(cps[left]!)) {
    if (left === 0) return false
    left -= 1
    skipped += 1
  }
  return isEmojiZwjPictograph(cps[left]!)
}

function isBmpInvisibleOrBidiHazard(cp: number): boolean {
  return (
    (cp >= 0x0080 && cp <= 0x009f) ||
    cp === 0x061c ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    cp === 0xfffd
  )
}

function hex2(cp: number): string {
  return cp.toString(16).padStart(2, '0')
}

function hex4(cp: number): string {
  return cp.toString(16).padStart(4, '0')
}

/**
 * Reveal dangerous control, zero-width, and bidirectional override characters as
 * explicit escape sequences while preserving normal CJK text, newlines, and
 * valid Emoji ZWJ combinations.
 */
export function formatApprovalDisplayText(
  source: string,
  options?: { singleLine?: boolean },
): SanitizedDisplayText {
  if (!source) return { text: '', escaped: false }
  const singleLine = options?.singleLine === true
  const cps = decodeUtf16CodePoints(source)
  let out = ''
  let escaped = false
  for (let index = 0; index < cps.length; index += 1) {
    const cp = cps[index]!
    if (cp === 0x000a) {
      out += singleLine ? ' ' : '\n'
    } else if (cp === 0x0009) {
      out += '\\t'
      escaped = true
    } else if (cp === 0x000d) {
      out += '\\r'
      escaped = true
    } else if (
      (cp >= 0x0000 && cp <= 0x0008) ||
      cp === 0x000b ||
      cp === 0x000c ||
      (cp >= 0x000e && cp <= 0x001f) ||
      cp === 0x007f
    ) {
      out += `\\x${hex2(cp)}`
      escaped = true
    } else if (cp === 0x200d) {
      if (isValidEmojiZwjAt(cps, index)) {
        out += '\u200d'
      } else {
        out += '\\u200d'
        escaped = true
      }
    } else if (isBmpInvisibleOrBidiHazard(cp)) {
      out += `\\u${hex4(cp)}`
      escaped = true
    } else if (cp >= 0xe0000 && cp <= 0xe007f) {
      out += `\\u{${cp.toString(16)}}`
      escaped = true
    } else {
      out += String.fromCodePoint(cp)
    }
  }
  return { text: out, escaped }
}

/**
 * Escape DEL, C1 controls, isolated zero-width characters, bidirectional
 * overrides, BOM, replacement characters, and Unicode Tags inside serialized
 * JSON previews using RFC 8259 `\uXXXX` escapes.
 */
export function escapeApprovalJsonControls(jsonText: string): SanitizedDisplayText {
  if (!jsonText) return { text: '', escaped: false }
  const cps = decodeUtf16CodePoints(jsonText)
  let out = ''
  let escaped = false
  for (let index = 0; index < cps.length; index += 1) {
    const cp = cps[index]!
    if (cp === 0x000a) {
      out += '\n'
    } else if (cp === 0x0008) {
      out += '\\b'
      escaped = true
    } else if (cp === 0x0009) {
      out += '\\t'
      escaped = true
    } else if (cp === 0x000c) {
      out += '\\f'
      escaped = true
    } else if (cp === 0x000d) {
      out += '\\r'
      escaped = true
    } else if (
      (cp >= 0x0000 && cp <= 0x0007) ||
      cp === 0x000b ||
      (cp >= 0x000e && cp <= 0x001f) ||
      cp === 0x007f
    ) {
      out += `\\u${hex4(cp)}`
      escaped = true
    } else if (cp === 0x200d) {
      if (isValidEmojiZwjAt(cps, index)) {
        out += '\u200d'
      } else {
        out += '\\u200d'
        escaped = true
      }
    } else if (isBmpInvisibleOrBidiHazard(cp)) {
      out += `\\u${hex4(cp)}`
      escaped = true
    } else if (cp >= 0xe0000 && cp <= 0xe007f) {
      const adjusted = cp - 0x10000
      const hi = 0xd800 + (adjusted >> 10)
      const lo = 0xdc00 + (adjusted & 0x3ff)
      out += `\\u${hex4(hi)}\\u${hex4(lo)}`
      escaped = true
    } else {
      out += String.fromCodePoint(cp)
    }
  }
  return { text: out, escaped }
}

/**
 * Bound a JSON parameter preview after escaping non-C0 control/spoofing code
 * points, avoiding a lone high surrogate at the cut boundary.
 */
export function formatApprovalJsonPreview(jsonText: string, maxLength = 500): SanitizedDisplayText {
  const sanitized = escapeApprovalJsonControls(jsonText)
  if (sanitized.text.length <= maxLength) return sanitized
  let end = maxLength
  if (end > 0) {
    const lastUnit = sanitized.text.charCodeAt(end - 1)
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1
  }
  return { text: sanitized.text.slice(0, end), escaped: sanitized.escaped }
}

/**
 * Recursively inspect an arbitrary tool input value before `JSON.stringify`
 * converts C0 controls like `\r`, `\t`, `\x08`, or `\x1b` into ASCII escapes.
 */
export function valueContainsApprovalHazards(value: unknown, seen = new WeakSet<object>()): boolean {
  if (typeof value === 'string') return formatApprovalDisplayText(value).escaped
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    return value.some(entry => valueContainsApprovalHazards(entry, seen))
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (formatApprovalDisplayText(key).escaped || valueContainsApprovalHazards(entry, seen)) {
      return true
    }
  }
  return false
}

/**
 * Extract the exact raw unescaped text that the approval card's copy button
 * places on the clipboard. Shell tools copy the raw command without the `$ `
 * display prefix; other tools copy the raw primary target string.
 */
export function extractRawApprovalCopyTarget(unwrappedArgs: unknown, fallbackTarget: string): string {
  if (unwrappedArgs && typeof unwrappedArgs === 'object' && !Array.isArray(unwrappedArgs)) {
    const record = unwrappedArgs as Record<string, unknown>
    if (typeof record.command === 'string' && record.command.length > 0) return record.command
    if (typeof record.cmd === 'string' && record.cmd.length > 0) return record.cmd
  }
  return fallbackTarget
}

/**
 * Strip zero-width, bidirectional, BOM, interlinear, unpaired surrogate, and
 * Unicode Tag format characters (preserving valid Emoji ZWJ combinations) and
 * collapse control/whitespace spans into single spaces for notification titles
 * and mobile push labels.
 */
export function stripNotificationLabel(source: string): string {
  if (!source) return ''
  const cps = decodeUtf16CodePoints(source)
  let out = ''
  let lastWasSpace = true
  const pushSpace = () => {
    if (!lastWasSpace) {
      out += ' '
      lastWasSpace = true
    }
  }
  for (let index = 0; index < cps.length; index += 1) {
    const cp = cps[index]!
    if (
      cp <= 0x001f ||
      cp === 0x007f ||
      (cp >= 0x0080 && cp <= 0x009f) ||
      cp === 0x2028 ||
      cp === 0x2029
    ) {
      pushSpace()
    } else if (cp === 0x200d) {
      if (isValidEmojiZwjAt(cps, index)) {
        out += '\u200d'
        lastWasSpace = false
      }
    } else if (
      cp === 0x061c ||
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      cp === 0xfeff ||
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      // Strip invisible / spoofing format characters completely.
    } else {
      const ch = String.fromCodePoint(cp)
      if (/\s/u.test(ch)) {
        pushSpace()
      } else {
        out += ch
        lastWasSpace = false
      }
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out
}

/**
 * Strip invisible/bidirectional format characters from multiline notification
 * preview text while preserving normalized paragraph newlines and valid Emoji
 * ZWJ combinations.
 */
export function stripNotificationMultilineText(source: string): string {
  if (!source) return ''
  const normalized = source.replace(/\r\n?/g, '\n')
  const cps = decodeUtf16CodePoints(normalized)
  let out = ''
  for (let index = 0; index < cps.length; index += 1) {
    const cp = cps[index]!
    if (cp === 0x000a) {
      out += '\n'
    } else if (
      cp <= 0x001f ||
      cp === 0x007f ||
      (cp >= 0x0080 && cp <= 0x009f) ||
      cp === 0x2028 ||
      cp === 0x2029
    ) {
      out += ' '
    } else if (cp === 0x200d) {
      if (isValidEmojiZwjAt(cps, index)) out += '\u200d'
    } else if (
      cp === 0x061c ||
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      cp === 0xfeff ||
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      // Strip invisible / spoofing format characters completely.
    } else {
      out += String.fromCodePoint(cp)
    }
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Check whether a persisted push label or preview string still contains raw
 * control, C1, isolated zero-width, bidirectional, BOM, interlinear, unpaired
 * surrogate, or Unicode Tag characters.
 */
export function hasForbiddenNotificationChars(
  source: string,
  options?: { allowNewlines?: boolean },
): boolean {
  const allowNewlines = options?.allowNewlines === true
  const cps = decodeUtf16CodePoints(source)
  for (let index = 0; index < cps.length; index += 1) {
    const cp = cps[index]!
    if (cp === 0x000a) {
      if (!allowNewlines) return true
      continue
    }
    if (
      cp <= 0x001f ||
      cp === 0x007f ||
      (cp >= 0x0080 && cp <= 0x009f) ||
      cp === 0x061c ||
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x2028 && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      cp === 0xfeff ||
      (cp >= 0xfff9 && cp <= 0xfffb) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      return true
    }
    if (cp === 0x200d && !isValidEmojiZwjAt(cps, index)) {
      return true
    }
  }
  return false
}
