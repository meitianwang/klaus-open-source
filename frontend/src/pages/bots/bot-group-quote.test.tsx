import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { normalizeBotGroupQuotes, type BotGroupQuote } from '../../../../shared/bots'
import { botGroupQuoteText } from '../../i18n/bot-group-quote-messages'
import {
  BOT_GROUP_QUOTABLE_SELECTOR,
  BotGroupRoomStage,
  GroupSentQuoteCard,
  buildBotGroupQuoteFromElement,
} from './BotGroupRoom'
import {
  applyBotGroupsSnapshot,
  applyBotsSnapshot,
  getBotGroupDraft,
  handleBotGroupPushEvent,
  noteBotGroupSurfaceHidden,
  openBotGroupRoom,
  setBotGroupDraft,
  syncBotsRailSection,
} from './store'

let hadWindow = false
let prevWindow: unknown

beforeAll(() => {
  hadWindow = 'window' in globalThis
  prevWindow = (globalThis as any).window
  if (!hadWindow) {
    ;(globalThis as any).window = {
      currentLang: 'zh',
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
    }
  } else {
    ;(globalThis as any).window.currentLang = 'zh'
  }
})

afterAll(() => {
  if (!hadWindow) {
    delete (globalThis as any).window
  } else {
    ;(globalThis as any).window = prevWindow
  }
})

describe('Bot group quote helpers & store drafts', () => {
  test('buildBotGroupQuoteFromElement extracts Bot and user speaker metadata cleanly', () => {
    const botAttrs: Record<string, string> = {
      'data-quote-speaker-kind': 'bot',
      'data-quote-speaker-name': 'Dev Bot',
      'data-quote-bot-id': 'bot-dev',
      'data-quote-message-id': 'msg-10',
      'data-quote-turn-id': 'turn-99',
    }
    const botEl = { getAttribute: (k: string) => botAttrs[k] ?? null } as unknown as Element
    const botQuote = buildBotGroupQuoteFromElement('  Check latency spikes  ', botEl, 'You')
    expect(botQuote).toEqual({
      speakerName: 'Dev Bot',
      speakerKind: 'bot',
      botId: 'bot-dev',
      text: 'Check latency spikes',
      messageId: 'msg-10',
      turnId: 'turn-99',
    })

    const userAttrs: Record<string, string> = {
      'data-quote-speaker-kind': 'user',
      'data-quote-speaker-name': '你',
      'data-quote-message-id': 'msg-11',
    }
    const userEl = { getAttribute: (k: string) => userAttrs[k] ?? null } as unknown as Element
    const userQuote = buildBotGroupQuoteFromElement('Ship phase 1 first', userEl, '你')
    expect(userQuote).toEqual({
      speakerName: '你',
      speakerKind: 'user',
      text: 'Ship phase 1 first',
      messageId: 'msg-11',
    })

    expect(buildBotGroupQuoteFromElement('   ', botEl, 'You')).toBeNull()
  })

  test('group draft store preserves quotes independently of text and clears when empty', () => {
    const q1: BotGroupQuote = {
      speakerName: 'Dev Bot',
      speakerKind: 'bot',
      botId: 'bot-dev',
      text: 'First quoted line',
      messageId: 'm1',
      turnId: 't1',
    }
    const q2: BotGroupQuote = {
      speakerName: '你',
      speakerKind: 'user',
      text: 'Second quoted line',
      messageId: 'm2',
    }

    // Quote-only draft (empty text, empty attachments) is retained.
    setBotGroupDraft('grp-quote-draft', { text: '', attachments: [], quotes: [q1, q2] })
    const saved = getBotGroupDraft('grp-quote-draft')
    expect(saved.text).toBe('')
    expect(saved.quotes?.length).toBe(2)
    expect(saved.quotes?.[0]?.speakerName).toBe('Dev Bot')
    expect(saved.quotes?.[1]?.speakerKind).toBe('user')

    // Removing quotes and clearing text removes the draft entry cleanly.
    setBotGroupDraft('grp-quote-draft', { text: '', attachments: [], quotes: [] })
    expect(getBotGroupDraft('grp-quote-draft').quotes).toEqual([])
  })

  test('normalizeBotGroupQuotes filters blank items and enforces cap', () => {
    const raw = Array.from({ length: 10 }, (_, idx) => ({
      speakerName: `Bot ${idx}`,
      speakerKind: 'bot',
      text: idx === 0 ? '   ' : `Snippet ${idx}`,
    }))
    const normalized = normalizeBotGroupQuotes(raw)
    expect(normalized.length).toBe(6)
    expect(normalized[0]?.text).toBe('Snippet 1')
  })

  test('i18n-ext bot-group-quote-messages provides localized zh and en labels', () => {
    expect(botGroupQuoteText('quote_add_to_chat', 'zh')).toBe('添加到对话')
    expect(botGroupQuoteText('quote_add_to_chat', 'en')).toBe('Add to Chat')
    expect(botGroupQuoteText('quote_btn', 'zh')).toBe('引用')
    expect(botGroupQuoteText('quote_btn', 'en')).toBe('Quote')
  })
})

