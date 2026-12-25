import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { Window } from 'happy-dom'
import { TRANSCRIPT_READING_MESSAGES } from '../../i18n/transcript-reading-messages'

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const MESSAGES_TS = readFileSync(resolve(DESKTOP_ROOT, 'frontend/src/i18n/messages.ts'), 'utf8')

let CompactionSummaryView: typeof import('./compaction-summary-panel').CompactionSummaryView
let registerCompactionSummary: typeof import('./compaction-summary-panel').registerCompactionSummary
let resetCompactionSummaryPanelForTests: typeof import('./compaction-summary-panel').resetCompactionSummaryPanelForTests
let resolveCompactionSummaryFromHistory: typeof import('./compaction-summary-panel').resolveCompactionSummaryFromHistory
let chatStreamStore: typeof import('../stream-store').chatStreamStore
let getSessionStream: typeof import('../stream-store').getSessionStream
let ingestChatEvent: typeof import('../stream-store').ingestChatEvent
let CompactionEvent: typeof import('../transcript/TranscriptView').CompactionEvent
let StaticTranscriptView: typeof import('../transcript/TranscriptView').StaticTranscriptView
let TranscriptView: typeof import('../transcript/TranscriptView').TranscriptView

let savedWindow: any
let savedDocument: any

beforeAll(async () => {
  savedWindow = (globalThis as any).window
  savedDocument = (globalThis as any).document
  if (!savedWindow) {
    ;(globalThis as any).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      currentLang: 'zh',
    }
  }
  const panelMod = await import('./compaction-summary-panel')
  const streamMod = await import('../stream-store')
  const transcriptMod = await import('../transcript/TranscriptView')
  CompactionSummaryView = panelMod.CompactionSummaryView
  registerCompactionSummary = panelMod.registerCompactionSummary
  resetCompactionSummaryPanelForTests = panelMod.resetCompactionSummaryPanelForTests
  resolveCompactionSummaryFromHistory = panelMod.resolveCompactionSummaryFromHistory
  chatStreamStore = streamMod.chatStreamStore
  getSessionStream = streamMod.getSessionStream
  ingestChatEvent = streamMod.ingestChatEvent
  CompactionEvent = transcriptMod.CompactionEvent
  StaticTranscriptView = transcriptMod.StaticTranscriptView
  TranscriptView = transcriptMod.TranscriptView
})

