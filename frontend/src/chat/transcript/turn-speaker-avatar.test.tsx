import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { parse } from 'node-html-parser'
import { encodeDelegationEnvelope } from '../../../../contracts/thread-delegation'
import type { BotDetail } from '../../../../shared/bots'
import type { SessionStreamState } from '../stream-store'

let transcript: typeof import('./TranscriptView')
let stream: typeof import('../stream-store')
let botsStore: typeof import('../../pages/bots/store')

let previousWindow: unknown
let hadWindow = false
let previousDocument: unknown
let hadDocument = false

beforeAll(async () => {
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  previousWindow = (globalThis as any).window
  hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document')
  previousDocument = (globalThis as any).document

  ;(globalThis as any).window = {
    ...(typeof previousWindow === 'object' && previousWindow ? previousWindow : {}),
    addEventListener: () => {},
    removeEventListener: () => {},
    currentLang: 'zh',
    klaus: {
      media: { url: (path: string) => path },
    },
  }

  transcript = await import('./TranscriptView')
  stream = await import('../stream-store')
  botsStore = await import('../../pages/bots/store')

  ;(globalThis as any).document = {
    documentElement: { style: {}, setAttribute: () => {} },
    getElementById: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    createElement: () => {
      let raw = ''
      return {
        get textContent() { return raw },
        set textContent(value: string) { raw = String(value ?? '') },
        get innerHTML() {
          return raw
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
        },
        set innerHTML(value: string) { raw = String(value ?? '') },
        querySelectorAll: () => [],
        querySelector: () => null,
      }
    },
  }
})

afterEach(() => {
  botsStore.applyBotsSnapshot({ bots: [], order: [], seededDefault: true })
})

afterAll(() => {
  if (hadWindow) (globalThis as any).window = previousWindow
  else delete (globalThis as any).window
  if (hadDocument) (globalThis as any).document = previousDocument
  else delete (globalThis as any).document
})

function renderSession(sessionId: string, patch: Partial<SessionStreamState>): string {
  const initial = stream.chatStreamStore.getInitialState()
  const previous = initial.sessions
  initial.sessions = {
    ...previous,
    [sessionId]: {
      ...stream.getSessionStream(`missing-turn-speaker-fixture-${sessionId}`),
      running: false,
      activeTurnId: null,
      liveTurnId: null,
      ...patch,
    },
  }
  try {
    return renderToStaticMarkup(
      <transcript.TranscriptView sessionId={sessionId} container={{} as HTMLElement} readOnly />,
    )
  } finally {
    initial.sessions = previous
  }
}

function makeBot(id: string, homeSessionId: string, avatarDataUrl: string | null = null): BotDetail {
  return {
    id,
    name: '发布助手',
    description: '管理构建与发布节奏',
    tone: 'cobalt',
    glyph: 'code',
    avatarDataUrl,
    autonomy: 'auto',
    paused: false,
    workerModel: null,
    skillIds: [],
    soulMarkdown: '',
    botDir: `/tmp/${id}`,
    homeSessionId,
    lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
    memoryTidyUp: { on: false, cadence: 'night' },
    createdAt: 1000,
    updatedAt: 2000,
  } as unknown as BotDetail
}

