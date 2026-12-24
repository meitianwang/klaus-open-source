import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { modelOptionHasValue } from '../../../../shared/cursor-model-catalog'
import { splitBotWorkerModelReference } from '../../../../shared/bots'
import type { GlobalModelTierOptions } from '../../../bridge/types'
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

export function BotWorkerModelPicker({
  idPrefix,
  draft,
  onChange,
  compact = false,
  compactHintInPopover = false,
  disabled = false,
}: {
  idPrefix: string
  draft: BotWorkerModelDraft
  onChange: (next: BotWorkerModelDraft) => void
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

  const sourceItems = useMemo<DropdownSelectItem[]>(() => {
    const items: DropdownSelectItem[] = [
      { value: '', label: t('bots_worker_model_follow_bot') },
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
  }, [sourceRows, draft.source, t])

  const modelItems = useMemo<DropdownSelectItem[]>(() => {
    if (!draft.source) return []
    return languageModelSelectItems(
      sourceRow?.options ?? [],
      draft.source,
      draft.modelId,
      t('model_tiers_pick_model'),
    )
  }, [draft.source, draft.modelId, sourceRow, t])

  const handleSourceChange = (nextSource: string) => {
    if (!nextSource) {
      onChange({ source: '', modelId: '' })
      return
    }
    const nextRow = sourceRows.find(candidate => candidate.source === nextSource)
    const keepCurrent = Boolean(
      draft.modelId
      && (nextRow?.options ?? []).some(option => modelOptionHasValue(option, draft.modelId)),
    )
    onChange({
      source: nextSource,
      modelId: keepCurrent ? draft.modelId : '',
    })
  }

  const handleModelChange = (nextModelId: string) => {
    onChange({
      source: draft.source,
      modelId: nextModelId,
    })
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

  const hintText = draft.source ? t('bots_worker_model_hint_pinned') : t('bots_worker_model_hint_follow')

  return (
    <div className={styles.field} data-bot-worker-model-picker={idPrefix}>
      {compactHintInPopover ? (
        <div className={styles.labelWithInfo}>
          <span className={styles.label}>{t('bots_worker_model_label')}</span>
          <FieldInfoButton
            label={t('bots_worker_model_label')}
            infoKey={`${idPrefix}-info`}
            items={[hintText]}
          />
        </div>
      ) : (
        <span className={styles.label}>{t('bots_worker_model_label')}</span>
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
            ariaLabel={draft.source ? undefined : t('bots_worker_model_label')}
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
