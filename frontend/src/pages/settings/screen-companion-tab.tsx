import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { SettingsPage } from './kv'
import { StorageButton, StorageDialog } from './storage-dialog'
import { FeatureModelNotice, FeatureModelRow, useFeatureModelSettings } from './feature-models'
import { COMPUTER_USE_FAST_FEATURE_MODEL_ROW } from './feature-models-state'
import { formatShortcutBadge } from '../../quick-input-helpers'
import styles from './computer-use.module.css'

const CompanionOnboardingModal = lazy(() => import('../companion-onboarding/CompanionOnboardingModal'))

type PointerSpeed = 'slow' | 'medium' | 'fast'
type CompanionModelSpeed = 'fast' | 'balanced' | 'deliberate'
type CompanionDefaultInput = 'voice' | 'text'
type CompanionVeilStyle = 'glow' | 'subtle' | 'off'
type CompanionCursorStyle = 'companion' | 'system' | 'black' | 'cua' | 'clickEffects'
type CompanionCaptureQuality = 'standard' | 'fast' | 'original'
type CompanionWaveformPreset = 'calm' | 'balanced' | 'reactive' | 'vivid'
const POINTER_SPEEDS: readonly PointerSpeed[] = ['slow', 'medium', 'fast']
const MODEL_SPEEDS: readonly CompanionModelSpeed[] = ['fast', 'balanced', 'deliberate']
const DEFAULT_INPUTS: readonly CompanionDefaultInput[] = ['voice', 'text']
const VEIL_STYLES: readonly CompanionVeilStyle[] = ['glow', 'subtle', 'off']
const CURSOR_STYLES: readonly CompanionCursorStyle[] = ['companion', 'system', 'black', 'cua', 'clickEffects']
const CAPTURE_QUALITIES: readonly CompanionCaptureQuality[] = ['fast', 'standard', 'original']
const WAVEFORM_PRESETS: readonly CompanionWaveformPreset[] = ['calm', 'balanced', 'reactive', 'vivid']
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
  companionVeilStyle: CompanionVeilStyle
  companionCursorStyle: CompanionCursorStyle
  softYieldPointerMs: number
  softYieldKeyboardMs: number
  softYieldClickMs: number
  companionCaptureQuality: CompanionCaptureQuality
  companionCaptureFps: number
  companionWaveformPreset: CompanionWaveformPreset
  companionBlossomBrightenMs: number
  companionBlossomDimMs: number
  companionWaveformFallSpeed: number
  companionVoiceSpeed: number
  companionNotesAlwaysOnTop: boolean
  companionOnboardingCompleted: boolean
  companionAllowModelSeeUi: boolean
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
    detectedLaunchers?: string[]
    reasonEn: string
    reasonZh: string
    suggestions: string[]
  }
}

interface HourlyInputStatRow {
  bucketHour: string
  clicks: number
  keystrokes: number
  batches: number
  screenshots: number
  yields: number
  updatedAtMs: number
}

