import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  SIDE_TASK_DROP_HINT_ATTR,
  SIDE_TASK_DROP_TARGET_CLASS,
  attachSideTaskComposerDropZone,
  buildSideTaskConversationReference,
  handleSideTaskQuoteToMain,
  handleSideTaskReferenceDrop,
  isReferencableSideTask,
  sanitizeConversationLabel,
  type SideTaskTabLike,
} from './side-task-cross-reference'
import { conversationReferencesIn, scannableReferenceTokens } from '../../../../shared/composer-reference-scan'
import type { QuoteSourceMetadata } from '../../../../contracts/selected-text-envelope'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

function fakeClassList() {
  const set = new Set<string>()
  return {
    add: (name: string) => set.add(name),
    remove: (name: string) => set.delete(name),
    contains: (name: string) => set.has(name),
  }
}

function createDropZoneHarness(options: {
  tab: SideTaskTabLike | null
  composerHidden?: boolean
  leftSideSession?: string | null
  canDropTab?: (tab: SideTaskTabLike) => boolean
}) {
  const attrs = new Map<string, string>()
  const classList = fakeClassList()
  const docListeners = new Map<string, Array<(event: any) => void>>()
  const child = { nodeType: 1 } as unknown as HTMLElement
  const outside = { nodeType: 1 } as unknown as HTMLElement
  const main = { dataset: options.leftSideSession ? { leftSideSession: options.leftSideSession } : {} }
  const composer = {
    hidden: !!options.composerHidden,
    classList,
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    removeAttribute: (k: string) => attrs.delete(k),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    contains: (node: unknown) => node === composer || node === child,
    closest: (selector: string) => {
      if (selector === '#main') return main
      if (selector === '[hidden], [inert]') return options.composerHidden ? composer : null
      return null
    },
  } as unknown as HTMLElement

  const doc = {
    addEventListener(type: string, fn: (event: any) => void) {
      const list = docListeners.get(type) ?? []
      list.push(fn)
      docListeners.set(type, list)
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      const list = docListeners.get(type) ?? []
      docListeners.set(type, list.filter(item => item !== fn))
    },
  } as unknown as Document

  const dropped: SideTaskTabLike[] = []
  let finished = 0
  const dispose = attachSideTaskComposerDropZone(doc, {
    getComposerWrapper: () => composer,
    getDraggedTab: () => options.tab,
    canDropTab: options.canDropTab,
    getHint: () => 'Drop to reference this side task',
    onDropTab: tab => dropped.push(tab),
    onDragFinished: () => { finished += 1 },
  })

  const emit = (type: string, target: unknown, extra: Record<string, unknown> = {}) => {
    const event = {
      target,
      relatedTarget: null,
      defaultPrevented: false,
      propagationStopped: false,
      dataTransfer: { dropEffect: 'none', getData: () => options.tab ? `side-task:${options.tab.key}` : '' },
      preventDefault() { event.defaultPrevented = true },
      stopPropagation() { event.propagationStopped = true },
      ...extra,
    }
    for (const fn of docListeners.get(type) ?? []) fn(event)
    return event
  }

  return { composer, child, outside, classList, attrs, dropped, getFinished: () => finished, emit, dispose }
}

