import { describe, expect, test } from 'bun:test'
import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state'
import { composerDocumentFromText, composerDocumentSchema as schema } from './document-model'
import { projectComposerDocument } from './document-projection'
import { selectLogicalLineBoundary, shouldDeferNativeHorizontalKey } from './line-keys'

function paragraphFixture(text: string, tokens: { start: number; end: number; value: string; data: unknown }[] = [], from = 0, to = from) {
  const doc = composerDocumentFromText(text, tokens)
  const projection = projectComposerDocument(doc)
  const docFrom = projection.documentPosition(from, from === to ? 1 : -1)
  const docTo = projection.documentPosition(to, 1)
  let state = EditorState.create({
    doc,
    selection: TextSelection.create(doc, docFrom, docTo),
  })
  return {
    state: () => state,
    range: () => {
      const map = projectComposerDocument(state.doc)
      return {
        start: map.textOffset(state.selection.from, -1),
        end: map.textOffset(state.selection.to, 1),
        head: map.textOffset(state.selection.head, state.selection.head <= state.selection.anchor ? -1 : 1),
      }
    },
    run: (direction: -1 | 1, extend = false) =>
      selectLogicalLineBoundary(direction, extend)(state, transaction => {
        state = state.apply(transaction)
      }),
  }
}

describe('composer logical line boundaries', () => {
  test('moves and extends within the active hard-break line instead of jumping across the whole paragraph', () => {
    const multiline = 'first line\nsecond line here\nthird line'

    const start = paragraphFixture(multiline, [], 18)
    expect(start.run(-1)).toBe(true)
    expect(start.range()).toEqual({ start: 11, end: 11, head: 11 })
    expect(start.run(-1)).toBe(true)
    expect(start.range()).toEqual({ start: 11, end: 11, head: 11 })

    const end = paragraphFixture(multiline, [], 18)
    expect(end.run(1)).toBe(true)
    expect(end.range()).toEqual({ start: 27, end: 27, head: 27 })
    expect(end.run(1)).toBe(true)
    expect(end.range()).toEqual({ start: 27, end: 27, head: 27 })

    const extendStart = paragraphFixture(multiline, [], 18)
    expect(extendStart.run(-1, true)).toBe(true)
    expect(extendStart.range()).toEqual({ start: 11, end: 18, head: 11 })
    expect(extendStart.run(-1, true)).toBe(true)
    expect(extendStart.range()).toEqual({ start: 11, end: 18, head: 11 })

    const extendEnd = paragraphFixture(multiline, [], 18)
    expect(extendEnd.run(1, true)).toBe(true)
    expect(extendEnd.range()).toEqual({ start: 18, end: 27, head: 27 })
    expect(extendEnd.run(1, true)).toBe(true)
    expect(extendEnd.range()).toEqual({ start: 18, end: 27, head: 27 })
  })

  test('collapses multi-line selections relative to selection edges', () => {
    const multiline = 'first line\nsecond line here\nthird line'

    const toStart = paragraphFixture(multiline, [], 4, 18)
    expect(toStart.run(-1)).toBe(true)
    expect(toStart.range()).toEqual({ start: 0, end: 0, head: 0 })

    const toEnd = paragraphFixture(multiline, [], 4, 18)
    expect(toEnd.run(1)).toBe(true)
    expect(toEnd.range()).toEqual({ start: 27, end: 27, head: 27 })
  })

  test('crosses inline reference and quote tokens at logical line starts and ends', () => {
    const tokenValue = '[@app.ts](file:///app.ts)'
    const leadingText = `first line\n${tokenValue} second\nthird`
    const leadingTokens = [{ start: 11, end: 11 + tokenValue.length, value: tokenValue, data: { kind: 'file' } }]

    const startMove = paragraphFixture(leadingText, leadingTokens, 43)
    expect(startMove.run(-1)).toBe(true)
    expect(startMove.range()).toEqual({ start: 11, end: 11, head: 11 })

    const startExtend = paragraphFixture(leadingText, leadingTokens, 43)
    expect(startExtend.run(-1, true)).toBe(true)
    expect(startExtend.range()).toEqual({ start: 11, end: 43, head: 11 })

    const trailingText = `first line\nsecond ${tokenValue}\nthird`
    const trailingTokens = [{ start: 18, end: 18 + tokenValue.length, value: tokenValue, data: { kind: 'file' } }]

    const endMove = paragraphFixture(trailingText, trailingTokens, 11)
    expect(endMove.run(1)).toBe(true)
    expect(endMove.range()).toEqual({ start: 43, end: 43, head: 43 })

    const endExtend = paragraphFixture(trailingText, trailingTokens, 11)
    expect(endExtend.run(1, true)).toBe(true)
    expect(endExtend.range()).toEqual({ start: 11, end: 43, head: 43 })
  })

  test('handles newline-delimited logical lines inside code blocks including leading newlines', () => {
    const code = schema.nodes.code_block.create(null, schema.text('\nalpha\nbeta gamma\ndelta'))
    const doc = schema.nodes.doc.create(null, [code])

    let atLeadingNewline = EditorState.create({ doc, selection: TextSelection.create(doc, 1) })
    expect(selectLogicalLineBoundary(-1)(atLeadingNewline, tr => { atLeadingNewline = atLeadingNewline.apply(tr) })).toBe(true)
    expect(atLeadingNewline.selection.from).toBe(1)

    let midLine = EditorState.create({ doc, selection: TextSelection.create(doc, 13) })
    expect(selectLogicalLineBoundary(-1)(midLine, tr => { midLine = midLine.apply(tr) })).toBe(true)
    expect(midLine.selection.from).toBe(8)
    expect(selectLogicalLineBoundary(1)(midLine, tr => { midLine = midLine.apply(tr) })).toBe(true)
    expect(midLine.selection.from).toBe(18)

    const hrDoc = schema.nodes.doc.create(null, [schema.nodes.horizontal_rule.create()])
    const hrState = EditorState.create({ doc: hrDoc, selection: NodeSelection.create(hrDoc, 0) })
    expect(selectLogicalLineBoundary(-1)(hrState)).toBe(false)
  })
})

