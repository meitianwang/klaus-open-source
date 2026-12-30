import { visibleAntigravityModelOptions } from '../../../../shared/antigravity-presentation'
import { type FastModeMetadata, type FastModeState } from '../../../../shared/model-fast-mode'
import { modelOptionIsAntigravity, modelOptionIsSelectable, cursorFastMode, cursorThinkingLevel, cursorThinkingLevels, cursorVariantForThinking, cursorContextTiers, cursorVariantForContext, cursorMaxMode, cursorVariantForMaxMode, cursorVariant, modelOptionHasValue, modelOptionForValue, modelOptionsForRemembered, modelOptionsForValue, modelPreferenceKey, type CursorModelMetadata } from '../../../../shared/cursor-model-catalog'
import { antigravityThinkingLevel, antigravityThinkingLevels, antigravityVariantForThinking, isAntigravityHarnessAlias, type AntigravityModelMetadata } from '../../../../shared/antigravity-model-catalog'
import { traeThinkingLevel, traeThinkingLevels, traeThinkingLabel, traeVariantForThinking, type TraeModelMetadata } from '../../../../shared/trae-model-catalog'
import { isKiroRoutingAlias, kiroThinkingLevel, kiroThinkingLevels, kiroThinkingLabel, kiroVariantForThinking, type KiroModelMetadata } from '../../../../shared/kiro-model-catalog'
// Composer model and reasoning picker. The trigger shows the selected model and
// thinking level; the panel lists models and opens a nested thinking-level menu.
// Main and side composers keep independent session selections and menu visibility
// state. React preserves row identity so submenu refs remain valid.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { mountRetainedIsland } from './retained-island'
import { createVisibilityScope } from '../visibility-scope'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { useStore } from 'zustand'
import { Icon, rawIconHtml } from '../../components/Icon'
import { claimOverlay, overlayIdForElement, registerOverlay } from '../../app/overlay-registry'
import {
  autoUpdateFloating,
  ensureFloatingRoot,
  isInsideFloatingTarget,
  positionFloatingRect,
  watchDevicePixelRatio,
} from '../../app/floating-position'
import { knownModelSourceErrorText } from '../../app/model-source-errors'
import { showToast } from '../../app/ui-shared'
import { escapeHtml } from '../transcript/factories'
import {
  ALL_THINKING_LEVELS,
  clampedThinkingLevelFor,
  isThinkingHidden,
  isThinkingLevelValue,
  isThinkingToggle,
  itemThinkingLevels,
  THINKING_LEVEL_ITEMS,
} from './thinking-ladder'
import styles from './composer.module.css'
import type { ComposerInferenceState } from '../model-inference'
import { createPreferenceSaver } from './preference-save'
import { createThinkingSelection, createUltraSelection } from './ultra-selection'
import { isAutomaticCursorSelection } from './model-selection-values'

export { isThinkingLevelValue, THINKING_LEVEL_ITEMS }

const w = () => window as any
const tt = (key: string): string => w().tt?.(key) || ''

export interface MainModelItem extends CursorModelMetadata, AntigravityModelMetadata, TraeModelMetadata, KiroModelMetadata, FastModeMetadata {
  value: string
  label?: string
  i18nKey?: string
  tooltip?: string
  tooltipKey?: string
  supportedThinkingLevels?: string[]
  defaultThinkingLevel?: string
  // Gateway-shipped row copy: the official selector paints the brand glyph,
  // this description and the credit multiplier beside the model name.
  description?: string
  available?: boolean
  reason?: string
  mediaInputMimeTypes?: string[]
  priceFactor?: number
  icon?: string
}

export function mainModelItemDisabled(item: MainModelItem, thinkingPending: boolean): boolean {
  return thinkingPending || (modelOptionIsAntigravity(item) && !modelOptionIsSelectable(item))
}

export function isMainModelValue(value: unknown): boolean {
  if (typeof value !== 'string' || isAutomaticCursorSelection(value)
    || value.startsWith('kiro:') && isKiroRoutingAlias(value)
    || value.startsWith('antigravity:') && isAntigravityHarnessAlias(value)) return false
  if (['auto', 'high', 'medium', 'low'].includes(value)) return true
  return ['subscription:', 'custom:', 'codex:', 'cursor:', 'kimi:', 'bailian:', 'minimax:', 'zhipu:', 'ark:', 'deepseek:', 'qoder:', 'qwenwork:', 'workbuddy:', 'antigravity:', 'gemini:', 'trae:', 'kiro:']
    .some(prefix => value.startsWith(prefix) && value.length > prefix.length)
}

// The picker hides a missing, negative or zero multiplier and prints the rest
// with one decimal at most ("1.6x", "2x").
export function priceFactorLabel(factor: number | undefined): string {
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return ''
  return Number.isInteger(factor) ? String(factor) : factor.toFixed(1).replace(/\.0$/, '')
}

function thinkingLevelLabel(level: string, translate: (key: string) => string = tt): string {
  const item = THINKING_LEVEL_ITEMS.find(it => it.value === level) || THINKING_LEVEL_ITEMS[2]
  return item.i18nKey ? translate(item.i18nKey) : item.value
}

const QODER_MODEL_LABEL_KEYS: Record<string, string> = {
  'qoder:ultimate': 'qoder_model_ultimate',
  'qoder:performance': 'qoder_model_performance',
  'qoder:fast': 'qoder_model_fast',
  'qoder:efficient': 'qoder_model_efficient',
  'qoder:lite': 'qoder_model_lite',
}

export function mainModelItemLabel(
  item: MainModelItem | null,
  translate: (key: string) => string = tt,
): string {
  if (!item) return ''
  const i18nKey = item.i18nKey || QODER_MODEL_LABEL_KEYS[item.value]
  return (i18nKey ? translate(i18nKey) : '') || item.label || String(item.value || '')
}

// Rows stay name-only: catalog prose belongs to the source's own pages, and
// repeating it under every model made the list scan as documentation. Account
// and server-refusal notices still need the second line.
export function mainModelItemNote(
  item: MainModelItem,
  translate: (key: string) => string = tt,
): string | null {
  if (modelOptionIsAntigravity(item) || item.value.startsWith('trae:') || item.value.startsWith('kiro:')) return null
  const note = item.reason || (item.available === false ? translate('model_account_unavailable') : null)
  if (!note || note === mainModelItemLabel(item, translate)) return null
  return note
}

export const MODEL_SEARCH_THRESHOLD = 10

export function shouldShowModelSearch(items: readonly MainModelItem[]): boolean {
  return items.length >= MODEL_SEARCH_THRESHOLD
}

export function filterMainModelItems(
  items: readonly MainModelItem[],
  query: string,
  translate: (key: string) => string = tt,
): MainModelItem[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return items as MainModelItem[]
  return items.filter(item => {
    const colonIndex = item.value.indexOf(':')
    const bareId = colonIndex >= 0 ? item.value.slice(colonIndex + 1) : ''
    const haystack = [
      mainModelItemLabel(item, translate),
      item.value,
      bareId,
      item.description || '',
      mainModelItemNote(item, translate) || '',
      item.cursorModelId || '',
      item.antigravityFamilyId || '',
      ...(item.cursorVariants?.map(variant => variant.value) || []),
      ...(item.antigravityVariants?.map(variant => variant.value) || []),
      ...(item.traeVariants?.map(variant => variant.value) || []),
      ...(item.kiroVariants?.map(variant => variant.value) || []),
    ].join(' ').toLowerCase()
    return tokens.every(token => haystack.includes(token))
  })
}

