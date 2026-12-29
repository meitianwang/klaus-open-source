import { describe, expect, test } from 'bun:test'
import {
  DISPLAY_METRICS_CHANGED_EVENT,
  FLOATING_ROOT_ID,
  autoUpdateFloating,
  computeFloatingPosition,
  ensureFloatingRoot,
  installDisplayMetricsBridge,
  isInsideFloatingTarget,
  snapCeilToDevicePixel,
  snapFloorToDevicePixel,
  snapToDevicePixel,
  watchDevicePixelRatio,
} from './floating-position'

const SEVEN_DPRS = [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5] as const

describe('device-pixel snapping across 100%-250% DPI', () => {
  test('snaps fractional coordinates to exact physical pixel boundaries with error <= 1/dpr', () => {
    const samples = [0, 7.13, 13.3333, 128.499, 341.714285, 1023.8888, 1919.6]
    for (const dpr of SEVEN_DPRS) {
      for (const value of samples) {
        const snapped = snapToDevicePixel(value, dpr)
        const floored = snapFloorToDevicePixel(value, dpr)
        const ceiled = snapCeilToDevicePixel(value, dpr)

        expect(Math.abs(snapped - value)).toBeLessThanOrEqual(0.5 / dpr + 1e-9)
        expect(Math.abs(Math.round(snapped * dpr) - snapped * dpr)).toBeLessThan(1e-9)
        expect(floored).toBeLessThanOrEqual(value + 1e-9)
        expect(Math.abs(value - floored)).toBeLessThanOrEqual(1 / dpr + 1e-9)
        expect(ceiled).toBeGreaterThanOrEqual(value - 1e-9)
        expect(Math.abs(ceiled - value)).toBeLessThanOrEqual(1 / dpr + 1e-9)
      }
    }
  })
})

describe('computeFloatingPosition', () => {
  test('places below anchor and snaps coordinates across all 7 DPI scales', () => {
    for (const dpr of SEVEN_DPRS) {
      const vw = Math.round(2560 / dpr)
      const vh = Math.round(1440 / dpr)
      const result = computeFloatingPosition({
        anchorRect: { left: 120.33, top: 200.44, right: 320.67, bottom: 232.77, width: 200.34, height: 32.33 },
        panelSize: { width: 240.25, height: 180.5 },
        viewportWidth: vw,
        viewportHeight: vh,
        placement: 'bottom',
        align: 'start',
        offset: 6,
        margin: 8,
        dpr,
      })

      expect(result.placement).toBe('bottom')
      expect(result.left).toBeGreaterThanOrEqual(8)
      expect(result.top).toBeGreaterThanOrEqual(232.77)
      expect(result.left + 240.25).toBeLessThanOrEqual(vw - 8 + 1 / dpr)
      expect(Math.abs(Math.round(result.left * dpr) - result.left * dpr)).toBeLessThan(1e-9)
      expect(Math.abs(Math.round(result.top * dpr) - result.top * dpr)).toBeLessThan(1e-9)
    }
  })

  test('flips above when space below is insufficient and more room exists above', () => {
    const result = computeFloatingPosition({
      anchorRect: { left: 100, top: 500, right: 260, bottom: 532, width: 160, height: 32 },
      panelSize: { width: 220, height: 240 },
      viewportWidth: 1024,
      viewportHeight: 576,
      placement: 'bottom',
      align: 'start',
      offset: 6,
      margin: 8,
      dpr: 1.5,
    })

    expect(result.placement).toBe('top')
    expect(result.top).toBeLessThan(500)
    expect(result.top).toBeGreaterThanOrEqual(8)
  })

  test('respects flip hysteresis to avoid oscillation near boundary height', () => {
    // Space below: 600 - 8 - (360 + 6) = 226. Space above: 328 - 8 - 6 = 314.
    // Panel height is 232 (overflows below by only 6px, within 16px hysteresis).
    // When previousPlacement is 'bottom', hysteresis keeps it at 'bottom' with clipped maxHeight.
    const held = computeFloatingPosition({
      anchorRect: { left: 100, top: 328, right: 260, bottom: 360, width: 160, height: 32 },
      panelSize: { width: 200, height: 232 },
      viewportWidth: 1200,
      viewportHeight: 600,
      placement: 'bottom',
      previousPlacement: 'bottom',
      flipHysteresis: 16,
      offset: 6,
      margin: 8,
      dpr: 1.25,
    })
    expect(held.placement).toBe('bottom')
    expect(held.maxHeight).toBeLessThanOrEqual(226)

    // When overflow exceeds hysteresis (panel height 280 -> 54px overflow > 16px), it flips to top.
    const flipped = computeFloatingPosition({
      anchorRect: { left: 100, top: 328, right: 260, bottom: 360, width: 160, height: 32 },
      panelSize: { width: 200, height: 280 },
      viewportWidth: 1200,
      viewportHeight: 600,
      placement: 'bottom',
      previousPlacement: 'bottom',
      flipHysteresis: 16,
      offset: 6,
      margin: 8,
      dpr: 1.25,
    })
    expect(flipped.placement).toBe('top')
  })

  test('constrains maxHeight on short 250% DPI viewport (489px high)', () => {
    const result = computeFloatingPosition({
      anchorRect: { left: 40, top: 200, right: 240, bottom: 232, width: 200, height: 32 },
      panelSize: { width: 240, height: 420 },
      viewportWidth: 1024,
      viewportHeight: 489,
      placement: 'bottom',
      align: 'start',
      offset: 6,
      margin: 8,
      dpr: 2.5,
    })

    // Below space: 489 - 8 - 238 = 243px; above space: 200 - 8 - 6 = 186px -> stays bottom, maxHeight <= 243.
    expect(result.placement).toBe('bottom')
    expect(result.maxHeight).toBeLessThanOrEqual(243)
    expect(result.maxHeight).toBeGreaterThanOrEqual(180)
    expect(result.top + result.maxHeight).toBeLessThanOrEqual(489 - 8 + 1 / 2.5)
  })

  test('avoids right-side native overlay inset via viewportRight', () => {
    const result = computeFloatingPosition({
      anchorRect: { left: 680, top: 100, right: 780, bottom: 132, width: 100, height: 32 },
      panelSize: { width: 240, height: 120 },
      viewportWidth: 1400,
      viewportHeight: 900,
      viewportRight: 800,
      placement: 'bottom',
      align: 'start',
      offset: 6,
      margin: 8,
      dpr: 1.25,
    })

    expect(result.left + 240).toBeLessThanOrEqual(800 - 8 + 1e-6)
  })

  test('flips right-placed submenu to left when colliding with viewportRight', () => {
    const result = computeFloatingPosition({
      anchorRect: { left: 620, top: 120, right: 770, bottom: 152, width: 150, height: 32 },
      panelSize: { width: 200, height: 140 },
      viewportWidth: 1200,
      viewportHeight: 800,
      viewportRight: 800,
      placement: 'right',
      align: 'start',
      offset: 4,
      margin: 8,
      dpr: 1.75,
    })

    expect(result.placement).toBe('left')
    expect(result.left + 200).toBeLessThanOrEqual(620 - 4 + 1 / 1.75)
  })
})

