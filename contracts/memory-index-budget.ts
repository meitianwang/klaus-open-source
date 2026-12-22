export const MAX_MEMORY_INDEX_LINES = 200
export const MAX_MEMORY_INDEX_BYTES = 25_000
export const MAX_MEMORY_INDEX_KB = 25

export interface MemoryIndexBudget {
  lineCount: number
  maxLines: number
  byteCount: number
  maxBytes: number
  lineExceeded: boolean
  byteExceeded: boolean
  exceeded: boolean
}

const utf8Encoder = new TextEncoder()

/** Match `MEMORY.md` inside memory-scoped surfaces (`agent-memory/MEMORY.md`, `projects/.../memory/MEMORY.md`, or absolute paths). */
export function isMemoryIndexPath(filePath: string | null | undefined): boolean {
  if (typeof filePath !== 'string') return false
  const trimmed = filePath.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  return /(?:^|[\\/])MEMORY\.md$/.test(trimmed)
}

/** Match an engine or resident-bot memory index opened inside the general workspace file viewer/editor. */
export function isWorkspaceMemoryIndexPath(filePath: string | null | undefined): boolean {
  if (typeof filePath !== 'string') return false
  const trimmed = filePath.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  return /(?:^|[\\/])(?:agent-memory|projects[\\/][^\\/]+[\\/]memory|bots[\\/][^\\/]+)[\\/]MEMORY\.md$/.test(trimmed)
}

/**
 * Evaluate `MEMORY.md` against the engine's conversation startup caps
 * (`200` lines and `25,000` UTF-8 bytes).
 */
export function inspectMemoryIndexBudget(content: string, totalByteLength?: number): MemoryIndexBudget {
  const text = typeof content === 'string' ? content : ''
  const encodedBytes = utf8Encoder.encode(text).byteLength
  const byteCount = typeof totalByteLength === 'number' && Number.isFinite(totalByteLength) && totalByteLength > encodedBytes
    ? Math.floor(totalByteLength)
    : encodedBytes
  const lineCount = text.length === 0 ? 0 : text.split('\n').length
  const lineExceeded = lineCount > MAX_MEMORY_INDEX_LINES
  const byteExceeded = byteCount > MAX_MEMORY_INDEX_BYTES
  return {
    lineCount,
    maxLines: MAX_MEMORY_INDEX_LINES,
    byteCount,
    maxBytes: MAX_MEMORY_INDEX_BYTES,
    lineExceeded,
    byteExceeded,
    exceeded: lineExceeded || byteExceeded,
  }
}

/**
 * Format UTF-8 byte count in decimal KB (`1 KB = 1,000 bytes` to match the `25,000`-byte cap).
 * Any value over `25,000` bytes rounds up to at least `25.1` so `25,001` bytes never prints `25 / 25 KB`.
 */
export function formatMemoryIndexKilobytes(byteCount: number): string {
  if (!Number.isFinite(byteCount) || byteCount <= 0) return '0'
  if (byteCount > MAX_MEMORY_INDEX_BYTES) {
    const tenths = Math.max(251, Math.ceil(byteCount / 100))
    return (tenths / 10).toFixed(1).replace(/\.0$/, '')
  }
  if (byteCount < 100) return '0.1'
  return (Math.round(byteCount / 100) / 10).toFixed(1).replace(/\.0$/, '')
}
