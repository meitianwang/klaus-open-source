import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { parse } from 'node-html-parser'
import { chatFunctionFixture } from '../test-support/chat-function-fixture'

let previousWindow: unknown
let hadWindow = false
let previousDocument: unknown
let hadDocument = false

let streamStore: typeof import('../stream-store')
let transcript: typeof import('./TranscriptView')
let factories: typeof import('./factories')

let historyPayload: { messages: any[]; turns: any[]; page: { hasMore: boolean; nextCursor: null } } = {
  messages: [],
  turns: [],
  page: { hasMore: false, nextCursor: null },
}

beforeAll(async () => {
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  previousWindow = (globalThis as any).window
  hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document')
  previousDocument = (globalThis as any).document

  ;(globalThis as any).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    currentLang: 'zh',
    klaus: {
      media: { url: (p: string) => p },
      session: {
        history: async () => historyPayload,
        historyPage: async () => historyPayload,
        historyItems: async () => ({ messages: [], page: { hasMore: false } }),
      },
    },
  }
  streamStore = await import('../stream-store')
  transcript = await import('./TranscriptView')
  factories = await import('./factories')
  ;(globalThis as any).document = {
    getElementById: () => null,
    createElement: () => ({ innerHTML: '', querySelectorAll: () => [], querySelector: () => null }),
  }
  ;(globalThis as any).window.currentLang = 'zh'
})

afterAll(() => {
  if (hadWindow) (globalThis as any).window = previousWindow
  else delete (globalThis as any).window
  if (hadDocument) (globalThis as any).document = previousDocument
  else delete (globalThis as any).document
})

function renderTranscriptHtml(sessionId: string): string {
  const initial = streamStore.chatStreamStore.getInitialState()
  const previous = initial.sessions
  initial.sessions = streamStore.chatStreamStore.getState().sessions
  try {
    return renderToStaticMarkup(
      <transcript.TranscriptView sessionId={sessionId} container={{} as HTMLElement} readOnly />,
    )
  } finally {
    initial.sessions = previous
  }
}