describe('DOM helpers & autoUpdateFloating invariants', () => {
  function makeMockNode(id?: string) {
    const children: any[] = []
    const style: Record<string, string> = {}
    const attrs = new Map<string, string>()
    const node: any = {
      id: id ?? '',
      tagName: 'DIV',
      parentElement: null as any,
      isConnected: true,
      style,
      dataset: {} as Record<string, string>,
      children,
      offsetWidth: 200,
      offsetHeight: 150,
      rect: { left: 100, top: 100, right: 300, bottom: 132, width: 200, height: 32 },
      getBoundingClientRect() { return this.rect },
      appendChild(child: any) {
        if (child.parentElement) {
          const idx = child.parentElement.children.indexOf(child)
          if (idx >= 0) child.parentElement.children.splice(idx, 1)
        }
        child.parentElement = this
        children.push(child)
        return child
      },
      contains(target: any) {
        if (target === this) return true
        return children.some(c => c === target || c.contains?.(target))
      },
      setAttribute(k: string, v: string) { attrs.set(k, v) },
      getAttribute(k: string) { return attrs.get(k) ?? null },
    }
    return node
  }

  function makeMockEnv(initialDpr = 1.25) {
    const winListeners = new Map<string, Set<(...args: any[]) => void>>()
    const mqlListeners = new Set<() => void>()
    const body = makeMockNode('body')
    let floatingRoot: any = null
    let dpr = initialDpr
    const doc: any = {
      body,
      documentElement: makeMockNode('html'),
      getElementById(id: string) {
        return id === FLOATING_ROOT_ID ? floatingRoot : null
      },
      createElement(_tag: string) {
        const el = makeMockNode()
        return el
      },
    }
    const origAppend = body.appendChild.bind(body)
    body.appendChild = (child: any) => {
      if (child.id === FLOATING_ROOT_ID) floatingRoot = child
      return origAppend(child)
    }
    const win: any = {
      innerWidth: 1280,
      innerHeight: 720,
      get devicePixelRatio() { return dpr },
      setDevicePixelRatio(next: number) {
        dpr = next
        for (const fn of [...mqlListeners]) fn()
      },
      document: doc,
      getComputedStyle: () => ({
        maxHeight: 'none',
        maxWidth: 'none',
        minWidth: '0px',
        width: 'auto',
        getPropertyValue: () => '',
      }),
      addEventListener(type: string, fn: (...args: any[]) => void) {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type)!.add(fn)
      },
      removeEventListener(type: string, fn: (...args: any[]) => void) {
        winListeners.get(type)?.delete(fn)
      },
      dispatchEvent(ev: { type: string; target?: any; detail?: any }) {
        for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev)
        return true
      },
      matchMedia(_query: string) {
        return {
          matches: true,
          addEventListener(_type: string, fn: () => void) { mqlListeners.add(fn) },
          removeEventListener(_type: string, fn: () => void) { mqlListeners.delete(fn) },
        }
      },
    }
    doc.defaultView = win
    return { doc, win, body }
  }

  test('ensureFloatingRoot creates a pristine singleton container at end of body', () => {
    const { doc, body } = makeMockEnv(1.5)
    const first = ensureFloatingRoot(doc)!
    const second = ensureFloatingRoot(doc)!
    expect(first).toBe(second)
    expect(first.id).toBe(FLOATING_ROOT_ID)
    expect(body.children[body.children.length - 1]).toBe(first)
    expect(first.style.pointerEvents).toBe('none')
    expect(first.style.transform).toBe('none')
    expect(first.style.backdropFilter).toBe('none')
  })

  test('isInsideFloatingTarget recognizes both trigger and portaled panel', () => {
    const trigger = makeMockNode('trigger')
    const triggerChild = makeMockNode('trigger-child')
    trigger.appendChild(triggerChild)
    const panel = makeMockNode('panel')
    const panelOption = makeMockNode('panel-opt')
    panel.appendChild(panelOption)
    const outside = makeMockNode('outside')

    expect(isInsideFloatingTarget(triggerChild, trigger, panel)).toBe(true)
    expect(isInsideFloatingTarget(panelOption, trigger, panel)).toBe(true)
    expect(isInsideFloatingTarget(outside, trigger, panel)).toBe(false)
  })

  test('autoUpdateFloating ignores scroll events originating inside the panel itself', () => {
    const { doc, win } = makeMockEnv(1.25)
    const root = ensureFloatingRoot(doc)!
    const anchor = makeMockNode('anchor')
    anchor.ownerDocument = doc
    const panel = makeMockNode('panel')
    panel.ownerDocument = doc
    panel.rect = { left: 0, top: 0, right: 200, bottom: 160, width: 200, height: 160 }
    const innerList = makeMockNode('list')
    panel.appendChild(innerList)
    root.appendChild(panel)

    let scrollCallbacks = 0
    const handle = autoUpdateFloating(anchor, panel, {
      placement: 'bottom',
      scrollBehavior: 'close',
      onAnchorScroll: () => { scrollCallbacks += 1 },
      settleWindowMs: 0,
    })

    // Scrolling inside the floating panel must NEVER trigger onAnchorScroll.
    win.dispatchEvent({ type: 'scroll', target: innerList })
    expect(scrollCallbacks).toBe(0)

    // Scrolling an ancestor of the anchor DOES trigger onAnchorScroll.
    const externalScroller = makeMockNode('page')
    externalScroller.appendChild(anchor)
    win.dispatchEvent({ type: 'scroll', target: externalScroller })
    expect(scrollCallbacks).toBe(1)

    handle.dispose()
  })

  test('watchDevicePixelRatio reacts to chained dppx changes and host display-metrics events', () => {
    const { win } = makeMockEnv(1.25)
    let count = 0
    const stop = watchDevicePixelRatio(() => { count += 1 }, win)

    win.setDevicePixelRatio(1.75)
    expect(count).toBe(1)

    win.setDevicePixelRatio(2.25)
    expect(count).toBe(2)

    win.dispatchEvent({ type: DISPLAY_METRICS_CHANGED_EVENT, detail: { scaleFactor: 2.5 } })
    expect(count).toBe(3)

    stop()
    win.setDevicePixelRatio(1.0)
    expect(count).toBe(3)
  })

  test('installDisplayMetricsBridge forwards host push channel to window DOM event', () => {
    const { win } = makeMockEnv(1.25)
    let hostCallback: ((payload: any) => void) | null = null
    let unsubscribed = false
    win.klaus = {
      on: {
        appDisplayMetricsChanged(cb: (payload: any) => void) {
          hostCallback = cb
          return () => { unsubscribed = true }
        },
      },
    }
    const received: any[] = []
    win.addEventListener(DISPLAY_METRICS_CHANGED_EVENT, (ev: any) => received.push(ev.detail))

    const dispose = installDisplayMetricsBridge(win)
    expect(hostCallback).not.toBeNull()
    hostCallback!({ scaleFactor: 1.5, reason: 'display-metrics-changed' })
    expect(received).toEqual([{ scaleFactor: 1.5, reason: 'display-metrics-changed' }])

    dispose()
    expect(unsubscribed).toBe(true)
  })
})
