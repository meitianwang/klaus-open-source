import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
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
    expect(transcriptHtml).toContain('查看摘要')
    expect(transcriptHtml).not.toContain('Unique summary body only for sidebar panel.')
  })

  test('preserves restored-files disclosure alongside summary sidebar trigger when both are present', () => {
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
    expect(html).toContain('查看摘要')
  })
})