describe('native horizontal key handoff', () => {
  const doc = composerDocumentFromText('hello [@app.ts](file:///app.ts)', [
    { start: 6, end: 31, value: '[@app.ts](file:///app.ts)', data: { kind: 'file' } },
  ])
  const endState = EditorState.create({ doc, selection: TextSelection.create(doc, doc.content.size - 1) })
  const startState = EditorState.create({ doc, selection: TextSelection.create(doc, 1) })
  const rangeState = EditorState.create({ doc, selection: TextSelection.create(doc, 1, doc.content.size - 1) })

  function fakeKey(overrides: Partial<KeyboardEvent>): KeyboardEvent {
    return {
      key: 'ArrowLeft',
      shiftKey: false,
      metaKey: false,
      altKey: false,
      ctrlKey: false,
      defaultPrevented: false,
      ...overrides,
    } as KeyboardEvent
  }

  test('defers modified Shift+ArrowLeft/Right to native editing while preserving plain Shift+Arrow leaf stepping', () => {
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowLeft', shiftKey: true, metaKey: true }), true, endState)).toBe(true)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowRight', shiftKey: true, metaKey: true }), true, startState)).toBe(true)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowLeft', shiftKey: true, altKey: true }), true, endState)).toBe(true)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowLeft', shiftKey: true, ctrlKey: true }), false, endState)).toBe(true)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowRight', shiftKey: true, ctrlKey: true }), false, startState)).toBe(true)

    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowLeft', shiftKey: true }), true, endState)).toBe(false)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowLeft', metaKey: true }), true, endState)).toBe(false)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'ArrowUp', shiftKey: true, metaKey: true }), true, endState)).toBe(false)
  })

  test('defers macOS Cmd+Backspace inside a line while keeping block-start join and range delete on document commands', () => {
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'Backspace', metaKey: true }), true, endState)).toBe(true)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'Backspace', metaKey: true }), false, endState)).toBe(false)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'Backspace', metaKey: true }), true, startState)).toBe(false)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'Backspace', metaKey: true }), true, rangeState)).toBe(false)
    expect(shouldDeferNativeHorizontalKey(fakeKey({ key: 'Backspace', altKey: true }), true, endState)).toBe(false)
  })
})
