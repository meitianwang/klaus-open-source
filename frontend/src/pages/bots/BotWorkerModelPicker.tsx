import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { antigravityThinkingLevels } from '../../../../shared/antigravity-model-catalog'
import { cursorThinkingLevels, modelOptionHasValue } from '../../../../shared/cursor-model-catalog'
import { kiroThinkingLevels } from '../../../../shared/kiro-model-catalog'
import { traeThinkingLevels } from '../../../../shared/trae-model-catalog'
import {
  BOT_STANDARD_THINKING_LEVELS,
  isBotThinkingLevel,
  splitBotWorkerModelReference,
} from '../../../../shared/bots'
import type { GlobalModelTierOptions, ModelTierOption } from '../../../bridge/types'
import { DropdownSelect, type DropdownSelectItem } from '../../components/DropdownSelect'
import { useT } from '../../i18n'
import '../../i18n/model-retry-messages'
import {
  languageModelSelectItems,
  loadGlobalModelTierOptions,
  modelSourceIconHtml,
  sourceLabel,
} from '../settings/model-shared'
import { settingsErrorText } from '../settings/settings-error-text'
import { FieldInfoButton } from './FieldInfoButton'
import styles from './bots.module.css'

export interface BotWorkerModelDraft {
  source: string
  modelId: string
}

export function parseBotWorkerModelDraft(stored: string | null | undefined): BotWorkerModelDraft {
  const parsed = splitBotWorkerModelReference(stored)
  if (!parsed) return { source: '', modelId: '' }
  return { source: parsed.source, modelId: parsed.modelId }
}

export function resolveBotWorkerModelDraft(
  draft: BotWorkerModelDraft,
): { ok: true; value: string | null } | { ok: false } {
  const source = draft.source.trim()
  const modelId = draft.modelId.trim()
  if (!source) return { ok: true, value: null }
  if (!modelId) return { ok: false }
  return { ok: true, value: `${source}:${modelId}` }
}

let cachedTierOptions: GlobalModelTierOptions | null = null

export function shouldCacheBotWorkerModelCatalog(
  catalog: GlobalModelTierOptions | null | undefined,
): boolean {
  if (!catalog || !Array.isArray(catalog.sources)) return false
  return !catalog.sources.some(row => row.status === 'error')
}

export function resetBotWorkerModelCatalogCacheForTests(): void {
  cachedTierOptions = null
}

export function supportedBotModelThinkingLevels(
  source: string,
  modelId: string,
  option: ModelTierOption | undefined,
): string[] {
  if (!source || !modelId) return [...BOT_STANDARD_THINKING_LEVELS]
  if (!option) return [...BOT_STANDARD_THINKING_LEVELS]
  const fullValue = `${source}:${modelId}`
  if (source === 'cursor' && option.cursorVariants?.length) {
    return cursorThinkingLevels(option, fullValue)
  }
  if (source === 'antigravity' && option.antigravityVariants?.length) {
    return antigravityThinkingLevels(option, fullValue)
  }
  if (source === 'trae' && option.traeVariants?.length) {
    return traeThinkingLevels(option)
  }
  if (source === 'kiro' && option.kiroVariants?.length) {
    return kiroThinkingLevels(option)
  }
  if (Array.isArray(option.supportedThinkingLevels)) {
    return option.supportedThinkingLevels.filter(isBotThinkingLevel)
  }
  return [...BOT_STANDARD_THINKING_LEVELS]
}

export function formatBotThinkingLevelLabel(
  level: string,
  t: (key: string) => string,
): string {
  switch (level) {
    case 'off': return t('bots_thinking_level_off')
    case 'none': return t('bots_thinking_level_none')
    case 'light': return t('bots_thinking_level_light')
    case 'low': return t('bots_thinking_level_low')
    case 'medium': return t('bots_thinking_level_medium')
    case 'high': return t('bots_thinking_level_high')
    case 'extra_high': return t('bots_thinking_level_extra_high')
    case 'xhigh': return t('bots_thinking_level_xhigh')
    case 'max': return t('bots_thinking_level_max')
    default: return level
  }
}

