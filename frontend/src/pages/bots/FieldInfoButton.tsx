import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import styles from './bots.module.css'

export interface FieldInfoItem {
  title?: string
  body: string
}

let closeActiveFieldInfo: (() => void) | null = null

export function dismissActiveFieldInfo(): void {
  closeActiveFieldInfo?.()
}

export function FieldInfoButton({
  label,
  items,
  infoKey,
}: {
  label: string
  items: readonly (string | FieldInfoItem)[]
  infoKey?: string
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const popoverId = useId()

  const normalized = items
    .map(entry => (typeof entry === 'string' ? { body: entry.trim() } : { title: entry.title?.trim(), body: entry.body.trim() }))
    .filter(entry => entry.body.length > 0)

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') return
    const updatePosition = () => {
      const btn = triggerRef.current
      if (!btn) return
      const rect = btn.getBoundingClientRect()
      const cardEl = cardRef.current
      const cardWidth = cardEl?.offsetWidth || Math.min(276, window.innerWidth - 16)
      const cardHeight = cardEl?.offsetHeight || 88
      const margin = 8
      const gap = 6

      let left = rect.left
      if (left + cardWidth > window.innerWidth - margin) {
        left = window.innerWidth - cardWidth - margin
      }
      if (left < margin) left = margin

      let top = rect.bottom + gap
      if (top + cardHeight > window.innerHeight - margin && rect.top - gap - cardHeight >= margin) {
        top = rect.top - gap - cardHeight
      }
      setCoords({ top, left })
    }

    updatePosition()
    const raf = window.requestAnimationFrame(updatePosition)
    return () => window.cancelAnimationFrame(raf)
  }, [open])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const closeSelf = () => setOpen(false)
    if (closeActiveFieldInfo && closeActiveFieldInfo !== closeSelf) {
      closeActiveFieldInfo()
    }
    closeActiveFieldInfo = closeSelf

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || cardRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    const onScrollOrResize = (e: Event) => {
      if (cardRef.current && e.target instanceof Node && cardRef.current.contains(e.target)) return
      setOpen(false)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      if (closeActiveFieldInfo === closeSelf) {
        closeActiveFieldInfo = null
      }
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [open])

  if (normalized.length === 0) return null

  const ariaLabel = t('bots_info_about').replace('{label}', label)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.fieldInfoBtn}${open ? ` ${styles.fieldInfoBtnOpen}` : ''}`}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        data-bot-field-info={infoKey}
        onClick={e => {
          e.preventDefault()
          e.stopPropagation()
          setOpen(prev => !prev)
        }}
      >
        <Icon name="approval-review-info" size={13} />
      </button>
      {open && typeof document !== 'undefined' && document.body
        ? createPortal(
            <div
              ref={cardRef}
              id={popoverId}
              role="note"
              data-bot-field-info-popover={infoKey ?? 'true'}
              className={styles.fieldInfoPopover}
              style={{
                top: coords ? `${coords.top}px` : '-9999px',
                left: coords ? `${coords.left}px` : '-9999px',
                visibility: coords ? 'visible' : 'hidden',
              }}
            >
              {normalized.map((item, idx) => (
                <div key={idx} className={styles.fieldInfoItem}>
                  {item.title ? <div className={styles.fieldInfoItemTitle}>{item.title}</div> : null}
                  <div className={styles.fieldInfoItemBody}>{item.body}</div>
                </div>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
