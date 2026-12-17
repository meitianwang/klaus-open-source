/**
 * Shared grapheme-cluster segmentation and truncation utilities.
 *
 * Uses `Intl.Segmenter(undefined, { granularity: 'grapheme' })` so surrogate
 * pairs, ZWJ emoji sequences, skin-tone modifiers, regional-indicator flags,
 * and combining diacritical marks are never split mid-cluster. Falls back
 * safely to Unicode code-point iteration when `Intl.Segmenter` is unavailable.
 */

export interface GraphemeSegmenterLike {
  segment(input: string): Iterable<{ segment: string }>
}

export interface GraphemeTruncateOptions {
  /** Suffix appended when truncation occurs (for example `'…'` or `'...'`). */
  ellipsis?: string
  /** Trim trailing whitespace on the kept prefix before appending `ellipsis`. */
  trimEndBeforeEllipsis?: boolean
}

let cachedSegmenter: GraphemeSegmenterLike | null | undefined

function defaultGraphemeSegmenter(): GraphemeSegmenterLike | null {
  if (cachedSegmenter !== undefined) return cachedSegmenter
  try {
    const intlRef = typeof Intl !== 'undefined'
      ? (Intl as unknown as { Segmenter?: new (locales?: string | string[], options?: { granularity: 'grapheme' }) => GraphemeSegmenterLike })
      : undefined
    cachedSegmenter = typeof intlRef?.Segmenter === 'function'
      ? new intlRef.Segmenter(undefined, { granularity: 'grapheme' })
      : null
  } catch {
    cachedSegmenter = null
  }
  return cachedSegmenter
}

/** Iterate grapheme clusters of `text`, falling back to Unicode code points if `Intl.Segmenter` is unavailable. */
export function* iterateGraphemes(
  text: string,
  segmenter: GraphemeSegmenterLike | null | undefined = defaultGraphemeSegmenter(),
): Generator<string> {
  if (!text) return
  if (segmenter) {
    for (const item of segmenter.segment(text)) {
      yield item.segment
    }
    return
  }
  for (const codePoint of text) {
    yield codePoint
  }
}

/** Split `text` into grapheme clusters. */
export function splitGraphemes(
  text: string,
  segmenter: GraphemeSegmenterLike | null | undefined = defaultGraphemeSegmenter(),
): string[] {
  if (!text) return []
  return Array.from(iterateGraphemes(text, segmenter))
}

/** Count grapheme clusters in `text`. */
export function graphemeLength(
  text: string,
  segmenter: GraphemeSegmenterLike | null | undefined = defaultGraphemeSegmenter(),
): number {
  if (!text) return 0
  let count = 0
  for (const _cluster of iterateGraphemes(text, segmenter)) {
    count += 1
  }
  return count
}

/**
 * Truncate `text` to at most `maxGraphemes` grapheme clusters without splitting
 * any cluster or leaving lone UTF-16 surrogates.
 *
 * When `ellipsis` is provided and truncation occurs, `ellipsis` counts toward
 * `maxGraphemes` (matching existing `max - 1` + `'…'` and `max - 3` + `'...'`
 * conventions).
 */
export function truncateByGraphemes(
  text: string,
  maxGraphemes: number,
  options?: GraphemeTruncateOptions,
  segmenter: GraphemeSegmenterLike | null | undefined = defaultGraphemeSegmenter(),
): string {
  const limit = Math.floor(maxGraphemes)
  if (!text || limit <= 0) return ''
  // Every grapheme cluster occupies at least one UTF-16 code unit, so a string
  // whose UTF-16 length is already within `limit` never exceeds `limit` clusters.
  if (text.length <= limit) return text

  const ellipsis = options?.ellipsis ?? ''
  const ellipsisGraphemes = ellipsis ? graphemeLength(ellipsis, segmenter) : 0
  const keepCount = Math.max(0, limit - ellipsisGraphemes)

  let kept = ''
  let seen = 0
  for (const cluster of iterateGraphemes(text, segmenter)) {
    seen += 1
    if (seen <= keepCount) {
      kept += cluster
    }
    if (seen > limit) {
      if (ellipsis && ellipsisGraphemes > limit) {
        return truncateByGraphemes(ellipsis, limit, undefined, segmenter)
      }
      const prefix = options?.trimEndBeforeEllipsis ? kept.trimEnd() : kept
      return ellipsis ? `${prefix}${ellipsis}` : prefix
    }
  }
  return text
}