interface DiagnosticsSnapshotRow {
  foregroundApp?: string
  secureInputActive?: boolean
  frameGate?: { totalFrames: number; skippedFrames: number; hitRatePct: number }
  softYieldState?: string
  virtualInputRoutingActive?: boolean
  hourlyInputStats?: HourlyInputStatRow[]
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
    companionVeilStyle: value.companionVeilStyle === 'subtle' || value.companionVeilStyle === 'off' ? value.companionVeilStyle : 'glow',
    companionCursorStyle:
      value.companionCursorStyle === 'system' || value.companionCursorStyle === 'black' || value.companionCursorStyle === 'cua' || value.companionCursorStyle === 'clickEffects'
        ? value.companionCursorStyle
        : 'companion',
    softYieldPointerMs: typeof value.softYieldPointerMs === 'number' ? Math.round(value.softYieldPointerMs) : 1200,
    softYieldKeyboardMs: typeof value.softYieldKeyboardMs === 'number' ? Math.round(value.softYieldKeyboardMs) : 2500,
    softYieldClickMs: typeof value.softYieldClickMs === 'number' ? Math.round(value.softYieldClickMs) : 1500,
    companionCaptureQuality: value.companionCaptureQuality === 'fast' || value.companionCaptureQuality === 'original' ? value.companionCaptureQuality : 'standard',
    companionCaptureFps: typeof value.companionCaptureFps === 'number' ? Math.max(1, Math.min(30, Math.round(value.companionCaptureFps))) : 5,
    companionWaveformPreset:
      value.companionWaveformPreset === 'calm' || value.companionWaveformPreset === 'reactive' || value.companionWaveformPreset === 'vivid'
        ? value.companionWaveformPreset
        : 'balanced',
    companionBlossomBrightenMs: typeof value.companionBlossomBrightenMs === 'number' ? Math.round(value.companionBlossomBrightenMs) : 220,
    companionBlossomDimMs: typeof value.companionBlossomDimMs === 'number' ? Math.round(value.companionBlossomDimMs) : 480,
    companionWaveformFallSpeed: typeof value.companionWaveformFallSpeed === 'number' ? Math.round(value.companionWaveformFallSpeed * 100) / 100 : 0.32,
    companionVoiceSpeed: typeof value.companionVoiceSpeed === 'number' ? Math.round(value.companionVoiceSpeed * 100) / 100 : 1.0,
    companionNotesAlwaysOnTop: value.companionNotesAlwaysOnTop !== false,
    companionOnboardingCompleted: value.companionOnboardingCompleted === true,
    companionAllowModelSeeUi: value.companionAllowModelSeeUi === true,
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
  const [companionVeilStyle, setCompanionVeilStyle] = useState<CompanionVeilStyle>('glow')
  const [companionCursorStyle, setCompanionCursorStyle] = useState<CompanionCursorStyle>('companion')
  const [softYieldPointerMs, setSoftYieldPointerMs] = useState(1200)
  const [softYieldKeyboardMs, setSoftYieldKeyboardMs] = useState(2500)
  const [softYieldClickMs, setSoftYieldClickMs] = useState(1500)
  const [companionCaptureQuality, setCompanionCaptureQuality] = useState<CompanionCaptureQuality>('standard')
  const [companionCaptureFps, setCompanionCaptureFps] = useState(5)
  const [companionWaveformPreset, setCompanionWaveformPreset] = useState<CompanionWaveformPreset>('balanced')
  const [companionBlossomBrightenMs, setCompanionBlossomBrightenMs] = useState(220)
  const [companionBlossomDimMs, setCompanionBlossomDimMs] = useState(480)
  const [companionWaveformFallSpeed, setCompanionWaveformFallSpeed] = useState(0.32)
  const [companionVoiceSpeed, setCompanionVoiceSpeed] = useState(1.0)
  const [companionNotesAlwaysOnTop, setCompanionNotesAlwaysOnTop] = useState(true)
  const [companionOnboardingCompleted, setCompanionOnboardingCompleted] = useState(false)
  const [companionAllowModelSeeUi, setCompanionAllowModelSeeUi] = useState(false)
  const [onboardingOpen, setOnboardingOpen] = useState(() => {
    if (typeof window !== 'undefined' && (window as any).__klausPendingCompanionOnboarding) {
      delete (window as any).__klausPendingCompanionOnboarding
      return true
    }
    return false
  })
  useEffect(() => {
    const onOpenOnboarding = () => {
      if (typeof window !== 'undefined') delete (window as any).__klausPendingCompanionOnboarding
      setOnboardingOpen(true)
    }
    window.addEventListener('klaus:open-companion-onboarding', onOpenOnboarding)
    return () => window.removeEventListener('klaus:open-companion-onboarding', onOpenOnboarding)
  }, [])
  const [customRules, setCustomRules] = useState('')
  const [savedCustomRules, setSavedCustomRules] = useState('')
  const [rulesSaving, setRulesSaving] = useState(false)
  const [taskNotes, setTaskNotes] = useState<TaskNoteRow[]>([])
  const [noteTitle, setNoteTitle] = useState('')
  const [noteContent, setNoteContent] = useState('')
  const [notesBusy, setNotesBusy] = useState(false)
  const [shortcutStates, setShortcutStates] = useState<ShortcutConflictRow[]>([])
  const [borrowedSources, setBorrowedSources] = useState<string[]>([])
  const [borrowBusy, setBorrowBusy] = useState(false)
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
    setCompanionVeilStyle(next.companionVeilStyle)
    setCompanionCursorStyle(next.companionCursorStyle)
    setSoftYieldPointerMs(next.softYieldPointerMs)
    setSoftYieldKeyboardMs(next.softYieldKeyboardMs)
    setSoftYieldClickMs(next.softYieldClickMs)
    setCompanionCaptureQuality(next.companionCaptureQuality)
    setCompanionCaptureFps(next.companionCaptureFps)
    setCompanionWaveformPreset(next.companionWaveformPreset)
    setCompanionBlossomBrightenMs(next.companionBlossomBrightenMs)
    setCompanionBlossomDimMs(next.companionBlossomDimMs)
    setCompanionWaveformFallSpeed(next.companionWaveformFallSpeed)
    setCompanionVoiceSpeed(next.companionVoiceSpeed)
    setCompanionNotesAlwaysOnTop(next.companionNotesAlwaysOnTop)
    setCompanionOnboardingCompleted(next.companionOnboardingCompleted)
    setCompanionAllowModelSeeUi(next.companionAllowModelSeeUi)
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
        if (alive.current && Array.isArray(res?.borrowed)) {
          setBorrowedSources(
            (res.borrowed as unknown[])
              .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
              .map(item => item.toLowerCase()),
          )
        }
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

