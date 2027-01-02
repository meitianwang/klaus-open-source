import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useT } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { DropdownSelect } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { SettingsPage } from './kv'
import { StorageButton, StorageDialog } from './storage-dialog'
import { FeatureModelNotice, FeatureModelRow, useFeatureModelSettings } from './feature-models'
import { COMPUTER_USE_FAST_FEATURE_MODEL_ROW } from './feature-models-state'
import { formatShortcutBadge } from '../../quick-input-helpers'
import styles from './screen-companion.module.css'

const CompanionOnboardingModal = lazy(() => import('../companion-onboarding/CompanionOnboardingModal'))

type PointerSpeed = 'slow' | 'medium' | 'fast'
type CompanionModelSpeed = 'fast' | 'balanced' | 'deliberate'
type CompanionDefaultInput = 'voice' | 'text'
type CompanionCursorStyle = 'companion' | 'system' | 'black' | 'cua' | 'clickEffects'
type CompanionCaptureQuality = 'standard' | 'fast' | 'original'
type CompanionWaveformPreset = 'calm' | 'balanced' | 'reactive' | 'vivid'

const POINTER_SPEEDS: readonly PointerSpeed[] = ['slow', 'medium', 'fast']
const MODEL_SPEEDS: readonly CompanionModelSpeed[] = ['fast', 'balanced', 'deliberate']
const CURSOR_STYLES: readonly CompanionCursorStyle[] = ['companion', 'system', 'black', 'cua', 'clickEffects']
const CAPTURE_QUALITIES: readonly CompanionCaptureQuality[] = ['fast', 'standard', 'original']
const CAPTURE_FPS_OPTIONS = [10, 15, 30, 60] as const
const WAVEFORM_PRESETS: readonly CompanionWaveformPreset[] = ['calm', 'balanced', 'reactive', 'vivid']
const RETENTION_MINUTES_OPTIONS = [30, 60, 240] as const
const ARCHIVE_MB_OPTIONS = [100, 250, 500] as const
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
  companionCursorStyle: CompanionCursorStyle
  softYieldPointerMs: number
  softYieldKeyboardMs: number
  softYieldClickMs: number
  companionCaptureQuality: CompanionCaptureQuality
  companionCaptureFps: number
  companionWaveformPreset: CompanionWaveformPreset
  companionHaloBrightenMs: number
  companionHaloDimMs: number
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

type ShortcutSlot = 'main' | 'quickInput' | 'screenCompanion' | 'screenCompanionStop'

interface ShortcutConflictRow {
  slot: ShortcutSlot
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

function formatShortcutSlotLabel(slot: ShortcutSlot, t: (key: string) => string): string {
  if (slot === 'screenCompanion') return t('screen_companion_shortcut_slot_summon')
  if (slot === 'screenCompanionStop') return t('screen_companion_shortcut_slot_stop')
  if (slot === 'quickInput') return t('screen_companion_shortcut_slot_quick_input')
  return t('screen_companion_shortcut_slot_main')
}

function formatLauncherLabel(source: string): string {
  const lower = source.toLowerCase()
  if (lower === 'raycast') return 'Raycast'
  if (lower === 'alfred') return 'Alfred'
  if (lower === 'spotlight') return 'Spotlight'
  if (lower === 'claude') return 'Claude'
  return source
}

function cursorStyleKey(style: CompanionCursorStyle): string {
  if (style === 'system') return 'screen_companion_cursor_system'
  if (style === 'black') return 'screen_companion_cursor_black'
  if (style === 'cua') return 'screen_companion_cursor_cua'
  if (style === 'clickEffects') return 'screen_companion_cursor_ripples'
  return 'screen_companion_cursor_companion'
}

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
    companionCursorStyle:
      value.companionCursorStyle === 'system' || value.companionCursorStyle === 'black' || value.companionCursorStyle === 'cua' || value.companionCursorStyle === 'clickEffects'
        ? value.companionCursorStyle
        : 'companion',
    softYieldPointerMs: typeof value.softYieldPointerMs === 'number' ? Math.max(0, Math.round(value.softYieldPointerMs)) : 0,
    softYieldKeyboardMs: typeof value.softYieldKeyboardMs === 'number' ? Math.max(0, Math.round(value.softYieldKeyboardMs)) : 0,
    softYieldClickMs: typeof value.softYieldClickMs === 'number' ? Math.max(0, Math.round(value.softYieldClickMs)) : 0,
    companionCaptureQuality: value.companionCaptureQuality === 'fast' || value.companionCaptureQuality === 'original' ? value.companionCaptureQuality : 'standard',
    companionCaptureFps: typeof value.companionCaptureFps === 'number' ? Math.max(1, Math.min(60, Math.round(value.companionCaptureFps))) : 30,
    companionWaveformPreset:
      value.companionWaveformPreset === 'calm' || value.companionWaveformPreset === 'reactive' || value.companionWaveformPreset === 'vivid'
        ? value.companionWaveformPreset
        : 'balanced',
    companionHaloBrightenMs: typeof value.companionHaloBrightenMs === 'number' ? Math.round(value.companionHaloBrightenMs) : 220,
    companionHaloDimMs: typeof value.companionHaloDimMs === 'number' ? Math.round(value.companionHaloDimMs) : 480,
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

interface SettingsSliderProps {
  id: string
  value: number
  min: number
  max: number
  step: number
  disabled?: boolean
  label?: string
  ariaLabel: string
  formatValue: (val: number) => string
  onChange: (val: number) => void
  onCommit: (val: number) => void
}

function snapSliderValue(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, raw))
  const steps = Math.round((clamped - min) / step)
  const snapped = min + steps * step
  return Math.min(max, Math.max(min, Math.round(snapped * 1000) / 1000))
}

function SettingsSlider({
  id,
  value,
  min,
  max,
  step,
  disabled = false,
  label,
  ariaLabel,
  formatValue,
  onChange,
  onCommit,
}: SettingsSliderProps) {
  const controlRef = useRef<HTMLDivElement>(null)
  const pct = max > min ? Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100)) : 0

  const valueFromClientX = (clientX: number): number => {
    const rect = controlRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return value
    const ratio = (clientX - rect.left) / rect.width
    return snapSliderValue(min + ratio * (max - min), min, max, step)
  }

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return
    event.preventDefault()
    controlRef.current?.focus()
    const initial = valueFromClientX(event.clientX)
    let latest = initial
    onChange(initial)
    const onMove = (moveEvent: MouseEvent) => {
      latest = valueFromClientX(moveEvent.clientX)
      onChange(latest)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      onCommit(latest)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    let next: number | null = null
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      next = snapSliderValue(value - step, min, max, step)
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      next = snapSliderValue(value + step, min, max, step)
    } else if (event.key === 'Home') {
      next = min
    } else if (event.key === 'End') {
      next = max
    }
    if (next !== null) {
      event.preventDefault()
      onChange(next)
      onCommit(next)
    }
  }

  return (
    <div className={styles.sliderRow}>
      {label && <span className={styles.sliderLabel}>{label}</span>}
      <div
        id={id}
        ref={controlRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        className={styles.sliderControl}
        aria-label={ariaLabel}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={formatValue(value)}
        aria-disabled={disabled ? 'true' : 'false'}
        onMouseDown={handleMouseDown}
        onKeyDown={handleKeyDown}
      >
        <div className={styles.sliderTrack}>
          <div className={styles.sliderFill} style={{ width: `${pct}%` }} />
        </div>
        <span className={styles.sliderThumb} style={{ left: `${pct}%` }} aria-hidden="true" />
      </div>
      <span className={styles.sliderValue}>{formatValue(value)}</span>
    </div>
  )
}