afterAll(() => {
  if (savedWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = savedWindow
  if (savedDocument === undefined) delete (globalThis as any).document
  else (globalThis as any).document = savedDocument
})

describe('transcript-reading i18n isolation', () => {
  test('keeps new bilingual strings outside messages.ts with full en/zh parity', () => {
    for (const [key, [en, zh]] of Object.entries(TRANSCRIPT_READING_MESSAGES)) {
      expect(en.trim().length).toBeGreaterThan(0)
      expect(zh.trim().length).toBeGreaterThan(0)
      expect(MESSAGES_TS).not.toContain(`${key}:`)
    }
  })
})

describe('CompactionSummaryView', () => {
  let prevLang: any

  beforeEach(() => {
    prevLang = (globalThis as any).window.currentLang
    ;(globalThis as any).window.currentLang = 'zh'
  })

  afterEach(() => {
    resetCompactionSummaryPanelForTests()
    ;(globalThis as any).window.currentLang = prevLang
  })

  test('renders read-only full markdown summary with badges and copy action', () => {
    const markdown = [
      '# 会话上下文摘要',
      '',
      '- 已完成前端滚动容器核查',
      '- 关键函数：`shouldShowScrollToTop()`',
      '',
      '```ts',
      'export const threshold = 480',
      '```',
    ].join('\n')

    const html = renderToStaticMarkup(
      <CompactionSummaryView
        doc={{
          key: 'cb-1',
          sessionId: 'sess-1',
          summaryId: 'cb-1',
          trigger: 'auto',
          summaryText: markdown,
        }}
      />,
    )

    expect(html).toContain('data-compaction-summary-readonly="true"')
    expect(html).toContain('data-compaction-summary-state="ready"')
    expect(html).toContain('只读')
    expect(html).toContain('自动压缩')
    expect(html).toContain('复制')
    expect(html).toContain('会话上下文摘要')
    expect(html).toContain('shouldShowScrollToTop()')
    expect(html).not.toContain('contenteditable="true"')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('title=')
    expect(html).not.toContain('data-klaus-tip')
  })

  test('renders English labels when language is switched to en', () => {
    ;(globalThis as any).window.currentLang = 'en'
    const html = renderToStaticMarkup(
      <CompactionSummaryView
        doc={{
          key: 'cb-en',
          sessionId: 'sess-en',
          trigger: 'manual',
          summaryText: '## Checkpoint\n\nAll tests passed.',
        }}
      />,
    )
    expect(html).toContain('Context compaction summary')
    expect(html).toContain('Read-only')
    expect(html).toContain('Manual compaction')
    expect(html).toContain('Copy')
  })

  test('degrades cleanly for legacy compaction records without saved summary text', () => {
    const html = renderToStaticMarkup(
      <CompactionSummaryView
        doc={{
          key: 'cb-legacy',
          sessionId: 'sess-legacy',
          trigger: 'auto',
          summaryText: null,
        }}
      />,
    )
    expect(html).toContain('data-compaction-summary-state="unavailable"')
    expect(html).toContain('data-compaction-empty="true"')
    expect(html).toContain('暂无压缩摘要正文')
    expect(html).toContain('disabled=""')
    expect(html).not.toContain('data-compaction-markdown="true"')
  })

  test('renders non-blocking loading state while live auto-compaction summary hydrates', () => {
    const html = renderToStaticMarkup(
      <CompactionSummaryView
        doc={{
          key: 'cb-live',
          sessionId: 'sess-live',
          trigger: 'auto',
          summaryText: null,
          isLive: true,
        }}
        loading
      />,
    )
    expect(html).toContain('data-compaction-summary-state="loading"')
    expect(html).toContain('role="status"')
    expect(html).toContain('正在读取压缩摘要')
  })
})

describe('compaction transcript triggers and stream hydration', () => {
  let prevLang: any

  beforeEach(() => {
    prevLang = (globalThis as any).window.currentLang
    ;(globalThis as any).window.currentLang = 'zh'
  })

  afterEach(() => {
    resetCompactionSummaryPanelForTests()
    ;(globalThis as any).window.currentLang = prevLang
  })

  test('stream store retains summaryText and summaryUuid on live compact_boundary events', () => {
    const sessionId = 'compaction-live-summary-test'
    ingestChatEvent({ type: 'compaction_start', sessionId, trigger: 'manual' })
    ingestChatEvent({
      type: 'compact_boundary',
      sessionId,
      trigger: 'manual',
      summaryText: '## Live Checkpoint\n\nSummary body from manual compact.',
      summaryUuid: 'sum-uuid-99',
    })
    const stream = getSessionStream(sessionId)
    const unit = stream.liveUnits.find(u => u.type === 'live-compaction')
    expect(unit).toBeDefined()
    if (unit?.type === 'live-compaction') {
      expect(unit.state).toBe('completed')
      expect(unit.summaryText).toBe('## Live Checkpoint\n\nSummary body from manual compact.')
      expect(unit.summaryUuid).toBe('sum-uuid-99')
    }
  })

  test('resolves historical compactionSummary from session stream without leaking body into transcript markup', () => {
    const sessionId = 'compaction-history-summary-test'
    const secretSummary = '## Archived Checkpoint\n\nUnique summary body only for sidebar panel.'
    const sessionEntry = {
      ...getSessionStream(sessionId),
      history: [
        { uuid: 'u1', role: 'user', text: 'First question' },
        {
          uuid: 'cb-hist-1',
          role: 'user',
          kind: 'compaction',
          text: '',
          compactionTrigger: 'auto',
          compactionSummary: secretSummary,
        },
        { uuid: 'u2', role: 'user', text: 'Follow-up after compaction' },
      ],
    }
    const initial = chatStreamStore.getInitialState()
    const previousInitialSessions = initial.sessions
    const previousStateSessions = chatStreamStore.getState().sessions
    initial.sessions = { ...previousInitialSessions, [sessionId]: sessionEntry }
    chatStreamStore.setState({ sessions: { ...previousStateSessions, [sessionId]: sessionEntry } })

    const prevDoc = (globalThis as any).document
    ;(globalThis as any).document = { getElementById: () => null }
    let transcriptHtml = ''
    try {
      const resolved = resolveCompactionSummaryFromHistory(sessionId, 'cb-hist-1')
      expect(resolved).toBe(secretSummary)

      const registered = registerCompactionSummary({
        key: 'cb-hist-1',
        sessionId,
        summaryId: 'cb-hist-1',
        trigger: 'auto',
        summaryText: null,
      })
      expect(registered.summaryText).toBe(secretSummary)

      transcriptHtml = renderToStaticMarkup(
        <TranscriptView sessionId={sessionId} container={{} as HTMLElement} />,
      )
    } finally {
      initial.sessions = previousInitialSessions
      chatStreamStore.setState({ sessions: previousStateSessions })
      if (prevDoc === undefined) delete (globalThis as any).document
      else (globalThis as any).document = prevDoc
    }
    expect(transcriptHtml).toContain('data-compaction-summary-trigger="true"')
    expect(transcriptHtml).toContain('data-has-summary="true"')
    const triggerMatch = transcriptHtml.match(/<button[^>]*data-compaction-summary-trigger="true"[^>]*>[\s\S]*?<\/button>/)
    expect(triggerMatch).not.toBeNull()
    const triggerHtml = triggerMatch![0]
    expect(triggerHtml.replace(/<[^>]+>/g, '')).toBe('上下文已自动压缩')
    expect(triggerHtml).not.toContain('title=')
    expect(triggerHtml).not.toContain('data-klaus-tip')
    const visibleText = transcriptHtml.replace(/<[^>]+>/g, '')
    expect(visibleText).toContain('上下文已自动压缩')
    expect(visibleText).not.toContain('查看摘要')
    expect(transcriptHtml).not.toContain('Unique summary body only for sidebar panel.')
  })

  test('renders compaction row without summary as static non-clickable element', () => {
    const sessionId = 'compaction-history-no-summary-test'
    const sessionEntry = {
      ...getSessionStream(sessionId),
      history: [
        { uuid: 'u1', role: 'user', text: 'Earlier message' },
        {
          uuid: 'cb-legacy-1',
          role: 'user',
          kind: 'compaction',
          text: '',
          compactionTrigger: 'auto',
        },
        { uuid: 'u2', role: 'user', text: 'Later message' },
      ],
    }
    const initial = chatStreamStore.getInitialState()
    const previousInitialSessions = initial.sessions
    const previousStateSessions = chatStreamStore.getState().sessions
    initial.sessions = { ...previousInitialSessions, [sessionId]: sessionEntry }
    chatStreamStore.setState({ sessions: { ...previousStateSessions, [sessionId]: sessionEntry } })

    const prevDoc = (globalThis as any).document
    ;(globalThis as any).document = { getElementById: () => null }
    let transcriptHtml = ''
    try {
      transcriptHtml = renderToStaticMarkup(
        <TranscriptView sessionId={sessionId} container={{} as HTMLElement} />,
      )
    } finally {
      initial.sessions = previousInitialSessions
      chatStreamStore.setState({ sessions: previousStateSessions })
      if (prevDoc === undefined) delete (globalThis as any).document
      else (globalThis as any).document = prevDoc
    }
    expect(transcriptHtml).toContain('上下文已自动压缩')
    expect(transcriptHtml).toContain('data-has-summary="false"')
    expect(transcriptHtml).not.toContain('data-compaction-summary-trigger="true"')
    expect(transcriptHtml.replace(/<[^>]+>/g, '')).not.toContain('查看摘要')

    const directNoSummary = renderToStaticMarkup(
      <CompactionEvent loading={false} trigger="manual" hasSummary={false} onOpenSummary={() => {}} />,
    )
    expect(directNoSummary).toContain('上下文已压缩完成')
    expect(directNoSummary).not.toContain('<button')
    expect(directNoSummary).not.toContain('data-compaction-summary-trigger')
  })

  test('read-only StaticTranscriptView keeps compaction boundary static even when summary exists', () => {
    const html = renderToStaticMarkup(
      <StaticTranscriptView
        container={{} as HTMLElement}
        running={false}
        sessionId="readonly-compact-test"
        msgs={[
          { uuid: 'u1', role: 'user', text: 'Before' },
          {
            uuid: 'cb-ro-1',
            role: 'user',
            kind: 'compaction',
            text: '',
            compactionTrigger: 'auto',
            compactionSummary: '## Saved Summary\n\nBody text.',
          },
          { uuid: 'u2', role: 'user', text: 'After' },
        ]}
      />,
    )
    expect(html).toContain('上下文已自动压缩')
    expect(html).not.toContain('data-compaction-summary-trigger="true"')
    expect(html.replace(/<[^>]+>/g, '')).not.toContain('查看摘要')
  })

  test('live compaction boundary respects summary availability for auto, manual, and empty cases', () => {
    const manualSession = 'compaction-live-manual-empty-test'
    ingestChatEvent({ type: 'compaction_start', sessionId: manualSession, trigger: 'manual' })
    ingestChatEvent({
      type: 'compact_boundary',
      sessionId: manualSession,
      trigger: 'manual',
      summaryText: '',
    })
    const emptyUnit = getSessionStream(manualSession).liveUnits.find(u => u.type === 'live-compaction')
    expect(emptyUnit?.type === 'live-compaction' ? emptyUnit.summaryText : 'missing').toBeNull()

    const autoSession = 'compaction-live-auto-hydrate-test'
    ingestChatEvent({ type: 'compaction_start', sessionId: autoSession, trigger: 'auto' })
    ingestChatEvent({
      type: 'compact_boundary',
      sessionId: autoSession,
      trigger: 'auto',
    })
    const autoUnit = getSessionStream(autoSession).liveUnits.find(u => u.type === 'live-compaction')
    expect(autoUnit?.type === 'live-compaction' ? autoUnit.summaryText : 'defined').toBeUndefined()
  })

  test('clicking or keyboard-activating the compaction label itself opens the summary panel without a separate action pill', async () => {
    const domWindow = new Window({ url: 'http://localhost/' })
    const host = globalThis as Record<string, unknown>
    const keys = [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'Node',
      'Event',
      'MouseEvent',
      'KeyboardEvent',
      'CustomEvent',
      'MutationObserver',
      'ResizeObserver',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'getComputedStyle',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const
    const saved = new Map<string, PropertyDescriptor | undefined>()
    for (const key of keys) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))

    host.window = domWindow
    host.document = domWindow.document
    ;(domWindow.document as any).fonts = { ready: Promise.resolve() }
    host.navigator = domWindow.navigator
    host.HTMLElement = domWindow.HTMLElement
    host.Node = domWindow.Node
    host.Event = domWindow.Event
    host.MouseEvent = domWindow.MouseEvent
    host.KeyboardEvent = domWindow.KeyboardEvent
    host.CustomEvent = domWindow.CustomEvent
    host.MutationObserver = domWindow.MutationObserver
    host.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
    host.requestAnimationFrame = (cb: (ts: number) => void) => setTimeout(() => cb(Date.now()), 0)
    host.cancelAnimationFrame = (id: number) => clearTimeout(id)
    host.getComputedStyle = domWindow.getComputedStyle.bind(domWindow)
    host.IS_REACT_ACT_ENVIRONMENT = true
    ;(domWindow as any).currentLang = 'zh'

    const openedRequests: any[] = []
    ;(domWindow as any).KlausPanelTabs = {
      openCompactionSummary: (req: any) => {
        openedRequests.push(req)
      },
    }

    const sessionId = 'compaction-click-trigger-test'
    const sessionEntry = {
      ...getSessionStream(sessionId),
      history: [
        { uuid: 'u1', role: 'user', text: 'First prompt' },
        {
          uuid: 'cb-auto-1',
          role: 'user',
          kind: 'compaction',
          text: '',
          compactionTrigger: 'auto',
          compactionSummary: '## Auto Checkpoint\n\nAuto summary body.',
        },
        {
          uuid: 'cb-manual-1',
          role: 'user',
          kind: 'compaction',
          text: '',
          compactionTrigger: 'manual',
          compactionSummary: '## Manual Checkpoint\n\nManual summary body.',
        },
        {
          uuid: 'cb-empty-1',
          role: 'user',
          kind: 'compaction',
          text: '',
          compactionTrigger: 'auto',
        },
        { uuid: 'u2', role: 'user', text: 'Next prompt' },
      ],
    }
    const initial = chatStreamStore.getInitialState()
    const previousInitialSessions = initial.sessions
    const previousStateSessions = chatStreamStore.getState().sessions
    initial.sessions = { ...previousInitialSessions, [sessionId]: sessionEntry }
    chatStreamStore.setState({ sessions: { ...previousStateSessions, [sessionId]: sessionEntry } })

    const container = domWindow.document.createElement('div')
    domWindow.document.body.appendChild(container)
    let root: Root | null = null
    try {
      await act(async () => {
        root = createRoot(container as unknown as HTMLElement)
        root.render(<TranscriptView sessionId={sessionId} container={container as unknown as HTMLElement} />)
      })

      const triggers = Array.from(container.querySelectorAll('button[data-compaction-summary-trigger="true"]')) as unknown as HTMLButtonElement[]
      expect(triggers).toHaveLength(2)
      expect(triggers[0].tagName).toBe('BUTTON')
      expect(triggers[0].type).toBe('button')
      expect(triggers[0].textContent?.trim()).toBe('上下文已自动压缩')
      expect(triggers[1].textContent?.trim()).toBe('上下文已压缩完成')
      expect(container.textContent).not.toContain('查看摘要')
      expect(triggers[0].getAttribute('title')).toBeNull()
      expect(triggers[0].getAttribute('data-klaus-tip')).toBeNull()

      const staticNoSummary = container.querySelector('div[data-has-summary="false"]')
      expect(staticNoSummary).not.toBeNull()
      expect(staticNoSummary?.textContent?.trim()).toBe('上下文已自动压缩')

      await act(async () => {
        triggers[0].click()
        triggers[1].click()
      })
      expect(openedRequests).toHaveLength(2)
      expect(openedRequests[0]).toMatchObject({
        sessionId,
        key: 'cb-auto-1',
        summaryId: 'cb-auto-1',
        trigger: 'auto',
        summaryText: '## Auto Checkpoint\n\nAuto summary body.',
        isLive: false,
      })
      expect(openedRequests[1]).toMatchObject({
        sessionId,
        key: 'cb-manual-1',
        summaryId: 'cb-manual-1',
        trigger: 'manual',
        summaryText: '## Manual Checkpoint\n\nManual summary body.',
        isLive: false,
      })
    } finally {
      await act(async () => {
        root?.unmount()
      })
      container.remove()
      await domWindow.happyDOM.close()
      initial.sessions = previousInitialSessions
      chatStreamStore.setState({ sessions: previousStateSessions })
      for (const [key, desc] of saved) {
        if (desc === undefined) delete host[key]
        else Object.defineProperty(globalThis, key, desc)
      }
    }
  })

  test('preserves restored-files disclosure alongside compaction label summary trigger without a view-summary pill', () => {
    const html = renderToStaticMarkup(
      <CompactionEvent
        loading={false}
        trigger="auto"
        restoredText="<file path='/tmp/demo.ts'>export const x = 1</file>"
        hasSummary
        onOpenSummary={() => {}}
      />,
    )
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('data-compaction-summary-trigger="true"')
    expect(html).toContain('压缩后重新读取的文件')
    expect(html.replace(/<[^>]+>/g, '')).not.toContain('查看摘要')
  })
})
