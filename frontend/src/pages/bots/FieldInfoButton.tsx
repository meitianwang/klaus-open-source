import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdateFloating, ensureFloatingRoot } from '../../app/floating-position'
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
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const popoverId = useId()

  const normalized = items
    .map(entry => (typeof entry === 'string' ? { body: entry.trim() } : { title: entry.title?.trim(), body: entry.body.trim() }))
    .filter(entry => entry.body.length > 0)

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined' || !triggerRef.current || !cardRef.current) return
    const handle = autoUpdateFloating(triggerRef.current, cardRef.current, {
      placement: 'bottom',
      align: 'start',
      offset: 6,
      margin: 8,
      respectNativeOverlayInset: false,
      scrollBehavior: 'close',
      onAnchorScroll: () => setOpen(false),
      onDisconnect: () => setOpen(false),
    })
    return () => handle.dispose()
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

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      if (closeActiveFieldInfo === closeSelf) {
        closeActiveFieldInfo = null
      }
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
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
            >
              {normalized.map((item, idx) => (
                <div key={idx} className={styles.fieldInfoItem}>
                  {item.title ? <div className={styles.fieldInfoItemTitle}>{item.title}</div> : null}
                  <div className={styles.fieldInfoItemBody}>{item.body}</div>
                </div>
              ))}
            </div>,
            ensureFloatingRoot(document) ?? document.body,
          )
        : null}
    </>
  )
}
