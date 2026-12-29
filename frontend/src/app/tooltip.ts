// Klaus tooltip — global delegated tooltip that replaces native [title] popups.
// Sidebar surfaces opt out by default. The five fixed side-rail entry points and
// the two inline session-row icon actions (pin, archive) opt back in explicitly
// because their icons have no visible labels; the observer keeps every other
// dynamic and static sidebar control tooltip-free.
//（迁自 js/tooltip.js，逻辑原样。）
import {
  DISPLAY_METRICS_CHANGED_EVENT,
  ensureFloatingRoot,
  positionFloatingElement,
} from './floating-position'

const SHOW_DELAY = 120
const HIDE_DELAY = 60
const TOOLTIP_FREE_ZONE_SELECTOR = '[data-klaus-tooltips="off"]'
const TOOLTIP_OPT_IN_SELECTOR = '#side-rail > [data-klaus-tooltips="on"], #primary-rail [data-klaus-tooltips="on"], #sidebar [data-session-action][data-klaus-tooltips="on"]'
let tipEl: HTMLDivElement | null = null
let target: HTMLElement | null = null
let showT: ReturnType<typeof setTimeout> | null = null
let hideT: ReturnType<typeof setTimeout> | null = null

function ensureTip() {
  if (tipEl) return tipEl
  tipEl = document.createElement('div')
  tipEl.className = 'klaus-tip'
  tipEl.setAttribute('role', 'tooltip')
  ;(ensureFloatingRoot(document) ?? document.body).appendChild(tipEl)
  return tipEl
}

function readText(el: HTMLElement) {
  if (el.closest(TOOLTIP_FREE_ZONE_SELECTOR) && !el.closest(TOOLTIP_OPT_IN_SELECTOR)) return ''
  if (el.dataset.klausTip) return el.dataset.klausTip
  const t = el.getAttribute('title')
  return t || ''
}

/**
 * An optional second, de-emphasized line for a tooltip.
 *
 * Paused-row and retry tips carry a remedy under the main sentence ("Retry,
 * edit, or delete it to continue the queue"). Keeping both in one
 * string reads as a run-on, so the second part rides its own attribute and is
 * rendered dimmer. It is deliberately NOT added to the sidebar policy observer's
 * attributeFilter: that filter guards the tooltip-free sidebar surfaces, which
 * never carry a detail line, and widening it would loosen that guard for nothing.
 */
function readDetail(el: HTMLElement) {
  if (el.closest(TOOLTIP_FREE_ZONE_SELECTOR) && !el.closest(TOOLTIP_OPT_IN_SELECTOR)) return ''
  return el.dataset.klausTipDetail || ''
}

function suppressNativeTitle(el: HTMLElement) {
  if ((el as any).__klausTipTitle === undefined && el.hasAttribute('title')) {
    ;(el as any).__klausTipTitle = el.getAttribute('title')
    el.setAttribute('title', '')
  }
}

function restoreNativeTitle(el: HTMLElement | null) {
  if (el && (el as any).__klausTipTitle !== undefined) {
    el.setAttribute('title', (el as any).__klausTipTitle)
    delete (el as any).__klausTipTitle
  }
}

// Native child views (presentation, video, browser panels) composite above
// every renderer layer. The panel controllers publish the width they cover as
// a custom property; clamp tips to the uncovered region so a tip never hides
// underneath a native surface.
function uncoveredRight(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--klaus-native-panel-inset-right')
  const inset = Number.parseFloat(raw)
  return window.innerWidth - (Number.isFinite(inset) ? inset : 0)
}

function preferredPlacement(el: HTMLElement) {
  const host = el.closest?.('[data-klaus-tip-placement]') as HTMLElement | null
  const value = el.dataset?.klausTipPlacement || host?.dataset?.klausTipPlacement || ''
  return value === 'top' || value === 'bottom' || value === 'left' || value === 'right' ? value : ''
}

function position(el: HTMLElement) {
  const t = ensureTip()
  const preferred = preferredPlacement(el)
  t.style.maxWidth = '240px'
  const result = positionFloatingElement(el, t, {
    placement: preferred || 'bottom',
    align: 'center',
    offset: 6,
    margin: 8,
    constrainHeight: false,
  })
  t.dataset.placement = result.placement
}

function renderTipContent(t: HTMLDivElement, text: string, detail: string) {
  if (detail) {
    // Two lines: the main sentence and a dimmer remedy beneath it. Built with
    // textContent so neither line can carry markup.
    t.textContent = ''
    const main = document.createElement('span')
    main.textContent = text
    const sub = document.createElement('span')
    sub.className = 'klaus-tip-detail'
    sub.textContent = detail
    t.append(main, sub)
  } else {
    t.textContent = text
  }
}

