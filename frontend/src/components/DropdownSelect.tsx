import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { effectiveViewportRight } from '../app/native-overlay-inset'
import { claimOverlay, overlayIdForElement, registerOverlay } from '../app/overlay-registry'
import { Icon } from './Icon'
import styles from './DropdownSelect.module.css'

export interface DropdownSelectItem {
  value: string
  label: string
  description?: string
  leading?: ReactNode
  disabled?: boolean
}

export interface DropdownSelectProps {
  id?: string
  triggerId?: string
  className?: string
  style?: CSSProperties
  triggerStyle?: CSSProperties
  value: string
  items: ReadonlyArray<DropdownSelectItem>
  placeholder?: string
  disabled?: boolean
  block?: boolean
  flat?: boolean
  size?: 'md' | 'xs'
  align?: 'start' | 'end'
  ariaLabel?: string
  ariaLabelledBy?: string
  ariaDescribedBy?: string
  onChange: (value: string) => void
}

function positionFloatingPanel(
  trigger: HTMLElement,
  panel: HTMLElement,
  align: 'start' | 'end',
  minFloor: number,
): void {
  const rect = trigger.getBoundingClientRect()
  if (panel.style.top === '' || panel.style.left === '') {
    panel.style.top = '0px'
    panel.style.left = '0px'
  }
  const current = panel.getBoundingClientRect()
  const originX = current.left - (Number.parseFloat(panel.style.left) || 0)
  const originY = current.top - (Number.parseFloat(panel.style.top) || 0)

  const computedMax = Number.parseFloat(getComputedStyle(panel).maxWidth)
  const rawFloor = Math.max(rect.width, minFloor)
  const floor = Number.isFinite(computedMax) && computedMax > 0
    ? Math.min(rawFloor, computedMax)
    : rawFloor
  panel.style.minWidth = `${Math.round(floor)}px`

  let top = rect.bottom + 4 - originY
  let left = rect.left - originX
  panel.style.top = `${Math.round(top)}px`
  panel.style.left = `${Math.round(left)}px`
  panel.style.right = 'auto'

  const pr = panel.getBoundingClientRect()
  const maxRight = effectiveViewportRight(rect.left) - 8
  if (align === 'end' || pr.right > maxRight) {
    left = Math.max(8, Math.min(rect.right - pr.width, maxRight - pr.width)) - originX
    panel.style.left = `${Math.round(left)}px`
  }
  if (pr.bottom > window.innerHeight - 8) {
    top = Math.max(8, rect.top - pr.height - 4) - originY
    panel.style.top = `${Math.round(top)}px`
  }
}