// The engine resolves defaults. Missing or stale selections remain visibly
// unavailable until the host resolves them or the user chooses another model.
export function optimisticThinkingForModelSelection(
  items: readonly MainModelItem[],
  currentValue: string,
  currentThinkingLevel: string,
  rememberedModels: Record<string, { value: string; thinkingLevel: string }>,
  mode: string,
): string {
  const targetItem = modelOptionForValue(items, mode)
  const currentItem = modelOptionForValue(items, currentValue)
  const targetKey = modelPreferenceKey(targetItem, mode)
  const currentKey = modelPreferenceKey(currentItem, currentValue)
  let optimisticThinking = currentThinkingLevel
  if (mode.startsWith('antigravity:') && targetItem?.antigravityVariants?.length) {
    optimisticThinking = antigravityThinkingLevel(targetItem, mode) ?? optimisticThinking
  } else if (mode.startsWith('cursor:') && targetItem?.cursorVariants?.length) {
    optimisticThinking = cursorThinkingLevel(targetItem, mode) ?? optimisticThinking
  } else if (targetKey && targetKey !== currentKey) {
    const remembered = rememberedModels[targetKey]
    if (remembered && isThinkingLevelForModel(targetItem, remembered.thinkingLevel)) {
      optimisticThinking = remembered.thinkingLevel
    } else if (
      mode.startsWith('subscription:')
      && targetItem?.defaultThinkingLevel
      && isThinkingLevelForModel(targetItem, targetItem.defaultThinkingLevel)
    ) {
      optimisticThinking = targetItem.defaultThinkingLevel
    }
  }
  return optimisticThinking
}

export function mainModelMenuValue(items: MainModelItem[], resolvedMode: unknown): string {
  return typeof resolvedMode === 'string' && resolvedMode !== 'auto' && !isAutomaticCursorSelection(resolvedMode)
    && items.some(item => modelOptionHasValue(item, resolvedMode))
    ? resolvedMode
    : ''
}

export function mainModelSelectionLabel(
  items: MainModelItem[],
  value: string,
  translate: (key: string) => string = tt,
  unavailable = false,
): string {
  const selectedItem = modelOptionForValue(items, value) || null
  return selectedItem
    ? mainModelItemLabel(selectedItem, translate)
    : translate(unavailable || items.length > 0 ? 'model_selection_unavailable' : 'no_models')
}

export function concreteMainModelItems(items: MainModelItem[] | null | undefined): MainModelItem[] {
  return Array.isArray(items) ? items.filter(item => item?.value && item.value !== 'auto' && !isAutomaticCursorSelection(item.value)) : []
}

export function mainModelThinkingLevels(item: MainModelItem | null): string[] {
  if (item?.value.startsWith('kiro:') && item.kiroVariants?.length) return kiroThinkingLevels(item)
  if (item?.value.startsWith('trae:') && item.traeVariants?.length) return traeThinkingLevels(item)
  if (item?.value.startsWith('antigravity:') && item.antigravityVariants?.length) {
    return antigravityThinkingLevels(item, item.value)
  }
  if (!item?.value.startsWith('cursor:')) return itemThinkingLevels(item)
  return item.cursorVariants?.length ? cursorThinkingLevels(item, item.value)
    : (item.supportedThinkingLevels || []).filter(level => isThinkingLevelValue(level))
}

export function isThinkingLevelForModel(item: MainModelItem | null | undefined, value: unknown): value is string {
  return item?.value.startsWith('trae:') || item?.value.startsWith('kiro:') ? typeof value === 'string' && mainModelThinkingLevels(item).includes(value) : isThinkingLevelValue(value)
}

export function mainModelThinkingPresentation(
  item: MainModelItem | null,
  thinkingLevel: string,
  translate: (key: string) => string = tt,
): {
  titleKey: string
  label: string
  showBadge: boolean
  rows: Array<{ value: string; label: string; selected: boolean }>
} {
  const levels = mainModelThinkingLevels(item)
  if (item?.value.startsWith('kiro:') && item.kiroVariants?.length) {
    const native = kiroThinkingLevel(item, item.value)
    const labelFor = (level: string) => level === 'none' || level === 'disabled' ? translate('thinking_off')
      : level === 'adaptive' ? translate('thinking_on')
      : level === 'max' ? translate('kiro_thinking_max')
        : isThinkingLevelValue(level) ? thinkingLevelLabel(level, translate) : kiroThinkingLabel(item, level)
    return {
      titleKey: 'thinking_level_button_title',
      label: native ? labelFor(native) : '',
      showBadge: Boolean(native && native !== 'default' && levels.length),
      rows: levels.map(level => ({ value: level, label: labelFor(level), selected: level === native })),
    }
  }
  if (item?.value.startsWith('trae:') && item.traeVariants?.length) {
    const native = traeThinkingLevel(item, item.value)
    const labelFor = (level: string) => {
      const displayLevel = level === 'light' ? 'low' : level === 'extra_high' ? 'xhigh' : level
      return isThinkingLevelValue(displayLevel) ? thinkingLevelLabel(displayLevel, translate) : traeThinkingLabel(item, level)
    }
    return {
      titleKey: 'thinking_level_button_title',
      label: native ? labelFor(native) : '',
      showBadge: Boolean(native),
      rows: levels.map(level => ({ value: level, label: labelFor(level), selected: level === native })),
    }
  }
  if (item?.value.startsWith('antigravity:') && item.antigravityVariants?.length) {
    const selected = modelOptionForValue([item], item.value) || item
    const native = antigravityThinkingLevel(item, item.value)
      ?? (item.defaultThinkingLevel && levels.includes(item.defaultThinkingLevel) ? item.defaultThinkingLevel : undefined)
    const displayLevel = native
    const labelFor = (level: string) => selected.antigravityThinkingToggle
      ? translate(level === 'off' ? 'thinking_off' : 'thinking_on') : thinkingLevelLabel(level, translate)
    return {
      titleKey: 'thinking_level_button_title',
      label: displayLevel ? labelFor(displayLevel) : '',
      showBadge: Boolean(displayLevel),
      rows: levels.map(level => ({ value: level, label: labelFor(level), selected: level === displayLevel })),
    }
  }
  if (item?.value.startsWith('cursor:')) {
    const selected = modelOptionForValue([item], item.value) || item
    const native = cursorThinkingLevel(item, item.value) ?? item.defaultThinkingLevel
    const displayLevel = native
    const labelFor = (level: string) => selected.cursorThinkingToggle
      ? translate(level === 'off' ? 'thinking_off' : 'thinking_on') : thinkingLevelLabel(level, translate)
    return {
      titleKey: 'thinking_level_button_title',
      label: displayLevel ? labelFor(displayLevel) : '',
      showBadge: Boolean(displayLevel),
      rows: levels.map(level => ({ value: level, label: labelFor(level), selected: level === displayLevel })),
    }
  }
  const displayLevel = clampedThinkingLevelFor(item, thinkingLevel) ?? thinkingLevel
  const toggle = isThinkingToggle(levels)
  return {
    titleKey: 'thinking_level_button_title',
    label: toggle ? translate(displayLevel === 'off' ? 'thinking_off' : 'thinking_on') : thinkingLevelLabel(displayLevel, translate),
    showBadge: !isThinkingHidden(levels),
    rows: toggle ? [
      { value: 'off', label: translate('thinking_off'), selected: displayLevel === 'off' },
      { value: levels.find(level => level !== 'off')!, label: translate('thinking_on'), selected: displayLevel !== 'off' },
    ] : levels.map(level => ({ value: level, label: thinkingLevelLabel(level, translate), selected: level === displayLevel })),
  }
}

