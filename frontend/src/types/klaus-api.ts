// Typed host-bridge contracts for Screen Companion, Computer Use workspace options,
// macOS TCC system permissions, and global shortcut capture.

export type CompanionModelSpeed = 'fast' | 'balanced' | 'deliberate'
export type CompanionDefaultInput = 'voice' | 'text'
export type CompanionCursorStyle = 'companion' | 'system' | 'black' | 'cua' | 'clickEffects'
export type CompanionCaptureQuality = 'fast' | 'balanced' | 'high'
export type CompanionWaveformPreset = 'calm' | 'balanced' | 'reactive' | 'vivid'
export type CompanionShortcutSlot = 'main' | 'quickInput' | 'screenCompanion' | 'screenCompanionStop'
export type BorrowedLauncherSource = 'raycast' | 'alfred' | 'spotlight' | 'claude'
export type SystemPermissionStatus = 'granted' | 'denied' | 'unknown'
export type CompanionPermissionKey = 'screenRecording' | 'accessibility' | 'microphone'

export interface ComputerUseWorkspaceOptionsPatch {
  companionEnabled?: boolean
  companionVoiceReply?: boolean
  companionDefaultInput?: CompanionDefaultInput
  companionAutoVoice?: boolean
  keepActiveOnHide?: boolean
  companionModelSpeed?: CompanionModelSpeed
  companionVoiceSpeed?: number
  companionVoiceName?: string
  companionSoundCue?: boolean
  companionTtsSummary?: boolean
  companionFocusLock?: boolean
  companionCursorStyle?: CompanionCursorStyle
  softYieldPointerMs?: number
  softYieldKeyboardMs?: number
  softYieldClickMs?: number
  companionDisplayId?: string
  companionCaptureQuality?: CompanionCaptureQuality
  companionCaptureFps?: number
  companionWaveformPreset?: CompanionWaveformPreset
  companionHaloBrightenMs?: number
  companionHaloDimMs?: number
  companionWaveformFallSpeed?: number
  companionNotesAlwaysOnTop?: boolean
  companionOnboardingCompleted?: boolean
  companionAllowModelSeeUi?: boolean
  reviewRecordingEnabled?: boolean
  reviewRecordingDir?: string
  reviewRecordingRetentionMinutes?: number
  reviewRecordingMaxMb?: number
  diagnosticsHudEnabled?: boolean
  drawingTraceEnabled?: boolean
}

export interface ComputerUseSettingsSnapshot {
  enabled?: boolean
  availableOnThisPlatform?: boolean
  managedDisabled?: boolean
  companionEnabled?: boolean
  companionVoiceReply?: boolean
  companionDefaultInput?: CompanionDefaultInput
  companionAutoVoice?: boolean
  keepActiveOnHide?: boolean
  companionModelSpeed?: CompanionModelSpeed
  companionVoiceSpeed?: number
  companionVoiceName?: string
  companionFocusLock?: boolean
  companionCursorStyle?: CompanionCursorStyle
  softYieldPointerMs?: number
  softYieldKeyboardMs?: number
  softYieldClickMs?: number
  reviewRecordingEnabled?: boolean
  reviewRecordingDir?: string
  reviewRecordingRetentionMinutes?: number
  reviewRecordingMaxMb?: number
}

export interface ShortcutConflictDetail {
  source: string
  detectedLaunchers?: string[]
  reasonEn: string
  reasonZh: string
  suggestions: string[]
}

export interface ShortcutConflictRow {
  slot: CompanionShortcutSlot
  stored?: string | null
  effective: string | null
  active: string | null
  error?: string
  conflict?: ShortcutConflictDetail
}

export interface LocalSpeechVoiceOption {
  name: string
  locale: string
}

export interface ListLocalSpeechVoicesResult {
  supported?: boolean
  voices?: LocalSpeechVoiceOption[]
}

export interface KlausComputerUseSettingsApi {
  get(): Promise<{ ok?: boolean; settings?: ComputerUseSettingsSnapshot; error?: string }>
  setWorkspaceOptions(payload: ComputerUseWorkspaceOptionsPatch): Promise<{
    ok?: boolean
    settings?: ComputerUseSettingsSnapshot
    error?: string
  }>
  listVoices?(): Promise<ListLocalSpeechVoicesResult>
  openCompanion?(): Promise<{ ok?: boolean; error?: string }>
  shortcutConflicts?(): Promise<ShortcutConflictRow[] | { states?: ShortcutConflictRow[]; borrowed?: string[] }>
  applySafeShortcut?(slot: CompanionShortcutSlot, accelerator: string): Promise<{
    ok?: boolean
    state?: ShortcutConflictRow
    error?: string
  }>
  borrowShortcut?(source: BorrowedLauncherSource): Promise<{ ok?: boolean; error?: string }>
  restoreShortcut?(source?: BorrowedLauncherSource): Promise<{ ok?: boolean; restored?: string[]; error?: string }>
}

export interface SystemPermissionsCheckResult {
  platform?: string
  supported?: boolean
  permissions?: Partial<Record<CompanionPermissionKey | string, SystemPermissionStatus | string>>
}

export interface KlausSystemPermissionsApi {
  check(): Promise<SystemPermissionsCheckResult>
  openSettings(type: CompanionPermissionKey | string): Promise<{ ok?: boolean; error?: string }>
  request?(type: string): Promise<{ ok?: boolean; status?: SystemPermissionStatus; error?: string }>
}

export interface KlausKeymapSettingsApi {
  captureBegin?(): Promise<{ ok?: boolean } | void>
  captureEnd?(): Promise<{ ok?: boolean } | void>
  set?(commandId: string, update: { type: 'set'; accelerator: string } | { type: 'reset' } | { type: 'clear' }): Promise<unknown>
}

export interface KlausSubscribeEventsApi {
  screenCompanionRealtimeSessionUpdate?(cb: (payload: unknown) => void): () => void
  keymapChanged?(cb: () => void): () => void
}

interface HostBridgeWindow {
  settingsApi?: {
    computerUse?: KlausComputerUseSettingsApi
    keymap?: KlausKeymapSettingsApi
  }
  klaus?: {
    platform?: string
    settings?: {
      computerUse?: KlausComputerUseSettingsApi
      keymap?: KlausKeymapSettingsApi
    }
    systemPermissions?: KlausSystemPermissionsApi
    on?: KlausSubscribeEventsApi
  }
}

function bridgeWindow(): HostBridgeWindow | undefined {
  return typeof window !== 'undefined' ? (window as unknown as HostBridgeWindow) : undefined
}

export function getComputerUseSettingsApi(): KlausComputerUseSettingsApi | undefined {
  const win = bridgeWindow()
  return win?.settingsApi?.computerUse ?? win?.klaus?.settings?.computerUse
}

export function getSystemPermissionsApi(): KlausSystemPermissionsApi | undefined {
  return bridgeWindow()?.klaus?.systemPermissions
}

export function getKeymapSettingsApi(): KlausKeymapSettingsApi | undefined {
  const win = bridgeWindow()
  return win?.klaus?.settings?.keymap ?? win?.settingsApi?.keymap
}

export function getKlausEventsApi(): KlausSubscribeEventsApi | undefined {
  return bridgeWindow()?.klaus?.on
}

export function getHostPlatform(): string | undefined {
  return bridgeWindow()?.klaus?.platform
}
