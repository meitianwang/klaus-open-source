import type { ResolvedPos } from 'prosemirror-model'
import { TextSelection, type Command, type EditorState } from 'prosemirror-state'

/** Find the start (-1) or end (1) of the current logical line within a textblock. */
export function logicalLineBoundary($pos: ResolvedPos, direction: -1 | 1): number | null {
  let depth = $pos.depth
  while (depth > 0 && !$pos.node(depth).isTextblock) depth--
  if (!$pos.node(depth).isTextblock) return null
  const block = $pos.node(depth), blockStart = $pos.start(depth)
  const offset = $pos.pos - blockStart
  if (direction < 0) {
    let lineStart = 0
    block.forEach((child, childOffset) => {
      if (childOffset >= offset) return
      if (child.type.name === 'hard_break') {
        lineStart = childOffset + child.nodeSize
      } else if (child.isText && child.text) {
        const limit = Math.min(child.text.length, offset - childOffset)
        if (limit > 0) {
          const newline = child.text.lastIndexOf('\n', limit - 1)
          if (newline >= 0) lineStart = childOffset + newline + 1
        }
      }
    })
    return blockStart + lineStart
  }
  let lineEnd = block.content.size
  let found = false
  block.forEach((child, childOffset) => {
    if (found || childOffset + child.nodeSize <= offset) return
    if (child.type.name === 'hard_break') {
      if (childOffset >= offset) {
        lineEnd = childOffset
        found = true
      }
    } else if (child.isText && child.text) {
      const from = Math.max(0, offset - childOffset)
      const newline = child.text.indexOf('\n', from)
      if (newline >= 0) {
        lineEnd = childOffset + newline
        found = true
      }
    }
  })
  return blockStart + lineEnd
}

/** Move or extend the selection to the current logical line boundary. */
export function selectLogicalLineBoundary(direction: -1 | 1, extend = false): Command {
  return (state, dispatch) => {
    const { selection } = state
    const $origin = extend ? selection.$head : direction < 0 ? selection.$from : selection.$to
    const target = logicalLineBoundary($origin, direction)
    if (target === null) return false
    const next = extend
      ? TextSelection.create(state.doc, selection.anchor, target)
      : TextSelection.create(state.doc, target)
    if (!selection.eq(next)) dispatch?.(state.tr.setSelection(next).scrollIntoView())
    return true
  }
}

/**
 * Let native browser editing handle modified horizontal selection and macOS
 * line deletion across inline tokens and hard breaks instead of stepping a
 * single leaf node.
 */
export function shouldDeferNativeHorizontalKey(
  event: KeyboardEvent,
  appleKeyboard: boolean,
  state: EditorState,
): boolean {
  if (event.defaultPrevented) return false
  if (
    event.shiftKey
    && (event.metaKey || event.altKey || event.ctrlKey)
    && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
  ) {
    return true
  }
  if (
    appleKeyboard
    && event.metaKey
    && !event.shiftKey
    && !event.altKey
    && !event.ctrlKey
    && event.key === 'Backspace'
    && state.selection.empty
    && state.selection.$from.parentOffset > 0
  ) {
    return true
  }
  return false
}
