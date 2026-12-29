import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

let stream: typeof import('../stream-store')
let transcript: typeof import('./TranscriptView')
let previousWindow: any

beforeAll(async () => {
  previousWindow = (globalThis as any).window
  ;(globalThis as any).window = {
    ...previousWindow,
    currentLang: 'en',
    addEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  }
  stream = await import('../stream-store')
  transcript = await import('./TranscriptView')
})

afterAll(() => {
  if (previousWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = previousWindow
})

const unitProps = {
  isThinkingExpanded: () => false,
  onToggleThinking: () => {},
  archived: false,
  running: true,
  composerAuthored: false,
  readOnly: true,
  editTarget: null,
}

function resetTestSession(sessionId: string) {
  stream.chatStreamStore.setState(prev => {
    if (!(sessionId in prev.sessions)) return prev
    const next = { ...prev.sessions }
    delete next[sessionId]
    return { sessions: next }
  })
}

describe('thinking display titles live status', () => {
  const sessionId = 'thinking-display-titles-session'

  beforeEach(() => {
    ;(globalThis as any).window.currentLang = 'en'
    resetTestSession(sessionId)
  })

  afterEach(() => {
    resetTestSession(sessionId)
  })

  test('extractLatestThinkingTitle parses single, coalesced, and empty title chunks', () => {
    expect(stream.extractLatestThinkingTitle('')).toBe('')
    expect(stream.extractLatestThinkingTitle('   \n\t\n')).toBe('')
    expect(stream.extractLatestThinkingTitle('Inspecting auth routes.\n')).toBe('Inspecting auth routes.')
    expect(stream.extractLatestThinkingTitle('First step.\nSecond step.\n')).toBe('Second step.')
    expect(stream.extractLatestThinkingTitle('First step.\r\nFinal step.\r\n\r\n')).toBe('Final step.')
  })

  test('stream store tracks thinkingTitle only for display=titles deltas and resets cleanly', () => {
    stream.ingestLocalUserTurn(sessionId, { text: 'Check config', uuid: 'u1' })
    stream.ingestChatEvent({ type: 'stream_mode', sessionId, mode: 'requesting', turnId: 't1' })

    // Plain reasoning text must never populate thinkingTitle.
    stream.ingestChatEvent({ type: 'thinking_delta', sessionId, thinking: 'Private reasoning text' })
    expect(stream.getSessionStream(sessionId).thinkingActive).toBe(true)
    expect(stream.getSessionStream(sessionId).thinkingTitle).toBe('')

    // Explicit display=titles populates thinkingTitle and retains it across empty keepalives.
    stream.ingestChatEvent({
      type: 'thinking_delta',
      sessionId,
      thinking: 'Inspecting workspace files.\n',
      display: 'titles',
    })
    expect(stream.getSessionStream(sessionId).thinkingTitle).toBe('Inspecting workspace files.')

    stream.ingestChatEvent({
      type: 'thinking_delta',
      sessionId,
      thinking: '',
      display: 'titles',
    })
    expect(stream.getSessionStream(sessionId).thinkingTitle).toBe('Inspecting workspace files.')

    // Coalesced batch advances to the latest non-empty title line.
    stream.ingestChatEvent({
      type: 'thinking_delta',
      sessionId,
      thinking: 'Comparing config options.\nDrafting final answer.\n',
      display: 'titles',
    })
    expect(stream.getSessionStream(sessionId).thinkingTitle).toBe('Drafting final answer.')

    // Text output finalizes thinking and clears thinkingTitle.
    stream.ingestChatEvent({ type: 'text_delta', sessionId, text: 'Here is the result.' })
    expect(stream.getSessionStream(sessionId).thinkingActive).toBe(false)
    expect(stream.getSessionStream(sessionId).thinkingTitle).toBe('')
  })

  test('LiveTail renders active thinkingTitle while keeping untitled reasoning hidden', () => {
    const renderTail = () => {
      const initial = stream.chatStreamStore.getInitialState()
      const previous = initial.sessions
      initial.sessions = stream.chatStreamStore.getState().sessions
      try {
        return renderToStaticMarkup(
          <transcript.LiveTail sessionId={sessionId} unitProps={unitProps} />,
        )
      } finally {
        initial.sessions = previous
      }
    }

    stream.ingestLocalUserTurn(sessionId, { text: 'Explain migration', uuid: 'u2' })
    stream.ingestChatEvent({ type: 'session_runtime_status', sessionId, status: 'active', turnId: 't2' })
    stream.ingestChatEvent({ type: 'stream_mode', sessionId, mode: 'requesting', turnId: 't2' })

    // Ordinary untitled reasoning stays on the generic localized waiting label.
    stream.ingestChatEvent({ type: 'thinking_delta', sessionId, thinking: 'Internal chain of thought' })
    const untitledHtml = renderTail()
    expect(untitledHtml).toContain('Thinking')
    expect(untitledHtml).not.toContain('Internal chain of thought')

    // Explicit display=titles renders the short status title in the waiting indicator.
    stream.ingestChatEvent({
      type: 'thinking_delta',
      sessionId,
      thinking: 'Checking migration scripts.\n',
      display: 'titles',
    })
    const titledHtml = renderTail()
    expect(titledHtml).toContain('Checking migration scripts.')
  })
})
