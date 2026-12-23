import { describe, expect, test } from 'bun:test'
import { commandMenuExtText } from '../../i18n/command-menu-ext-messages'
import { formatMissingSessionScanMessage } from './archived-tab'

describe('formatMissingSessionScanMessage', () => {
  test('formats zero, single, multi, and split recovery counts in English and Chinese', () => {
    const en = (key: Parameters<typeof commandMenuExtText>[0], vars?: Record<string, string | number>) =>
      commandMenuExtText(key, vars, 'en')
    const zh = (key: Parameters<typeof commandMenuExtText>[0], vars?: Record<string, string | number>) =>
      commandMenuExtText(key, vars, 'zh')

    expect(formatMissingSessionScanMessage({
      scanned: 12, recovered: 0, recoveredActive: 0, recoveredArchived: 0, skipped: 0, alreadyIndexed: 12, recoveredIds: [],
    }, en)).toBe('No missing sessions found (12 files scanned).')

    expect(formatMissingSessionScanMessage({
      scanned: 12, recovered: 0, recoveredActive: 0, recoveredArchived: 0, skipped: 2, alreadyIndexed: 10, recoveredIds: [],
    }, zh)).toBe('未发现丢失会话（共扫描 12 个文件）。已跳过 2 个空文件或异常文件。')

    expect(formatMissingSessionScanMessage({
      scanned: 5, recovered: 1, recoveredActive: 1, recoveredArchived: 0, skipped: 0, alreadyIndexed: 4, recoveredIds: ['s1'],
    }, en)).toBe('Recovered 1 missing session (5 files scanned).')

    expect(formatMissingSessionScanMessage({
      scanned: 8, recovered: 3, recoveredActive: 0, recoveredArchived: 3, skipped: 0, alreadyIndexed: 5, recoveredIds: ['s1', 's2', 's3'],
    }, zh)).toBe('已找回 3 条会话（共扫描 8 个文件）。')

    expect(formatMissingSessionScanMessage({
      scanned: 10, recovered: 4, recoveredActive: 2, recoveredArchived: 2, skipped: 1, alreadyIndexed: 5, recoveredIds: ['a1', 'a2', 'b1', 'b2'],
    }, zh)).toBe('已找回 4 条会话（活跃 2 条、归档 2 条，共扫描 10 个文件）。已跳过 1 个空文件或异常文件。')
  })
})
