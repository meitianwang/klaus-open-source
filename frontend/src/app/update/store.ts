// The one owner of update UI state. The host owns the transfer; this store owns
// only the person's choices about how it is presented: which offer they
// postponed, and whether a download or install request is in flight. Every
// surface (settings card, persistent sidebar card, installation overlay) reads
// this same snapshot, so no two surfaces can disagree about the phase.
import {
  DISMISS_STORAGE_KEY, initialNoticeState, isDismissed, noticeFor,
  parseDismissRecord, shouldShowStaleDownloadedReminder, STALE_DOWNLOAD_REMINDER_DELAY_MS,
  STALE_REMINDER_STORAGE_KEY, surfacesFor,
  type DismissRecord, type NoticeState, type UpdateNotice, type UpdateStatus, type UpdateSurfaces,
} from './model'
import {
  ANNOUNCEMENT_DISMISSED_KEY, evaluateMinVersion, isSoftMinVersionDismissed,
  MIN_VERSION_SOFT_DISMISSED_KEY, parseClientConfigNotice,
  type ClientAnnouncement, type MinVersionStatus, type ParsedClientConfigNotice,
} from './client-config'

export interface UpdateInstallConfirmation {
  requestId: string
  version: string
  activeSessionCount: number
  activeCronCount?: number
}

export interface UpdateSnapshot {
  status: UpdateStatus | null
  surfaces: UpdateSurfaces
  /** A download was requested and the host has not started transferring yet. */
  downloadRequested: boolean
  /** An install was accepted and the hand-off has not reached the host yet. */
  installRequested: boolean
  /** Host-parked pre-install confirmation waiting for the user's decision. */
  pendingConfirmation: UpdateInstallConfirmation | null
  /** Live control-plane notice config (never cached on disk, so offline launches stay unblocked). */
  clientConfig: ParsedClientConfigNotice | null
  /** Evaluated minimum-version state for the running build. */
  minVersion: MinVersionStatus
  /** True when a soft minimum-version banner should be displayed. */
  minVersionSoftVisible: boolean
  /** True when a hard minimum-version gate modal should block work until updated. */
  minVersionHardVisible: boolean
  /** Active control-plane announcement that has not been dismissed by `id`. */
  announcement: ClientAnnouncement | null
  /** One-time explicit reminder when lagging >= 2 versions with a download sitting >= 48h. */
  staleReadyReminder: boolean
}

type Listener = () => void

interface UpdaterBridge {
  status?: () => Promise<UpdateStatus>
  check?: (args?: { explicit?: boolean; download?: boolean }) => Promise<UpdateStatus>
  install?: () => Promise<{ ok?: boolean; error?: string; cancelled?: boolean }>
  answerInstallConfirm?: (requestId: string, confirmed: boolean) => Promise<unknown>
}
interface AuthBridge {
  clientConfig?: () => Promise<unknown>
}
interface AppBridge {
  openExternal?: (url: string) => Promise<unknown>
}
interface HostApi {
  updater?: UpdaterBridge
  auth?: AuthBridge
  app?: AppBridge
  on?: {
    updaterStatus?: (cb: (status: UpdateStatus | null) => void) => unknown
    updaterConfirmInstall?: (cb: (request: UpdateInstallConfirmation) => void) => unknown
    updaterConfirmInstallCancelled?: (cb: (event: { requestId?: string }) => void) => unknown
    klausAuthUpdated?: (cb: (payload: { user: unknown }) => void) => unknown
    appPreferencesChanged?: (cb: (payload: { key?: string }) => void) => unknown
  }
}
/** The toast and translation helpers are window globals, not bridge members. */
interface NoticeApi {
  showToast?: (message: string, options?: { tone?: string }) => void
  tt?: (key: string) => string
}

function host(): HostApi {
  if (typeof window === 'undefined') return {}
  return (window as unknown as { klaus?: HostApi }).klaus ?? {}
}

function notices(): NoticeApi {
  if (typeof window === 'undefined') return {}
  return window as unknown as NoticeApi
}

function translate(key: string): string {
  return notices().tt?.(key) ?? key
}

const CLIENT_CONFIG_REFRESH_MS = 15 * 60 * 1000
const STALE_TIMER_SLICE_MS = 30 * 60 * 1000

