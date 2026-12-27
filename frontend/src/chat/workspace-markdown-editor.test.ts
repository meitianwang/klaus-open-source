
import { describe, expect, test } from 'bun:test'
import { EditorState, Transaction } from '@codemirror/state'
import { history, undo, undoDepth } from '@codemirror/commands'
import {
  buildMarkdownReadingAnchor,
  estimateMarkdownWidgetHeight,
  markdownExternalChanges,
  markdownLineSeparator,
  markdownQuoteLocation,
  markdownTaskChange,
  planMarkdownPresentation,
  resolveMarkdownReadingAnchor,
  safeMarkdownHref,
} from './workspace-markdown-editor'

describe('live Markdown presentation', () => {
  test('escaped punctuation is rendered without exposing its source marker', () => {
    const source = 'A\\|B and \\*literal\\*'
    const hidden = planMarkdownPresentation(source).filter(spec => spec.kind === 'hide')
    expect(hidden.map(spec => source.slice(spec.from, spec.to))).toEqual(['\\', '\\', '\\'])
    expect(planMarkdownPresentation(source, [{ from: 1, to: 1 }]).filter(spec => spec.kind === 'hide')).toEqual([])
  })
  test('conceals syntax outside the selection and exposes the active span', () => {
    const source = '# Heading\n\nA **strong** and *soft* paragraph.\n'
    const headingMarker = planMarkdownPresentation(source).find(spec => spec.kind === 'hide' && spec.from === 0)
    expect(headingMarker).toMatchObject({ from: 0, to: 2 })
    const strong = source.indexOf('**strong**')
    const soft = source.indexOf('*soft*')
    const active = planMarkdownPresentation(source, [{ from: strong + 3, to: strong + 3 }])
    expect(active.some(spec => spec.kind === 'hide' && spec.from === strong)).toBe(false)
    expect(active.some(spec => spec.kind === 'hide' && spec.from === soft)).toBe(true)
    expect(planMarkdownPresentation(source, [{ from: 4, to: 4 }]).some(spec => spec.kind === 'hide' && spec.from === 0)).toBe(true)
    expect(planMarkdownPresentation(source, [{ from: 1, to: 1 }]).some(spec => spec.kind === 'hide' && spec.from === 0)).toBe(false)
  })

  test('block syntax marks stay concealed while the caret edits their text', () => {
    const source = '## Section\n\n- item\n\n> quote\n'
    const caretIn = (needle: string, offset = 0) => { const from = source.indexOf(needle) + offset; return { from, to: from } }
    const headingFrom = source.indexOf('## Section'), listFrom = source.indexOf('- item'), quoteFrom = source.indexOf('> quote')
    const editing = planMarkdownPresentation(source, [caretIn('Section', 2), caretIn('item', 1), caretIn('quote', 1)])
    expect(editing.some(spec => spec.kind === 'hide' && spec.from === headingFrom && spec.to === headingFrom + 3)).toBe(true)
    expect(editing.some(spec => spec.kind === 'mark' && spec.from === listFrom && spec.to === listFrom + 2)).toBe(true)
    expect(editing.some(spec => spec.kind === 'hide' && spec.from === quoteFrom && spec.to === quoteFrom + 2)).toBe(true)
    const inMarks = planMarkdownPresentation(source, [caretIn('## Section', 1)])
    expect(inMarks.some(spec => spec.kind === 'hide' && spec.from === headingFrom)).toBe(false)
  })

  test('non-empty text selections keep rendered syntax concealed across blocks, inline marks and widgets', () => {
    const source = [
      '# Heading',
      '',
      'A **strong**, *soft*, ~~deleted~~, `code` and [link](./next.md) with \\*escaped\\* and $a+b$.',
      '',
      '- [ ] task',
      '- bullet',
      '',
      '> quote',
      '',
      '| Left | Right |',
      '| :--- | ---: |',
      '| **One** | `Two` |',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '---',
    ].join('\n')
    const baseline = planMarkdownPresentation(source)
    const fullSelection = planMarkdownPresentation(source, [{ from: 0, to: source.length }])
    expect(fullSelection).toEqual(baseline)
    const partialSelection = planMarkdownPresentation(source, [{ from: source.indexOf('**strong**') + 2, to: source.indexOf('(./next.md)') + 5 }])
    expect(partialSelection).toEqual(baseline)
  })

  test('resolves reference links and images without changing their source', () => {
    const source = '[Read][doc] and ![Plot][image]\n\n[doc]: ./notes.md "Notes"\n[image]: ./plot.png\n'
    const specs = planMarkdownPresentation(source)
    expect(specs.find(spec => spec.kind === 'mark' && spec.href)).toMatchObject({ href: './notes.md', from: 1, to: 5 })
    expect(specs.find(spec => spec.kind === 'image')).toMatchObject({ href: './plot.png', alt: 'Plot', block: false })
    expect(source).toContain('[doc]: ./notes.md "Notes"')
  })

  test('renders GFM tables until their source is selected', () => {
    const table = '| Left | Right |\n| :--- | ---: |\n| **One** | `Two` |'
    const source = 'Intro\n\n' + table + '\n\nEnd'
    const from = source.indexOf('|')
    expect(planMarkdownPresentation(source).find(spec => spec.kind === 'table')).toMatchObject({ from, to: from + table.length, value: table, block: true })
    expect(planMarkdownPresentation(source, [{ from: from + 10, to: from + 10 }]).some(spec => spec.kind === 'table')).toBe(false)
    // Inline decorations inside a table replacement would otherwise overlap it.
    expect(planMarkdownPresentation(source).filter(spec => spec.from > from && spec.to < from + table.length)).toEqual([])
  })

  test('treats diagram fences as source while editing and as real diagram widgets otherwise', () => {
    const source = '```mermaid\nflowchart LR\n  A --> B\n```\n\n```js\nconst n = 1\n```'
    const specs = planMarkdownPresentation(source)
    expect(specs.find(spec => spec.kind === 'diagram')).toMatchObject({ value: 'flowchart LR\n  A --> B', block: true })
    expect(specs.filter(spec => spec.kind === 'diagram')).toHaveLength(1)
    const pos = source.indexOf('A -->')
    expect(planMarkdownPresentation(source, [{ from: pos, to: pos }]).some(spec => spec.kind === 'diagram')).toBe(false)
    expect(specs.some(spec => spec.kind === 'line' && spec.from === source.indexOf('const'))).toBe(true)
  })

  test('renders inline and display math without interpreting code or currency as math', () => {
    const source = 'Inline $a+b$, \\(c_1 + c_2\\), and `$raw$`. Price $5 and $6.\n\n$$\nx^2 + y^2\n$$\n\n\\[\nE = mc^2\n\\]\n\n```tex\n$literal$\n```'
    const maths = planMarkdownPresentation(source).filter(spec => spec.kind === 'math')
    expect(maths.map(spec => ({ value: spec.value, block: spec.block }))).toEqual([
      { value: 'a+b', block: false },
      { value: 'c_1 + c_2', block: false },
      { value: 'x^2 + y^2', block: true },
      { value: 'E = mc^2', block: true },
    ])
    const from = source.indexOf('a+b')
    expect(planMarkdownPresentation(source, [{ from, to: from }]).filter(spec => spec.kind === 'math')).toHaveLength(3)
  })

  test('preserves multi-subscript tensor math and suppresses nested emphasis or conceal decorations inside math', () => {
    const source = '洛伦兹变换 $x\'^\\mu = \\Lambda^\\mu{}_\\nu x^\\nu + \\Lambda^\\nu{}_\\mu$ 与 **加粗 $p_\\mu p^\\mu = m^2$ 文字**，正则 `/\\(foo|bar\\)/g` 与 /\\(foo|bar\\)/g 及 \\[链接\\](https://example.com) 保持字面量。'
    const specs = planMarkdownPresentation(source)
    const maths = specs.filter(spec => spec.kind === 'math')
    expect(maths.map(spec => ({ value: spec.value, block: spec.block }))).toEqual([
      { value: 'x\'^\\mu = \\Lambda^\\mu{}_\\nu x^\\nu + \\Lambda^\\nu{}_\\mu', block: false },
      { value: 'p_\\mu p^\\mu = m^2', block: false },
    ])
    for (const math of maths) {
      const innerOverlaps = specs.filter(spec =>
        spec !== math &&
        (spec.kind === 'mark' || spec.kind === 'hide') &&
        spec.from < math.to &&
        spec.to > math.from &&
        !(spec.kind === 'mark' && spec.from < math.from && spec.to > math.to),
      )
      expect(innerOverlaps).toEqual([])
    }
    const boldStart = source.indexOf('**加粗')
    const boldEnd = source.indexOf('文字**') + 4
    expect(specs.some(spec => spec.kind === 'mark' && spec.from === boldStart && spec.to === boldEnd)).toBe(true)
  })

  test('supports setext headings, quotes, strike-through, lists and thematic breaks', () => {
    const source = 'Heading\n=======\n\n> Quote with ~~deleted~~ text and 11~16 KB to 3~5 KB\n\n- Item\n\n---'
    const specs = planMarkdownPresentation(source)
    expect(specs.some(spec => spec.kind === 'hide' && source.slice(spec.from, spec.to) === '\n=======')).toBe(true)
    expect(specs.some(spec => spec.kind === 'hide' && source.slice(spec.from, spec.to) === '> ')).toBe(true)
    expect(specs.some(spec => spec.kind === 'hide' && source.slice(spec.from, spec.to) === '~~')).toBe(true)
    expect(specs.some(spec => spec.kind === 'hide' && source.slice(spec.from, spec.to) === '~')).toBe(false)
    expect(specs.some(spec => spec.kind === 'rule')).toBe(true)
  })

  test('keeps raw HTML literal and rejects active content navigation', () => {
    const source = '<script>alert(1)</script>\n\n[Bad](javascript:alert)\n\n![Bad](data:image/svg+xml,bad)'
    const specs = planMarkdownPresentation(source)
    expect(specs.some(spec => spec.kind === 'image')).toBe(false)
    expect(specs.some(spec => spec.href?.startsWith('javascript:'))).toBe(false)
  })

  test('normalizes nested quote table presentation while retaining source offsets', () => {
    const source = '> > Nested\n\n> | A | B |\n> | - | - |\n> | C | D |'
    const specs = planMarkdownPresentation(source)
    expect(specs.filter(spec => spec.kind === 'hide' && spec.from < 5)).toEqual([{ kind: 'hide', from: 0, to: 4 }])
    expect(specs.find(spec => spec.kind === 'table')).toMatchObject({ from: source.indexOf('|'), to: source.length, value: '| A | B |\n| - | - |\n| C | D |' })
  })
})

