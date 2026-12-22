import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_LINES,
  formatMemoryIndexKilobytes,
  inspectMemoryIndexBudget,
  isMemoryIndexPath,
  isWorkspaceMemoryIndexPath,
} from '../../../../contracts/memory-index-budget'
import { MemoryIndexBudgetBanner } from './MemoryIndexBudgetBanner'

describe('MEMORY.md index budget evaluation and warning banner', () => {
  let prevWindow: any

  beforeAll(() => {
    prevWindow = (globalThis as any).window
    if (!prevWindow) {
      ;(globalThis as any).window = { currentLang: 'zh', addEventListener() {}, removeEventListener() {} }
    }
  })

  afterAll(() => {
    if (prevWindow === undefined) delete (globalThis as any).window
    else (globalThis as any).window = prevWindow
  })

  test('matches only MEMORY.md index paths in memory and workspace surfaces', () => {
    expect(isMemoryIndexPath('agent-memory/MEMORY.md')).toBe(true)
    expect(isMemoryIndexPath('projects/demo/memory/MEMORY.md')).toBe(true)
    expect(isMemoryIndexPath('C:\\Users\\alice\\.klaus\\agent-memory\\MEMORY.md')).toBe(true)
    expect(isMemoryIndexPath('agent-memory/topic.md')).toBe(false)
    expect(isMemoryIndexPath('agent-memory/MEMORY-notes.md')).toBe(false)

    expect(isWorkspaceMemoryIndexPath('/Users/alice/.klaus/agent-memory/MEMORY.md')).toBe(true)
    expect(isWorkspaceMemoryIndexPath('/Users/alice/.klaus/projects/app/memory/MEMORY.md')).toBe(true)
    expect(isWorkspaceMemoryIndexPath('/Users/alice/.klaus/bots/bot-1/MEMORY.md')).toBe(true)
    expect(isWorkspaceMemoryIndexPath('/Users/alice/repo/docs/MEMORY.md')).toBe(false)
  })

  test('evaluates exact 200-line and 25,000-byte UTF-8 boundaries', () => {
    expect(inspectMemoryIndexBudget('')).toMatchObject({
      lineCount: 0,
      byteCount: 0,
      lineExceeded: false,
      byteExceeded: false,
      exceeded: false,
    })

    const exactLines = Array.from({ length: MAX_MEMORY_INDEX_LINES }, (_, i) => `item-${i}`).join('\n')
    expect(inspectMemoryIndexBudget(exactLines)).toMatchObject({
      lineCount: 200,
      lineExceeded: false,
      byteExceeded: false,
      exceeded: false,
    })

    const exactBytes = 'a'.repeat(MAX_MEMORY_INDEX_BYTES)
    expect(inspectMemoryIndexBudget(exactBytes)).toMatchObject({
      lineCount: 1,
      byteCount: 25_000,
      lineExceeded: false,
      byteExceeded: false,
      exceeded: false,
    })

    // 8,334 Chinese characters = 8,334 UTF-16 code units (< 25,000) and 25,002 UTF-8 bytes (> 25,000).
    const cjkOverflow = '记'.repeat(8334)
    expect(cjkOverflow.length).toBe(8334)
    const cjkBudget = inspectMemoryIndexBudget(cjkOverflow)
    expect(cjkBudget).toEqual({
      lineCount: 1,
      maxLines: 200,
      byteCount: 25_002,
      maxBytes: 25_000,
      lineExceeded: false,
      byteExceeded: true,
      exceeded: true,
    })
    expect(formatMemoryIndexKilobytes(25_001)).toBe('25.1')
    expect(formatMemoryIndexKilobytes(27_000)).toBe('27')
  })

  test('stays completely silent within budget and renders plain-language metrics without tooltips when exceeded', () => {
    const within = inspectMemoryIndexBudget(Array.from({ length: 120 }, (_, i) => `- [note-${i}](note-${i}.md)`).join('\n'))
    expect(renderToStaticMarkup(<MemoryIndexBudgetBanner budget={within} />)).toBe('')

    const prevLang = (globalThis as any).window.currentLang
    try {
      ;(globalThis as any).window.currentLang = 'zh'
      const overLines = inspectMemoryIndexBudget(Array.from({ length: 215 }, () => '- [条目](topic.md)').join('\n'))
      const zhHtml = renderToStaticMarkup(<MemoryIndexBudgetBanner budget={overLines} scopeLabel="klaus" onOpenFile={() => {}} />)
      expect(zhHtml).toContain('data-memory-index-warning="true"')
      expect(zhHtml).toContain('215 / 200 行')
      expect(zhHtml).toContain('/ 25 KB')
      expect(zhHtml).toContain('超出部分会被自动截断')
      expect(zhHtml).not.toContain('title=')
      expect(zhHtml).not.toContain('data-klaus-tip')

      ;(globalThis as any).window.currentLang = 'en'
      const overBytes = inspectMemoryIndexBudget('记'.repeat(9000))
      const enHtml = renderToStaticMarkup(<MemoryIndexBudgetBanner budget={overBytes} />)
      expect(enHtml).toContain('1 / 200 lines · 27 / 25 KB')
      expect(enHtml).toContain('automatically truncated')
      expect(enHtml).not.toContain('title=')
      expect(enHtml).not.toContain('data-klaus-tip')
    } finally {
      ;(globalThis as any).window.currentLang = prevLang
    }
  })
})
