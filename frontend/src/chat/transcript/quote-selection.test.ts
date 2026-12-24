// 选区收口决策契约：三击/拖拽过冲让选区一端越出可引用消息时，引用浮层必须
// 把越界端收口回消息内而不是整条丢弃（选中答案最后一段必然越进下方改动卡片）。
// decideSelectionClamp 只做身份比较，用桩元素即可钉住全部五态。
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

let decideSelectionClamp: typeof import('./quote-selection').decideSelectionClamp
let resolveQuotableSelection: typeof import('./quote-selection').resolveQuotableSelection
let previousWindow: unknown
beforeAll(async () => {
  previousWindow = (globalThis as any).window
  ;(globalThis as any).window = previousWindow ?? { addEventListener() {}, removeEventListener() {} }
  ;({ decideSelectionClamp, resolveQuotableSelection } = await import('./quote-selection'))
})
afterAll(() => { (globalThis as any).window = previousWindow })

const STYLES_CSS = readFileSync(fileURLToPath(new URL('../../../css/styles.css', import.meta.url)), 'utf8')

const stub = (name: string) => ({ name }) as unknown as Element

describe('decideSelectionClamp', () => {
  test('起止同一条消息保持原选区', () => {
    const msg = stub('msg')
    expect(decideSelectionClamp(msg, msg)).toBe('keep')
  })

  test('仅起点在消息内收口终点', () => {
    expect(decideSelectionClamp(stub('msg'), null)).toBe('clamp-end')
  })

  test('仅终点在消息内收口起点', () => {
    expect(decideSelectionClamp(null, stub('msg'))).toBe('clamp-start')
  })

  test('两端都不在消息内拒绝', () => {
    expect(decideSelectionClamp(null, null)).toBe('reject')
  })

  test('跨两条消息拒绝', () => {
    expect(decideSelectionClamp(stub('a'), stub('b'))).toBe('reject')
  })
})

describe('resolveQuotableSelection with custom selector and strict single-bubble mode', () => {
  function makeMockEnv(startBubble: Element | null, endBubble: Element | null, text = 'quoted snippet') {
    const bubbles = new Set<Element>([startBubble, endBubble].filter(Boolean) as Element[])
    const makeNode = (owner: Element | null) => ({
      parentElement: {
        closest: (selector: string) => (selector === '[data-bot-group-quotable="true"]' ? owner : null),
      },
    })
    const rect = { left: 100, top: 80, width: 120, height: 18, right: 220, bottom: 98 } as DOMRect
    const range = {
      startContainer: makeNode(startBubble),
      endContainer: makeNode(endBubble),
      getClientRects: () => [rect],
    }
    const selection = {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => range,
      toString: () => text,
    }
    const container = {
      contains: (el: Element) => bubbles.has(el),
      ownerDocument: {
        defaultView: {
          getSelection: () => selection,
        },
      },
    } as unknown as HTMLElement
    return { container, rect }
  }

  test('resolves selection strictly within a single custom quotable bubble and returns sourceEl', () => {
    const bubbleA = stub('bubble-a')
    const { container } = makeMockEnv(bubbleA, bubbleA, '  Single bubble excerpt  ')
    const result = resolveQuotableSelection(container, {
      selector: '[data-bot-group-quotable="true"]',
      clamp: true,
      strictSingleQuotable: true,
    })
    expect(result).not.toBeNull()
    expect(result?.text).toBe('Single bubble excerpt')
    expect(result?.sourceEl).toBe(bubbleA)
  })

  test('rejects cross-bubble selection in strictSingleQuotable mode', () => {
    const bubbleA = stub('bubble-a')
    const bubbleB = stub('bubble-b')
    const { container } = makeMockEnv(bubbleA, bubbleB, 'Spans across two bubbles')
    const result = resolveQuotableSelection(container, {
      selector: '[data-bot-group-quotable="true"]',
      clamp: true,
      strictSingleQuotable: true,
    })
    expect(result).toBeNull()
  })

  test('rejects stray endpoint outside quotable bubble when strictSingleQuotable is true', () => {
    const bubbleA = stub('bubble-a')
    const { container } = makeMockEnv(bubbleA, null, 'Overshot into neighbor chrome')
    const result = resolveQuotableSelection(container, {
      selector: '[data-bot-group-quotable="true"]',
      clamp: true,
      strictSingleQuotable: true,
    })
    expect(result).toBeNull()
  })
})

// 滚动容器不吃全局 focus-visible 兜底描边：否则选完文字按任意键，转录列整框
// 2px 描边的底边正好压在输入卡顶边上，读作一条凭空的全宽横线。
describe('scroll container focus outline', () => {
  test('transcript columns opt out of the focus-visible floor', () => {
    const start = STYLES_CSS.indexOf('#messages:focus-visible')
    expect(start).toBeGreaterThanOrEqual(0)
    const end = STYLES_CSS.indexOf('}', start)
    const rule = STYLES_CSS.slice(start, end)
    expect(rule).toContain(':is(#side-messages, #left-side-messages):focus-visible')
    expect(rule).toContain('outline: none;')
  })
})
