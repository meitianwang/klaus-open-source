import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  DEFAULT_BOT_LOOK_AROUND,
  DEFAULT_BOT_TIDY_UP,
  type BotActivitySnapshot,
  type BotDetail,
  type BotItem,
  type BotSuggestion,
  type BotUpNextSnapshot,
} from '../../../../shared/bots'
import { AsyncButtonContent } from '../../components/AsyncAction'
import '../../i18n/bots-messages'

let botsStore: typeof import('./store')
let BotRightPanelModule: typeof import('./BotRightPanel')

let hadWindow = false
let prevWindow: unknown
const toasts: string[] = []

function makeBot(id: string, overrides: Partial<BotDetail> = {}): BotDetail {
  return {
    id,
    name: '发版助手',
    description: '管理桌面与移动端版本发布',
    tone: 'cobalt',
    glyph: 'ops',
    homeSessionId: `home-${id}`,
    skills: [],
    boundChannels: [],
    disabledConnectors: [],
    autonomy: 'ask',
    paused: false,
    lookAround: { ...DEFAULT_BOT_LOOK_AROUND, on: true },
    tidyUp: { ...DEFAULT_BOT_TIDY_UP },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    soulMarkdown: '',
    botDir: `/tmp/${id}`,
    memoryPath: `/tmp/${id}/MEMORY.md`,
    ...overrides,
  }
}

function makeSuggestion(id: string, title: string): BotSuggestion {
  return {
    id,
    title,
    why: '检测到未完成构建检查',
    ask: '请执行构建并汇报结果',
    status: 'open',
    createdAt: 1_700_000_100_000,
  }
}

function makeItem(botId: string, id: string, overrides: Partial<BotItem> = {}): BotItem {
  return {
    id,
    botId,
    title: '确认发布版本号',
    summary: '准备切新版本',
    status: 'needs_you',
    question: '是否使用 0.8.19 作为目标版本号？',
    snoozedUntil: null,
    linkedSessionIds: [],
    linkedAutomationIds: [],
    notes: [],
    createdAt: 1_700_000_050_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  }
}

function makeUpNext(items: BotSuggestion[], running = false): BotUpNextSnapshot {
  return {
    items,
    state: {
      running,
      seenAt: 1_700_000_200_000,
      lastLookedAt: 1_700_000_150_000,
    },
  }
}

function makeActivity(botId: string, items: BotItem[], suggestions: BotSuggestion[], running = false): BotActivitySnapshot {
  return {
    botId,
    paused: false,
    items,
    automations: [],
    channels: [],
    connectors: [],
    channelSessions: [],
    upNext: makeUpNext(suggestions, running),
  }
}

async function expectRejectionMessage(promise: Promise<unknown>, expectedText: string): Promise<void> {
  let caught: unknown = null
  try {
    await promise
  } catch (err) {
    caught = err
  }
  expect(caught instanceof Error ? caught.message : String(caught ?? '')).toContain(expectedText)
}

beforeAll(async () => {
  hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  prevWindow = (globalThis as any).window
  ;(globalThis as any).window = {
    currentLang: 'zh',
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    showToast: (msg: string) => {
      toasts.push(String(msg))
    },
    klaus: {
      bots: {},
    },
  }
  botsStore = await import('./store')
  BotRightPanelModule = await import('./BotRightPanel')
})

afterAll(() => {
  if (!hadWindow) {
    delete (globalThis as any).window
  } else {
    ;(globalThis as any).window = prevWindow
  }
})

