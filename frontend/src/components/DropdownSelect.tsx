import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { autoUpdateFloating, ensureFloatingRoot, isInsideFloatingTarget } from '../app/floating-position'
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
  const panelId = useId()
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
    const handle = autoUpdateFloating(trigger, panel, {
      placement: 'bottom',
      align,
      offset: 4,
      margin: 8,
      matchAnchorWidth: true,
      minWidth: minFloor,
      scrollBehavior: 'reposition',
      onDisconnect: () => setOpen(false),
    })
    return () => handle.dispose()
  }, [open, align, minFloor, items.length, value])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (isInsideFloatingTarget(event.target, rootRef.current, panelRef.current)) return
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
      id={panelId}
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

  const portalTarget = open ? ensureFloatingRoot() : null
  const canPortal = Boolean(open && portalTarget)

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
        aria-controls={open ? panelId : undefined}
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
      {canPortal && portalTarget ? createPortal(panelElement, portalTarget) : panelElement}
    </div>
  )
}

export function StatusDotIndicator({ color }: { color: string }) {
  return <span className={styles.statusDot} style={{ background: color }} aria-hidden="true" />
}
