import { attachPanelQuoteToolbar } from './panel-quote-toolbar'
import { Annotation, ChangeSet, Compartment, EditorSelection, EditorState, StateEffect, StateField, Transaction, type Extension, type Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, drawSelection, dropCursor, keymap, type DecorationSet } from '@codemirror/view'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel, closeSearchPanel, searchPanelOpen, findNext, findPrevious } from '@codemirror/search'
import { markdown } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { tags } from '@lezer/highlight'
import { HighlightStyle } from '@codemirror/language'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfm } from 'micromark-extension-gfm'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { diffLines } from 'diff'
import katex from 'katex'
import { renderMarkdownHtml } from './markdown'
import { matchStandaloneBlockMath, scanMarkdownMathSpans } from './markdown-math'
import { attachCodeMirrorToc, extractMarkdownHeadings, resolveMarkdownHeadingAnchor, type CodeMirrorTocBinding } from './markdown-toc'
import styles from './workspace-markdown-editor.module.css'

export interface MarkdownReadingAnchor {
  pos: number
  lineNumber: number
  totalLines: number
  offsetInBlock: number
  scrollLeft: number
  lineText: string
  inTable: boolean
  sectionHeading: string
  sectionLineRatio: number
  docLineRatio: number
}

export interface MarkdownEditorSnapshot {
  state: EditorState
  scrollTop: number
  scrollLeft: number
  scrollSnapshot?: StateEffect<unknown>
  readingAnchor?: MarkdownReadingAnchor | null
}

export interface MarkdownEditorOptions {
  parent: HTMLElement
  path?: string
  content: string
  readOnly?: boolean
  onChange(content: string): void
  onSave?(): void | Promise<void>
  resolveImageUrl?(source: string): string | Promise<string>
  openLink?(href: string): boolean | void
  initialState?: MarkdownEditorSnapshot
  ariaLabel?: string
  toc?: boolean
  renderedOnly?: boolean
}

export interface MarkdownEditor {
  getContent(): string
  updateContent(content: string): void
  setReadOnly(value: boolean): void
  snapshot(): MarkdownEditorSnapshot
  goToLine(line: number, column?: number): void
  scrollToAnchor(href: string): boolean
  focus(): void
  find(direction?: 'next' | 'previous'): void
  destroy(): void
}

interface MarkdownNode {
  type: string
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: MarkdownNode[]
  value?: string
  depth?: number
  ordered?: boolean
  start?: number | null
  checked?: boolean | null
  url?: string
  title?: string | null
  alt?: string | null
  identifier?: string
  lang?: string | null
}

interface SourceRange { from: number; to: number }
export interface MarkdownPresentation {
  kind: 'hide' | 'mark' | 'line' | 'task' | 'image' | 'table' | 'math' | 'diagram' | 'rule'
  from: number
  to: number
  className?: string
  value?: string
  href?: string
  alt?: string
  title?: string
  checked?: boolean
  block?: boolean
  display?: boolean
  headingLevel?: number
}

const externalContent = Annotation.define<boolean>()
const focusEffect = StateEffect.define<boolean>()
const presentationRefresh = StateEffect.define<null>()
const AST_OPTIONS = { extensions: [gfm({ singleTilde: false })], mdastExtensions: [gfmFromMarkdown()] }

/** Map external edits narrowly so unaffected selections and undo entries survive. */
export function markdownExternalChanges(state: EditorState, content: string) {
  const next = state.toText(content)
  const previous = state.doc.toString()
  const text = next.toString()
  const chunks = previous.length <= 1_000_000 && text.length <= 1_000_000
    ? diffLines(previous, text, { newlineIsToken: true, timeout: 50 }) : undefined
  if (!chunks) {
    let start = 0, beforeEnd = previous.length, afterEnd = text.length
    while (start < beforeEnd && start < afterEnd && previous[start] === text[start]) start++
    while (beforeEnd > start && afterEnd > start && previous[beforeEnd - 1] === text[afterEnd - 1]) { beforeEnd--; afterEnd-- }
    return state.changes({ from: start, to: beforeEnd, insert: text.slice(start, afterEnd) })
  }
  const changes: Array<{ from: number; to: number; insert: string }> = []
  let position = 0
  for (const chunk of chunks) {
    if (chunk.added) {
      const previous = changes.at(-1)
      if (previous?.to === position) previous.insert += chunk.value
      else changes.push({ from: position, to: position, insert: chunk.value })
    } else {
      if (chunk.removed) changes.push({ from: position, to: position + chunk.value.length, insert: '' })
      position += chunk.value.length
    }
  }
  return state.changes(changes)
}

/** A fixed separator preserves existing CRLF files through ordinary edits. */
export function markdownLineSeparator(content: string): string {
  if (content.includes('\r\n') && !/(?<!\r)\n/.test(content)) return '\r\n'
  if (content.includes('\r') && !content.includes('\n')) return '\r'
  // In a mixed file, CR remains part of the preceding line's text so that
  // untouched separators keep their original bytes rather than being unified.
  return '\n'
}

const HEADING_LINE_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})/
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/

interface MarkdownSectionSpan {
  heading: string
  depth: number
  startLine: number
  endLine: number
}

function normalizeAnchorText(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function textBigramSimilarity(a: string, b: string): number {
  const na = normalizeAnchorText(a)
  const nb = normalizeAnchorText(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.length < 2 || nb.length < 2) return na === nb ? 1 : 0
  const grams = new Map<string, number>()
  for (let i = 0; i < na.length - 1; i++) {
    const g = na.slice(i, i + 2)
    grams.set(g, (grams.get(g) ?? 0) + 1)
  }
  let shared = 0
  for (let i = 0; i < nb.length - 1; i++) {
    const g = nb.slice(i, i + 2)
    const count = grams.get(g) ?? 0
    if (count > 0) {
      shared++
      grams.set(g, count - 1)
    }
  }
  return (2 * shared) / ((na.length - 1) + (nb.length - 1))
}

function isPipeTableRow(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.includes('|') && trimmed.length >= 3
}

function findTableSpanAtLine(doc: Text, lineNumber: number): { startLine: number; endLine: number; headerText: string } | null {
  const clamped = Math.max(1, Math.min(doc.lines, lineNumber))
  if (!isPipeTableRow(doc.line(clamped).text)) return null
  let start = clamped
  while (start > 1 && isPipeTableRow(doc.line(start - 1).text)) start--
  let end = clamped
  while (end < doc.lines && isPipeTableRow(doc.line(end + 1).text)) end++
  if (end - start < 1 || !TABLE_SEPARATOR_RE.test(doc.line(start + 1).text)) return null
  return { startLine: start, endLine: end, headerText: doc.line(start).text.trim() }
}

function scanMarkdownSections(doc: Text): MarkdownSectionSpan[] {
  const raw: Array<{ heading: string; depth: number; startLine: number }> = []
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 1; i <= doc.lines; i++) {
    const text = doc.line(i).text
    const fence = FENCE_LINE_RE.exec(text)
    if (fence) {
      const marker = fence[1]!
      if (!fenceChar) { fenceChar = marker[0]!; fenceLen = marker.length }
      else if (marker[0] === fenceChar && marker.length >= fenceLen) { fenceChar = ''; fenceLen = 0 }
      continue
    }
    if (fenceChar) continue
    const match = HEADING_LINE_RE.exec(text)
    if (match) raw.push({ heading: match[2]!.trim(), depth: match[1]!.length, startLine: i })
  }
  return raw.map((item, idx) => {
    let endLine = doc.lines
    for (let j = idx + 1; j < raw.length; j++) {
      if (raw[j]!.depth <= item.depth) { endLine = raw[j]!.startLine - 1; break }
    }
    return { ...item, endLine: Math.max(item.startLine, endLine) }
  })
}