const listeners = new Set<Listener>()
let status: UpdateStatus | null = null
let dismissedRecord: DismissRecord | null = null
let clientConfig: ParsedClientConfigNotice | null = null
let dismissedAnnouncementId: string | null = null
let dismissedSoftMinVersion: DismissRecord | null = null
let acknowledgedStaleVersion: string | null = null
let downloadRequested = false
let installRequested = false
let pendingConfirmation: UpdateInstallConfirmation | null = null
let lastPhase = ''
let noticeState: NoticeState = initialNoticeState()
let snapshot: UpdateSnapshot = {
  status: null,
  surfaces: surfacesFor({ status: null, dismissed: false, installRequested: false }),
  downloadRequested: false,
  installRequested: false,
  pendingConfirmation: null,
  clientConfig: null,
  minVersion: { kind: 'none' },
  minVersionSoftVisible: false,
  minVersionHardVisible: false,
  announcement: null,
  staleReadyReminder: false,
}

function storage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}

function writeDismiss(record: DismissRecord | null): void {
  dismissedRecord = record
  const store = storage()
  if (!store) return
  try {
    if (record) store.setItem(DISMISS_STORAGE_KEY, JSON.stringify(record))
    else store.removeItem(DISMISS_STORAGE_KEY)
  } catch { /* Blocked storage only costs the quiet window, never the transfer. */ }
}

function writeSoftMinVersionDismiss(record: DismissRecord | null): void {
  dismissedSoftMinVersion = record
  const store = storage()
  if (!store) return
  try {
    if (record) store.setItem(MIN_VERSION_SOFT_DISMISSED_KEY, JSON.stringify(record))
    else store.removeItem(MIN_VERSION_SOFT_DISMISSED_KEY)
  } catch { /* Blocked storage only costs the quiet window. */ }
}

function writeDismissedAnnouncement(id: string | null): void {
  dismissedAnnouncementId = id
  const store = storage()
  if (!store) return
  try {
    if (id) store.setItem(ANNOUNCEMENT_DISMISSED_KEY, id)
    else store.removeItem(ANNOUNCEMENT_DISMISSED_KEY)
  } catch { /* Blocked storage only costs the dismissal record. */ }
}

function writeAcknowledgedStaleVersion(version: string | null): void {
  acknowledgedStaleVersion = version
  const store = storage()
  if (!store) return
  try {
    if (version) store.setItem(STALE_REMINDER_STORAGE_KEY, version)
    else store.removeItem(STALE_REMINDER_STORAGE_KEY)
  } catch { /* Blocked storage only costs the dedup record. */ }
}

function dismissedNow(): boolean {
  return isDismissed(dismissedRecord, status?.availableVersion, Date.now())
}

function rebuild(): void {
  const now = Date.now()
  const surfaces = surfacesFor({ status, dismissed: dismissedNow(), installRequested })
  const minVersion = evaluateMinVersion(status?.currentVersion, clientConfig)
  const minVersionHardVisible = minVersion.kind === 'hard' && !surfaces.installingOverlay
  const minVersionSoftVisible = minVersion.kind === 'soft'
    && !minVersionHardVisible
    && !surfaces.installingOverlay
    && !isSoftMinVersionDismissed(dismissedSoftMinVersion, minVersion.minVersion, now)
  const rawAnnouncement = clientConfig?.announcement ?? null
  const announcement = rawAnnouncement && rawAnnouncement.id !== dismissedAnnouncementId
    ? rawAnnouncement
    : null
  const staleReadyReminder = shouldShowStaleDownloadedReminder({
    status,
    now,
    acknowledgedVersion: acknowledgedStaleVersion,
    installRequested,
    hardBlockActive: minVersionHardVisible,
  })
  snapshot = {
    status,
    surfaces,
    downloadRequested,
    installRequested,
    pendingConfirmation,
    clientConfig,
    minVersion,
    minVersionSoftVisible,
    minVersionHardVisible,
    announcement,
    staleReadyReminder,
  }
}

function emit(): void {
  rebuild()
  for (const listener of Array.from(listeners)) listener()
}

function fill(template: string, values: Record<string, string>): string {
  let text = template
  for (const [name, value] of Object.entries(values)) text = text.split(`{${name}}`).join(value)
  return text
}

function showNotice(notice: UpdateNotice): void {
  const toast = notices().showToast
  if (notice.kind === 'up-to-date') {
    toast?.(fill(translate('update_check_up_to_date'), { version: notice.version }), { tone: 'success' })
    return
  }
  const key = notice.failure === 'check-rejected' ? 'update_check_rejected'
    : notice.failure === 'download-failed' ? 'update_download_failed'
      : notice.failure === 'install-failed' ? 'update_install_failed'
        : notice.failure === 'unsupported' ? 'updates_unavailable'
          : 'update_check_unavailable'
  toast?.(translate(key), { tone: 'danger' })
}

