// Pure update-notice model: no DOM, no window, no React. The host owns the
// transfer and its counters; this module decides which surface a status belongs
// on and how its numbers read, so both are testable without a renderer.

export type UpdateFailure = 'check-unavailable' | 'check-rejected' | 'download-failed' | 'install-failed' | 'unsupported'

export interface UpdateProgress {
  percent: number
  bytesPerSecond: number
  transferred: number
  total: number
  installing: boolean
}

export interface UpdateStatus {
  supported?: boolean
  state?: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'
  currentVersion?: string
  availableVersion?: string | null
  error?: string | null
  errorKind?: UpdateFailure | null
  explicit?: boolean
  progress?: UpdateProgress | null
  downloadedAt?: number | null
  installOnQuit?: boolean
}

/** A dismissed offer stays quiet for half a day, then announces itself again. */
export const DISMISS_TTL_MS = 12 * 60 * 60 * 1000
export const DISMISS_STORAGE_KEY = 'klaus_update_dismissed'
/** Minimum age in `downloaded` state before surfacing a one-time explicit reminder. */
export const STALE_DOWNLOAD_REMINDER_DELAY_MS = 48 * 60 * 60 * 1000
/** Minimum release lag required to surface the stale downloaded reminder. */
export const STALE_DOWNLOAD_MIN_VERSION_LAG = 2
export const STALE_REMINDER_STORAGE_KEY = 'klaus_update_stale_reminder_shown'

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  }
}

export function compareSemver(leftRaw: string | null | undefined, rightRaw: string | null | undefined): number | null {
  const left = parseSemver(leftRaw)
  const right = parseSemver(rightRaw)
  if (!left || !right) return null
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1
  if (left.prerelease === right.prerelease) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1
  return left.prerelease < right.prerelease ? -1 : 1
}

/**
 * Returns true when `availableVersion` is at least `minLag` releases ahead of
 * `currentVersion` (for example 0.8.15 -> 0.8.17 is 2 patch releases behind,
 * 0.8.15 -> 0.9.1 is 2 releases behind, and any major bump qualifies).
 */
export function isLaggingAtLeastVersions(
  currentVersion: string | null | undefined,
  availableVersion: string | null | undefined,
  minLag = STALE_DOWNLOAD_MIN_VERSION_LAG,
): boolean {
  const current = parseSemver(currentVersion)
  const available = parseSemver(availableVersion)
  if (!current || !available || minLag <= 0) return false
  const cmp = compareSemver(currentVersion, availableVersion)
  if (cmp === null || cmp >= 0) return false
  if (available.major > current.major) return true
  if (available.minor > current.minor) {
    const minorDiff = available.minor - current.minor
    if (minorDiff >= minLag) return true
    return minorDiff + available.patch >= minLag
  }
  return available.patch - current.patch >= minLag
}

export interface StaleReminderInput {
  status: UpdateStatus | null
  now: number
  acknowledgedVersion: string | null
  installRequested?: boolean
  hardBlockActive?: boolean
}

/**
 * Surfaces a one-time-per-version ready reminder only when the client is at
 * least 2 versions behind and the verified download has sat ready for >= 48h.
 */
export function shouldShowStaleDownloadedReminder({
  status,
  now,
  acknowledgedVersion,
  installRequested,
  hardBlockActive,
}: StaleReminderInput): boolean {
  if (!status || status.supported === false || status.state !== 'downloaded') return false
  if (installRequested === true || hardBlockActive === true) return false
  const available = status.availableVersion
  if (!available || acknowledgedVersion === available) return false
  if (!isLaggingAtLeastVersions(status.currentVersion, available, STALE_DOWNLOAD_MIN_VERSION_LAG)) return false
  const downloadedAt = status.downloadedAt
  if (typeof downloadedAt !== 'number' || !Number.isFinite(downloadedAt) || downloadedAt <= 0) return false
  return now - downloadedAt >= STALE_DOWNLOAD_REMINDER_DELAY_MS
}

export interface DismissRecord { version: string; timestamp: number }

export function parseDismissRecord(raw: string | null | undefined): DismissRecord | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as { version?: unknown; timestamp?: unknown }
    if (typeof value?.version !== 'string' || !value.version) return null
    if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) return null
    return { version: value.version, timestamp: value.timestamp }
  } catch { return null }
}

/** Only the same version inside its quiet window counts as dismissed. */
export function isDismissed(record: DismissRecord | null, version: string | null | undefined, now: number): boolean {
  if (!record || !version || record.version !== version) return false
  const age = now - record.timestamp
  return age >= 0 && age < DISMISS_TTL_MS
}

/** Binary units, two decimals, matching how the transfer counters are measured. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  return `${parseFloat((bytes / Math.pow(1024, index)).toFixed(2))} ${units[index]}`
}

export type RemainingTime =
  | { kind: 'calculating' }
  | { kind: 'seconds'; count: number }
  | { kind: 'minutes'; count: number }
  | { kind: 'hoursMinutes'; hours: number; minutes: number }

/**
 * Remaining time from the smoothed speed, not the instantaneous one, so the
 * estimate does not jump with every chunk. An unknown or stalled speed reads as
 * "calculating" rather than a fabricated number.
 */
