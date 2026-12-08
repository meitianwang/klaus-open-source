import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { RawHtml } from '../../components/RawHtml'
import { rawIconHtml } from '../../components/Icon'
import styles from './activity-disclosure.module.css'
import { distanceFromBottom, transcriptScrollControllerFor } from '../transcript-scroll-controller'

const PROGRESSIVE_SECTION_BATCH = 48

function preserveAnchor(element: HTMLElement): void {
  let scroll = element.parentElement
  while (scroll && !/(auto|scroll)/.test(getComputedStyle(scroll).overflowY)) scroll = scroll.parentElement
  if (!scroll) return
  const container = scroll
  const controller = transcriptScrollControllerFor(container)
  controller?.holdViewport()
  const top = element.getBoundingClientRect().top
  const deadline = performance.now() + 250
  const follow = () => {
    if (!element.isConnected) return
    const delta = element.getBoundingClientRect().top - top
    if (controller) controller.compensateScrollToDistanceFromBottomPx(distanceFromBottom(container) - delta)
    else container.scrollTop += delta
    if (performance.now() < deadline) requestAnimationFrame(follow)
  }
  requestAnimationFrame(follow)
}

/**
 * `bare` sections are zero-height decorations (a speaker face hung in the
 * gutter) that must not add the section spacing a persistent row carries.
 */
export type ActivityDisclosureSection = { key: string; persistent: boolean; content: ReactNode; bare?: boolean }

function useDisclosureMotion(open: boolean, durationMs: number) {
  const [mounted, setMounted] = useState(open)
  const [visible, setVisible] = useState(open)
  useLayoutEffect(() => {
    if (open) {
      setMounted(true)
      const frame = requestAnimationFrame(() => setVisible(true))
      return () => cancelAnimationFrame(frame)
    }
    setVisible(false)
    const timer = setTimeout(() => setMounted(false), durationMs)
    return () => clearTimeout(timer)
  }, [open, durationMs])
  return { mounted, visible }
}

/** Newly hydrated sections start in their own disclosure state before first paint. */
function CollapsibleSection({ open, allowMount = true, children }: { open: boolean; allowMount?: boolean; children: ReactNode }) {
  const { mounted, visible } = useDisclosureMotion(open && allowMount, 150)
  return <div className={styles.motion} data-visible={visible} aria-hidden={!open} inert={!open}>
    <div className={styles.clip}><div className={styles.body}>{mounted && allowMount ? children : null}</div></div>
  </div>
}

export function ActivityDisclosure({ open, onToggle, label, children, renderChildren, sections, headerBefore, enabled = true, variant = 'activity' }: {
  open: boolean
  onToggle: () => void
  label: ReactNode
  children?: ReactNode
  renderChildren?: () => ReactNode
  sections?: ActivityDisclosureSection[]
  headerBefore?: string
  enabled?: boolean
  variant?: 'activity' | 'turn'
}) {
  const id = useId()
  const body = useRef<HTMLDivElement>(null)
  const { mounted, visible } = useDisclosureMotion(open, variant === 'turn' ? 150 : 300)
  const collapsibleTotal = sections ? sections.reduce((acc, section) => acc + (section.bare || section.persistent ? 0 : 1), 0) : 0
  const startedClosedRef = useRef(!open)
  const [collapsibleLimit, setCollapsibleLimit] = useState<number>(() => (
    open ? Number.POSITIVE_INFINITY : PROGRESSIVE_SECTION_BATCH
  ))
  useEffect(() => {
    if (!open) {
      startedClosedRef.current = true
      setCollapsibleLimit(PROGRESSIVE_SECTION_BATCH)
      return
    }
    if (!startedClosedRef.current || collapsibleTotal <= PROGRESSIVE_SECTION_BATCH || typeof requestAnimationFrame !== 'function') {
      if (collapsibleLimit !== Number.POSITIVE_INFINITY) setCollapsibleLimit(Number.POSITIVE_INFINITY)
      return
    }
    if (collapsibleLimit >= collapsibleTotal) return
    const frame = requestAnimationFrame(() => {
      setCollapsibleLimit(prev => (prev + PROGRESSIVE_SECTION_BATCH >= collapsibleTotal ? Number.POSITIVE_INFINITY : prev + PROGRESSIVE_SECTION_BATCH))
    })
    return () => cancelAnimationFrame(frame)
  }, [open, collapsibleTotal, collapsibleLimit])
  const [edges, setEdges] = useState({ top: false, bottom: false })
  useLayoutEffect(() => {
    const element = body.current
    if (!mounted || !element || variant !== 'activity') return
    const update = () => {
      const top = element.scrollTop > 1
      const bottom = element.scrollTop + element.clientHeight < element.scrollHeight - 1
      setEdges(prev => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    element.addEventListener('scroll', update, { passive: true })
    update()
    return () => { observer.disconnect(); element.removeEventListener('scroll', update) }
  }, [mounted, variant])
  const header = enabled ? <button className={styles.toggle} type="button" data-activity-toggle={variant} aria-expanded={open} aria-controls={id}
    onClick={event => { preserveAnchor(event.currentTarget); onToggle() }}>
    <span className={styles.label}>{label}</span>
    <RawHtml tag="span" className={styles.chevron} html={rawIconHtml('chevron-right')} />
  </button> : null
  let collapsibleSeen = 0
  return <div className={styles.disclosure} data-variant={variant} data-open={open} data-enabled={enabled}>
    {headerBefore === undefined ? header : null}
    {sections ? <div id={id} className={styles.sections}>
      {sections.map(section => {
        const allowMount = Boolean(section.bare || section.persistent) || (++collapsibleSeen <= collapsibleLimit)
        return <Fragment key={section.key}>
          {headerBefore === section.key ? <div className={styles.sectionHeader}>{header}</div> : null}
          {section.bare
          ? <div key="content" className={styles.bare}>{section.content}</div>
          : section.persistent
          ? <div key="content" className={styles.persistent}>{section.content}</div>
          : <CollapsibleSection key="content" open={open} allowMount={allowMount}>{allowMount ? section.content : null}</CollapsibleSection>}
        </Fragment>
      })}
    </div> : <div className={styles.motion} data-visible={visible} aria-hidden={!open} inert={!open}>
      <div className={styles.clip}>
        <div id={id} ref={body} className={styles.body} data-fade-top={edges.top} data-fade-bottom={edges.bottom}>
          {mounted ? (renderChildren ? renderChildren() : children) : null}
        </div>
      </div>
    </div>}
  </div>
}
