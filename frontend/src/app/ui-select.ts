// Klaus Desktop — unified custom dropdown (replaces native <select>).
// Extracted from cron.js's .cron-dd-* implementation so every page uses the
// same trigger/panel/check-icon styling instead of the OS-native picker.
//
// Usage:
//   window.klsSelect.bind(rootEl, { onChange, items?, value?, hideSelected? })
//   → returns { setValue, getValue, setItems, close, el }
//
// Markup (items can be inlined or passed via options.items and rendered later):
//   <div class="kls-select">
//     <button type="button" class="kls-select-trigger">
//       <span class="kls-select-text"></span>
//       (caret svg)
//     </button>
//     <div class="kls-select-panel" hidden></div>
//   </div>
//（迁自 js/ui-select.js，逻辑原样。）
import { icon } from '../icons/registry'
import { claimOverlay, overlayIdForElement, registerOverlay, unregisterOverlay } from './overlay-registry'
import {
  autoUpdateFloating,
  ensureFloatingRoot,
  isInsideFloatingTarget,
  type FloatingAutoUpdateHandle,
} from './floating-position'

const CARET_SVG = `${icon('chevron-down', { cls: 'kls-select-caret', size: 12 })}`

// Contextual root classes mirrored onto a portaled `.kls-select-panel` so
// descendant-scoped rules in styles.css continue to match after detaching from
// transformed or overflow-clipped ancestors.
const PORTALED_PANEL_ROOT_CLASSES = [
  'kls-select--flat',
  'kls-select--source',
  'kls-select-block',
  'composer-execution-mode-select',
  'kls-select--model',
  'kls-select--permission',
  'kls-select--friend-intent',
] as const

let nextPanelId = 0

interface SelectItem {
  value: string
  label?: string
  i18nKey?: string
  tooltip?: string
  tooltipKey?: string
  description?: string
  descriptionKey?: string
  iconHtml?: string
  /**
   * Option is shown but not selectable (for example an environment row that is
   * not available for this project). Pair it with `description`/`descriptionKey` for the reason:
   * composer surfaces carry no hover tooltips, so the reason reads as row text.
   */
  disabled?: boolean
}

export interface SelectApi {
  el: HTMLElement
  panel: HTMLElement
  setValue: (v: unknown, opts?: { silent?: boolean }) => void
  getValue: () => string
  setItems: (next: SelectItem[], opts?: { value?: unknown }) => void
  refresh: () => void
  open: () => void
  close: () => void
  destroy: () => void
  // Adopt a fresh options object on an already-bound root. bind() routes here,
  // so re-binding is how a caller pushes new items/value/disabled state.
  applyOptions: (next: BindOptions) => void
}

export interface BindOptions {
  onChange?: (value: string) => void
  onOpenChange?: (open: boolean) => void
  items?: SelectItem[]
  value?: unknown
  placeholder?: string
  hideSelected?: boolean
  disabled?: boolean
  align?: 'start' | 'end'
  direction?: 'down' | 'up'
  ariaLabelKey?: string
  ariaLabelWithValue?: boolean
}

function syncPortaledPanelContext(root: HTMLElement, panel: HTMLElement): void {
  if (root.id) panel.dataset.selectOwnerId = root.id
  else delete panel.dataset.selectOwnerId
  for (const cls of PORTALED_PANEL_ROOT_CLASSES) {
    panel.classList.toggle(cls, root.classList.contains(cls))
  }
  if (root.closest?.('.composer-context-row')) {
    panel.dataset.composerContextRow = '1'
  } else {
    delete panel.dataset.composerContextRow
  }
}

// Track every bound instance so outside-click / Escape close them cleanly
// even when their panel is portaled into `#klaus-floating-root`.
const instances = new Set<SelectApi>()

document.addEventListener('click', (e) => {
  for (const inst of instances) {
    if (inst.el.classList.contains('open') && !isInsideFloatingTarget(e.target, inst.el, inst.panel)) {
      inst.close()
    }
  }
})
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  for (const inst of instances) {
    if (!inst.el.classList.contains('open')) continue
    const focusInside = isInsideFloatingTarget(document.activeElement, inst.el, inst.panel)
    inst.close()
    if (focusInside) inst.el.querySelector<HTMLElement>('.kls-select-trigger')?.focus?.()
  }
})
// Re-translate items whose content came from an i18nKey (fired by i18n.js
// on setLanguage — the static [data-i18n] DOM walk can't reach items we
// rendered via innerHTML).
window.addEventListener('klaus:lang-change', () => {
  for (const inst of instances) inst.refresh()
})