/** Applies one host push: phase transitions reset in-flight flags, ticks do not. */
export function applyUpdateStatus(next: UpdateStatus | null): void {
  const previousPhase = lastPhase
  status = next
  const phase = `${next?.state ?? 'idle'}|${next?.availableVersion ?? ''}`
  lastPhase = phase
  if (phase !== previousPhase) {
    // Starting a download or running an explicit check clears a prior postpone
    // so the finished transfer can present its install action in the sidebar.
    if (next?.state === 'downloading' || (next?.explicit === true && next?.state === 'checking')) {
      writeDismiss(null)
    }
    if (next?.state !== 'available') downloadRequested = false
    // The hand-off is over once the host reports any new phase, including the
    // failure that replaces it.
    if (next?.state !== 'downloaded') {
      installRequested = false
      pendingConfirmation = null
    }
  }
  const notice = noticeFor(next ?? {}, noticeState)
  emit()
  scheduleStaleReminderTimer()
  if (notice) showNotice(notice)
}

export function applyClientConfig(raw: unknown): void {
  const parsed = parseClientConfigNotice(raw)
  if (!parsed) return
  clientConfig = parsed
  emit()
}

export async function refreshClientConfig(): Promise<ParsedClientConfigNotice | null> {
  const fetcher = host().auth?.clientConfig
  if (!fetcher) return null
  try {
    const raw = await fetcher()
    const parsed = parseClientConfigNotice(raw)
    if (parsed) {
      clientConfig = parsed
      emit()
    }
    return parsed
  } catch {
    return null
  }
}

export function dismissAnnouncement(): void {
  const id = clientConfig?.announcement?.id
  if (!id) return
  writeDismissedAnnouncement(id)
  emit()
}

export function dismissSoftMinVersion(): void {
  if (snapshot.minVersion.kind !== 'soft') return
  writeSoftMinVersionDismiss({ version: snapshot.minVersion.minVersion, timestamp: Date.now() })
  emit()
}

export function dismissStaleReadyReminder(): void {
  const version = status?.availableVersion
  if (!version) return
  writeAcknowledgedStaleVersion(version)
  clearStaleReminderTimer()
  emit()
}

export function openExternalNoticeUrl(url: string): void {
  const opener = host().app?.openExternal
  if (opener) {
    void opener(url).catch(() => {})
  }
}

export function updateSnapshot(): UpdateSnapshot { return snapshot }

