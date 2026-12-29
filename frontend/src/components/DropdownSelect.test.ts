import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const dropdownSource = readFileSync(new URL('./DropdownSelect.tsx', import.meta.url), 'utf8')

describe('DropdownSelect floating portal contract', () => {
  test('uses shared floating root, useLayoutEffect, autoUpdateFloating and outside-click guard', () => {
    expect(dropdownSource).toContain('ensureFloatingRoot')
    expect(dropdownSource).toContain('autoUpdateFloating')
    expect(dropdownSource).toContain('isInsideFloatingTarget')
    expect(dropdownSource).toContain('useLayoutEffect')
    expect(dropdownSource).toContain('aria-controls')
    expect(dropdownSource).not.toContain('document.body)')
  })
})
