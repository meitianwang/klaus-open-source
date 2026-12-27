import { expect, test } from 'bun:test'
import { mapSourceLineOnUpdate, mapSourceSelectionsOnUpdate, sourceQuoteRange } from './workspace-source-editor'

test('quotes reverse selections without assigning an untouched final line', () => {
  expect(sourceQuoteRange('one\r\ntwo\r\nthree', { line: 2, character: 0 }, { line: 0, character: 1 }))
    .toEqual({ text: 'ne\r\ntwo\r\n', startLine: 1, endLine: 2 })
})

test('maps source reading line and selections across external prepends without jumping to EOF', () => {
  const before = Array.from({ length: 60 }, (_, i) => `line ${i + 1}: body`).join('\n')
  const after = [...Array.from({ length: 12 }, (_, i) => `prepended ${i + 1}`), ...before.split('\n')].join('\n')
  expect(mapSourceLineOnUpdate(before, after, 45)).toBe(57)
  expect(mapSourceSelectionsOnUpdate(before, after, [
    { start: { line: 44, character: 6 }, end: { line: 44, character: 6 }, direction: 'none' },
  ])).toEqual([
    { start: { line: 56, character: 6 }, end: { line: 56, character: 6 }, direction: 'none' },
  ])
})

test('clamps source selections within shorter rewritten files instead of overshooting to EOF', () => {
  const before = Array.from({ length: 80 }, (_, i) => `old line ${i + 1}`).join('\n')
  const after = Array.from({ length: 20 }, (_, i) => `new ${i + 1}`).join('\n')
  const mapped = mapSourceSelectionsOnUpdate(before, after, [
    { start: { line: 39, character: 10 }, end: { line: 39, character: 10 }, direction: 'none' },
  ])
  expect(mapped[0]!.start.line).toBeGreaterThanOrEqual(8)
  expect(mapped[0]!.start.line).toBeLessThanOrEqual(12)
  expect(mapped[0]!.start.character).toBeLessThanOrEqual(after.split('\n')[mapped[0]!.start.line]!.length)
})
