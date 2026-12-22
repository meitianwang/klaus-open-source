import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  attachScrollToTopButton,
  SCROLL_TO_TOP_MIN_OFFSET_PX,
  SCROLL_TO_TOP_MIN_OVERFLOW_PX,
  shouldShowScrollToTop,
} from './scroll-to-top'
import { TranscriptScrollController } from '../transcript-scroll-controller'

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const INDEX_HTML = readFileSync(resolve(DESKTOP_ROOT, 'frontend/index.html'), 'utf8')
const STYLES_CSS = readFileSync(resolve(DESKTOP_ROOT, 'frontend/css/styles.css'), 'utf8')

function createMockElement(initial: { scrollHeight?: number; clientHeight?: number; scrollTop?: number } = {}) {
  const listeners = new Map<string, Set<EventListener>>()
  const attrs = new Map<string, string>()
  const classes = new Set<string>()
  const el: any = {
    isConnected: true,
    scrollHeight: initial.scrollHeight ?? 2400,
    clientHeight: initial.clientHeight ?? 600,
    scrollTop: initial.scrollTop ?? 0,
    tabIndex: -1,
    style: {},
    classList: {
      toggle: (name: string, force?: boolean) => {
        const next = force === undefined ? !classes.has(name) : Boolean(force)
        if (next) classes.add(name)
        else classes.delete(name)
        return next
      },
      contains: (name: string) => classes.has(name),
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
    },
    setAttribute: (name: string, value: string) => attrs.set(name, value),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    removeAttribute: (name: string) => attrs.delete(name),
    hasAttribute: (name: string) => attrs.has(name),
    addEventListener: (type: string, fn: EventListener, options?: AddEventListenerOptions) => {
      if (options?.signal?.aborted) return
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
      options?.signal?.addEventListener('abort', () => set?.delete(fn), { once: true })
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent: (event: { type: string }) => {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event as Event)
      return true
    },
    scrollTo: (opts: { top?: number }) => {
      if (typeof opts?.top === 'number') el.scrollTop = opts.top
    },
  }
  return el
}

describe('shouldShowScrollToTop', () => {
  test('stays hidden on short conversations and near the top of long conversations', () => {
    expect(shouldShowScrollToTop({ scrollTop: 300, scrollHeight: 900, clientHeight: 600 })).toBe(false)
    expect(shouldShowScrollToTop({
      scrollTop: SCROLL_TO_TOP_MIN_OFFSET_PX - 1,
      scrollHeight: 3000,
      clientHeight: 600,
    })).toBe(false)
    expect(shouldShowScrollToTop({ scrollTop: 900, scrollHeight: 3000, clientHeight: 600, visible: false })).toBe(false)
    expect(shouldShowScrollToTop({ scrollTop: 900, scrollHeight: 3000, clientHeight: 0 })).toBe(false)
  })

  test('excludes synthetic trailing response spacer from real content overflow', () => {
    // 1400 total height with 600 viewport looks like 800 overflow, but 500px is spacer -> only 300px real overflow.
    expect(shouldShowScrollToTop({
      scrollTop: 500,
      scrollHeight: 1400,
      clientHeight: 600,
      spacerHeightPx: 500,
    })).toBe(false)
  })

  test('appears when real content is long and viewport is scrolled past threshold', () => {
    expect(shouldShowScrollToTop({
      scrollTop: SCROLL_TO_TOP_MIN_OFFSET_PX,
      scrollHeight: 600 + SCROLL_TO_TOP_MIN_OVERFLOW_PX,
      clientHeight: 600,
    })).toBe(true)
    // Tall viewport scales thresholds cleanly with viewport height.
    expect(shouldShowScrollToTop({ scrollTop: 550, scrollHeight: 2600, clientHeight: 1200 })).toBe(false)
    expect(shouldShowScrollToTop({ scrollTop: 650, scrollHeight: 2600, clientHeight: 1200 })).toBe(true)
  })
})

