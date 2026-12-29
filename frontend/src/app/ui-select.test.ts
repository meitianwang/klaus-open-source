import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { FLOATING_ROOT_ID } from './floating-position'

const uiSelectSource = readFileSync(new URL('./ui-select.ts', import.meta.url), 'utf8')
const stylesCssSource = readFileSync(new URL('../../css/styles.css', import.meta.url), 'utf8')

describe('ui-select floating root portal & CSS contracts', () => {
  test('portals panel into #klaus-floating-root on open and restores to root on close', () => {
    expect(uiSelectSource).toContain('ensureFloatingRoot')
    expect(uiSelectSource).toContain('autoUpdateFloating')
    expect(uiSelectSource).toContain('isInsideFloatingTarget')
    expect(uiSelectSource).toContain('syncPortaledPanelContext')
    expect(uiSelectSource).toContain('floatingRoot.appendChild(panel!)')
    expect(uiSelectSource).toContain('root.appendChild(panel!)')
    expect(uiSelectSource).toContain('aria-controls')
    expect(uiSelectSource).toContain('selectOwnerId')
    expect(uiSelectSource).toContain('composerContextRow')
  })

  test('styles.css defines pristine #klaus-floating-root and preserves portaled select rules', () => {
    expect(stylesCssSource).toContain(`#${FLOATING_ROOT_ID}`)
    expect(stylesCssSource).toContain('pointer-events: none;')
    expect(stylesCssSource).toContain(`:where(#${FLOATING_ROOT_ID} > *)`)
    expect(stylesCssSource).toContain('.kls-select-panel[data-select-owner-id="execution-mode-select"]')
    expect(stylesCssSource).toContain('.composer-execution-mode-select.kls-select--flat .kls-select-item')
    expect(stylesCssSource).toContain('.kls-select-panel[data-composer-context-row="1"]')
  })

  test('does not use legacy offsetHeight/offsetWidth or single-axis rAF panel placement', () => {
    expect(uiSelectSource).not.toContain('panel.offsetHeight')
    expect(uiSelectSource).not.toContain('panel.offsetWidth')
    expect(uiSelectSource).not.toContain('function trackPanel')
  })
})