function findTablesInLineRange(doc: Text, startLine: number, endLine: number): Array<{ from: number; startLine: number; endLine: number; headerText: string }> {
  const tables: Array<{ from: number; startLine: number; endLine: number; headerText: string }> = []
  let fenceChar = ''
  let fenceLen = 0
  for (let i = startLine; i <= endLine; i++) {
    const text = doc.line(i).text
    const fence = FENCE_LINE_RE.exec(text)
    if (fence) {
      const marker = fence[1]!
      if (!fenceChar) { fenceChar = marker[0]!; fenceLen = marker.length }
      else if (marker[0] === fenceChar && marker.length >= fenceLen) { fenceChar = ''; fenceLen = 0 }
      continue
    }
    if (fenceChar) continue
    if (i < endLine && isPipeTableRow(text) && TABLE_SEPARATOR_RE.test(doc.line(i + 1).text)) {
      let tableEnd = i + 1
      while (tableEnd < endLine && isPipeTableRow(doc.line(tableEnd + 1).text)) tableEnd++
      tables.push({ from: doc.line(i).from, startLine: i, endLine: tableEnd, headerText: text.trim() })
      i = tableEnd
    }
  }
  return tables
}

/** Build a semantic reading anchor from a document position and viewport offset. */
export function buildMarkdownReadingAnchor(doc: Text, pos: number, offsetInBlock: number, scrollLeft = 0): MarkdownReadingAnchor {
  const clampedPos = Math.max(0, Math.min(doc.length, pos))
  const rawLine = doc.lineAt(clampedPos)
  const table = findTableSpanAtLine(doc, rawLine.number)
  const anchorLine = table ? doc.line(table.startLine) : rawLine
  const sections = scanMarkdownSections(doc)
  let enclosing: MarkdownSectionSpan | undefined
  for (const section of sections) {
    if (section.startLine <= anchorLine.number) enclosing = section
    else break
  }
  const sectionSpan = enclosing ? Math.max(1, enclosing.endLine - enclosing.startLine) : Math.max(1, doc.lines - 1)
  const sectionLineRatio = enclosing
    ? Math.max(0, Math.min(1, (anchorLine.number - enclosing.startLine) / sectionSpan))
    : (doc.lines > 1 ? (anchorLine.number - 1) / (doc.lines - 1) : 0)
  return {
    pos: anchorLine.from,
    lineNumber: anchorLine.number,
    totalLines: doc.lines,
    offsetInBlock,
    scrollLeft,
    lineText: table ? table.headerText : anchorLine.text.trim(),
    inTable: Boolean(table),
    sectionHeading: enclosing?.heading ?? '',
    sectionLineRatio,
    docLineRatio: doc.lines > 1 ? (anchorLine.number - 1) / (doc.lines - 1) : 0,
  }
}

/** Resolve the closest matching reading position in a document updated externally. */
export function resolveMarkdownReadingAnchor(
  oldDoc: Text,
  newDoc: Text,
  changes: ChangeSet,
  anchor: MarkdownReadingAnchor,
): { pos: number; offsetInBlock: number } {
  const oldPos = Math.max(0, Math.min(oldDoc.length, anchor.pos))
  const oldLine = oldDoc.lineAt(oldPos)
  const oldTable = anchor.inTable ? findTableSpanAtLine(oldDoc, oldLine.number) : null
  const spanFrom = oldTable ? oldDoc.line(oldTable.startLine).from : oldLine.from
  const spanTo = oldTable ? oldDoc.line(oldTable.endLine).to : oldLine.to
  let touched = false
  changes.iterChangedRanges((fromA, toA) => {
    if (touched) return
    if (spanFrom === spanTo) {
      if (fromA <= spanFrom && toA >= spanFrom && toA > fromA) touched = true
    } else if (fromA < spanTo && toA > spanFrom) {
      touched = true
    }
  })
  if (!touched) {
    return { pos: Math.max(0, Math.min(newDoc.length, changes.mapPos(oldPos, 1))), offsetInBlock: anchor.offsetInBlock }
  }

  const newSections = scanMarkdownSections(newDoc)
  const normalizedAnchor = normalizeAnchorText(anchor.lineText)

  // Tier 1: Match the enclosing section heading in the updated document.
  if (anchor.sectionHeading && newSections.length > 0) {
    let bestSection: MarkdownSectionSpan | null = null
    let bestScore = 0
    for (const section of newSections) {
      const sim = textBigramSimilarity(anchor.sectionHeading, section.heading)
      if (sim < 0.45) continue
      const ratioPenalty = Math.abs(((section.startLine - 1) / Math.max(1, newDoc.lines - 1)) - anchor.docLineRatio) * 0.08
      const score = sim - ratioPenalty
      if (score > bestScore) {
        bestScore = score
        bestSection = section
      }
    }
    if (bestSection) {
      if (anchor.inTable) {
        const tables = findTablesInLineRange(newDoc, bestSection.startLine, bestSection.endLine)
        if (tables.length > 0) {
          let bestTable = tables[0]!
          let bestTableScore = -1
          for (const table of tables) {
            const score = textBigramSimilarity(anchor.lineText, table.headerText)
            if (score > bestTableScore) { bestTableScore = score; bestTable = table }
          }
          return { pos: bestTable.from, offsetInBlock: anchor.offsetInBlock }
        }
      }
      if (normalizedAnchor.length >= 4) {
        let bestLine = -1
        let bestLineScore = 0
        for (let i = bestSection.startLine; i <= bestSection.endLine; i++) {
          const text = newDoc.line(i).text.trim()
          if (!text) continue
          const norm = normalizeAnchorText(text)
          if (norm === normalizedAnchor) {
            return { pos: newDoc.line(i).from, offsetInBlock: anchor.offsetInBlock }
          }
          const sim = textBigramSimilarity(anchor.lineText, text)
          if (sim >= 0.5 && sim > bestLineScore) { bestLineScore = sim; bestLine = i }
        }
        if (bestLine > 0) return { pos: newDoc.line(bestLine).from, offsetInBlock: 0 }
      }
      const sectionLines = Math.max(0, bestSection.endLine - bestSection.startLine)
      const targetLine = Math.max(bestSection.startLine, Math.min(bestSection.endLine, bestSection.startLine + Math.round(anchor.sectionLineRatio * sectionLines)))
      return { pos: newDoc.line(targetLine).from, offsetInBlock: 0 }
    }
  }

  // Tier 2: Document-wide line match when no section heading matches.
  if (normalizedAnchor.length >= 4) {
    let bestLine = -1
    let bestScore = 0
    for (let i = 1; i <= newDoc.lines; i++) {
      const text = newDoc.line(i).text.trim()
      if (!text) continue
      const ratioPenalty = Math.abs(((i - 1) / Math.max(1, newDoc.lines - 1)) - anchor.docLineRatio) * 0.1
      const sim = normalizeAnchorText(text) === normalizedAnchor ? 1 : textBigramSimilarity(anchor.lineText, text)
      if (sim >= 0.55 && sim - ratioPenalty > bestScore) {
        bestScore = sim - ratioPenalty
        bestLine = i
      }
    }
    if (bestLine > 0) return { pos: newDoc.line(bestLine).from, offsetInBlock: 0 }
  }

  // Tier 3: Fall back to proportional document progress so the viewport does not snap to top or EOF.
  const fallbackLine = Math.max(1, Math.min(newDoc.lines, Math.round(anchor.docLineRatio * Math.max(0, newDoc.lines - 1)) + 1))
  return { pos: newDoc.line(fallbackLine).from, offsetInBlock: 0 }
}