  const isZh = t('screen_companion_title') === '屏幕协作'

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
              onClick={() => {
                const nextEnabled = !companionEnabled
                void updateWorkspaceOptions({ companionEnabled: nextEnabled })
                if (nextEnabled && !companionOnboardingCompleted) {
                  setOnboardingOpen(true)
                }
              }}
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
        {activeConflicts.map(row => {
          const candidates = [
            (row.conflict?.source ?? '').toLowerCase(),
            ...((row.conflict?.detectedLaunchers ?? []).map(item => String(item).toLowerCase())),
          ]
          const borrowableSources = [...new Set(
            candidates.filter((src): src is 'raycast' | 'alfred' | 'spotlight' | 'claude' =>
              src === 'raycast' || src === 'alfred' || src === 'spotlight' || src === 'claude',
            ),
          )]
          return (
            <div key={row.slot} className={`${styles.speedRow} ${styles.prefDivider}`} data-shortcut-conflict={row.slot}>
              <div className={styles.speedCopy}>
                <strong>{row.slot}: {row.effective ? formatShortcutBadge(row.effective, isMac) : '—'}</strong>
                <p className={styles.speedDesc}>{isZh ? (row.conflict?.reasonZh || row.conflict?.reasonEn) : (row.conflict?.reasonEn || row.conflict?.reasonZh)}</p>
              </div>
              <div className={styles.queueActions}>
                {isMac && borrowableSources.map(borrowableSource => {
                  const isBorrowed = borrowedSources.includes(borrowableSource)
                  return (
                    <StorageButton
                      key={borrowableSource}
                      data-borrow-source={borrowableSource}
                      disabled={borrowBusy}
                      onClick={async () => {
                        const client = api()
                        if (!client) return
                        setBorrowBusy(true)
                        try {
                          if (isBorrowed) {
                            const res = await client.restoreShortcut?.(borrowableSource)
                            if (res?.ok) {
                              setBorrowedSources(prev => prev.filter(s => s !== borrowableSource))
                              showToast(isZh ? `已归还 ${borrowableSource} 热键` : `Restored ${borrowableSource} shortcut`)
                            }
                          } else {
                            const res = await client.borrowShortcut?.(borrowableSource)
                            if (res?.ok) {
                              setBorrowedSources(prev => [...new Set([...prev, borrowableSource])])
                              showToast(isZh ? `已临时借用 ${borrowableSource} 冲突热键，退出时自动归还` : `Temporarily borrowed ${borrowableSource} shortcut (auto-restored on exit)`)
                            }
                          }
                          await loadWorkspaceExtras()
                        } finally {
                          setBorrowBusy(false)
                        }
                      }}
                    >
                      {isBorrowed
                        ? (isZh ? `归还 ${borrowableSource} 热键` : `Restore ${borrowableSource}`)
                        : (isZh ? `临时借用 ${borrowableSource} 热键` : `Borrow from ${borrowableSource}`)}
                    </StorageButton>
                  )
                })}
                {(row.conflict?.suggestions ?? []).slice(0, 2).map(candidate => (
                  <StorageButton key={candidate} onClick={() => void applySafeShortcut(row.slot, candidate)}>
                    {t('computer_use_shortcut_conflict_apply').replace('{shortcut}', formatShortcutBadge(candidate, isMac))}
                  </StorageButton>
                ))}
              </div>
            </div>
          )
        })}
        {isMac && borrowedSources.length > 0 && activeConflicts.length === 0 && (
          <div className={`${styles.speedRow} ${styles.prefDivider}`} data-borrowed-shortcuts="true">
            <div className={styles.speedCopy}>
              <strong>{isZh ? `已临时借用热键：${borrowedSources.join('、')}` : `Borrowed shortcuts: ${borrowedSources.join(', ')}`}</strong>
              <p className={styles.speedDesc}>{isZh ? '退出 Klaus 时会自动归还，也可随时立即归还。' : 'Automatically restored on exit, or restore immediately.'}</p>
            </div>
            <StorageButton
              disabled={borrowBusy}
              onClick={async () => {
                const client = api()
                if (!client) return
                setBorrowBusy(true)
                try {
                  const res = await client.restoreShortcut?.()
                  if (res?.ok) {
                    setBorrowedSources([])
                    showToast(isZh ? '已归还全部借用热键' : 'Restored all borrowed shortcuts')
                    await loadWorkspaceExtras()
                  }
                } finally {
                  setBorrowBusy(false)
                }
              }}
            >
              {isZh ? '归还全部热键' : 'Restore All'}
            </StorageButton>
          </div>
        )}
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

