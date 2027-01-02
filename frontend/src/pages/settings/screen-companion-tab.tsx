import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DropdownSelect, type DropdownSelectItem } from '../../components/DropdownSelect'
import { useT } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { acceleratorFromKeyboardEvent } from '../../app/keybindings/capture'
import { formatShortcutBadge } from '../../quick-input-helpers'
import {
  getComputerUseSettingsApi,
  getHostPlatform,
  getKeymapSettingsApi,
  getKlausEventsApi,
  getSystemPermissionsApi,
  type BorrowedLauncherSource,
  type CompanionDefaultInput,
  type CompanionPermissionKey,
  type ComputerUseWorkspaceOptionsPatch,
  type LocalSpeechVoiceOption,
  type ShortcutConflictRow,
} from '../../types/klaus-api'
import { SettingsPage } from './kv'
import { StorageButton } from './storage-dialog'
import styles from './screen-companion.module.css'

type RecordableCompanionSlot = 'screenCompanion' | 'screenCompanionStop'

const REQUIRED_PERMISSIONS: readonly CompanionPermissionKey[] = [
  'screenRecording',
  'accessibility',
  'microphone',
]

interface MinimalCompanionSettings {
  companionEnabled: boolean
  managedDisabled: boolean
  companionVoiceReply: boolean
  companionVoiceName: string
  companionDefaultInput: CompanionDefaultInput
  companionAutoVoice: boolean
  keepActiveOnHide: boolean
}

function formatLocalVoiceOptionLabel(voice: LocalSpeechVoiceOption): string {
  const name = voice.name.trim()
  const locale = voice.locale.trim().replace(/_/g, '-')
  if (!locale || name.includes('(') || name.includes('（')) return name
  return `${name} (${locale})`
}

function normalizeDefaultInput(value: unknown): CompanionDefaultInput {
  return value === 'text' ? 'text' : 'voice'
}

function parseMinimalCompanionSettings(raw: unknown): MinimalCompanionSettings {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid screen companion settings')
  }
  const envelope = raw as Record<string, unknown>
  if (envelope.ok === false) {
    throw new Error(typeof envelope.error === 'string' ? envelope.error : 'Invalid screen companion settings')
  }
  const value = (
    envelope.settings && typeof envelope.settings === 'object'
      ? envelope.settings
      : envelope
  ) as Record<string, unknown>

  const managedDisabled = value.managedDisabled === true
  const fallbackCompanion = value.enabled !== false && !managedDisabled
  return {
    companionEnabled: typeof value.companionEnabled === 'boolean' ? value.companionEnabled : fallbackCompanion,
    managedDisabled,
    companionVoiceReply: value.companionVoiceReply === true,
    companionVoiceName: typeof value.companionVoiceName === 'string' ? value.companionVoiceName.trim() : '',
    companionDefaultInput: normalizeDefaultInput(value.companionDefaultInput),
    companionAutoVoice: typeof value.companionAutoVoice === 'boolean' ? value.companionAutoVoice : true,
    keepActiveOnHide: typeof value.keepActiveOnHide === 'boolean' ? value.keepActiveOnHide : true,
  }
}

function formatLauncherLabel(source: string): string {
  const lower = source.toLowerCase()
  if (lower === 'raycast') return 'Raycast'
  if (lower === 'alfred') return 'Alfred'
  if (lower === 'spotlight') return 'Spotlight'
  if (lower === 'claude') return 'Claude'
  return source
}

function permissionLabelKey(key: CompanionPermissionKey): string {
  if (key === 'screenRecording') return 'screen_companion_permission_screen'
  if (key === 'accessibility') return 'screen_companion_permission_accessibility'
  return 'screen_companion_permission_microphone'
}