interface ModelSelectState {
  items: MainModelItem[]
  value: string
  unavailable: boolean
  loading: boolean
  disabled: boolean
  thinkingLevel: string
  thinkingPending: boolean
  ultraMode: boolean
  ultraPending: boolean
  fastMode: boolean
  fastModeSupported: boolean
  fastModeBilling?: FastModeState['billing']
  fastModePending: boolean
  open: boolean
  // 子菜单只存开关：锚点是主面板里的配置行，定位时按 ref 现取。
  submenuOpen: boolean
  submenuKind: 'thinking' | 'context' | 'max'
  runtime: ComposerInferenceState | null
  rememberedModels: Record<string, { value: string; thinkingLevel: string }>
}

export interface ModelSelectApi {
  close(): void
  setVisible(visible: boolean): void
  dispose(): void
  setDisabled(disabled: boolean): void
  setItems(next: MainModelItem[] | null | undefined, opts?: { value?: string; thinkingLevel?: string; ultraMode?: boolean; fastMode?: boolean; fastModeSupported?: boolean; fastModeBilling?: FastModeState['billing']; unavailable?: boolean; loading?: boolean }): void
  setValue(next: string): void
  setRuntime(next: ComposerInferenceState | null): void
  refresh(): void
}

export function modelSelectSessionId(sessionId: string | null | undefined): string | undefined {
  const normalized = String(sessionId || '').trim()
  return normalized || undefined
}

export function hasConfiguredMainModel(items: MainModelItem[]): boolean {
  return items.length > 0
}

// The trigger shows "loading" only while NO usable rows exist for this source.
// A cached catalog for the same source keeps the picker live while a refresh
// revalidates it in the background: host stalls (engine reconnects, frozen I/O)
// must not blank a draft composer that already knows its models.
export function catalogNeedsLoading(
  source: string,
  cachedSource: string | null | undefined,
  cachedItems: MainModelItem[] | null | undefined,
): boolean {
  return !source || cachedSource !== source || !Array.isArray(cachedItems) || cachedItems.length === 0
}

export function modelSelectTriggerAction(items: MainModelItem[], open: boolean): 'empty' | 'open' | 'close' {
  if (!hasConfiguredMainModel(items)) return 'empty'
  return open ? 'close' : 'open'
}

export function modelSelectRunningTooltip(
  options: {
    running: boolean
    open: boolean
    disabled: boolean
    hasModels: boolean
    tooltipFreeZone?: boolean
  },
  translate: (key: string) => string = tt,
): string {
  if (!options.running || options.open || options.disabled || !options.hasModels || options.tooltipFreeZone) return ''
  return translate('main_model_running_switch_tooltip')
}

/**
 * Whether the reasoning-level submenu may be on screen.
 *
 * It is anchored to the "reasoning level" row INSIDE the main panel, so it has no
 * anchor unless the panel is open AND that row exists. The row disappears when the
 * selected model offers fewer than two rungs, which a background preferences push
 * can do while both surfaces are open — testing only the two open flags left an
 * empty submenu panel parked next to the model list (measured: a 128×10 box with
 * zero rows in it).
 */
export function modelSelectSubmenuVisible(
  open: boolean,
  submenuOpen: boolean,
  rowVisible: boolean,
): boolean {
  // The reasoning row also hosts the local Ultra pick, so a narrow native
  // ladder no longer hides it; only the caller's row gate takes it away.
  return open && submenuOpen && rowVisible
}

interface MountModelSelectOptions {
  onEmptyClick?: () => void
  onFastModeChange?: () => void
  getSessionId?: () => string | null | undefined
}

/**
 * A sign-out-driven preparation failure is expected, not a model fault: the
 * user removed the credential on purpose and the settings surface already
 * shows the signed-out state. Announcing it as a failure would report the
 * logout itself as broken.
 */
export function modelUpdateAnnounceable(update: { status?: string; quiet?: boolean } | null | undefined): boolean {
  return update?.status === 'failed' && update.quiet !== true
}

/**
 * Model failures are transient toasts, never a standing line inside the
 * composer: the input box stays free of status chrome, and a failure the user
 * has already seen does not occupy space on every later visit to the thread.
 * Model switches themselves still apply silently — only a failed publication
 * or preference write speaks, because silence there would leave the selector
 * claiming a pick that never landed.
 */
export function modelUpdateFailureText(update: { error?: string } | null | undefined, translate: (key: string) => string = tt): string {
  const raw = update?.error?.trim() ?? ''
  const detail = raw ? (knownModelSourceErrorText(raw, translate) ?? raw) : translate('model_update_failed_unknown')
  return `${translate('model_update_failed')} ${detail}`
}

export function preferenceSaveFailureText(message: string, translate: (key: string) => string = tt): string {
  const raw = message.trim()
  const resolved = raw ? (knownModelSourceErrorText(raw, translate) ?? raw) : ''
  const detail = resolved ? ` ${resolved}` : ''
  return `${translate('model_preference_save_failed')}${detail}`
}

export function FastModeToggle({ enabled, supported = false, billing, busy = false, onChange, translate = tt }: {
  enabled: boolean
  supported?: boolean
  billing?: FastModeState['billing']
  busy?: boolean
  onChange: (enabled: boolean) => void
  translate?: (key: string) => string
}) {
  if (!supported) return null
  return (
    <button
      type="button"
      className={`kls-select-item ${styles['main-model-fast-row']}`}
      role="switch"
      aria-checked={enabled}
      disabled={busy}
      aria-busy={busy}
      aria-label={translate('codex_fast_mode')}
      onClick={event => {
        event.stopPropagation()
        onChange(!enabled)
      }}
    >
      <Icon name={fastModeIconName(enabled)} size={16} />
      <span className="kls-select-item-copy">
        <span className="kls-select-item-label">{translate('codex_fast_mode')}</span>
        <span className="kls-select-item-desc">{translate(billing === 'extraCredits' ? 'fast_mode_extra_credits_description' : 'codex_fast_mode_description')}</span>
      </span>
      <span className={styles['main-model-fast-switch']} aria-hidden="true" />
    </button>
  )
}

export function fastModeIconName(enabled: boolean): 'tc-lightning' | 'tc-lightning-fill' {
  return enabled ? 'tc-lightning-fill' : 'tc-lightning'
}

function cursorContextTierLabel(item: MainModelItem | null, tier: string): string {
  const definition = item?.cursorParameterDefinitions?.find(entry => entry.id === 'context')
  return definition?.values.find(entry => entry.value === tier)?.displayName || tier
}

