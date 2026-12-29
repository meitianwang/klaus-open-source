// Hover preview for one turn's recorded patch: the row's own unified diff,
// parsed locally and drawn above the row after a dwell delay. The layer is
// pointer-transparent and only built while open, so a transcript full of
// change rows costs nothing until a row is actually hovered.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Hunk } from '../../pages/diff/diff-render'
import { parseUnifiedDiff } from './turn-diff-parse'
import { effectiveViewportRight } from '../../app/native-overlay-inset'
import { autoUpdateFloating, ensureFloatingRoot, snapFloorToDevicePixel } from '../../app/floating-position'
import styles from './transcript.module.css'

const OPEN_DELAY_MS = 800

export function TurnDiffPreview({ diff, disabled, children }: {
  diff: string | null
  disabled: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [width, setWidth] = useState<number>(320)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const previewRef = useRef<HTMLSpanElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  const close = () => {
    clearTimer()
    setOpen(false)
  }

  useEffect(() => close, [])
  useLayoutEffect(() => {
    if (!open || !previewRef.current) return
    const row = wrapRef.current?.firstElementChild as HTMLElement | null
    if (!row) return
    const handle = autoUpdateFloating(row, previewRef.current, {
      placement: 'top',
      align: 'center',
      offset: 8,
      margin: 8,
      scrollBehavior: 'close',
      onAnchorScroll: () => setOpen(false),
      onDisconnect: () => setOpen(false),
    })
    return () => handle.dispose()
  }, [open, width])
  useEffect(() => {
    if (!open) return
    const dismiss = () => setOpen(false)
    window.addEventListener('keydown', dismiss)
    return () => {
      window.removeEventListener('keydown', dismiss)
    }
  }, [open])

  if (disabled || !diff) return <>{children}</>
  const enter = () => {
    clearTimer()
    timer.current = setTimeout(() => {
      const row = wrapRef.current?.firstElementChild as HTMLElement | null
      const rect = row?.getBoundingClientRect()
      if (!rect || !rect.width) return
      const rightLimit = effectiveViewportRight(rect.left)
      setWidth(snapFloorToDevicePixel(Math.min(Math.max(320, rect.width - 64), Math.max(240, rightLimit - 16))))
      setOpen(true)
    }, OPEN_DELAY_MS)
  }
  const previewNode = open ? (
    <span ref={previewRef} className={styles['tc-preview']} style={{ width }} role="tooltip">
      <span className={styles['tc-preview-body']}>
        {parseUnifiedDiff(diff).map((hunk, index) => <Hunk key={index} hunk={hunk} path={null} />)}
      </span>
    </span>
  ) : null
  const portalTarget = typeof document !== 'undefined' ? (ensureFloatingRoot(document) ?? document.body) : null
  return (
    <span ref={wrapRef} className={styles['tc-preview-wrap']} onPointerEnter={enter} onPointerLeave={close}>
      {children}
      {previewNode && (portalTarget ? createPortal(previewNode, portalTarget) : previewNode)}
    </span>
  )
}
