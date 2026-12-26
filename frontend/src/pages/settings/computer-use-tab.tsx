import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { SettingsPage } from './kv'
import { StorageButton, StorageDialog } from './storage-dialog'
import { FeatureModelNotice, FeatureModelRow, useFeatureModelSettings } from './feature-models'
import { COMPUTER_USE_FAST_FEATURE_MODEL_ROW } from './feature-models-state'
import styles from './computer-use.module.css'

type PointerSpeed = 'slow' | 'medium' | 'fast'
type QuotaPausePercent = 0 | 30 | 50 | 70
const POINTER_SPEEDS: readonly PointerSpeed[] = ['slow', 'medium', 'fast']
const QUOTA_THRESHOLDS: readonly QuotaPausePercent[] = [30, 50, 70, 0]
const BUDGET_MINUTES_OPTIONS = [15, 30, 60, 120] as const
const CUSTOM_RULES_MAX_BYTES = 32 * 1024
const MAX_FALLBACK_QUEUE = 5
interface AppDetails { name: string; iconDataUrl?: string }
interface InstalledApp { name: string; path: string; bundleId?: string; running?: boolean; iconDataUrl?: string }
interface LedgerEntry {
  id: string
  timestamp: string
  sessionId: string
  toolName: string
  actionKind: string
  appName?: string
  targetSummary: string
  durationMs: number
  status: 'ok' | 'paused' | 'failed' | 'refused'
  undoHint: 'clear_guide' | 'restore_focus' | 'manual_only'
  redactedInput?: boolean
}
interface Settings {
  allowedApps: string[]
  pointerSpeed: PointerSpeed
  yieldOnInput: boolean
  fallbackQueueEnabled: boolean
  fallbackQueue: string[]
  quotaGuardEnabled: boolean
  quotaPausePercent: QuotaPausePercent
  sessionBudgetMinutes: number
  customRules: string
  customRulesBytes: number
}
const api = () => (window as any).settingsApi.computerUse
const hasFeatureModelsBridge = () => typeof (window as any).klaus?.settings?.featureModels?.get === 'function'
const label = (app: string) => app === 'app:self' ? 'Klaus' : app.replace(/^(bundle:|path:|name:)/, '')
const iconSource = (value: unknown) => typeof value === 'string' && value.length < 90_000
  && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value) ? value : undefined
function normalizePointerSpeed(value: unknown): PointerSpeed {
  return value === 'slow' || value === 'medium' || value === 'fast' ? value : 'fast'
}
function normalizeQuotaPausePercent(value: unknown): QuotaPausePercent {
  return value === 0 || value === 30 || value === 50 || value === 70 ? value : 50
}
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}
function formatBytesKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}
function settings(value: any): Settings {
  if (value?.ok === false || !Array.isArray(value?.allowedApps) || value.allowedApps.some((app: unknown) => typeof app !== 'string'))
    throw Error(value?.error || 'Invalid application settings')
  const customRules = typeof value.customRules === 'string' ? value.customRules : ''
  return {
    allowedApps: value.allowedApps,
    pointerSpeed: normalizePointerSpeed(value.pointerSpeed),
    yieldOnInput: typeof value.yieldOnInput === 'boolean' ? value.yieldOnInput : true,
    fallbackQueueEnabled: value.fallbackQueueEnabled === true,
    fallbackQueue: Array.isArray(value.fallbackQueue) ? value.fallbackQueue.filter((item: unknown): item is string => typeof item === 'string' && item.includes(':')) : [],
    quotaGuardEnabled: typeof value.quotaGuardEnabled === 'boolean' ? value.quotaGuardEnabled : true,
    quotaPausePercent: normalizeQuotaPausePercent(value.quotaPausePercent),
    sessionBudgetMinutes: typeof value.sessionBudgetMinutes === 'number' && value.sessionBudgetMinutes >= 5 && value.sessionBudgetMinutes <= 240 ? Math.round(value.sessionBudgetMinutes) : 30,
    customRules,
    customRulesBytes: typeof value.customRulesBytes === 'number' ? value.customRulesBytes : utf8ByteLength(customRules),
  }
}
function catalog(value: any): InstalledApp[] {
  return (Array.isArray(value?.apps) ? value.apps : []).flatMap((app: any) => typeof app?.name === 'string'
    && typeof app?.path === 'string' && app.path.length > 0 && app.path.length <= 4096
    ? [{ name: app.name, path: app.path, iconDataUrl: iconSource(app.iconDataUrl),
      ...(typeof app.bundleId === 'string' ? { bundleId: app.bundleId } : {}),
      ...(app.running === true ? { running: true } : {}) }]
    : [])
}