export function remainingTime(bytesPerSecond: number, transferred: number, total: number): RemainingTime {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0 || total <= 0) return { kind: 'calculating' }
  const seconds = Math.max(0, total - transferred) / bytesPerSecond
  if (!Number.isFinite(seconds)) return { kind: 'calculating' }
  if (seconds < 60) return { kind: 'seconds', count: Math.round(seconds) }
  if (seconds < 3600) return { kind: 'minutes', count: Math.round(seconds / 60) }
  return { kind: 'hoursMinutes', hours: Math.floor(seconds / 3600), minutes: Math.round((seconds % 3600) / 60) }
}

/** Whole percent for display; the bar itself keeps the fractional value. */
export function displayPercent(progress: UpdateProgress | null | undefined): number {
  const value = progress?.percent
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

export type UpdateNotice =
  | { kind: 'up-to-date'; version: string }
  | { kind: 'failure'; failure: UpdateFailure; detail: string | null }

export interface NoticeState {
  /** Last status the model saw, so a repeated push is not a new event. */
  lastKey: string
  /** Version whose ready notice was already announced. */
  announcedReady: string | null
}

export function initialNoticeState(): NoticeState { return { lastKey: '', announcedReady: null } }

function statusKey(status: UpdateStatus): string {
  // Progress ticks share a key with their phase: only a phase change, a new
  // version or a new error is an event worth a notice. The running version is
  // part of the identity because an up-to-date result reports it.
  return [
    status.state ?? 'idle', status.currentVersion ?? '', status.availableVersion ?? '',
    status.errorKind ?? '', status.error ?? '',
  ].join('|')
}

/**
 * Result notices belong to a person's own attempt. A background check that
 * finds nothing, or fails, stays silent; the same outcome from a manual check
 * is reported once.
 */
export function noticeFor(status: UpdateStatus, state: NoticeState): UpdateNotice | null {
  const key = statusKey(status)
  const changed = key !== state.lastKey
  state.lastKey = key
  if (!changed || status.explicit !== true) return null
  if (status.state === 'idle') return { kind: 'up-to-date', version: status.currentVersion ?? '' }
  if (status.state === 'error') {
    return { kind: 'failure', failure: status.errorKind ?? 'check-unavailable', detail: status.error ?? null }
  }
  return null
}

export interface UpdateSurfaces {
  /** Persistent sidebar card for available, downloading, and ready offers. */
  banner: boolean
  /** Centered modal raised only once installation begins. */
  installingOverlay: boolean
}

export interface SurfaceInput {
  status: UpdateStatus | null
  /**
   * The person postponed this version. That silences the sidebar card until
   * the quiet window expires, they check again, or a download begins.
   */
  dismissed: boolean
  /**
   * The person clicked install and the host is running pre-install confirmation
   * and verification before entering `installing`. The card stays visible in
   * its disabled preparing state until the host confirms installation.
   */
  installRequested?: boolean
}

export function surfacesFor({ status, dismissed, installRequested }: SurfaceInput): UpdateSurfaces {
  const state = status?.state ?? 'idle'
  const supported = status?.supported !== false
  if (state === 'installing') return { banner: false, installingOverlay: true }
  if (!supported) return { banner: false, installingOverlay: false }
  const available = state === 'available' && Boolean(status?.availableVersion)
  const transferring = state === 'downloading'
  const ready = state === 'downloaded' && Boolean(status?.availableVersion)
  // While pre-install confirmation or verification is pending, keep the sidebar
  // card visible in its disabled preparing state; only a confirmed `installing`
  // push from the host raises the non-dismissible installation overlay.
  if (installRequested === true && ready) return { banner: true, installingOverlay: false }
  if (transferring) return { banner: true, installingOverlay: false }
  return {
    banner: (available || ready) && !dismissed,
    installingOverlay: false,
  }
}

/** Settings-page action label: every phase names itself, never a neighbouring one. */
export type SettingsAction = 'check' | 'checking' | 'available' | 'downloading' | 'install' | 'installing'

export function settingsActionFor(
  status: UpdateStatus | null,
  checking: boolean,
  installing: boolean,
  downloading = false,
): SettingsAction {
  const state = status?.state ?? 'idle'
  if (installing || state === 'installing') return 'installing'
  if (state === 'downloaded' && status?.availableVersion) return 'install'
  if (downloading || state === 'downloading') return 'downloading'
  if (checking || state === 'checking') return 'checking'
  if (state === 'available' && status?.availableVersion) return 'available'
  return 'check'
}

/** The settings card keeps its own explanation for every outcome. */
export type SettingsHint =
  | 'action' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing'
  | 'unsupported' | 'check-unavailable' | 'check-rejected' | 'download-failed' | 'install-failed'

export function settingsHintFor(status: UpdateStatus | null, checkError: boolean): SettingsHint {
  if (status && status.supported === false) return 'unsupported'
  const state = status?.state ?? 'idle'
  if (state === 'error' || checkError) {
    const kind = status?.errorKind
    if (kind === 'unsupported') return 'unsupported'
    // Background checks and transfers fail silently on the settings card just as
    // they do in result notices; only a person-initiated attempt surfaces an error.
    if (!checkError && status?.explicit !== true) return 'action'
    if (kind === 'check-rejected') return 'check-rejected'
    if (kind === 'download-failed') return 'download-failed'
    if (kind === 'install-failed') return 'install-failed'
    return 'check-unavailable'
  }
  if (state === 'checking') return 'checking'
  if (state === 'downloading') return 'downloading'
  if (state === 'installing') return 'installing'
  if (state === 'downloaded' && status?.availableVersion) return 'ready'
  if (state === 'available' && status?.availableVersion) return 'available'
  return 'action'
}