describe('attachScrollToTopButton', () => {
  let prevLang: any
  let prevWindow: any
  let prevDocument: any

  beforeEach(() => {
    prevWindow = (globalThis as any).window
    prevDocument = (globalThis as any).document
    if (!prevWindow) (globalThis as any).window = { addEventListener: () => {}, removeEventListener: () => {} }
    if (!prevDocument) (globalThis as any).document = { addEventListener: () => {}, removeEventListener: () => {}, hidden: false }
    prevLang = (globalThis as any).window.currentLang
    ;(globalThis as any).window.currentLang = 'zh'
  })

  afterEach(() => {
    if (prevWindow) {
      ;(globalThis as any).window.currentLang = prevLang
    } else {
      delete (globalThis as any).window
    }
    if (prevDocument === undefined) {
      delete (globalThis as any).document
    } else {
      ;(globalThis as any).document = prevDocument
    }
  })

  test('coexists with scroll-to-bottom, scrolls to top, detaches streaming follow, and sets no hover tooltip', () => {
    const scrollEl = createMockElement({ scrollHeight: 3200, clientHeight: 640, scrollTop: 1400 })
    const bottomBtn = createMockElement()
    const topBtn = createMockElement()
    topBtn.setAttribute('title', 'stale')
    topBtn.setAttribute('data-klaus-tip', 'stale')

    const controller = new TranscriptScrollController({
      scrollEl,
      floatButton: bottomBtn,
      responseSpacer: true,
    })
    const handle = attachScrollToTopButton({
      controller,
      button: topBtn,
      prefersReducedMotion: () => true,
    })

    try {
      // Mid-conversation: both scroll-to-bottom and scroll-to-top are visible without conflict.
      scrollEl.dispatchEvent({ type: 'scroll' })
      expect(topBtn.classList.contains('visible')).toBe(true)
      expect(topBtn.getAttribute('aria-hidden')).toBe('false')
      expect(topBtn.tabIndex).toBe(0)
      expect(topBtn.getAttribute('aria-label')).toBe('回到顶部')
      expect(topBtn.hasAttribute('title')).toBe(false)
      expect(topBtn.hasAttribute('data-klaus-tip')).toBe(false)
      expect(bottomBtn.classList.contains('visible')).toBe(true)

      // Clicking scroll-to-top detaches follow and moves smoothly/instantly to scrollTop=0.
      topBtn.dispatchEvent({ type: 'click' })
      expect(scrollEl.scrollTop).toBe(0)
      expect(controller.shouldFollowContentGrowth()).toBe(false)
      expect(topBtn.classList.contains('visible')).toBe(false)
      expect(topBtn.getAttribute('aria-hidden')).toBe('true')
      expect(topBtn.tabIndex).toBe(-1)
      expect(bottomBtn.classList.contains('visible')).toBe(true)
    } finally {
      handle.destroy()
      controller.destroy()
    }
  })

  test('markup and styles place #scroll-to-top cleanly beside #scroll-to-bottom without hover tooltips', () => {
    const wrapperStart = INDEX_HTML.search(/<div\b[^>]*\bid="input-wrapper"[^>]*>/)
    const bottomIdx = INDEX_HTML.indexOf('<button id="scroll-to-bottom"', wrapperStart)
    const topIdx = INDEX_HTML.indexOf('<button id="scroll-to-top"', wrapperStart)
    const railIdx = INDEX_HTML.indexOf('<div class="composer-activity-rail">', wrapperStart)
    expect(topIdx).toBeGreaterThan(bottomIdx)
    expect(topIdx).toBeLessThan(railIdx)

    const topButtonMarkup = INDEX_HTML.slice(topIdx, INDEX_HTML.indexOf('</button>', topIdx))
    expect(topButtonMarkup).not.toContain('title=')
    expect(topButtonMarkup).not.toContain('data-klaus-tip')
    expect(topButtonMarkup).toContain('aria-label=')

    const topRuleStart = STYLES_CSS.indexOf('#scroll-to-top, :is(#side-scroll-to-top, #left-side-scroll-to-top) {')
    expect(topRuleStart).toBeGreaterThan(-1)
    const topRule = STYLES_CSS.slice(topRuleStart, STYLES_CSS.indexOf('}', topRuleStart))
    expect(topRule).toContain('position: absolute')
    expect(topRule).toContain('bottom: 100%')
    expect(topRule).toContain('right: 16px')
  })
})