function ModelSelectMenu({ store, onEmptyClick, saveModel, saveThinkingLevel, saveUltraMode, saveFastMode, rootEl, titleKey, title }: {
  store: StoreApi<ModelSelectState>
  onEmptyClick?: () => void
  saveModel: (mode: string) => Promise<void>
  saveThinkingLevel: (level: string) => Promise<void>
  saveUltraMode: (enabled: boolean) => Promise<void>
  saveFastMode: (enabled: boolean) => Promise<void>
  rootEl: HTMLElement
  titleKey: string
  title: string
}) {
  const items = useStore(store, s => s.items)
  const value = useStore(store, s => s.value)
  const unavailable = useStore(store, s => s.unavailable)
  const loading = useStore(store, s => s.loading)
  const disabled = useStore(store, s => s.disabled)
  const thinkingLevel = useStore(store, s => s.thinkingLevel)
  const thinkingPending = useStore(store, s => s.thinkingPending)
  const ultraMode = useStore(store, s => s.ultraMode)
  const ultraPending = useStore(store, s => s.ultraPending)
  const fastMode = useStore(store, s => s.fastMode)
  const fastModePending = useStore(store, s => s.fastModePending)
  const fastModeSupported = useStore(store, s => s.fastModeSupported)
  const fastModeBilling = useStore(store, s => s.fastModeBilling)
  const open = useStore(store, s => s.open)
  const submenuOpen = useStore(store, s => s.submenuOpen)
  const submenuKind = useStore(store, s => s.submenuKind)
  const runtime = useStore(store, s => s.runtime)
  const rememberedModels = useStore(store, s => s.rememberedModels)
  // A failed publication is announced ONCE per change: the toast is the whole
  // surface now, and re-announcing on every re-render or session switch would
  // stack duplicates for a failure the user already saw.
  const announcedFailure = useRef<string | null>(null)
  useEffect(() => {
    const update = runtime?.modelUpdate
    if (!modelUpdateAnnounceable(update)) return
    if (announcedFailure.current === update!.changeId) return
    announcedFailure.current = update!.changeId
    showToast(modelUpdateFailureText(update))
  }, [runtime])
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const thinkingRowRef = useRef<HTMLButtonElement>(null)
  const contextRowRef = useRef<HTMLButtonElement>(null)
  const maxRowRef = useRef<HTMLButtonElement>(null)
  const [searchQuery, setSearchQuery] = useState('')
  // refresh() 强制重渲（语言切换后 tt 输出变化）。
  const [, force] = useState(0)
  ;(store as any).__forceRender = () => force(v => v + 1)

  const selectedItem = modelOptionForValue(items, value) || null
  const rememberedModes: Record<string, string> = {}
  for (const [key, entry] of Object.entries(rememberedModels)) rememberedModes[key] = entry.value
  const visibleItems = visibleAntigravityModelOptions(modelOptionsForRemembered(items, value, rememberedModes))
  const showSearch = shouldShowModelSearch(visibleItems)
  const filteredItems = showSearch ? filterMainModelItems(visibleItems, searchQuery) : visibleItems
  const cursorFast = cursorFastMode(selectedItem, value)
  const cursorContexts = value.startsWith('cursor:') ? cursorContextTiers(selectedItem, value) : []
  const cursorMax = value.startsWith('cursor:') ? cursorMaxMode(selectedItem, value) : { enabled: false, supported: false }
  const contextRowVisible = cursorContexts.length > 1
  const maxRowVisible = cursorMax.supported
  const shownFastMode = value.startsWith('cursor:') && !fastModePending ? cursorFast.enabled : fastMode
  const supportsFastMode = value.startsWith('cursor:') ? cursorFast.supported : fastModeSupported && selectedItem?.supportsFastMode === true
  const levels = mainModelThinkingLevels(selectedItem)
  const thinkingPresentation = mainModelThinkingPresentation(selectedItem, thinkingLevel)
  const thinkingRowVisible = !loading && thinkingPresentation.rows.length > 0

  const close = () => store.setState({ open: false, submenuOpen: false })
  const submenuAnchorVisible = submenuKind === 'context' ? contextRowVisible : submenuKind === 'max' ? maxRowVisible : thinkingRowVisible
  const submenuVisible = modelSelectSubmenuVisible(open, submenuOpen, submenuAnchorVisible)
  const submenuRows = submenuKind === 'context'
    ? cursorContexts.map(tier => ({ value: tier, label: cursorContextTierLabel(selectedItem, tier), selected: tier === cursorVariant(selectedItem, value)?.parameters.context }))
    : submenuKind === 'max'
      ? [{ value: 'on', label: tt('cursor_max_on'), selected: cursorMax.enabled }, { value: 'off', label: tt('cursor_max_off'), selected: !cursorMax.enabled }]
      : thinkingPresentation.rows.map(row => ({ value: row.value, label: row.label, selected: row.selected }))
  const submenuDisabled = submenuKind === 'thinking' ? thinkingPending || ultraPending : false

  // A pending conversation has no model to name yet. Remove the trigger from
  // the composer instead of keeping a placeholder where the previous
  // conversation's model used to sit, and close any menu it left open.
  useEffect(() => {
    if (loading) store.setState({ open: false, submenuOpen: false })
  }, [loading, store])

  const chooseModel = async (mode: string) => {
    if (!isMainModelValue(mode)) return
    if (!items.some(item => modelOptionHasValue(item, mode))) return
    await saveModel(mode)
  }

  const chooseThinkingLevel = async (level: string) => {
    if (!isThinkingLevelForModel(selectedItem, level) || thinkingPending) return
    // The host saves the native rung and exit from Ultra as one selection.
    await saveThinkingLevel(level)
  }

  // Context tier and Max mode are exact variant identities: switching saves the
  // concrete member instead of re-deriving it from the family default.
  const chooseContextTier = async (tier: string) => {
    const variant = cursorVariantForContext(selectedItem, value, tier)
    if (!variant || variant.value === value) return
    await saveModel(variant.value)
  }

  const chooseMaxMode = async (enabled: boolean) => {
    const variant = cursorVariantForMaxMode(selectedItem, value, enabled)
    if (!variant || variant.value === value) return
    await saveModel(variant.value)
  }

  useEffect(() => {
    if (!open || !showSearch) setSearchQuery('')
  }, [open, showSearch])

  // Outside-click and Escape dismissal (recognizes portaled panel and submenu).
  useEffect(() => {
    if (!open) return
    const onDocClick = (event: MouseEvent) => {
      if (isInsideFloatingTarget(event.target, rootEl, panelRef.current, submenuRef.current)) return
      close()
    }
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (event.target === searchInputRef.current && searchInputRef.current?.value) {
        event.preventDefault()
        setSearchQuery('')
        return
      }
      close()
    }
    document.addEventListener('click', onDocClick)
    document.addEventListener('keydown', onKeydown)
    return () => {
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKeydown)
    }
  }, [open])

  // Position above the trigger before first paint using the unified floating
  // engine so entrance animations, short viewports, and multi-DPI scale factors
  // never cause a jump or clipping.
  useLayoutEffect(() => {
    if (!open || !panelRef.current || !triggerRef.current) return
    const targetPanel = panelRef.current
    const handle = autoUpdateFloating(triggerRef.current, targetPanel, {
      placement: 'top',
      align: 'start',
      offset: 4,
      margin: 8,
      maxHeightCap: Math.max(120, window.innerHeight - 24),
      scrollBehavior: 'reposition',
      onDisconnect: close,
    })
    targetPanel.querySelector(`.${styles['main-model-list']} .kls-select-item.is-selected`)?.scrollIntoView({ block: 'nearest' })
    if (showSearch) {
      searchInputRef.current?.focus({ preventScroll: true })
    }
    return () => handle.dispose()
  }, [open, items, value, showSearch])

  // Submenu positioning: right of panel first, flipping left when space runs
  // out, vertically aligned to the hovered row with device-pixel snapping.
  useLayoutEffect(() => {
    const submenu = submenuRef.current
    const panel = panelRef.current
    const anchor = submenuKind === 'context' ? contextRowRef.current : submenuKind === 'max' ? maxRowRef.current : thinkingRowRef.current
    if (!submenuVisible || !submenu || !panel || !anchor) return
    const placeSubmenu = () => {
      if (!submenu.isConnected || !panel.isConnected || !anchor.isConnected) return
      const anchorRect = anchor.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      positionFloatingRect(
        {
          left: panelRect.left,
          right: panelRect.right,
          width: panelRect.width,
          top: anchorRect.top,
          bottom: anchorRect.bottom,
          height: anchorRect.height,
        },
        submenu,
        { placement: 'right', align: 'start', offset: 6, margin: 8 },
      )
    }
    placeSubmenu()
    const onResize = () => placeSubmenu()
    window.addEventListener('resize', onResize)
    window.visualViewport?.addEventListener('resize', onResize)
    const stopDpr = watchDevicePixelRatio(onResize)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize)
      try {
        ro.observe(panel)
        ro.observe(submenu)
      } catch {}
    }
    return () => {
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener('resize', onResize)
      stopDpr()
      ro?.disconnect()
    }
  }, [submenuVisible, submenuKind, items, value, thinkingLevel])

  const thinkingRowLabel = thinkingPresentation.showBadge ? thinkingPresentation.label : ''

  if (loading) return null

  const modelLabel = mainModelSelectionLabel(items, value, tt, unavailable)
  // Max mode is part of the serving identity; the trigger names it so the
  // composer never hides which projection a turn will use.
  const triggerModelLabel = cursorMax.enabled ? `${modelLabel} Max` : modelLabel
  // 触发器只显示模型 + 当前档位；含义由面板内「推理强度」行自解释。
  // 模型无任何可推理档（如 qoder 非 reasoning 模型）时不挂档位角标。
  const triggerHtml = (supportsFastMode || cursorFast.enabled
      ? `<span class="${styles['main-model-trigger-fast']}" role="img" aria-label="${escapeHtml(tt('codex_fast_mode'))}">${rawIconHtml(fastModeIconName(shownFastMode), { size: 12 })}</span>`
      : '')
    + `<span class="${styles['main-model-trigger-model']}">${escapeHtml(triggerModelLabel)}</span>`
    + (!thinkingRowLabel ? '' : `<span class="${styles['main-model-trigger-thinking']}">${escapeHtml(thinkingRowLabel)}</span>`)


  const tooltipFreeZone = Boolean(rootEl.closest?.('[data-klaus-tooltips="off"], [data-mode="side-chat"]'))
    || rootEl.id === 'side-model-select'
    || rootEl.id === 'left-side-model-select'
  const runningTip = modelSelectRunningTooltip({
    running: Boolean(runtime?.running),
    open,
    disabled,
    hasModels: hasConfiguredMainModel(items),
    tooltipFreeZone,
  })

  const portalTarget = open && rootEl?.ownerDocument?.body ? ensureFloatingRoot(rootEl.ownerDocument) : null
  const panelOwnerId = rootEl?.id || undefined

  const panelNode = (
      <div
        className={`kls-select-panel kls-select--flat ${styles['main-model-menu-panel']}`}
        data-select-owner-id={panelOwnerId}
        hidden={!open}
        ref={panelRef}
      >
        {showSearch && (
          <div className={styles['main-model-search']} onClick={event => event.stopPropagation()}>
            <span className={styles['main-model-search-icon']} aria-hidden="true">
              <Icon name="search" size={14} />
            </span>
            <input
              ref={searchInputRef}
              type="search"
              data-model-search="true"
              value={searchQuery}
              placeholder={tt('model_search_placeholder')}
              aria-label={tt('model_search_placeholder')}
              autoComplete="off"
              spellCheck={false}
              onChange={event => setSearchQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && searchQuery.trim()) {
                  const first = filteredItems.find(item => !mainModelItemDisabled(item, thinkingPending))
                  if (!first) return
                  event.preventDefault()
                  event.stopPropagation()
                  void chooseModel(String(first.value))
                  return
                }
                if (event.key === 'ArrowDown') {
                  const firstBtn = listRef.current?.querySelector<HTMLButtonElement>('button.kls-select-item:not(:disabled)')
                  if (!firstBtn) return
                  event.preventDefault()
                  firstBtn.focus()
                }
              }}
            />
          </div>
        )}
        {/* 主面板：模型列表固定高度内滚动，底部常驻「推理强度 当前值 ›」一行。
            选中模型无可推理档时整行隐藏，不留死控件。 */}
        <div
          className={`${styles['main-model-list']}${showSearch ? ` ${styles['main-model-list-searchable']}` : ''}`}
          ref={listRef}
        >
          {filteredItems.length > 0 ? filteredItems.map(item => (
            <button
              key={item.antigravityFamilyId ? `antigravity:${item.antigravityFamilyId}` : item.cursorModelId || String(item.value)}
              data-model-value={item.value}
              data-cursor-model-id={item.cursorModelId}
              data-antigravity-family-id={item.antigravityFamilyId}
              type="button"
              disabled={mainModelItemDisabled(item, thinkingPending)}
              className={`kls-select-item${modelOptionHasValue(item, value) ? ' is-selected' : ''}`}
              onClick={(event) => {
                event.stopPropagation()
                void chooseModel(String(item.value))
              }}
            >
              {item.icon ? <img className={styles['main-model-item-icon']} src={item.icon} alt="" aria-hidden="true" /> : null}
              <span className="kls-select-item-copy">
                <span className="kls-select-item-label">{mainModelItemLabel(item)}</span>
                {mainModelItemNote(item)
                  ? <span className="kls-select-item-desc">{mainModelItemNote(item)}</span>
                  : null}
              </span>
              {priceFactorLabel(item.priceFactor)
                ? <span className={styles['main-model-item-factor']}>{priceFactorLabel(item.priceFactor)}x</span>
                : null}
            </button>
          )) : (
            <div className={`kls-select-item ${styles['main-model-empty']}`} aria-disabled="true">
              <span className="kls-select-item-copy">
                <span className="kls-select-item-label">
                  {tt(visibleItems.length > 0 ? 'no_matching_models' : 'no_models')}
                </span>
              </span>
            </div>
          )}
        </div>
        {supportsFastMode && (
          <>
            <div className={styles['main-model-menu-separator']} />
            <FastModeToggle supported={supportsFastMode} billing={fastModeBilling}
              enabled={shownFastMode}
              busy={fastModePending} onChange={enabled => { void saveFastMode(enabled) }} />
          </>
        )}
        {thinkingRowVisible && (
          <>
            <div className={styles['main-model-menu-separator']} />
            {/* hover 已可能把子菜单带出来，点击若再 toggle 会把它关掉
                （hover-开 → click-关的反直觉序列）；点击始终展开。 */}
            <button
              type="button"
              className={`kls-select-item ${styles['main-model-submenu-row']}`}
              ref={thinkingRowRef}
              aria-haspopup="menu"
              aria-expanded={submenuVisible ? 'true' : 'false'}
              onClick={(event) => {
                event.stopPropagation()
                store.setState({ submenuKind: 'thinking', submenuOpen: true })
              }}
              onMouseEnter={() => store.setState({ submenuKind: 'thinking', submenuOpen: true })}
            >
              <span className="kls-select-item-copy">
                <span className="kls-select-item-label">{tt(thinkingPresentation.titleKey)}</span>
                {thinkingRowLabel ? <span className="kls-select-item-desc">{thinkingRowLabel}</span> : null}
              </span>
              <span className={styles['main-model-submenu-caret']} aria-hidden="true">›</span>
            </button>
          </>
        )}
        {contextRowVisible && (
          <>
            <div className={styles['main-model-menu-separator']} />
            <button
              type="button"
              className={`kls-select-item ${styles['main-model-submenu-row']}`}
              ref={contextRowRef}
              aria-haspopup="menu"
              aria-expanded={submenuVisible && submenuKind === 'context' ? 'true' : 'false'}
              onClick={(event) => {
                event.stopPropagation()
                store.setState({ submenuKind: 'context', submenuOpen: true })
              }}
              onMouseEnter={() => store.setState({ submenuKind: 'context', submenuOpen: true })}
            >
              <span className="kls-select-item-copy">
                <span className="kls-select-item-label">{tt('cursor_context_row')}</span>
                <span className="kls-select-item-desc">{cursorContextTierLabel(selectedItem, cursorVariant(selectedItem, value)?.parameters.context ?? '')}</span>
              </span>
              <span className={styles['main-model-submenu-caret']} aria-hidden="true">›</span>
            </button>
          </>
        )}
        {maxRowVisible && (
          <>
            <div className={styles['main-model-menu-separator']} />
            <button
              type="button"
              className={`kls-select-item ${styles['main-model-submenu-row']}`}
              ref={maxRowRef}
              aria-haspopup="menu"
              aria-expanded={submenuVisible && submenuKind === 'max' ? 'true' : 'false'}
              onClick={(event) => {
                event.stopPropagation()
                store.setState({ submenuKind: 'max', submenuOpen: true })
              }}
              onMouseEnter={() => store.setState({ submenuKind: 'max', submenuOpen: true })}
            >
              <span className="kls-select-item-copy">
                <span className="kls-select-item-label">{tt('cursor_max_row')}</span>
                <span className="kls-select-item-desc">{cursorMax.enabled ? tt('cursor_max_on') : tt('cursor_max_off')}</span>
              </span>
              <span className={styles['main-model-submenu-caret']} aria-hidden="true">›</span>
            </button>
          </>
        )}
      </div>
  )
  const submenuNode = (
      <div
        className={`kls-select-panel kls-select--flat ${styles['main-model-submenu-panel']}`}
        data-select-owner-id={panelOwnerId}
        hidden={!submenuVisible}
        ref={submenuRef}
        role="menu"
      >
        {submenuRows.map(row => {
          const selected = row.selected
          return (
            <button
              key={row.value}
              type="button"
              disabled={submenuDisabled}
              role="menuitemradio"
              aria-checked={selected}
              className={`kls-select-item${selected ? ' is-selected' : ''}`}
              onClick={(event) => {
                event.stopPropagation()
                if (submenuKind === 'context') void chooseContextTier(row.value)
                else if (submenuKind === 'max') void chooseMaxMode(row.value === 'on')
                else void chooseThinkingLevel(row.value)
              }}
            >
              <span className="kls-select-item-copy">
                <span className="kls-select-item-label">{row.label}</span>
              </span>
            </button>
          )
        })}
      </div>
  )

  return (
    <>
      <button
        type="button" className="kls-select-trigger" aria-haspopup="menu" aria-expanded={open ? 'true' : 'false'}
        disabled={disabled}
        ref={triggerRef}
        {...(titleKey ? { 'data-i18n-title': titleKey } : {})}
        {...(title && !runningTip ? { title } : {})}
        {...(runningTip ? { 'data-klaus-tip': runningTip, 'data-klaus-tip-placement': 'top' } : {})}
        onClick={(event) => {
          event.stopPropagation()
          const action = modelSelectTriggerAction(items, open)
          if (action === 'empty') {
            onEmptyClick?.()
            return
          }
          if (action === 'close') close()
          else {
            claimOverlay(overlayIdForElement(rootEl, 'model-select'))
            rootEl.classList.add('open')
            store.setState({ open: true })
          }
        }}
        dangerouslySetInnerHTML={{ __html: `<span class="kls-select-text ${styles['main-model-trigger-text']}">${triggerHtml}</span>${rawIconHtml('chevron-down', { cls: 'kls-select-caret', size: 12 })}` }}
      />
      {portalTarget ? createPortal(panelNode, portalTarget) : panelNode}
      {portalTarget ? createPortal(submenuNode, portalTarget) : submenuNode}
    </>
  )
}