export function ScreenCompanionSettingsTab() {
  const t = useT()
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [companionEnabled, setCompanionEnabled] = useState(true)
  const [managedDisabled, setManagedDisabled] = useState(false)
  const [companionVoiceReply, setCompanionVoiceReply] = useState(false)
  const [companionVoiceName, setCompanionVoiceName] = useState('')
  const [localVoices, setLocalVoices] = useState<LocalSpeechVoiceOption[]>([])
  const [companionDefaultInput, setCompanionDefaultInput] = useState<CompanionDefaultInput>('voice')
  const [companionAutoVoice, setCompanionAutoVoice] = useState(true)
  const [keepActiveOnHide, setKeepActiveOnHide] = useState(true)

  const [missingPermissions, setMissingPermissions] = useState<CompanionPermissionKey[]>([])
  const [shortcutStates, setShortcutStates] = useState<ShortcutConflictRow[]>([])
  const [borrowedSources, setBorrowedSources] = useState<BorrowedLauncherSource[]>([])
  const [borrowBusy, setBorrowBusy] = useState(false)
  const [recordingSlot, setRecordingSlot] = useState<RecordableCompanionSlot | null>(null)

  const alive = useRef(true)
  const revision = useRef(0)
  const pendingSavesRef = useRef(0)
  const inFlightKeysRef = useRef<Set<keyof MinimalCompanionSettings>>(new Set())
  const settingsSnapshotRef = useRef<MinimalCompanionSettings>({
    companionEnabled: true,
    managedDisabled: false,
    companionVoiceReply: false,
    companionVoiceName: '',
    companionDefaultInput: 'voice',
    companionAutoVoice: true,
    keepActiveOnHide: true,
  })

  const applyMinimalPatch = useCallback((patch: Partial<MinimalCompanionSettings>) => {
    settingsSnapshotRef.current = { ...settingsSnapshotRef.current, ...patch }
    if (patch.companionEnabled !== undefined) setCompanionEnabled(patch.companionEnabled)
    if (patch.managedDisabled !== undefined) setManagedDisabled(patch.managedDisabled)
    if (patch.companionVoiceReply !== undefined) setCompanionVoiceReply(patch.companionVoiceReply)
    if (patch.companionVoiceName !== undefined) setCompanionVoiceName(patch.companionVoiceName)
    if (patch.companionDefaultInput !== undefined) setCompanionDefaultInput(patch.companionDefaultInput)
    if (patch.companionAutoVoice !== undefined) setCompanionAutoVoice(patch.companionAutoVoice)
    if (patch.keepActiveOnHide !== undefined) setKeepActiveOnHide(patch.keepActiveOnHide)
  }, [])

  const applySettings = useCallback((next: MinimalCompanionSettings) => {
    settingsSnapshotRef.current = next
    setCompanionEnabled(next.companionEnabled)
    setManagedDisabled(next.managedDisabled)
    setCompanionVoiceReply(next.companionVoiceReply)
    setCompanionVoiceName(next.companionVoiceName)
    setCompanionDefaultInput(next.companionDefaultInput)
    setCompanionAutoVoice(next.companionAutoVoice)
    setKeepActiveOnHide(next.keepActiveOnHide)
  }, [])

  const checkSystemPermissions = useCallback(async () => {
    const permsApi = getSystemPermissionsApi()
    if (!permsApi || typeof permsApi.check !== 'function') {
      if (alive.current) setMissingPermissions([])
      return
    }
    try {
      const res = await permsApi.check()
      if (!alive.current) return
      if (!res || res.supported === false || !res.permissions) {
        setMissingPermissions([])
        return
      }
      const missing = REQUIRED_PERMISSIONS.filter(key => {
        const status = res.permissions?.[key]
        return typeof status === 'string' && status !== 'granted'
      })
      setMissingPermissions(missing)
    } catch {
      if (alive.current) setMissingPermissions([])
    }
  }, [])

  const loadShortcuts = useCallback(async () => {
    const client = getComputerUseSettingsApi()
    if (!client || typeof client.shortcutConflicts !== 'function') return
    try {
      const res = await client.shortcutConflicts()
      if (!alive.current) return
      if (Array.isArray(res)) {
        setShortcutStates(res)
        return
      }
      if (Array.isArray(res?.states)) {
        setShortcutStates(res.states)
      }
      if (Array.isArray(res?.borrowed)) {
        const valid = res.borrowed
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map(item => item.toLowerCase())
          .filter((src): src is BorrowedLauncherSource =>
            src === 'raycast' || src === 'alfred' || src === 'spotlight' || src === 'claude',
          )
        setBorrowedSources(valid)
      }
    } catch {
      /* best effort */
    }
  }, [])

  const loadVoices = useCallback(async () => {
    const client = getComputerUseSettingsApi()
    if (!client || typeof client.listVoices !== 'function') return
    try {
      const res = await client.listVoices()
      if (!alive.current) return
      if (Array.isArray(res?.voices)) {
        const cleaned = res.voices
          .filter(
            (item): item is LocalSpeechVoiceOption =>
              Boolean(item && typeof item.name === 'string' && item.name.trim()),
          )
          .map(item => ({
            name: item.name.trim(),
            locale: typeof item.locale === 'string' ? item.locale.trim() : '',
          }))
        setLocalVoices(cleaned)
      }
    } catch {
      /* best effort: keep system default option available */
    }
  }, [])

  const silentRefreshSettings = useCallback(async () => {
    if (!alive.current || pendingSavesRef.current > 0) return
    const client = getComputerUseSettingsApi()
    if (!client || typeof client.get !== 'function') return
    const start = revision.current
    try {
      const next = parseMinimalCompanionSettings(await client.get())
      if (alive.current && pendingSavesRef.current === 0 && revision.current === start) {
        applySettings(next)
        setError(false)
        setLoaded(true)
      }
    } catch {
      /* keep current optimistic state on background refresh error */
    }
  }, [applySettings])

  const load = useCallback(async () => {
    const client = getComputerUseSettingsApi()
    const start = ++revision.current
    setError(false)
    setLoaded(false)
    try {
      if (!client) throw new Error('Screen companion settings unavailable')
      const next = parseMinimalCompanionSettings(await client.get())
      if (alive.current && revision.current === start) {
        applySettings(next)
        setLoaded(true)
        void Promise.all([checkSystemPermissions(), loadShortcuts(), loadVoices()])
      }
    } catch {
      if (alive.current) setError(true)
    }
  }, [applySettings, checkSystemPermissions, loadShortcuts, loadVoices])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
      revision.current++
    }
  }, [load])

  useEffect(() => {
    const events = getKlausEventsApi()
    const unsubRealtime = events?.screenCompanionRealtimeSessionUpdate?.(() => {
      void silentRefreshSettings()
    })
    const unsubKeymap = events?.keymapChanged?.(() => {
      void loadShortcuts()
    })
    const onComputerUseSettingsChanged = () => {
      void silentRefreshSettings()
    }
    const onWindowFocus = () => {
      void checkSystemPermissions()
      void loadShortcuts()
    }
    window.addEventListener('klaus:computer-use-settings-changed', onComputerUseSettingsChanged)
    window.addEventListener('focus', onWindowFocus)
    return () => {
      unsubRealtime?.()
      unsubKeymap?.()
      window.removeEventListener('klaus:computer-use-settings-changed', onComputerUseSettingsChanged)
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [checkSystemPermissions, loadShortcuts, silentRefreshSettings])

  useEffect(() => {
    if (missingPermissions.length === 0) return
    const timer = window.setInterval(() => {
      void checkSystemPermissions()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [checkSystemPermissions, missingPermissions.length])

  const commitWorkspacePatch = useCallback(async (
    patch: Partial<MinimalCompanionSettings> & ComputerUseWorkspaceOptionsPatch,
  ) => {
    const client = getComputerUseSettingsApi()
    if (!loaded || error || typeof client?.setWorkspaceOptions !== 'function') return
    const patchKeys = Object.keys(patch) as Array<keyof MinimalCompanionSettings>
    if (!patchKeys.length || patchKeys.some(key => inFlightKeysRef.current.has(key))) return

    const previousPatch: Partial<MinimalCompanionSettings> = {}
    for (const key of patchKeys) {
      ;(previousPatch as Record<string, unknown>)[key] = settingsSnapshotRef.current[key]
      inFlightKeysRef.current.add(key)
    }
    applyMinimalPatch(patch)
    pendingSavesRef.current += 1
    const writeTag = ++revision.current

    try {
      const result = await client.setWorkspaceOptions(patch)
      if (result?.ok === false) {
        throw new Error(typeof result.error === 'string' && result.error.trim() ? result.error.trim() : '')
      }
      if (alive.current && result?.settings) {
        const persisted = parseMinimalCompanionSettings(result.settings)
        if (revision.current === writeTag) {
          applySettings(persisted)
        } else {
          const persistedPatch: Partial<MinimalCompanionSettings> = {}
          for (const key of patchKeys) {
            ;(persistedPatch as Record<string, unknown>)[key] = persisted[key]
          }
          applyMinimalPatch(persistedPatch)
        }
      }
      if (alive.current && patch.companionEnabled !== undefined) {
        void loadShortcuts()
      }
    } catch (err) {
      if (alive.current) {
        applyMinimalPatch(previousPatch)
        const detail = err instanceof Error && err.message.trim() ? err.message.trim() : ''
        showToast(detail || t('settings_failed'), { tone: 'danger' })
      }
    } finally {
      for (const key of patchKeys) inFlightKeysRef.current.delete(key)
      pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
    }
  }, [applyMinimalPatch, applySettings, error, loadShortcuts, loaded, t])

  const applyCapturedShortcut = useCallback(async (slot: RecordableCompanionSlot, accelerator: string) => {
    const client = getComputerUseSettingsApi()
    const keymap = getKeymapSettingsApi()
    const prevStates = shortcutStates
    setShortcutStates(current => {
      const exists = current.some(row => row.slot === slot)
      if (!exists) {
        return [...current, { slot, effective: accelerator, active: accelerator }]
      }
      return current.map(row =>
        row.slot === slot
          ? { ...row, effective: accelerator, active: accelerator, conflict: undefined, error: undefined }
          : row,
      )
    })

    try {
      if (typeof client?.applySafeShortcut === 'function') {
        const res = await client.applySafeShortcut(slot, accelerator)
        if (res?.ok === false) {
          throw new Error(res.error || t('settings_failed'))
        }
        showToast(t('computer_use_shortcut_conflict_applied').replace('{shortcut}', accelerator))
      } else if (typeof keymap?.set === 'function') {
        const commandId = slot === 'screenCompanion' ? 'toggleScreenCompanion' : 'stopScreenCompanion'
        await keymap.set(commandId, { type: 'set', accelerator })
        showToast(t('computer_use_shortcut_conflict_applied').replace('{shortcut}', accelerator))
      }
      await loadShortcuts()
    } catch (err) {
      if (alive.current) {
        setShortcutStates(prevStates)
        const message = err instanceof Error && err.message ? err.message : t('settings_failed')
        showToast(message, { tone: 'danger' })
      }
    }
  }, [loadShortcuts, shortcutStates, t])

  useEffect(() => {
    if (!recordingSlot) return
    const keymap = getKeymapSettingsApi()
    void keymap?.captureBegin?.()?.catch?.(() => {})

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return
      event.preventDefault()
      event.stopPropagation()

      if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        setRecordingSlot(null)
        return
      }

      const accelerator = acceleratorFromKeyboardEvent(event)
      if (accelerator == null) return

      const hasPrimaryModifier = event.metaKey || event.ctrlKey || event.altKey
      if (!hasPrimaryModifier) {
        showToast(t('screen_companion_shortcut_need_modifier'), { tone: 'danger' })
        return
      }

      const slot = recordingSlot
      setRecordingSlot(null)
      void applyCapturedShortcut(slot, accelerator)
    }

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.(`[data-record-shortcut="${recordingSlot}"]`)) return
      setRecordingSlot(null)
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('mousedown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('mousedown', onPointerDown, true)
      void keymap?.captureEnd?.()?.catch?.(() => {})
    }
  }, [applyCapturedShortcut, recordingSlot, t])

  const openCompanionBar = async () => {
    const client = getComputerUseSettingsApi()
    if (typeof client?.openCompanion !== 'function') return
    const res = await client.openCompanion()
    if (res?.ok === false && res?.error) {
      showToast(String(res.error), { tone: 'danger' })
    }
  }

  const openMissingPermissionSettings = async () => {
    const firstMissing = missingPermissions[0]
    if (!firstMissing) return
    const permsApi = getSystemPermissionsApi()
    if (typeof permsApi?.openSettings !== 'function') return
    await permsApi.openSettings(firstMissing)
  }

  const hostPlatform = getHostPlatform()
  const isMac = typeof hostPlatform === 'string' && hostPlatform
    ? hostPlatform === 'darwin'
    : (typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || ''))
  const isZh = t('screen_companion_title') === '屏幕协作'
  const autoListen = companionDefaultInput === 'voice' && companionAutoVoice

  const companionShortcut = shortcutStates.find(row => row.slot === 'screenCompanion')
  const stopShortcut = shortcutStates.find(row => row.slot === 'screenCompanionStop')
  const activeConflicts = shortcutStates.filter(
    row => (row.slot === 'screenCompanion' || row.slot === 'screenCompanionStop') && Boolean(row.conflict),
  )

  const formattedSummonShortcut = formatShortcutBadge(
    companionShortcut?.effective || companionShortcut?.active || 'Alt+Space',
    isMac,
  )
  const formattedStopShortcut = formatShortcutBadge(
    stopShortcut?.effective || stopShortcut?.active || 'CommandOrControl+Shift+.',
    isMac,
  )

  const missingPermissionText = missingPermissions
    .map(key => t(permissionLabelKey(key)))
    .join(isZh ? '、' : ', ')

  const systemDefaultVoiceLabel = t('screen_companion_voice_name_system_default')
  const voiceOptions = useMemo<DropdownSelectItem[]>(() => {
    const items: DropdownSelectItem[] = [{ value: '', label: systemDefaultVoiceLabel }]
    const seen = new Set<string>([''])
    if (companionVoiceName && !localVoices.some(v => v.name === companionVoiceName)) {
      items.push({ value: companionVoiceName, label: companionVoiceName })
      seen.add(companionVoiceName)
    }
    for (const voice of localVoices) {
      if (seen.has(voice.name)) continue
      seen.add(voice.name)
      items.push({ value: voice.name, label: formatLocalVoiceOptionLabel(voice) })
    }
    return items
  }, [companionVoiceName, localVoices, systemDefaultVoiceLabel])

  return (
    <SettingsPage
      title={t('screen_companion_title')}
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
      {missingPermissions.length > 0 && (
        <div
          id="screen-companion-permission-banner"
          className={styles.permissionBanner}
          data-missing-permissions={missingPermissions.join(',')}
        >
          <div className={styles.permissionRow}>
            <p className={styles.permissionLabel}>
              <span className={styles.statusDotWarn} aria-hidden="true" />
              <span>{t('screen_companion_permissions_missing').replace('{items}', missingPermissionText)}</span>
            </p>
            <StorageButton
              id="screen-companion-grant-permissions"
              tone="outline"
              onClick={() => void openMissingPermissionSettings()}
            >
              {t('screen_companion_permissions_grant')}
            </StorageButton>
          </div>
        </div>
      )}

      <div className={styles.card} data-companion-card="switches">
        <div className={styles.row}>
          <p id="screen-companion-enable-title" className={styles.rowTitle}>
            {t('screen_companion_enable_title')}
          </p>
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
              void commitWorkspacePatch({ companionEnabled: !companionEnabled })
            }}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>

        <div className={`${styles.row} ${styles.divider}`}>
          <p id="screen-companion-voice-reply-title" className={styles.rowTitle}>
            {t('screen_companion_voice_reply_title')}
          </p>
          <button
            type="button"
            id="screen-companion-voice-reply"
            role="switch"
            data-companion-voice-reply="true"
            className={styles.switch}
            aria-labelledby="screen-companion-voice-reply-title"
            aria-checked={companionVoiceReply}
            disabled={!loaded || error}
            onClick={() => {
              void commitWorkspacePatch({ companionVoiceReply: !companionVoiceReply })
            }}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>

        {companionVoiceReply && (
          <div className={`${styles.row} ${styles.divider}`} data-companion-voice-name-row="true">
            <p id="screen-companion-voice-name-title" className={styles.rowTitle}>
              {t('screen_companion_voice_name_title')}
            </p>
            <div className={styles.rowActions}>
              <DropdownSelect
                id="screen-companion-voice-name-select"
                triggerId="screen-companion-voice-name"
                triggerStyle={{ minWidth: '188px' }}
                align="end"
                ariaLabelledBy="screen-companion-voice-name-title"
                value={companionVoiceName}
                items={voiceOptions}
                disabled={!loaded || error}
                onChange={nextVoice => {
                  void commitWorkspacePatch({ companionVoiceName: nextVoice })
                }}
              />
            </div>
          </div>
        )}

        <div className={`${styles.row} ${styles.divider}`} data-top-level-control="auto-voice">
          <p id="screen-companion-auto-voice-title" className={styles.rowTitle}>
            {t('screen_companion_auto_voice_title')}
          </p>
          <button
            type="button"
            id="screen-companion-auto-voice"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-auto-voice-title"
            aria-checked={autoListen}
            disabled={!loaded || error}
            onClick={() => {
              const next = !autoListen
              const nextInput: CompanionDefaultInput = next ? 'voice' : 'text'
              void commitWorkspacePatch({ companionDefaultInput: nextInput, companionAutoVoice: next })
            }}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>

        <div className={`${styles.row} ${styles.divider}`}>
          <p id="screen-companion-keep-active-title" className={styles.rowTitle}>
            {t('screen_companion_keep_active_title')}
          </p>
          <button
            type="button"
            id="screen-companion-keep-active"
            role="switch"
            className={styles.switch}
            aria-labelledby="screen-companion-keep-active-title"
            aria-checked={keepActiveOnHide}
            disabled={!loaded || error}
            onClick={() => {
              void commitWorkspacePatch({ keepActiveOnHide: !keepActiveOnHide })
            }}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div id="screen-companion-shortcut-display" className={styles.card} data-companion-card="shortcuts">
        <div className={styles.row} data-shortcut-row="screenCompanion">
          <p id="screen-companion-summon-shortcut-label" className={styles.rowTitle}>
            {t('screen_companion_shortcut_summon_title')}
          </p>
          <div className={styles.kbdGroup}>
            <button
              type="button"
              id="screen-companion-record-summon"
              data-record-shortcut="screenCompanion"
              data-klaus-shortcut-capture={recordingSlot === 'screenCompanion' ? 'true' : undefined}
              className={`${styles.kbdButton}${recordingSlot === 'screenCompanion' ? ` ${styles.kbdRecording}` : ''}`}
              aria-labelledby="screen-companion-summon-shortcut-label"
              aria-pressed={recordingSlot === 'screenCompanion'}
              disabled={!loaded || error}
              onClick={() => setRecordingSlot(prev => (prev === 'screenCompanion' ? null : 'screenCompanion'))}
            >
              <kbd className={styles.kbd} data-shortcut-kbd="screenCompanion">
                {recordingSlot === 'screenCompanion' ? t('screen_companion_shortcut_recording') : formattedSummonShortcut}
              </kbd>
            </button>
          </div>
        </div>

        <div className={`${styles.row} ${styles.divider}`} data-shortcut-row="screenCompanionStop">
          <p id="screen-companion-stop-shortcut-label" className={styles.rowTitle}>
            {t('screen_companion_shortcut_stop_title')}
          </p>
          <div className={styles.kbdGroup}>
            <button
              type="button"
              id="screen-companion-record-stop"
              data-record-shortcut="screenCompanionStop"
              data-klaus-shortcut-capture={recordingSlot === 'screenCompanionStop' ? 'true' : undefined}
              className={`${styles.kbdButton}${recordingSlot === 'screenCompanionStop' ? ` ${styles.kbdRecording}` : ''}`}
              aria-labelledby="screen-companion-stop-shortcut-label"
              aria-pressed={recordingSlot === 'screenCompanionStop'}
              disabled={!loaded || error}
              onClick={() => setRecordingSlot(prev => (prev === 'screenCompanionStop' ? null : 'screenCompanionStop'))}
            >
              <kbd className={styles.kbd} data-shortcut-kbd="screenCompanionStop">
                {recordingSlot === 'screenCompanionStop' ? t('screen_companion_shortcut_recording') : formattedStopShortcut}
              </kbd>
            </button>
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
            candidates.filter((src): src is BorrowedLauncherSource =>
              src === 'raycast' || src === 'alfred' || src === 'spotlight' || src === 'claude',
            ),
          )]
          return (
            <div
              key={row.slot}
              className={`${styles.row} ${styles.divider} ${styles.conflictRow}`}
              data-shortcut-conflict={row.slot}
            >
              <p className={styles.conflictLabel}>
                <span className={styles.statusDotWarn} aria-hidden="true" />
                <span>
                  {isZh
                    ? (row.conflict?.reasonZh || row.conflict?.reasonEn)
                    : (row.conflict?.reasonEn || row.conflict?.reasonZh)}
                </span>
              </p>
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
                        const client = getComputerUseSettingsApi()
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
                          await loadShortcuts()
                        } finally {
                          if (alive.current) setBorrowBusy(false)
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
                  <StorageButton
                    key={candidate}
                    tone="outline"
                    onClick={() => void applyCapturedShortcut(row.slot as RecordableCompanionSlot, candidate)}
                  >
                    {t('computer_use_shortcut_conflict_apply').replace('{shortcut}', formatShortcutBadge(candidate, isMac))}
                  </StorageButton>
                ))}
              </div>
            </div>
          )
        })}

        {isMac && borrowedSources.length > 0 && activeConflicts.length === 0 && (
          <div className={`${styles.row} ${styles.divider} ${styles.conflictRow}`} data-borrowed-shortcuts="true">
            <p className={styles.conflictLabel}>
              <span className={styles.statusDotWarn} aria-hidden="true" />
              <span>
                {t('screen_companion_shortcut_borrowed_title').replace(
                  '{sources}',
                  borrowedSources.map(formatLauncherLabel).join(isZh ? '、' : ', '),
                )}
              </span>
            </p>
            <div className={styles.rowActions}>
              <StorageButton
                tone="outline"
                disabled={borrowBusy}
                onClick={async () => {
                  const client = getComputerUseSettingsApi()
                  if (!client) return
                  setBorrowBusy(true)
                  try {
                    const res = await client.restoreShortcut?.()
                    if (res?.ok) {
                      setBorrowedSources([])
                      showToast(t('screen_companion_shortcut_restored_all_toast'))
                      await loadShortcuts()
                    }
                  } finally {
                    if (alive.current) setBorrowBusy(false)
                  }
                }}
              >
                {t('screen_companion_shortcut_restore_all')}
              </StorageButton>
            </div>
          </div>
        )}
      </div>
    </SettingsPage>
  )
}