describe('side task cross-reference helpers', () => {
  test('recognizes only live side-task tabs with valid session ids', () => {
    expect(isReferencableSideTask({ kind: 'side-task', key: 'side_123-abc', title: 'Auth' })).toBe(true)
    expect(isReferencableSideTask({ kind: 'side-task', key: 'pending-side-1', title: 'Side task' })).toBe(false)
    expect(isReferencableSideTask({ kind: 'side-task', key: 'side-1', pending: true })).toBe(false)
    expect(isReferencableSideTask({ kind: 'side-task', key: 'bad id with spaces' })).toBe(false)
    expect(isReferencableSideTask({ kind: 'side-task', key: '' })).toBe(false)
    expect(isReferencableSideTask({ kind: 'browser', key: 'tab-1' })).toBe(false)
    expect(isReferencableSideTask({ kind: 'diff', key: 'diff-1' })).toBe(false)
    expect(isReferencableSideTask(null)).toBe(false)
  })

  test('sanitizes titles so conversation links always round-trip through the shared scanner', () => {
    const ref = buildSideTaskConversationReference('side-99', '[WIP] Auth\\Cache\nNotes', 'Side task')
    expect(ref).not.toBeNull()
    expect(ref!.name).toBe('(WIP) AuthCache Notes')
    expect(conversationReferencesIn(ref!.value)).toEqual([{ title: '(WIP) AuthCache Notes', id: 'side-99' }])
    expect(scannableReferenceTokens(`check ${ref!.value} please`)).toEqual([
      {
        kind: 'conversation',
        name: '(WIP) AuthCache Notes',
        value: ref!.value,
        id: 'side-99',
        range: { start: 6, end: 6 + ref!.value.length },
      },
    ])

    const longTitle = '测'.repeat(240)
    const truncated = sanitizeConversationLabel(longTitle)
    expect(Array.from(truncated).length).toBeLessThanOrEqual(180)
    expect(truncated.endsWith('…')).toBe(true)
    expect(buildSideTaskConversationReference('side-100', '   ', '侧边任务')?.name).toBe('侧边任务')
    expect(buildSideTaskConversationReference('pending-side-2', 'Draft')).toBeNull()
  })

  test('drag-to-reference enforces active session, ownership, and archive guards', () => {
    const inserted: Array<{ id: string; name: string; value: string }> = []
    const ok = handleSideTaskReferenceDrop(
      { kind: 'side-task', key: 'side-a', title: 'Fallback' },
      {
        currentSessionId: 'main-1',
        isArchived: () => false,
        findSideTask: id => id === 'side-a' ? { id: 'side-a', parentSessionId: 'main-1', sideTaskStatus: 'active' } : null,
        getSideTaskTitle: () => 'Cache Design',
        fallbackTitle: 'Side task',
        insertReference: ref => { inserted.push(ref); return true },
      },
    )
    expect(ok).toBe(true)
    expect(inserted).toEqual([{ kind: 'conversation', id: 'side-a', name: 'Cache Design', value: '[Cache Design](klaus:conversation/side-a)' }])

    // Archived main session
    expect(handleSideTaskReferenceDrop(
      { kind: 'side-task', key: 'side-a', title: 'A' },
      { currentSessionId: 'main-1', isArchived: () => true, fallbackTitle: 'Side task', insertReference: () => true },
    )).toBe(false)

    // No active main session
    expect(handleSideTaskReferenceDrop(
      { kind: 'side-task', key: 'side-a', title: 'A' },
      { currentSessionId: null, isArchived: () => false, fallbackTitle: 'Side task', insertReference: () => true },
    )).toBe(false)

    // Session switch race: side task belongs to another parent
    expect(handleSideTaskReferenceDrop(
      { kind: 'side-task', key: 'side-a', title: 'A' },
      {
        currentSessionId: 'main-2',
        isArchived: () => false,
        findSideTask: () => ({ id: 'side-a', parentSessionId: 'main-1', sideTaskStatus: 'active' }),
        fallbackTitle: 'Side task',
        insertReference: () => true,
      },
    )).toBe(false)

    // Closing side task
    expect(handleSideTaskReferenceDrop(
      { kind: 'side-task', key: 'side-a', title: 'A' },
      {
        currentSessionId: 'main-1',
        isArchived: () => false,
        findSideTask: () => ({ id: 'side-a', parentSessionId: 'main-1', sideTaskStatus: 'closing' }),
        fallbackTitle: 'Side task',
        insertReference: () => true,
      },
    )).toBe(false)
  })

  test('selection-to-main attaches side-task source metadata and reveals parent only when left-docked', () => {
    const calls: Array<{ text: string; source: QuoteSourceMetadata }> = []
    let shownParent = 0
    const rightResult = handleSideTaskQuoteToMain('Key finding', 'side-r', {
      currentSessionId: 'main-1',
      isArchived: () => false,
      findSideTask: id => ({ id, parentSessionId: 'main-1', title: 'Research', sideTaskStatus: 'active' }),
      getSideTaskTitle: () => 'Research Notes',
      getPlacement: () => 'right',
      showParent: () => { shownParent += 1 },
      fallbackTitle: 'Side task',
      appendQuote: (text, source) => { calls.push({ text, source }); return true },
    })
    expect(rightResult).toBe(true)
    expect(shownParent).toBe(0)
    expect(calls[0]).toEqual({
      text: 'Key finding',
      source: { kind: 'side-task', title: 'Research Notes', sessionId: 'side-r' },
    })

    const leftResult = handleSideTaskQuoteToMain('Left finding', 'side-l', {
      currentSessionId: 'main-1',
      isArchived: () => false,
      findSideTask: id => ({ id, parentSessionId: 'main-1', sideTaskStatus: 'active' }),
      getSideTaskTitle: () => 'Side task 2',
      getPlacement: () => 'left',
      showParent: () => { shownParent += 1 },
      fallbackTitle: 'Side task',
      appendQuote: (text, source) => { calls.push({ text, source }); return true },
    })
    expect(leftResult).toBe(true)
    expect(shownParent).toBe(1)
    expect(calls[1]?.source).toEqual({ kind: 'side-task', title: 'Side task 2', sessionId: 'side-l' })

    // Edge cases: whitespace, pending id, archived, missing session, wrong parent
    const reject = (text: string, id: string, overrides: Partial<Parameters<typeof handleSideTaskQuoteToMain>[2]> = {}) =>
      handleSideTaskQuoteToMain(text, id, {
        currentSessionId: 'main-1',
        isArchived: () => false,
        findSideTask: () => ({ id: 'side-x', parentSessionId: 'main-1', sideTaskStatus: 'active' }),
        fallbackTitle: 'Side task',
        appendQuote: () => true,
        ...overrides,
      })
    expect(reject('   \n  ', 'side-x')).toBe(false)
    expect(reject('quote', 'pending-side-1')).toBe(false)
    expect(reject('quote', 'side-x', { currentSessionId: null })).toBe(false)
    expect(reject('quote', 'side-x', { isArchived: () => true })).toBe(false)
    expect(reject('quote', 'side-x', { findSideTask: () => ({ id: 'side-x', parentSessionId: 'other-main', sideTaskStatus: 'active' }) })).toBe(false)
    expect(reject('quote', 'side-x', { findSideTask: () => null })).toBe(false)
  })
})