describe('Bot async button feedback, optimistic transitions, and rollback safety', () => {
  test('AsyncButtonContent renders clean idle children and attaches spinner + busy label when busy', () => {
    const idleHtml = renderToStaticMarkup(
      <AsyncButtonContent busy={false} busyLabel="派发中…">
        交由它执行
      </AsyncButtonContent>,
    )
    expect(idleHtml).toBe('交由它执行')

    const busyHtml = renderToStaticMarkup(
      <AsyncButtonContent busy={true} busyLabel="派发中…">
        交由它执行
      </AsyncButtonContent>,
    )
    expect(busyHtml).toContain('data-async-busy="true"')
    expect(busyHtml).toContain('data-btn-spinner="true"')
    expect(busyHtml).toContain('派发中…')
    expect(busyHtml).not.toContain('交由它执行')
  })

  test('dismissBotSuggestion optimistically hides suggestion in 0ms, deduplicates rapid clicks, and rolls back with single toast on failure', async () => {
    toasts.length = 0
    const botId = 'bot-async-dismiss'
    const bot = makeBot(botId)
    const sug1 = makeSuggestion('sug-1', '补跑桌面端类型检查')
    const sug2 = makeSuggestion('sug-2', '核对发版清单')

    let resolveDismiss!: (snap: BotUpNextSnapshot) => void
    let rejectDismiss!: (err: Error) => void
    let dismissCallCount = 0

    const botsApi = (globalThis as any).window.klaus.bots
    botsApi.activity = async () => makeActivity(botId, [], [sug1, sug2])
    botsApi.dismissSuggestion = () => {
      dismissCallCount += 1
      return new Promise<BotUpNextSnapshot>((res, rej) => {
        resolveDismiss = res
        rejectDismiss = rej
      })
    }

    botsStore.applyBotsSnapshot({ bots: [bot], order: [botId], seededDefault: true })
    await botsStore.refreshBotActivity(botId)

    // 1. Optimistic dismiss + rapid double-click lock
    const p1 = botsStore.dismissBotSuggestion(botId, 'sug-1')
    const p2 = botsStore.dismissBotSuggestion(botId, 'sug-1')
    expect(dismissCallCount).toBe(1)

    const immediateItems = botsStore.getBotsState().activityByBotId[botId]?.upNext?.items ?? []
    expect(immediateItems.find(i => i.id === 'sug-1')?.status).toBe('dismissed')
    expect(immediateItems.find(i => i.id === 'sug-2')?.status).toBe('open')

    // 2. Simulate IPC failure -> lossless rollback to 'open' + exactly 1 error toast
    const failure = new Error('网络中断，忽略建议失败')
    rejectDismiss(failure)
    await expectRejectionMessage(p1, '网络中断，忽略建议失败')
    await p2

    // Calling notifyBotActionErrorOnce again (as component catch handlers do) must not duplicate toast
    botsStore.notifyBotActionErrorOnce(failure)
    expect(toasts).toEqual(['网络中断，忽略建议失败'])

    const rolledBackItems = botsStore.getBotsState().activityByBotId[botId]?.upNext?.items ?? []
    expect(rolledBackItems.find(i => i.id === 'sug-1')?.status).toBe('open')

    // 3. Retry succeeds -> authoritative snapshot settles cleanly
    const p3 = botsStore.dismissBotSuggestion(botId, 'sug-1')
    expect(dismissCallCount).toBe(2)
    resolveDismiss(makeUpNext([{ ...sug1, status: 'dismissed' }, sug2]))
    await p3
    const settledItems = botsStore.getBotsState().activityByBotId[botId]?.upNext?.items ?? []
    expect(settledItems.find(i => i.id === 'sug-1')?.status).toBe('dismissed')
  })

  test('upsertBotItem and deleteBotItem apply 0ms optimistic updates for NeedsYou / Ledger actions and roll back cleanly on failure', async () => {
    toasts.length = 0
    const botId = 'bot-async-items'
    const bot = makeBot(botId)
    const itemA = makeItem(botId, 'item-a', { title: '确认版本号' })
    const itemB = makeItem(botId, 'item-b', { title: '检查构建日志', status: 'working', question: null })

    const botsApi = (globalThis as any).window.klaus.bots
    botsApi.activity = async () => makeActivity(botId, [itemA, itemB], [])

    botsStore.applyBotsSnapshot({ bots: [bot], order: [botId], seededDefault: true })
    await botsStore.refreshBotActivity(botId)
    expect(botsStore.activeNeedsYouItems(botId).map(i => i.id)).toEqual(['item-a'])

    // 1. Mark done on NeedsYou card -> 0ms removal from activeNeedsYouItems + rollback on failure
    let rejectUpsert!: (err: Error) => void
    botsApi.upsertItem = () =>
      new Promise((_, rej) => {
        rejectUpsert = rej
      })

    const upsertPromise = botsStore.upsertBotItem({
      botId,
      id: 'item-a',
      status: 'done',
      snoozedUntil: null,
    })
    expect(botsStore.activeNeedsYouItems(botId)).toEqual([])
    expect(botsStore.getBotsState().activityByBotId[botId]?.items.find(i => i.id === 'item-a')?.status).toBe('done')

    rejectUpsert(new Error('状态写入失败'))
    await expectRejectionMessage(upsertPromise, '状态写入失败')
    expect(botsStore.activeNeedsYouItems(botId).map(i => i.id)).toEqual(['item-a'])
    expect(toasts).toEqual(['状态写入失败'])

    // 2. Delete item -> 0ms removal, rapid double-click lock, and index-preserving rollback on failure
    toasts.length = 0
    let deleteCallCount = 0
    let rejectDelete!: (err: Error) => void
    botsApi.deleteItem = () => {
      deleteCallCount += 1
      return new Promise((_, rej) => {
        rejectDelete = rej
      })
    }

    const del1 = botsStore.deleteBotItem(botId, 'item-a')
    const del2 = botsStore.deleteBotItem(botId, 'item-a')
    expect(deleteCallCount).toBe(1)
    expect(botsStore.getBotsState().activityByBotId[botId]?.items.map(i => i.id)).toEqual(['item-b'])

    rejectDelete(new Error('删除事项失败'))
    await expectRejectionMessage(del1, '删除事项失败')
    await del2
    expect(botsStore.getBotsState().activityByBotId[botId]?.items.map(i => i.id)).toEqual(['item-a', 'item-b'])
    expect(toasts).toEqual(['删除事项失败'])
  })

  test('updateBotProfile, reorderBotsList, and stopBotLookRun update immediately and roll back on error without introducing prohibited tooltips', async () => {
    toasts.length = 0
    const bot1 = makeBot('bot-1', { name: '开发助手', paused: false })
    const bot2 = makeBot('bot-2', { name: '测试助手', paused: false })
    const botsApi = (globalThis as any).window.klaus.bots
    botsApi.activity = async ({ id }: { id: string }) =>
      makeActivity(id, [], [makeSuggestion('sug-ui', '运行回归测试')], id === 'bot-1')

    botsStore.applyBotsSnapshot({ bots: [bot1, bot2], order: ['bot-1', 'bot-2'], seededDefault: true })
    await botsStore.refreshBotActivity('bot-1')

    // 1. Pause Bot optimistically flips paused=true in 0ms and rolls back on failure
    let rejectUpdate!: (err: Error) => void
    botsApi.update = () =>
      new Promise((_, rej) => {
        rejectUpdate = rej
      })
    const pausePromise = botsStore.updateBotProfile({ id: 'bot-1', paused: true })
    expect(botsStore.findBotById('bot-1')?.paused).toBe(true)

    rejectUpdate(new Error('更新暂停状态失败'))
    await expectRejectionMessage(pausePromise, '更新暂停状态失败')
    expect(botsStore.findBotById('bot-1')?.paused).toBe(false)

    // 2. Reorder Bots optimistically reorders in 0ms and rolls back on failure
    let rejectReorder!: (err: Error) => void
    botsApi.reorder = () =>
      new Promise((_, rej) => {
        rejectReorder = rej
      })
    const reorderPromise = botsStore.reorderBotsList(['bot-2', 'bot-1'])
    expect(botsStore.getBotsState().bots.map(b => b.id)).toEqual(['bot-2', 'bot-1'])

    rejectReorder(new Error('保存排序失败'))
    await expectRejectionMessage(reorderPromise, '保存排序失败')
    expect(botsStore.getBotsState().bots.map(b => b.id)).toEqual(['bot-1', 'bot-2'])

    // 3. stopBotLookRun optimistically flips running=false in 0ms and rolls back on failure
    let rejectStopLook!: (err: Error) => void
    botsApi.stopLook = () =>
      new Promise((_, rej) => {
        rejectStopLook = rej
      })
    expect(botsStore.getBotsState().activityByBotId['bot-1']?.upNext?.state.running).toBe(true)
    const stopPromise = botsStore.stopBotLookRun('bot-1')
    expect(botsStore.getBotsState().activityByBotId['bot-1']?.upNext?.state.running).toBe(false)

    rejectStopLook(new Error('停止巡检失败'))
    await expectRejectionMessage(stopPromise, '停止巡检失败')
    expect(botsStore.getBotsState().activityByBotId['bot-1']?.upNext?.state.running).toBe(true)

    // 4. Right panel markup has no forbidden tooltips
    botsStore.syncBotPanelSurfaceState('bot-items', true)
    const html = renderToStaticMarkup(<BotRightPanelModule.BotRightPanel />)
    expect(html).toContain('交由它执行')
    expect(html).toContain('data-suggestion-action="start"')
    expect(html).not.toContain(' title=')
    expect(html).not.toContain('data-klaus-tip')
  })
})
