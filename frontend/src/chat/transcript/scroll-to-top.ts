import { translateTranscriptReading } from '../../i18n/transcript-reading-messages'
import { distanceFromBottom, type TranscriptScrollController } from '../transcript-scroll-controller'

/**
 * Minimum real content overflow (excluding trailing response spacer) before a
 * conversation is considered long enough to offer a floating scroll-to-top control.
 */
export const SCROLL_TO_TOP_MIN_OVERFLOW_PX = 480

/**
 * Minimum distance scrolled away from the top of loaded content before the
 * scroll-to-top button appears.
 */
export const SCROLL_TO_TOP_MIN_OFFSET_PX = 360

/**
 * Viewport-relative ratios keep tall monitors from revealing the button after
 * a tiny scroll while staying responsive on compact split panes.
 */
export const SCROLL_TO_TOP_OVERFLOW_VIEWPORT_RATIO = 0.6
export const SCROLL_TO_TOP_OFFSET_VIEWPORT_RATIO = 0.5

const SCROLL_TO_TOP_DURATION_MS = 260
const INSTANT_TOP_THRESHOLD_PX = 24

export interface ScrollToTopMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Height of any synthetic trailing response spacer that is not real message content. */
  spacerHeightPx?: number
  /** False when the transcript surface itself is hidden (e.g. welcome state or collapsed pane). */
  visible?: boolean
}

export function shouldShowScrollToTop(metrics: ScrollToTopMetrics): boolean {
  if (metrics.visible === false) return false
  const clientHeight = Math.max(0, metrics.clientHeight)
  if (clientHeight <= 0) return false
  const spacer = Math.max(0, metrics.spacerHeightPx ?? 0)
  const effectiveScrollHeight = Math.max(0, metrics.scrollHeight - spacer)
  const effectiveOverflow = Math.max(0, effectiveScrollHeight - clientHeight)
  const minOverflow = Math.max(SCROLL_TO_TOP_MIN_OVERFLOW_PX, Math.round(clientHeight * SCROLL_TO_TOP_OVERFLOW_VIEWPORT_RATIO))
  if (effectiveOverflow < minOverflow) return false
  const minOffset = Math.max(SCROLL_TO_TOP_MIN_OFFSET_PX, Math.round(clientHeight * SCROLL_TO_TOP_OFFSET_VIEWPORT_RATIO))
  return metrics.scrollTop >= minOffset
}

export interface AttachScrollToTopOptions {
  controller: TranscriptScrollController
  button: HTMLElement | null
  isVisible?: () => boolean
  prefersReducedMotion?: () => boolean
  durationMs?: number
}

export interface ScrollToTopHandle {
  sync(): void
  scrollToTop(): void
  destroy(): void
}

function defaultPrefersReducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

function setScrollTopPreserveController(controller: TranscriptScrollController, targetTop: number): void {
  const el = controller.scrollEl
  const clampedTop = Math.max(0, Math.min(targetTop, Math.max(0, el.scrollHeight - el.clientHeight)))
  const distance = Math.max(0, el.scrollHeight - el.clientHeight - clampedTop)
  controller.scrollToDistanceFromBottomPx(distance, 'instant', 'user')
}

export function attachScrollToTopButton(options: AttachScrollToTopOptions): ScrollToTopHandle {
  const { controller, button } = options
  if (!button) {
    return { sync: () => {}, scrollToTop: () => {}, destroy: () => {} }
  }

  const isVisible = options.isVisible ?? (() => true)
  const prefersReducedMotion = options.prefersReducedMotion ?? defaultPrefersReducedMotion
  const durationMs = options.durationMs ?? SCROLL_TO_TOP_DURATION_MS
  const scrollEl = controller.scrollEl
  const abort = new AbortController()
  let shown: boolean | undefined
  let animFrame = 0
  let destroyed = false

  const applyLabel = () => {
    const label = translateTranscriptReading('scroll_to_top')
    button.setAttribute('aria-label', label)
    button.removeAttribute('title')
    button.removeAttribute('data-klaus-tip')
  }

  const cancelAnimation = () => {
    if (animFrame) {
      cancelAnimationFrame(animFrame)
      animFrame = 0
    }
  }

  const sync = () => {
    if (destroyed) return
    const spacerHeightPx = controller.getResponseSpacer()?.getHeightPx() ?? 0
    const next = shouldShowScrollToTop({
      scrollTop: scrollEl.scrollTop,
      scrollHeight: scrollEl.scrollHeight,
      clientHeight: scrollEl.clientHeight,
      spacerHeightPx,
      visible: isVisible(),
    })
    if (next === shown) return
    shown = next
    button.classList.toggle('visible', next)
    button.setAttribute('aria-hidden', next ? 'false' : 'true')
    button.tabIndex = next ? 0 : -1
  }

  const scrollToTop = () => {
    if (destroyed) return
    cancelAnimation()
    // Detach bottom-following and hold any active response spacer so streaming
    // output does not snap the viewport back to the bottom.
    controller.holdViewport()
    const startTop = scrollEl.scrollTop
    if (startTop <= 0) {
      sync()
      return
    }
    if (prefersReducedMotion() || startTop <= INSTANT_TOP_THRESHOLD_PX || typeof requestAnimationFrame !== 'function') {
      setScrollTopPreserveController(controller, 0)
      sync()
      return
    }
    const startedAt = performance.now()
    const step = (now: number) => {
      if (destroyed || !scrollEl.isConnected) {
        animFrame = 0
        return
      }
      const progress = Math.min(1, (now - startedAt) / durationMs)
      const eased = 1 - (1 - progress) ** 3
      const nextTop = startTop * (1 - eased)
      if (progress < 1 && nextTop > 1) {
        setScrollTopPreserveController(controller, nextTop)
        animFrame = requestAnimationFrame(step)
      } else {
        animFrame = 0
        setScrollTopPreserveController(controller, 0)
        // Re-record final distance so scroll-to-bottom visibility reflects the top position.
        const maxDist = distanceFromBottom(scrollEl)
        if (maxDist > 0) controller.scrollToDistanceFromBottomPx(maxDist, 'instant', 'user')
        sync()
      }
    }
    animFrame = requestAnimationFrame(step)
  }

  applyLabel()

  const unsubscribeScroll = controller.addScrollListener(() => sync())
  const unsubscribeSpacer = controller.responseSpacerController.subscribe(() => sync())

  const passiveSignal = { passive: true, signal: abort.signal } as const
  scrollEl.addEventListener('wheel', cancelAnimation, passiveSignal)
  scrollEl.addEventListener('pointerdown', cancelAnimation, passiveSignal)
  scrollEl.addEventListener('touchstart', cancelAnimation, passiveSignal)
  scrollEl.addEventListener('keydown', cancelAnimation, { signal: abort.signal })
  button.addEventListener('click', scrollToTop, { signal: abort.signal })
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('klaus:lang-change', applyLabel, { signal: abort.signal })
  }

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => sync())
    resizeObserver.observe(scrollEl)
  }

  sync()

  return {
    sync,
    scrollToTop,
    destroy: () => {
      if (destroyed) return
      destroyed = true
      cancelAnimation()
      abort.abort()
      unsubscribeScroll()
      unsubscribeSpacer()
      resizeObserver?.disconnect()
      resizeObserver = null
    },
  }
}
