/**
 * Deep-jump highlighting and auto-expand coordination for cross-session search hits.
 * Lives in the `transcript-modules` async chunk to keep `chat.ts` lean.
 */

const SEARCH_JUMP_HIGHLIGHT_NAME = 'klaus-search-jump'
const SEARCH_JUMP_DURATION_MS = 2600

let activeClearTimer: ReturnType<typeof setTimeout> | null = null
let activeElement: HTMLElement | null = null

export function clearSearchJumpHighlight(): void {
  if (activeClearTimer !== null) {
    globalThis.clearTimeout(activeClearTimer)
    activeClearTimer = null
  }
  if (activeElement) {
    activeElement.removeAttribute('data-search-jump-highlight')
    activeElement = null
  }
  const registry = typeof CSS !== 'undefined' ? (CSS as unknown as { highlights?: Map<string, unknown> }).highlights : undefined
  registry?.delete(SEARCH_JUMP_HIGHLIGHT_NAME)
}

function collectKeywordRanges(root: HTMLElement, query: string): Range[] {
  const needle = query.trim().toLowerCase()
  if (!needle || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return []
  const ranges: Range[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let node: Node | null = walker.nextNode()
  while (node && ranges.length < 16) {
    const text = node.nodeValue || ''
    const lower = text.toLowerCase()
    let offset = 0
    while (offset < lower.length && ranges.length < 16) {
      const idx = lower.indexOf(needle, offset)
      if (idx === -1) break
      const range = document.createRange()
      range.setStart(node, idx)
      range.setEnd(node, idx + needle.length)
      ranges.push(range)
      offset = idx + needle.length
    }
    node = walker.nextNode()
  }
  return ranges
}

/**
 * Apply a transient pulse highlight ring and optional CSS Custom Highlight API
 * keyword highlight to a jumped transcript element.
 */
export function applySearchJumpHighlight(element: HTMLElement | null, query?: string): void {
  if (!element) return
  clearSearchJumpHighlight()
  // Restart pulse animation reliably even when jumping to the same element twice.
  element.removeAttribute('data-search-jump-highlight')
  void element.offsetWidth
  element.setAttribute('data-search-jump-highlight', '1')
  activeElement = element

  const HighlightCtor = typeof window !== 'undefined'
    ? (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
    : undefined
  const registry = typeof CSS !== 'undefined'
    ? (CSS as unknown as { highlights?: Map<string, unknown> }).highlights
    : undefined
  if (query && HighlightCtor && registry) {
    try {
      const ranges = collectKeywordRanges(element, query)
      if (ranges.length > 0) {
        registry.set(SEARCH_JUMP_HIGHLIGHT_NAME, new HighlightCtor(...ranges))
      }
    } catch {
      // Ignore environments with partial Highlight API support; pulse ring still applies.
    }
  }

  activeClearTimer = globalThis.setTimeout(() => {
    clearSearchJumpHighlight()
  }, SEARCH_JUMP_DURATION_MS)
}

export interface TranscriptJumpTarget {
  frameKey: string
  foldKey?: string
  toolCallIds?: string[]
  turnId?: string
}

/**
 * Open a subagent drawer inside the active session and scroll/highlight the
 * matched subagent message once `#subagent-messages` finishes rendering.
 */
export async function openSubagentSearchJump(
  subagentId: string,
  messageUuid?: string,
  query?: string,
): Promise<boolean> {
  if (!subagentId || typeof window === 'undefined' || typeof document === 'undefined') return false
  const panel = (window as any).KlausSubagentPanel as {
    openByConversationId?: (id: string) => Promise<boolean> | void
    openByTaskId?: (id: string) => void
  } | undefined
  if (!panel) return false
  try {
    if (typeof panel.openByConversationId === 'function') {
      await panel.openByConversationId(subagentId)
    } else if (typeof panel.openByTaskId === 'function') {
      panel.openByTaskId(subagentId)
    }
  } catch {
    panel.openByTaskId?.(subagentId)
  }

  const maxAttempts = 25
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const container = document.getElementById('subagent-messages')
    if (container) {
      let target: HTMLElement | null = null
      if (messageUuid) {
        const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(messageUuid)
          : messageUuid.replace(/"/g, '\\"')
        target = container.querySelector<HTMLElement>(`[data-uuid="${escaped}"]`)
      }
      if (!target && query) {
        const needle = query.trim().toLowerCase()
        if (needle) {
          const candidates = container.querySelectorAll<HTMLElement>('[data-uuid], .msg, .message')
          for (const el of candidates) {
            if ((el.textContent || '').toLowerCase().includes(needle)) {
              target = el
              break
            }
          }
        }
      }
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' })
        applySearchJumpHighlight(target, query)
        return true
      }
    }
    await new Promise<void>(resolve => window.setTimeout(resolve, 60))
  }
  return false
}

export interface TranscriptJumpDetail {
  uuid?: string
  turnId?: string
  query?: string
}

/** Resolve the best DOM node inside a rendered turn frame for a jump detail. */
export function findJumpTargetElement(row: HTMLElement, detail: TranscriptJumpDetail): HTMLElement | null {
  if (detail.uuid) {
    const exact = Array.from(row.querySelectorAll<HTMLElement>('[data-uuid]')).find(el => el.dataset.uuid === detail.uuid)
    if (exact) return exact
  }
  if (detail.turnId) {
    const byTurn = row.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(detail.turnId)}"]`)
    if (byTurn) return byTurn
  }
  return row.querySelector<HTMLElement>('.msg-group') ?? row
}
