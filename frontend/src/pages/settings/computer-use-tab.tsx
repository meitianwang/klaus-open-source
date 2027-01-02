import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { SettingsPage } from './kv'
import { StorageButton, StorageDialog } from './storage-dialog'
import styles from './computer-use.module.css'

type QuotaPausePercent = 0 | 30 | 50 | 70
const QUOTA_THRESHOLDS: readonly QuotaPausePercent[] = [30, 50, 70, 0]
const BUDGET_MINUTES_OPTIONS = [15, 30, 60, 120] as const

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
  enabled: boolean
  managedDisabled: boolean
  allowedApps: string[]
  yieldOnInput: boolean
  quotaGuardEnabled: boolean
  quotaPausePercent: QuotaPausePercent
  sessionBudgetMinutes: number
}

const api = () => (window as any).settingsApi.computerUse
const label = (app: string) => app === 'app:self' ? 'Klaus' : app.replace(/^(bundle:|path:|name:)/, '')
const iconSource = (value: unknown) => typeof value === 'string' && value.length < 90_000
  && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value) ? value : undefined

function normalizeQuotaPausePercent(value: unknown): QuotaPausePercent {
  return value === 0 || value === 30 || value === 50 || value === 70 ? value : 50
}

function parseSettings(value: any): Settings {
  if (value?.ok === false || !Array.isArray(value?.allowedApps) || value.allowedApps.some((app: unknown) => typeof app !== 'string'))
    throw Error(value?.error || 'Invalid application settings')
  return {
    enabled: value.enabled !== false,
    managedDisabled: value.managedDisabled === true,
    allowedApps: value.allowedApps,
    yieldOnInput: typeof value.yieldOnInput === 'boolean' ? value.yieldOnInput : true,
    quotaGuardEnabled: typeof value.quotaGuardEnabled === 'boolean' ? value.quotaGuardEnabled : true,
    quotaPausePercent: normalizeQuotaPausePercent(value.quotaPausePercent),
    sessionBudgetMinutes: typeof value.sessionBudgetMinutes === 'number' && value.sessionBudgetMinutes >= 5 && value.sessionBudgetMinutes <= 240 ? Math.round(value.sessionBudgetMinutes) : 30,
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

export function ComputerUseSettingsTab() {
  const t = useT()
  const [enabled, setEnabled] = useState(true)
  const [managedDisabled, setManagedDisabled] = useState(false)
  const [apps, setApps] = useState<string[] | null>(null)
  const [error, setError] = useState(false)
  const [yieldOnInput, setYieldOnInput] = useState(true)
  const [yieldSaving, setYieldSaving] = useState(false)
  const [quotaGuardEnabled, setQuotaGuardEnabled] = useState(true)
  const [quotaPausePercent, setQuotaPausePercent] = useState<QuotaPausePercent>(50)
  const [sessionBudgetMinutes, setSessionBudgetMinutes] = useState(30)
  const [quotaSaving, setQuotaSaving] = useState(false)
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([])
  const [ledgerBusy, setLedgerBusy] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState(false)
  const [appInput, setAppInput] = useState('')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [manual, setManual] = useState(false)
  const [installed, setInstalled] = useState<InstalledApp[] | null>(null)
  const [catalogError, setCatalogError] = useState(false)
  const [details, setDetails] = useState<Record<string, AppDetails>>({})

  const alive = useRef(false)
  const locked = useRef(false)
  const enabledSavingRef = useRef(false)
  const pendingSavesRef = useRef(0)
  const revision = useRef(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const appList = useRef<HTMLDivElement>(null)
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const focusAfter = useRef<string | null>(null)

  const applySettings = useCallback((loaded: Settings) => {
    setEnabled(loaded.enabled)
    setManagedDisabled(loaded.managedDisabled)
    setApps(previous => (
      previous
      && previous.length === loaded.allowedApps.length
      && previous.every((item, idx) => item === loaded.allowedApps[idx])
        ? previous
        : loaded.allowedApps
    ))
    setYieldOnInput(loaded.yieldOnInput)
    setQuotaGuardEnabled(loaded.quotaGuardEnabled)
    setQuotaPausePercent(loaded.quotaPausePercent)
    setSessionBudgetMinutes(loaded.sessionBudgetMinutes)
  }, [])

  const loadLedger = useCallback(async () => {
    const client = api()
    const listFn = client?.ledgerList ?? client?.listLedger
    if (typeof listFn !== 'function') return
    try {
      const reply = await listFn({ limit: 15 })
      if (alive.current && Array.isArray(reply?.entries)) {
        setLedgerEntries(reply.entries as LedgerEntry[])
      }
    } catch { /* Ledger load failure is non-fatal on the settings page. */ }
  }, [])

  const load = useCallback(async () => {
    const current = ++revision.current
    setError(false)
    try {
      const result = parseSettings(await api().get())
      if (alive.current && current === revision.current) {
        applySettings(result)
        void loadLedger()
      }
    } catch { if (alive.current && current === revision.current) setError(true) }
  }, [applySettings, loadLedger])

  const refreshSilently = useCallback(async () => {
    if (!alive.current || pendingSavesRef.current > 0 || locked.current) return
    const client = api()
    if (typeof client?.get !== 'function') return
    const current = revision.current
    try {
      const result = parseSettings(await client.get())
      if (alive.current && pendingSavesRef.current === 0 && !locked.current && current === revision.current) {
        applySettings(result)
        setError(false)
      }
    } catch { /* Silent refresh keeps existing UI mounted on transient failures. */ }
  }, [applySettings])

  useEffect(() => {
    alive.current = true; void load()
    return () => { alive.current = false; revision.current++ }
  }, [load])

  useEffect(() => {
    const onSettingsChanged = () => {
      void refreshSilently()
    }
    window.addEventListener('klaus:computer-use-settings-changed', onSettingsChanged)
    return () => window.removeEventListener('klaus:computer-use-settings-changed', onSettingsChanged)
  }, [refreshSilently])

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

  const updateEnabled = async (next: boolean) => {
    const client = api()
    if (enabledSavingRef.current || managedDisabled || typeof client?.setEnabled !== 'function' || next === enabled) return
    const previous = enabled
    setEnabled(next)
    enabledSavingRef.current = true
    pendingSavesRef.current += 1
    const current = ++revision.current
    try {
      const result = await client.setEnabled(next)
      const persisted = parseSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      if (current === revision.current) applySettings(persisted)
      else setEnabled(persisted.enabled)
    } catch (err) {
      if (alive.current) {
        setEnabled(previous)
        const detail = err instanceof Error && err.message.trim() ? err.message.trim() : ''
        showToast(detail || t('settings_failed'), { tone: 'danger' })
      }
    } finally {
      enabledSavingRef.current = false
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
    }
  }

  const updateYieldOnInput = async (next: boolean) => {
    if (yieldSaving || next === yieldOnInput) return
    const previous = yieldOnInput
    setYieldOnInput(next)
    setYieldSaving(true)
    pendingSavesRef.current += 1
    const current = ++revision.current
    try {
      const result = await api().setYieldOnInput(next)
      const persisted = parseSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      if (current === revision.current) applySettings(persisted)
      else setYieldOnInput(persisted.yieldOnInput)
    } catch {
      if (alive.current) {
        setYieldOnInput(previous)
        showToast(t('computer_use_yield_on_input_save_error'), { tone: 'danger' })
      }
    } finally {
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      if (alive.current) setYieldSaving(false)
    }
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
    pendingSavesRef.current += 1
    const current = ++revision.current
    try {
      const result = await client.setQuotaGuard(patch)
      const persisted = parseSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      if (current === revision.current) applySettings(persisted)
    } catch {
      if (alive.current) {
        setQuotaGuardEnabled(prevEnabled)
        setQuotaPausePercent(prevPct)
        setSessionBudgetMinutes(prevBudget)
        showToast(t('computer_use_quota_guard_save_error'), { tone: 'danger' })
      }
    } finally {
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      if (alive.current) setQuotaSaving(false)
    }
  }

  const remove = async () => {
    if (!pending || locked.current) return
    locked.current = true; pendingSavesRef.current += 1; setSaving(true); setSaveError(false); revision.current++
    const app = pending, index = apps!.indexOf(app), name = details[app]?.name ?? label(app)
    try {
      const result = await api().removeAllowedApp(app)
      const next = parseSettings(result?.ok === false ? result : result?.settings).allowedApps
      if (!alive.current) return
      focusAfter.current = next[Math.min(index, next.length - 1)] ?? ''
      setApps(next); setPending(null)
      showToast(t('computer_use_app_removed').replace('{name}', name), { tone: 'success' })
    } catch {
      if (alive.current) setSaveError(true)
    } finally {
      locked.current = false
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      if (alive.current) setSaving(false)
    }
  }

  const add = async (value: string) => {
    const selector = value.trim()
    if (!selector || locked.current) return
    locked.current = true; pendingSavesRef.current += 1; setSaving(true); setAddError(false); revision.current++
    try {
      const result = await api().addAllowedApp(selector)
      const next = parseSettings(result?.ok === false ? result : result?.settings).allowedApps
      if (!alive.current) return
      setApps(next); setAdding(false); setAppInput(''); setSelected(''); setQuery('')
      showToast(t('computer_use_app_added'), { tone: 'success' })
    } catch {
      if (alive.current) setAddError(true)
    } finally {
      locked.current = false
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      if (alive.current) setSaving(false)
    }
  }

  const undoLedgerEntry = async (entryId: string) => {
    const client = api()
    const undoFn = client?.ledgerUndo ?? client?.undoLedger
    if (ledgerBusy || typeof undoFn !== 'function') return
    setLedgerBusy(true)
    try {
      const result = await undoFn(entryId)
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
    const clearFn = client?.ledgerClear ?? client?.clearLedger
    if (ledgerBusy || typeof clearFn !== 'function') return
    setLedgerBusy(true)
    try {
      await clearFn()
      if (alive.current) {
        setLedgerEntries([])
        showToast(t('computer_use_ledger_cleared'), { tone: 'success' })
      }
    } finally {
      if (alive.current) setLedgerBusy(false)
    }
  }

  const clearCompletedRecords = async () => {
    const client = api()
    if (ledgerBusy || typeof client?.clearCompletedHistory !== 'function') return
    setLedgerBusy(true)
    try {
      const res = await client.clearCompletedHistory()
      showToast(t('computer_use_clear_completed_done')
        .replace('{notes}', String(res?.removedNotes ?? 0))
        .replace('{entries}', String(res?.removedLedgerEntries ?? 0)))
      await loadLedger()
    } finally {
      if (alive.current) setLedgerBusy(false)
    }
  }

  const pendingName = pending ? details[pending]?.name ?? label(pending) : ''
  const allowed = new Set(apps ?? [])
  const needle = query.trim().toLowerCase()
  const filtered = (installed ?? []).filter(app => !needle || app.name.toLowerCase().includes(needle)
    || app.path.toLowerCase().includes(needle) || (app.bundleId ?? '').toLowerCase().includes(needle))
    .sort((left, right) => Number(!!right.running) - Number(!!left.running)
      || left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }))
  const firstPick = filtered.find(app => !allowed.has(`path:${app.path}`) && !allowed.has(app.name))
  const showQuotaControls = typeof api()?.setQuotaGuard === 'function'
  const showLedgerControls = typeof (api()?.ledgerList ?? api()?.listLedger) === 'function'
  const sysPerms = () => (window as any).klaus?.systemPermissions

  return <SettingsPage title={t('computer_use_title')} subtitle={t('computer_use_settings_desc')}>
    <section aria-labelledby="computer-use-master-toggle-title" className={styles.section}>
      <div className={styles.card}>
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <h2 id="computer-use-master-toggle-title">{t('computer_use_master_toggle_title')}</h2>
            <p className={styles.speedDesc}>
              {managedDisabled ? t('computer_use_managed_disabled_note') : t('computer_use_master_toggle_desc')}
            </p>
          </div>
          <button
            type="button"
            id="computer-use-enabled-toggle"
            role="switch"
            data-computer-use-enabled="true"
            className={styles.switch}
            aria-labelledby="computer-use-master-toggle-title"
            aria-checked={enabled}
            disabled={apps === null || error || managedDisabled}
            onClick={() => void updateEnabled(!enabled)}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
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
        {(typeof sysPerms()?.showCompanion === 'function' || typeof sysPerms()?.restartForPermissions === 'function') && (
          <div className={`${styles.speedRow} ${styles.prefDivider}`}>
            <div className={styles.speedCopy}>
              <h2>{t('computer_use_privacy_item_permissions')}</h2>
              <p className={styles.speedDesc}>{t('computer_use_perm_recovery_desc')}</p>
            </div>
            <div className={styles.queueActions}>
              {typeof sysPerms()?.showCompanion === 'function' && (
                <StorageButton id="computer-use-show-perm-companion" onClick={() => void sysPerms().showCompanion('screenRecording')}>
                  {t('computer_use_perm_companion_btn')}
                </StorageButton>
              )}
              {typeof sysPerms()?.restartForPermissions === 'function' && (
                <StorageButton id="computer-use-restart-for-perms" onClick={() => void sysPerms().restartForPermissions()}>
                  {t('computer_use_perm_restart_btn')}
                </StorageButton>
              )}
            </div>
          </div>
        )}
      </div>
    </section>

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

    {showQuotaControls && (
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

    {showLedgerControls && (
      <section aria-labelledby="computer-use-ledger-title" className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2 id="computer-use-ledger-title">{t('computer_use_ledger_title')}</h2>
          <div className={styles.queueActions}>
            <StorageButton id="computer-use-ledger-refresh" disabled={ledgerBusy} onClick={() => void loadLedger()}>
              {t('computer_use_ledger_refresh')}
            </StorageButton>
            {typeof api()?.clearCompletedHistory === 'function' && (
              <StorageButton id="computer-use-clear-completed" disabled={ledgerBusy} onClick={() => void clearCompletedRecords()}>
                {t('computer_use_clear_completed_btn')}
              </StorageButton>
            )}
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
