import { describe, expect, test } from 'bun:test'
import {
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_FILE_CHARS,
  MAX_TOTAL_INSTRUCTION_CHARS,
  clampRatioPercent,
  computeInstructionBudget,
  countInstructionChars,
  isRemoteProjectPath,
  trimInstructionText,
  type InstructionEntrySummary,
} from './instructions-model'

describe('instructions model', () => {
  test('trims ECMAScript whitespace and leading BOM like the engine loader', () => {
    expect(trimInstructionText('\uFEFF \n\t hello\u3000\r\n')).toBe('hello')
    expect(trimInstructionText('\uFEFF \t\n')).toBe('')
  })

  test('counts Unicode scalar values rather than UTF-16 code units', () => {
    expect(countInstructionChars('hello')).toBe(5)
    expect(countInstructionChars('你好世界')).toBe(4)
    expect(countInstructionChars('😀a😀')).toBe(3)
  })

  test('computes per-file ok, warning, and exceeded states accurately', () => {
    const ok = computeInstructionBudget('a'.repeat(1000), [], null)
    expect(ok.status).toBe('ok')
    expect(ok.fileChars).toBe(1000)
    expect(ok.fileKeptChars).toBe(1000)
    expect(ok.fileExceeded).toBe(false)
    expect(ok.rawBytes).toBe(1000)

    const warn = computeInstructionBudget('a'.repeat(MAX_INSTRUCTION_FILE_CHARS * 0.8), [], null)
    expect(warn.status).toBe('warning')
    expect(warn.fileExceeded).toBe(false)

    const exact = computeInstructionBudget('a'.repeat(MAX_INSTRUCTION_FILE_CHARS), [], null)
    expect(exact.status).toBe('warning')
    expect(exact.fileExceeded).toBe(false)

    const over = computeInstructionBudget('a'.repeat(MAX_INSTRUCTION_FILE_CHARS + 5), [], null)
    expect(over.status).toBe('exceeded')
    expect(over.fileExceeded).toBe(true)
    expect(over.fileKeptChars).toBe(MAX_INSTRUCTION_FILE_CHARS)
  })

  test('counts combined global + project budget across sibling entries', () => {
    const others: InstructionEntrySummary[] = [
      {
        tier: 'user',
        kind: 'file',
        label: 'AGENTS.md',
        path: '/home/.klaus/AGENTS.md',
        chars: 35_000,
        bytes: 35_000,
        keptChars: 35_000,
      },
      {
        tier: 'local',
        kind: 'local',
        label: 'AGENTS.local.md',
        path: '/repo/AGENTS.local.md',
        chars: 20_000,
        bytes: 20_000,
        keptChars: 20_000,
      },
    ]

    const warn = computeInstructionBudget('a'.repeat(5_000), others, null)
    expect(warn.totalChars).toBe(60_000)
    expect(warn.totalExceeded).toBe(false)
    expect(warn.status).toBe('warning')

    const exceeded = computeInstructionBudget('a'.repeat(10_000), others, null)
    expect(exceeded.totalChars).toBe(65_000)
    expect(exceeded.totalLimit).toBe(MAX_TOTAL_INSTRUCTION_CHARS)
    expect(exceeded.fileExceeded).toBe(false)
    expect(exceeded.totalExceeded).toBe(true)
    expect(exceeded.status).toBe('exceeded')
  })

  test('activates fallback KLAUS.md count only when AGENTS.md draft is blank', () => {
    const fallback = { fileName: 'KLAUS.md' as const, path: '/home/.klaus/KLAUS.md', chars: 420, bytes: 420 }
    const blankDraft = computeInstructionBudget('  \n\t ', [], fallback)
    expect(blankDraft.fallbackActive).toBe(true)
    expect(blankDraft.fileChars).toBe(420)
    expect(blankDraft.totalChars).toBe(420)

    const nonEmptyDraft = computeInstructionBudget('Override rules', [], fallback)
    expect(nonEmptyDraft.fallbackActive).toBe(false)
    expect(nonEmptyDraft.fileChars).toBe('Override rules'.length)
    expect(nonEmptyDraft.totalChars).toBe('Override rules'.length)
  })

  test('flags drafts exceeding the 1 MB UTF-8 save cap', () => {
    const budget = computeInstructionBudget('你'.repeat(360_000), [], null)
    expect(budget.rawBytes).toBe(360_000 * 3)
    expect(budget.rawBytes).toBeGreaterThan(MAX_INSTRUCTION_FILE_BYTES)
    expect(budget.fileTooLargeToSave).toBe(true)
    expect(budget.status).toBe('exceeded')
  })

  test('clamps progress ratios and detects remote project paths', () => {
    expect(clampRatioPercent(-0.1)).toBe(0)
    expect(clampRatioPercent(0.5)).toBe(50)
    expect(clampRatioPercent(1.4)).toBe(100)
    expect(isRemoteProjectPath('ssh://devbox/repo')).toBe(true)
    expect(isRemoteProjectPath('/Users/me/repo')).toBe(false)
  })
})
