import { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { SettingsPage } from './kv'
import { StorageButton, StorageDialog } from './storage-dialog'
import { FeatureModelNotice, FeatureModelRow, useFeatureModelSettings } from './feature-models'
import { COMPUTER_USE_FAST_FEATURE_MODEL_ROW } from './feature-models-state'
import { formatShortcutBadge } from '../../quick-input-helpers'
import styles from './computer-use.module.css'

type PointerSpeed = 'slow' | 'medium' | 'fast'
type CompanionModelSpeed = 'fast' | 'balanced' | 'deliberate'
type CompanionDefaultInput = 'voice' | 'text'
const POINTER_SPEEDS: readonly PointerSpeed[] = ['slow', 'medium', 'fast']
const MODEL_SPEEDS: readonly CompanionModelSpeed[] = ['fast', 'balanced', 'deliberate']
const DEFAULT_INPUTS: readonly CompanionDefaultInput[] = ['voice', 'text']
const CUSTOM_RULES_MAX_BYTES = 32 * 1024
const MAX_FALLBACK_QUEUE = 5

interface CompanionSettings {
  companionEnabled: boolean
  managedDisabled: boolean
  pointerSpeed: PointerSpeed
  keepActiveOnHide: boolean
  companionModelSpeed: CompanionModelSpeed
  companionDefaultInput: CompanionDefaultInput
  companionAutoVoice: boolean
  companionSoundCue: boolean
  companionTtsSummary: boolean
  companionFocusLock: boolean
  customRules: string
  customRulesBytes: number
  fallbackQueueEnabled: boolean
  fallbackQueue: string[]
  reviewRecordingEnabled: boolean
  reviewRecordingDir: string
  reviewRecordingRetentionMinutes: number
  reviewRecordingMaxMb: number
  diagnosticsHudEnabled: boolean
  drawingTraceEnabled: boolean
}

interface TaskNoteRow {
  id: string
  sessionId: string
  title: string
  content: string
  author: 'model' | 'user'
  wordCount: number
  updatedAt: string
}

interface CompanionRealtimeAvailabilityRow {
  available: boolean
  sourceId?: string
  voices?: string[]
  defaultVoice?: string
  voice?: string
}

function formatRealtimeSourceLabel(sourceId: string | undefined, t: (key: string) => string): string {
  const normalized = (sourceId ?? '').trim().toLowerCase()
  if (normalized === 'subscription:codex' || normalized === 'codex') return t('screen_companion_realtime_source_codex')
  if (normalized === 'subscription:zhipu' || normalized === 'zhipu') return t('screen_companion_realtime_source_zhipu')
  if (normalized === 'subscription:qoder' || normalized === 'qoder') return t('screen_companion_realtime_source_qoder')
  return t('screen_companion_realtime_source_generic')
}

function realtimeVoiceKvKey(sourceId: string | undefined): string {
  const mode = (sourceId ?? '').startsWith('subscription:') ? (sourceId ?? '').slice('subscription:'.length) : 'codex'
  return `desktop_pet.realtime_voice.${mode || 'codex'}`
}

interface ShortcutConflictRow {
  slot: 'main' | 'quickInput' | 'screenCompanion' | 'screenCompanionStop'
  effective: string | null
  active: string | null
  error?: string
  conflict?: {
    source: string
    reasonEn: string
    reasonZh: string
    suggestions: string[]
  }
}

interface DiagnosticsSnapshotRow {
  foregroundApp?: string
  secureInputActive?: boolean
  frameGate?: { totalFrames: number; skippedFrames: number; hitRatePct: number }
  softYieldState?: string
}

const api = () => (window as any).settingsApi.computerUse
const hasFeatureModelsBridge = () => typeof (window as any).klaus?.settings?.featureModels?.get === 'function'

function normalizePointerSpeed(value: unknown): PointerSpeed {
  return value === 'slow' || value === 'medium' || value === 'fast' ? value : 'fast'
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

function formatBytesKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`
}

function normalizeModelSpeed(value: unknown): CompanionModelSpeed {
  return value === 'fast' || value === 'balanced' || value === 'deliberate' ? value : 'fast'
}

function normalizeDefaultInput(value: unknown): CompanionDefaultInput {
  return value === 'text' ? 'text' : 'voice'
}

function parseCompanionSettings(value: any): CompanionSettings {
  if (!value || value?.ok === false) throw Error(value?.error || 'Invalid screen companion settings')
  const customRules = typeof value.customRules === 'string' ? value.customRules : ''
  const managedDisabled = value.managedDisabled === true
  const fallbackCompanion = value.enabled !== false && !managedDisabled
  return {
    companionEnabled: typeof value.companionEnabled === 'boolean' ? value.companionEnabled : fallbackCompanion,
    managedDisabled,
    pointerSpeed: normalizePointerSpeed(value.pointerSpeed),
    keepActiveOnHide: typeof value.keepActiveOnHide === 'boolean' ? value.keepActiveOnHide : true,
    companionModelSpeed: normalizeModelSpeed(value.companionModelSpeed),
    companionDefaultInput: normalizeDefaultInput(value.companionDefaultInput),
    companionAutoVoice: typeof value.companionAutoVoice === 'boolean' ? value.companionAutoVoice : true,
    companionSoundCue: typeof value.companionSoundCue === 'boolean' ? value.companionSoundCue : true,
    companionTtsSummary: value.companionTtsSummary === true,
    companionFocusLock: value.companionFocusLock !== false,
    customRules,
    customRulesBytes: typeof value.customRulesBytes === 'number' ? value.customRulesBytes : utf8ByteLength(customRules),
    fallbackQueueEnabled: value.fallbackQueueEnabled === true,
    fallbackQueue: Array.isArray(value.fallbackQueue)
      ? value.fallbackQueue.filter((item: unknown): item is string => typeof item === 'string' && item.includes(':'))
      : [],
    reviewRecordingEnabled: value.reviewRecordingEnabled === true,
    reviewRecordingDir: typeof value.reviewRecordingDir === 'string' ? value.reviewRecordingDir : '',
    reviewRecordingRetentionMinutes: typeof value.reviewRecordingRetentionMinutes === 'number' ? Math.round(value.reviewRecordingRetentionMinutes) : 60,
    reviewRecordingMaxMb: typeof value.reviewRecordingMaxMb === 'number' ? Math.round(value.reviewRecordingMaxMb) : 250,
    diagnosticsHudEnabled: value.diagnosticsHudEnabled === true,
    drawingTraceEnabled: value.drawingTraceEnabled === true,
  }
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
        idPrefix="screen-companion-fast-model"
      />
      <FeatureModelNotice model={model} />
    </div>
  )
}

export function ScreenCompanionSettingsTab() {
  const t = useT()
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [companionEnabled, setCompanionEnabled] = useState(true)
  const [managedDisabled, setManagedDisabled] = useState(false)
  const [pointerSpeed, setPointerSpeed] = useState<PointerSpeed>('fast')
  const [speedSaving, setSpeedSaving] = useState(false)
  const [keepActiveOnHide, setKeepActiveOnHide] = useState(true)
  const [companionModelSpeed, setCompanionModelSpeed] = useState<CompanionModelSpeed>('fast')
  const [companionDefaultInput, setCompanionDefaultInput] = useState<CompanionDefaultInput>('voice')
  const [companionAutoVoice, setCompanionAutoVoice] = useState(true)
  const [companionSoundCue, setCompanionSoundCue] = useState(true)
  const [companionTtsSummary, setCompanionTtsSummary] = useState(false)
  const [companionFocusLock, setCompanionFocusLock] = useState(true)
  const [customRules, setCustomRules] = useState('')
  const [savedCustomRules, setSavedCustomRules] = useState('')
  const [rulesSaving, setRulesSaving] = useState(false)
  const [taskNotes, setTaskNotes] = useState<TaskNoteRow[]>([])
  const [noteTitle, setNoteTitle] = useState('')
  const [noteContent, setNoteContent] = useState('')
  const [notesBusy, setNotesBusy] = useState(false)
  const [shortcutStates, setShortcutStates] = useState<ShortcutConflictRow[]>([])
  const [fallbackQueueEnabled, setFallbackQueueEnabled] = useState(false)
  const [fallbackQueue, setFallbackQueue] = useState<string[]>([])
  const [routingSaving, setRoutingSaving] = useState(false)
  const [addingFallback, setAddingFallback] = useState(false)
  const [fallbackInput, setFallbackInput] = useState('')
  const [fallbackError, setFallbackError] = useState(false)
  const [reviewRecordingEnabled, setReviewRecordingEnabled] = useState(false)
  const [reviewRecordingDir, setReviewRecordingDir] = useState('')
  const [reviewRecordingRetentionMinutes, setReviewRecordingRetentionMinutes] = useState(60)
  const [reviewRecordingMaxMb, setReviewRecordingMaxMb] = useState(250)
  const [diagnosticsHudEnabled, setDiagnosticsHudEnabled] = useState(false)
  const [drawingTraceEnabled, setDrawingTraceEnabled] = useState(false)
  const [diagnostics, setDiagnostics] = useState<DiagnosticsSnapshotRow | null>(null)
  const [realtimeAvailability, setRealtimeAvailability] = useState<CompanionRealtimeAvailabilityRow | null>(null)
  const [realtimeVoiceSaving, setRealtimeVoiceSaving] = useState(false)
  const [workspaceSaving, setWorkspaceSaving] = useState(false)

  const alive = useRef(true)
  const revision = useRef(0)

  const applySettings = useCallback((next: CompanionSettings) => {
    setCompanionEnabled(next.companionEnabled)
    setManagedDisabled(next.managedDisabled)
    setPointerSpeed(next.pointerSpeed)
    setKeepActiveOnHide(next.keepActiveOnHide)
    setCompanionModelSpeed(next.companionModelSpeed)
    setCompanionDefaultInput(next.companionDefaultInput)
    setCompanionAutoVoice(next.companionAutoVoice)
    setCompanionSoundCue(next.companionSoundCue)
    setCompanionTtsSummary(next.companionTtsSummary)
    setCompanionFocusLock(next.companionFocusLock)
    setCustomRules(next.customRules)
    setSavedCustomRules(next.customRules)
    setFallbackQueueEnabled(next.fallbackQueueEnabled)
    setFallbackQueue(next.fallbackQueue)
    setReviewRecordingEnabled(next.reviewRecordingEnabled)
    setReviewRecordingDir(next.reviewRecordingDir)
    setReviewRecordingRetentionMinutes(next.reviewRecordingRetentionMinutes)
    setReviewRecordingMaxMb(next.reviewRecordingMaxMb)
    setDiagnosticsHudEnabled(next.diagnosticsHudEnabled)
    setDrawingTraceEnabled(next.drawingTraceEnabled)
  }, [])

  const loadWorkspaceExtras = useCallback(async () => {
    const client = api()
    if (!client) return
    try {
      if (typeof client.taskNotesList === 'function') {
        const res = await client.taskNotesList()
        if (alive.current && Array.isArray(res?.notes)) setTaskNotes(res.notes as TaskNoteRow[])
      }
    } catch { /* best effort */ }
    try {
      if (typeof client.shortcutConflicts === 'function') {
        const res = await client.shortcutConflicts()
        if (alive.current && Array.isArray(res?.states)) setShortcutStates(res.states as ShortcutConflictRow[])
      }
    } catch { /* best effort */ }
    try {
      if (typeof client.diagnosticsGet === 'function') {
        const res = await client.diagnosticsGet()
        if (alive.current && res && typeof res === 'object') setDiagnostics(res as DiagnosticsSnapshotRow)
      }
    } catch { /* best effort */ }
    try {
      if (typeof client.companionRealtimeAvailability === 'function') {
        const res = await client.companionRealtimeAvailability()
        if (alive.current && res && typeof res === 'object') {
          setRealtimeAvailability({
            available: res.available === true,
            sourceId: typeof res.sourceId === 'string' ? res.sourceId : undefined,
            voices: Array.isArray(res.voices) ? res.voices.filter((item: unknown): item is string => typeof item === 'string') : [],
            defaultVoice: typeof res.defaultVoice === 'string' ? res.defaultVoice : undefined,
            voice: typeof res.voice === 'string' ? res.voice : undefined,
          })
        }
      }
    } catch { /* best effort */ }
  }, [])

  const load = useCallback(async () => {
    const start = ++revision.current
    setError(false)
    setLoaded(false)
    try {
      const next = parseCompanionSettings(await api().get())
      if (alive.current && revision.current === start) {
        applySettings(next)
        setLoaded(true)
        void loadWorkspaceExtras()
      }
    } catch {
      if (alive.current) setError(true)
    }
  }, [applySettings, loadWorkspaceExtras])

  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false; revision.current++ }
  }, [load])

  const updateWorkspaceOptions = async (patch: Record<string, unknown>) => {
    const client = api()
    if (workspaceSaving || typeof client?.setWorkspaceOptions !== 'function') return
    setWorkspaceSaving(true)
    try {
      const result = await client.setWorkspaceOptions(patch)
      if (alive.current && result?.settings) applySettings(parseCompanionSettings(result.settings))
      void loadWorkspaceExtras()
    } catch {
      if (alive.current) showToast(t('settings_failed'), { tone: 'danger' })
    } finally {
      if (alive.current) setWorkspaceSaving(false)
    }
  }

  const updatePointerSpeed = async (next: PointerSpeed) => {
    if (speedSaving || next === pointerSpeed) return
    const previous = pointerSpeed
    setPointerSpeed(next)
    setSpeedSaving(true)
    revision.current++
    try {
      const result = await api().setPointerSpeed(next)
      const persisted = parseCompanionSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      applySettings(persisted)
    } catch {
      if (alive.current) {
        setPointerSpeed(previous)
        showToast(t('computer_use_pointer_speed_save_error'), { tone: 'danger' })
      }
    } finally {
      if (alive.current) setSpeedSaving(false)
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
      const persisted = parseCompanionSettings(result?.ok === false ? result : result?.settings)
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
      const persisted = parseCompanionSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      applySettings(persisted)
      showToast(t('computer_use_custom_rules_reset_done'), { tone: 'success' })
    } catch {
      if (alive.current) showToast(t('computer_use_custom_rules_save_error'), { tone: 'danger' })
    } finally {
      if (alive.current) setRulesSaving(false)
    }
  }

  const saveNewTaskNote = async () => {
    const client = api()
    if (notesBusy || !noteTitle.trim() || !noteContent.trim() || typeof client?.taskNotesUpsert !== 'function') return
    setNotesBusy(true)
    try {
      await client.taskNotesUpsert({ sessionId: 'default', title: noteTitle.trim(), content: noteContent.trim() })
      if (alive.current) { setNoteTitle(''); setNoteContent('') }
      await loadWorkspaceExtras()
    } finally {
      if (alive.current) setNotesBusy(false)
    }
  }

  const removeTaskNote = async (noteId: string) => {
    const client = api()
    if (notesBusy || typeof client?.taskNotesRemove !== 'function') return
    setNotesBusy(true)
    try {
      await client.taskNotesRemove(noteId)
      await loadWorkspaceExtras()
    } finally {
      if (alive.current) setNotesBusy(false)
    }
  }

  const clearCompletedRecords = async () => {
    const client = api()
    if (notesBusy || typeof client?.clearCompletedHistory !== 'function') return
    setNotesBusy(true)
    try {
      const res = await client.clearCompletedHistory()
      showToast(t('computer_use_clear_completed_done')
        .replace('{notes}', String(res?.removedNotes ?? 0))
        .replace('{entries}', String(res?.removedLedgerEntries ?? 0)))
      await loadWorkspaceExtras()
    } finally {
      if (alive.current) setNotesBusy(false)
    }
  }

  const applySafeShortcut = async (slot: 'main' | 'quickInput' | 'screenCompanion' | 'screenCompanionStop', accelerator: string) => {
    const client = api()
    if (typeof client?.applySafeShortcut !== 'function') return
    const res = await client.applySafeShortcut(slot, accelerator)
    if (res?.ok) {
      showToast(t('computer_use_shortcut_conflict_applied').replace('{shortcut}', accelerator))
      await loadWorkspaceExtras()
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
      const persisted = parseCompanionSettings(result?.ok === false ? result : result?.settings)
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

  const pickArchiveDir = async () => {
    const client = api()
    if (typeof client?.archivePickDir !== 'function') return
    const picked = await client.archivePickDir()
    if (picked?.ok && typeof picked.path === 'string') {
      await updateWorkspaceOptions({ reviewRecordingDir: picked.path })
    }
  }

  const openDiagnosticsDir = async () => {
    const client = api()
    if (typeof client?.diagnosticsOpenDir === 'function') await client.diagnosticsOpenDir()
  }

  const openCompanionBar = async () => {
    const client = api()
    if (typeof client?.openCompanion !== 'function') return
    const res = await client.openCompanion()
    if (res?.ok === false && res?.error) showToast(String(res.error), { tone: 'danger' })
  }

  const openKeyboardSettings = () => {
    const nav = (window as any).loadSettingsTab
    if (typeof nav === 'function') nav('keyboard')
  }

  const openVoiceSettings = () => {
    const nav = (window as any).loadSettingsTab
    if (typeof nav === 'function') nav('voice')
  }

  const updateRealtimeVoice = async (nextVoice: string) => {
    const kv = (window as any).klaus?.settings?.kv
    if (realtimeVoiceSaving || !kv || typeof kv.set !== 'function' || !realtimeAvailability?.sourceId) return
    setRealtimeVoiceSaving(true)
    try {
      await kv.set(realtimeVoiceKvKey(realtimeAvailability.sourceId), nextVoice)
      if (alive.current) {
        setRealtimeAvailability(prev => prev ? { ...prev, voice: nextVoice } : prev)
        showToast(t('screen_companion_realtime_voice_saved'))
      }
      window.dispatchEvent(new window.Event('klaus:models-changed'))
    } finally {
      if (alive.current) setRealtimeVoiceSaving(false)
    }
  }

  const currentRulesBytes = utf8ByteLength(customRules)
  const rulesOverLimit = currentRulesBytes > CUSTOM_RULES_MAX_BYTES
  const rulesDirty = customRules !== savedCustomRules
  const activeConflicts = shortcutStates.filter(row => Boolean(row.conflict))
  const companionShortcut = shortcutStates.find(row => row.slot === 'screenCompanion')
  const stopShortcut = shortcutStates.find(row => row.slot === 'screenCompanionStop')
  const hostPlatform = (window as { klaus?: { platform?: string } }).klaus?.platform
  const isMac = typeof hostPlatform === 'string' && hostPlatform
    ? hostPlatform === 'darwin'
    : (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || ''))
  const formattedSummonShortcut = formatShortcutBadge(
    companionShortcut?.effective || companionShortcut?.active || 'Alt+Space',
    isMac,
  )
  const formattedStopShortcut = formatShortcutBadge(
    stopShortcut?.effective || stopShortcut?.active || 'CommandOrControl+Shift+.',
    isMac,
  )

  return <SettingsPage title={t('screen_companion_title')} subtitle={t('screen_companion_desc')}>
    <section aria-labelledby="screen-companion-enable-title" className={styles.section}>
      <div className={styles.card}>
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-enable-title">{t('screen_companion_enable_title')}</h2>
            <p className={styles.speedDesc}>
              {managedDisabled ? t('computer_use_managed_disabled_note') : t('screen_companion_enable_desc')}
            </p>
          </div>
          <div className={styles.queueActions}>
            <StorageButton
              id="screen-companion-open-bar"
              disabled={!loaded || error || !companionEnabled || managedDisabled}
              onClick={() => void openCompanionBar()}
            >
              {t('screen_companion_open_bar')}
            </StorageButton>
            <button
              type="button"
              id="screen-companion-enabled-toggle"
              role="switch"
              data-screen-companion-enabled="true"
              className={styles.switch}
              aria-labelledby="screen-companion-enable-title"
              aria-checked={companionEnabled}
              disabled={!loaded || error || workspaceSaving || managedDisabled}
              onClick={() => void updateWorkspaceOptions({ companionEnabled: !companionEnabled })}
            >
              <span className={styles.switchThumb} aria-hidden="true" />
            </button>
          </div>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-keep-active-title">{t('computer_use_keep_active_title')}</h2>
            <p className={styles.speedDesc}>{t('computer_use_keep_active_desc')}</p>
          </div>
          <button
            type="button"
            id="screen-companion-keep-active"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-keep-active-title"
            aria-checked={keepActiveOnHide}
            disabled={!loaded || error || workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ keepActiveOnHide: !keepActiveOnHide })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>

    <section aria-labelledby="screen-companion-shortcut-title" className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 id="screen-companion-shortcut-title">{t('screen_companion_shortcut_section')}</h2>
        <StorageButton id="screen-companion-shortcut-manage" onClick={openKeyboardSettings}>
          {t('screen_companion_shortcut_manage')}
        </StorageButton>
      </div>
      <div className={styles.card}>
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <strong id="screen-companion-shortcut-display">
              {formattedSummonShortcut}
              {' · '}
              {formattedStopShortcut}
            </strong>
            <p className={styles.speedDesc}>
              {activeConflicts.length ? t('computer_use_shortcut_conflict_title') : t('screen_companion_shortcut_ok')}
            </p>
          </div>
        </div>
        {activeConflicts.map(row => (
          <div key={row.slot} className={`${styles.speedRow} ${styles.prefDivider}`} data-shortcut-conflict={row.slot}>
            <div className={styles.speedCopy}>
              <strong>{row.slot}: {row.effective ? formatShortcutBadge(row.effective, isMac) : '—'}</strong>
              <p className={styles.speedDesc}>{row.conflict?.reasonZh || row.conflict?.reasonEn}</p>
            </div>
            <div className={styles.queueActions}>
              {(row.conflict?.suggestions ?? []).slice(0, 2).map(candidate => (
                <StorageButton key={candidate} onClick={() => void applySafeShortcut(row.slot, candidate)}>
                  {t('computer_use_shortcut_conflict_apply').replace('{shortcut}', formatShortcutBadge(candidate, isMac))}
                </StorageButton>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>

    <section aria-labelledby="screen-companion-realtime-title" className={styles.section}>
      <div className={styles.card} data-screen-companion-realtime-card="true">
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-realtime-title">{t('screen_companion_realtime_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_realtime_desc')}</p>
          </div>
          <StorageButton onClick={openVoiceSettings}>
            {t('screen_companion_realtime_open_voice_settings')}
          </StorageButton>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`} data-companion-realtime-status={realtimeAvailability?.available ? 'ready' : 'fallback'}>
          <div className={styles.speedCopy}>
            <strong id="screen-companion-realtime-status">
              {realtimeAvailability?.available
                ? t('screen_companion_realtime_status_ready').replace('{source}', formatRealtimeSourceLabel(realtimeAvailability.sourceId, t))
                : t('screen_companion_realtime_status_fallback')}
            </strong>
            {!realtimeAvailability?.available && (
              <p className={styles.speedDesc}>{t('screen_companion_realtime_status_fallback_desc')}</p>
            )}
          </div>
        </div>
        {realtimeAvailability?.available && (realtimeAvailability.voices?.length ?? 0) > 0 && (
          <div className={`${styles.voicePickerRow} ${styles.prefDivider}`}>
            <span className={styles.voicePickerLabel}>{t('screen_companion_realtime_voice_label')}</span>
            <div
              id="screen-companion-realtime-voice"
              className={styles.voicePickerGroup}
              role="radiogroup"
              aria-label={t('screen_companion_realtime_voice_label')}
            >
              {(realtimeAvailability.voices ?? []).map(voiceOption => {
                const selectedVoice = realtimeAvailability.voice || realtimeAvailability.defaultVoice || realtimeAvailability.voices?.[0] || ''
                return (
                  <button
                    key={voiceOption}
                    type="button"
                    role="radio"
                    data-realtime-voice={voiceOption}
                    aria-checked={selectedVoice === voiceOption}
                    className={styles.speedOption}
                    disabled={realtimeVoiceSaving}
                    onClick={() => void updateRealtimeVoice(voiceOption)}
                  >
                    {voiceOption}
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </section>

    <section aria-labelledby="screen-companion-pointer-speed-title" className={styles.section}>
      <div className={styles.card}>
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-pointer-speed-title">{t('computer_use_pointer_speed_title')}</h2>
            <p className={styles.speedDesc}>{t('computer_use_pointer_speed_desc')}</p>
          </div>
          <div className={styles.speedGroup} role="radiogroup" aria-labelledby="screen-companion-pointer-speed-title">
            {POINTER_SPEEDS.map(option => (
              <button
                key={option}
                type="button"
                role="radio"
                className={styles.speedOption}
                data-pointer-speed={option}
                aria-checked={pointerSpeed === option}
                disabled={!loaded || error || speedSaving}
                onClick={() => void updatePointerSpeed(option)}
              >
                {t(`computer_use_pointer_speed_${option}`)}
              </button>
            ))}
          </div>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-model-speed-title">{t('screen_companion_model_speed_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_model_speed_desc')}</p>
          </div>
          <div className={styles.speedGroup} role="radiogroup" aria-labelledby="screen-companion-model-speed-title">
            {MODEL_SPEEDS.map(option => (
              <button
                key={option}
                type="button"
                role="radio"
                className={styles.speedOption}
                data-companion-model-speed={option}
                aria-checked={companionModelSpeed === option}
                disabled={!loaded || error || workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ companionModelSpeed: option })}
              >
                {t(`screen_companion_model_speed_${option}`)}
              </button>
            ))}
          </div>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-default-input-title">{t('screen_companion_default_input_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_default_input_desc')}</p>
          </div>
          <div className={styles.speedGroup} role="radiogroup" aria-labelledby="screen-companion-default-input-title">
            {DEFAULT_INPUTS.map(option => (
              <button
                key={option}
                type="button"
                role="radio"
                className={styles.speedOption}
                data-companion-default-input={option}
                aria-checked={companionDefaultInput === option}
                disabled={!loaded || error || workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ companionDefaultInput: option })}
              >
                {t(`screen_companion_default_input_${option}`)}
              </button>
            ))}
          </div>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-auto-voice-title">{t('screen_companion_auto_voice_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_auto_voice_desc')}</p>
          </div>
          <button
            type="button"
            id="screen-companion-auto-voice"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-auto-voice-title"
            aria-checked={companionAutoVoice}
            disabled={!loaded || error || workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ companionAutoVoice: !companionAutoVoice })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-sound-cue-title">{t('screen_companion_sound_cue_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_sound_cue_desc')}</p>
          </div>
          <button
            type="button"
            id="screen-companion-sound-cue"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-sound-cue-title"
            aria-checked={companionSoundCue}
            disabled={!loaded || error || workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ companionSoundCue: !companionSoundCue })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-tts-summary-title">{t('screen_companion_tts_summary_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_tts_summary_desc')}</p>
          </div>
          <button
            type="button"
            id="screen-companion-tts-summary"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-tts-summary-title"
            aria-checked={companionTtsSummary}
            disabled={!loaded || error || workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ companionTtsSummary: !companionTtsSummary })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <h2 id="screen-companion-focus-lock-title">{t('screen_companion_focus_lock_title')}</h2>
            <p className={styles.speedDesc}>{t('screen_companion_focus_lock_desc')}</p>
          </div>
          <button
            type="button"
            id="screen-companion-focus-lock"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-focus-lock-title"
            aria-checked={companionFocusLock}
            disabled={!loaded || error || workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ companionFocusLock: !companionFocusLock })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>

    <section aria-labelledby="screen-companion-custom-rules-title" className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 id="screen-companion-custom-rules-title">{t('computer_use_custom_rules_title')}</h2>
        <StorageButton
          id="screen-companion-reset-rules"
          disabled={!loaded || error || rulesSaving || (!savedCustomRules && !customRules)}
          onClick={() => void resetCustomRules()}
        >
          {t('computer_use_custom_rules_reset')}
        </StorageButton>
      </div>
      <div className={styles.card}>
        <div className={styles.rulesBody}>
          <p className={styles.speedDesc}>{t('computer_use_custom_rules_desc')}</p>
          <textarea
            id="screen-companion-custom-rules-input"
            className={styles.rulesTextarea}
            aria-labelledby="screen-companion-custom-rules-title"
            placeholder={t('computer_use_custom_rules_placeholder')}
            value={customRules}
            disabled={!loaded || error || rulesSaving}
            onChange={event => setCustomRules(event.target.value)}
          />
          <div className={styles.rulesFooter}>
            <span className={`${styles.byteCounter} ${rulesOverLimit ? styles.byteCounterOver : ''}`}>
              {formatBytesKb(currentRulesBytes)} / {formatBytesKb(CUSTOM_RULES_MAX_BYTES)}
            </span>
            <StorageButton
              id="screen-companion-save-rules"
              busy={rulesSaving}
              disabled={!loaded || error || rulesSaving || !rulesDirty || rulesOverLimit}
              onClick={() => void saveCustomRules()}
            >
              {t('computer_use_custom_rules_save')}
            </StorageButton>
          </div>
        </div>
      </div>
    </section>

    <section aria-labelledby="screen-companion-notes-title" className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 id="screen-companion-notes-title">{t('computer_use_notes_title')}</h2>
        <StorageButton id="screen-companion-clear-completed" disabled={notesBusy} onClick={() => void clearCompletedRecords()}>
          {t('computer_use_clear_completed_btn')}
        </StorageButton>
      </div>
      <div className={styles.card}>
        <div className={styles.rulesBody}>
          <p className={styles.speedDesc}>{t('computer_use_notes_desc')}</p>
          <input
            type="text"
            className={styles.input}
            placeholder={t('computer_use_notes_add_placeholder')}
            value={noteTitle}
            disabled={notesBusy}
            onChange={e => setNoteTitle(e.target.value)}
          />
          <textarea
            className={styles.rulesTextarea}
            placeholder={t('computer_use_notes_content_placeholder')}
            value={noteContent}
            disabled={notesBusy}
            onChange={e => setNoteContent(e.target.value)}
          />
          <div className={styles.rulesFooter}>
            <span />
            <StorageButton disabled={notesBusy || !noteTitle.trim() || !noteContent.trim()} onClick={() => void saveNewTaskNote()}>
              {t('computer_use_notes_save')}
            </StorageButton>
          </div>
        </div>
        {!taskNotes.length ? (
          <div className={`${styles.message} ${styles.prefDivider}`}>{t('computer_use_notes_empty')}</div>
        ) : taskNotes.map(note => (
          <div key={note.id} className={styles.ledgerRow} data-task-note={note.id}>
            <div className={styles.ledgerMain}>
              <div className={styles.ledgerTop}>
                <strong>{note.title}</strong>
                <span className={styles.badge}>{note.author}</span>
              </div>
              <div className={styles.ledgerMeta}>{note.content}</div>
            </div>
            <button type="button" className={styles.smallBtn} disabled={notesBusy} onClick={() => void removeTaskNote(note.id)}>
              {t('computer_use_notes_delete')}
            </button>
          </div>
        ))}
      </div>
    </section>

    <details className={styles.advancedDetails} data-screen-companion-advanced="true">
      <summary className={styles.advancedSummary}>
        <div className={styles.speedCopy}>
          <strong>{t('screen_companion_advanced_title')}</strong>
          <p className={styles.speedDesc}>{t('screen_companion_advanced_desc')}</p>
        </div>
        <span className={styles.advancedChevron} aria-hidden="true">▸</span>
      </summary>
      <div className={styles.advancedBody}>
        <section aria-labelledby="screen-companion-routing-title" className={styles.section}>
          <div className={styles.sectionHeader}>
            <h2 id="screen-companion-routing-title">{t('computer_use_routing_title')}</h2>
            <StorageButton
              id="screen-companion-add-fallback"
              disabled={!loaded || error || routingSaving || fallbackQueue.length >= MAX_FALLBACK_QUEUE}
              onClick={() => { setFallbackInput(''); setFallbackError(false); setAddingFallback(true) }}
            >
              {t('computer_use_fallback_queue_add')}
            </StorageButton>
          </div>
          <div className={styles.card}>
            {hasFeatureModelsBridge() && <FastTrackFeatureModelRow />}
            <div className={`${styles.speedRow} ${hasFeatureModelsBridge() ? styles.prefDivider : ''}`}>
              <div className={styles.speedCopy}>
                <h2 id="screen-companion-fallback-queue-title">{t('computer_use_fallback_queue_title')}</h2>
                <p className={styles.speedDesc}>{t('computer_use_fallback_queue_desc')}</p>
              </div>
              <button
                type="button"
                id="screen-companion-fallback-queue-enabled"
                role="switch"
                data-fallback-queue-enabled="true"
                className={styles.switch}
                aria-labelledby="screen-companion-fallback-queue-title"
                aria-checked={fallbackQueueEnabled}
                disabled={!loaded || error || routingSaving}
                onClick={() => void updateRouting({ fallbackQueueEnabled: !fallbackQueueEnabled })}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>
            <div className={styles.queueList}>
              {!loaded ? null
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

        <section aria-labelledby="screen-companion-archive-title" className={styles.section}>
          <h2 id="screen-companion-archive-title">{t('computer_use_archive_title')}</h2>
          <div className={styles.card}>
            <div className={styles.speedRow}>
              <div className={styles.speedCopy}>
                <strong>{t('computer_use_archive_enable')}</strong>
                <p className={styles.speedDesc}>{t('computer_use_archive_desc')}</p>
              </div>
              <button
                type="button"
                id="screen-companion-archive-enabled"
                role="switch"
                className={styles.switch}
                aria-checked={reviewRecordingEnabled}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ reviewRecordingEnabled: !reviewRecordingEnabled })}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>
            <div className={`${styles.speedRow} ${styles.prefDivider}`}>
              <div className={styles.speedCopy}>
                <strong>{t('computer_use_archive_dir')}</strong>
                <p className={styles.speedDesc}>{reviewRecordingDir || 'default'}</p>
              </div>
              <StorageButton disabled={workspaceSaving} onClick={() => void pickArchiveDir()}>
                {t('computer_use_archive_pick_dir')}
              </StorageButton>
            </div>
            <div className={`${styles.speedRow} ${styles.prefDivider}`}>
              <div className={styles.speedCopy}>
                <strong>{t('computer_use_archive_retention')} / {t('computer_use_archive_max_mb')}</strong>
                <p className={styles.speedDesc}>{reviewRecordingRetentionMinutes} min · {reviewRecordingMaxMb} MB</p>
              </div>
              <div className={styles.queueActions}>
                {[30, 60, 240].map(mins => (
                  <button
                    key={mins}
                    type="button"
                    className={styles.speedOption}
                    aria-checked={reviewRecordingRetentionMinutes === mins}
                    disabled={workspaceSaving}
                    onClick={() => void updateWorkspaceOptions({ reviewRecordingRetentionMinutes: mins })}
                  >
                    {mins}m
                  </button>
                ))}
                {[100, 250, 500].map(mb => (
                  <button
                    key={mb}
                    type="button"
                    className={styles.speedOption}
                    aria-checked={reviewRecordingMaxMb === mb}
                    disabled={workspaceSaving}
                    onClick={() => void updateWorkspaceOptions({ reviewRecordingMaxMb: mb })}
                  >
                    {mb}MB
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>

        <section aria-labelledby="screen-companion-diagnostics-title" className={styles.section}>
          <div className={styles.sectionHeader}>
            <h2 id="screen-companion-diagnostics-title">{t('computer_use_diagnostics_title')}</h2>
            <StorageButton id="screen-companion-diagnostics-open" onClick={() => void openDiagnosticsDir()}>
              {t('computer_use_diagnostics_open_dir')}
            </StorageButton>
          </div>
          <div className={styles.card}>
            <div className={styles.speedRow}>
              <div className={styles.speedCopy}>
                <strong>{t('computer_use_diagnostics_hud')}</strong>
                <p className={styles.speedDesc}>{t('computer_use_diagnostics_desc')}</p>
              </div>
              <button
                type="button"
                id="screen-companion-diagnostics-hud"
                role="switch"
                className={styles.switch}
                aria-checked={diagnosticsHudEnabled}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ diagnosticsHudEnabled: !diagnosticsHudEnabled })}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>
            <div className={`${styles.speedRow} ${styles.prefDivider}`}>
              <div className={styles.speedCopy}>
                <strong>{t('computer_use_diagnostics_trace')}</strong>
                {diagnostics && (
                  <p className={styles.speedDesc}>
                    {t('computer_use_diagnostics_summary')
                      .replace('{app}', diagnostics.foregroundApp || '-')
                      .replace('{hitRate}', String(diagnostics.frameGate?.hitRatePct ?? 0))
                      .replace('{yield}', diagnostics.softYieldState || 'idle')}
                  </p>
                )}
              </div>
              <button
                type="button"
                id="screen-companion-drawing-trace"
                role="switch"
                className={styles.switch}
                aria-checked={drawingTraceEnabled}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ drawingTraceEnabled: !drawingTraceEnabled })}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>
      </div>
    </details>

    {addingFallback && <StorageDialog
      title={t('computer_use_fallback_queue_add')}
      description={t('computer_use_fallback_queue_add_desc')}
      returnFocusId="screen-companion-add-fallback"
      onClose={() => setAddingFallback(false)}
      footer={<>
        <StorageButton onClick={() => setAddingFallback(false)}>{t('cancel')}</StorageButton>
        <StorageButton disabled={!fallbackInput.trim() || routingSaving} onClick={() => void submitFallbackAdd()}>
          {t('computer_use_add')}
        </StorageButton>
      </>}
    >
      <form className={styles.addForm} onSubmit={event => { event.preventDefault(); void submitFallbackAdd() }}>
        <input
          data-storage-autofocus
          autoFocus
          autoComplete="off"
          maxLength={256}
          placeholder="source:modelId"
          value={fallbackInput}
          onChange={event => { setFallbackInput(event.target.value); setFallbackError(false) }}
        />
        {fallbackError && <p role="alert">{t('computer_use_fallback_queue_invalid')}</p>}
      </form>
    </StorageDialog>}
  </SettingsPage>
}
