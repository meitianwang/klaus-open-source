import { describe, expect, test } from 'bun:test'
import {
  composerDocumentSchema,
  composerTokenNode,
  restoreComposerDocument,
  snapshotComposerDocument,
  type ComposerDocumentSnapshot,
} from './document-model'
import { extractPolishPayload, polishErrorMessageKey, reconstructPolishedDocument } from './draft-polish-core'
import { draftPolishText } from './draft-polish-copy'
import { mountDraftPolish, type DraftPolishResponse } from './draft-polish'
import type { ComposerTextControl } from './contenteditable-control'

function makeDocSnapshot(nodes: Array<
  | { type: 'text'; text: string }
  | { type: 'token'; value: string; label: string; data?: unknown }
  | { type: 'code_block'; params?: string; text: string }
  | { type: 'hard_break' }
>): ComposerDocumentSnapshot {
  const blocks = []
  let inline: ReturnType<typeof composerDocumentSchema.text>[] = []
  const flushParagraph = () => {
    if (inline.length) {
      blocks.push(composerDocumentSchema.nodes.paragraph.create(null, inline))
      inline = []
    }
  }
  for (const item of nodes) {
    if (item.type === 'code_block') {
      flushParagraph()
      blocks.push(composerDocumentSchema.nodes.code_block.create(item.params ? { params: item.params } : null, composerDocumentSchema.text(item.text)))
    } else if (item.type === 'hard_break') {
      inline.push(composerDocumentSchema.nodes.hard_break.create())
    } else if (item.type === 'token') {
      inline.push(composerTokenNode({ value: item.value, label: item.label, data: item.data ?? null }))
    } else {
      inline.push(composerDocumentSchema.text(item.text))
    }
  }
  flushParagraph()
  return snapshotComposerDocument(composerDocumentSchema.nodes.doc.create(null, blocks.length ? blocks : [composerDocumentSchema.nodes.paragraph.create()]))
}

function makeFakeElement(tag: string, ownerDocument: FakeDocument): FakeElement {
  return new FakeElement(tag, ownerDocument)
}

class FakeClassList {
  private set = new Set<string>()
  add(...names: string[]) { names.forEach(n => this.set.add(n)) }
  remove(...names: string[]) { names.forEach(n => this.set.delete(n)) }
  contains(name: string) { return this.set.has(name) }
}

class FakeEventTarget {
  private listeners = new Map<string, Set<(...args: any[]) => void>>()
  addEventListener(type: string, listener: (...args: any[]) => void) {
    const bucket = this.listeners.get(type) ?? new Set()
    bucket.add(listener)
    this.listeners.set(type, bucket)
  }
  removeEventListener(type: string, listener: (...args: any[]) => void) {
    this.listeners.get(type)?.delete(listener)
  }
  dispatchEvent(event: { type: string; preventDefault?: () => void }) {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event)
  }
}

class FakeElement extends FakeEventTarget {
  id = ''
  type = ''
  className = ''
  classList = new FakeClassList()
  hidden = false
  textContent = ''
  innerHTML = ''
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  children: FakeElement[] = []
  parentElement: FakeElement | null = null
  focused = false
  constructor(public tagName: string, public ownerDocument: FakeDocument) { super() }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.parentElement = this
      this.children.push(node)
    }
  }
  appendChild(node: FakeElement) { this.append(node); return node }
  remove() {
    if (!this.parentElement) return
    this.parentElement.children = this.parentElement.children.filter(c => c !== this)
    this.parentElement = null
  }
  querySelector<T = FakeElement>(selector: string): T | null {
    const attrMatch = selector.match(/^\[([a-z0-9-]+)\]$/i)
    for (const child of this.children) {
      if (attrMatch) {
        const camel = attrMatch[1].replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
        if (camel in child.dataset) return child as unknown as T
      }
      if (selector.startsWith('#') && child.id === selector.slice(1)) return child as unknown as T
      const nested = child.querySelector<T>(selector)
      if (nested) return nested
    }
    return null
  }
  focus() { this.focused = true }
}

class FakeDocument {
  defaultView = new FakeEventTarget()
  createElement(tag: string) { return makeFakeElement(tag, this) }
}