function renderItems(
  panel: HTMLElement,
  items: SelectItem[],
  selectedValue: string,
  labelOf: (it: SelectItem) => string,
  tooltipOf: ((it: SelectItem) => string) | null,
  descriptionOf: ((it: SelectItem) => string) | null,
  hideSelected = false,
) {
  const visibleItems = hideSelected && items.length > 1
    ? items.filter(it => String(it.value) !== String(selectedValue))
    : items
  panel.innerHTML = visibleItems.map(it => {
    const isSelected = String(it.value) === String(selectedValue)
    const sel = isSelected ? ' is-selected' : ''
    const label = escapeHtml(labelOf(it))
    // Panel rows intentionally carry no native title tooltip — hover bubbles
    // over dropdown options read as noise (product decision, applies to every
    // kls-select consumer).
    const desc = descriptionOf ? descriptionOf(it) : ''
    const descHtml = desc ? `<span class="kls-select-item-desc">${escapeHtml(desc)}</span>` : ''
    // iconHtml is trusted (caller-supplied SVG markup, NOT user input). We
    // intentionally skip escapeHtml so the SVG renders. Don't pass
    // user-controlled strings here.
    const iconHtml = it.iconHtml ? `<span class="kls-select-icon" aria-hidden="true">${it.iconHtml}</span>` : ''
    const off = it.disabled ? ' is-disabled' : ''
    return `<button type="button" role="option" aria-selected="${isSelected ? 'true' : 'false'}" class="kls-select-item${sel}${off}" data-value="${escapeAttr(it.value)}"${it.disabled ? ' aria-disabled="true"' : ''}>${iconHtml}<span class="kls-select-item-copy"><span class="kls-select-item-label">${label}</span>${descHtml}</span></button>`
  }).join('')
}