describe('BotGroupRoomStage quote rendering & accessibility invariants', () => {
  test('renders quotable semantic attributes, action-bar quote buttons, draft quote pills, and sent quote cards with zero forbidden tooltips', () => {
    ;(globalThis as any).window.currentLang = 'zh'
    applyBotsSnapshot({
      seededDefault: true,
      order: ['bot-a', 'bot-b'],
      bots: [
        {
          id: 'bot-a',
          name: '开发 Bot',
          glyph: 'code',
          tone: 'cobalt',
          description: '研发协作',
          skills: [],
          autonomy: 'ask',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          homeSessionId: 'home-a',
          createdAt: 1,
          updatedAt: 10,
          soulMarkdown: '',
          botDir: '/tmp/bot-a',
          memoryPath: '/tmp/bot-a/MEMORY.md',
        },
        {
          id: 'bot-b',
          name: '测试 Bot',
          glyph: 'bot',
          tone: 'aurora',
          description: '验收把关',
          skills: [],
          autonomy: 'ask',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          homeSessionId: 'home-b',
          createdAt: 2,
          updatedAt: 20,
          soulMarkdown: '',
          botDir: '/tmp/bot-b',
          memoryPath: '/tmp/bot-b/MEMORY.md',
        },
      ],
    })

    const groupSummary = {
      id: 'grp-quote-ui',
      name: '研发群',
      customName: true,
      description: '',
      revision: 1,
      members: [
        { botId: 'bot-a', sessionId: 'sess-a', joinedAt: 1 },
        { botId: 'bot-b', sessionId: 'sess-b', joinedAt: 2 },
      ],
      memberSnapshots: [
        { botId: 'bot-a', name: '开发 Bot', tone: 'cobalt' as const, glyph: 'code' as const, description: '研发协作', paused: false },
        { botId: 'bot-b', name: '测试 Bot', tone: 'aurora' as const, glyph: 'bot' as const, description: '验收把关', paused: false },
      ],
      replyMode: { kind: 'mentions' as const },
      createdAt: 1,
      updatedAt: 100,
      lastMessagePreview: '请展开核对',
      lastSpeakerName: '开发 Bot',
      unreadCount: 0,
      workingBotIds: [],
    }

    applyBotGroupsSnapshot({ order: ['grp-quote-ui'], groups: [groupSummary] })
    syncBotsRailSection('bots')
    openBotGroupRoom('grp-quote-ui')
    handleBotGroupPushEvent({
      type: 'room-updated',
      groupId: 'grp-quote-ui',
      group: groupSummary,
      message: {
        id: 'msg-1',
        groupId: 'grp-quote-ui',
        sequence: 1,
        rootSequence: 1,
        author: { kind: 'user' },
        text: '请展开核对这条方案',
        quotes: [
          {
            speakerName: '测试 Bot',
            speakerKind: 'bot',
            botId: 'bot-b',
            text: '第一行：接口保持向后兼容\n第二行：严禁扫引文里的 @测试 Bot',
            messageId: 'msg-0',
            turnId: 'turn-0',
          },
        ],
        createdAt: 50,
        turns: [
          {
            turnId: 'turn-a-1',
            botId: 'bot-a',
            botName: '开发 Bot',
            botTone: 'cobalt',
            botGlyph: 'code',
            sessionId: 'sess-a',
            status: 'done',
            text: '已完成方案核对，可以进入下一步。',
            createdThreadIds: [],
            round: 0,
            startedAt: 51,
            finishedAt: 60,
          },
        ],
      },
    })

    // Seed draft quotes in composer (quote-only: text is empty so send button must be enabled).
    setBotGroupDraft('grp-quote-ui', {
      text: '',
      attachments: [],
      quotes: [
        {
          speakerName: '开发 Bot',
          speakerKind: 'bot',
          botId: 'bot-a',
          text: '已完成方案核对，可以进入下一步。',
          messageId: 'msg-1',
          turnId: 'turn-a-1',
        },
      ],
    })

    const html = renderToStaticMarkup(<BotGroupRoomStage />)

    // Quotable semantic attributes present on both user bubble and Bot turn markdown.
    expect(BOT_GROUP_QUOTABLE_SELECTOR).toBe('[data-bot-group-quotable="true"]')
    expect(html).toContain('data-bot-group-quotable="true"')
    expect(html).toContain('data-quote-speaker-kind="bot"')
    expect(html).toContain('data-quote-speaker-name="开发 Bot"')
    expect(html).toContain('data-quote-turn-id="turn-a-1"')
    expect(html).toContain('data-quote-speaker-kind="user"')
    expect(html).toContain('data-quote-message-id="msg-1"')

    // Action-bar Quote button on Bot reply + hover Quote button on user bubble.
    expect(html).toContain('data-group-turn-quote="turn-a-1"')
    expect(html).toContain('data-group-human-quote="msg-1"')

    // Sent quote card above user bubble.
    expect(html).toContain('data-group-sent-quotes="true"')
    expect(html).toContain('data-group-sent-quote-card="true"')
    expect(html).toContain('测试 Bot')
    expect(html).toContain('接口保持向后兼容')

    // Draft quote pill above composer editor + remove button.
    expect(html).toContain('data-group-composer-quotes="true"')
    expect(html).toContain('data-group-draft-quote-index="0"')
    expect(html).toContain('data-group-draft-quote-remove="0"')
    expect(html).toContain('移除引用')

    // Send button must be active (`send` mode, NOT disabled) when draft contains quotes even with empty text.
    expect(html).toContain('data-group-send-mode="send"')
    expect(html).not.toMatch(/disabled=""[^>]*data-group-send-mode=/)

    // GroupSentQuoteCard standalone renders accessible collapsed state without title/data-klaus-tip.
    const cardHtml = renderToStaticMarkup(
      <GroupSentQuoteCard
        quote={{
          speakerName: '开发 Bot',
          speakerKind: 'bot',
          botId: 'bot-a',
          text: 'Line 1\nLine 2',
        }}
      />,
    )
    expect(cardHtml).toContain('aria-expanded="false"')
    expect(cardHtml).not.toContain(' title="')
    expect(cardHtml).not.toContain('data-klaus-tip=')

    // None of our newly added quote controls contain forbidden tooltip attributes.
    const quoteControlSnippets = html.match(/<button[^>]*(?:data-group-turn-quote|data-group-human-quote|data-group-draft-quote-remove|data-group-sent-quote-card)[^>]*>/g) ?? []
    expect(quoteControlSnippets.length).toBeGreaterThanOrEqual(4)
    for (const snippet of quoteControlSnippets) {
      expect(snippet).not.toContain(' title=')
      expect(snippet).not.toContain('data-klaus-tip=')
    }

    // Clean up draft and restore Bot chat subMode so sibling test files see a clean store.
    setBotGroupDraft('grp-quote-ui', { text: '', attachments: [], quotes: [] })
    noteBotGroupSurfaceHidden('grp-quote-ui')
  })
})