describe('side task composer drop zone', () => {
  test('highlights and intercepts drops inside #input-wrapper while preserving drag-to-split outside', () => {
    const h = createDropZoneHarness({ tab: { kind: 'side-task', key: 'side-7', title: 'Side 7' } })

    const overComposer = h.emit('dragover', h.child)
    expect(overComposer.defaultPrevented).toBe(true)
    expect(overComposer.propagationStopped).toBe(true)
    expect(overComposer.dataTransfer.dropEffect).toBe('copy')
    expect(h.classList.contains(SIDE_TASK_DROP_TARGET_CLASS)).toBe(true)
    expect(h.attrs.get(SIDE_TASK_DROP_HINT_ATTR)).toBe('Drop to reference this side task')

    // Moving to a child node inside the composer keeps the highlight steady.
    h.emit('dragleave', h.composer, { relatedTarget: h.child })
    expect(h.classList.contains(SIDE_TASK_DROP_TARGET_CLASS)).toBe(true)

    // Dragging out onto the transcript area clears the highlight and leaves split handling alone.
    const overOutside = h.emit('dragover', h.outside)
    expect(overOutside.defaultPrevented).toBe(false)
    expect(overOutside.propagationStopped).toBe(false)
    expect(h.classList.contains(SIDE_TASK_DROP_TARGET_CLASS)).toBe(false)
    expect(h.attrs.has(SIDE_TASK_DROP_HINT_ATTR)).toBe(false)

    // Dropping on the composer inserts the reference and finishes the drag without splitting.
    h.emit('dragover', h.composer)
    const dropped = h.emit('drop', h.child)
    expect(dropped.defaultPrevented).toBe(true)
    expect(dropped.propagationStopped).toBe(true)
    expect(h.classList.contains(SIDE_TASK_DROP_TARGET_CLASS)).toBe(false)
    expect(h.getFinished()).toBe(1)
    expect(h.dropped).toEqual([{ kind: 'side-task', key: 'side-7', title: 'Side 7' }])

    h.dispose()
  })

  test('ignores non-side-task tabs, hidden composers, left-covered main panes, and rejected tabs', () => {
    const browser = createDropZoneHarness({ tab: { kind: 'browser', key: 'tab-1' } })
    expect(browser.emit('dragover', browser.composer).defaultPrevented).toBe(false)
    expect(browser.emit('drop', browser.composer).defaultPrevented).toBe(false)
    expect(browser.dropped).toEqual([])
    browser.dispose()

    const leftCovered = createDropZoneHarness({ tab: { kind: 'side-task', key: 'side-2' }, leftSideSession: 'side-left' })
    expect(leftCovered.emit('dragover', leftCovered.composer).defaultPrevented).toBe(false)
    expect(leftCovered.emit('drop', leftCovered.composer).defaultPrevented).toBe(false)
    expect(leftCovered.dropped).toEqual([])
    leftCovered.dispose()

    const rejected = createDropZoneHarness({ tab: { kind: 'side-task', key: 'side-3' }, canDropTab: () => false })
    expect(rejected.emit('dragover', rejected.composer).defaultPrevented).toBe(false)
    expect(rejected.emit('drop', rejected.composer).defaultPrevented).toBe(false)
    expect(rejected.dropped).toEqual([])
    rejected.dispose()
  })
})