describe('document line endings', () => {
  test('retains homogeneous and mixed newline bytes through a raw marker edit', () => {
    for (const source of ['- [ ] Task\r\nNext\r\n', '- [ ] Task\nNext\n', '- [ ] Task\rNext\r', '- [ ] Task\r\nNext\nLast\r\n']) {
      const state = EditorState.create({ doc: source, extensions: [EditorState.lineSeparator.of(markdownLineSeparator(source))] })
      expect(state.sliceDoc()).toBe(source)
      const change = markdownTaskChange(state.doc.toString(), 2, true)!
      expect(state.update({ changes: change }).state.sliceDoc()).toBe(source.replace('[ ]', '[x]'))
    }
  })
})

describe('task marker editing', () => {
  test('updates only the checkbox character, preserving all unrelated bytes', () => {
    const source = '- [ ]  Keep **spacing**\n- [X] Other\n'
    const task = planMarkdownPresentation(source).find(spec => spec.kind === 'task')!
    expect(task).toMatchObject({ from: 2, to: 5, checked: false })
    const change = markdownTaskChange(source, task.from, true)!
    expect(EditorState.create({ doc: source }).update({ changes: change }).state.doc.toString()).toBe('- [x]  Keep **spacing**\n- [X] Other\n')
    expect(markdownTaskChange(source, source.indexOf('[X]'), false)).toEqual({ from: source.indexOf('[X]') + 1, to: source.indexOf('[X]') + 2, insert: ' ' })
  })

  test('exposes a selected marker and rejects stale marker positions', () => {
    const source = '- [ ] Task'
    expect(planMarkdownPresentation(source, [{ from: 3, to: 3 }]).some(spec => spec.kind === 'task')).toBe(false)
    expect(markdownTaskChange(source, 0, true)).toBeNull()
    expect(markdownTaskChange(source, -1, true)).toBeNull()
    expect(markdownTaskChange('plain text', 2, true)).toBeNull()
  })
})