export function DropdownSelect({
  id,
  triggerId,
  className,
  style,
  triggerStyle,
  value,
  items,
  placeholder,
  disabled = false,
  block = false,
  flat = false,
  size = 'md',
  align = 'start',
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  onChange,
}: DropdownSelectProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const selectedItem = items.find(item => item.value === value) ?? null
  const minFloor = size === 'xs' ? 136 : 148

  const closeMenu = useCallback(() => {
    setOpen(false)
  }, [])

  const openMenu = useCallback(() => {
    if (disabled) return
    if (rootRef.current) {
      claimOverlay(overlayIdForElement(rootRef.current, 'dropdown-select'))
    }
    setOpen(true)
  }, [disabled])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const overlayId = overlayIdForElement(root, 'dropdown-select')
    return registerOverlay(overlayId, () => setOpen(false))
  }, [])

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  useLayoutEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    const panel = panelRef.current
    if (!trigger || !panel) return
    positionFloatingPanel(trigger, panel, align, minFloor)

    const sync = () => {
      if (!trigger.isConnected || !panel.isConnected) {
        setOpen(false)
        return
      }
      const rect = trigger.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        setOpen(false)
        return
      }
      positionFloatingPanel(trigger, panel, align, minFloor)
    }

    window.addEventListener('resize', sync)
    document.addEventListener('scroll', sync, true)
    return () => {
      window.removeEventListener('resize', sync)
      document.removeEventListener('scroll', sync, true)
    }
  }, [open, align, minFloor, items.length, value])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const focusOptionByOffset = (step: 'first' | 'last' | 'next' | 'prev') => {
    const panel = panelRef.current
    if (!panel) return
    const choices = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('.kls-select-item:not([aria-disabled="true"])'),
    )
    if (choices.length === 0) return
    const currentIdx = choices.indexOf(document.activeElement as HTMLButtonElement)
    const selectedIdx = choices.findIndex(btn => btn.dataset.value === value)
    let nextIdx = 0
    if (step === 'first') nextIdx = 0
    else if (step === 'last') nextIdx = choices.length - 1
    else if (step === 'next') {
      nextIdx = currentIdx >= 0 ? (currentIdx + 1) % choices.length : (selectedIdx >= 0 ? selectedIdx : 0)
    } else {
      nextIdx = currentIdx >= 0
        ? (currentIdx - 1 + choices.length) % choices.length
        : (selectedIdx >= 0 ? selectedIdx : choices.length - 1)
    }
    choices[nextIdx]?.focus()
  }

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const direction = event.key === 'ArrowDown' ? 'next' : 'prev'
      if (!open) {
        openMenu()
        requestAnimationFrame(() => focusOptionByOffset(direction))
      } else {
        focusOptionByOffset(direction)
      }
    }
  }

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      focusOptionByOffset('next')
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      focusOptionByOffset('prev')
    } else if (event.key === 'Home') {
      event.preventDefault()
      event.stopPropagation()
      focusOptionByOffset('first')
    } else if (event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      focusOptionByOffset('last')
    }
  }

  const handlePick = (item: DropdownSelectItem, restoreFocus = false) => {
    if (item.disabled) return
    closeMenu()
    if (restoreFocus) triggerRef.current?.focus()
    if (item.value !== value) onChange(item.value)
  }

  const rootClassName = [
    'kls-select',
    block ? 'kls-select-block' : '',
    flat ? 'kls-select--flat' : '',
    size === 'xs' ? styles.compact : '',
    open ? 'open' : '',
    disabled ? 'is-disabled' : '',
    className ?? '',
  ].filter(Boolean).join(' ')

  const triggerClassName = [
    'kls-select-trigger',
    size === 'xs' ? styles.compactTrigger : '',
  ].filter(Boolean).join(' ')

  const panelClassName = [
    'kls-select-panel',
    size === 'xs' ? styles.compactPanel : styles.panel,
  ].filter(Boolean).join(' ')

  const panelElement = (
    <div
      ref={panelRef}
      className={panelClassName}
      role="listbox"
      hidden={!open}
      onClick={event => event.stopPropagation()}
      onKeyDown={handlePanelKeyDown}
    >
      {items.map(item => {
        const isSelected = item.value === value
        const itemClassName = [
          'kls-select-item',
          isSelected ? 'is-selected' : '',
          item.disabled ? 'is-disabled' : '',
        ].filter(Boolean).join(' ')
        return (
          <button
            key={item.value}
            type="button"
            role="option"
            aria-selected={isSelected}
            aria-disabled={item.disabled ? 'true' : undefined}
            data-value={item.value}
            className={itemClassName}
            onClick={event => {
              event.stopPropagation()
              handlePick(item, event.detail === 0)
            }}
          >
            {item.leading && (
              <span className={styles.leadingSlot} aria-hidden="true">
                {item.leading}
              </span>
            )}
            <span className="kls-select-item-copy">
              <span className="kls-select-item-label">{item.label}</span>
              {item.description && (
                <span className="kls-select-item-desc">{item.description}</span>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )

  const canPortal = open && typeof document !== 'undefined' && Boolean(document.body)

  return (
    <div id={id} ref={rootRef} className={rootClassName} style={style} data-value={value}>
      <button
        id={triggerId}
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        style={triggerStyle}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-disabled={disabled ? 'true' : 'false'}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        disabled={disabled}
        onClick={event => {
          event.stopPropagation()
          if (disabled) return
          if (open) closeMenu()
          else openMenu()
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {selectedItem?.leading && (
          <span className={styles.leadingSlot} aria-hidden="true">
            {selectedItem.leading}
          </span>
        )}
        <span className={`kls-select-text${!selectedItem && placeholder ? ' is-placeholder' : ''}`}>
          {selectedItem ? selectedItem.label : (placeholder ?? value)}
        </span>
        <Icon name="chevron-down" size={size === 'xs' ? 11 : 12} cls="kls-select-caret" />
      </button>
      {canPortal ? createPortal(panelElement, document.body) : panelElement}
    </div>
  )
}

export function StatusDotIndicator({ color }: { color: string }) {
  return <span className={styles.statusDot} style={{ background: color }} aria-hidden="true" />
}