/** Estimate rendered block widget height so CodeMirror's virtual height map stays close to real layout. */
export function estimateMarkdownWidgetHeight(spec: Pick<MarkdownPresentation, 'kind' | 'block' | 'value'>): number {
  if (spec.kind === 'image' || spec.kind === 'diagram') return 240
  if (spec.kind === 'rule') return 24
  if (spec.kind === 'math') return spec.block ? 64 : -1
  if (spec.kind === 'table') {
    const rows = (spec.value ?? '').split('\n').map(line => line.trim()).filter(line => line && !TABLE_SEPARATOR_RE.test(line))
    if (!rows.length) return 120
    let total = 24
    for (const row of rows) {
      const textLen = row.replace(/\|/g, '').trim().length
      total += Math.max(40, Math.ceil(Math.max(1, textLen) / 28) * 24 + 16)
    }
    return Math.max(96, Math.min(2400, total))
  }
  return spec.block ? 100 : -1
}

function rangeOf(node: MarkdownNode): SourceRange {
  return { from: node.position?.start.offset ?? 0, to: node.position?.end.offset ?? 0 }
}

/** Keep navigation local or within the URL schemes the host knows how to open. */
export function safeMarkdownHref(value: string, image = false): string {
  const href = value.trim()
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) return ''
  const compact = href.replace(/\s/g, '')
  if (/^(?:javascript|vbscript|data):/i.test(compact)) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^(?:https?|mailto|file|klaus-media|blob):/i.test(href) && !/^[a-z]:[\\/]/i.test(href)) return ''
  if (image && /^mailto:/i.test(href)) return ''
  return href
}

/** Toggle exactly the task marker; stale widget events cannot edit nearby text. */
export function markdownTaskChange(source: string, from: number, checked: boolean): { from: number; to: number; insert: string } | null {
  if (!Number.isInteger(from) || from < 0 || !/^\[[ xX]\]$/.test(source.slice(from, from + 3))) return null
  return { from: from + 1, to: from + 2, insert: checked ? 'x' : ' ' }
}

function intersects(range: SourceRange, selections: readonly SourceRange[]): boolean {
  return selections.some(selection => selection.from === selection.to && selection.from >= range.from && selection.from <= range.to)
}

function lineRange(source: string, range: SourceRange): SourceRange {
  const from = source.lastIndexOf('\n', Math.max(0, range.from - 1)) + 1
  const end = source.indexOf('\n', range.to)
  return { from, to: end < 0 ? source.length : end }
}

function normalizeIdentifier(identifier: string): string { return identifier.trim().replace(/\s+/g, ' ').toLowerCase() }