function createMockControl(initial: ComposerDocumentSnapshot) {
  let snapshot = initial
  let revision = 1
  let historyGeneration = 1
  const undoStack: ComposerDocumentSnapshot[] = []
  const control: ComposerTextControl = {
    readTokens: () => [],
    refreshTokens: () => {},
    snapshotDocument: () => JSON.parse(JSON.stringify(snapshot)),
    restoreDocument: next => {
      snapshot = JSON.parse(JSON.stringify(next))
      revision += 1
      historyGeneration += 1
      undoStack.length = 0
      return true
    },
    applyDocumentSnapshot: next => {
      undoStack.push(JSON.parse(JSON.stringify(snapshot)))
      snapshot = JSON.parse(JSON.stringify(next))
      revision += 1
      return true
    },
    restoreText: () => {},
    serializeSubmission: () => ({ text: '', tokens: [] }),
    get revision() { return revision },
    get historyGeneration() { return historyGeneration },
    get composing() { return false },
    queryAtCaret: () => null,
    dismissQuery: () => {},
    continueQuery: () => {},
    replaceRange: () => {},
    resetHistory: () => { historyGeneration += 1; undoStack.length = 0 },
  }
  return {
    control,
    getSnapshot: () => snapshot,
    simulateUserEdit: (next: ComposerDocumentSnapshot, input: FakeElement) => {
      snapshot = next
      revision += 1
      input.dispatchEvent({ type: 'input' })
    },
    simulateSendClear: () => {
      snapshot = makeDocSnapshot([])
      revision += 1
      historyGeneration += 1
      undoStack.length = 0
    },
    simulateNativeUndo: () => {
      const prev = undoStack.pop()
      if (!prev) return false
      snapshot = prev
      revision += 1
      return true
    },
  }
}

describe('draft-polish-core', () => {
  test('extracts and restores reference pills, inline quotes, and code blocks losslessly', () => {
    const fileData = { kind: 'file', name: 'app.ts', path: '/repo/src/app.ts', rel: 'src/app.ts' }
    const quoteData = { kind: 'selected-text', quoteId: 'q-1', previewText: 'old error handler' }
    const original = makeDocSnapshot([
      { type: 'text', text: 'uh please check ' },
      { type: 'token', value: '@file:src/app.ts', label: 'app.ts', data: fileData },
      { type: 'text', text: ' and ' },
      { type: 'token', value: '[quote]', label: 'old error handler', data: quoteData },
      { type: 'code_block', params: 'ts', text: 'const x = 1\n\nconst y = 2' },
    ])

    const payload = extractPolishPayload(original)
    expect(payload.hasProse).toBe(true)
    expect(payload.tokens.length).toBe(2)
    expect(payload.text).toContain('[[KLS_REF_0]]')
    expect(payload.text).toContain('[[KLS_REF_1]]')
    expect(payload.text).toContain('```ts\nconst x = 1\n\nconst y = 2\n```')

    const modelOutput = 'Please inspect [[KLS_REF_0]] and [[KLS_REF_1]].\n\n```ts\nconst x = 1\n\nconst y = 2\n```'
    const reconstructed = reconstructPolishedDocument(payload, modelOutput)
    expect(reconstructed.ok).toBe(true)
    if (!reconstructed.ok) return

    const doc = restoreComposerDocument(reconstructed.snapshot)
    expect(doc).not.toBeNull()
    const tokens: Array<{ value: string; data: unknown }> = []
    const codeBlocks: string[] = []
    doc!.descendants(node => {
      if (node.type.name === 'composer_token') tokens.push({ value: node.attrs.value, data: node.attrs.data })
      if (node.type.name === 'code_block') codeBlocks.push(node.textContent)
    })
    expect(tokens).toEqual([
      { value: '@file:src/app.ts', data: fileData },
      { value: '[quote]', data: quoteData },
    ])
    expect(codeBlocks).toEqual(['const x = 1\n\nconst y = 2'])
  })

  test('detects empty and token-only drafts as having no prose', () => {
    expect(extractPolishPayload(makeDocSnapshot([{ type: 'text', text: '   \n  ' }])).hasProse).toBe(false)
    expect(extractPolishPayload(makeDocSnapshot([
      { type: 'token', value: '@file:a.ts', label: 'a.ts', data: { kind: 'file' } },
      { type: 'text', text: '   ' },
    ])).hasProse).toBe(false)
  })

  test('rejects missing, duplicated, or invented placeholders without mutating draft', () => {
    const original = makeDocSnapshot([
      { type: 'text', text: 'fix ' },
      { type: 'token', value: '@file:a.ts', label: 'a.ts', data: { kind: 'file' } },
    ])
    const payload = extractPolishPayload(original)
    expect(reconstructPolishedDocument(payload, 'Fix the file.')).toEqual({ ok: false, errorCode: 'tokens_changed' })
    expect(reconstructPolishedDocument(payload, 'Fix [[KLS_REF_0]] and [[KLS_REF_0]].')).toEqual({ ok: false, errorCode: 'tokens_changed' })
    expect(reconstructPolishedDocument(payload, 'Fix [[KLS_REF_0]] and [[KLS_REF_9]].')).toEqual({ ok: false, errorCode: 'tokens_changed' })
  })

  test('reports no_change when the model returns identical text', () => {
    const original = makeDocSnapshot([{ type: 'text', text: 'Fix the failing build.' }])
    const payload = extractPolishPayload(original)
    expect(reconstructPolishedDocument(payload, 'Fix the failing build.')).toEqual({ ok: false, errorCode: 'no_change' })
  })

  test('unwraps accidental outer prose markdown fences while keeping inline reference pills intact', () => {
    const fileData = { kind: 'file', name: 'main.ts', path: '/repo/main.ts' }
    const original = makeDocSnapshot([
      { type: 'text', text: 'uh inspect ' },
      { type: 'token', value: '@file:main.ts', label: 'main.ts', data: fileData },
    ])
    const payload = extractPolishPayload(original)
    const wrapped = '```markdown\nPlease inspect [[KLS_REF_0]].\n```'
    const reconstructed = reconstructPolishedDocument(payload, wrapped)
    expect(reconstructed.ok).toBe(true)
    if (!reconstructed.ok) return
    const doc = restoreComposerDocument(reconstructed.snapshot)!
    let tokenCount = 0
    let codeBlockCount = 0
    doc.descendants(node => {
      if (node.type.name === 'composer_token') tokenCount += 1
      if (node.type.name === 'code_block') codeBlockCount += 1
    })
    expect(tokenCount).toBe(1)
    expect(codeBlockCount).toBe(0)
  })

  test('rejects outputs that trap an inline reference placeholder inside a fenced code block', () => {
    const original = makeDocSnapshot([
      { type: 'text', text: 'fix ' },
      { type: 'token', value: '@file:a.ts', label: 'a.ts', data: { kind: 'file' } },
      { type: 'code_block', params: 'ts', text: 'const a = 1' },
    ])
    const payload = extractPolishPayload(original)
    const corrupted = 'Fix the file:\n\n```ts\n// [[KLS_REF_0]]\nconst a = 1\n```'
    expect(reconstructPolishedDocument(payload, corrupted)).toEqual({ ok: false, errorCode: 'tokens_changed' })
  })

  test('maps auth/quota and rate-limit error codes to dedicated bilingual user copy', () => {
    expect(polishErrorMessageKey('model_auth_failed')).toBe('draft_polish_model_auth_failed')
    expect(polishErrorMessageKey('rate_limited')).toBe('draft_polish_rate_limited')
    expect(draftPolishText('draft_polish_model_auth_failed', 'zh')).toContain('登录已失效或额度不足')
    expect(draftPolishText('draft_polish_model_auth_failed', 'en')).toContain('sign-in expired or its quota is exhausted')
    expect(draftPolishText('draft_polish_rate_limited', 'zh')).toContain('请求过于频繁或服务繁忙')
    expect(draftPolishText('draft_polish_rate_limited', 'en')).toContain('rate-limited or busy')
  })
})