describe('transcript turn-start speaker avatar across ordinary chats and Bot home chats', () => {
  test('ordinary chat assistant turn renders agent-avatar.png aligned to the work header below the user bubble', () => {
    const html = renderSession('ordinary-chat-1', {
      history: [
        { role: 'user', uuid: 'u-1', turnId: 't-1', text: '提审有什么问题吗', timestamp: 1000 },
        {
          role: 'assistant',
          uuid: 'a-1',
          turnId: 't-1',
          isFinalReply: true,
          timestamp: 130_000,
          contentBlocks: [
            { type: 'text', text: '正在核对提审清单。', phase: 'commentary' },
            { type: 'tool_use', id: 'tool-1', name: 'read', input: { path: '/app/Info.plist' }, __result: { content: [{ type: 'text', text: 'ok' }] } },
            { type: 'text', text: '目前核对下来没有硬性阻塞问题。', phase: 'final_answer' },
          ],
        },
      ],
      turnStatuses: { 't-1': 'completed' },
      turnStartedAtMs: { 't-1': 1000 },
      turnDurations: { 't-1': 129_000 },
    })

    const dom = parse(html)
    const anchors = dom.querySelectorAll('[data-turn-speaker-lead]')
    expect(anchors).toHaveLength(1)
    expect(anchors[0]!.getAttribute('data-turn-speaker-lead')).toBe('header')

    const speakerCols = dom.querySelectorAll('[data-turn-speaker-col]')
    expect(speakerCols).toHaveLength(1)
    expect(speakerCols[0]!.getAttribute('aria-hidden')).toBe('true')
    const agentAvatar = speakerCols[0]!.querySelector('[data-agent-turn-avatar] img')
    expect(agentAvatar?.getAttribute('src')).toBe('agent-avatar.png')
    expect(agentAvatar?.getAttribute('alt')).toBe('')
    expect(speakerCols[0]!.getAttribute('title')).toBeUndefined()

    // User row keeps its right-side owner avatar; assistant speaker anchor sits after user text and before the work header.
    expect(dom.querySelectorAll('[data-owner-sender-col]')).toHaveLength(1)
    expect(html.indexOf('提审有什么问题吗')).toBeLessThan(html.indexOf('data-turn-speaker-col'))
    expect(html.indexOf('data-turn-speaker-col')).toBeLessThan(html.indexOf('data-activity-toggle="turn"'))
    expect(html.indexOf('data-activity-toggle="turn"')).toBeLessThan(html.indexOf('目前核对下来没有硬性阻塞问题。'))
  })

  test('ordinary chat direct reply and message-less background turns anchor speaker faces directly on their target rows', () => {
    const html = renderSession('ordinary-chat-leads', {
      history: [
        { role: 'user', uuid: 'u-1', turnId: 't-direct', text: '打个招呼', timestamp: 1000 },
        { role: 'assistant', uuid: 'a-1', turnId: 't-direct', text: '你好！', phase: 'final_answer', isFinalReply: true, timestamp: 2000 },
        {
          role: 'assistant',
          uuid: 'a-2',
          turnId: 't-bg-fold',
          isFinalReply: true,
          timestamp: 5000,
          contentBlocks: [
            { type: 'text', text: '正在后台汇总日志。', phase: 'commentary' },
            { type: 'text', text: '后台巡检已完成。', phase: 'final_answer' },
          ],
        },
        { role: 'assistant', uuid: 'a-3', turnId: 't-bg-flush', text: '直接补充说明。', phase: 'final_answer', isFinalReply: true, timestamp: 8000 },
      ],
      turnStatuses: { 't-direct': 'completed', 't-bg-fold': 'completed', 't-bg-flush': 'completed' },
      turnStartedAtMs: { 't-direct': 1000, 't-bg-fold': 3000, 't-bg-flush': 7000 },
      turnDurations: { 't-direct': 1000, 't-bg-fold': 2000, 't-bg-flush': 1000 },
    })

    const dom = parse(html)
    const leads = dom.querySelectorAll('[data-turn-speaker-lead]').map(el => el.getAttribute('data-turn-speaker-lead'))
    expect(leads).toEqual(['content', 'header', 'content'])
    expect(dom.querySelectorAll('[data-turn-speaker-col] img[src="agent-avatar.png"]')).toHaveLength(3)
  })

  test('Chat (including worktree-init) and Bot turns mount speaker faces directly inside the same sectionHeader / divider containers', () => {
    const bot = makeBot('bot-dev', 'bot-align-home', null)
    botsStore.applyBotsSnapshot({ bots: [bot], order: [bot.id], seededDefault: true })

    const runningFoldPatch: Partial<SessionStreamState> = {
      history: [],
      running: true,
      activeTurnId: 't-run',
      liveTurnId: 't-run',
      turnStartedAt: 1000,
      turnStartedAtMs: { 't-run': 1000 },
      liveUnits: [
        {
          type: 'live-user',
          key: 'live-u-1',
          turnId: 't-run',
          msg: { role: 'user', uuid: 'u-1', turnId: 't-run', text: '检查对齐', timestamp: 1000 },
        },
        {
          type: 'live-text',
          key: 'live-c-1',
          turnId: 't-run',
          text: '开始检查',
          streaming: false,
          phase: 'commentary',
        },
      ],
    }

    const chatDom = parse(renderSession('chat-align-wt', { ...runningFoldPatch, worktreeInit: { status: 'completed' } }))
    const botDom = parse(renderSession('bot-align-home', runningFoldPatch))

    const chatCol = chatDom.querySelector('[data-turn-speaker-col]')!
    const botCol = botDom.querySelector('[data-turn-speaker-col]')!
    const chatToggle = chatDom.querySelector('[data-activity-toggle="turn"]')!
    const botToggle = botDom.querySelector('[data-activity-toggle="turn"]')!

    expect(chatCol.getAttribute('data-turn-speaker-lead')).toBe('header')
    expect(botCol.getAttribute('data-turn-speaker-lead')).toBe('header')
    // Both Chat (even with worktree-init above) and Bot mount the speaker column
    // as a direct sibling inside the same sectionHeader parent as the turn toggle,
    // making vertical alignment immune to preceding row margins.
    expect(chatCol.parentNode).toBe(chatToggle.parentNode)
    expect(botCol.parentNode).toBe(botToggle.parentNode)
    expect(chatCol.getAttribute('class')).toBe(botCol.getAttribute('class'))
  })

  test('Bot home chat keeps BotAvatar while a dispatched Worker sub-chat renders agent-avatar.png', () => {
    const bot = makeBot('bot-release', 'bot-home-session', 'data:image/png;base64,iVBORw0KGgo=')
    botsStore.applyBotsSnapshot({ bots: [bot], order: [bot.id], seededDefault: true })

    const history = [
      { role: 'user', uuid: 'u-1', turnId: 't-1', text: '检查构建状态', timestamp: 1000 },
      {
        role: 'assistant',
        uuid: 'a-1',
        turnId: 't-1',
        isFinalReply: true,
        timestamp: 4000,
        contentBlocks: [
          { type: 'thinking', thinking: '读取流水线' },
          { type: 'text', text: '构建全部通过。', phase: 'final_answer' },
        ],
      },
    ]

    const homeHtml = renderSession('bot-home-session', {
      history,
      turnStatuses: { 't-1': 'completed' },
      turnStartedAtMs: { 't-1': 1000 },
      turnDurations: { 't-1': 3000 },
    })
    const homeDom = parse(homeHtml)
    expect(homeDom.querySelectorAll('[data-turn-speaker-col]')).toHaveLength(1)
    expect(homeDom.querySelectorAll('[data-bot-avatar-custom="true"]')).toHaveLength(1)
    expect(homeDom.querySelectorAll('[data-agent-turn-avatar]')).toHaveLength(0)
    expect(homeHtml).not.toContain('agent-avatar.png')

    const workerHtml = renderSession('worker-sub-session', {
      history,
      turnStatuses: { 't-1': 'completed' },
      turnStartedAtMs: { 't-1': 1000 },
      turnDurations: { 't-1': 3000 },
    })
    const workerDom = parse(workerHtml)
    expect(workerDom.querySelectorAll('[data-turn-speaker-col]')).toHaveLength(1)
    expect(workerDom.querySelectorAll('[data-agent-turn-avatar] img[src="agent-avatar.png"]')).toHaveLength(1)
    expect(workerDom.querySelectorAll('[data-bot-avatar-custom="true"]')).toHaveLength(0)
  })

  test('pure hook notices, compaction dividers, error-only turns, and isolated user or delegation rows do not render a turn-speaker avatar', () => {
    const delegationText = encodeDelegationEnvelope('请同步最新调研摘要', 'peer-thread-1')
    const savedHtml = renderSession('ordinary-chat-exclusions', {
      history: [
        { role: 'system', kind: 'notice', uuid: 'n-preamble', text: 'Session startup hook notice', timestamp: 500 },
        { role: 'system', kind: 'compaction', uuid: 'c-1', text: 'Conversation compacted', timestamp: 600 },
        { role: 'system', kind: 'compact-summary', uuid: 'c-2', text: 'Summary of earlier work', timestamp: 650 },
        { role: 'user', uuid: 'u-blocked', turnId: 't-blocked', text: 'forbidden action', timestamp: 1000 },
        { role: 'system', kind: 'notice', uuid: 'n-blocked', turnId: 't-blocked', text: 'Prompt blocked by hook', timestamp: 1100 },
        { role: 'user', uuid: 'u-delegation', turnId: 't-delegation', text: delegationText, timestamp: 2000 },
        { role: 'user', uuid: 'u-error', turnId: 't-error', text: 'trigger upstream error', timestamp: 3000 },
      ],
      turnStatuses: { 't-blocked': 'completed', 't-delegation': 'completed', 't-error': 'failed' },
      turnErrors: { 't-error': 'Upstream connection reset' },
      turnStartedAtMs: { 't-blocked': 1000, 't-delegation': 2000, 't-error': 3000 },
    })

    const savedDom = parse(savedHtml)
    expect(savedDom.querySelectorAll('[data-turn-speaker-col]')).toHaveLength(0)
    // Incoming delegation keeps its own row-level agent avatar column without a second turn-level avatar.
    expect(savedDom.querySelectorAll('[data-agent-sender-col]')).toHaveLength(1)

    // Optimistic live user bubble + worktree-init row before assistant execution starts also must not render a turn-speaker avatar.
    const pendingLiveHtml = renderSession('ordinary-chat-pending-live', {
      history: [],
      running: false,
      worktreeInit: { status: 'running' },
      liveUnits: [
        {
          type: 'live-user',
          key: 'live-u-0',
          turnId: 't-pending',
          msg: { role: 'user', uuid: 'u-pending', turnId: 't-pending', text: '初始化任务', timestamp: 4000 },
        },
      ],
    })
    expect(parse(pendingLiveHtml).querySelectorAll('[data-turn-speaker-col]')).toHaveLength(0)
  })

  test('places turn-speaker after worktree-init or hook notices so it anchors on the first assistant section', () => {
    const html = renderSession('ordinary-chat-after-scaffolding', {
      history: [
        { role: 'user', uuid: 'u-1', turnId: 't-wt', text: '在隔离工作树里检查', timestamp: 1000 },
        { role: 'system', kind: 'notice', uuid: 'n-1', turnId: 't-wt', text: 'Hook allowed prompt', timestamp: 1100 },
        { role: 'assistant', uuid: 'a-1', turnId: 't-wt', text: '检查完毕。', phase: 'final_answer', isFinalReply: true, timestamp: 2000 },
      ],
      worktreeInit: { status: 'completed' },
      turnStatuses: { 't-wt': 'completed' },
      turnStartedAtMs: { 't-wt': 1000 },
    })

    expect(parse(html).querySelectorAll('[data-turn-speaker-col]')).toHaveLength(1)
    expect(html.indexOf('在隔离工作树里检查')).toBeLessThan(html.indexOf('data-worktree-init="completed"'))
    expect(html.indexOf('data-worktree-init="completed"')).toBeLessThan(html.indexOf('Hook allowed prompt'))
    expect(html.indexOf('Hook allowed prompt')).toBeLessThan(html.indexOf('data-turn-speaker-col'))
    expect(html.indexOf('data-turn-speaker-col')).toBeLessThan(html.indexOf('检查完毕。'))
  })

  test('running ordinary chat turn renders agent-avatar.png directly inside the live work divider', () => {
    const html = renderSession('ordinary-chat-running-divider', {
      history: [],
      running: true,
      activeTurnId: 't-live',
      liveTurnId: 't-live',
      turnStartedAt: 1000,
      turnStartedAtMs: { 't-live': 1000 },
      liveUnits: [
        {
          type: 'live-user',
          key: 'live-u-1',
          turnId: 't-live',
          msg: { role: 'user', uuid: 'u-live', turnId: 't-live', text: '开始执行', timestamp: 1000 },
        },
      ],
    })

    const dom = parse(html)
    const divider = dom.querySelector('[data-work-divider]')!
    const speakerCol = divider.querySelector('[data-turn-speaker-col]')!
    expect(speakerCol).toBeTruthy()
    expect(speakerCol.getAttribute('data-turn-speaker-lead')).toBe('divider')
    expect(speakerCol.querySelector('img[src="agent-avatar.png"]')).toBeTruthy()
    expect(html.indexOf('开始执行')).toBeLessThan(html.indexOf('data-work-divider='))
    expect(html.indexOf('data-work-divider=')).toBeLessThan(html.indexOf('data-turn-speaker-col'))
  })

  test('a running turn with no opening message anchors directly inside the divider and shares the unified -2px header/divider rule', () => {
    const html = renderSession('ordinary-chat-running-no-opener', {
      history: [],
      running: true,
      activeTurnId: 't-bg',
      liveTurnId: 't-bg',
      turnStartedAt: 1000,
      turnStartedAtMs: { 't-bg': 1000 },
      liveUnits: [],
    })
    const dom = parse(html)
    const divider = dom.querySelector('[data-work-divider]')!
    const speakerCol = divider.querySelector('[data-turn-speaker-col]')!
    expect(speakerCol.getAttribute('data-turn-speaker-lead')).toBe('divider')
    expect(dom.querySelectorAll('[data-klaus-transcript-turn][data-turn-opener="none"]')).toHaveLength(1)
    const css = readFileSync(new URL('../../../css/styles.css', import.meta.url), 'utf8')
    expect(css).toContain('[data-turn-speaker-col][data-turn-speaker-lead="header"],\n[data-turn-speaker-col][data-turn-speaker-lead="divider"] { top: -2px; }')
  })
})