describe('side task cross-reference wiring', () => {
  test('selection toolbar keeps self-quote first and adds main-chat action only on side surface', () => {
    const quoteTsx = read('../transcript/quote-selection.tsx')
    expect(quoteTsx).toContain('onClick={commitAddToChat}')
    expect(quoteTsx).toContain('onClick={handleAskInSideTask}')
    expect(quoteTsx).toContain('onClick={handleAddToMainChat}')
    expect(quoteTsx).toContain('klausSideQuoteAddToMain')
    expect(quoteTsx).toContain("t('quote_add_to_main_chat')")
  })

  test('panel tabs advertise copyMove for side tasks and preserve split drag outside #input-wrapper', () => {
    const panelTabs = read('./panel-tabs.tsx')
    expect(panelTabs).toContain("view.kind === 'side-task' ? 'copyMove' : 'move'")
    expect(panelTabs).toContain("event.dataTransfer.effectAllowed = 'copyMove'")
    expect(panelTabs).toContain('attachSideTaskComposerDropZone(')
    expect(panelTabs).toContain("if (isMainComposerElement(event.target, document.getElementById('input-wrapper'))) return")
  })

  test('main composer hooks append at draft end without auto-sending', () => {
    const chatTs = read('../chat.ts')
    expect(chatTs).toContain('insertSideTaskReference(')
    expect(chatTs).toContain('appendSideTaskSelection(')
    expect(chatTs).toContain('window.klausSideQuoteAddToMain =')
    expect(chatTs).toContain('inputEl.setSelectionRange(end, end)')
    expect(chatTs).toContain('addChatSelectionToComposer(quoted, { source, expandMaximized: false })')
  })

  test('english and chinese dictionaries include cross-reference labels', () => {
    const entry = read('../../i18n/messages.ts')
    expect(entry).toContain('...sideTaskCrossReferenceEn')
    expect(entry).toContain('...sideTaskCrossReferenceZh')
    const messages = read('../../i18n/side-task-cross-reference-messages.ts')
    for (const key of [
      'quote_add_to_main_chat',
      'side_task_drop_to_reference',
      'side_task_quote_main_unavailable',
      'side_task_reference_unavailable',
    ]) {
      expect(messages.split(`${key}:`).length - 1).toBe(2)
    }
  })
})