describe('Bot Needs You reply bubble structure and parity', () => {
  test('live optimistic staging and history replay render the same source caption and plain bubble', async () => {
    const sessionId = 'needs-you-parity-session-1'
    const itemTitle = '确认推送项 2（其余 3 单仍在开发中）'
    const itemId = 'item-push-2'
    const replyBody = '已选择：等 4 单齐了一起推'
    const modelText = `[Re: ${itemTitle}] ${replyBody}`
    const clientMessageId = 'client:needs-you-parity-1'
    const localRender = {
      origin: 'bot-needs-you',
      itemTitle,
      itemId,
      clientMessageId,
      displayText: replyBody,
    }

    historyPayload = { messages: [], turns: [], page: { hasMore: false, nextCursor: null } }
    await streamStore.loadSessionHistory(sessionId)

    const handle = streamStore.stageProgrammaticUserMessage(sessionId, modelText, clientMessageId, localRender)
    const liveHtml = renderTranscriptHtml(sessionId)
    const liveRoot = parse(liveHtml)
    const liveSource = liveRoot.querySelector('[data-needs-you-source="item-push-2"]')
    const liveBubble = liveRoot.querySelector('.msg.user')
    expect(liveSource?.textContent).toBe(`回复 · ${itemTitle}`)
    expect(liveBubble?.textContent).toBe(replyBody)
    expect(liveBubble?.querySelector('.msg-user-md')).toBeNull()
    expect(liveHtml).not.toContain('[Re:')

    handle.settleAccepted(sessionId)
    historyPayload = {
      messages: [
        {
          uuid: 'u-needs-you-1',
          role: 'user',
          text: modelText,
          clientMessageId,
          localRender,
          turnId: 'turn-1',
          timestamp: 1000,
        },
        {
          uuid: 'a-needs-you-1',
          role: 'assistant',
          text: '收到，等其余 3 单齐活。',
          phase: 'final_answer',
          isFinalReply: true,
          contentBlocks: [{ type: 'text', phase: 'final_answer', text: '收到，等其余 3 单齐活。' }],
          turnId: 'turn-1',
          timestamp: 2000,
        },
      ],
      turns: [{ id: 'turn-1', status: 'completed', startedAtMs: 1000, finishedAtMs: 2000 }],
      page: { hasMore: false, nextCursor: null },
    }
    streamStore.ingestChatEvent({ type: 'done', sessionId, turnId: 'turn-1' })
    await streamStore.loadSessionHistory(sessionId)

    const replayHtml = renderTranscriptHtml(sessionId)
    const replayRoot = parse(replayHtml)
    const replaySource = replayRoot.querySelector('[data-needs-you-source="item-push-2"]')
    const replayBubble = replayRoot.querySelector('.msg.user')

    expect(replaySource?.getAttribute('class')).toBe(liveSource?.getAttribute('class'))
    expect(replaySource?.textContent).toBe(liveSource?.textContent)
    expect(replayBubble?.getAttribute('class')).toBe(liveBubble?.getAttribute('class'))
    expect(replayBubble?.textContent).toBe(liveBubble?.textContent)
    expect(replayBubble?.querySelector('.msg-user-md')).toBeNull()
    expect(replayHtml).not.toContain('[Re:')
    expect(factories.userCopyText({ text: modelText, localRender }, true)).toBe(replyBody)
  })

  test('queued programmatic dispatch preserves structured Needs You displayMetadata into localRender', () => {
    const ingested: Array<{ sessionId: string; payload: any }> = []
    const api = chatFunctionFixture<{
      sentUserDisplayMetadata(payload: any): Record<string, unknown> | undefined
      renderLocalUserPayload(sessionId: string, payload: any, options?: any): void
    }>(['sentUserDisplayMetadata', 'renderLocalUserPayload'], {
      isSideChatSession: () => false,
      window: { currentSessionId: 'bot-home-1' },
      mainScrollController: { prepareLatestTurnPlacement() {} },
      showTranscriptSurface() {},
      noteCommandReference() {},
      syncComposerContextRowVisibility() {},
      ingestLocalUserTurn(sessionId: string, payload: any) {
        ingested.push({ sessionId, payload })
      },
    })

    const queuedPayload = {
      clientMessageId: 'client:queued-needs-you-1',
      text: '[Re: 确认推送项 2] 已选择：等 4 单齐了一起推',
      finalText: '[Re: 确认推送项 2] 已选择：等 4 单齐了一起推',
      displayText: '已选择：等 4 单齐了一起推',
      media: [],
      liveAttachments: [],
      pastedCards: [],
      selectedTextAttachments: [],
      sentSlashCommand: null,
      composerReferences: [],
      displayMetadata: {
        origin: 'bot-needs-you',
        itemTitle: '确认推送项 2',
        itemId: 'item-2',
      },
    }

    const storedMetadata = api.sentUserDisplayMetadata(queuedPayload)
    expect(storedMetadata).toMatchObject({
      origin: 'bot-needs-you',
      itemTitle: '确认推送项 2',
      itemId: 'item-2',
      clientMessageId: 'client:queued-needs-you-1',
      displayText: '已选择：等 4 单齐了一起推',
    })

    api.renderLocalUserPayload('bot-home-1', { ...queuedPayload, displayMetadata: storedMetadata }, { uuid: 'u-queued-1' })
    expect(ingested).toHaveLength(1)
    expect(ingested[0]?.payload?.displayText).toBe('已选择：等 4 单齐了一起推')
    expect(ingested[0]?.payload?.localRender).toMatchObject({
      origin: 'bot-needs-you',
      itemTitle: '确认推送项 2',
      itemId: 'item-2',
    })
  })

  test('normal typed text, bot suggestions, and external delegations keep their own rendering contracts', () => {
    const html = renderToStaticMarkup(
      <transcript.StaticTranscriptView
        container={{} as HTMLElement}
        running={false}
        msgs={[
          {
            role: 'user',
            uuid: 'u-typed',
            turnId: 't-1',
            text: '[Re: hand typed] not a Needs You reply',
          },
          {
            role: 'user',
            uuid: 'u-suggestion',
            turnId: 't-2',
            text: '**Check** the release notes',
            localRender: { origin: 'bot-suggestion', composerAuthored: false, displayText: '**Check** the release notes' },
          },
          {
            role: 'user',
            uuid: 'u-delegation',
            turnId: 't-3',
            text: '<klaus-delegation>\n  <source-thread-id>peer-1</source-thread-id>\n  <input>Please check CI</input>\n</klaus-delegation>',
          },
        ]}
      />,
    )
    const root = parse(html)
    expect(root.querySelectorAll('[data-needs-you-source]')).toHaveLength(0)
    expect(html).toContain('[Re: hand typed] not a Needs You reply')
    expect(root.querySelectorAll('.msg-user-md').length).toBeGreaterThanOrEqual(2)
    expect(root.querySelectorAll('[data-external-sender="true"]')).toHaveLength(1)
  })
})