describe('mountDraftPolish controller', () => {
  function setup(initial: ComposerDocumentSnapshot, polishImpl: (req: any) => Promise<DraftPolishResponse>) {
    const doc = new FakeDocument()
    const button = makeFakeElement('button', doc) as unknown as HTMLButtonElement
    const input = makeFakeElement('div', doc) as unknown as HTMLElement
    const statusStack = makeFakeElement('div', doc) as unknown as HTMLElement
    const mock = createMockControl(initial)
    let sessionId: string | null = 'sess-a'
    const cancelled: Array<string | undefined> = []
    const notices: Array<{ message: string; tone: string }> = []
    let afterApplyCount = 0

    const controller = mountDraftPolish({
      button,
      input,
      statusStack,
      control: () => mock.control,
      sessionId: () => sessionId,
      attachments: () => [],
      polish: polishImpl,
      cancel: async opId => { cancelled.push(opId) },
      afterApply: () => { afterApplyCount += 1 },
      notify: (message, tone) => { notices.push({ message, tone }) },
      text: key => key,
    })

    return {
      doc,
      button,
      input: input as unknown as FakeElement,
      statusStack: statusStack as unknown as FakeElement,
      mock,
      controller,
      cancelled,
      notices,
      afterApplyCount: () => afterApplyCount,
      switchSession: (next: string | null) => {
        sessionId = next
        doc.defaultView.dispatchEvent({ type: 'klaus:session-change' })
      },
    }
  }

  test('polishes draft, shows undo bar, supports one-click restore and native undo', async () => {
    const original = makeDocSnapshot([
      { type: 'text', text: 'uh check ' },
      { type: 'token', value: '@file:main.ts', label: 'main.ts', data: { kind: 'file', path: '/main.ts' } },
    ])
    const s = setup(original, async () => ({ ok: true, text: 'Please check [[KLS_REF_0]].' }))

    await s.controller.trigger()
    expect(s.controller.state()).toEqual({ polishing: false, canUndo: true })
    expect(s.afterApplyCount()).toBe(1)
    const bar = s.statusStack.querySelector('#draft-polish-bar')
    expect(bar?.hidden).toBe(false)

    // One-click restore brings back exact original snapshot including token attrs.
    expect(s.controller.restore()).toBe(true)
    expect(s.mock.getSnapshot()).toEqual(original)
    expect(s.controller.state()).toEqual({ polishing: false, canUndo: false })
    expect(bar?.hidden).toBe(true)

    // Native undo step also recovers exact original snapshot.
    await s.controller.trigger()
    expect(s.mock.simulateNativeUndo()).toBe(true)
    expect(s.mock.getSnapshot()).toEqual(original)
  })

  test('empty draft shows gentle notice without sending a request', async () => {
    let called = false
    const s = setup(makeDocSnapshot([]), async () => { called = true; return { ok: true, text: 'x' } })
    await s.controller.trigger()
    expect(called).toBe(false)
    expect(s.notices).toEqual([{ message: 'draft_polish_empty', tone: 'info' }])
  })

  test('failure preserves the original draft untouched', async () => {
    const original = makeDocSnapshot([{ type: 'text', text: 'keep my words' }])
    const s = setup(original, async () => ({ ok: false, errorCode: 'timeout' }))
    await s.controller.trigger()
    expect(s.mock.getSnapshot()).toEqual(original)
    expect(s.notices).toEqual([{ message: 'draft_polish_timeout', tone: 'error' }])
    expect(s.controller.state().canUndo).toBe(false)
  })

  test('in-flight manual edit cancels request and prevents stale overwrite', async () => {
    let resolvePolish!: (value: DraftPolishResponse) => void
    const original = makeDocSnapshot([{ type: 'text', text: 'original draft' }])
    const edited = makeDocSnapshot([{ type: 'text', text: 'user kept typing' }])
    const s = setup(original, () => new Promise(resolve => { resolvePolish = resolve }))

    const pending = s.controller.trigger()
    expect(s.controller.state().polishing).toBe(true)
    s.mock.simulateUserEdit(edited, s.input)
    resolvePolish({ ok: true, text: 'Stale polished text.' })
    await pending

    expect(s.cancelled.length).toBe(1)
    expect(s.mock.getSnapshot()).toEqual(edited)
    expect(s.controller.state()).toEqual({ polishing: false, canUndo: false })
  })

  test('in-flight send or session switch prevents stale overwrite', async () => {
    let resolveSend!: (value: DraftPolishResponse) => void
    const s1 = setup(makeDocSnapshot([{ type: 'text', text: 'send me' }]), () => new Promise(resolve => { resolveSend = resolve }))
    const p1 = s1.controller.trigger()
    s1.mock.simulateSendClear()
    resolveSend({ ok: true, text: 'Should not reappear.' })
    await p1
    expect(s1.mock.getSnapshot()).toEqual(makeDocSnapshot([]))

    let resolveSwitch!: (value: DraftPolishResponse) => void
    const other = makeDocSnapshot([{ type: 'text', text: 'session b draft' }])
    const s2 = setup(makeDocSnapshot([{ type: 'text', text: 'session a draft' }]), () => new Promise(resolve => { resolveSwitch = resolve }))
    const p2 = s2.controller.trigger()
    s2.mock.simulateUserEdit(other, s2.input)
    s2.switchSession('sess-b')
    resolveSwitch({ ok: true, text: 'Session A polish.' })
    await p2
    expect(s2.mock.getSnapshot()).toEqual(other)
  })

  test('clicking trigger while polishing cancels in-flight request cleanly', async () => {
    let resolvePolish!: (value: DraftPolishResponse) => void
    const original = makeDocSnapshot([{ type: 'text', text: 'draft in progress' }])
    const s = setup(original, () => new Promise(resolve => { resolvePolish = resolve }))
    const pending = s.controller.trigger()
    expect(s.controller.state().polishing).toBe(true)
    await s.controller.trigger()
    expect(s.controller.state().polishing).toBe(false)
    expect(s.cancelled.length).toBe(1)
    resolvePolish({ ok: true, text: 'Late text.' })
    await pending
    expect(s.mock.getSnapshot()).toEqual(original)
  })
})