    <section aria-labelledby="screen-companion-visual-surface-title" className={styles.section}>
      <div className={styles.sectionHeader}>
        <h2 id="screen-companion-visual-surface-title">{isZh ? '蒙版浮层、AI 光标与让权静默期' : 'Ambient Veil, AI Cursor & Yield Timing'}</h2>
        <div className={styles.queueActions}>
          <StorageButton id="screen-companion-launch-onboarding" onClick={() => setOnboardingOpen(true)}>
            {companionOnboardingCompleted
              ? (isZh ? '复练 4 步交互教程' : 'Replay 4-Step Practice')
              : (isZh ? '开始 4 步交互练习' : 'Launch 4-Step Practice')}
          </StorageButton>
          <StorageButton
            id="screen-companion-reset-onboarding"
            disabled={workspaceSaving}
            onClick={() => {
              void updateWorkspaceOptions({ companionOnboardingCompleted: false })
              setOnboardingOpen(true)
            }}
          >
            {isZh ? '重置新手练习' : 'Reset Onboarding'}
          </StorageButton>
          <StorageButton
            id="screen-companion-reset-tcc"
            disabled={workspaceSaving}
            onClick={async () => {
              await (window as any).klaus?.settings?.computerUse?.resetOnboardingAndTcc?.()
              setCompanionOnboardingCompleted(false)
              setOnboardingOpen(true)
            }}
          >
            {isZh ? '重置引导与系统权限' : 'Reset Onboarding & TCC'}
          </StorageButton>
        </div>
      </div>
      <div className={styles.card}>
        <div className={styles.speedRow}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '屏幕边缘环境光蒙版' : 'Ambient Screen Veil'}</strong>
            <p className={styles.speedDesc}>{isZh ? '聆听、控屏与暂停时以低干扰边缘光晕提示当前状态（完全鼠标穿透且不入截屏）。' : 'Click-through perimeter glow indicating listening, controlling, or paused state (excluded from screenshots).'}</p>
          </div>
          <div className={styles.queueActions}>
            {VEIL_STYLES.map(styleOpt => (
              <button
                key={styleOpt}
                type="button"
                className={styles.speedOption}
                aria-checked={companionVeilStyle === styleOpt}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ companionVeilStyle: styleOpt })}
              >
                {styleOpt === 'glow' ? (isZh ? '光晕' : 'Glow') : styleOpt === 'subtle' ? (isZh ? '轻柔' : 'Subtle') : (isZh ? '关闭' : 'Off')}
              </button>
            ))}
          </div>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '独立 AI 光标样式' : 'AI Cursor Style'}</strong>
            <p className={styles.speedDesc}>{isZh ? '执行点击与拖拽时独立呈现 AI 指示光标，不抢占物理鼠标。' : 'Visual cursor rendered during clicks and drags without stealing the physical mouse.'}</p>
          </div>
          <div className={styles.queueActions}>
            {CURSOR_STYLES.map(cursorOpt => (
              <button
                key={cursorOpt}
                type="button"
                className={styles.speedOption}
                aria-checked={companionCursorStyle === cursorOpt}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ companionCursorStyle: cursorOpt })}
              >
                {cursorOpt === 'companion' ? (isZh ? '液态星标' : 'Companion')
                  : cursorOpt === 'system' ? (isZh ? '系统箭' : 'System')
                    : cursorOpt === 'black' ? (isZh ? '深墨' : 'Black')
                      : cursorOpt === 'cua' ? (isZh ? '准星' : 'Reticle')
                        : (isZh ? '仅波纹' : 'Ripples')}
              </button>
            ))}
          </div>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '用户操作让权静默期（3 档独立调节）' : 'Soft-Yield Quiet Periods (3 Independent Timers)'}</strong>
            <p className={styles.speedDesc}>
              {isZh
                ? `移鼠标 ${(softYieldPointerMs / 1000).toFixed(1)} 秒 · 键盘输入 ${(softYieldKeyboardMs / 1000).toFixed(1)} 秒 · 点击 ${(softYieldClickMs / 1000).toFixed(1)} 秒`
                : `Pointer ${(softYieldPointerMs / 1000).toFixed(1)}s · Keyboard ${(softYieldKeyboardMs / 1000).toFixed(1)}s · Click ${(softYieldClickMs / 1000).toFixed(1)}s`}
            </p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 210 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span style={{ width: 52 }}>{isZh ? '鼠标' : 'Pointer'}</span>
              <input
                type="range"
                min={300}
                max={3000}
                step={100}
                value={softYieldPointerMs}
                disabled={workspaceSaving}
                onChange={e => setSoftYieldPointerMs(Number(e.target.value))}
                onMouseUp={e => void updateWorkspaceOptions({ softYieldPointerMs: Number((e.target as HTMLInputElement).value) })}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span style={{ width: 52 }}>{isZh ? '键盘' : 'Keys'}</span>
              <input
                type="range"
                min={500}
                max={5000}
                step={100}
                value={softYieldKeyboardMs}
                disabled={workspaceSaving}
                onChange={e => setSoftYieldKeyboardMs(Number(e.target.value))}
                onMouseUp={e => void updateWorkspaceOptions({ softYieldKeyboardMs: Number((e.target as HTMLInputElement).value) })}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span style={{ width: 52 }}>{isZh ? '点击' : 'Click'}</span>
              <input
                type="range"
                min={400}
                max={3000}
                step={100}
                value={softYieldClickMs}
                disabled={workspaceSaving}
                onChange={e => setSoftYieldClickMs(Number(e.target.value))}
                onMouseUp={e => void updateWorkspaceOptions({ softYieldClickMs: Number((e.target as HTMLInputElement).value) })}
              />
            </label>
          </div>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '12 维波形灵敏度与语音语速' : '12-Band Waveform & Voice Speed'}</strong>
            <p className={styles.speedDesc}>
              {isZh
                ? `当前语速 ${companionVoiceSpeed.toFixed(2)}× · 画面质量 ${companionCaptureQuality === 'fast' ? '疾速' : companionCaptureQuality === 'original' ? '高清' : '标准'}`
                : `Voice ${companionVoiceSpeed.toFixed(2)}× · Capture ${companionCaptureQuality}`}
            </p>
          </div>
          <div className={styles.queueActions}>
            {WAVEFORM_PRESETS.map(preset => (
              <button
                key={preset}
                type="button"
                className={styles.speedOption}
                aria-checked={companionWaveformPreset === preset}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ companionWaveformPreset: preset })}
              >
                {preset === 'calm' ? (isZh ? '舒缓' : 'Calm')
                  : preset === 'balanced' ? (isZh ? '均衡' : 'Balanced')
                    : preset === 'reactive' ? (isZh ? '灵敏' : 'Reactive')
                      : (isZh ? '鲜活' : 'Vivid')}
              </button>
            ))}
            {CAPTURE_QUALITIES.map(q => (
              <button
                key={q}
                type="button"
                className={styles.speedOption}
                aria-checked={companionCaptureQuality === q}
                disabled={workspaceSaving}
                onClick={() => void updateWorkspaceOptions({ companionCaptureQuality: q })}
              >
                {q === 'fast' ? (isZh ? '疾速' : 'Fast') : q === 'original' ? (isZh ? '高清' : 'HD') : (isZh ? '标准' : 'Std')}
              </button>
            ))}
          </div>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '语音播报语速' : 'Spoken Voice Speed'}</strong>
            <p className={styles.speedDesc}>{companionVoiceSpeed.toFixed(2)}×</p>
          </div>
          <input
            type="range"
            min={0.8}
            max={1.4}
            step={0.05}
            value={companionVoiceSpeed}
            disabled={workspaceSaving}
            onChange={e => setCompanionVoiceSpeed(Number(e.target.value))}
            onMouseUp={e => void updateWorkspaceOptions({ companionVoiceSpeed: Number((e.target as HTMLInputElement).value) })}
          />
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '独立笔记窗始终置顶' : 'Keep Companion Notes Always on Top'}</strong>
            <p className={styles.speedDesc}>{isZh ? '独立任务笔记与规则浮窗停留在其他应用之上。' : 'Float the standalone task notes window above other apps.'}</p>
          </div>
          <button
            type="button"
            role="switch"
            className={styles.switch}
            aria-checked={companionNotesAlwaysOnTop}
            disabled={workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ companionNotesAlwaysOnTop: !companionNotesAlwaysOnTop })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '采集帧率与光晕动效时序' : 'Capture Frame Rate & Blossom Timing'}</strong>
            <p className={styles.speedDesc}>
              {isZh
                ? `帧率 ${companionCaptureFps} 帧/秒 · 点亮 ${companionBlossomBrightenMs} 毫秒 · 衰减 ${companionBlossomDimMs} 毫秒 · 回落 ${companionWaveformFallSpeed.toFixed(2)}`
                : `${companionCaptureFps} fps · Brighten ${companionBlossomBrightenMs}ms · Dim ${companionBlossomDimMs}ms · Fall ${companionWaveformFallSpeed.toFixed(2)}`}
            </p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 220 }}>
            <div className={styles.queueActions}>
              {([2, 5, 10, 15] as const).map(fpsOpt => (
                <button
                  key={fpsOpt}
                  type="button"
                  className={styles.speedOption}
                  aria-checked={companionCaptureFps === fpsOpt}
                  disabled={workspaceSaving}
                  onClick={() => void updateWorkspaceOptions({ companionCaptureFps: fpsOpt })}
                >
                  {isZh ? `${fpsOpt} 帧/秒` : `${fpsOpt} fps`}
                </button>
              ))}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span style={{ width: 62 }}>{isZh ? '点亮速度' : 'Brighten'}</span>
              <input
                type="range"
                min={80}
                max={800}
                step={20}
                value={companionBlossomBrightenMs}
                disabled={workspaceSaving}
                onChange={e => setCompanionBlossomBrightenMs(Number(e.target.value))}
                onMouseUp={e => void updateWorkspaceOptions({ companionBlossomBrightenMs: Number((e.target as HTMLInputElement).value) })}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span style={{ width: 62 }}>{isZh ? '衰减时长' : 'Dim'}</span>
              <input
                type="range"
                min={120}
                max={1400}
                step={40}
                value={companionBlossomDimMs}
                disabled={workspaceSaving}
                onChange={e => setCompanionBlossomDimMs(Number(e.target.value))}
                onMouseUp={e => void updateWorkspaceOptions({ companionBlossomDimMs: Number((e.target as HTMLInputElement).value) })}
              />
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <span style={{ width: 62 }}>{isZh ? '波形回落' : 'Fall'}</span>
              <input
                type="range"
                min={0.3}
                max={0.95}
                step={0.05}
                value={companionWaveformFallSpeed}
                disabled={workspaceSaving}
                onChange={e => setCompanionWaveformFallSpeed(Number(e.target.value))}
                onMouseUp={e => void updateWorkspaceOptions({ companionWaveformFallSpeed: Number((e.target as HTMLInputElement).value) })}
              />
            </label>
          </div>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`} data-companion-hourly-stats="true">
          <div className={styles.speedCopy}>
            <strong>{isZh ? '按小时本地输入统计（点击 / 键盘 / 批执行 / 让权）' : 'Hourly Local Input Statistics (Clicks / Keys / Batches / Yields)'}</strong>
            <p className={styles.speedDesc}>
              {(() => {
                const rows = diagnostics?.hourlyInputStats ?? []
                const totalClicks = rows.reduce((s, r) => s + r.clicks, 0)
                const totalKeys = rows.reduce((s, r) => s + r.keystrokes, 0)
                const totalBatches = rows.reduce((s, r) => s + r.batches, 0)
                const totalYields = rows.reduce((s, r) => s + r.yields, 0)
                return isZh
                  ? `最近 ${rows.length} 小时桶 · 点击 ${totalClicks} · 键入 ${totalKeys} · 批执行 ${totalBatches} · 让权 ${totalYields}`
                  : `${rows.length} hour buckets · Clicks ${totalClicks} · Keys ${totalKeys} · Batches ${totalBatches} · Yields ${totalYields}`
              })()}
            </p>
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 34, marginTop: 6 }}>
              {(diagnostics?.hourlyInputStats?.length
                ? diagnostics.hourlyInputStats.slice(0, 12).reverse()
                : [{ bucketHour: 'now', clicks: 0, keystrokes: 0, batches: 0, screenshots: 0, yields: 0, updatedAtMs: 0 }]
              ).map(bucket => {
                const total = bucket.clicks + bucket.keystrokes + bucket.batches + bucket.screenshots
                const maxTotal = Math.max(1, ...(diagnostics?.hourlyInputStats ?? []).map(b => b.clicks + b.keystrokes + b.batches + b.screenshots))
                const pct = Math.max(14, Math.round((total / maxTotal) * 100))
                return (
                  <div
                    key={bucket.bucketHour}
                    style={{
                      width: 14,
                      height: `${pct}%`,
                      borderRadius: '4px 4px 2px 2px',
                      background: bucket.batches > 0 ? 'rgba(14, 165, 233, 0.78)' : 'rgba(16, 185, 129, 0.72)',
                    }}
                  />
                )
              })}
            </div>
          </div>
          <div className={styles.queueActions}>
            <StorageButton
              id="screen-companion-clear-hourly-stats"
              disabled={workspaceSaving}
              onClick={async () => {
                await (window as any).klaus?.settings?.computerUse?.clearHourlyStats?.()
                const fresh = await (window as any).klaus?.settings?.computerUse?.diagnosticsGet?.()
                if (fresh && alive.current) setDiagnostics(fresh)
              }}
            >
              {isZh ? '清空统计' : 'Clear Stats'}
            </StorageButton>
          </div>
        </div>

        <div className={`${styles.speedRow} ${styles.prefDivider}`}>
          <div className={styles.speedCopy}>
            <strong>{isZh ? '允许模型看到屏幕协作浮层（调试用）' : 'Allow Model to See Companion UI (Debug)'}</strong>
            <p className={styles.speedDesc}>{isZh ? '默认关闭以防自截屏回声；仅排查界面问题时开启。' : 'Off by default to prevent self-capture loops; enable only for diagnostics.'}</p>
          </div>
          <button
            type="button"
            role="switch"
            className={styles.switch}
            aria-checked={companionAllowModelSeeUi}
            disabled={workspaceSaving}
            onClick={() => void updateWorkspaceOptions({ companionAllowModelSeeUi: !companionAllowModelSeeUi })}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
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
                <p className={styles.speedDesc}>{reviewRecordingDir || (isZh ? '默认目录' : 'Default folder')}</p>
              </div>
              <StorageButton disabled={workspaceSaving} onClick={() => void pickArchiveDir()}>
                {t('computer_use_archive_pick_dir')}
              </StorageButton>
            </div>
            <div className={`${styles.speedRow} ${styles.prefDivider}`}>
              <div className={styles.speedCopy}>
                <strong>{t('computer_use_archive_retention')} / {t('computer_use_archive_max_mb')}</strong>
                <p className={styles.speedDesc}>
                  {isZh
                    ? `${reviewRecordingRetentionMinutes} 分钟 · ${reviewRecordingMaxMb} MB`
                    : `${reviewRecordingRetentionMinutes} min · ${reviewRecordingMaxMb} MB`}
                </p>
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
                    {isZh ? `${mins} 分钟` : `${mins}m`}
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

    {onboardingOpen && (
      <Suspense fallback={null}>
        <CompanionOnboardingModal
          open={onboardingOpen}
          isZh={isZh}
          completedPreviously={companionOnboardingCompleted}
          onClose={() => setOnboardingOpen(false)}
          onComplete={() => void updateWorkspaceOptions({ companionOnboardingCompleted: true })}
        />
      </Suspense>
    )}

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
