import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { modelOptionForValue } from '../../../../shared/cursor-model-catalog'
import { useT } from '../../i18n'
import '../../i18n/model-retry-messages'
import type { GlobalModelTierOptions } from '../../../bridge/types'
import { KlsSelect, ModelSourceSelect, languageModelSelectItems, loadGlobalModelTierOptions, sourceLabel } from './model-shared'
import { useSettingsSnapshot } from './settings-snapshot'
import {
  ALL_FEATURE_MODEL_ROWS, EMPTY_FEATURE_MODEL_VALUES, FEATURE_MODEL_ROWS, composeFeatureModelValue, effectiveRowSource,
  normalizedFeatureModelValues, parseFeatureModelReference,
  type FeatureModelField, type FeatureModelRow as FeatureModelRowSpec, type FeatureModelSlot, type FeatureModelValues,
} from './feature-models-state'
import styles from './settings.module.css'
import { settingsErrorText } from './settings-error-text'

const w = () => window as any

interface FeatureModelsSnapshot { values: FeatureModelValues; pending?: object; saveError?: string }

export interface FeatureModelController {
  values: FeatureModelValues
  saving: boolean
  ready: boolean
  options: GlobalModelTierOptions | null
  sourceRows: any[]
  loadError: string
  saveError?: string
  retrying: boolean
  retry: () => void
  sourceChoices: Partial<Record<FeatureModelSlot, string>>
  setSourceChoice: (slot: FeatureModelSlot, source: string) => void
  clearSourceChoice: (slot: FeatureModelSlot) => void
  saveSlot: (field: FeatureModelField, value: string) => void
}