const modelSelectRoots = new Map<HTMLElement, Root>()

export interface MainModelPaletteModelItem {
  value: string
  label: string
  description?: string
  active: boolean
  available: boolean
  reason?: string
}

export interface MainModelPaletteThinkingItem {
  value: string
  label: string
  active: boolean
}

export interface MainModelPaletteSnapshot {
  disabled: boolean
  loading: boolean
  unavailable: boolean
  currentModelValue: string
  currentModelLabel: string
  currentThinkingLabel: string
  models: MainModelPaletteModelItem[]
  thinkingLevels: MainModelPaletteThinkingItem[]
}

export interface MainModelPaletteBridge {
  getSnapshot(): MainModelPaletteSnapshot
  selectModel(value: string): Promise<void>
  selectThinkingLevel(level: string): Promise<void>
}

let activeMainModelPaletteBridge: MainModelPaletteBridge | null = null

export function getMainModelPaletteBridge(): MainModelPaletteBridge | null {
  return activeMainModelPaletteBridge
}

/**
 * 挂载模型菜单到 root（对齐 bindMainModelMenu 签名与返回 api）。root 的
 * title/data-i18n-title 迁到 trigger（旧版同款处理）；open 类经 store 订阅
 * 同步到 root（样式钩子）。
 */
export function mountModelSelect(
  root: HTMLElement | null,
  { onEmptyClick, onFastModeChange, getSessionId }: MountModelSelectOptions = {},
): ModelSelectApi | null {
  if (!root) return null
  const titleKey = root.dataset.i18nTitle || ''
  const title = titleKey ? tt(titleKey) : (root.getAttribute('title') || '')
  root.removeAttribute('title')
  root.removeAttribute('data-i18n-title')

  const store = createStore<ModelSelectState>(() => ({
    items: [],
    value: '',
    unavailable: false,
    loading: false,
    disabled: false,
    thinkingLevel: 'medium',
    thinkingPending: false,
    ultraMode: false,
    ultraPending: false,
    fastMode: false,
    fastModeSupported: false,
    fastModePending: false,
    open: false,
    submenuOpen: false,
    submenuKind: 'thinking',
    runtime: null,
    rememberedModels: {},
  })) as StoreApi<ModelSelectState>
  const sessionId = () => modelSelectSessionId(getSessionId?.())
  let scope = sessionId()
  const scopeKey = (id: string | undefined) => id || '__default__'
  const rememberedByScope = new Map<string, Record<string, { value: string; thinkingLevel: string }>>()
  const readRememberedScope = (id: string | undefined) => rememberedByScope.get(scopeKey(id)) ?? {}
  const recordRememberedSelection = (
    items: MainModelItem[],
    mode: string,
    level: string,
    explicit: boolean,
  ): Record<string, { value: string; thinkingLevel: string }> => {
    const current = readRememberedScope(scope)
    if (!isMainModelValue(mode)) return current
    const item = modelOptionForValue(items, mode)
    const key = modelPreferenceKey(item, mode)
    if (!key) return current
    const isVariantFamily = Boolean(
      item?.antigravityVariants?.length || item?.cursorVariants?.length || item?.traeVariants?.length || item?.kiroVariants?.length,
    )
    if (!explicit && !isVariantFamily && Object.keys(current).length > 0 && !(key in current)) {
      return current
    }
    const effectiveLevel = mode.startsWith('antigravity:') && item?.antigravityVariants?.length
      ? (antigravityThinkingLevel(item, mode) ?? level)
      : mode.startsWith('cursor:') && item?.cursorVariants?.length
        ? (cursorThinkingLevel(item, mode) ?? level)
        : level
    const prev = current[key]
    if (prev && prev.value === mode && prev.thinkingLevel === effectiveLevel) return current
    const next = { ...current, [key]: { value: mode, thinkingLevel: effectiveLevel } }
    rememberedByScope.set(scopeKey(scope), next)
    return next
  }
  let fastModeSaveRevision = 0
  let thinkingSaveRevision = 0
  let thinkingPersistencePending = false
  let thinkingPersistenceToken: symbol | null = null
  const modelSaver = createPreferenceSaver({
    getSessionId: sessionId,
    getValue: () => ({ value: store.getState().value, thinkingLevel: store.getState().thinkingLevel }),
    isEqual: (left, right) => left.value === right.value && left.thinkingLevel === right.thinkingLevel,
    setValue: next => {
      const state = store.getState()
      const rememberedModels = recordRememberedSelection(state.items, next.value, next.thinkingLevel, false)
      store.setState({ value: next.value, thinkingLevel: next.thinkingLevel, rememberedModels, open: false, submenuOpen: false })
    },
    onError: error => {
      console.warn('[main-model] set failed:', error)
      showToast(preferenceSaveFailureText(error instanceof Error ? error.message : String(error)))
      w().refreshComposerPreferences?.()
      w().refreshSideModelButton?.()
    },
  })
  const thinkingSaver = createPreferenceSaver({
    getSessionId: sessionId,
    getValue: () => ({ value: store.getState().value, level: store.getState().thinkingLevel, ultraMode: store.getState().ultraMode }),
    isEqual: (left, right) => left.value === right.value && left.level === right.level && left.ultraMode === right.ultraMode,
    setValue: selection => {
      const state = store.getState()
      const rememberedModels = recordRememberedSelection(state.items, selection.value, selection.level, true)
      store.setState({ value: selection.value, thinkingLevel: selection.level, ultraMode: selection.ultraMode, rememberedModels, open: false, submenuOpen: false })
    },
    onError: error => {
      console.warn('[thinking-level] set failed:', error)
      showToast(preferenceSaveFailureText(error instanceof Error ? error.message : String(error)))
      w().refreshComposerPreferences?.()
      w().refreshSideModelButton?.()
    },
  })
  const fastModeSaver = createPreferenceSaver({
    getSessionId: sessionId,
    getValue: () => store.getState().fastMode,
    setValue: fastMode => store.setState({ fastMode }),
    onError: error => {
      console.warn('[codex-fast-mode] set failed:', error)
      showToast(preferenceSaveFailureText(error instanceof Error ? error.message : String(error)))
      w().refreshComposerPreferences?.()
      w().refreshSideModelButton?.()
    },
  })
  const thinkingSelection = createThinkingSelection({
    getSelection: () => ({ sessionId: sessionId(), level: store.getState().thinkingLevel, model: store.getState().value }),
    save: async (level, id) => {
      const token = Symbol()
      thinkingPersistenceToken = token
      thinkingPersistencePending = true
      try {
        const state = store.getState()
        const currentItem = modelOptionForValue(state.items, state.value)
        const nextVariantValue = state.value.startsWith('antigravity:') && currentItem?.antigravityVariants?.length
          ? (antigravityVariantForThinking(currentItem, state.value, level)?.value ?? state.value)
          : state.value.startsWith('cursor:') && currentItem?.cursorVariants?.length
            ? (cursorVariantForThinking(currentItem, state.value, level)?.value ?? state.value)
            : state.value.startsWith('trae:') && currentItem?.traeVariants?.length
              ? (traeVariantForThinking(currentItem, state.value, level)?.value ?? state.value)
              : state.value.startsWith('kiro:') && currentItem?.kiroVariants?.length
                ? (kiroVariantForThinking(currentItem, state.value, level)?.value ?? state.value)
                : state.value
        const nextThinkingState = state.value.startsWith('trae:') || state.value.startsWith('kiro:') ? state.thinkingLevel : level
        await thinkingSaver.save({ value: nextVariantValue, level: nextThinkingState, ultraMode: state.ultraMode }, async () => {
          await w().klaus.session.setThinkingLevel(level, id)
          await Promise.all([w().refreshComposerPreferences?.(), w().refreshSideModelButton?.()])
        })
      } finally {
        if (thinkingPersistenceToken === token) {
          thinkingPersistencePending = false
          thinkingPersistenceToken = null
        }
      }
    },
    onError: error => {
      showToast(preferenceSaveFailureText(error instanceof Error ? error.message : String(error)))
    },
  })
  const ultraSaver = createPreferenceSaver({
    getSessionId: sessionId,
    getValue: () => store.getState().ultraMode,
    setValue: ultraMode => store.setState({ ultraMode, open: false, submenuOpen: false }),
    onError: error => {
      console.warn('[ultra-mode] set failed:', error)
      showToast(preferenceSaveFailureText(error instanceof Error ? error.message : String(error)))
      w().refreshComposerPreferences?.()
      w().refreshSideModelButton?.()
    },
  })
  const ultraSelection = createUltraSelection({
    getSelection: () => ({ sessionId: sessionId(), enabled: store.getState().ultraMode, model: store.getState().value }),
    save: async (enabled, id) => {
      await ultraSaver.save(enabled, async value => {
        await w().klaus.session.setUltraMode(value, id)
        await Promise.all([w().refreshComposerPreferences?.(), w().refreshSideModelButton?.()])
      })
    },
    onError: error => {
      showToast(preferenceSaveFailureText(error instanceof Error ? error.message : String(error)))
    },
  })
  const syncScope = () => {
    const next = sessionId()
    if (next === scope) return
    scope = next
    thinkingSelection.invalidate()
    ultraSelection.invalidate()
    thinkingSaveRevision++
    thinkingPersistencePending = false
    thinkingPersistenceToken = null
    modelSaver.invalidate()
    thinkingSaver.invalidate()
    fastModeSaver.invalidate()
    ultraSaver.invalidate()
    fastModeSaveRevision++
    ultraSaveRevision++
    store.setState({ runtime: null, thinkingLevel: 'medium', ultraMode: false, fastMode: false, fastModePending: false, thinkingPending: false, ultraPending: false, open: false, submenuOpen: false, rememberedModels: readRememberedScope(next) })
  }
  const close = () => {
    store.setState({ open: false, submenuOpen: false })
  }
  const visibleEffects = createVisibilityScope()
  visibleEffects.add(() => store.subscribe(state => root.classList.toggle('open', state.open)))
  visibleEffects.add(() => registerOverlay(overlayIdForElement(root, 'model-select'), close))

  let reactRoot = modelSelectRoots.get(root)
  let ultraSaveRevision = 0
  if (!reactRoot) {
    reactRoot = createRoot(root)
    modelSelectRoots.set(root, reactRoot)
  }
  const saveModel = (mode: string) => {
    syncScope()
    const state = store.getState()
    if (!isMainModelValue(mode)) return Promise.resolve()
    if (!state.items.some(item => modelOptionHasValue(item, mode))) return Promise.resolve()
    const optimisticThinking = optimisticThinkingForModelSelection(
      state.items,
      state.value,
      state.thinkingLevel,
      state.rememberedModels,
      mode,
    )
    return modelSaver.save({ value: mode, thinkingLevel: optimisticThinking }, (next, id) => w().klaus.session.setMainModel(next.value, id))
  }
  const saveThinkingLevel = async (level: string) => {
    syncScope()
    if (store.getState().thinkingPending) return
    const revision = ++thinkingSaveRevision
    store.setState({ thinkingPending: true })
    try { await thinkingSelection.choose(level) }
    finally { if (revision === thinkingSaveRevision) store.setState({ thinkingPending: false }) }
  }

  let ownedPaletteBridge: MainModelPaletteBridge | null = null
  if (root.id === 'main-model-select') {
    ownedPaletteBridge = {
      getSnapshot: () => {
        const state = store.getState()
        const selectedItem = modelOptionForValue(state.items, state.value) || null
        const rememberedModes: Record<string, string> = {}
        for (const [key, entry] of Object.entries(state.rememberedModels)) rememberedModes[key] = entry.value
        const visibleItems = visibleAntigravityModelOptions(modelOptionsForRemembered(state.items, state.value, rememberedModes))
        const thinkingPresentation = mainModelThinkingPresentation(selectedItem, state.thinkingLevel)
        const currentModelLabel = state.loading ? '' : mainModelSelectionLabel(state.items, state.value, tt, state.unavailable)
        const currentThinkingLabel = thinkingPresentation.showBadge ? thinkingPresentation.label : ''
        const models: MainModelPaletteModelItem[] = visibleItems.map(item => ({
          value: String(item.value),
          label: item.label || (item.i18nKey ? tt(item.i18nKey) : '') || String(item.value),
          ...(item.description ? { description: item.description } : {}),
          active: modelOptionHasValue(item, state.value),
          available: modelOptionIsSelectable(item),
          ...(item.reason ? { reason: item.reason } : {}),
        }))
        const thinkingLevels: MainModelPaletteThinkingItem[] = state.loading
          ? []
          : thinkingPresentation.rows.map(row => ({
            value: row.value,
            label: row.label,
            active: row.selected,
          }))
        return {
          disabled: state.disabled,
          loading: state.loading,
          unavailable: state.unavailable,
          currentModelValue: state.value,
          currentModelLabel,
          currentThinkingLabel,
          models,
          thinkingLevels,
        }
      },
      selectModel: saveModel,
      selectThinkingLevel: saveThinkingLevel,
    }
    activeMainModelPaletteBridge = ownedPaletteBridge
  }

  const activity = mountRetainedIsland(reactRoot, () => (
    <ModelSelectMenu
      store={store}
      onEmptyClick={onEmptyClick}
      saveModel={saveModel}
      saveThinkingLevel={saveThinkingLevel}
      saveUltraMode={async enabled => {
        syncScope()
        if (store.getState().ultraPending) return
        const revision = ++ultraSaveRevision
        store.setState({ ultraPending: true })
        try { await ultraSelection.choose(enabled) }
        finally { if (revision === ultraSaveRevision) store.setState({ ultraPending: false }) }
      }}
      saveFastMode={enabled => {
        syncScope()
        if (store.getState().fastModePending) return Promise.resolve()
        const revision = ++fastModeSaveRevision
        store.setState({ fastModePending: true })
        onFastModeChange?.()
        return fastModeSaver.save(enabled, async (value, id) => {
          await w().klaus.session.setFastMode(value, id)
          await Promise.all([w().refreshComposerPreferences?.(), w().refreshSideModelButton?.()])
        }).finally(() => {
          if (revision === fastModeSaveRevision) store.setState({ fastModePending: false })
        })
      }}
      rootEl={root}
      titleKey={titleKey}
      title={title}
    />
  ))

  return {
    close,
    setVisible(visible) {
      if (!visible) close()
      visibleEffects.setActive(visible)
      activity.setVisible(visible)
    },
    dispose() {
      close()
      if (ownedPaletteBridge && activeMainModelPaletteBridge === ownedPaletteBridge) {
        activeMainModelPaletteBridge = null
      }
      visibleEffects.dispose()
      activity.dispose()
      modelSelectRoots.delete(root)
      modelSaver.invalidate(); thinkingSaver.invalidate(); fastModeSaver.invalidate(); ultraSaver.invalidate()
    },
    setDisabled(disabled) { store.setState({ disabled, ...(disabled ? { open: false, submenuOpen: false } : {}) }) },
    setItems(next, { value: nextValue, thinkingLevel: nextThinkingLevel, ultraMode: nextUltraMode, fastMode: nextFastMode, fastModeSupported: nextFastSupported, fastModeBilling: nextFastBilling, unavailable = false, loading = false } = {}) {
      syncScope()
      modelSaver.invalidate()
      if (!thinkingPersistencePending) thinkingSaver.invalidate()
      const items = concreteMainModelItems(next)
      const value = mainModelMenuValue(items, nextValue ?? store.getState().value)
      const previous = store.getState()
      const fastSource = (selection: string) => selection.split(':', 1)[0]
      const sourceChanged = !loading && fastSource(previous.value) !== fastSource(value)
      const fastModePending = previous.fastModePending && !sourceChanged
      // A catalog seed or a read started before this save cannot supersede its
      // optimistic value or suppress its eventual failure. Scope/source changes
      // still invalidate the pending save's UI callbacks.
      if (!fastModePending) fastModeSaver.invalidate()
      if (sourceChanged) fastModeSaveRevision++
      const nativeFast = value.startsWith('cursor:') ? cursorFastMode(modelOptionForValue(items, value), value).enabled : nextFastMode
      const fastMode = fastModePending ? previous.fastMode : nativeFast ?? (sourceChanged ? false : previous.fastMode)
      let thinkingLevel = store.getState().thinkingLevel
      if (!thinkingPersistencePending && isThinkingLevelForModel(modelOptionForValue(items, value), nextThinkingLevel)) thinkingLevel = nextThinkingLevel
      if (!thinkingPersistencePending && (value !== previous.value || thinkingLevel !== previous.thinkingLevel)) {
        thinkingSelection.invalidate()
        ultraSelection.invalidate()
      }
      const ultraMode = thinkingPersistencePending || previous.ultraPending ? previous.ultraMode : nextUltraMode ?? previous.ultraMode
      // The stored level goes into state UNCLAMPED. What the control shows is
      // derived from it per model at render time (displayLevel), so a level the
      // current model cannot honor displays as the rung it will use while the
      // pick itself stays intact for the next model that can honor it. Clamping
      // here used to bake the downgrade into the state, which is what made it
      // survive the return trip and misreport the pick.
      const selected = modelOptionForValue(items, value)
      const fastModeSupported = value.startsWith('cursor:') ? cursorFastMode(selected, value).supported
        : nextFastSupported ?? selected?.supportsFastMode === true
      const fastModeBilling = nextFastBilling ?? selected?.fastBilling
      const rememberedModels = !loading && value ? recordRememberedSelection(items, value, thinkingLevel, false) : readRememberedScope(scope)
      store.setState({ items, value, thinkingLevel, ultraMode, fastMode, fastModeSupported, fastModeBilling, fastModePending, unavailable, loading, rememberedModels, ...(loading ? { open: false, submenuOpen: false } : {}) })
    },
    setValue(nextValue) {
      syncScope()
      modelSaver.invalidate()
      store.setState(state => ({ value: mainModelMenuValue(state.items, nextValue) }))
    },
    setRuntime(next) {
      syncScope()
      const previous = store.getState().runtime
      if (previous?.modelUpdate === next?.modelUpdate && previous?.currentInference === next?.currentInference
        && previous?.running === next?.running && previous?.streamMode === next?.streamMode) return
      store.setState({ runtime: next ? {
        running: next.running,
        streamMode: next.streamMode,
        currentInference: next.currentInference,
        modelUpdate: next.modelUpdate,
      } : null })
    },
    refresh() {
      syncScope()
      ;(store as any).__forceRender?.()
    },
  }
}