/** Source offsets are used for every edit; rendering never serializes the document. */
export function planMarkdownPresentation(source: string, selections: readonly SourceRange[] = [], tree?: MarkdownNode): MarkdownPresentation[] {
  const root = tree ?? fromMarkdown(source, AST_OPTIONS) as MarkdownNode
  const specs: MarkdownPresentation[] = []
  const definitions = new Map<string, MarkdownNode>()
  const collectDefinitions = (node: MarkdownNode) => {
    if (node.type === 'definition' && node.identifier) definitions.set(normalizeIdentifier(node.identifier), node)
    node.children?.forEach(collectDefinitions)
  }
  collectDefinitions(root)
  const add = (spec: MarkdownPresentation) => { if (spec.to >= spec.from) specs.push(spec) }
  const hide = (from: number, to: number) => { if (to > from) add({ kind: 'hide', from, to }) }
  const mark = (range: SourceRange, className: string, href?: string) => { if (range.to > range.from) add({ kind: 'mark', ...range, className, href }) }
  const decorateLines = (range: SourceRange, className: string, headingLevel?: number) => {
    let from = source.lastIndexOf('\n', Math.max(0, range.from - 1)) + 1
    while (from < range.to || (from === range.to && range.from === range.to)) {
      add({ kind: 'line', from, to: from, className, ...(headingLevel ? { headingLevel } : {}) })
      const next = source.indexOf('\n', from)
      if (next < 0 || next + 1 >= range.to) break
      from = next + 1
    }
  }

  const visit = (node: MarkdownNode, parent?: MarkdownNode) => {
    const range = rangeOf(node)
    const raw = source.slice(range.from, range.to)
    const active = intersects(range, selections)
    const children = node.children ?? []
    if (node.type === 'code') {
      const fenced = /^([ \t]*)(`{3,}|~{3,})([^\n]*)\n/.exec(raw)
      if (node.lang?.toLowerCase() === 'mermaid' && !active) {
        add({ kind: 'diagram', ...range, value: node.value ?? '', block: true })
        return
      }
      decorateLines(range, styles.codeLine)
      if (fenced) {
        const openingEnd = range.from + fenced[0].length - 1
        const lastStart = source.lastIndexOf('\n', range.to - 1) + 1
        if (!intersects({ from: range.from, to: openingEnd }, selections)) hide(range.from, openingEnd)
        if (lastStart > openingEnd && /^\s*(?:`{3,}|~{3,})\s*$/.test(source.slice(lastStart, range.to)) && !intersects({ from: lastStart, to: range.to }, selections)) hide(lastStart, range.to)
      }
      return
    }
    if (node.type === 'table') {
      // Container markers belong to the quote/list, rather than to its table.
      // Removing them here affects the widget's HTML only, never the document.
      const tableSource = raw.split('\n').map(line => line.replace(/^(?:[ \t]*>[ \t]?)+/, '').trimStart()).join('\n')
      if (!active) add({ kind: 'table', ...range, value: tableSource, block: true })
      else decorateLines(range, styles.tableSourceLine)
      return
    }
    if (node.type === 'image' || node.type === 'imageReference') {
      const definition = node.type === 'imageReference' ? definitions.get(normalizeIdentifier(node.identifier ?? '')) : node
      const href = safeMarkdownHref(definition?.url ?? '', true)
      if (!active && href) {
        const block = parent?.type === 'paragraph' && parent.children?.length === 1
        add({ kind: 'image', ...range, href, alt: node.alt ?? '', title: definition?.title ?? '', block })
        return
      }
    }
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      const excluded: SourceRange[] = []
      const collectExcluded = (child: MarkdownNode) => {
        if (child.type === 'code' || child.type === 'inlineCode' || child.type === 'html' || child.type === 'link' || child.type === 'linkReference') {
          const r = rangeOf(child)
          if (r.to > r.from) excluded.push({ from: r.from - range.from, to: r.to - range.from })
          return
        }
        child.children?.forEach(collectExcluded)
      }
      children.forEach(collectExcluded)
      for (const span of scanMarkdownMathSpans(raw, { allowMultilineDisplay: true, excludedRanges: excluded })) {
        const mathRange = { from: range.from + span.from, to: range.from + span.to }
        if (!intersects(mathRange, selections)) {
          const rawMath = source.slice(mathRange.from, mathRange.to)
          const linesSlice = source.slice(lineRange(source, mathRange).from, lineRange(source, mathRange).to).replace(/^(?:[ \t]*>[ \t]?)/gm, '')
          const isBlock = span.display && (rawMath.includes('\n') || matchStandaloneBlockMath(linesSlice) !== null)
          add({ kind: 'math', ...mathRange, value: span.value, block: isBlock, display: span.display })
        }
      }
    }
    if (node.type === 'heading') {
      decorateLines(range, `${styles.headingLine} ${styles['heading' + node.depth] ?? ''}`, node.depth)
      // Concealment is gated on the mark tokens themselves: a caret editing the
      // heading text keeps the rendered line clean, while a caret inside the
      // marks exposes exactly the span being edited.
      const leading = /^#{1,6}\s+/.exec(raw)
      if (leading) {
        if (!intersects({ from: range.from, to: range.from + leading[0].length }, selections)) hide(range.from, range.from + leading[0].length)
        const trailing = /\s+#+\s*$/.exec(raw)
        if (trailing && trailing.index >= leading[0].length && !intersects({ from: range.from + trailing.index, to: range.to }, selections)) hide(range.from + trailing.index, range.to)
      } else {
        const underline = /\n[ \t]*(?:=+|-+)[ \t]*$/.exec(raw)
        if (underline && !intersects({ from: range.from + underline.index, to: range.to }, selections)) hide(range.from + underline.index, range.to)
      }
    } else if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete' || node.type === 'inlineCode') {
      const className = node.type === 'strong' ? styles.strong : node.type === 'emphasis' ? styles.emphasis : node.type === 'delete' ? styles.strike : styles.inlineCode
      mark(range, className)
      if (!active) {
        if (node.type === 'inlineCode') {
          const delimiter = /^`+/.exec(raw)?.[0].length ?? 1
          hide(range.from, range.from + delimiter)
          hide(range.to - delimiter, range.to)
        } else if (children.length) {
          hide(range.from, rangeOf(children[0]).from)
          hide(rangeOf(children[children.length - 1]).to, range.to)
        }
      }
    } else if (node.type === 'link' || node.type === 'linkReference') {
      const definition = node.type === 'linkReference' ? definitions.get(normalizeIdentifier(node.identifier ?? '')) : node
      const href = safeMarkdownHref(definition?.url ?? '')
      if (children.length) {
        const content = { from: rangeOf(children[0]).from, to: rangeOf(children[children.length - 1]).to }
        const labelExcluded: SourceRange[] = []
        const collectLabelExcluded = (child: MarkdownNode) => {
          if (child.type === 'code' || child.type === 'inlineCode' || child.type === 'html') {
            const r = rangeOf(child)
            if (r.to > r.from) labelExcluded.push({ from: r.from - content.from, to: r.to - content.from })
            return
          }
          child.children?.forEach(collectLabelExcluded)
        }
        children.forEach(collectLabelExcluded)
        for (const span of scanMarkdownMathSpans(source.slice(content.from, content.to), { allowMultilineDisplay: false, excludedRanges: labelExcluded })) {
          const mathRange = { from: content.from + span.from, to: content.from + span.to }
          if (!intersects(mathRange, selections)) add({ kind: 'math', ...mathRange, value: span.value, block: false, display: span.display })
        }
      }
      if (href) {
        if (!active && children.length) {
          const content = { from: rangeOf(children[0]).from, to: rangeOf(children[children.length - 1]).to }
          hide(range.from, content.from)
          hide(content.to, range.to)
          mark(content, styles.link, href)
        } else mark(range, styles.link, href)
      }
    } else if (node.type === 'blockquote') {
      decorateLines(range, styles.quoteLine)
      const lines = raw.split('\n')
      let from = range.from
      for (const line of lines) {
        const prefix = /^(?:[ \t]*>[ \t]?)+/.exec(line)
        if (prefix && !intersects({ from, to: from + prefix[0].length }, selections)) hide(from, from + prefix[0].length)
        from += line.length + 1
      }
    } else if (node.type === 'listItem') {
      decorateLines(range, styles.listLine)
      const marker = /^(?:[-+*]|\d+[.)])\s+/.exec(raw)
      if (marker && !parent?.ordered && !intersects({ from: range.from, to: range.from + marker[0].length }, selections)) {
        add({ kind: 'mark', from: range.from, to: range.from + marker[0].length, className: styles.bulletMarker })
      }
      if (node.checked !== null && node.checked !== undefined && marker) {
        const taskFrom = range.from + marker[0].length
        const task = /^\[([ xX])\]/.exec(source.slice(taskFrom))
        if (task && !intersects({ from: taskFrom, to: taskFrom + 3 }, selections)) {
          add({ kind: 'task', from: taskFrom, to: taskFrom + 3, checked: node.checked })
        }
      }
    } else if (node.type === 'thematicBreak' && !active) {
      add({ kind: 'rule', ...range })
      return
    } else if (node.type === 'html') {
      mark(range, styles.literalHtml)
      return
    } else if (node.type === 'text') {
      if (!active) {
        const punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'
        for (let index = 0; index + 1 < raw.length; index++) {
          if (raw[index] === '\\' && punctuation.includes(raw[index + 1])) { hide(range.from + index, range.from + index + 1); index++ }
        }
      }
    }
    children.forEach(child => visit(child, node))
  }
  visit(root)
  // Block replacements and math widgets must not overlap nested inline decorations.
  const replacements = specs.filter(spec => (['image', 'table', 'diagram'].includes(spec.kind) && spec.block) || spec.kind === 'math')
  const visible = specs.filter(spec => !replacements.some(replacement => {
    if (replacement === spec) return false
    if (replacement.kind === 'math') {
      if (!replacement.block && (spec.kind === 'line' || spec.kind === 'task')) return false
      if (!replacement.block && spec.kind === 'mark') {
        const outerFormatting = spec.from < replacement.from && spec.to > replacement.to
        const outerLink = Boolean(spec.href) && spec.from <= replacement.from && spec.to >= replacement.to
        if (outerFormatting || outerLink) return false
      }
      if (spec.kind === 'mark' || spec.kind === 'hide') {
        return spec.from < replacement.to && spec.to > replacement.from
      }
    }
    return spec.from >= replacement.from && spec.to <= replacement.to
  }))
  const concealed = visible.filter(spec => spec.kind === 'hide').sort((a, b) => a.from - b.from || b.to - a.to)
  const merged: MarkdownPresentation[] = []
  for (const spec of concealed) {
    const previous = merged[merged.length - 1]
    if (previous && spec.from <= previous.to) previous.to = Math.max(previous.to, spec.to)
    else merged.push({ ...spec })
  }
  return [...visible.filter(spec => spec.kind !== 'hide'), ...merged]
}

export interface MarkdownPresentationContext {
  options: Pick<MarkdownEditorOptions, 'resolveImageUrl' | 'openLink'>
  isReadOnly(): boolean
  renderedOnly?: boolean
  tableWidget?(spec: MarkdownPresentation): WidgetType
}

function selectWidgetSource(view: EditorView, range: SourceRange, atEnd = false) {
  view.dispatch({ selection: EditorSelection.cursor(atEnd ? range.to : range.from), scrollIntoView: true })
  view.focus()
}

class TaskWidget extends WidgetType {
  readonly disabled: boolean
  constructor(readonly spec: MarkdownPresentation, readonly context: MarkdownPresentationContext) { super(); this.disabled = context.isReadOnly() }
  eq(other: TaskWidget) { return other.spec.checked === this.spec.checked && other.spec.from === this.spec.from && other.disabled === this.disabled && other.context === this.context }
  toDOM(view: EditorView) {
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.className = styles.task
    input.checked = !!this.spec.checked
    input.disabled = this.disabled
    input.setAttribute('aria-label', view.state.doc.lineAt(this.spec.from).text.replace(/^\s*(?:[-+*]|\d+[.)])\s+\[[ xX]\]\s*/, ''))
    input.addEventListener('mousedown', event => event.preventDefault())
    input.addEventListener('change', () => {
      if (this.context.isReadOnly()) { input.checked = !!this.spec.checked; return }
      const changes = markdownTaskChange(view.state.doc.toString(), this.spec.from, input.checked)
      if (changes) view.dispatch({ changes, annotations: Transaction.userEvent.of('input.task') })
    })
    return input
  }
  ignoreEvent() { return true }
}

class RichWidget extends WidgetType {
  constructor(readonly spec: MarkdownPresentation, readonly context: MarkdownPresentationContext) { super() }
  eq(other: RichWidget) { return JSON.stringify(other.spec) === JSON.stringify(this.spec) && other.context === this.context }
  get estimatedHeight() { return estimateMarkdownWidgetHeight(this.spec) }
  toDOM(view: EditorView) {
    const root = document.createElement(this.spec.block ? 'div' : 'span')
    root.className = styles.widget + ' ' + (styles[this.spec.kind] ?? '')
    root.dataset.markdownWidget = this.spec.kind
    root.setAttribute('contenteditable', 'false')
    const reveal = (event: Event) => {
      if ((event.target as HTMLElement).closest('a,input,button')) return
      event.preventDefault()
      selectWidgetSource(view, this.spec, this.context.renderedOnly)
    }
    if (this.context.renderedOnly) {
      // Keep rendered widgets selectable as ordinary document content without
      // unfolding their underlying Markdown source on pointer selection.
      root.tabIndex = -1
    } else {
      root.addEventListener('mousedown', reveal)
      root.addEventListener('keydown', (event: Event) => {
        const key = (event as KeyboardEvent).key
        if (key === 'Enter' || key === 'F2') reveal(event)
      })
      root.tabIndex = 0
      root.addEventListener('focus', () => {
        // Mouse activation selects the raw span. Keyboard users can choose the
        // same action with Enter without losing their place in the tab order.
        root.classList.add(styles.widgetFocused)
      })
      root.addEventListener('blur', () => root.classList.remove(styles.widgetFocused))
    }
    if (this.spec.kind === 'image') this.renderImage(root, view)
    if (this.spec.kind === 'table') {
      root.innerHTML = renderMarkdownHtml(this.spec.value ?? '')
      root.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
        const href = safeMarkdownHref(anchor.getAttribute('href') ?? '')
        anchor.addEventListener('click', event => {
          event.preventDefault(); event.stopPropagation()
          if (!root.ownerDocument.getSelection()?.isCollapsed) return
          if (href) this.context.options.openLink?.(href)
        })
      })
      root.querySelectorAll<HTMLElement>('[data-file-path]').forEach(link => link.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation()
        if (!root.ownerDocument.getSelection()?.isCollapsed) return
        const href = safeMarkdownHref(link.dataset.filePath ?? '')
        if (href) this.context.options.openLink?.(href)
      }))
      root.querySelectorAll<HTMLImageElement>('img[src]').forEach(image => this.resolveImage(image, image.getAttribute('src') ?? '', view))
    }
    if (this.spec.kind === 'math') root.innerHTML = katex.renderToString(this.spec.value ?? '', { displayMode: Boolean(this.spec.block || this.spec.display), throwOnError: false, trust: false, strict: 'ignore' })
    if (this.spec.kind === 'diagram') this.renderDiagram(root, view)
    if (this.spec.kind === 'rule') root.appendChild(document.createElement('hr'))
    return root
  }
  private applyAnchoredMutation(anchorEl: HTMLElement, view: EditorView, mutate: () => void) {
    const scrollerRect = view.scrollDOM.getBoundingClientRect()
    const isAboveViewport = view.scrollDOM.scrollTop > 1 && anchorEl.isConnected && anchorEl.getBoundingClientRect().top < scrollerRect.top + 4
    const snap = isAboveViewport ? view.scrollSnapshot() : null
    mutate()
    if (snap) {
      view.dispatch({ effects: snap })
      view.requestMeasure()
    } else {
      view.requestMeasure()
    }
  }
  private resolveImage(image: HTMLImageElement, raw: string, view: EditorView) {
    const href = safeMarkdownHref(raw, true)
    if (!href) { image.removeAttribute('src'); return }
    const resolved = this.context.options.resolveImageUrl?.(href) ?? (/^(?:https?:|blob:|klaus-media:)/i.test(href) ? href : '')
    Promise.resolve(resolved).then(url => {
      if (!url || !image.isConnected || !safeMarkdownHref(url, true)) return
      const preload = document.createElement('img')
      preload.alt = image.alt
      preload.className = image.className
      preload.addEventListener('error', () => preload.classList.add(styles.imageError))
      preload.onload = () => {
        if (!image.isConnected) return
        const container = image.parentElement ?? image
        this.applyAnchoredMutation(container, view, () => { image.replaceWith(preload) })
      }
      preload.onerror = () => {
        if (!image.isConnected) return
        image.classList.add(styles.imageError)
        image.src = url
        view.requestMeasure()
      }
      preload.src = url
    }).catch(() => { image.classList.add(styles.imageError); if (image.isConnected) view.requestMeasure() })
  }
  private renderImage(root: HTMLElement, view: EditorView) {
    const image = document.createElement('img')
    image.alt = this.spec.alt ?? ''
    image.addEventListener('error', () => image.classList.add(styles.imageError))
    root.appendChild(image)
    this.resolveImage(image, this.spec.href ?? '', view)
  }
  private renderDiagram(root: HTMLElement, view: EditorView) {
    const body = document.createElement('div')
    body.className = styles.diagramBody
    const loading = document.createElement('pre')
    loading.textContent = this.spec.value ?? ''
    body.appendChild(loading)
    root.appendChild(body)
    const id = 'markdown-diagram-' + crypto.randomUUID().replace(/-/g, '')
    void import('mermaid').then(async ({ default: mermaid }) => {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral', suppressErrorRendering: true })
      const result = await mermaid.render(id, this.spec.value ?? '')
      if (!root.isConnected) return
      this.applyAnchoredMutation(root, view, () => {
        body.innerHTML = result.svg
        // The strict renderer generates the SVG; links still go through the
        // workspace's navigation callback rather than navigating this renderer.
        body.querySelectorAll('a').forEach(anchor => anchor.addEventListener('click', event => {
          event.preventDefault(); event.stopPropagation()
          const href = safeMarkdownHref(anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href') ?? '')
          if (href) this.context.options.openLink?.(href)
        }))
      })
    }).catch(() => { root.classList.add(styles.diagramError) })
  }
  ignoreEvent(event: Event) { return event.type !== 'keydown' }
}

function decorationsFor(specs: readonly MarkdownPresentation[], context: MarkdownPresentationContext, doc?: EditorState['doc']): DecorationSet {
  const ranges: Array<ReturnType<Decoration['range']>> = []
  for (const spec of specs) {
    if (spec.kind === 'hide') {
      ranges.push(Decoration.replace({}).range(spec.from, spec.to))
    } else if (spec.kind === 'line') {
      ranges.push(Decoration.line({ attributes: { class: spec.className ?? '', ...(spec.headingLevel ? { role: 'heading', 'aria-level': String(spec.headingLevel) } : {}) } }).range(spec.from))
      if (spec.headingLevel && doc) {
        const line = doc.lineAt(Math.max(0, Math.min(spec.from, doc.length)))
        if (line.to > line.from) ranges.push(Decoration.mark({ class: styles.headingText }).range(line.from, line.to))
      }
    } else if (spec.kind === 'mark') {
      ranges.push(Decoration.mark({ class: spec.className, attributes: spec.href ? { 'data-markdown-href': spec.href, role: 'link', tabindex: '0' } : undefined }).range(spec.from, spec.to))
    } else if (spec.kind === 'task') {
      ranges.push(Decoration.replace({ widget: new TaskWidget(spec, context) }).range(spec.from, spec.to))
    } else if (spec.kind === 'table' && context.tableWidget) {
      ranges.push(Decoration.replace({ widget: context.tableWidget(spec), block: true }).range(spec.from, spec.to))
    } else {
      ranges.push(Decoration.replace({ widget: new RichWidget(spec, context), block: !!spec.block }).range(spec.from, spec.to))
    }
  }
  return Decoration.set(ranges, true)
}

export const markdownEditorClassName = styles.editor

export function createMarkdownPresentationField(context: MarkdownPresentationContext): {
  extension: Extension
  readTree(state: EditorState): MarkdownNode | undefined
} {
  interface PresentationState { tree: MarkdownNode; focused: boolean; decorations: DecorationSet; concealed: DecorationSet }
  const present = (doc: EditorState['doc'], source: string, selections: readonly SourceRange[], tree: MarkdownNode) => {
    const specs = planMarkdownPresentation(source, selections, tree)
    return { decorations: decorationsFor(specs, context, doc), concealed: Decoration.set(context.renderedOnly ? specs.filter(spec => spec.kind === 'hide').map(spec => Decoration.replace({}).range(spec.from, spec.to)) : [], true) }
  }
  const field = StateField.define<PresentationState>({
    create(state) {
      const source = state.doc.toString()
      const tree = fromMarkdown(source, AST_OPTIONS) as MarkdownNode
      return { tree, focused: false, ...present(state.doc, source, [], tree) }
    },
    update(value, transaction) {
      const focused = transaction.effects.find(effect => effect.is(focusEffect))?.value ?? value.focused
      const refreshed = transaction.effects.some(effect => effect.is(presentationRefresh))
      if (!transaction.docChanged && !transaction.reconfigured && !refreshed) {
        if (context.renderedOnly) return focused === value.focused ? value : { ...value, focused }
        if (!transaction.selection && focused === value.focused) return value
      }
      const source = transaction.state.doc.toString()
      const tree = transaction.docChanged ? fromMarkdown(source, AST_OPTIONS) as MarkdownNode : value.tree
      const selections = focused && !context.renderedOnly ? transaction.state.selection.ranges : []
      return { tree, focused, ...present(transaction.state.doc, source, selections, tree) }
    },
    provide: field => [EditorView.decorations.from(field, value => value.decorations), EditorView.atomicRanges.of(view => view.state.field(field).concealed)],
  })
  // Styled text stays navigable one character at a time. The editor's normal
  // position mapping takes care of replacement widgets without turning the
  // contents of links, headings or emphasis into indivisible cursor stops.
  return {
    extension: field,
    readTree: state => state.field(field, false)?.tree,
  }
}

export function markdownPresentationExtension(context: MarkdownPresentationContext): Extension {
  return createMarkdownPresentationField(context).extension
}

const markdownHighlight = HighlightStyle.define([
  ...defaultHighlightStyle.specs,
  { tag: tags.heading, fontWeight: '600', textDecoration: 'none' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: tags.link, color: 'var(--theme-accent)' },
  { tag: tags.url, color: 'var(--fg-secondary)' },
  { tag: tags.meta, color: 'var(--fg-secondary)' },
])

export function markdownQuoteLocation(doc: EditorState['doc'], from: number, to: number) {
  const startLine = doc.lineAt(Math.min(from, to)).number
  const endLine = doc.lineAt(Math.max(Math.min(from, to), Math.max(from, to) - 1)).number
  for (let line = startLine; line >= 1; line--) {
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(doc.line(line).text)
    if (heading) return { startLine, endLine, section: heading[1]!.trim() }
  }
  return { startLine, endLine }
}

export function createMarkdownEditor(options: MarkdownEditorOptions): MarkdownEditor {
  let readOnly = !!options.readOnly
  let destroyed = false
  const readOnlyCompartment = new Compartment()
  const lineSeparatorCompartment = new Compartment()
  const searchPhrases = new Compartment()
  const phrases = (): Record<string, string> => (window as unknown as { currentLang?: string }).currentLang === 'zh'
    ? { Find: '查找', Replace: '替换', next: '下一个', previous: '上一个', all: '全部', 'match case': '区分大小写', regexp: '正则表达式', 'by word': '全字匹配', replace: '替换', 'replace all': '全部替换', close: '关闭', 'Go to line': '跳转到行', go: '跳转', 'current match': '当前匹配', 'on line': '所在行' }
    : {}
  const context: MarkdownPresentationContext = { options, isReadOnly: () => readOnly, renderedOnly: options.renderedOnly ?? true }
  const presentation = createMarkdownPresentationField(context)
  let tocBinding: CodeMirrorTocBinding | null = null
  let editorFocused = false
  let pointerDownInText = false
  let allowFocusScroll = false
  let preservingFocusScroll = false
  let restoringExternalScroll = false
  let anchorSettleToken = 0
  let anchorSettleTimer: ReturnType<typeof setTimeout> | null = null
  let focusSettleTimer: ReturnType<typeof setTimeout> | null = null
  let steadyScrollTop = options.initialState?.scrollTop ?? 0
  let steadyScrollLeft = options.initialState?.scrollLeft ?? 0
  const cancelAnchorSettle = () => {
    anchorSettleToken++
    restoringExternalScroll = false
    if (anchorSettleTimer) { clearTimeout(anchorSettleTimer); anchorSettleTimer = null }
  }
  const allowProgrammaticScroll = () => {
    cancelAnchorSettle()
    allowFocusScroll = true
    requestAnimationFrame(() => { allowFocusScroll = false })
  }
  const extensions: Extension[] = [
    markdown({ codeLanguages: languages }),
    history(), drawSelection(), dropCursor(), EditorView.lineWrapping, search({ top: true }), highlightSelectionMatches(),
    searchPhrases.of(EditorState.phrases.of(phrases())),
    syntaxHighlighting(markdownHighlight),
    presentation.extension,
    lineSeparatorCompartment.of(EditorState.lineSeparator.of(markdownLineSeparator(options.content))),
    EditorView.editorAttributes.of({ class: styles.editor }),
    EditorView.contentAttributes.of({ 'aria-label': options.ariaLabel ?? '', spellcheck: 'true' }),
    readOnlyCompartment.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    keymap.of([{ key: 'Mod-s', run: () => { void options.onSave?.(); return true } }, ...searchKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
    EditorView.updateListener.of(update => {
      if (update.docChanged) {
        if (!update.transactions.every(transaction => transaction.annotation(externalContent))) options.onChange(update.state.sliceDoc())
        tocBinding?.updateFromDoc(update.state.sliceDoc(), presentation.readTree(update.state))
      } else if (update.geometryChanged) {
        tocBinding?.syncScroll()
      }
    }),
    EditorView.domEventHandlers({
      focus: (_event, view) => {
        const shouldPreserveScroll = !editorFocused && !pointerDownInText && !allowFocusScroll
        const targetTop = steadyScrollTop
        const targetLeft = steadyScrollLeft
        editorFocused = true
        if (shouldPreserveScroll) {
          preservingFocusScroll = true
          if (Math.abs(view.scrollDOM.scrollTop - targetTop) > 1) {
            view.scrollDOM.scrollTop = targetTop
            view.scrollDOM.scrollLeft = targetLeft
          }
        }
        view.dispatch({ effects: focusEffect.of(true) })
        if (shouldPreserveScroll) {
          const restoreFocusScroll = () => {
            if (destroyed || !preservingFocusScroll) return
            if (!allowFocusScroll && Math.abs(view.scrollDOM.scrollTop - targetTop) > 1) {
              view.scrollDOM.scrollTop = targetTop
              view.scrollDOM.scrollLeft = targetLeft
            }
          }
          requestAnimationFrame(() => {
            restoreFocusScroll()
            if (focusSettleTimer) clearTimeout(focusSettleTimer)
            focusSettleTimer = setTimeout(() => {
              focusSettleTimer = null
              restoreFocusScroll()
              preservingFocusScroll = false
            }, 24)
          })
        }
      },
      blur: (_event, view) => {
        editorFocused = false
        steadyScrollTop = view.scrollDOM.scrollTop
        steadyScrollLeft = view.scrollDOM.scrollLeft
        // The next frame lets pointer selection in a protected widget complete
        // before its surrounding syntax is concealed again.
        requestAnimationFrame(() => { if (!destroyed && !view.hasFocus) view.dispatch({ effects: focusEffect.of(false) }) })
      },
      click: (event, view) => {
        const anchor = (event.target as HTMLElement).closest<HTMLElement>('[data-markdown-href]')
        if (!anchor || (!readOnly && !(event.metaKey || event.ctrlKey))) return false
        if (readOnly && (!view.state.selection.main.empty || !view.dom.ownerDocument.getSelection()?.isCollapsed)) return false
        const href = safeMarkdownHref(anchor.dataset.markdownHref ?? '')
        if (href) { event.preventDefault(); options.openLink?.(href) }
        return true
      },
      copy: (event, view) => {
        const domSelection = view.dom.ownerDocument.getSelection()
        if (!domSelection || domSelection.isCollapsed || !event.clipboardData) return false
        const anchorEl = domSelection.anchorNode instanceof Element ? domSelection.anchorNode : domSelection.anchorNode?.parentElement
        const focusEl = domSelection.focusNode instanceof Element ? domSelection.focusNode : domSelection.focusNode?.parentElement
        const widget = anchorEl?.closest('[data-markdown-widget]') ?? focusEl?.closest('[data-markdown-widget]')
        if (!widget || !view.dom.contains(widget)) return false
        event.clipboardData.clearData()
        event.clipboardData.setData('text/plain', domSelection.toString())
        return true
      },
      keydown: event => {
        const anchor = (event.target as HTMLElement).closest<HTMLElement>('[data-markdown-href]')
        if (!anchor || event.key !== 'Enter') return false
        const href = safeMarkdownHref(anchor.dataset.markdownHref ?? '')
        if (href) { event.preventDefault(); options.openLink?.(href) }
        return true
      },
    }),
    EditorView.theme({ '&': { height: '100%' }, '&.cm-focused': { outline: 'none' }, '.cm-scroller': { overflow: 'auto', fontFamily: 'inherit' } }),
  ]
  let state = options.initialState?.state
  let scrollTo = options.initialState && (options.initialState.scrollTop > 1 || options.initialState.scrollLeft > 1)
    ? options.initialState.scrollSnapshot
    : undefined
  let initialResolvedAnchor: { pos: number; offsetInBlock: number; scrollLeft: number } | null = null
  state = state ? state.update({ effects: StateEffect.reconfigure.of(extensions) }).state : EditorState.create({ doc: options.content, extensions })
  if (state.sliceDoc() !== options.content) {
    const oldDoc = state.doc
    const changes = markdownExternalChanges(state, options.content)
    state = state.update({ changes, annotations: [externalContent.of(true), Transaction.addToHistory.of(false)] }).state
    if (options.initialState?.readingAnchor) {
      const resolved = resolveMarkdownReadingAnchor(oldDoc, state.doc, changes, options.initialState.readingAnchor)
      initialResolvedAnchor = { ...resolved, scrollLeft: options.initialState.readingAnchor.scrollLeft }
      scrollTo = undefined
    } else {
      scrollTo = scrollTo?.map(changes)
    }
  }
  tocBinding = options.toc === false
    ? null
    : attachCodeMirrorToc({
      parent: options.parent,
      mountEditor: mainEl => new EditorView({ state, parent: mainEl, ...(scrollTo ? { scrollTo } : {}) }),
      onNavigate: () => {
        programmaticNavigation = true
        allowProgrammaticScroll()
      },
    })
  const view = tocBinding ? tocBinding.view : new EditorView({ state, parent: options.parent, ...(scrollTo ? { scrollTo } : {}) })
  const quote = attachPanelQuoteToolbar(view.dom, {
    clearSelectionOnInsert: false,
    resolveCurrent() {
      const { from, to, empty } = view.state.selection.main
      if (empty || !view.hasFocus) return null
      const rect = view.coordsAtPos(from) || view.coordsAtPos(to)
      return { text: view.state.sliceDoc(from, to), source: { kind: 'markdown', path: options.path, ...markdownQuoteLocation(view.state.doc, from, to) },
        anchorRect: rect ? new DOMRect(rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top) : undefined }
    },
    resolveSelection(_selection, range) {
      try {
        const from = view.posAtDOM(range.startContainer, range.startOffset)
        const to = view.posAtDOM(range.endContainer, range.endOffset)
        const startLine = (range.startContainer.parentElement)?.closest('.cm-line')
        const endLine = (range.endContainer.parentElement)?.closest('.cm-line')
        const text = startLine && endLine ? view.state.sliceDoc(from, to) : range.toString()
        return { text, source: { kind: 'markdown', path: options.path, ...markdownQuoteLocation(view.state.doc, from, to) } }
      } catch { return null }
    },
  })
  const rawContentFocus = view.contentDOM.focus.bind(view.contentDOM)
  view.contentDOM.focus = (focusOptions?: FocusOptions) => {
    rawContentFocus({ ...focusOptions, preventScroll: focusOptions?.preventScroll ?? !allowFocusScroll })
  }
  const captureReadingAnchor = (): MarkdownReadingAnchor | null => {
    const scrollTop = view.scrollDOM.scrollTop
    const scrollLeft = view.scrollDOM.scrollLeft
    if (scrollTop <= 1) return null
    const probeY = Math.max(0, scrollTop + 24)
    const block = view.lineBlockAtHeight(probeY)
    const line = view.state.doc.lineAt(Math.max(0, Math.min(view.state.doc.length, block.from)))
    const table = findTableSpanAtLine(view.state.doc, line.number)
    const anchorPos = table ? view.state.doc.line(table.startLine).from : block.from
    const anchorBlock = anchorPos === block.from ? block : view.lineBlockAt(anchorPos)
    return buildMarkdownReadingAnchor(view.state.doc, anchorPos, scrollTop - anchorBlock.top, scrollLeft)
  }
  const restoreReadingAnchor = (targetPos: number, offsetInBlock: number, scrollLeft: number) => {
    const token = ++anchorSettleToken
    restoringExternalScroll = true
    let pass = 0
    const align = () => {
      if (destroyed || token !== anchorSettleToken) return
      view.requestMeasure({
        read: () => {
          const clampedPos = Math.max(0, Math.min(view.state.doc.length, targetPos))
          const block = view.lineBlockAt(clampedPos)
          const maxScroll = Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight)
          const clampedOffset = offsetInBlock > 0
            ? Math.min(offsetInBlock, Math.max(0, block.height - 24))
            : offsetInBlock
          const desiredTop = Math.max(0, Math.min(maxScroll, block.top + clampedOffset))
          return { desiredTop, currentTop: view.scrollDOM.scrollTop }
        },
        write: ({ desiredTop, currentTop }) => {
          if (destroyed || token !== anchorSettleToken) return
          if (Math.abs(currentTop - desiredTop) > 1) {
            view.scrollDOM.scrollTop = desiredTop
          }
          if (Math.abs(view.scrollDOM.scrollLeft - scrollLeft) > 1) {
            view.scrollDOM.scrollLeft = scrollLeft
          }
          steadyScrollTop = view.scrollDOM.scrollTop
          steadyScrollLeft = view.scrollDOM.scrollLeft
          tocBinding?.syncScroll()
          pass++
          if (pass < 3) {
            requestAnimationFrame(() => {
              if (destroyed || token !== anchorSettleToken) return
              view.requestMeasure({
                read: () => {
                  const clampedPos = Math.max(0, Math.min(view.state.doc.length, targetPos))
                  const block = view.lineBlockAt(clampedPos)
                  const maxScroll = Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight)
                  const clampedOffset = offsetInBlock > 0
                    ? Math.min(offsetInBlock, Math.max(0, block.height - 24))
                    : offsetInBlock
                  return Math.max(0, Math.min(maxScroll, block.top + clampedOffset))
                },
                write: nextDesiredTop => {
                  if (destroyed || token !== anchorSettleToken) return
                  if (Math.abs(view.scrollDOM.scrollTop - nextDesiredTop) > 2) {
                    align()
                  } else {
                    restoringExternalScroll = false
                    steadyScrollTop = view.scrollDOM.scrollTop
                    steadyScrollLeft = view.scrollDOM.scrollLeft
                    tocBinding?.syncScroll()
                  }
                },
              })
            })
          } else {
            restoringExternalScroll = false
          }
        },
      })
    }
    align()
  }
  const onScrollSteady = () => {
    if (preservingFocusScroll || restoringExternalScroll) return
    steadyScrollTop = view.scrollDOM.scrollTop
    steadyScrollLeft = view.scrollDOM.scrollLeft
  }
  const onUserScrollIntent = () => {
    cancelAnchorSettle()
    if (preservingFocusScroll) {
      preservingFocusScroll = false
      if (focusSettleTimer) { clearTimeout(focusSettleTimer); focusSettleTimer = null }
    }
  }
  const onPointerDownCapture = (event: MouseEvent | TouchEvent) => {
    cancelAnchorSettle()
    steadyScrollTop = view.scrollDOM.scrollTop
    steadyScrollLeft = view.scrollDOM.scrollLeft
    const target = event.target instanceof Element ? event.target : null
    const inRenderedWidget = Boolean(context.renderedOnly && target?.closest('[data-markdown-widget]'))
    pointerDownInText = Boolean(target && view.contentDOM.contains(target) && !inRenderedWidget)
    requestAnimationFrame(() => { pointerDownInText = false })
  }
  const onFocusInCapture = (event: FocusEvent) => {
    const target = event.target instanceof Element ? event.target : null
    if (context.renderedOnly && target?.closest('[data-markdown-widget]') && !allowFocusScroll) {
      const targetTop = steadyScrollTop
      const targetLeft = steadyScrollLeft
      if (Math.abs(view.scrollDOM.scrollTop - targetTop) > 1) {
        view.scrollDOM.scrollTop = targetTop
        view.scrollDOM.scrollLeft = targetLeft
      }
      queueMicrotask(() => {
        if (!destroyed && !allowFocusScroll && Math.abs(view.scrollDOM.scrollTop - targetTop) > 1) {
          view.scrollDOM.scrollTop = targetTop
          view.scrollDOM.scrollLeft = targetLeft
        }
      })
    }
  }
  view.scrollDOM.addEventListener('scroll', onScrollSteady, { passive: true })
  view.scrollDOM.addEventListener('wheel', onUserScrollIntent, { passive: true })
  view.scrollDOM.addEventListener('touchstart', onUserScrollIntent, { passive: true })
  view.dom.addEventListener('mousedown', onPointerDownCapture, true)
  view.dom.addEventListener('touchstart', onPointerDownCapture, { capture: true, passive: true })
  view.dom.addEventListener('focusin', onFocusInCapture, true)
  const refreshSearchLanguage = () => {
    if (destroyed) return
    const open = searchPanelOpen(view.state)
    if (open) closeSearchPanel(view)
    view.dispatch({ effects: searchPhrases.reconfigure(EditorState.phrases.of(phrases())) })
    if (open) openSearchPanel(view)
  }
  window.addEventListener('klaus:lang-change', refreshSearchLanguage)
  view.dom.classList.add(styles.editor)
  tocBinding?.updateFromDoc(view.state.sliceDoc(), presentation.readTree(view.state))
  let programmaticNavigation = false
  if (initialResolvedAnchor) {
    restoreReadingAnchor(initialResolvedAnchor.pos, initialResolvedAnchor.offsetInBlock, initialResolvedAnchor.scrollLeft)
  } else if (options.initialState) {
    const { scrollTop, scrollLeft } = options.initialState
    view.requestMeasure({
      read: () => null,
      write: () => {
        if (!scrollTo && !programmaticNavigation) {
          view.scrollDOM.scrollTop = scrollTop
          view.scrollDOM.scrollLeft = scrollLeft
        }
        steadyScrollTop = view.scrollDOM.scrollTop
        steadyScrollLeft = view.scrollDOM.scrollLeft
        tocBinding?.syncScroll()
      },
    })
  }
  return {
    getContent: () => view.state.sliceDoc(),
    updateContent(content) {
      if (destroyed || content === view.state.sliceDoc()) return
      const anchor = captureReadingAnchor()
      const oldDoc = view.state.doc
      const separator = markdownLineSeparator(content)
      if (view.state.facet(EditorState.lineSeparator) !== separator) view.dispatch({ effects: lineSeparatorCompartment.reconfigure(EditorState.lineSeparator.of(separator)) })
      const changes = markdownExternalChanges(view.state, content)
      view.dispatch({ changes, annotations: [externalContent.of(true), Transaction.addToHistory.of(false)] })
      if (anchor) {
        const resolved = resolveMarkdownReadingAnchor(oldDoc, view.state.doc, changes, anchor)
        restoreReadingAnchor(resolved.pos, resolved.offsetInBlock, anchor.scrollLeft)
      } else {
        const token = ++anchorSettleToken
        view.requestMeasure({
          read: () => view.scrollDOM.scrollTop,
          write: top => {
            if (destroyed || token !== anchorSettleToken) return
            if (top > 1) view.scrollDOM.scrollTop = 0
            steadyScrollTop = view.scrollDOM.scrollTop
            steadyScrollLeft = view.scrollDOM.scrollLeft
            tocBinding?.syncScroll()
          },
        })
      }
    },
    setReadOnly(value) {
      if (destroyed || value === readOnly) return
      readOnly = value
      view.dispatch({ effects: [readOnlyCompartment.reconfigure([EditorState.readOnly.of(value), EditorView.editable.of(!value)]), presentationRefresh.of(null)] })
    },
    snapshot: () => ({
      state: view.state,
      scrollTop: view.scrollDOM.scrollTop,
      scrollLeft: view.scrollDOM.scrollLeft,
      scrollSnapshot: view.scrollDOM.scrollTop > 1 || view.scrollDOM.scrollLeft > 1 ? view.scrollSnapshot() : undefined,
      readingAnchor: captureReadingAnchor(),
    }),
    goToLine(line, column = 1) {
      if (destroyed) return
      programmaticNavigation = true
      allowProgrammaticScroll()
      const target = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, Math.floor(line))))
      view.dispatch({ selection: EditorSelection.cursor(Math.min(target.to, target.from + Math.max(0, column - 1))), effects: [focusEffect.of(true), EditorView.scrollIntoView(target.from, { y: 'center' })] })
      view.focus()
    },
    scrollToAnchor(href) {
      if (destroyed) return false
      programmaticNavigation = true
      allowProgrammaticScroll()
      if (tocBinding) return tocBinding.scrollToAnchor(href)
      const headings = extractMarkdownHeadings(view.state.sliceDoc(), presentation.readTree(view.state))
      const match = resolveMarkdownHeadingAnchor(headings, href)
      if (!match) return false
      const pos = Math.max(0, Math.min(match.from, view.state.doc.length))
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 16 }) })
      return true
    },
    focus: () => { if (!destroyed) view.focus() },
    find: direction => {
      if (destroyed) return
      allowProgrammaticScroll()
      if (direction === 'next') findNext(view)
      else if (direction === 'previous') findPrevious(view)
      else openSearchPanel(view)
    },
    destroy() {
      if (!destroyed) {
        destroyed = true
        cancelAnchorSettle()
        if (focusSettleTimer) { clearTimeout(focusSettleTimer); focusSettleTimer = null }
        quote()
        window.removeEventListener('klaus:lang-change', refreshSearchLanguage)
        view.scrollDOM.removeEventListener('scroll', onScrollSteady)
        view.scrollDOM.removeEventListener('wheel', onUserScrollIntent)
        view.scrollDOM.removeEventListener('touchstart', onUserScrollIntent)
        view.dom.removeEventListener('mousedown', onPointerDownCapture, true)
        view.dom.removeEventListener('touchstart', onPointerDownCapture, true)
        view.dom.removeEventListener('focusin', onFocusInCapture, true)
        tocBinding?.destroy()
        view.destroy()
      }
    },
  }
}