// Each auxiliary task keeps one global pick, mirroring the advisor: any
// source's catalog can supply it, an empty slot follows the chat's main model,
// and a stored reference whose source or model left the catalog keeps its row
// visible so the user can see and replace it.
//
// One controller feeds every surface that shows a task model. A caller that
// already loaded the catalog passes it in; standalone callers let the hook load it.
export function useFeatureModelSettings(
  options?: GlobalModelTierOptions | null,
  onRetryOptions?: () => void,
): FeatureModelController {
  const t = useT()
  const [snapshot, setSnapshot, beginRead] = useSettingsSnapshot<FeatureModelsSnapshot | null>('model-defaults:feature-models', null)
  const [settingsLoadError, setSettingsLoadError] = useState('')
  const [catalogLoadError, setCatalogLoadError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [loadedOptions, setLoadedOptions] = useState<GlobalModelTierOptions | null>(null)
  // Standalone use inside feature pages loads the catalogs itself; callers
  // with an existing model catalog can pass it in.
  const catalogOptions = options === undefined ? loadedOptions : options
  // The source half of a pick is UI state first: switching sources clears the
  // stored model, and without a local choice the row would snap back to the
  // stored reference instead of staying where the user just pointed it.
  const [sourceChoices, setSourceChoices] = useState<Partial<Record<FeatureModelSlot, string>>>({})
  const savePending = useRef(false)
  const mountedRef = useRef(true)
  const catalogSeqRef = useRef(0)
  const retrySeqRef = useRef(0)
  const optionsProvided = options !== undefined
  const onRetryOptionsRef = useRef(onRetryOptions)
  onRetryOptionsRef.current = onRetryOptions

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadSettings = useCallback(async () => {
    const publish = beginRead()
    publish(current => current)
    try {
      const reply = await w().klaus.settings.featureModels.get()
      if (reply?.ok === false || !reply?.settings) {
        if (mountedRef.current && publish(current => current)) setSettingsLoadError(t('feature_models_load_failed_retry'))
        return
      }
      if (mountedRef.current && publish(current => current?.pending ? current : {
        values: normalizedFeatureModelValues(reply.settings), saveError: current?.saveError,
      })) setSettingsLoadError('')
    } catch {
      if (mountedRef.current && publish(current => current)) setSettingsLoadError(t('feature_models_load_failed_retry'))
    }
  }, [beginRead, t])

  const loadCatalog = useCallback(async () => {
    if (optionsProvided) return
    const seq = ++catalogSeqRef.current
    try {
      const value = await loadGlobalModelTierOptions()
      if (!mountedRef.current || seq !== catalogSeqRef.current) return
      setLoadedOptions(value)
      setCatalogLoadError('')
    } catch {
      if (!mountedRef.current || seq !== catalogSeqRef.current) return
      setCatalogLoadError(t('settings_section_load_failed'))
    }
  }, [optionsProvided, t])

  useEffect(() => {
    const refresh = () => { void loadSettings() }
    refresh()
    window.addEventListener('klaus:models-changed', refresh)
    return () => { window.removeEventListener('klaus:models-changed', refresh) }
  }, [loadSettings])

  useEffect(() => {
    if (optionsProvided) return
    const refresh = () => { void loadCatalog() }
    refresh()
    window.addEventListener('klaus:models-changed', refresh)
    return () => { window.removeEventListener('klaus:models-changed', refresh) }
  }, [optionsProvided, loadCatalog])

  const retry = useCallback(() => {
    const seq = ++retrySeqRef.current
    setSettingsLoadError('')
    setCatalogLoadError('')
    setRetrying(true)
    const tasks: Promise<unknown>[] = [loadSettings()]
    if (optionsProvided) {
      onRetryOptionsRef.current?.()
    } else {
      tasks.push(loadCatalog())
    }
    void Promise.allSettled(tasks).finally(() => {
      if (mountedRef.current && seq === retrySeqRef.current) setRetrying(false)
    })
  }, [loadSettings, loadCatalog, optionsProvided])

  const loadError = settingsLoadError || catalogLoadError
  const values = snapshot?.values ?? EMPTY_FEATURE_MODEL_VALUES
  const saving = Boolean(snapshot?.pending)
  const sourceRows = useMemo(() => catalogOptions?.sources || [], [catalogOptions])
  // Re-anchor a row when the stored pick changes from elsewhere. While a save
  // is in flight the stored value still lags the local choice, so both are
  // left alone.
  useEffect(() => {
    if (saving) return
    setSourceChoices(current => {
      let next = current
      for (const row of ALL_FEATURE_MODEL_ROWS) {
        const choice = current[row.slot]
        if (choice === undefined) continue
        const stored = parseFeatureModelReference(values[row.field])
        if (stored && stored.source !== choice) { next = { ...next }; delete next[row.slot] }
      }
      return next
    })
  }, [values, saving])
  const saveSlot = (field: FeatureModelField, value: string) => {
    if (savePending.current || snapshot?.pending) return
    savePending.current = true
    const previous = snapshot
    const pending = {}
    setSnapshot({ values: { ...values, [field]: value }, pending })
    void w().klaus.settings.featureModels.set({ [field]: value }).then((result: any) => {
      if (result?.ok === false) throw new Error(result.error || t('settings_failed'))
      const saved = result?.settings ? normalizedFeatureModelValues(result.settings) : { ...values, [field]: value }
      setSnapshot(current => current?.pending === pending ? { values: saved } : current)
    }).catch((error: any) => {
      setSnapshot(current => current?.pending === pending && previous ? { ...previous, saveError: settingsErrorText('feature-models-save', error, 'feature_models_save_failed') } : current)
    }).finally(() => {
      savePending.current = false
      window.dispatchEvent(new Event('klaus:models-changed'))
    })
  }
  return {
    values, saving, ready: Boolean(snapshot), options: catalogOptions || null, sourceRows, loadError,
    saveError: snapshot?.saveError, retrying, retry, sourceChoices,
    setSourceChoice: (slot, source) => setSourceChoices(current => ({ ...current, [slot]: source })),
    clearSourceChoice: slot => setSourceChoices(current => { const choices = { ...current }; delete choices[slot]; return choices }),
    saveSlot,
  }
}

export function FeatureModelNotice({ model, inline = false }: {
  model: FeatureModelController
  inline?: boolean
}) {
  const t = useT()
  if (!model.loadError && !model.saveError) return null
  return (
    <>
      {model.loadError ? (
        <div
          className={`${styles['tier-load-error']} ${inline ? styles['feature-model-card-notice'] : ''}`}
          role="alert"
          data-feature-model-load-error
        >
          <span>{model.loadError}</span>
          <button
            type="button"
            className="btn-sm"
            data-feature-model-retry
            disabled={model.retrying}
            onClick={model.retry}
          >
            {t(model.retrying ? 'model_catalog_retrying' : 'auth_status_retry')}
          </button>
        </div>
      ) : null}
      {model.saveError ? (
        <p className={`${styles['tier-reason']} ${inline ? styles['feature-model-card-notice'] : ''}`} role="alert">
          {model.saveError}
        </p>
      ) : null}
    </>
  )
}

export function FeatureModelRow({ row, model, label, description, idPrefix }: {
  row: FeatureModelRowSpec
  model: FeatureModelController
  label?: string
  description?: string
  idPrefix?: string
}) {
  const t = useT()
  const resolvedLabel = label ?? t(row.labelKey)
  const prefix = idPrefix ?? `feature-model-${row.slot}`
  const stored = model.values[row.field]
  const storedRef = parseFeatureModelReference(stored)
  const storedSourceRow = storedRef ? model.sourceRows.find(candidate => candidate.source === storedRef.source) : undefined
  const storedSelected = storedRef ? modelOptionForValue(storedSourceRow?.options || [], storedRef.modelId) : undefined
  // A row reports missing only against a loaded, healthy source catalog: a
  // timed-out or failed source fetch surfaces a retryable error instead.
  const missing = Boolean(model.options) && Boolean(stored) && storedSourceRow?.status !== 'error' && (!storedRef || !storedSourceRow || !storedSelected)
  const source = effectiveRowSource(stored, model.sourceChoices[row.slot], model.sourceRows.map(candidate => candidate.source))
  const sourceRow = model.sourceRows.find(candidate => candidate.source === source)
  const sourceFetchError = source !== '' && sourceRow?.status === 'error'
  const modelId = storedRef && storedRef.source === source ? storedRef.modelId : ''
  const modelItems = languageModelSelectItems(sourceRow?.options || [], source, modelId, t('model_tiers_pick_model'))
  return (
    <div className="pref-row" data-feature-model={row.slot}>
      <div className={styles['pref-row-text']}>
        <div className={styles['pref-row-label']} id={`${prefix}-label`}>{resolvedLabel}</div>
        {description ? <div className={styles['pref-row-desc']} id={`${prefix}-desc`}>{description}</div> : null}
        {sourceFetchError ? (
          <div className={styles['feature-model-inline-error']} role="alert" data-feature-model-source-error={source}>
            <span>{sourceRow.reason || t('model_catalog_source_error')}</span>
            <button
              type="button"
              className="btn-xs"
              data-feature-model-retry
              disabled={model.retrying}
              onClick={model.retry}
            >
              {t(model.retrying ? 'model_catalog_retrying' : 'auth_status_retry')}
            </button>
          </div>
        ) : missing ? <p className={styles['tier-reason']} role="alert">{t('feature_model_missing')}</p> : null}
      </div>
      <div className={styles['feature-model-controls']}>
        <ModelSourceSelect id={`${prefix}-source`} className={`kls-select ${styles['model-tier-select']}`}
          ariaLabel={`${resolvedLabel} ${t('model_tiers_source')}`}
          items={[{ value: '', label: t('feature_model_follow_main') }, ...model.sourceRows.map(candidate => ({ value: candidate.source, label: sourceLabel(candidate.source) }))]}
          value={source} disabled={!model.ready || model.saving || !model.options}
          bindKey={`feature-source|${prefix}|${source}|${model.ready}|${model.saving}|${Boolean(model.options)}`}
          onChange={next => {
            model.setSourceChoice(row.slot, next)
            const keep = storedRef && storedRef.source === next ? storedRef.modelId : ''
            model.saveSlot(row.field, composeFeatureModelValue(next, keep))
          }} />
        {source !== '' ? (
          <KlsSelect id={`${prefix}-model`} className={`kls-select ${styles['model-tier-select']}`}
            ariaLabel={`${resolvedLabel} ${t('model_tiers_model')}`}
            items={modelItems} value={modelId}
            disabled={!model.ready || model.saving || !model.options || sourceRow?.status !== 'ready'}
            bindKey={JSON.stringify([prefix, source, modelId, model.ready, model.saving, Boolean(model.options), sourceRow])}
            onChange={next => {
              model.clearSourceChoice(row.slot)
              model.saveSlot(row.field, composeFeatureModelValue(source, next))
            }} />
        ) : null}
      </div>
    </div>
  )
}

export function FeatureModelSettings({ options, slots, heading = true, onRetryOptions }: {
  options?: GlobalModelTierOptions | null
  slots?: readonly FeatureModelSlot[]
  heading?: boolean
  onRetryOptions?: () => void
}) {
  const t = useT()
  const model = useFeatureModelSettings(options, onRetryOptions)
  const rows = slots ? ALL_FEATURE_MODEL_ROWS.filter(row => slots.includes(row.slot)) : FEATURE_MODEL_ROWS
  const card = (
    <div className={`${styles['pref-card']} ${styles['default-model-card']}`} data-feature-models data-model-settings-card>
      {rows.map(row => <FeatureModelRow key={row.slot} row={row} model={model} />)}
      <FeatureModelNotice model={model} inline />
    </div>
  )
  if (!heading) return card
  return (
    <div className={styles['tiers-group']}>
      <div className={styles['settings-section-heading']}>
        <div className="settings-section-title">{t('feature_models_settings')}</div>
        <p className={styles['settings-section-hint']}>{t('feature_models_settings_desc')}</p>
      </div>
      {card}
    </div>
  )
}