describe('Markdown navigation', () => {
  test('allows host-managed paths and normal links', () => {
    for (const href of ['https://example.com', './notes.md', '../plot.png', '/tmp/a b.png', 'C:\\docs\\a.md', '#heading', 'file:///tmp/a.md', 'klaus-media://session/a.png']) expect(safeMarkdownHref(href)).toBe(href)
  })

  test('rejects executable schemes, control characters and unknown protocols', () => {
    for (const href of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'vbscript:run', 'data:text/html,evil', 'java\nscript:alert(1)', 'unknown:payload', '\u0000/tmp/a']) expect(safeMarkdownHref(href)).toBe('')
    expect(safeMarkdownHref('mailto:a@example.com', true)).toBe('')
    expect(safeMarkdownHref('mailto:a@example.com')).toBe('mailto:a@example.com')
  })
})


describe('external document synchronization', () => {
  test('keeps an earlier undo entry when another view changes an unrelated line', () => {
    let state = EditorState.create({ doc: '# Heading\n\nBody', extensions: [history()] })
    state = state.update({ changes: { from: state.doc.length, insert: '\nDocument edit' } }).state
    const external = 'Source edit\n' + state.doc.toString()
    state = state.update({ changes: markdownExternalChanges(state, external), annotations: Transaction.addToHistory.of(false) }).state
    expect(undoDepth(state)).toBe(1)
    expect(undo({ state, dispatch(transaction) { state = transaction.state } })).toBe(true)
    expect(state.doc.toString()).toBe('Source edit\n# Heading\n\nBody')
  })
})