function escapeHtml(s: unknown) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
function escapeAttr(s: unknown) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function bind(root: HTMLElement, opts: BindOptions = {}): SelectApi {
  if (!root) throw new Error('klsSelect.bind: root element is required')
  // Already bound: keep the scaffold and listeners, but the options passed in are
  // the caller's current view of the control, so they take effect. Discarding
  // them froze every React-hosted picker at whatever it was bound with on first
  // mount — the model-tier pickers bound while the custom model list was still
  // empty stayed empty and disabled after a model was added.
  const bound = (root as any).__klsSelect as SelectApi | undefined
  if (bound) {
    bound.applyOptions(opts)
    return bound
  }

  // The live options. Every later read goes through this binding, never through
  // the first `opts` snapshot, so a re-bind swaps behavior wholesale.
  let currentOpts = opts
  // Active floating auto-updater while open; disposed on close/destroy.
  let floatingHandle: FloatingAutoUpdateHandle | null = null

  let trigger = root.querySelector<HTMLElement>('.kls-select-trigger')
  let textEl = root.querySelector<HTMLElement>('.kls-select-text')
  let panel = root.querySelector<HTMLElement>('.kls-select-panel')

  // Auto-scaffold when only the wrapper was provided
  if (!trigger) {
    root.innerHTML = `
      <button type="button" class="kls-select-trigger">
        <span class="kls-select-text"></span>
        ${CARET_SVG}
      </button>
      <div class="kls-select-panel" hidden></div>`
    trigger = root.querySelector<HTMLElement>('.kls-select-trigger')
    textEl = root.querySelector<HTMLElement>('.kls-select-text')
    panel = root.querySelector<HTMLElement>('.kls-select-panel')
  } else if (!root.querySelector('.kls-select-caret')) {
    trigger.insertAdjacentHTML('beforeend', CARET_SVG)
  }

  // Internal item model: array of { value, label, i18nKey? }. i18nKey wins
  // over label — on language change we re-resolve tt(i18nKey). Initial items
  // can come from HTML (each item can carry data-i18n) or opts.items.
  let items: SelectItem[] | undefined = opts.items
  if (!items) {
    items = [...panel!.querySelectorAll<HTMLElement>('.kls-select-item')].map(b => ({
      value: b.dataset.value || '',
      label: b.textContent || '',
      i18nKey: b.dataset.i18n || undefined,
      tooltip: b.title || undefined,
      tooltipKey: b.dataset.i18nTooltip || undefined,
      description: b.dataset.description || undefined,
      descriptionKey: b.dataset.i18nDescription || undefined,
      iconHtml: undefined,  // HTML-sourced items have no icon by default
    }))
  }
  // Normalize: resolve i18nKey → label at bind time.
  const resolveLabel = (it: SelectItem) => (it.i18nKey && typeof (window as any).tt === 'function')
    ? (window as any).tt(it.i18nKey)
    : (it.label ?? String(it.value))
  const resolveTooltip = (it: SelectItem) => (it.tooltipKey && typeof (window as any).tt === 'function')
    ? (window as any).tt(it.tooltipKey)
    : (it.tooltip ?? '')
  const resolveDescription = (it: SelectItem) => (it.descriptionKey && typeof (window as any).tt === 'function')
    ? (window as any).tt(it.descriptionKey)
    : (it.description ?? '')
  let value = opts.value != null ? String(opts.value) : (items[0]?.value ?? '')
  const placeholder = () => currentOpts.placeholder ?? ''
  const hideSelected = () => currentOpts.hideSelected === true

  function open() {
    // One dropdown at a time: claiming closes every other registered overlay,
    // sibling ui-selects and the composer/sidebar popovers included.
    const wasOpen = root.classList.contains('open')
    claimOverlay(overlayIdForElement(root, 'ui-select'))
    root.classList.add('open')
    trigger!.setAttribute('aria-expanded', 'true')
    if (!panel!.id) {
      panel!.id = `kls-select-panel-${++nextPanelId}`
    }
    if (!trigger!.getAttribute('aria-controls')) {
      trigger!.setAttribute('aria-controls', panel!.id)
    }
    syncPortaledPanelContext(root, panel!)
    const floatingRoot = ensureFloatingRoot(root.ownerDocument)
    if (floatingRoot && panel!.parentElement !== floatingRoot) {
      floatingRoot.appendChild(panel!)
    }
    panel!.hidden = false
    floatingHandle?.dispose()
    floatingHandle = autoUpdateFloating(trigger!, panel!, {
      placement: (currentOpts.direction ?? 'down') === 'up' ? 'top' : 'bottom',
      align: currentOpts.align ?? 'start',
      offset: 4,
      margin: 8,
      matchAnchorWidth: true,
      scrollBehavior: 'reposition',
      onDisconnect: close,
    })
    if (!wasOpen) currentOpts.onOpenChange?.(true)
  }
  function closePanel(): boolean {
    const wasOpen = root.classList.contains('open')
    root.classList.remove('open')
    trigger!.setAttribute('aria-expanded', 'false')
    panel!.hidden = true
    floatingHandle?.dispose()
    floatingHandle = null
    if (panel!.parentElement !== root) {
      if (root.isConnected) {
        root.appendChild(panel!)
      } else {
        panel!.remove()
      }
    }
    return wasOpen
  }
  function close() {
    if (closePanel()) currentOpts.onOpenChange?.(false)
  }
  function destroy() {
    close()
    if (panel!.parentElement && panel!.parentElement !== root) {
      panel!.remove()
    }
    instances.delete(api)
    unregisterOverlay(overlayIdForElement(root, 'ui-select'))
    delete (root as any).__klsSelect
  }
  function refresh() {
    renderItems(panel!, items!, value, resolveLabel, resolveTooltip, resolveDescription, hideSelected())
    const match = items!.find(it => String(it.value) === String(value))
    const selectedText = match ? resolveLabel(match) : placeholder()
    textEl!.textContent = selectedText
    textEl!.classList.toggle('is-placeholder', !match && !!placeholder())
    if (currentOpts.ariaLabelKey && typeof (window as any).tt === 'function') {
      const baseLabel = (window as any).tt(currentOpts.ariaLabelKey)
      trigger!.setAttribute(
        'aria-label',
        currentOpts.ariaLabelWithValue && selectedText ? `${baseLabel}: ${selectedText}` : baseLabel,
      )
    }
    // Mirror the selected item's icon onto the trigger so the closed pill
    // shows the same glyph as the panel row (matches the toolbar reference
    // where each mode pill renders its own icon next to the label).
    let triggerIcon = trigger!.querySelector<HTMLElement>('.kls-select-trigger-icon')
    if (match?.iconHtml) {
      if (!triggerIcon) {
        triggerIcon = document.createElement('span')
        triggerIcon.className = 'kls-select-trigger-icon'
        triggerIcon.setAttribute('aria-hidden', 'true')
        trigger!.insertBefore(triggerIcon, textEl!)
      }
      triggerIcon.innerHTML = match.iconHtml
    } else if (triggerIcon) {
      triggerIcon.remove()
    }
    if (root.classList.contains('open')) {
      syncPortaledPanelContext(root, panel!)
      floatingHandle?.update()
    }
  }
  function setValue(v: unknown, { silent = true }: { silent?: boolean } = {}) {
    value = v == null ? '' : String(v)
    refresh()
    if (!silent) currentOpts.onChange?.(value)
  }
  function setItems(next: SelectItem[], { value: nextValue }: { value?: unknown } = {}) {
    items = Array.isArray(next)
      ? next.map(it => ({
          value: String(it.value), label: it.label, i18nKey: it.i18nKey,
          tooltip: it.tooltip, tooltipKey: it.tooltipKey,
          description: it.description, descriptionKey: it.descriptionKey,
          iconHtml: it.iconHtml, disabled: it.disabled === true,
        }))
      : []
    if (nextValue !== undefined) value = nextValue == null ? '' : String(nextValue)
    // If the current value no longer exists in the new list, reset to first.
    if (!items.some(it => it.value === value)) value = items[0]?.value ?? ''
    refresh()
  }

  function setDisabled(disabled: boolean) {
    root.classList.toggle('is-disabled', disabled)
    trigger!.setAttribute('aria-disabled', disabled ? 'true' : 'false')
  }

  // A re-bind describes the control in full: items, selection and disabled state
  // all follow the new options. Fields the caller left out keep what is rendered
  // (items can come from the HTML scaffold, and an omitted value means "keep the
  // current selection").
  function applyOptions(next: BindOptions) {
    currentOpts = next
    if (next.items) setItems(next.items, next.value !== undefined ? { value: next.value } : {})
    else if (next.value !== undefined) setValue(next.value)
    else refresh()
    setDisabled(next.disabled === true)
  }

  trigger!.setAttribute('aria-haspopup', 'listbox')
  trigger!.setAttribute('aria-expanded', 'false')
  panel!.setAttribute('role', 'listbox')
  setDisabled(opts.disabled === true)

  function enabledPanelButtons(): HTMLButtonElement[] {
    return [...panel!.querySelectorAll<HTMLButtonElement>('.kls-select-item:not(.is-disabled)')]
  }

  trigger!.addEventListener('click', (e) => {
    e.stopPropagation()
    if (root.classList.contains('is-disabled')) return
    root.classList.contains('open') ? close() : open()
  })
  trigger!.addEventListener('keydown', (e) => {
    if (root.classList.contains('is-disabled')) return
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    if (!root.classList.contains('open')) open()
    const buttons = enabledPanelButtons()
    const selected = buttons.find(btn => btn.classList.contains('is-selected'))
      ?? (e.key === 'ArrowUp' ? buttons[buttons.length - 1] : buttons[0])
    selected?.focus?.()
  })
  panel!.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      close()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    const buttons = enabledPanelButtons()
    if (buttons.length === 0) return
    e.preventDefault()
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const nextIndex = e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? buttons.length - 1
        : e.key === 'ArrowDown'
          ? (currentIndex + 1) % buttons.length
          : (currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1)
    buttons[nextIndex]?.focus?.()
  })
  panel!.addEventListener('click', (e) => {
    const item = (e.target as HTMLElement).closest<HTMLElement>('.kls-select-item')
    if (!item) return
    // A disabled row is informational — the reason it cannot be picked is the
    // description under its label (composer rows have no hover tooltips).
    if (item.classList.contains('is-disabled')) return
    const next = item.dataset.value || ''
    if (next === value) { close(); return }
    value = next
    refresh()
    // Close the panel DOM first, then notify onChange before onOpenChange(false)
    // so a caller that re-syncs controlled state on close observes the new value
    // instead of clobbering it back to the previous selection.
    const wasOpen = closePanel()
    currentOpts.onChange?.(next)
    if (wasOpen && !root.classList.contains('open') && instances.has(api)) {
      currentOpts.onOpenChange?.(false)
    }
  })

  const api: SelectApi = {
    el: root,
    panel: panel!,
    setValue,
    getValue: () => value,
    setItems,
    refresh,
    open,
    close,
    destroy,
    applyOptions,
  }
  ;(root as any).__klsSelect = api
  instances.add(api)
  registerOverlay(overlayIdForElement(root, 'ui-select'), close)

  // Mirror <select>.value so helpers like gv(id)=el.value keep working
  // without every caller having to know about the new API.
  Object.defineProperty(root, 'value', {
    configurable: true,
    get: () => value,
    set: (v) => setValue(v),
  })

  refresh()
  return api
}

;(window as any).klsSelect = { bind }