export function BotWorkerModelPicker({
  idPrefix,
  mode = 'worker',
  draft,
  onChange,
  thinkingLevel,
  onThinkingLevelChange,
  compact = false,
  compactHintInPopover = false,
  disabled = false,
}: {
  idPrefix: string
  mode?: 'bot' | 'worker'
  draft: BotWorkerModelDraft
  onChange: (next: BotWorkerModelDraft) => void
  thinkingLevel?: string | null
  onThinkingLevelChange?: (next: string | null) => void
  compact?: boolean
  compactHintInPopover?: boolean
  disabled?: boolean
}) {
  const t = useT()
  const [catalog, setCatalog] = useState<GlobalModelTierOptions | null>(() => (
    shouldCacheBotWorkerModelCatalog(cachedTierOptions) ? cachedTierOptions : null
  ))
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  const loadCatalog = useCallback((clearCache = false) => {
    const w = window as any
    if (!w?.settingsApi?.models?.tierOptions) return
    const seq = ++requestSeqRef.current
    if (clearCache) cachedTierOptions = null
    setLoadError('')
    setLoading(true)
    loadGlobalModelTierOptions()
      .then(next => {
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        cachedTierOptions = shouldCacheBotWorkerModelCatalog(next) ? next : null
        setCatalog(next)
        setLoadError('')
        setLoading(false)
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || seq !== requestSeqRef.current) return
        cachedTierOptions = null
        setLoadError(settingsErrorText('bot-worker-model-catalog', error, 'bots_worker_model_load_failed'))
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const onRefresh = () => { loadCatalog(false) }
    loadCatalog(false)
    window.addEventListener('klaus:models-changed', onRefresh)
    window.addEventListener('klaus:auth-mode-changed', onRefresh)
    return () => {
      mountedRef.current = false
      window.removeEventListener('klaus:models-changed', onRefresh)
      window.removeEventListener('klaus:auth-mode-changed', onRefresh)
    }
  }, [loadCatalog])

  const sourceRows = catalog?.sources ?? []
  const sourceRow = sourceRows.find(row => row.source === draft.source)
  const selectedModelOption = useMemo<ModelTierOption | undefined>(() => {
    if (!draft.source || !draft.modelId || !sourceRow) return undefined
    const full = `${draft.source}:${draft.modelId}`
    return sourceRow.options.find(
      option => option.modelId === draft.modelId
        || modelOptionHasValue(option, draft.modelId)
        || modelOptionHasValue(option, full),
    )
  }, [draft.source, draft.modelId, sourceRow])

  const normalizedThinking = (thinkingLevel ?? '').trim()
  const supportedThinkingLevels = useMemo(() => (
    supportedBotModelThinkingLevels(draft.source, draft.modelId, selectedModelOption)
  ), [draft.source, draft.modelId, selectedModelOption])

  const thinkingUnsupportedForModel = Boolean(
    draft.source
    && draft.modelId
    && selectedModelOption
    && supportedThinkingLevels.length <= 1,
  )
  const showThinkingPicker = Boolean(onThinkingLevelChange)
  const effectiveThinkingValue = (
    thinkingUnsupportedForModel
    || (Boolean(draft.source) && !draft.modelId)
  )
    ? ''
    : normalizedThinking

  const thinkingItems = useMemo<DropdownSelectItem[]>(() => {
    if (thinkingUnsupportedForModel) {
      return [{ value: '', label: t('bots_thinking_level_unsupported') }]
    }
    const defaultLabel = mode === 'worker' && !draft.source
      ? t('bots_thinking_level_follow_bot')
      : t('bots_thinking_level_default')
    const levels = [...supportedThinkingLevels]
    if (effectiveThinkingValue && !levels.includes(effectiveThinkingValue)) {
      levels.push(effectiveThinkingValue)
    }
    return [
      { value: '', label: defaultLabel },
      ...levels.map(level => ({
        value: level,
        label: formatBotThinkingLevelLabel(level, t),
      })),
    ]
  }, [thinkingUnsupportedForModel, mode, draft.source, supportedThinkingLevels, effectiveThinkingValue, t])

  const renderSourceIcon = (source: string) => {
    if (!source) return undefined
    const html = modelSourceIconHtml(source)
    if (!html) return undefined
    return (
      <span
        className={styles.workerModelSourceIcon}
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }

  const followLabel = mode === 'bot' ? t('bots_model_follow_default') : t('bots_worker_model_follow_bot')
  const fieldLabel = mode === 'bot' ? t('bots_model_label') : t('bots_worker_model_label')

  const sourceItems = useMemo<DropdownSelectItem[]>(() => {
    const items: DropdownSelectItem[] = [
      { value: '', label: followLabel },
      ...sourceRows.map(row => ({
        value: row.source,
        label: sourceLabel(row.source, t),
        leading: renderSourceIcon(row.source),
      })),
    ]
    if (draft.source && !sourceRows.some(row => row.source === draft.source)) {
      items.push({
        value: draft.source,
        label: sourceLabel(draft.source, t),
        leading: renderSourceIcon(draft.source),
      })
    }
    return items
  }, [sourceRows, draft.source, followLabel, t])

  const modelItems = useMemo<DropdownSelectItem[]>(() => {
    if (!draft.source) return []
    return languageModelSelectItems(
      sourceRow?.options ?? [],
      draft.source,
      draft.modelId,
      t('model_tiers_pick_model'),
    )
  }, [draft.source, draft.modelId, sourceRow, t])

  const reconcileThinkingForSelection = (nextSource: string, nextModelId: string) => {
    if (!onThinkingLevelChange || !normalizedThinking) return
    const nextRow = sourceRows.find(candidate => candidate.source === nextSource)
    const nextOption = nextSource && nextModelId && nextRow
      ? nextRow.options.find(
          option => option.modelId === nextModelId
            || modelOptionHasValue(option, nextModelId)
            || modelOptionHasValue(option, `${nextSource}:${nextModelId}`),
        )
      : undefined
    const nextLevels = supportedBotModelThinkingLevels(nextSource, nextModelId, nextOption)
    if (nextLevels.length <= 1 || !nextLevels.includes(normalizedThinking)) {
      onThinkingLevelChange(null)
    }
  }

  const handleSourceChange = (nextSource: string) => {
    if (!nextSource) {
      onChange({ source: '', modelId: '' })
      reconcileThinkingForSelection('', '')
      return
    }
    const nextRow = sourceRows.find(candidate => candidate.source === nextSource)
    const keepCurrent = Boolean(
      draft.modelId
      && (nextRow?.options ?? []).some(option => modelOptionHasValue(option, draft.modelId)),
    )
    const nextModelId = keepCurrent ? draft.modelId : ''
    onChange({
      source: nextSource,
      modelId: nextModelId,
    })
    if (nextModelId) {
      reconcileThinkingForSelection(nextSource, nextModelId)
    }
  }

  const handleModelChange = (nextModelId: string) => {
    onChange({
      source: draft.source,
      modelId: nextModelId,
    })
    reconcileThinkingForSelection(draft.source, nextModelId)
  }

  const handleThinkingChange = (nextLevel: string) => {
    onThinkingLevelChange?.(nextLevel.trim() || null)
  }

  const sourceFetchError = Boolean(
    draft.source
    && catalog !== null
    && sourceRow?.status === 'error',
  )
  const sourceUnavailable = Boolean(
    draft.source
    && catalog !== null
    && !sourceFetchError
    && (!sourceRow || sourceRow.status !== 'ready'),
  )
  const sourceLabelId = `${idPrefix}-source-label`
  const modelLabelId = `${idPrefix}-model-label`
  const thinkingLabelId = `${idPrefix}-thinking-label`

  const hintText = mode === 'bot'
    ? (draft.source ? t('bots_model_hint_pinned') : t('bots_model_hint_follow'))
    : (draft.source ? t('bots_worker_model_hint_pinned') : t('bots_worker_model_hint_follow'))

  const thinkingDisabled = Boolean(
    disabled
    || thinkingUnsupportedForModel
    || (Boolean(draft.source) && (
      !draft.modelId
      || loading
      || Boolean(loadError)
      || (catalog !== null && sourceRow?.status !== 'ready')
    )),
  )

  return (
    <div
      className={styles.field}
      data-bot-worker-model-picker={mode === 'worker' ? idPrefix : undefined}
      data-bot-model-picker={mode === 'bot' ? idPrefix : undefined}
    >
      {compactHintInPopover ? (
        <div className={styles.labelWithInfo}>
          <span className={styles.label}>{fieldLabel}</span>
          <FieldInfoButton
            label={fieldLabel}
            infoKey={`${idPrefix}-info`}
            items={[hintText]}
          />
        </div>
      ) : (
        <span className={styles.label}>{fieldLabel}</span>
      )}
      <div className={compact || !draft.source ? styles.workerModelStack : styles.workerModelGrid}>
        <div className={styles.workerModelSubfield}>
          {draft.source ? (
            <span id={sourceLabelId} className={styles.workerModelSublabel}>
              {t('bots_worker_model_source_label')}
            </span>
          ) : null}
          <DropdownSelect
            id={`${idPrefix}-source`}
            triggerId={`${idPrefix}-source-trigger`}
            ariaLabel={draft.source ? undefined : fieldLabel}
            ariaLabelledBy={draft.source ? sourceLabelId : undefined}
            block
            disabled={disabled}
            value={draft.source}
            items={sourceItems}
            onChange={handleSourceChange}
          />
        </div>

        {draft.source ? (
          <div className={styles.workerModelSubfield}>
            <span id={modelLabelId} className={styles.workerModelSublabel}>
              {t('bots_worker_model_pick_label')}
            </span>
            <DropdownSelect
              id={`${idPrefix}-model`}
              triggerId={`${idPrefix}-model-trigger`}
              ariaLabelledBy={modelLabelId}
              placeholder={t('model_tiers_pick_model')}
              block
              disabled={disabled || loading || Boolean(loadError) || (catalog !== null && sourceRow?.status !== 'ready')}
              value={draft.modelId}
              items={modelItems}
              onChange={handleModelChange}
            />
          </div>
        ) : null}

        {showThinkingPicker ? (
          <div
            className={styles.workerModelSubfield}
            data-thinking-unsupported={thinkingUnsupportedForModel ? 'true' : undefined}
          >
            <span id={thinkingLabelId} className={styles.workerModelSublabel}>
              {t('bots_thinking_level_label')}
            </span>
            <DropdownSelect
              id={`${idPrefix}-thinking`}
              triggerId={`${idPrefix}-thinking-trigger`}
              ariaLabelledBy={thinkingLabelId}
              block
              disabled={thinkingDisabled}
              value={effectiveThinkingValue}
              items={thinkingItems}
              onChange={handleThinkingChange}
            />
          </div>
        ) : null}
      </div>

      {loadError || sourceFetchError ? (
        <div className={styles.workerModelError} role="alert" data-bot-worker-model-error>
          <span className={styles.workerModelErrorText}>
            {loadError || sourceRow?.reason || t('bots_worker_model_source_error')}
          </span>
          <button
            type="button"
            className={styles.workerModelRetryBtn}
            data-bot-worker-model-retry
            disabled={disabled || loading}
            onClick={() => { loadCatalog(true) }}
          >
            {t(loading ? 'model_catalog_retrying' : 'auth_status_retry')}
          </button>
        </div>
      ) : sourceUnavailable ? (
        <div className={styles.workerModelWarn} role="status">
          {sourceRow?.reason || t('bots_worker_model_source_unavailable')}
        </div>
      ) : compactHintInPopover ? null : (
        <div className={styles.hint}>
          {hintText}
        </div>
      )}
    </div>
  )
}
