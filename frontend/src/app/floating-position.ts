// Unified floating overlay root, device-pixel-snapped geometry solver, and
// lifecycle auto-updater for menus, dropdowns, popovers, pickers, and tooltips.
//
// Portaling floating surfaces into `#klaus-floating-root` at the end of
// `document.body` detaches them from transformed/filtered/scrolling ancestors
// (entrance animations, modal backdrops, overflow-clipped containers) so
// `position: fixed` always resolves against the true viewport across every
// display scale factor (100%–250%).
import { effectiveViewportRight } from './native-overlay-inset'

export const FLOATING_ROOT_ID = 'klaus-floating-root'
export const DISPLAY_METRICS_CHANGED_EVENT = 'klaus:display-metrics-changed'

export type FloatingPlacement = 'bottom' | 'top' | 'left' | 'right'
export type FloatingAlign = 'start' | 'center' | 'end'

export interface RectLike {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface SizeLike {
  width: number
  height: number
}

export interface FloatingComputeInput {
  anchorRect: RectLike
  panelSize: SizeLike
  viewportWidth: number
  viewportHeight: number
  viewportLeft?: number
  viewportTop?: number
  viewportRight?: number
  placement?: FloatingPlacement
  align?: FloatingAlign
  offset?: number
  margin?: number
  dpr?: number
  previousPlacement?: FloatingPlacement | null
  flipHysteresis?: number
  maxHeightCap?: number | null
  minUsableHeight?: number
  flip?: boolean
  minWidth?: number | null
}

export interface FloatingComputeResult {
  left: number
  top: number
  placement: FloatingPlacement
  maxHeight: number
  availableHeight: number
  availableWidth: number
}

export interface FloatingPositionOptions {
  placement?: FloatingPlacement
  align?: FloatingAlign
  offset?: number
  margin?: number
  flip?: boolean
  flipHysteresis?: number
  previousPlacement?: FloatingPlacement | null
  matchAnchorWidth?: boolean
  minWidth?: number
  maxWidth?: number
  maxHeightCap?: number | null
  constrainHeight?: boolean
  minUsableHeight?: number
  respectNativeOverlayInset?: boolean
}

export interface FloatingAutoUpdateOptions extends FloatingPositionOptions {
  /**
   * How to react when an ancestor container of `anchor` scrolls:
   * - `'reposition'` (default): keep the floating element glued to `anchor`.
   * - `'close'`: invoke `onAnchorScroll` (or `onDisconnect`) instead of repositioning.
   * Scrolls inside `panel` itself are ALWAYS ignored.
   */
  scrollBehavior?: 'reposition' | 'close'
  onAnchorScroll?: () => void
  onDisconnect?: () => void
  onDisplayMetricsChange?: () => void
  onPosition?: (result: FloatingComputeResult) => void
  /**
   * Short animation settle window (ms) during which a rAF check watches both
   * `anchor` and `panel` rects and stops automatically once stable. Set to 0 to
   * disable the animation settle loop.
   */
  settleWindowMs?: number
}

export interface FloatingAutoUpdateHandle {
  update: () => FloatingComputeResult | null
  dispose: () => void
}

export interface FloatingPointOptions {
  offset?: number
  margin?: number
  align?: FloatingAlign
  placement?: FloatingPlacement
  maxHeightCap?: number | null
  constrainHeight?: boolean
  respectNativeOverlayInset?: boolean
}

function defaultWindow(): Window | undefined {
  return typeof window === 'undefined' ? undefined : window
}

export function currentDevicePixelRatio(win: Window | undefined = defaultWindow()): number {
  const raw = win?.devicePixelRatio
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 1
}

export function snapToDevicePixel(value: number, dpr = currentDevicePixelRatio()): number {
  if (!Number.isFinite(value)) return 0
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  return Math.round(value * scale) / scale
}

export function snapFloorToDevicePixel(value: number, dpr = currentDevicePixelRatio()): number {
  if (!Number.isFinite(value)) return 0
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  return Math.floor(value * scale) / scale
}

export function snapCeilToDevicePixel(value: number, dpr = currentDevicePixelRatio()): number {
  if (!Number.isFinite(value)) return 0
  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  return Math.ceil(value * scale) / scale
}

/**
 * Lazily creates (or reuses) the pristine top-level floating container at the
 * end of `document.body`. It carries no transform, filter, backdrop-filter, or
 * contain rules, sits above modals/drawers, and leaves empty space click-through.
 */
export function ensureFloatingRoot(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): HTMLDivElement | null {
  if (!doc || !doc.body) return null
  const existing = doc.getElementById(FLOATING_ROOT_ID)
  if (existing && existing.tagName === 'DIV') {
    if (existing.parentElement !== doc.body) {
      doc.body.appendChild(existing)
    }
    return existing as HTMLDivElement
  }
  const root = doc.createElement('div')
  root.id = FLOATING_ROOT_ID
  root.dataset.klausFloatingRoot = 'true'
  root.style.position = 'fixed'
  root.style.inset = '0'
  root.style.zIndex = '10060'
  root.style.pointerEvents = 'none'
  root.style.transform = 'none'
  root.style.filter = 'none'
  root.style.backdropFilter = 'none'
  root.style.contain = 'none'
  doc.body.appendChild(root)
  return root
}

/** Returns true if `target` is contained within any of the supplied elements. */
export function isInsideFloatingTarget(
  target: EventTarget | null,
  ...elements: Array<Node | null | undefined>
): boolean {
  if (!target) return false
  if (typeof Node !== 'undefined' && !(target instanceof Node)) return false
  for (const el of elements) {
    if (el && el.contains(target as Node)) return true
  }
  return false
}

function chooseAxisPlacement(
  preferred: 'bottom' | 'top' | 'left' | 'right',
  opposite: 'bottom' | 'top' | 'left' | 'right',
  availPreferred: number,
  availOpposite: number,
  neededSize: number,
  previous: FloatingPlacement | null | undefined,
  hysteresis: number,
  minUsable: number,
  allowFlip: boolean,
): FloatingPlacement {
  if (!allowFlip) return preferred
  const h = Math.max(0, hysteresis)
  if (previous === preferred) {
    if (availPreferred >= neededSize) return preferred
    if (availPreferred + h >= neededSize && availPreferred >= minUsable) return preferred
    if (availOpposite > availPreferred + h) return opposite
    if (availPreferred < minUsable && availOpposite > availPreferred) return opposite
    return preferred
  }
  if (previous === opposite) {
    if (availPreferred >= neededSize + h) return preferred
    if (availOpposite < neededSize && availPreferred > availOpposite + h) return preferred
    if (availOpposite < minUsable && availPreferred > availOpposite) return preferred
    return opposite
  }
  if (availPreferred >= neededSize || availPreferred >= availOpposite) return preferred
  return opposite
}

/**
 * Pure floating geometry solver. Uses floating-point rects throughout, applies
 * flip hysteresis, computes short-viewport `maxHeight`, respects the uncovered
 * right boundary, and snaps coordinates to exact device pixels.
 */
export function computeFloatingPosition(input: FloatingComputeInput): FloatingComputeResult {
  const {
    anchorRect,
    panelSize,
    viewportWidth,
    viewportHeight,
    viewportLeft = 0,
    viewportTop = 0,
    viewportRight = viewportLeft + viewportWidth,
    placement = 'bottom',
    align = 'start',
    offset = 4,
    margin = 8,
    dpr = 1,
    previousPlacement = null,
    flipHysteresis = 16,
    maxHeightCap = null,
    minUsableHeight = 96,
    flip = true,
    minWidth = null,
  } = input

  const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1
  const leftBound = viewportLeft + margin
  const topBound = viewportTop + margin
  const rightBound = Math.max(leftBound, Math.min(viewportLeft + viewportWidth, viewportRight) - margin)
  const bottomBound = Math.max(topBound, viewportTop + viewportHeight - margin)
  const availableWidth = Math.max(0, rightBound - leftBound)
  const fullAvailableHeight = Math.max(0, bottomBound - topBound)
  const cap = typeof maxHeightCap === 'number' && Number.isFinite(maxHeightCap) && maxHeightCap > 0
    ? maxHeightCap
    : null

  const naturalWidth = Math.max(0, panelSize.width, minWidth ?? 0)
  const effectiveWidth = availableWidth > 0 ? Math.min(naturalWidth, availableWidth) : naturalWidth
  const naturalHeight = Math.max(0, panelSize.height)
  const desiredHeight = cap !== null ? Math.min(naturalHeight, cap) : naturalHeight

  if (placement === 'left' || placement === 'right') {
    const availRight = Math.max(0, rightBound - (anchorRect.right + offset))
    const availLeft = Math.max(0, (anchorRect.left - offset) - leftBound)
    const opposite: FloatingPlacement = placement === 'right' ? 'left' : 'right'
    const availPref = placement === 'right' ? availRight : availLeft
    const availOpp = placement === 'right' ? availLeft : availRight
    const chosen = chooseAxisPlacement(
      placement,
      opposite,
      availPref,
      availOpp,
      effectiveWidth,
      previousPlacement,
      flipHysteresis,
      Math.min(minUsableHeight, effectiveWidth),
      flip,
    )

    const rawMaxHeight = cap !== null ? Math.min(fullAvailableHeight, cap) : fullAvailableHeight
    const maxHeight = snapFloorToDevicePixel(Math.max(0, rawMaxHeight), scale)
    const effectiveHeight = maxHeight > 0 ? Math.min(naturalHeight, maxHeight) : naturalHeight

    let rawLeft = chosen === 'right'
      ? anchorRect.right + offset
      : anchorRect.left - offset - effectiveWidth
    const maxLeft = Math.max(leftBound, rightBound - effectiveWidth)
    rawLeft = Math.max(leftBound, Math.min(rawLeft, maxLeft))

    let rawTop: number
    if (align === 'center') {
      rawTop = anchorRect.top + (anchorRect.height - effectiveHeight) / 2
    } else if (align === 'end') {
      rawTop = anchorRect.bottom - effectiveHeight
    } else {
      rawTop = anchorRect.top
    }
    const maxTop = Math.max(topBound, bottomBound - effectiveHeight)
    rawTop = Math.max(topBound, Math.min(rawTop, maxTop))

    const left = clampSnapped(rawLeft, leftBound, maxLeft, scale)
    const top = clampSnapped(rawTop, topBound, maxTop, scale)
    return {
      left,
      top,
      placement: chosen,
      maxHeight,
      availableHeight: fullAvailableHeight,
      availableWidth,
    }
  }

  // Vertical primary axis: 'bottom' or 'top'
  const availBelow = Math.max(0, bottomBound - (anchorRect.bottom + offset))
  const availAbove = Math.max(0, (anchorRect.top - offset) - topBound)
  const opposite: FloatingPlacement = placement === 'bottom' ? 'top' : 'bottom'
  const availPref = placement === 'bottom' ? availBelow : availAbove
  const availOpp = placement === 'bottom' ? availAbove : availBelow

  const chosen = chooseAxisPlacement(
    placement,
    opposite,
    availPref,
    availOpp,
    desiredHeight,
    previousPlacement,
    flipHysteresis,
    minUsableHeight,
    flip,
  )

  const sideAvailable = chosen === 'bottom' ? availBelow : availAbove
  // Fall back to full viewport height only if the chosen side has virtually no
  // space (e.g., anchor itself spans the viewport), so the panel stays usable.
  const usableVerticalRoom = sideAvailable >= Math.min(minUsableHeight, desiredHeight)
    ? sideAvailable
    : Math.max(sideAvailable, Math.min(fullAvailableHeight, desiredHeight))
  const rawMaxHeight = cap !== null ? Math.min(usableVerticalRoom, cap) : usableVerticalRoom
  const maxHeight = snapFloorToDevicePixel(Math.max(0, rawMaxHeight), scale)
  const effectiveHeight = maxHeight > 0 ? Math.min(naturalHeight, maxHeight) : naturalHeight

  let rawLeft: number
  if (align === 'end') {
    rawLeft = anchorRect.right - effectiveWidth
  } else if (align === 'center') {
    rawLeft = anchorRect.left + (anchorRect.width - effectiveWidth) / 2
  } else {
    rawLeft = anchorRect.left
  }
  const maxLeft = Math.max(leftBound, rightBound - effectiveWidth)
  rawLeft = Math.max(leftBound, Math.min(rawLeft, maxLeft))

  let rawTop = chosen === 'bottom'
    ? anchorRect.bottom + offset
    : anchorRect.top - offset - effectiveHeight
  const maxTop = Math.max(topBound, bottomBound - effectiveHeight)
  rawTop = Math.max(topBound, Math.min(rawTop, maxTop))

  const left = clampSnapped(rawLeft, leftBound, maxLeft, scale)
  const top = clampSnapped(rawTop, topBound, maxTop, scale)
  return {
    left,
    top,
    placement: chosen,
    maxHeight,
    availableHeight: sideAvailable,
    availableWidth,
  }
}

function clampSnapped(value: number, min: number, max: number, dpr: number): number {
  const minSnapped = snapCeilToDevicePixel(min, dpr)
  const maxSnapped = snapFloorToDevicePixel(max, dpr)
  const snapped = snapToDevicePixel(value, dpr)
  if (maxSnapped < minSnapped) return minSnapped
  return Math.max(minSnapped, Math.min(snapped, maxSnapped))
}

function readViewportMetrics(
  win: Window,
  anchorLeft: number,
  respectNativeOverlayInset: boolean,
): { left: number; top: number; width: number; height: number; right: number; dpr: number } {
  const dpr = currentDevicePixelRatio(win)
  const vv = win.visualViewport
  const hasVisualViewport = Boolean(vv && Number.isFinite(vv.width) && vv.width > 0 && Number.isFinite(vv.height) && vv.height > 0)
  const left = hasVisualViewport && Number.isFinite(vv!.offsetLeft) ? vv!.offsetLeft : 0
  const top = hasVisualViewport && Number.isFinite(vv!.offsetTop) ? vv!.offsetTop : 0
  const innerW = Number.isFinite(win.innerWidth) ? win.innerWidth : 0
  const innerH = Number.isFinite(win.innerHeight) ? win.innerHeight : 0
  const width = hasVisualViewport ? Math.min(innerW || vv!.width, vv!.width) : innerW
  const height = hasVisualViewport ? Math.min(innerH || vv!.height, vv!.height) : innerH
  const baseRight = left + width
  const right = respectNativeOverlayInset
    ? Math.min(baseRight, effectiveViewportRight(anchorLeft, win))
    : baseRight
  return { left, top, width, height, right, dpr }
}

function resolveCssNumericLimit(raw: string | undefined | null): number | null {
  if (!raw || raw === 'none') return null
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/**
 * Synchronously measures and places `panel` relative to `anchor` (or a virtual
 * `RectLike`) in a single pre-paint pass with zero first-frame jump.
 */
export function positionFloatingRect(
  anchorRect: RectLike,
  panel: HTMLElement,
  options: FloatingPositionOptions = {},
): FloatingComputeResult {
  const win = panel.ownerDocument?.defaultView ?? defaultWindow()
  const margin = options.margin ?? 8
  const respectNative = options.respectNativeOverlayInset !== false
  const vp = win
    ? readViewportMetrics(win, anchorRect.left, respectNative)
    : { left: 0, top: 0, width: 1280, height: 800, right: 1280, dpr: 1 }

  const prevVisibility = panel.style.visibility
  const hadHiddenVisibility = prevVisibility === 'hidden'
  const prevInlineMaxHeight = panel.style.maxHeight
  const inFloatingRoot = panel.parentElement?.id === FLOATING_ROOT_ID

  try {
    if (!hadHiddenVisibility) {
      panel.style.visibility = 'hidden'
    }

    // Clear inline maxHeight temporarily so we inspect the stylesheet's cap and
    // natural content height (otherwise a previous narrow viewport permanently
    // shrinks the panel even after the window grows).
    if (options.constrainHeight !== false) {
      panel.style.maxHeight = ''
    }

    const computed = typeof getComputedStyle === 'function' ? getComputedStyle(panel) : null
    const cssMaxWidth = resolveCssNumericLimit(computed?.maxWidth)
    const cssMaxHeight = resolveCssNumericLimit(computed?.maxHeight)

    const availableWidth = Math.max(0, Math.min(vp.left + vp.width, vp.right) - (vp.left + margin) - margin)
    let resolvedMinWidth: number | null = null
    if (options.matchAnchorWidth || (typeof options.minWidth === 'number' && options.minWidth > 0)) {
      const requestedFloor = Math.max(
        options.matchAnchorWidth ? anchorRect.width : 0,
        options.minWidth ?? 0,
      )
      let floor = requestedFloor
      if (cssMaxWidth !== null) floor = Math.min(floor, cssMaxWidth)
      if (typeof options.maxWidth === 'number' && options.maxWidth > 0) floor = Math.min(floor, options.maxWidth)
      if (availableWidth > 0) floor = Math.min(floor, availableWidth)
      resolvedMinWidth = snapCeilToDevicePixel(floor, vp.dpr)
      panel.style.minWidth = `${resolvedMinWidth}px`
    }

    // Park at (0, 0) while hidden so shrink-to-fit content near the right edge
    // is never squeezed before measuring its real width and height.
    panel.style.left = '0px'
    panel.style.top = '0px'
    panel.style.right = 'auto'
    panel.style.bottom = 'auto'

    const measuredRect = panel.getBoundingClientRect()
    const originX = inFloatingRoot ? 0 : measuredRect.left
    const originY = inFloatingRoot ? 0 : measuredRect.top
    const measuredWidth = measuredRect.width > 0 ? measuredRect.width : panel.offsetWidth
    const measuredHeight = measuredRect.height > 0 ? measuredRect.height : panel.offsetHeight

    let effectiveCap: number | null = null
    if (cssMaxHeight !== null && typeof options.maxHeightCap === 'number' && options.maxHeightCap > 0) {
      effectiveCap = Math.min(cssMaxHeight, options.maxHeightCap)
    } else if (typeof options.maxHeightCap === 'number' && options.maxHeightCap > 0) {
      effectiveCap = options.maxHeightCap
    } else if (cssMaxHeight !== null) {
      effectiveCap = cssMaxHeight
    }

    const result = computeFloatingPosition({
      anchorRect,
      panelSize: { width: measuredWidth, height: measuredHeight },
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      viewportLeft: vp.left,
      viewportTop: vp.top,
      viewportRight: vp.right,
      placement: options.placement ?? 'bottom',
      align: options.align ?? 'start',
      offset: options.offset ?? 4,
      margin,
      dpr: vp.dpr,
      previousPlacement: options.previousPlacement,
      flipHysteresis: options.flipHysteresis ?? 16,
      maxHeightCap: effectiveCap,
      minUsableHeight: options.minUsableHeight ?? 96,
      flip: options.flip !== false,
      minWidth: resolvedMinWidth,
    })

    panel.style.left = `${snapToDevicePixel(result.left - originX, vp.dpr)}px`
    panel.style.top = `${snapToDevicePixel(result.top - originY, vp.dpr)}px`
    panel.style.right = 'auto'
    panel.style.bottom = 'auto'
    if (options.constrainHeight !== false) {
      if (result.maxHeight > 0) {
        panel.style.maxHeight = `${result.maxHeight}px`
      } else {
        panel.style.maxHeight = prevInlineMaxHeight
      }
    }
    if (panel.dataset) panel.dataset.floatingPlacement = result.placement
    return result
  } finally {
    if (!hadHiddenVisibility) {
      panel.style.visibility = prevVisibility
    }
  }
}

export function positionFloatingElement(
  anchor: HTMLElement,
  panel: HTMLElement,
  options: FloatingPositionOptions = {},
): FloatingComputeResult {
  return positionFloatingRect(anchor.getBoundingClientRect(), panel, options)
}

export function positionFloatingAtPoint(
  point: { x: number; y: number },
  panel: HTMLElement,
  options: FloatingPointOptions = {},
): FloatingComputeResult {
  const virtualRect: RectLike = {
    left: point.x,
    top: point.y,
    right: point.x,
    bottom: point.y,
    width: 0,
    height: 0,
  }
  return positionFloatingRect(virtualRect, panel, {
    placement: options.placement ?? 'bottom',
    align: options.align ?? 'start',
    offset: options.offset ?? 0,
    margin: options.margin ?? 8,
    maxHeightCap: options.maxHeightCap,
    constrainHeight: options.constrainHeight,
    respectNativeOverlayInset: options.respectNativeOverlayInset,
    flip: true,
    flipHysteresis: 0,
  })
}

/**
 * Watches dynamic DPI changes using chained `matchMedia('(resolution: <dpr>dppx)')`
 * listeners plus the host `klaus:display-metrics-changed` broadcast.
 */
export function watchDevicePixelRatio(
  onChange: (dpr: number) => void,
  win: Window | undefined = defaultWindow(),
): () => void {
  if (!win) return () => {}
  let disposed = false
  let activeMql: MediaQueryList | null = null
  let activeListener: (() => void) | null = null

  const detachMedia = () => {
    if (!activeMql || !activeListener) return
    if (typeof activeMql.removeEventListener === 'function') {
      activeMql.removeEventListener('change', activeListener)
    } else if (typeof (activeMql as any).removeListener === 'function') {
      ;(activeMql as any).removeListener(activeListener)
    }
    activeMql = null
    activeListener = null
  }

  const armMedia = () => {
    detachMedia()
    if (disposed || typeof win.matchMedia !== 'function') return
    const dpr = currentDevicePixelRatio(win)
    const mql = win.matchMedia(`(resolution: ${dpr}dppx)`)
    const listener = () => {
      if (disposed) return
      armMedia()
      onChange(currentDevicePixelRatio(win))
    }
    activeMql = mql
    activeListener = listener
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', listener)
    } else if (typeof (mql as any).addListener === 'function') {
      ;(mql as any).addListener(listener)
    }
  }

  const onHostMetrics = () => {
    if (disposed) return
    armMedia()
    onChange(currentDevicePixelRatio(win))
  }

  armMedia()
  win.addEventListener(DISPLAY_METRICS_CHANGED_EVENT, onHostMetrics)

  return () => {
    disposed = true
    detachMedia()
    win.removeEventListener(DISPLAY_METRICS_CHANGED_EVENT, onHostMetrics)
  }
}

/**
 * Keeps `panel` continuously synchronized with `anchor` across:
 * - entrance animations (bounded rAF settle window that stops automatically when idle),
 * - ancestor scroll containers (strictly ignoring scrolls inside `panel` itself),
 * - `ResizeObserver` on both `anchor` and `panel`,
 * - `window.resize`, `visualViewport` resize/scroll,
 * - live DPI changes via chained `matchMedia(dppx)` and host `display-metrics-changed`.
 */
export function autoUpdateFloating(
  anchor: HTMLElement,
  panel: HTMLElement,
  options: FloatingAutoUpdateOptions = {},
): FloatingAutoUpdateHandle {
  const doc = panel.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const win = doc?.defaultView ?? defaultWindow()
  let disposed = false
  let lastPlacement: FloatingPlacement | null = options.previousPlacement ?? null
  let lastResult: FloatingComputeResult | null = null
  let lastAnchor: { left: number; top: number; width: number; height: number } | null = null
  let lastPanelRect: { left: number; top: number; width: number; height: number } | null = null
  let lastDpr = currentDevicePixelRatio(win)
  let positioning = false

  let settleRafId: number | null = null
  let settleDeadline = 0
  let settleHardCap = 0
  let settleFrames = 0
  let stableFrames = 0
  let scheduledRafId: number | null = null

  const settleWindowMs = options.settleWindowMs ?? 320
  const maxSettleFrames = 60

  const stopSettle = () => {
    if (settleRafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(settleRafId)
    }
    settleRafId = null
  }

  const update = (): FloatingComputeResult | null => {
    if (disposed || positioning) return lastResult
    if (!anchor.isConnected || !panel.isConnected) {
      options.onDisconnect?.()
      return null
    }
    positioning = true
    try {
      const aRect = anchor.getBoundingClientRect()
      const res = positionFloatingRect(aRect, panel, {
        ...options,
        previousPlacement: lastPlacement,
      })
      lastPlacement = res.placement
      lastResult = res
      lastAnchor = { left: aRect.left, top: aRect.top, width: aRect.width, height: aRect.height }
      const pRect = panel.getBoundingClientRect()
      lastPanelRect = { left: pRect.left, top: pRect.top, width: pRect.width, height: pRect.height }
      lastDpr = currentDevicePixelRatio(win)
      options.onPosition?.(res)
      return res
    } finally {
      positioning = false
    }
  }

  const scheduleCoalescedUpdate = () => {
    if (disposed || positioning) return
    if (!win || typeof win.requestAnimationFrame !== 'function') {
      update()
      return
    }
    if (scheduledRafId !== null) return
    scheduledRafId = win.requestAnimationFrame(() => {
      scheduledRafId = null
      if (!disposed) update()
    })
  }

  const armSettleLoop = (durationMs = settleWindowMs) => {
    if (disposed || durationMs <= 0 || !win || typeof win.requestAnimationFrame !== 'function') return
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    settleDeadline = Math.max(settleDeadline, now + durationMs)
    settleHardCap = Math.max(settleHardCap, now + Math.max(durationMs * 2, 750))
    settleFrames = 0
    stableFrames = 0
    if (settleRafId !== null) return

    const tick = () => {
      settleRafId = null
      if (disposed) return
      if (!anchor.isConnected || !panel.isConnected) {
        options.onDisconnect?.()
        return
      }
      settleFrames += 1
      const dpr = currentDevicePixelRatio(win)
      const eps = Math.max(0.5 / dpr, 0.25)
      const aRect = anchor.getBoundingClientRect()
      const pRect = panel.getBoundingClientRect()
      const anchorMoved = !lastAnchor
        || Math.abs(aRect.left - lastAnchor.left) > eps
        || Math.abs(aRect.top - lastAnchor.top) > eps
        || Math.abs(aRect.width - lastAnchor.width) > eps
        || Math.abs(aRect.height - lastAnchor.height) > eps
      const panelChanged = !lastPanelRect
        || Math.abs(pRect.left - lastPanelRect.left) > eps
        || Math.abs(pRect.top - lastPanelRect.top) > eps
        || Math.abs(pRect.width - lastPanelRect.width) > eps
        || Math.abs(pRect.height - lastPanelRect.height) > eps
      const dprChanged = dpr !== lastDpr

      if (anchorMoved || panelChanged || dprChanged) {
        update()
        stableFrames = 0
        const t = typeof performance !== 'undefined' ? performance.now() : Date.now()
        settleDeadline = Math.min(settleHardCap, Math.max(settleDeadline, t + 120))
      } else {
        stableFrames += 1
      }

      const currentTime = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (settleFrames < maxSettleFrames && currentTime < settleHardCap && (stableFrames < 6 || currentTime < settleDeadline)) {
        settleRafId = win.requestAnimationFrame(tick)
      }
    }

    settleRafId = win.requestAnimationFrame(tick)
  }

  // Synchronous initial placement before first paint.
  update()
  armSettleLoop(settleWindowMs)

  const onScroll = (event: Event) => {
    if (disposed) return
    const target = event.target as (Node & { contains?: (other: Node) => boolean }) | EventTarget | null
    const isNodeLike = Boolean(target && (typeof Node === 'undefined' ? typeof (target as any).contains === 'function' : target instanceof Node))
    // Never reposition or close when scrolling inside the floating panel itself.
    if (isNodeLike && panel.contains(target as Node)) return
    const affectsAnchor = target === win
      || target === doc
      || target === doc?.documentElement
      || target === doc?.body
      || (isNodeLike && typeof (target as any).contains === 'function' && (target as any).contains(anchor))
    if (!affectsAnchor) return
    if (options.scrollBehavior === 'close') {
      if (options.onAnchorScroll) options.onAnchorScroll()
      else options.onDisconnect?.()
      return
    }
    update()
    armSettleLoop(100)
  }

  const onViewportChange = () => {
    if (disposed) return
    update()
    armSettleLoop(150)
  }

  const onDprOrMetricsChange = () => {
    if (disposed) return
    options.onDisplayMetricsChange?.()
    update()
    armSettleLoop(200)
  }

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (disposed || positioning) return
      scheduleCoalescedUpdate()
    })
    try {
      resizeObserver.observe(anchor)
      resizeObserver.observe(panel)
    } catch {
      // Ignore synthetic nodes in minimal test DOMs.
    }
  }

  win?.addEventListener('scroll', onScroll, true)
  win?.addEventListener('resize', onViewportChange)
  win?.visualViewport?.addEventListener('resize', onViewportChange)
  win?.visualViewport?.addEventListener('scroll', onViewportChange)
  const stopDprWatch = watchDevicePixelRatio(onDprOrMetricsChange, win)

  return {
    update,
    dispose: () => {
      if (disposed) return
      disposed = true
      stopSettle()
      if (scheduledRafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(scheduledRafId)
        scheduledRafId = null
      }
      resizeObserver?.disconnect()
      resizeObserver = null
      win?.removeEventListener('scroll', onScroll, true)
      win?.removeEventListener('resize', onViewportChange)
      win?.visualViewport?.removeEventListener('resize', onViewportChange)
      win?.visualViewport?.removeEventListener('scroll', onViewportChange)
      stopDprWatch()
    },
  }
}

let bridgeInstalled = false
let bridgeUnsubscribe: (() => void) | null = null

/**
 * Connects the host's `app:display-metrics-changed` push channel to the
 * renderer's `klaus:display-metrics-changed` DOM event so every active floating
 * surface re-measures and re-snaps immediately on DPI/monitor transitions.
 */
export function installDisplayMetricsBridge(win: Window | undefined = defaultWindow()): () => void {
  if (!win) return () => {}
  if (bridgeInstalled) return () => {}
  const subscribe = (win as any).klaus?.on?.appDisplayMetricsChanged
  if (typeof subscribe !== 'function') return () => {}
  bridgeInstalled = true
  const unsub = subscribe((payload: { scaleFactor?: number; reason?: string }) => {
    try {
      win.dispatchEvent(new CustomEvent(DISPLAY_METRICS_CHANGED_EVENT, { detail: payload }))
    } catch {
      // Keep host push delivery resilient.
    }
  })
  bridgeUnsubscribe = typeof unsub === 'function' ? unsub : null
  return () => {
    bridgeInstalled = false
    bridgeUnsubscribe?.()
    bridgeUnsubscribe = null
  }
}
