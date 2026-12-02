import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Window } from 'happy-dom'

const styles = readFileSync(new URL('../../../css/styles.css', import.meta.url), 'utf8')

describe('composer execution-mode selector interaction and cascade', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const prevHTMLElement = (globalThis as any).HTMLElement
  const prevNode = (globalThis as any).Node
  const prevGetComputedStyle = (globalThis as any).getComputedStyle
  const prevRAF = (globalThis as any).requestAnimationFrame
  const prevCAF = (globalThis as any).cancelAnimationFrame
  let domWindow: Window

  beforeAll(async () => {
    domWindow = new Window({ width: 1200, height: 800 })
    ;(globalThis as any).window = domWindow
    ;(globalThis as any).document = domWindow.document
    ;(globalThis as any).HTMLElement = domWindow.HTMLElement
    ;(globalThis as any).Node = domWindow.Node
    ;(globalThis as any).getComputedStyle = domWindow.getComputedStyle.bind(domWindow)
    ;(globalThis as any).requestAnimationFrame = () => 1
    ;(globalThis as any).cancelAnimationFrame = () => {}
    ;(domWindow as any).innerWidth = 1200
    ;(domWindow as any).innerHeight = 800
    const dict: Record<string, Record<string, string>> = {
      zh: {
        exec_mode_aria_label: '运行模式',
        exec_mode_default: '默认模式',
        exec_mode_default_desc: '由当前主模型直接完成任务',
        exec_mode_orchestrate: '编排模式',
        orchestrate_mode_description: '主模型负责规划和验收，执行模型负责写代码和验证',
        exec_mode_parallel: '并行模式',
        ultra_mode_description: '拆成多路子任务同时做，最后汇总结果',
      },
      en: {
        exec_mode_aria_label: 'Execution mode',
        exec_mode_default: 'Default mode',
        exec_mode_default_desc: 'Complete the task directly with the chat model',
        exec_mode_orchestrate: 'Orchestrate mode',
        orchestrate_mode_description: 'Chat model plans and reviews while the execution model writes and verifies code',
        exec_mode_parallel: 'Parallel mode',
        ultra_mode_description: 'Split work into parallel sub-tasks, then combine the results',
      },
    }
    ;(domWindow as any).currentLang = 'zh'
    ;(domWindow as any).tt = (key: string) => dict[(domWindow as any).currentLang]?.[key] ?? key
    await import('../../app/ui-select')
  })

  afterAll(() => {
    domWindow?.close()
    ;(globalThis as any).window = prevWindow
    ;(globalThis as any).document = prevDocument
    ;(globalThis as any).HTMLElement = prevHTMLElement
    ;(globalThis as any).Node = prevNode
    ;(globalThis as any).getComputedStyle = prevGetComputedStyle
    ;(globalThis as any).requestAnimationFrame = prevRAF
    ;(globalThis as any).cancelAnimationFrame = prevCAF
  })

  test('opens upward when space above fits, keeps value-qualified aria-label across refresh/lang-change, and supports keyboard navigation', () => {
    const doc = domWindow.document as unknown as Document
    const root = doc.createElement('div')
    root.id = 'execution-mode-select'
    root.className = 'kls-select kls-select--flat composer-execution-mode-select'
    doc.body.appendChild(root)

    const openEvents: boolean[] = []
    const changes: string[] = []
    const api = (domWindow as any).klsSelect.bind(root, {
      items: [
        { value: 'default', i18nKey: 'exec_mode_default', descriptionKey: 'exec_mode_default_desc', iconHtml: '<svg></svg>' },
        { value: 'orchestrate', i18nKey: 'exec_mode_orchestrate', descriptionKey: 'orchestrate_mode_description', iconHtml: '<svg></svg>' },
        { value: 'parallel', i18nKey: 'exec_mode_parallel', descriptionKey: 'ultra_mode_description', iconHtml: '<svg></svg>' },
      ],
      value: 'default',
      align: 'start',
      direction: 'up',
      ariaLabelKey: 'exec_mode_aria_label',
      ariaLabelWithValue: true,
      onOpenChange: (open: boolean) => openEvents.push(open),
      onChange: (next: string) => changes.push(next),
    })

    const trigger = root.querySelector<HTMLButtonElement>('.kls-select-trigger')!
    const panel = root.querySelector<HTMLElement>('.kls-select-panel')!

    // Centered welcome composer geometry: plenty of space both above (y=420) and below (800 - 448 = 352)
    trigger.getBoundingClientRect = () => ({
      left: 360, top: 420, right: 460, bottom: 448, width: 100, height: 28, x: 360, y: 420, toJSON: () => ({}),
    }) as DOMRect
    panel.getBoundingClientRect = () => {
      const top = parseFloat(panel.style.top) || 0
      const left = parseFloat(panel.style.left) || 0
      return {
        left, top, right: left + 320, bottom: top + 150, width: 320, height: 150, x: left, y: top, toJSON: () => ({}),
      } as DOMRect
    }

    expect(trigger.getAttribute('aria-label')).toBe('运行模式: 默认模式')

    // ArrowDown on trigger opens upward and focuses the selected option
    trigger.dispatchEvent(new (domWindow as any).KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(root.classList.contains('open')).toBe(true)
    expect(openEvents).toEqual([true])
    expect(parseFloat(panel.style.top)).toBe(420 - 150 - 4)

    const options = [...panel.querySelectorAll<HTMLButtonElement>('.kls-select-item')]
    expect(options.map(opt => opt.getAttribute('role'))).toEqual(['option', 'option', 'option'])
    expect(options.map(opt => opt.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
    expect(doc.activeElement).toBe(options[0])

    // ArrowDown moves focus inside listbox to Orchestrate, End moves to Parallel
    panel.dispatchEvent(new (domWindow as any).KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    expect(doc.activeElement).toBe(options[1])
    panel.dispatchEvent(new (domWindow as any).KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    expect(doc.activeElement).toBe(options[2])

    // Clicking Orchestrate updates aria-label and aria-selected without losing the value suffix
    options[1]!.click()
    expect(changes).toEqual(['orchestrate'])
    expect(openEvents).toEqual([true, false])
    expect(trigger.getAttribute('aria-label')).toBe('运行模式: 编排模式')

    // Language switch preserves value-qualified aria-label
    ;(domWindow as any).currentLang = 'en'
    ;(domWindow as any).dispatchEvent(new (domWindow as any).Event('klaus:lang-change'))
    expect(trigger.getAttribute('aria-label')).toBe('Execution mode: Orchestrate mode')

    // Escape closes and restores focus to trigger
    api.open()
    const refreshedOptions = [...panel.querySelectorAll<HTMLButtonElement>('.kls-select-item')]
    refreshedOptions[1]!.focus()
    doc.dispatchEvent(new (domWindow as any).KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(root.classList.contains('open')).toBe(false)
    expect(doc.activeElement).toBe(trigger)

    api.destroy()
    root.remove()
  })

  test('delivers onChange before onOpenChange(false) so controlled callers syncing on close do not revert the chosen mode', () => {
    const doc = domWindow.document as unknown as Document
    const root = doc.createElement('div')
    root.id = 'execution-mode-select'
    root.className = 'kls-select kls-select--flat composer-execution-mode-select'
    doc.body.appendChild(root)

    let currentMode = 'default'
    const events: string[] = []
    let api: any
    api = (domWindow as any).klsSelect.bind(root, {
      items: [
        { value: 'default', i18nKey: 'exec_mode_default', descriptionKey: 'exec_mode_default_desc', iconHtml: '<svg></svg>' },
        { value: 'orchestrate', i18nKey: 'exec_mode_orchestrate', descriptionKey: 'orchestrate_mode_description', iconHtml: '<svg></svg>' },
        { value: 'parallel', i18nKey: 'exec_mode_parallel', descriptionKey: 'ultra_mode_description', iconHtml: '<svg></svg>' },
      ],
      value: currentMode,
      align: 'start',
      direction: 'up',
      ariaLabelKey: 'exec_mode_aria_label',
      ariaLabelWithValue: true,
      onOpenChange: (open: boolean) => {
        events.push(`open:${open}:${currentMode}`)
        // Simulate a caller that re-syncs the select to external state on open/close.
        api?.setValue(currentMode)
      },
      onChange: (next: string) => {
        events.push(`change:${next}:closed=${!root.classList.contains('open')}`)
        currentMode = next
        api?.setValue(currentMode)
      },
    })

    const panel = root.querySelector<HTMLElement>('.kls-select-panel')!
    const pick = (val: string) => {
      api.open()
      const btn = panel.querySelector<HTMLButtonElement>(`.kls-select-item[data-value="${val}"]`)!
      btn.click()
    }

    pick('orchestrate')
    expect(currentMode).toBe('orchestrate')
    expect(api.getValue()).toBe('orchestrate')
    expect(root.classList.contains('open')).toBe(false)

    pick('parallel')
    expect(currentMode).toBe('parallel')
    expect(api.getValue()).toBe('parallel')

    pick('default')
    expect(currentMode).toBe('default')
    expect(api.getValue()).toBe('default')

    expect(events).toEqual([
      'open:true:default',
      'change:orchestrate:closed=true',
      'open:false:orchestrate',
      'open:true:orchestrate',
      'change:parallel:closed=true',
      'open:false:parallel',
      'open:true:parallel',
      'change:default:closed=true',
      'open:false:default',
    ])

    api.destroy()
    root.remove()
  })

  test('stylesheet keeps higher specificity on #execution-mode-select items than .kls-select--flat', () => {
    expect(styles).toContain('#execution-mode-select .kls-select-item,')
    expect(styles).toContain('#execution-mode-select .kls-select-item.is-selected,')
    expect(styles).toContain('font-weight: var(--weight-medium);')
    expect(styles).toContain('align-items: center;')
  })
})