test('quotes the nearest heading and excludes the untouched next line', () => {
  const source = '# First\n## Details ##\nselected\nnext'
  const doc = EditorState.create({ doc: source }).doc
  expect(markdownQuoteLocation(doc, source.indexOf('selected'), source.indexOf('next')))
    .toEqual({ startLine: 3, endLine: 3, section: 'Details' })
})

describe('reading anchor preservation across external updates', () => {
  test('maps untouched lines and keeps exact offsetInBlock when content changes above', () => {
    const original = [
      '# Draft',
      '',
      '## Section 1',
      'Line A',
      'Line B',
      '',
      '## Section 2',
      '| Col 1 | Col 2 |',
      '| --- | --- |',
      '| Alpha | Beta |',
      '| Gamma | Delta |',
    ].join('\n')
    const updated = [
      '# Draft',
      '',
      '## Section 1',
      'Inserted intro 1',
      'Inserted intro 2',
      'Inserted intro 3',
      'Line A',
      'Line B',
      '',
      '## Section 2',
      '| Col 1 | Col 2 |',
      '| --- | --- |',
      '| Alpha | Beta |',
      '| Gamma | Delta |',
    ].join('\n')
    const state = EditorState.create({ doc: original })
    const tablePos = original.indexOf('| Col 1 |')
    const anchor = buildMarkdownReadingAnchor(state.doc, tablePos, 144, 0)
    const changes = markdownExternalChanges(state, updated)
    const nextState = state.update({ changes }).state
    const resolved = resolveMarkdownReadingAnchor(state.doc, nextState.doc, changes, anchor)
    expect(nextState.doc.lineAt(resolved.pos).text).toBe('| Col 1 | Col 2 |')
    expect(resolved.offsetInBlock).toBe(144)
  })

  test('stays anchored on the matching section table even when a full rewrite covers the anchor', () => {
    const original = [
      '# Script',
      '## Part 1',
      'Old opening paragraph one.',
      'Old opening paragraph two.',
      '### 2. Comparison Table (2026-12-09)',
      '| Previous | New |',
      '| --- | --- |',
      '| Old row 1 | New detail 1 |',
      '| Old row 2 | New detail 2 |',
      '### 3. Checklist',
      'Item 1',
      'Item 2',
    ].join('\n')
    const rewritten = [
      '# Script',
      '## Part 1',
      'Completely rewritten opening paragraph A.',
      'Completely rewritten opening paragraph B.',
      'Completely rewritten opening paragraph C.',
      'Completely rewritten opening paragraph D.',
      '### 2. Comparison Table (2026-12-09 Revised)',
      '| Previous Episode | Revised Incremental Points |',
      '| --- | --- |',
      '| Revised row 1 | Expanded detail 1 |',
      '| Revised row 2 | Expanded detail 2 |',
      '| Revised row 3 | Expanded detail 3 |',
      '### 3. Checklist',
      'Item 1',
      'Item 2',
    ].join('\n')
    const state = EditorState.create({ doc: original })
    const anchor = buildMarkdownReadingAnchor(state.doc, original.indexOf('| Old row 1 |'), 180, 0)
    expect(anchor.inTable).toBe(true)
    const changes = markdownExternalChanges(state, rewritten)
    const nextState = state.update({ changes }).state
    const resolved = resolveMarkdownReadingAnchor(state.doc, nextState.doc, changes, anchor)
    expect(nextState.doc.lineAt(resolved.pos).text).toBe('| Previous Episode | Revised Incremental Points |')
    expect(resolved.offsetInBlock).toBe(180)
  })

  test('stays proportionally inside a rewritten section instead of snapping to the diff start or EOF', () => {
    const original = [
      '# Guide',
      '## Body',
      ...Array.from({ length: 20 }, (_, i) => `Old paragraph ${i + 1}`),
      '## Appendix',
      'Tail 1',
      'Tail 2',
    ].join('\n')
    const rewritten = [
      '# Guide',
      '## Body',
      ...Array.from({ length: 40 }, (_, i) => `Fresh draft entry number ${i + 1} with unrelated wording`),
      '## Appendix',
      'Tail 1',
      'Tail 2',
    ].join('\n')
    const state = EditorState.create({ doc: original })
    const anchor = buildMarkdownReadingAnchor(state.doc, original.indexOf('Old paragraph 11'), 12, 0)
    const changes = markdownExternalChanges(state, rewritten)
    const nextState = state.update({ changes }).state
    const resolved = resolveMarkdownReadingAnchor(state.doc, nextState.doc, changes, anchor)
    const resolvedLine = nextState.doc.lineAt(resolved.pos).number
    expect(resolvedLine).toBeGreaterThanOrEqual(18)
    expect(resolvedLine).toBeLessThanOrEqual(28)
  })

  test('estimates tall GFM table widget heights proportionally to row content', () => {
    const tallTable = [
      '| Column A | Column B |',
      '| --- | --- |',
      ...Array.from({ length: 6 }, (_, i) => `| Row ${i + 1} summary text | Detailed multi-sentence comparison text that wraps across several narrow column lines in the right panel |`),
    ].join('\n')
    const estimate = estimateMarkdownWidgetHeight({ kind: 'table', block: true, value: tallTable })
    expect(estimate).toBeGreaterThan(400)
    expect(estimate).toBeLessThanOrEqual(2400)
  })
})