function FastTrackFeatureModelRow() {
  const t = useT()
  const model = useFeatureModelSettings()
  return (
    <div className={styles.inlineRow}>
      <FeatureModelRow
        row={COMPUTER_USE_FAST_FEATURE_MODEL_ROW}
        model={model}
        description={t('computer_use_fast_model_desc')}
        idPrefix="computer-use-fast-model"
      />
      <FeatureModelNotice model={model} />
    </div>
  )
}

export function ComputerUseSettingsTab() {
  const t = useT()
  const [apps, setApps] = useState<string[] | null>(null), [error, setError] = useState(false)
  const [pointerSpeed, setPointerSpeed] = useState<PointerSpeed>('fast')
  const [speedSaving, setSpeedSaving] = useState(false)
  const [yieldOnInput, setYieldOnInput] = useState(true)
  const [yieldSaving, setYieldSaving] = useState(false)
  const [fallbackQueueEnabled, setFallbackQueueEnabled] = useState(false)
  const [fallbackQueue, setFallbackQueue] = useState<string[]>([])
  const [routingSaving, setRoutingSaving] = useState(false)
  const [addingFallback, setAddingFallback] = useState(false)
  const [fallbackInput, setFallbackInput] = useState('')
  const [fallbackError, setFallbackError] = useState(false)
  const [quotaGuardEnabled, setQuotaGuardEnabled] = useState(true)
  const [quotaPausePercent, setQuotaPausePercent] = useState<QuotaPausePercent>(50)
  const [sessionBudgetMinutes, setSessionBudgetMinutes] = useState(30)
  const [quotaSaving, setQuotaSaving] = useState(false)
  const [customRules, setCustomRules] = useState('')
  const [savedCustomRules, setSavedCustomRules] = useState('')
  const [rulesSaving, setRulesSaving] = useState(false)
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([])
  const [ledgerBusy, setLedgerBusy] = useState(false)
  const [pending, setPending] = useState<string | null>(null), [saving, setSaving] = useState(false)
  const [adding, setAdding] = useState(false), [appInput, setAppInput] = useState('')
  const [addError, setAddError] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [details, setDetails] = useState<Record<string, AppDetails>>({})
  const [installed, setInstalled] = useState<InstalledApp[] | null>(null)
  const [catalogError, setCatalogError] = useState(false)
  const [query, setQuery] = useState(''), [selected, setSelected] = useState('')
  const [manual, setManual] = useState(false)
  const alive = useRef(false), revision = useRef(0), locked = useRef(false)
  const list = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null), appList = useRef<HTMLDivElement>(null)
  const focusAfter = useRef<string | null>(null), buttons = useRef(new Map<string, HTMLButtonElement>())
  const applySettings = useCallback((result: Settings) => {
    setApps(result.allowedApps)
    setPointerSpeed(result.pointerSpeed)
    setYieldOnInput(result.yieldOnInput)
    setFallbackQueueEnabled(result.fallbackQueueEnabled)
    setFallbackQueue(result.fallbackQueue)
    setQuotaGuardEnabled(result.quotaGuardEnabled)
    setQuotaPausePercent(result.quotaPausePercent)
    setSessionBudgetMinutes(result.sessionBudgetMinutes)
    setCustomRules(result.customRules)
    setSavedCustomRules(result.customRules)
  }, [])
  const loadLedger = useCallback(async () => {
    const client = api()
    if (typeof client?.listLedger !== 'function') return
    try {
      const reply = await client.listLedger({ limit: 15 })
      if (alive.current && Array.isArray(reply?.entries)) {
        setLedgerEntries(reply.entries as LedgerEntry[])
      }
    } catch {
      // Ledger load failure is non-fatal on the settings page.
    }
  }, [])
  const load = useCallback(async () => {
    const current = ++revision.current
    setError(false)
    try {
      const result = settings(await api().get())
      if (alive.current && current === revision.current) {
        applySettings(result)
      }
      void loadLedger()
    } catch { if (alive.current && current === revision.current) setError(true) }
  }, [applySettings, loadLedger])
  useEffect(() => {
    alive.current = true; void load()
    return () => { alive.current = false; revision.current++ }
  }, [load])
  useLayoutEffect(() => {
    if (pending || adding || saving || focusAfter.current === null) return
    const target = buttons.current.get(focusAfter.current) ?? heading.current
    focusAfter.current = null
    target?.focus()
  }, [apps, pending, adding, saving])
  useEffect(() => {
    if (!apps || !list.current) return
    let disposed = false, active = 0
    const queued: string[] = [], seen = new Set<string>()
    const pump = () => {
      while (!disposed && active < 2 && queued.length) {
        const app = queued.shift()!
        active++
        void Promise.resolve().then(() => api().appDetails(app)).then((value: AppDetails) => {
          if (!disposed && typeof value?.name === 'string') {
            setDetails(previous => ({ ...previous, [app]: { name: value.name, iconDataUrl: iconSource(value.iconDataUrl) } }))
          }
        }).catch(() => {}).finally(() => { active--; pump() })
      }
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const app = (entry.target as HTMLElement).dataset.app!
        observer.unobserve(entry.target)
        if (!seen.has(app)) { seen.add(app); queued.push(app) }
      }
      pump()
    }, { rootMargin: '80px' })
    list.current.querySelectorAll<HTMLElement>('[data-app]').forEach(row => observer.observe(row))
    return () => { disposed = true; observer.disconnect() }
  }, [apps])
  useEffect(() => {
    if (!adding) return
    let disposed = false
    setInstalled(null); setCatalogError(false)
    api().listApps().then((value: unknown) => { if (!disposed) setInstalled(catalog(value)) })
      .catch(() => { if (!disposed) setCatalogError(true) })
    return () => { disposed = true }
  }, [adding])


  const remove = async () => {
    if (!pending || locked.current) return
    locked.current = true; setSaving(true); setSaveError(false); revision.current++
    const app = pending, index = apps!.indexOf(app), name = details[app]?.name ?? label(app)
    try {
      const result = await api().removeAllowedApp(app)
      const next = settings(result?.ok === false ? result : result?.settings).allowedApps
      if (!alive.current) return
      focusAfter.current = next[Math.min(index, next.length - 1)] ?? ''
      setApps(next); setPending(null)
      showToast(t('computer_use_app_removed').replace('{name}', name), { tone: 'success' })
    } catch {
      if (alive.current) setSaveError(true)
    } finally { locked.current = false; if (alive.current) setSaving(false) }
  }
  const pendingName = pending ? details[pending]?.name ?? label(pending) : ''
  const add = async (value: string) => {
    const selector = value.trim()
    if (!selector || locked.current) return
    locked.current = true; setSaving(true); setAddError(false); revision.current++
    try {
      const result = await api().addAllowedApp(selector)
      const next = settings(result?.ok === false ? result : result?.settings).allowedApps
      if (!alive.current) return
      setApps(next); setAdding(false); setAppInput(''); setSelected(''); setQuery('')
      showToast(t('computer_use_app_added'), { tone: 'success' })
    } catch {
      if (alive.current) setAddError(true)
    } finally { locked.current = false; if (alive.current) setSaving(false) }
  }
  const updatePointerSpeed = async (next: PointerSpeed) => {
    if (speedSaving || next === pointerSpeed) return
    const previous = pointerSpeed
    setPointerSpeed(next)
    setSpeedSaving(true)
    revision.current++
    try {
      const result = await api().setPointerSpeed(next)
      const persisted = settings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      setPointerSpeed(persisted.pointerSpeed)
      setYieldOnInput(persisted.yieldOnInput)
      setApps(persisted.allowedApps)
    } catch {
      if (alive.current) {
        setPointerSpeed(previous)
        showToast(t('computer_use_pointer_speed_save_error'), { tone: 'danger' })
      }
    } finally {
      if (alive.current) setSpeedSaving(false)
    }
  }
  const updateYieldOnInput = async (next: boolean) => {
    if (yieldSaving || next === yieldOnInput) return
    const previous = yieldOnInput
    setYieldOnInput(next)
    setYieldSaving(true)
    revision.current++
    try {
      const result = await api().setYieldOnInput(next)
      const persisted = settings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      setYieldOnInput(persisted.yieldOnInput)
      setPointerSpeed(persisted.pointerSpeed)
      setApps(persisted.allowedApps)
    } catch {
      if (alive.current) {
        setYieldOnInput(previous)
        showToast(t('computer_use_yield_on_input_save_error'), { tone: 'danger' })
      }
    } finally {
      if (alive.current) setYieldSaving(false)
    }
  }
  const updateRouting = async (patch: { fallbackQueueEnabled?: boolean; fallbackQueue?: string[] }) => {
    const client = api()
    if (routingSaving || typeof client?.setRouting !== 'function') return
    const prevEnabled = fallbackQueueEnabled
    const prevQueue = fallbackQueue
    if (patch.fallbackQueueEnabled !== undefined) setFallbackQueueEnabled(patch.fallbackQueueEnabled)
    if (patch.fallbackQueue !== undefined) setFallbackQueue(patch.fallbackQueue)
    setRoutingSaving(true)
    revision.current++
    try {
      const result = await client.setRouting(patch)
      const persisted = settings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      applySettings(persisted)
    } catch {
      if (alive.current) {
        setFallbackQueueEnabled(prevEnabled)
        setFallbackQueue(prevQueue)
        showToast(t('computer_use_routing_save_error'), { tone: 'danger' })
      }
    } finally {
      if (alive.current) setRoutingSaving(false)
    }
  }
  const submitFallbackAdd = async () => {
    const candidate = fallbackInput.trim()
    const sep = candidate.indexOf(':')
    if (sep < 1 || sep === candidate.length - 1) {
      setFallbackError(true)
      return
    }
    const next = [...fallbackQueue.filter(item => item !== candidate), candidate].slice(0, MAX_FALLBACK_QUEUE)
    setAddingFallback(false)
    setFallbackInput('')
    setFallbackError(false)
    await updateRouting({ fallbackQueue: next })
  }
  const moveFallbackItem = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= fallbackQueue.length) return
    const next = [...fallbackQueue]
    ;[next[index], next[target]] = [next[target]!, next[index]!]
    void updateRouting({ fallbackQueue: next })
  }
  const removeFallbackItem = (ref: string) => {
    void updateRouting({ fallbackQueue: fallbackQueue.filter(item => item !== ref) })
  }
  const updateQuotaGuard = async (patch: { enabled?: boolean; pausePercent?: QuotaPausePercent; sessionBudgetMinutes?: number }) => {
    const client = api()
    if (quotaSaving || typeof client?.setQuotaGuard !== 'function') return
    const prevEnabled = quotaGuardEnabled
    const prevPct = quotaPausePercent
    const prevBudget = sessionBudgetMinutes
    if (patch.enabled !== undefined) setQuotaGuardEnabled(patch.enabled)
    if (patch.pausePercent !== undefined) setQuotaPausePercent(patch.pausePercent)
    if (patch.sessionBudgetMinutes !== undefined) setSessionBudgetMinutes(patch.sessionBudgetMinutes)
    setQuotaSaving(true)
    revision.current++
    try {
      const result = await client.setQuotaGuard(patch)
      const persisted = settings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      applySettings(persisted)
    } catch {
      if (alive.current) {
        setQuotaGuardEnabled(prevEnabled)
        setQuotaPausePercent(prevPct)
        setSessionBudgetMinutes(prevBudget)
        showToast(t('computer_use_quota_guard_save_error'), { tone: 'danger' })
      }
    } finally {
      if (alive.current) setQuotaSaving(false)
    }
  }
  const saveCustomRules = async () => {
    const client = api()
    if (rulesSaving || typeof client?.setCustomRules !== 'function') return
    if (utf8ByteLength(customRules) > CUSTOM_RULES_MAX_BYTES) {
      showToast(t('computer_use_custom_rules_too_large'), { tone: 'danger' })
      return
    }
    setRulesSaving(true)
    revision.current++
    try {
      const result = await client.setCustomRules(customRules)
      const persisted = settings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      applySettings(persisted)
      showToast(t('computer_use_custom_rules_saved'), { tone: 'success' })
    } catch {
      if (alive.current) showToast(t('computer_use_custom_rules_save_error'), { tone: 'danger' })
    } finally {
      if (alive.current) setRulesSaving(false)
    }
  }
  const resetCustomRules = async () => {
    const client = api()
    if (rulesSaving || typeof client?.resetCustomRules !== 'function') return
    setRulesSaving(true)
    revision.current++
    try {
      const result = await client.resetCustomRules()
      const persisted = settings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      applySettings(persisted)
      showToast(t('computer_use_custom_rules_reset_done'), { tone: 'success' })
    } catch {
      if (alive.current) showToast(t('computer_use_custom_rules_save_error'), { tone: 'danger' })
    } finally {
      if (alive.current) setRulesSaving(false)
    }
  }
  const undoLedgerEntry = async (entryId: string) => {
    const client = api()
    if (ledgerBusy || typeof client?.undoLedger !== 'function') return
    setLedgerBusy(true)
    try {
      const result = await client.undoLedger(entryId)
      if (result?.ok) {
        showToast(t('computer_use_ledger_undo_done'), { tone: 'success' })
      } else {
        showToast(result?.error || t('computer_use_ledger_undo_error'), { tone: 'danger' })
      }
      await loadLedger()
    } catch {
      if (alive.current) showToast(t('computer_use_ledger_undo_error'), { tone: 'danger' })
    } finally {
      if (alive.current) setLedgerBusy(false)
    }
  }
  const clearLedger = async () => {
    const client = api()
    if (ledgerBusy || typeof client?.clearLedger !== 'function') return
    setLedgerBusy(true)
    try {
      await client.clearLedger()
      if (alive.current) {
        setLedgerEntries([])
        showToast(t('computer_use_ledger_cleared'), { tone: 'success' })
      }
    } finally {
      if (alive.current) setLedgerBusy(false)
    }
  }
  const allowed = new Set(apps ?? [])
  const needle = query.trim().toLowerCase()
  const filtered = (installed ?? []).filter(app => !needle || app.name.toLowerCase().includes(needle)
    || app.path.toLowerCase().includes(needle) || (app.bundleId ?? '').toLowerCase().includes(needle))
    .sort((left, right) => Number(!!right.running) - Number(!!left.running)
      || left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }))
  const firstPick = filtered.find(app => !allowed.has(`path:${app.path}`) && !allowed.has(app.name))
  const currentRulesBytes = utf8ByteLength(customRules)
  const rulesOverLimit = currentRulesBytes > CUSTOM_RULES_MAX_BYTES
  const rulesDirty = customRules !== savedCustomRules
  const showPhase3Controls = typeof api()?.setRouting === 'function'
  return <SettingsPage title={t('computer_use_title')} subtitle={t('computer_use_settings_desc')}>
    <section aria-labelledby="computer-use-pointer-speed-title" className={styles.section}>
      <div className={styles.card}>
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <h2 id="computer-use-pointer-speed-title">{t('computer_use_pointer_speed_title')}</h2>
            <p className={styles.speedDesc}>{t('computer_use_pointer_speed_desc')}</p>
          </div>
          <div className={styles.speedGroup} role="radiogroup" aria-labelledby="computer-use-pointer-speed-title">
            {POINTER_SPEEDS.map(option => (
              <button key={option} type="button" role="radio"
                className={styles.speedOption}
                data-pointer-speed={option}
                aria-checked={pointerSpeed === option}
                disabled={apps === null || error || speedSaving}
                onClick={() => void updatePointerSpeed(option)}>
                {t(`computer_use_pointer_speed_${option}`)}
              </button>
            ))}
          </div>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="computer-use-yield-on-input-title">{t('computer_use_yield_on_input_title')}</h2>
            <p className={styles.speedDesc}>{t('computer_use_yield_on_input_desc')}</p>
          </div>
          <button
            type="button"
            id="computer-use-yield-on-input"
            role="switch"
            data-yield-on-input="true"
            className={styles.switch}
            aria-labelledby="computer-use-yield-on-input-title"
            aria-checked={yieldOnInput}
            disabled={apps === null || error || yieldSaving}
            onClick={() => void updateYieldOnInput(!yieldOnInput)}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
    {showPhase3Controls && (
      <section aria-labelledby="computer-use-routing-title" className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2 id="computer-use-routing-title">{t('computer_use_routing_title')}</h2>
          <StorageButton
            id="computer-use-add-fallback"
            disabled={apps === null || error || routingSaving || fallbackQueue.length >= MAX_FALLBACK_QUEUE}
            onClick={() => { setFallbackInput(''); setFallbackError(false); setAddingFallback(true) }}
          >
            {t('computer_use_fallback_queue_add')}
          </StorageButton>
        </div>
        <div className={styles.card}>
          {hasFeatureModelsBridge() && <FastTrackFeatureModelRow />}
          <div className={`${styles.speedRow} ${hasFeatureModelsBridge() ? styles.prefDivider : ''}`}>
            <div className={styles.speedCopy}>
              <h2 id="computer-use-fallback-queue-title">{t('computer_use_fallback_queue_title')}</h2>
              <p className={styles.speedDesc}>{t('computer_use_fallback_queue_desc')}</p>
            </div>
            <button
              type="button"
              id="computer-use-fallback-queue-enabled"
              role="switch"
              data-fallback-queue-enabled="true"
              className={styles.switch}
              aria-labelledby="computer-use-fallback-queue-title"
              aria-checked={fallbackQueueEnabled}
              disabled={apps === null || error || routingSaving}
              onClick={() => void updateRouting({ fallbackQueueEnabled: !fallbackQueueEnabled })}
            >
              <span className={styles.switchThumb} aria-hidden="true" />
            </button>
          </div>
          <div className={styles.queueList}>
            {apps === null ? null
              : !fallbackQueue.length ? (
              <div className={`${styles.message} ${styles.prefDivider}`}>{t('computer_use_fallback_queue_empty')}</div>
            ) : fallbackQueue.map((item, idx) => (
              <div className={styles.queueItem} key={item} data-fallback-model={item}>
                <span className={styles.queueRef}>{idx + 1}. {item}</span>
                <div className={styles.queueActions}>
                  <button
                    type="button"
                    className={styles.smallBtn}
                    disabled={routingSaving || idx === 0}
                    onClick={() => moveFallbackItem(idx, -1)}
                  >
                    {t('computer_use_fallback_queue_move_up')}
                  </button>
                  <button
                    type="button"
                    className={styles.smallBtn}
                    disabled={routingSaving || idx === fallbackQueue.length - 1}
                    onClick={() => moveFallbackItem(idx, 1)}
                  >
                    {t('computer_use_fallback_queue_move_down')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.smallBtn} ${styles.dangerBtn}`}
                    aria-label={t('computer_use_fallback_queue_remove')}
                    disabled={routingSaving}
                    onClick={() => removeFallbackItem(item)}
                  >
                    {t('computer_use_remove')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    )}
    {showPhase3Controls && (
      <section aria-labelledby="computer-use-quota-guard-title" className={styles.section}>
        <h2 id="computer-use-quota-guard-title">{t('computer_use_quota_guard_title')}</h2>
        <div className={styles.card}>
          <div className={styles.speedRow}>
            <div className={styles.speedCopy}>
              <h2 id="computer-use-quota-guard-toggle-title">{t('computer_use_quota_guard_toggle_title')}</h2>
              <p className={styles.speedDesc}>{t('computer_use_quota_guard_toggle_desc')}</p>
            </div>
            <button
              type="button"
              id="computer-use-quota-guard-enabled"
              role="switch"
              data-quota-guard-enabled="true"
              className={styles.switch}
              aria-labelledby="computer-use-quota-guard-toggle-title"
              aria-checked={quotaGuardEnabled}
              disabled={apps === null || error || quotaSaving}
              onClick={() => void updateQuotaGuard({ enabled: !quotaGuardEnabled })}
            >
              <span className={styles.switchThumb} aria-hidden="true" />
            </button>
          </div>
          <div className={`${styles.speedRow} ${styles.prefDivider}`}>
            <div className={styles.speedCopy}>
              <h2 id="computer-use-quota-threshold-title">{t('computer_use_quota_guard_threshold_title')}</h2>
            </div>
            <div className={styles.speedGroup} role="radiogroup" aria-labelledby="computer-use-quota-threshold-title">
              {QUOTA_THRESHOLDS.map(threshold => (
                <button
                  key={threshold}
                  type="button"
                  role="radio"
                  className={styles.speedOption}
                  data-quota-threshold={threshold}
                  aria-checked={quotaPausePercent === threshold}
                  disabled={apps === null || error || quotaSaving || !quotaGuardEnabled}
                  onClick={() => void updateQuotaGuard({ pausePercent: threshold })}
                >
                  {threshold === 0 ? t('computer_use_quota_guard_threshold_off') : `${threshold}%`}
                </button>
              ))}
            </div>
          </div>
          <div className={`${styles.speedRow} ${styles.prefDivider}`}>
            <div className={styles.speedCopy}>
              <h2 id="computer-use-quota-budget-title">{t('computer_use_quota_guard_budget_title')}</h2>
              <p className={styles.speedDesc}>{t('computer_use_quota_guard_budget_desc')}</p>
            </div>
            <div className={styles.speedGroup} role="radiogroup" aria-labelledby="computer-use-quota-budget-title">
              {BUDGET_MINUTES_OPTIONS.map(minutes => (
                <button
                  key={minutes}
                  type="button"
                  role="radio"
                  className={styles.speedOption}
                  data-quota-budget={minutes}
                  aria-checked={sessionBudgetMinutes === minutes}
                  disabled={apps === null || error || quotaSaving || !quotaGuardEnabled}
                  onClick={() => void updateQuotaGuard({ sessionBudgetMinutes: minutes })}
                >
                  {t('computer_use_quota_guard_budget_min').replace('{minutes}', String(minutes))}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>
    )}
    {showPhase3Controls && (
      <section aria-labelledby="computer-use-custom-rules-title" className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2 id="computer-use-custom-rules-title">{t('computer_use_custom_rules_title')}</h2>
          <StorageButton
            id="computer-use-reset-rules"
            disabled={apps === null || error || rulesSaving || (!savedCustomRules && !customRules)}
            onClick={() => void resetCustomRules()}
          >
            {t('computer_use_custom_rules_reset')}
          </StorageButton>
        </div>
        <div className={styles.card}>
          <div className={styles.rulesBody}>
            <p className={styles.speedDesc}>{t('computer_use_custom_rules_desc')}</p>
            <textarea
              id="computer-use-custom-rules-input"
              className={styles.rulesTextarea}
              aria-labelledby="computer-use-custom-rules-title"
              placeholder={t('computer_use_custom_rules_placeholder')}
              value={customRules}
              disabled={apps === null || error || rulesSaving}
              onChange={event => setCustomRules(event.target.value)}
            />
            <div className={styles.rulesFooter}>
              <span
                id="computer-use-custom-rules-bytes"
                className={`${styles.byteCounter} ${rulesOverLimit ? styles.byteCounterOver : ''}`}
              >
                {t('computer_use_custom_rules_bytes').replace('{used}', formatBytesKb(currentRulesBytes))}
              </span>
              <StorageButton
                id="computer-use-save-rules"
                busy={rulesSaving}
                disabled={apps === null || error || rulesSaving || rulesOverLimit || !rulesDirty}
                onClick={() => void saveCustomRules()}
              >
                {t('computer_use_custom_rules_save')}
              </StorageButton>
            </div>
          </div>
        </div>
      </section>
    )}
    {showPhase3Controls && (
      <section aria-labelledby="computer-use-ledger-title" className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2 id="computer-use-ledger-title">{t('computer_use_ledger_title')}</h2>
          <div className={styles.queueActions}>
            <StorageButton id="computer-use-ledger-refresh" disabled={ledgerBusy} onClick={() => void loadLedger()}>
              {t('computer_use_ledger_refresh')}
            </StorageButton>
            <StorageButton id="computer-use-ledger-clear" disabled={ledgerBusy || !ledgerEntries.length} onClick={() => void clearLedger()}>
              {t('computer_use_ledger_clear')}
            </StorageButton>
          </div>
        </div>
        <div className={styles.card}>
          <div className={styles.speedRow}>
            <p className={styles.speedDesc}>{t('computer_use_ledger_desc')}</p>
          </div>
          {apps === null ? (
            <div className={`${styles.message} ${styles.prefDivider}`} role="status">{t('loading')}</div>
          ) : !ledgerEntries.length ? (
            <div className={`${styles.message} ${styles.prefDivider}`}>{t('computer_use_ledger_empty')}</div>
          ) : ledgerEntries.map(entry => (
            <div className={styles.ledgerRow} key={entry.id} data-ledger-entry={entry.id}>
              <div className={styles.ledgerMain}>
                <div className={styles.ledgerTop}>
                  <strong>{entry.toolName}</strong>
                  {entry.appName && <span className={styles.badge}>{entry.appName}</span>}
                  {entry.redactedInput && <span className={styles.badge}>{t('computer_use_ledger_redacted')}</span>}
                  <span className={styles.badge}>{entry.status}</span>
                </div>
                <div className={styles.ledgerMeta}>{entry.targetSummary} · {entry.durationMs} ms</div>
              </div>
              {(entry.undoHint === 'clear_guide' || entry.undoHint === 'restore_focus') && (
                <button
                  type="button"
                  className={styles.smallBtn}
                  data-ledger-undo={entry.id}
                  disabled={ledgerBusy}
                  onClick={() => void undoLedgerEntry(entry.id)}
                >
                  {entry.undoHint === 'clear_guide' ? t('computer_use_ledger_undo_guide') : t('computer_use_ledger_undo_focus')}
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
    )}
    <section aria-labelledby="computer-use-apps-title" className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 id="computer-use-apps-title" ref={heading} tabIndex={-1}>{t('computer_use_apps_title')}</h2>
        <StorageButton id="computer-use-add-app" disabled={apps === null || error || saving || !!pending}
          onClick={() => { setAddError(false); setAppInput(''); setQuery(''); setSelected(''); setManual(false); setInstalled(null); setCatalogError(false); setAdding(true) }}>
          {t('computer_use_app_add')}</StorageButton>
      </div>
      <div className={styles.card} ref={list} aria-busy={apps === null && !error}>
        {error ? <div className={styles.message} role="alert">{t('computer_use_apps_load_error')} <StorageButton onClick={() => void load()}>{t('computer_use_retry')}</StorageButton></div>
          : apps === null ? <div className={styles.message} role="status">{t('loading')}</div>
          : !apps.length ? <div className={styles.message}>{t('computer_use_apps_empty')}</div>
          : apps.map(app => {
            const item = details[app], name = item?.name ?? label(app)
            return <div className={styles.row} key={app} data-app={app}>
              <span className={styles.icon} aria-hidden="true">{item?.iconDataUrl
                ? <img src={item.iconDataUrl} width={32} height={32} alt="" onError={() => setDetails(previous => ({ ...previous, [app]: { name } }))} />
                : <Icon name="computer-use-pip" size={24} />}</span>
              <span className={styles.name}>{name}</span>
              <button type="button" className={styles.remove} aria-label={t('computer_use_app_remove').replace('{name}', name)}
                ref={node => { if (node) buttons.current.set(app, node); else buttons.current.delete(app) }}
                disabled={saving || adding} onClick={() => { setSaveError(false); setPending(app) }}><Icon name="trash" size={18} /></button>
            </div>
          })}
      </div>
    </section>
    {addingFallback && <StorageDialog title={t('computer_use_fallback_queue_add')} description={t('computer_use_fallback_queue_add_desc')}
      returnFocusId="computer-use-add-fallback" onClose={() => setAddingFallback(false)} dismissible={!routingSaving}
      footer={<><StorageButton disabled={routingSaving} onClick={() => setAddingFallback(false)}>{t('cancel')}</StorageButton>
        <StorageButton busy={routingSaving} disabled={routingSaving || !fallbackInput.trim()} onClick={() => void submitFallbackAdd()}>{t('computer_use_add')}</StorageButton></>}>
      <form className={styles.addForm} onSubmit={event => { event.preventDefault(); void submitFallbackAdd() }}>
        <input id="computer-use-fallback-input" data-storage-autofocus autoFocus autoComplete="off"
          placeholder={t('computer_use_fallback_queue_placeholder')}
          value={fallbackInput} disabled={routingSaving}
          onChange={event => { setFallbackInput(event.target.value); setFallbackError(false) }} />
        {fallbackError && <p role="alert">{t('computer_use_fallback_queue_invalid')}</p>}
      </form>
    </StorageDialog>}
    {adding && <StorageDialog wide title={t('computer_use_app_add')} description={t('computer_use_app_picker_desc')}
      returnFocusId="computer-use-add-app" onClose={() => { if (!locked.current) setAdding(false) }} dismissible={!saving}
      footer={<><StorageButton disabled={saving} onClick={() => setAdding(false)}>{t('cancel')}</StorageButton>
        <StorageButton busy={saving} disabled={saving || (!selected && !appInput.trim())}
          onClick={() => void add(selected || appInput)}>{t('computer_use_add')}</StorageButton></>}>
      <div className={styles.picker}>
        <label className={styles.search}>
          <Icon name="search" size={16} />
          <input data-storage-autofocus autoFocus autoComplete="off" maxLength={256} type="search"
            aria-label={t('computer_use_app_search_label')} placeholder={t('computer_use_app_search_placeholder')}
            value={query} disabled={saving}
            onChange={event => { setQuery(event.target.value); setSelected('') }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || manual || !firstPick) return
              event.preventDefault(); void add(`path:${firstPick.path}`)
            }} />
        </label>
        <div className={styles.appList} ref={appList} role="listbox" aria-label={t('computer_use_app_search_label')}
          aria-busy={installed === null && !catalogError}>
          {catalogError ? <div className={styles.pickerMessage} role="alert">{t('computer_use_app_picker_error')}</div>
            : installed === null ? <div className={styles.pickerMessage} role="status">{t('loading')}</div>
            : !filtered.length ? <div className={styles.pickerMessage}>{t('computer_use_app_no_matches')}</div>
            : filtered.map(app => {
              const selector = `path:${app.path}`, added = allowed.has(selector) || allowed.has(app.name)
              const icon = app.iconDataUrl
              return <button type="button" role="option" key={app.path} aria-selected={selected === selector}
                disabled={added || saving} data-catalog-path={app.path}
                className={styles.appOption} onClick={() => { setSelected(selector); setManual(false) }}>
                <span className={styles.icon} aria-hidden="true">{icon
                  ? <img src={icon} width={32} height={32} alt="" />
                  : <Icon name="computer-use-pip" size={24} />}</span>
                <span className={styles.appText}>
                  <span className={styles.appName}>{app.name}</span>
                  <span className={styles.appPath}>{app.path}</span>
                </span>
                {app.running && <span className={styles.badge}>{t('computer_use_app_running')}</span>}
                {added && <span className={styles.badge}>{t('computer_use_app_already_added')}</span>}
              </button>
            })}
        </div>
        {manual
          ? <form className={styles.addForm} onSubmit={event => { event.preventDefault(); void add(appInput) }}>
            <label htmlFor="computer-use-app-input">{t('computer_use_app_manual_label')}</label>
            <input id="computer-use-app-input" autoComplete="off" maxLength={4096}
              value={appInput} disabled={saving} aria-invalid={addError || undefined}
              aria-describedby={addError ? 'computer-use-add-error' : undefined}
              onChange={event => { setAppInput(event.target.value); setAddError(false) }} />
            {addError && <p id="computer-use-add-error" role="alert">{t('computer_use_app_add_error')}</p>}
          </form>
          : <button type="button" className={styles.manualToggle} onClick={() => setManual(true)}>{t('computer_use_app_manual_toggle')}</button>}
      </div>
    </StorageDialog>}
    {pending && <StorageDialog title={t('computer_use_app_remove_title').replace('{name}', pendingName)}
      description={t('computer_use_app_remove_desc').replace('{name}', pendingName)}
      onClose={() => { if (!locked.current) setPending(null) }} dismissible={!saving}
      footer={<><StorageButton autoFocus disabled={saving} onClick={() => setPending(null)}>{t('cancel')}</StorageButton>
        <StorageButton danger busy={saving} disabled={saving} onClick={() => void remove()}>{t('computer_use_remove')}</StorageButton></>}>
      {saveError && <p role="alert">{t('computer_use_apps_save_error')}</p>}
    </StorageDialog>}
  </SettingsPage>
}