function FastTrackFeatureModelRow() {
  const t = useT()
  const model = useFeatureModelSettings()
  return (
    <div className={styles.featureModelWrap}>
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
  const [companionCursorStyle, setCompanionCursorStyle] = useState<CompanionCursorStyle>('companion')
  const [softYieldPointerMs, setSoftYieldPointerMs] = useState(0)
  const [softYieldKeyboardMs, setSoftYieldKeyboardMs] = useState(0)
  const [softYieldClickMs, setSoftYieldClickMs] = useState(0)
  const [companionCaptureQuality, setCompanionCaptureQuality] = useState<CompanionCaptureQuality>('standard')
  const [companionCaptureFps, setCompanionCaptureFps] = useState(30)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [showDeveloperSettings, setShowDeveloperSettings] = useState(false)
  const [companionWaveformPreset, setCompanionWaveformPreset] = useState<CompanionWaveformPreset>('balanced')
  const [companionHaloBrightenMs, setCompanionHaloBrightenMs] = useState(220)
  const [companionHaloDimMs, setCompanionHaloDimMs] = useState(480)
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

  const alive = useRef(true)
  const revision = useRef(0)
  const pendingSavesRef = useRef(0)
  const inFlightWorkspaceKeysRef = useRef(new Set<string>())
  const customRulesDirtyRef = useRef(false)
  customRulesDirtyRef.current = customRules !== savedCustomRules
  const settingsSnapshotRef = useRef<CompanionSettings>({
    companionEnabled: true,
    managedDisabled: false,
    pointerSpeed: 'fast',
    keepActiveOnHide: true,
    companionModelSpeed: 'fast',
    companionDefaultInput: 'voice',
    companionAutoVoice: true,
    companionSoundCue: true,
    companionTtsSummary: false,
    companionFocusLock: true,
    companionCursorStyle: 'companion',
    softYieldPointerMs: 0,
    softYieldKeyboardMs: 0,
    softYieldClickMs: 0,
    companionCaptureQuality: 'standard',
    companionCaptureFps: 30,
    companionWaveformPreset: 'balanced',
    companionHaloBrightenMs: 220,
    companionHaloDimMs: 480,
    companionWaveformFallSpeed: 0.32,
    companionVoiceSpeed: 1.0,
    companionNotesAlwaysOnTop: true,
    companionOnboardingCompleted: false,
    companionAllowModelSeeUi: false,
    customRules: '',
    customRulesBytes: 0,
    fallbackQueueEnabled: false,
    fallbackQueue: [],
    reviewRecordingEnabled: false,
    reviewRecordingDir: '',
    reviewRecordingRetentionMinutes: 60,
    reviewRecordingMaxMb: 250,
    diagnosticsHudEnabled: false,
    drawingTraceEnabled: false,
  })

  const applyWorkspacePatch = useCallback((patch: Partial<CompanionSettings>) => {
    settingsSnapshotRef.current = { ...settingsSnapshotRef.current, ...patch }
    if (patch.companionEnabled !== undefined) setCompanionEnabled(patch.companionEnabled)
    if (patch.managedDisabled !== undefined) setManagedDisabled(patch.managedDisabled)
    if (patch.pointerSpeed !== undefined) setPointerSpeed(patch.pointerSpeed)
    if (patch.keepActiveOnHide !== undefined) setKeepActiveOnHide(patch.keepActiveOnHide)
    if (patch.companionModelSpeed !== undefined) setCompanionModelSpeed(patch.companionModelSpeed)
    if (patch.companionDefaultInput !== undefined) setCompanionDefaultInput(patch.companionDefaultInput)
    if (patch.companionAutoVoice !== undefined) setCompanionAutoVoice(patch.companionAutoVoice)
    if (patch.companionSoundCue !== undefined) setCompanionSoundCue(patch.companionSoundCue)
    if (patch.companionTtsSummary !== undefined) setCompanionTtsSummary(patch.companionTtsSummary)
    if (patch.companionFocusLock !== undefined) setCompanionFocusLock(patch.companionFocusLock)
    if (patch.companionCursorStyle !== undefined) setCompanionCursorStyle(patch.companionCursorStyle)
    if (patch.softYieldPointerMs !== undefined) setSoftYieldPointerMs(patch.softYieldPointerMs)
    if (patch.softYieldKeyboardMs !== undefined) setSoftYieldKeyboardMs(patch.softYieldKeyboardMs)
    if (patch.softYieldClickMs !== undefined) setSoftYieldClickMs(patch.softYieldClickMs)
    if (patch.companionCaptureQuality !== undefined) setCompanionCaptureQuality(patch.companionCaptureQuality)
    if (patch.companionCaptureFps !== undefined) setCompanionCaptureFps(patch.companionCaptureFps)
    if (patch.companionWaveformPreset !== undefined) setCompanionWaveformPreset(patch.companionWaveformPreset)
    if (patch.companionHaloBrightenMs !== undefined) setCompanionHaloBrightenMs(patch.companionHaloBrightenMs)
    if (patch.companionHaloDimMs !== undefined) setCompanionHaloDimMs(patch.companionHaloDimMs)
    if (patch.companionWaveformFallSpeed !== undefined) setCompanionWaveformFallSpeed(patch.companionWaveformFallSpeed)
    if (patch.companionVoiceSpeed !== undefined) setCompanionVoiceSpeed(patch.companionVoiceSpeed)
    if (patch.companionNotesAlwaysOnTop !== undefined) setCompanionNotesAlwaysOnTop(patch.companionNotesAlwaysOnTop)
    if (patch.companionOnboardingCompleted !== undefined) setCompanionOnboardingCompleted(patch.companionOnboardingCompleted)
    if (patch.companionAllowModelSeeUi !== undefined) setCompanionAllowModelSeeUi(patch.companionAllowModelSeeUi)
    if (patch.fallbackQueueEnabled !== undefined) setFallbackQueueEnabled(patch.fallbackQueueEnabled)
    if (patch.fallbackQueue !== undefined) setFallbackQueue(patch.fallbackQueue)
    if (patch.reviewRecordingEnabled !== undefined) setReviewRecordingEnabled(patch.reviewRecordingEnabled)
    if (patch.reviewRecordingDir !== undefined) setReviewRecordingDir(patch.reviewRecordingDir)
    if (patch.reviewRecordingRetentionMinutes !== undefined) setReviewRecordingRetentionMinutes(patch.reviewRecordingRetentionMinutes)
    if (patch.reviewRecordingMaxMb !== undefined) setReviewRecordingMaxMb(patch.reviewRecordingMaxMb)
    if (patch.diagnosticsHudEnabled !== undefined) setDiagnosticsHudEnabled(patch.diagnosticsHudEnabled)
    if (patch.drawingTraceEnabled !== undefined) setDrawingTraceEnabled(patch.drawingTraceEnabled)
  }, [])

  const applySettings = useCallback((next: CompanionSettings, options?: { preserveDirtyRules?: boolean }) => {
    const keepDirtyRules = Boolean(options?.preserveDirtyRules && customRulesDirtyRef.current)
    settingsSnapshotRef.current = keepDirtyRules
      ? { ...next, customRules: settingsSnapshotRef.current.customRules }
      : next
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
    setCompanionCursorStyle(next.companionCursorStyle)
    setSoftYieldPointerMs(next.softYieldPointerMs)
    setSoftYieldKeyboardMs(next.softYieldKeyboardMs)
    setSoftYieldClickMs(next.softYieldClickMs)
    setCompanionCaptureQuality(next.companionCaptureQuality)
    setCompanionCaptureFps(next.companionCaptureFps)
    setCompanionWaveformPreset(next.companionWaveformPreset)
    setCompanionHaloBrightenMs(next.companionHaloBrightenMs)
    setCompanionHaloDimMs(next.companionHaloDimMs)
    setCompanionWaveformFallSpeed(next.companionWaveformFallSpeed)
    setCompanionVoiceSpeed(next.companionVoiceSpeed)
    setCompanionNotesAlwaysOnTop(next.companionNotesAlwaysOnTop)
    setCompanionOnboardingCompleted(next.companionOnboardingCompleted)
    setCompanionAllowModelSeeUi(next.companionAllowModelSeeUi)
    if (!keepDirtyRules) setCustomRules(next.customRules)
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

  const refreshSilently = useCallback(async () => {
    if (!alive.current || pendingSavesRef.current > 0) return
    const client = api()
    if (typeof client?.get !== 'function') return
    const start = revision.current
    try {
      const next = parseCompanionSettings(await client.get())
      if (alive.current && pendingSavesRef.current === 0 && revision.current === start) {
        applySettings(next, { preserveDirtyRules: true })
        setError(false)
        setLoaded(true)
      }
    } catch {
      // Silent refresh preserves already-rendered controls on transient errors.
    }
  }, [applySettings])

  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false; revision.current++ }
  }, [load])

  useEffect(() => {
    const onSettingsChanged = () => {
      void refreshSilently()
    }
    window.addEventListener('klaus:computer-use-settings-changed', onSettingsChanged)
    return () => window.removeEventListener('klaus:computer-use-settings-changed', onSettingsChanged)
  }, [refreshSilently])

  const updateWorkspaceOptions = async (patch: Partial<CompanionSettings> & Record<string, unknown>) => {
    const client = api()
    if (!loaded || error || typeof client?.setWorkspaceOptions !== 'function') return
    const patchKeys = Object.keys(patch) as Array<keyof CompanionSettings>
    if (!patchKeys.length || patchKeys.some(key => inFlightWorkspaceKeysRef.current.has(key))) return
    const previousPatch: Partial<CompanionSettings> = {}
    for (const key of patchKeys) {
      ;(previousPatch as Record<string, unknown>)[key] = settingsSnapshotRef.current[key]
      inFlightWorkspaceKeysRef.current.add(key)
    }
    applyWorkspacePatch(patch)
    pendingSavesRef.current += 1
    const seq = ++revision.current
    try {
      const result = await client.setWorkspaceOptions(patch)
      if (result?.ok === false) {
        throw new Error(typeof result.error === 'string' && result.error.trim() ? result.error.trim() : '')
      }
      if (alive.current && result?.settings) {
        const persisted = parseCompanionSettings(result.settings)
        if (seq === revision.current) {
          applySettings(persisted, { preserveDirtyRules: true })
        } else {
          const persistedPatch: Partial<CompanionSettings> = {}
          for (const key of patchKeys) {
            ;(persistedPatch as Record<string, unknown>)[key] = persisted[key]
          }
          applyWorkspacePatch(persistedPatch)
        }
      }
      if (alive.current) void loadWorkspaceExtras()
    } catch (err) {
      if (alive.current) {
        applyWorkspacePatch(previousPatch)
        const detail = err instanceof Error && err.message.trim() ? err.message.trim() : ''
        showToast(detail || t('settings_failed'), { tone: 'danger' })
      }
    } finally {
      for (const key of patchKeys) inFlightWorkspaceKeysRef.current.delete(key)
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
    }
  }

  const updatePointerSpeed = async (next: PointerSpeed) => {
    if (speedSaving || next === pointerSpeed) return
    const previous = pointerSpeed
    applyWorkspacePatch({ pointerSpeed: next })
    setSpeedSaving(true)
    pendingSavesRef.current += 1
    const seq = ++revision.current
    try {
      const result = await api().setPointerSpeed(next)
      const persisted = parseCompanionSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      if (seq === revision.current) applySettings(persisted, { preserveDirtyRules: true })
      else applyWorkspacePatch({ pointerSpeed: persisted.pointerSpeed })
    } catch {
      if (alive.current) {
        applyWorkspacePatch({ pointerSpeed: previous })
        showToast(t('computer_use_pointer_speed_save_error'), { tone: 'danger' })
      }
    } finally {
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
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
    pendingSavesRef.current += 1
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
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      if (alive.current) setRulesSaving(false)
    }
  }

  const resetCustomRules = async () => {
    const client = api()
    if (rulesSaving || typeof client?.resetCustomRules !== 'function') return
    setRulesSaving(true)
    pendingSavesRef.current += 1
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
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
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

  const applySafeShortcut = async (slot: ShortcutSlot, accelerator: string) => {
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
    if (patch.fallbackQueueEnabled !== undefined) applyWorkspacePatch({ fallbackQueueEnabled: patch.fallbackQueueEnabled })
    if (patch.fallbackQueue !== undefined) applyWorkspacePatch({ fallbackQueue: patch.fallbackQueue })
    setRoutingSaving(true)
    pendingSavesRef.current += 1
    const seq = ++revision.current
    try {
      const result = await client.setRouting(patch)
      const persisted = parseCompanionSettings(result?.ok === false ? result : result?.settings)
      if (!alive.current) return
      if (seq === revision.current) applySettings(persisted, { preserveDirtyRules: true })
    } catch {
      if (alive.current) {
        applyWorkspacePatch({ fallbackQueueEnabled: prevEnabled, fallbackQueue: prevQueue })
        showToast(t('computer_use_routing_save_error'), { tone: 'danger' })
      }
    } finally {
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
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
  const autoListen = companionDefaultInput === 'voice' && companionAutoVoice

  const cursorItems = CURSOR_STYLES.map(cursorOpt => ({
    value: cursorOpt,
    label: t(cursorStyleKey(cursorOpt)),
  }))

  const waveformItems = WAVEFORM_PRESETS.map(preset => ({
    value: preset,
    label: t(`screen_companion_waveform_${preset}`),
  }))

  const hourlyStatsSummary = (() => {
    const rows = diagnostics?.hourlyInputStats ?? []
    const totalClicks = rows.reduce((s, r) => s + r.clicks, 0)
    const totalKeys = rows.reduce((s, r) => s + r.keystrokes, 0)
    const totalBatches = rows.reduce((s, r) => s + r.batches, 0)
    const totalYields = rows.reduce((s, r) => s + r.yields, 0)
    return t('screen_companion_hourly_stats_summary')
      .replace('{hours}', String(rows.length))
      .replace('{clicks}', String(totalClicks))
      .replace('{keys}', String(totalKeys))
      .replace('{batches}', String(totalBatches))
      .replace('{yields}', String(totalYields))
  })()

  return (
    <SettingsPage
      title={t('screen_companion_title')}
      subtitle={t('screen_companion_desc')}
      actions={
        <StorageButton
          id="screen-companion-open-bar"
          tone="outline"
          disabled={!loaded || error || !companionEnabled || managedDisabled}
          onClick={() => void openCompanionBar()}
        >
          {t('screen_companion_open_bar')}
        </StorageButton>
      }
    >
      <section aria-labelledby="screen-companion-enable-title" className={styles.section}>
        <div className={styles.card}>
          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <h2 id="screen-companion-enable-title" className={styles.rowTitle}>
                {t('screen_companion_enable_title')}
              </h2>
              <p className={styles.rowDesc}>
                {managedDisabled ? t('computer_use_managed_disabled_note') : t('screen_companion_enable_desc')}
              </p>
            </div>
            <button
              type="button"
              id="screen-companion-enabled-toggle"
              role="switch"
              data-screen-companion-enabled="true"
              className={styles.switch}
              aria-labelledby="screen-companion-enable-title"
              aria-checked={companionEnabled}
              disabled={!loaded || error || managedDisabled}
              onClick={() => {
                if (inFlightWorkspaceKeysRef.current.has('companionEnabled')) return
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

          <div className={`${styles.row} ${styles.divider}`}>
            <div className={styles.rowCopy}>
              <h2 id="screen-companion-keep-active-title" className={styles.rowTitle}>
                {t('computer_use_keep_active_title')}
              </h2>
              <p className={styles.rowDesc}>{t('computer_use_keep_active_desc')}</p>
            </div>
            <button
              type="button"
              id="screen-companion-keep-active"
              role="switch"
              className={styles.switch}
              aria-labelledby="screen-companion-keep-active-title"
              aria-checked={keepActiveOnHide}
              disabled={!loaded || error}
              onClick={() => void updateWorkspaceOptions({ keepActiveOnHide: !keepActiveOnHide })}
            >
              <span className={styles.switchThumb} aria-hidden="true" />
            </button>
          </div>

          <div className={`${styles.row} ${styles.divider}`} data-top-level-control="auto-voice">
            <div className={styles.rowCopy}>
              <h2 id="screen-companion-auto-voice-title" className={styles.rowTitle}>
                {t('screen_companion_auto_voice_title')}
              </h2>
              <p className={styles.rowDesc}>{t('screen_companion_auto_voice_desc')}</p>
            </div>
            <button
              type="button"
              id="screen-companion-auto-voice"
              role="switch"
              className={styles.switch}
              aria-labelledby="screen-companion-auto-voice-title"
              aria-checked={autoListen}
              disabled={!loaded || error}
              onClick={() => void updateWorkspaceOptions({
                companionDefaultInput: autoListen ? 'text' : 'voice',
                companionAutoVoice: !autoListen,
              })}
            >
              <span className={styles.switchThumb} aria-hidden="true" />
            </button>
          </div>
        </div>
      </section>

      <section aria-labelledby="screen-companion-shortcut-title" className={styles.section}>
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <h2 id="screen-companion-shortcut-title" className={styles.sectionTitle}>
              {t('screen_companion_shortcut_section')}
            </h2>
            <span className={`${styles.statusPill} ${activeConflicts.length > 0 ? styles.statusPillWarn : styles.statusPillOk}`}>
              <span
                className={`${styles.statusDot} ${activeConflicts.length > 0 ? styles.statusDotWarn : styles.statusDotOk}`}
                aria-hidden="true"
              />
              {activeConflicts.length > 0 ? t('computer_use_shortcut_conflict_title') : t('screen_companion_shortcut_ok')}
            </span>
          </div>
          <StorageButton id="screen-companion-shortcut-manage" tone="outline" onClick={openKeyboardSettings}>
            {t('screen_companion_shortcut_manage')}
          </StorageButton>
        </div>

        <div id="screen-companion-shortcut-display" className={styles.card}>
          <div className={styles.row} data-shortcut-row="screenCompanion">
            <div className={styles.rowCopy}>
              <p className={styles.rowTitle}>{t('screen_companion_shortcut_summon_title')}</p>
              <p className={styles.rowDesc}>{t('screen_companion_shortcut_summon_desc')}</p>
            </div>
            <div className={styles.kbdGroup}>
              <kbd className={styles.kbd} data-shortcut-kbd="screenCompanion">{formattedSummonShortcut}</kbd>
            </div>
          </div>

          <div className={`${styles.row} ${styles.divider}`} data-shortcut-row="screenCompanionStop">
            <div className={styles.rowCopy}>
              <p className={styles.rowTitle}>{t('screen_companion_shortcut_stop_title')}</p>
              <p className={styles.rowDesc}>{t('screen_companion_shortcut_stop_desc')}</p>
            </div>
            <div className={styles.kbdGroup}>
              <kbd className={styles.kbd} data-shortcut-kbd="screenCompanionStop">{formattedStopShortcut}</kbd>
              <span className={styles.kbdJoin}>{t('screen_companion_shortcut_or')}</span>
              <kbd className={styles.kbd}>Esc × 2</kbd>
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
              <div key={row.slot} className={`${styles.row} ${styles.divider}`} data-shortcut-conflict={row.slot}>
                <div className={styles.rowCopy}>
                  <p className={styles.rowTitle}>
                    <span>{formatShortcutSlotLabel(row.slot, t)}</span>
                    <kbd className={styles.kbd}>{row.effective ? formatShortcutBadge(row.effective, isMac) : '—'}</kbd>
                  </p>
                  <p className={styles.rowDesc}>
                    {isZh ? (row.conflict?.reasonZh || row.conflict?.reasonEn) : (row.conflict?.reasonEn || row.conflict?.reasonZh)}
                  </p>
                </div>
                <div className={styles.rowActions}>
                  {isMac && borrowableSources.map(borrowableSource => {
                    const isBorrowed = borrowedSources.includes(borrowableSource)
                    const label = formatLauncherLabel(borrowableSource)
                    return (
                      <StorageButton
                        key={borrowableSource}
                        tone="outline"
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
                                showToast(t('screen_companion_shortcut_restored_toast').replace('{source}', label))
                              }
                            } else {
                              const res = await client.borrowShortcut?.(borrowableSource)
                              if (res?.ok) {
                                setBorrowedSources(prev => [...new Set([...prev, borrowableSource])])
                                showToast(t('screen_companion_shortcut_borrowed_toast').replace('{source}', label))
                              }
                            }
                            await loadWorkspaceExtras()
                          } finally {
                            setBorrowBusy(false)
                          }
                        }}
                      >
                        {isBorrowed
                          ? t('screen_companion_shortcut_restore').replace('{source}', label)
                          : t('screen_companion_shortcut_borrow').replace('{source}', label)}
                      </StorageButton>
                    )
                  })}
                  {(row.conflict?.suggestions ?? []).slice(0, 2).map(candidate => (
                    <StorageButton key={candidate} tone="outline" onClick={() => void applySafeShortcut(row.slot, candidate)}>
                      {t('computer_use_shortcut_conflict_apply').replace('{shortcut}', formatShortcutBadge(candidate, isMac))}
                    </StorageButton>
                  ))}
                </div>
              </div>
            )
          })}

          {isMac && borrowedSources.length > 0 && activeConflicts.length === 0 && (
            <div className={`${styles.row} ${styles.divider}`} data-borrowed-shortcuts="true">
              <div className={styles.rowCopy}>
                <p className={styles.rowTitle}>
                  {t('screen_companion_shortcut_borrowed_title').replace(
                    '{sources}',
                    borrowedSources.map(formatLauncherLabel).join(isZh ? '、' : ', '),
                  )}
                </p>
                <p className={styles.rowDesc}>{t('screen_companion_shortcut_borrowed_desc')}</p>
              </div>
              <StorageButton
                tone="outline"
                disabled={borrowBusy}
                onClick={async () => {
                  const client = api()
                  if (!client) return
                  setBorrowBusy(true)
                  try {
                    const res = await client.restoreShortcut?.()
                    if (res?.ok) {
                      setBorrowedSources([])
                      showToast(t('screen_companion_shortcut_restored_all_toast'))
                      await loadWorkspaceExtras()
                    }
                  } finally {
                    setBorrowBusy(false)
                  }
                }}
              >
                {t('screen_companion_shortcut_restore_all')}
              </StorageButton>
            </div>
          )}
        </div>
      </section>

      <section
        className={styles.disclosureCard}
        data-screen-companion-options="true"
        data-open={optionsOpen ? 'true' : 'false'}
      >
        <button
          type="button"
          id="screen-companion-options-toggle"
          className={styles.disclosureTrigger}
          aria-expanded={optionsOpen}
          aria-controls="screen-companion-options-body"
          onClick={() => setOptionsOpen(v => !v)}
        >
          <span className={styles.rowCopy}>
            <span className={styles.rowTitle}>{t('screen_companion_options_title')}</span>
            <span className={styles.rowDesc}>{t('screen_companion_options_desc')}</span>
          </span>
          <span
            className={`${styles.disclosureChevron}${optionsOpen ? ` ${styles.disclosureChevronOpen}` : ''}`}
            aria-hidden="true"
          >
            <Icon name="chevron-down" size={16} />
          </span>
        </button>

        <div id="screen-companion-options-body" className={styles.disclosureBody} hidden={!optionsOpen}>
          <section aria-labelledby="screen-companion-realtime-title" className={styles.section}>
            <div className={styles.card} data-screen-companion-realtime-card="true">
              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <h2 id="screen-companion-realtime-title" className={styles.rowTitle}>
                    {t('screen_companion_realtime_title')}
                  </h2>
                  <p className={styles.rowDesc}>{t('screen_companion_realtime_desc')}</p>
                </div>
                <StorageButton tone="outline" onClick={openVoiceSettings}>
                  {t('screen_companion_realtime_open_voice_settings')}
                </StorageButton>
              </div>

              <div
                className={`${styles.row} ${styles.divider}`}
                data-companion-realtime-status={realtimeAvailability?.available ? 'ready' : 'fallback'}
              >
                <div className={styles.rowCopy}>
                  <p className={styles.rowTitle}>
                    <span
                      className={`${styles.statusDot} ${realtimeAvailability?.available ? styles.statusDotOk : ''}`}
                      aria-hidden="true"
                    />
                    <span id="screen-companion-realtime-status">
                      {realtimeAvailability?.available
                        ? t('screen_companion_realtime_status_ready').replace(
                            '{source}',
                            formatRealtimeSourceLabel(realtimeAvailability.sourceId, t),
                          )
                        : t('screen_companion_realtime_status_fallback')}
                    </span>
                  </p>
                  {!realtimeAvailability?.available && (
                    <p className={styles.rowDesc}>{t('screen_companion_realtime_status_fallback_desc')}</p>
                  )}
                </div>
              </div>

              {realtimeAvailability?.available && (realtimeAvailability.voices?.length ?? 0) > 0 && (
                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p className={styles.rowTitle}>{t('screen_companion_realtime_voice_label')}</p>
                  </div>
                  <div
                    id="screen-companion-realtime-voice"
                    className={styles.segmented}
                    role="radiogroup"
                    aria-label={t('screen_companion_realtime_voice_label')}
                  >
                    {(realtimeAvailability.voices ?? []).map(voiceOption => {
                      const selectedVoice =
                        realtimeAvailability.voice || realtimeAvailability.defaultVoice || realtimeAvailability.voices?.[0] || ''
                      return (
                        <button
                          key={voiceOption}
                          type="button"
                          role="radio"
                          data-realtime-voice={voiceOption}
                          aria-checked={selectedVoice === voiceOption}
                          className={styles.segBtn}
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
              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <h2 id="screen-companion-pointer-speed-title" className={styles.rowTitle}>
                    {t('computer_use_pointer_speed_title')}
                  </h2>
                  <p className={styles.rowDesc}>{t('computer_use_pointer_speed_desc')}</p>
                </div>
                <div
                  className={styles.segmented}
                  role="radiogroup"
                  aria-labelledby="screen-companion-pointer-speed-title"
                >
                  {POINTER_SPEEDS.map(option => (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      className={styles.segBtn}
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

              <div className={`${styles.row} ${styles.divider}`}>
                <div className={styles.rowCopy}>
                  <h2 id="screen-companion-onboarding-title" className={styles.rowTitle}>
                    {t('screen_companion_onboarding_title')}
                  </h2>
                  <p className={styles.rowDesc}>{t('screen_companion_onboarding_desc')}</p>
                </div>
                <div className={styles.rowActions}>
                  <StorageButton id="screen-companion-launch-onboarding" tone="outline" onClick={() => setOnboardingOpen(true)}>
                    {companionOnboardingCompleted ? t('screen_companion_onboarding_replay') : t('screen_companion_onboarding_start')}
                  </StorageButton>
                  <StorageButton
                    id="screen-companion-reset-tcc"
                    tone="outline"
                    disabled={!loaded || error}
                    onClick={async () => {
                      pendingSavesRef.current += 1
                      revision.current++
                      try {
                        await (window as any).klaus?.settings?.computerUse?.resetOnboardingAndTcc?.()
                        if (alive.current) {
                          applyWorkspacePatch({ companionOnboardingCompleted: false })
                          setOnboardingOpen(true)
                        }
                      } finally {
                        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
                      }
                    }}
                  >
                    {t('screen_companion_onboarding_reset')}
                  </StorageButton>
                </div>
              </div>
            </div>
          </section>
        </div>
      </section>

      <section
        className={styles.disclosureCard}
        data-screen-companion-advanced="true"
        data-developer-settings="true"
        data-open={showDeveloperSettings ? 'true' : 'false'}
      >
        <button
          type="button"
          id="screen-companion-advanced-toggle"
          className={styles.disclosureTrigger}
          aria-expanded={showDeveloperSettings}
          aria-controls="screen-companion-advanced-body"
          onClick={() => setShowDeveloperSettings(v => !v)}
        >
          <span className={styles.rowCopy}>
            <span className={styles.rowTitle}>{t('screen_companion_advanced_title')}</span>
            <span className={styles.rowDesc}>{t('screen_companion_advanced_desc')}</span>
          </span>
          <span
            className={`${styles.disclosureChevron}${showDeveloperSettings ? ` ${styles.disclosureChevronOpen}` : ''}`}
            aria-hidden="true"
          >
            <Icon name="chevron-down" size={16} />
          </span>
        </button>

        {showDeveloperSettings && (
          <div id="screen-companion-advanced-body" className={styles.disclosureBody}>
            <section aria-labelledby="screen-companion-dev-tuning-title" className={styles.section}>
              <div className={styles.sectionHeader}>
                <h2 id="screen-companion-dev-tuning-title" className={styles.sectionTitle}>
                  {t('screen_companion_dev_tuning_title')}
                </h2>
              </div>

              <div className={styles.card}>
                <div className={styles.row}>
                  <div className={styles.rowCopy}>
                    <h2 id="screen-companion-model-speed-title" className={styles.rowTitle}>
                      {t('screen_companion_model_speed_title')}
                    </h2>
                    <p className={styles.rowDesc}>{t('screen_companion_model_speed_desc')}</p>
                  </div>
                  <div
                    className={styles.segmented}
                    role="radiogroup"
                    aria-labelledby="screen-companion-model-speed-title"
                  >
                    {MODEL_SPEEDS.map(option => (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        className={styles.segBtn}
                        data-companion-model-speed={option}
                        aria-checked={companionModelSpeed === option}
                        disabled={!loaded || error}
                        onClick={() => void updateWorkspaceOptions({ companionModelSpeed: option })}
                      >
                        {t(`screen_companion_model_speed_${option}`)}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <h2 id="screen-companion-sound-cue-title" className={styles.rowTitle}>
                      {t('screen_companion_sound_cue_title')}
                    </h2>
                    <p className={styles.rowDesc}>{t('screen_companion_sound_cue_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-sound-cue"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-sound-cue-title"
                    aria-checked={companionSoundCue}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ companionSoundCue: !companionSoundCue })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <h2 id="screen-companion-tts-summary-title" className={styles.rowTitle}>
                      {t('screen_companion_tts_summary_title')}
                    </h2>
                    <p className={styles.rowDesc}>{t('screen_companion_tts_summary_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-tts-summary"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-tts-summary-title"
                    aria-checked={companionTtsSummary}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ companionTtsSummary: !companionTtsSummary })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p className={styles.rowTitle}>{t('screen_companion_voice_speed_title')}</p>
                    <p className={styles.rowDesc}>{t('screen_companion_voice_speed_desc')}</p>
                  </div>
                  <div className={styles.sliderInline}>
                    <SettingsSlider
                      id="screen-companion-voice-speed"
                      value={companionVoiceSpeed}
                      min={0.8}
                      max={1.4}
                      step={0.05}
                      disabled={!loaded || error}
                      ariaLabel={t('screen_companion_voice_speed_title')}
                      formatValue={v => `${v.toFixed(2)}×`}
                      onChange={setCompanionVoiceSpeed}
                      onCommit={v => void updateWorkspaceOptions({ companionVoiceSpeed: v })}
                    />
                  </div>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <h2 id="screen-companion-focus-lock-title" className={styles.rowTitle}>
                      {t('screen_companion_focus_lock_title')}
                    </h2>
                    <p className={styles.rowDesc}>{t('screen_companion_focus_lock_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-focus-lock"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-focus-lock-title"
                    aria-checked={companionFocusLock}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ companionFocusLock: !companionFocusLock })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-cursor-style-label" className={styles.rowTitle}>
                      {t('screen_companion_cursor_style_title')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_cursor_style_desc')}</p>
                  </div>
                  <DropdownSelect
                    triggerId="screen-companion-cursor-style"
                    className={styles.selectControl}
                    size="xs"
                    align="end"
                    value={companionCursorStyle}
                    items={cursorItems}
                    disabled={!loaded || error}
                    ariaLabelledBy="screen-companion-cursor-style-label"
                    onChange={val => void updateWorkspaceOptions({ companionCursorStyle: val as CompanionCursorStyle })}
                  />
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-capture-quality-label" className={styles.rowTitle}>
                      {t('screen_companion_capture_quality_title')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_capture_quality_desc')}</p>
                  </div>
                  <div
                    className={styles.segmented}
                    role="radiogroup"
                    aria-labelledby="screen-companion-capture-quality-label"
                  >
                    {CAPTURE_QUALITIES.map(q => (
                      <button
                        key={q}
                        type="button"
                        role="radio"
                        className={styles.segBtn}
                        data-capture-quality={q}
                        aria-checked={companionCaptureQuality === q}
                        disabled={!loaded || error}
                        onClick={() => void updateWorkspaceOptions({ companionCaptureQuality: q })}
                      >
                        {t(`screen_companion_capture_quality_${q}`)}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-capture-fps-label" className={styles.rowTitle}>
                      {t('screen_companion_capture_fps_title')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_capture_fps_desc')}</p>
                  </div>
                  <div
                    className={styles.segmented}
                    role="radiogroup"
                    aria-labelledby="screen-companion-capture-fps-label"
                  >
                    {CAPTURE_FPS_OPTIONS.map(fpsOpt => (
                      <button
                        key={fpsOpt}
                        type="button"
                        role="radio"
                        className={styles.segBtn}
                        data-capture-fps={fpsOpt}
                        aria-checked={companionCaptureFps === fpsOpt}
                        disabled={!loaded || error}
                        onClick={() => void updateWorkspaceOptions({ companionCaptureFps: fpsOpt })}
                      >
                        {t('screen_companion_capture_fps_unit').replace('{fps}', String(fpsOpt))}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-waveform-preset-label" className={styles.rowTitle}>
                      {t('screen_companion_waveform_preset_title')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_waveform_preset_desc')}</p>
                  </div>
                  <DropdownSelect
                    triggerId="screen-companion-waveform-preset"
                    className={styles.selectControl}
                    size="xs"
                    align="end"
                    value={companionWaveformPreset}
                    items={waveformItems}
                    disabled={!loaded || error}
                    ariaLabelledBy="screen-companion-waveform-preset-label"
                    onChange={val => void updateWorkspaceOptions({ companionWaveformPreset: val as CompanionWaveformPreset })}
                  />
                </div>

                <div className={`${styles.row} ${styles.rowTop} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p className={styles.rowTitle}>{t('screen_companion_halo_timing_title')}</p>
                    <p className={styles.rowDesc}>{t('screen_companion_halo_timing_desc')}</p>
                  </div>
                  <div className={styles.sliderStack}>
                    <SettingsSlider
                      id="screen-companion-halo-brighten"
                      label={t('screen_companion_halo_brighten_label')}
                      ariaLabel={t('screen_companion_halo_brighten_label')}
                      value={companionHaloBrightenMs}
                      min={80}
                      max={800}
                      step={20}
                      disabled={!loaded || error}
                      formatValue={v => `${Math.round(v)} ms`}
                      onChange={setCompanionHaloBrightenMs}
                      onCommit={v => void updateWorkspaceOptions({ companionHaloBrightenMs: Math.round(v) })}
                    />
                    <SettingsSlider
                      id="screen-companion-halo-dim"
                      label={t('screen_companion_halo_dim_label')}
                      ariaLabel={t('screen_companion_halo_dim_label')}
                      value={companionHaloDimMs}
                      min={120}
                      max={1400}
                      step={40}
                      disabled={!loaded || error}
                      formatValue={v => `${Math.round(v)} ms`}
                      onChange={setCompanionHaloDimMs}
                      onCommit={v => void updateWorkspaceOptions({ companionHaloDimMs: Math.round(v) })}
                    />
                    <SettingsSlider
                      id="screen-companion-waveform-fall"
                      label={t('screen_companion_waveform_fall_label')}
                      ariaLabel={t('screen_companion_waveform_fall_label')}
                      value={companionWaveformFallSpeed}
                      min={0.3}
                      max={0.95}
                      step={0.05}
                      disabled={!loaded || error}
                      formatValue={v => v.toFixed(2)}
                      onChange={setCompanionWaveformFallSpeed}
                      onCommit={v => void updateWorkspaceOptions({ companionWaveformFallSpeed: v })}
                    />
                  </div>
                </div>

                <div className={`${styles.row} ${styles.rowTop} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p className={styles.rowTitle}>{t('screen_companion_soft_yield_title')}</p>
                    <p className={styles.rowDesc}>{t('screen_companion_soft_yield_desc')}</p>
                  </div>
                  <div className={styles.sliderStack}>
                    <SettingsSlider
                      id="screen-companion-soft-yield-pointer"
                      label={t('screen_companion_soft_yield_pointer')}
                      ariaLabel={t('screen_companion_soft_yield_pointer')}
                      value={softYieldPointerMs}
                      min={0}
                      max={3000}
                      step={100}
                      disabled={!loaded || error}
                      formatValue={v => `${(v / 1000).toFixed(1)}s`}
                      onChange={setSoftYieldPointerMs}
                      onCommit={v => void updateWorkspaceOptions({ softYieldPointerMs: Math.round(v) })}
                    />
                    <SettingsSlider
                      id="screen-companion-soft-yield-keyboard"
                      label={t('screen_companion_soft_yield_keyboard')}
                      ariaLabel={t('screen_companion_soft_yield_keyboard')}
                      value={softYieldKeyboardMs}
                      min={0}
                      max={5000}
                      step={100}
                      disabled={!loaded || error}
                      formatValue={v => `${(v / 1000).toFixed(1)}s`}
                      onChange={setSoftYieldKeyboardMs}
                      onCommit={v => void updateWorkspaceOptions({ softYieldKeyboardMs: Math.round(v) })}
                    />
                    <SettingsSlider
                      id="screen-companion-soft-yield-click"
                      label={t('screen_companion_soft_yield_click')}
                      ariaLabel={t('screen_companion_soft_yield_click')}
                      value={softYieldClickMs}
                      min={0}
                      max={3000}
                      step={100}
                      disabled={!loaded || error}
                      formatValue={v => `${(v / 1000).toFixed(1)}s`}
                      onChange={setSoftYieldClickMs}
                      onCommit={v => void updateWorkspaceOptions({ softYieldClickMs: Math.round(v) })}
                    />
                  </div>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-notes-top-label" className={styles.rowTitle}>
                      {t('screen_companion_notes_top_title')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_notes_top_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-notes-always-on-top"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-notes-top-label"
                    aria-checked={companionNotesAlwaysOnTop}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ companionNotesAlwaysOnTop: !companionNotesAlwaysOnTop })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </section>

            <section aria-labelledby="screen-companion-custom-rules-title" className={styles.section}>
              <div className={styles.sectionHeader}>
                <h2 id="screen-companion-custom-rules-title" className={styles.sectionTitle}>
                  {t('computer_use_custom_rules_title')}
                </h2>
                <StorageButton
                  id="screen-companion-reset-rules"
                  tone="outline"
                  disabled={!loaded || error || rulesSaving || (!savedCustomRules && !customRules)}
                  onClick={() => void resetCustomRules()}
                >
                  {t('computer_use_custom_rules_reset')}
                </StorageButton>
              </div>
              <div className={styles.card}>
                <div className={styles.formBody}>
                  <p className={styles.rowDesc}>{t('computer_use_custom_rules_desc')}</p>
                  <textarea
                    id="screen-companion-custom-rules-input"
                    className={styles.textarea}
                    aria-labelledby="screen-companion-custom-rules-title"
                    placeholder={t('computer_use_custom_rules_placeholder')}
                    value={customRules}
                    disabled={!loaded || error || rulesSaving}
                    onChange={event => setCustomRules(event.target.value)}
                  />
                  <div className={styles.formFooter}>
                    <span className={`${styles.byteCounter}${rulesOverLimit ? ` ${styles.byteCounterOver}` : ''}`}>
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
                <h2 id="screen-companion-notes-title" className={styles.sectionTitle}>
                  {t('computer_use_notes_title')}
                </h2>
                <StorageButton
                  id="screen-companion-clear-completed"
                  tone="outline"
                  disabled={notesBusy}
                  onClick={() => void clearCompletedRecords()}
                >
                  {t('computer_use_clear_completed_btn')}
                </StorageButton>
              </div>
              <div className={styles.card}>
                <div className={styles.formBody}>
                  <p className={styles.rowDesc}>{t('computer_use_notes_desc')}</p>
                  <input
                    id="screen-companion-note-title-input"
                    type="text"
                    className={styles.textInput}
                    placeholder={t('computer_use_notes_add_placeholder')}
                    value={noteTitle}
                    disabled={notesBusy}
                    onChange={e => setNoteTitle(e.target.value)}
                  />
                  <textarea
                    id="screen-companion-note-content-input"
                    className={styles.textarea}
                    placeholder={t('computer_use_notes_content_placeholder')}
                    value={noteContent}
                    disabled={notesBusy}
                    onChange={e => setNoteContent(e.target.value)}
                  />
                  <div className={styles.formFooter}>
                    <span />
                    <StorageButton
                      id="screen-companion-note-save"
                      disabled={notesBusy || !noteTitle.trim() || !noteContent.trim()}
                      onClick={() => void saveNewTaskNote()}
                    >
                      {t('computer_use_notes_save')}
                    </StorageButton>
                  </div>
                </div>
                {!taskNotes.length ? (
                  <div className={`${styles.emptyRow} ${styles.divider}`}>{t('computer_use_notes_empty')}</div>
                ) : taskNotes.map(note => (
                  <div key={note.id} className={styles.listItem} data-task-note={note.id}>
                    <div className={styles.listMain}>
                      <div className={styles.listTop}>
                        <span className={styles.listTitle}>{note.title}</span>
                        <span className={styles.badge}>
                          {note.author === 'model' ? t('screen_companion_note_author_model') : t('screen_companion_note_author_user')}
                        </span>
                      </div>
                      <div className={styles.listMeta}>{note.content}</div>
                    </div>
                    <button
                      type="button"
                      className={`${styles.miniBtn} ${styles.miniBtnDanger}`}
                      disabled={notesBusy}
                      onClick={() => void removeTaskNote(note.id)}
                    >
                      {t('computer_use_notes_delete')}
                    </button>
                  </div>
                ))}
              </div>
            </section>

            <section aria-labelledby="screen-companion-routing-title" className={styles.section}>
              <div className={styles.sectionHeader}>
                <h2 id="screen-companion-routing-title" className={styles.sectionTitle}>
                  {t('computer_use_routing_title')}
                </h2>
                <StorageButton
                  id="screen-companion-add-fallback"
                  tone="outline"
                  disabled={!loaded || error || routingSaving || fallbackQueue.length >= MAX_FALLBACK_QUEUE}
                  onClick={() => { setFallbackInput(''); setFallbackError(false); setAddingFallback(true) }}
                >
                  {t('computer_use_fallback_queue_add')}
                </StorageButton>
              </div>
              <div className={styles.card}>
                {hasFeatureModelsBridge() && <FastTrackFeatureModelRow />}
                <div className={`${styles.row}${hasFeatureModelsBridge() ? ` ${styles.divider}` : ''}`}>
                  <div className={styles.rowCopy}>
                    <h2 id="screen-companion-fallback-queue-title" className={styles.rowTitle}>
                      {t('computer_use_fallback_queue_title')}
                    </h2>
                    <p className={styles.rowDesc}>{t('computer_use_fallback_queue_desc')}</p>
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
                {!loaded ? null
                  : !fallbackQueue.length ? (
                    <div className={`${styles.emptyRow} ${styles.divider}`}>{t('computer_use_fallback_queue_empty')}</div>
                  ) : fallbackQueue.map((item, idx) => (
                    <div className={styles.listItem} key={item} data-fallback-model={item}>
                      <span className={styles.monoRef}>{idx + 1}. {item}</span>
                      <div className={styles.rowActions}>
                        <button
                          type="button"
                          className={styles.miniBtn}
                          disabled={routingSaving || idx === 0}
                          onClick={() => moveFallbackItem(idx, -1)}
                        >
                          {t('computer_use_fallback_queue_move_up')}
                        </button>
                        <button
                          type="button"
                          className={styles.miniBtn}
                          disabled={routingSaving || idx === fallbackQueue.length - 1}
                          onClick={() => moveFallbackItem(idx, 1)}
                        >
                          {t('computer_use_fallback_queue_move_down')}
                        </button>
                        <button
                          type="button"
                          className={`${styles.miniBtn} ${styles.miniBtnDanger}`}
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
            </section>

            <section aria-labelledby="screen-companion-archive-title" className={styles.section}>
              <div className={styles.sectionHeader}>
                <h2 id="screen-companion-archive-title" className={styles.sectionTitle}>
                  {t('computer_use_archive_title')}
                </h2>
              </div>
              <div className={styles.card}>
                <div className={styles.row}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-archive-enable-label" className={styles.rowTitle}>
                      {t('computer_use_archive_enable')}
                    </p>
                    <p className={styles.rowDesc}>{t('computer_use_archive_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-archive-enabled"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-archive-enable-label"
                    aria-checked={reviewRecordingEnabled}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ reviewRecordingEnabled: !reviewRecordingEnabled })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p className={styles.rowTitle}>{t('computer_use_archive_dir')}</p>
                    <p className={styles.rowDesc}>{reviewRecordingDir || t('screen_companion_archive_default_dir')}</p>
                  </div>
                  <StorageButton
                    id="screen-companion-archive-pick-dir"
                    tone="outline"
                    disabled={!loaded || error}
                    onClick={() => void pickArchiveDir()}
                  >
                    {t('computer_use_archive_pick_dir')}
                  </StorageButton>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-archive-retention-label" className={styles.rowTitle}>
                      {t('screen_companion_archive_retention_short')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_archive_retention_desc')}</p>
                  </div>
                  <div
                    className={styles.segmented}
                    role="radiogroup"
                    aria-labelledby="screen-companion-archive-retention-label"
                  >
                    {RETENTION_MINUTES_OPTIONS.map(mins => (
                      <button
                        key={mins}
                        type="button"
                        role="radio"
                        className={styles.segBtn}
                        data-archive-retention={mins}
                        aria-checked={reviewRecordingRetentionMinutes === mins}
                        disabled={!loaded || error}
                        onClick={() => void updateWorkspaceOptions({ reviewRecordingRetentionMinutes: mins })}
                      >
                        {t('screen_companion_archive_minutes_unit').replace('{mins}', String(mins))}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-archive-max-mb-label" className={styles.rowTitle}>
                      {t('screen_companion_archive_max_mb_short')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_archive_max_mb_desc')}</p>
                  </div>
                  <div
                    className={styles.segmented}
                    role="radiogroup"
                    aria-labelledby="screen-companion-archive-max-mb-label"
                  >
                    {ARCHIVE_MB_OPTIONS.map(mb => (
                      <button
                        key={mb}
                        type="button"
                        role="radio"
                        className={styles.segBtn}
                        data-archive-max-mb={mb}
                        aria-checked={reviewRecordingMaxMb === mb}
                        disabled={!loaded || error}
                        onClick={() => void updateWorkspaceOptions({ reviewRecordingMaxMb: mb })}
                      >
                        {mb} MB
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>

            <section aria-labelledby="screen-companion-diagnostics-title" className={styles.section}>
              <div className={styles.sectionHeader}>
                <h2 id="screen-companion-diagnostics-title" className={styles.sectionTitle}>
                  {t('computer_use_diagnostics_title')}
                </h2>
                <StorageButton id="screen-companion-diagnostics-open" tone="outline" onClick={() => void openDiagnosticsDir()}>
                  {t('computer_use_diagnostics_open_dir')}
                </StorageButton>
              </div>
              <div className={styles.card}>
                <div className={styles.row}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-diagnostics-hud-label" className={styles.rowTitle}>
                      {t('computer_use_diagnostics_hud')}
                    </p>
                    <p className={styles.rowDesc}>{t('computer_use_diagnostics_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-diagnostics-hud"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-diagnostics-hud-label"
                    aria-checked={diagnosticsHudEnabled}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ diagnosticsHudEnabled: !diagnosticsHudEnabled })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-drawing-trace-label" className={styles.rowTitle}>
                      {t('computer_use_diagnostics_trace')}
                    </p>
                    {diagnostics && (
                      <p className={styles.rowDesc}>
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
                    aria-labelledby="screen-companion-drawing-trace-label"
                    aria-checked={drawingTraceEnabled}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ drawingTraceEnabled: !drawingTraceEnabled })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`}>
                  <div className={styles.rowCopy}>
                    <p id="screen-companion-allow-see-ui-label" className={styles.rowTitle}>
                      {t('screen_companion_allow_see_ui_title')}
                    </p>
                    <p className={styles.rowDesc}>{t('screen_companion_allow_see_ui_desc')}</p>
                  </div>
                  <button
                    type="button"
                    id="screen-companion-allow-see-ui"
                    role="switch"
                    className={styles.switch}
                    aria-labelledby="screen-companion-allow-see-ui-label"
                    aria-checked={companionAllowModelSeeUi}
                    disabled={!loaded || error}
                    onClick={() => void updateWorkspaceOptions({ companionAllowModelSeeUi: !companionAllowModelSeeUi })}
                  >
                    <span className={styles.switchThumb} aria-hidden="true" />
                  </button>
                </div>

                <div className={`${styles.row} ${styles.divider}`} data-companion-hourly-stats="true">
                  <div className={styles.rowCopy}>
                    <p className={styles.rowTitle}>{t('screen_companion_hourly_stats_title')}</p>
                    <p className={styles.rowDesc}>{hourlyStatsSummary}</p>
                  </div>
                  <StorageButton
                    id="screen-companion-clear-hourly-stats"
                    tone="outline"
                    disabled={!loaded || error}
                    onClick={async () => {
                      await (window as any).klaus?.settings?.computerUse?.clearHourlyStats?.()
                      const fresh = await (window as any).klaus?.settings?.computerUse?.diagnosticsGet?.()
                      if (fresh && alive.current) setDiagnostics(fresh)
                    }}
                  >
                    {t('screen_companion_hourly_stats_clear')}
                  </StorageButton>
                </div>
              </div>
            </section>
          </div>
        )}
      </section>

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

      {addingFallback && (
        <StorageDialog
          title={t('computer_use_fallback_queue_add')}
          description={t('computer_use_fallback_queue_add_desc')}
          returnFocusId="screen-companion-add-fallback"
          onClose={() => setAddingFallback(false)}
          footer={
            <>
              <StorageButton tone="outline" onClick={() => setAddingFallback(false)}>
                {t('cancel')}
              </StorageButton>
              <StorageButton disabled={!fallbackInput.trim() || routingSaving} onClick={() => void submitFallbackAdd()}>
                {t('computer_use_add')}
              </StorageButton>
            </>
          }
        >
          <form className={styles.dialogForm} onSubmit={event => { event.preventDefault(); void submitFallbackAdd() }}>
            <input
              data-storage-autofocus
              autoFocus
              autoComplete="off"
              maxLength={256}
              className={styles.textInput}
              placeholder="source:modelId"
              value={fallbackInput}
              onChange={event => { setFallbackInput(event.target.value); setFallbackError(false) }}
            />
            {fallbackError && <p role="alert" className={styles.dialogError}>{t('computer_use_fallback_queue_invalid')}</p>}
          </form>
        </StorageDialog>
      )}
    </SettingsPage>
  )
}