const activeTargetObserver = typeof MutationObserver !== 'undefined'
  ? new MutationObserver(() => {
    if (!target) return
    if (!target.isConnected) {
      hide()
      return
    }
    const text = readText(target)
    if (!text) {
      if ((target as any).__klausTipTitle === undefined) hide()
      return
    }
    if (tipEl) {
      renderTipContent(tipEl, text, readDetail(target))
      position(target)
    }
  })
  : null

function show(el: HTMLElement) {
  const text = readText(el)
  if (!text) return
  suppressNativeTitle(el)
  const t = ensureTip()
  renderTipContent(t, text, readDetail(el))
  target = el
  activeTargetObserver?.disconnect()
  activeTargetObserver?.observe(el, { attributes: true, attributeFilter: ['data-klaus-tip', 'title'] })
  // Position first (still opacity:0), then fade in next frame so the tooltip
  // never flashes at top-left during transition.
  position(el)
  requestAnimationFrame(() => {
    if (target === el) t.classList.add('show')
  })
}

function hide() {
  if (showT) clearTimeout(showT)
  showT = null
  activeTargetObserver?.disconnect()
  if (tipEl) {
    tipEl.classList.remove('show')
    tipEl.dataset.placement = ''
  }
  restoreNativeTitle(target)
  target = null
}

function findTipHost(el: Element | null): HTMLElement | null {
  if (el?.closest?.(TOOLTIP_FREE_ZONE_SELECTOR) && !el.closest(TOOLTIP_OPT_IN_SELECTOR)) return null
  let node = el as HTMLElement | null
  while (node && node !== document.body && node.nodeType === 1) {
    if (node.dataset && node.dataset.klausTip) return node
    if (node.getAttribute && node.getAttribute('title')) return node
    node = node.parentElement
  }
  return null
}

function scrubTooltipFreeZone(root: Element): void {
  const candidates = [
    ...(root.matches('[title], [data-klaus-tip]') ? [root] : []),
    ...root.querySelectorAll('[title], [data-klaus-tip]'),
  ] as HTMLElement[]
  for (const el of candidates) {
    if (el.closest(TOOLTIP_OPT_IN_SELECTOR)) continue
    const title = el.getAttribute('title') || el.dataset.klausTip || ''
    if (title && !el.hasAttribute('aria-label') && el.matches('button, input, select, textarea, [role="button"], [role="tab"]')) {
      el.setAttribute('aria-label', title)
    }
    el.removeAttribute('title')
    delete el.dataset.klausTip
    delete el.dataset.klausTipDetail
  }
}

const tooltipFreeObserver = new MutationObserver((records) => {
  for (const record of records) {
    if (record.type === 'attributes') {
      scrubTooltipFreeZone(record.target as Element)
      continue
    }
    for (const node of record.addedNodes) {
      if (node instanceof Element) scrubTooltipFreeZone(node)
    }
  }
})

for (const zone of document.querySelectorAll(TOOLTIP_FREE_ZONE_SELECTOR)) {
  scrubTooltipFreeZone(zone)
  tooltipFreeObserver.observe(zone, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['title', 'data-klaus-tip'],
  })
}

document.addEventListener('mouseover', (e) => {
  // Cursor is back inside the active tooltip's host (we cleared its `title`
  // attr to suppress native popup, so findTipHost would miss it now). Cancel
  // the pending hide and stay shown.
  if (target && target.contains(e.target as Node)) {
    if (hideT) clearTimeout(hideT)
    hideT = null
    return
  }
  const host = findTipHost(e.target as Element)
  if (!host || host === target) return
  if (hideT) clearTimeout(hideT)
  hideT = null
  if (target && target !== host) hide()
  if (showT) clearTimeout(showT)
  showT = setTimeout(() => show(host), SHOW_DELAY)
}, true)

document.addEventListener('mouseout', (e) => {
  // Active target's title is suppressed, so findTipHost would miss it; fall
  // back to the active target reference for the leave detection.
  let host = findTipHost(e.target as Element)
  if (!host && target && target.contains(e.target as Node)) host = target
  if (!host) return
  const related = e.relatedTarget as Node | null
  if (related && host.contains(related)) return
  if (showT) clearTimeout(showT)
  showT = null
  if (hideT) clearTimeout(hideT)
  hideT = setTimeout(hide, HIDE_DELAY)
}, true)

// Hide on click / scroll / blur — the tooltip should never linger
document.addEventListener('mousedown', hide, true)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide() }, true)
window.addEventListener('blur', hide)
window.addEventListener('scroll', hide, true)
window.addEventListener('resize', hide)
window.addEventListener(DISPLAY_METRICS_CHANGED_EVENT, hide)
