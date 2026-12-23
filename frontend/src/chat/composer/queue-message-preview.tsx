import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { effectiveViewportRight } from '../../app/native-overlay-inset'
import { RawHtml } from '../../components/RawHtml'
import { renderMarkdownHtml } from '../markdown'

const DANGEROUS_ELEMENTS_RE = /<(script|iframe|object|embed|style)\b[^>]*>[\s\S]*?<\/\1>|<(script|iframe|object|embed|style)\b[^>]*\/?>/gi
const INLINE_EVENT_ATTR_RE = /\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi
const ANCHOR_TAG_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
const HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const SAFE_LINK_PROTOCOL_RE = /^(?:https?:\/\/|mailto:)/i

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&')
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Render full queued Markdown for the detail popover, reusing the shared session
 * Markdown pipeline while enforcing strict link/HTML sanitization and wrapping
 * tables in horizontal scroll containers so wide tables never overflow the card.
 */
export function renderQueuePreviewMarkdownHtml(source: string, sessionId?: string): string {
  const rawHtml = renderMarkdownHtml(source, sessionId)
  const stripped = rawHtml
    .replace(DANGEROUS_ELEMENTS_RE, '')
    .replace(INLINE_EVENT_ATTR_RE, '')
    .replace(ANCHOR_TAG_RE, (_full, attrs: string, inner: string) => {
      const hrefMatch = HREF_ATTR_RE.exec(attrs)
      const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim()
      const normalizedHref = decodeBasicHtmlEntities(rawHref).replace(/[\u0000-\u0020\u007f]+/g, '')
      if (!SAFE_LINK_PROTOCOL_RE.test(normalizedHref)) {
        return `<span class="follow-up-preview-inert-link">${inner}</span>`
      }
      const cleanHref = decodeBasicHtmlEntities(rawHref).trim()
      return `<a href="${escapeAttr(cleanHref)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
    })

  return stripped
    .replace(/<table(?=\s|>)/gi, '<div class="follow-up-preview-table-wrap"><table')
    .replace(/<\/table>/gi, '</table></div>')
}

/** A nonmodal, selectable Markdown preview that remains open while reading or copying. */
export function QueueMessagePreview({ text, summary, sessionId, children, disabled }: {
  text: string
  summary: string
  sessionId?: string
  children: ReactNode
  disabled: boolean
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const exitPoint = useRef({ x: 0, y: 0, from: 'trigger' as 'trigger' | 'content' })
  const restoringFocus = useRef(false)
  const [open, setOpen] = useState(false)
  const fullText = text.trim() ? text : summary
  const previewHtml = useMemo(
    () => (open ? renderQueuePreviewMarkdownHtml(fullText, sessionId) : ''),
    [open, fullText, sessionId],
  )
  const cancel = () => { clearTimeout(timer.current); timer.current = undefined }
  const available = () => !!trigger.current && !disabled && !!fullText
    && (fullText !== summary || fullText.includes('\n') || trigger.current.scrollWidth > trigger.current.clientWidth
      || !![...trigger.current.children].some(child => child.scrollWidth > child.clientWidth))
  const close = (restore = false) => {
    cancel()
    setOpen(false)
    if (restore) {
      restoringFocus.current = true
      trigger.current?.focus({ preventScroll: true })
      queueMicrotask(() => { restoringFocus.current = false })
    }
  }
  const show = () => { cancel(); if (available()) setOpen(true) }
  const scheduleClose = () => {
    cancel()
    timer.current = setTimeout(() => {
      const active = document.activeElement
      const selection = window.getSelection()
      if (active === trigger.current || content.current?.contains(active)
        || (selection && !selection.isCollapsed && content.current?.contains(selection.anchorNode))) return
      setOpen(false)
    }, 180)
  }

  useEffect(() => () => cancel(), [])
  useEffect(() => { if (disabled) close() }, [disabled])
  useLayoutEffect(() => {
    if (!open || !content.current || !trigger.current) return
    const panel = content.current
    const anchor = trigger.current.getBoundingClientRect()
    const rightLimit = effectiveViewportRight(anchor.left)
    const width = Math.min(520, Math.max(240, rightLimit - 32))
    panel.style.width = `${width}px`
    const above = anchor.top - 24, below = window.innerHeight - anchor.bottom - 24
    const placeAbove = above >= 180 || above >= below
    const maxAvailableHeight = Math.max(40, placeAbove ? above : below)
    panel.style.maxHeight = `${Math.min(440, maxAvailableHeight)}px`
    const rect = panel.getBoundingClientRect()
    panel.style.left = `${Math.max(16, Math.min(anchor.left, rightLimit - rect.width - 16))}px`
    panel.style.top = `${Math.max(16, Math.min(window.innerHeight - rect.height - 16,
      placeAbove ? anchor.top - rect.height - 14 : anchor.bottom + 14))}px`
  }, [open, fullText, previewHtml])

  useEffect(() => {
    if (!open) return
    const inside = (target: EventTarget | null) => target instanceof Node
      && (trigger.current?.contains(target) || content.current?.contains(target))
    const pointerDown = (event: PointerEvent) => { if (!inside(event.target)) close() }
    const pointerMove = (event: PointerEvent) => {
      if (inside(event.target)) { cancel(); return }
      const a = trigger.current?.getBoundingClientRect(), b = content.current?.getBoundingClientRect()
      // Follow a triangle from the exit point to the destination's near edge.
      // This lets the pointer cross the gap without retaining unrelated hover areas.
      const destination = exitPoint.current.from === 'trigger' ? b : a
      if (a && b && destination) {
        const origin = exitPoint.current
        const edgeY = origin.y < destination.top ? destination.top : destination.bottom
        const cross = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3)
        const x = event.clientX, y = event.clientY
        const d1 = cross(x, y, origin.x, origin.y, destination.left - 4, edgeY)
        const d2 = cross(x, y, destination.left - 4, edgeY, destination.right + 4, edgeY)
        const d3 = cross(x, y, destination.right + 4, edgeY, origin.x, origin.y)
        if (!((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0))) { cancel(); return }
      }
      if (!timer.current) scheduleClose()
    }
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); close(true)
      }
      if (event.key === 'Tab' && event.target === trigger.current && !event.shiftKey) {
        event.preventDefault(); content.current?.focus({ preventScroll: true })
      } else if (event.key === 'Tab' && event.target === content.current) {
        if (event.shiftKey) { event.preventDefault(); trigger.current?.focus({ preventScroll: true }) }
        else {
          event.preventDefault()
          const focusables = [...document.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),[tabindex="0"]')]
            .filter(element => element.getClientRects().length && !content.current?.contains(element))
          const next = focusables[focusables.indexOf(trigger.current!) + 1]
          close()
          next?.focus({ preventScroll: true })
        }
      }
    }
    const focus = (event: FocusEvent) => { if (!inside(event.target)) close() }
    const resize = () => close()
    const scroll = (event: Event) => {
      if (event.target instanceof Element && event.target.contains(trigger.current)) close()
    }
    document.addEventListener('pointerdown', pointerDown, true)
    document.addEventListener('pointermove', pointerMove)
    document.addEventListener('keydown', keyDown, true)
    document.addEventListener('focusin', focus)
    document.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', resize)
    return () => {
      document.removeEventListener('pointerdown', pointerDown, true)
      document.removeEventListener('pointermove', pointerMove)
      document.removeEventListener('keydown', keyDown, true)
      document.removeEventListener('focusin', focus)
      document.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', resize)
    }
  }, [open])

  return <>
    <button type="button" ref={trigger} className="follow-up-preview-trigger composer-status-row-title"
      data-follow-up-preview="" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onPointerEnter={() => { cancel(); timer.current = setTimeout(show, 700) }}
      onPointerLeave={event => { exitPoint.current = { x: event.clientX, y: event.clientY, from: 'trigger' }; scheduleClose() }} onFocus={() => { if (!restoringFocus.current) show() }} onBlur={scheduleClose}
      onClick={show} onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
      }}>
      {children}
    </button>
    {open && typeof document !== 'undefined' ? createPortal(
      <div ref={content} id={id} role="dialog" aria-modal="false" aria-label={fullText}
        tabIndex={-1} className="follow-up-full-preview" onPointerEnter={cancel} onPointerLeave={event => { exitPoint.current = { x: event.clientX, y: event.clientY, from: 'content' }; scheduleClose() }}>
        <RawHtml tag="div" className="follow-up-full-preview-text follow-up-full-preview-md" html={previewHtml} />
      </div>, document.body,
    ) : null}
  </>
}