export function subscribeUpdate(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Postpone this offer: the sidebar card stands down, and the same version stays
 * quiet until its window expires, the person checks again, or a download begins.
 */
export function deferUpdate(): void {
  const version = status?.availableVersion
  if (version) writeDismiss({ version, timestamp: Date.now() })
  emit()
}

export function clearPostponedUpdate(): void {
  if (!dismissedRecord) return
  writeDismiss(null)
  emit()
}

/**
 * A person asking for a check clears any postponed offer first: asking again is
 * an explicit request to hear about the update they previously postponed.
 */
export async function checkForUpdate(): Promise<UpdateStatus | null> {
  const api = host().updater
  if (!api?.check) return null
  writeDismiss(null)
  const next = await api.check({ explicit: true })
  applyUpdateStatus(next ?? null)
  return next ?? null
}

/**
 * Explicitly download an available offer when automatic downloads are turned off.
 */
export async function downloadUpdate(): Promise<UpdateStatus | null> {
  const api = host().updater
  if (!api?.check || downloadRequested || installRequested) return null
  writeDismiss(null)
  downloadRequested = true
  emit()
  try {
    const next = await api.check({ explicit: true, download: true })
    downloadRequested = false
    applyUpdateStatus(next ?? null)
    return next ?? null
  } catch (error) {
    downloadRequested = false
    emit()
    throw error
  }
}

/**
 * Ask the host to install. A successful hand-off quits this process, so the
 * pending state is only cleared when the attempt is refused or throws.
 */
export async function installUpdate(): Promise<{ ok?: boolean; error?: string; cancelled?: boolean }> {
  const api = host()
  if (!api.updater?.install || installRequested) return { ok: false, error: 'update_operation_in_progress' }
  installRequested = true
  emit()
  try {
    const result = await api.updater.install() ?? { ok: false }
    if (result.ok === false) {
      installRequested = false
      emit()
      if (!result.cancelled) {
        notices().showToast?.(translate(result.error === 'update_install_modified_app' ? 'update_install_modified_app' : 'update_install_failed'), { tone: 'danger' })
      }
    }
    return result
  } catch (error) {
    installRequested = false
    emit()
    notices().showToast?.(translate('update_install_failed'), { tone: 'danger' })
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function presentInstallConfirmation(request: UpdateInstallConfirmation | null): void {
  if (!request || typeof request.requestId !== 'string' || !request.requestId.trim()) {
    if (!pendingConfirmation) return
    pendingConfirmation = null
    emit()
    return
  }
  const activeCronCount = Math.max(0, Math.floor(Number(request.activeCronCount) || 0))
  pendingConfirmation = {
    requestId: request.requestId,
    version: String(request.version ?? ''),
    activeSessionCount: Math.max(1, Math.floor(Number(request.activeSessionCount) || 1)),
    ...(activeCronCount > 0 ? { activeCronCount } : {}),
  }
  emit()
}

export function dismissInstallConfirmation(requestId?: string): void {
  if (!pendingConfirmation) return
  if (requestId && pendingConfirmation.requestId !== requestId) return
  pendingConfirmation = null
  emit()
}

export function respondInstallConfirmation(confirmed: boolean): void {
  const current = pendingConfirmation
  if (!current) return
  pendingConfirmation = null
  if (confirmed) installRequested = true
  emit()
  void host().updater?.answerInstallConfirm?.(current.requestId, confirmed).catch(() => {})
}

let started = false
let unsubscribeHost: Array<() => void> = []
let clientConfigTimer: ReturnType<typeof setInterval> | null = null
let staleReminderTimer: ReturnType<typeof setTimeout> | null = null

function clearStaleReminderTimer(): void {
  if (staleReminderTimer !== null) {
    clearTimeout(staleReminderTimer)
    staleReminderTimer = null
  }
}

function scheduleStaleReminderTimer(): void {
  clearStaleReminderTimer()
  if (typeof window === 'undefined' || !started) return
  if (!status || status.supported === false || status.state !== 'downloaded') return
  const available = status.availableVersion
  const downloadedAt = status.downloadedAt
  if (!available || acknowledgedStaleVersion === available) return
  if (typeof downloadedAt !== 'number' || !Number.isFinite(downloadedAt) || downloadedAt <= 0) return
  const remaining = downloadedAt + STALE_DOWNLOAD_REMINDER_DELAY_MS - Date.now()
  if (remaining <= 0) return
  const delay = Math.min(remaining + 250, STALE_TIMER_SLICE_MS)
  staleReminderTimer = setTimeout(() => {
    staleReminderTimer = null
    emit()
    scheduleStaleReminderTimer()
  }, delay)
}

/** Boot once per renderer: read the current status, then follow host pushes. */
export function startUpdateNotices(): void {
  if (started || typeof window === 'undefined') return
  started = true
  const store = storage()
  dismissedRecord = parseDismissRecord(store?.getItem(DISMISS_STORAGE_KEY))
  dismissedSoftMinVersion = parseDismissRecord(store?.getItem(MIN_VERSION_SOFT_DISMISSED_KEY))
  dismissedAnnouncementId = store?.getItem(ANNOUNCEMENT_DISMISSED_KEY) || null
  acknowledgedStaleVersion = store?.getItem(STALE_REMINDER_STORAGE_KEY) || null
  const api = host()
  void api.updater?.status?.().then(next => applyUpdateStatus(next ?? null)).catch(() => {})
  void refreshClientConfig()
  clientConfigTimer = setInterval(() => { void refreshClientConfig() }, CLIENT_CONFIG_REFRESH_MS)
  const pushSubs = [
    api.on?.updaterStatus?.(next => applyUpdateStatus(next ?? null)),
    api.on?.updaterConfirmInstall?.(request => presentInstallConfirmation(request ?? null)),
    api.on?.updaterConfirmInstallCancelled?.(event => dismissInstallConfirmation(event?.requestId)),
    api.on?.klausAuthUpdated?.(() => { void refreshClientConfig() }),
    api.on?.appPreferencesChanged?.(payload => {
      if (payload?.key === 'server_region') void refreshClientConfig()
    }),
  ]
  unsubscribeHost = pushSubs.filter((sub): sub is () => void => typeof sub === 'function')
}

/** Test seam: drops all presentation state without touching the host. */
export function resetUpdateNotices(): void {
  for (const unsubscribe of unsubscribeHost) unsubscribe()
  unsubscribeHost = []
  if (clientConfigTimer !== null) {
    clearInterval(clientConfigTimer)
    clientConfigTimer = null
  }
  clearStaleReminderTimer()
  started = false
  status = null
  dismissedRecord = null
  clientConfig = null
  dismissedAnnouncementId = null
  dismissedSoftMinVersion = null
  acknowledgedStaleVersion = null
  downloadRequested = false
  installRequested = false
  pendingConfirmation = null
  lastPhase = ''
  noticeState = initialNoticeState()
  listeners.clear()
  rebuild()
}
