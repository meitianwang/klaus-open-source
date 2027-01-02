import { useCallback, useEffect, useRef, useState, type ClipboardEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  DEFAULT_NETWORK_PROXY_CONFIG,
  isNetworkProxyProtocol,
  normalizeProxyPort,
  parsePastedProxyInput,
  type LocalProxyCandidate,
  type NetworkProxyMode,
  type NetworkProxyProtocol,
  type NetworkProxySnapshot,
  type NetworkProxyTestResult,
  type NetworkProxyUpdatePatch,
  type SystemProxyDetection,
} from '../../../contracts/network-proxy-settings'
import { t as tt, useT } from '../i18n'
import styles from './login-proxy-dialog.module.css'

export interface NetworkProxyBridgeApi {
  get: () => Promise<NetworkProxySnapshot>
  set: (patch: NetworkProxyUpdatePatch) => Promise<NetworkProxySnapshot>
  detectSystem?: () => Promise<{ ok: true; system: SystemProxyDetection }>
  scanLocal?: () => Promise<{ ok: true; candidates: LocalProxyCandidate[] }>
  test?: (candidate?: Partial<NetworkProxyUpdatePatch>) => Promise<{ ok: true; result: NetworkProxyTestResult }>
}

function resolveNetworkProxyApi(): NetworkProxyBridgeApi | undefined {
  const win = window as unknown as {
    klaus?: { settings?: { networkProxy?: NetworkProxyBridgeApi } }
    settingsApi?: { networkProxy?: NetworkProxyBridgeApi }
  }
  return win.klaus?.settings?.networkProxy ?? win.settingsApi?.networkProxy
}

export function formatLoginProxyAddress(host: string, port: number | null): string {
  const trimmed = host.trim()
  if (!trimmed || !port) return ''
  const bracketed = trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed
  return `${bracketed}:${port}`
}

export function isLoginProxyActive(snapshot: Pick<NetworkProxySnapshot, 'config' | 'system'> | null | undefined): boolean {
  if (!snapshot) return false
  const { config, system } = snapshot
  if (config.mode === 'direct') return false
  if (config.mode === 'manual') {
    return Boolean(config.host.trim() && normalizeProxyPort(config.port) !== null)
  }
  return Boolean(system.detected || system.tunActive || system.pacEnabled)
}

export interface LoginProxyDraftInput {
  mode: NetworkProxyMode
  protocol: NetworkProxyProtocol
  address: string
  authEnabled: boolean
  username: string
  password: string
  clearPassword: boolean
}

export function buildLoginProxyPatch(
  draft: LoginProxyDraftInput,
): { ok: true; patch: NetworkProxyUpdatePatch } | { ok: false; errorKey: 'network_proxy_address_invalid' } {
  if (draft.mode === 'direct') {
    return { ok: true, patch: { mode: 'direct' } }
  }
  if (draft.mode === 'system') {
    return { ok: true, patch: { mode: 'system' } }
  }
  const parsed = parsePastedProxyInput(draft.address)
  const cleanHost = parsed?.host?.trim() ?? ''
  const validPort = parsed ? normalizeProxyPort(parsed.port) : null
  if (!parsed || !cleanHost || validPort === null) {
    return { ok: false, errorKey: 'network_proxy_address_invalid' }
  }
  const effectiveProtocol: NetworkProxyProtocol =
    parsed.protocol && isNetworkProxyProtocol(parsed.protocol) ? parsed.protocol : draft.protocol
  const hasInlineAuth = parsed.username !== undefined || parsed.password !== undefined
  const effectiveAuthEnabled = draft.authEnabled || hasInlineAuth
  const effectiveUsername = effectiveAuthEnabled
    ? (draft.username.trim() || parsed.username || '')
    : ''
  const effectivePassword = draft.password || parsed.password || ''

  const patch: NetworkProxyUpdatePatch = {
    mode: 'manual',
    protocol: effectiveProtocol,
    host: cleanHost,
    port: validPort,
    authEnabled: effectiveAuthEnabled,
    username: effectiveUsername,
    ...(draft.clearPassword
      ? { clearPassword: true }
      : effectiveAuthEnabled && effectivePassword.length > 0
        ? { password: effectivePassword }
        : {}),
  }
  return { ok: true, patch }
}

export interface LoginProxyDialogProps {
  api?: NetworkProxyBridgeApi
  initialSnapshot?: NetworkProxySnapshot | null
  onClose: () => void
  onSaved?: (snapshot: NetworkProxySnapshot) => void
}

export function LoginProxyDialog({
  api = resolveNetworkProxyApi(),
  initialSnapshot = null,
  onClose,
  onSaved,
}: LoginProxyDialogProps) {
  const t = useT()
  const [, setLangRevision] = useState(0)
  const [loading, setLoading] = useState(!initialSnapshot)
  const [mode, setMode] = useState<NetworkProxyMode>(initialSnapshot?.config.mode ?? DEFAULT_NETWORK_PROXY_CONFIG.mode)
  const [protocol, setProtocol] = useState<NetworkProxyProtocol>(
    initialSnapshot?.config.protocol ?? DEFAULT_NETWORK_PROXY_CONFIG.protocol,
  )
  const [address, setAddress] = useState(
    initialSnapshot ? formatLoginProxyAddress(initialSnapshot.config.host, initialSnapshot.config.port) : '',
  )
  const [addressError, setAddressError] = useState('')
  const [authEnabled, setAuthEnabled] = useState(Boolean(initialSnapshot?.config.authEnabled))
  const [username, setUsername] = useState(initialSnapshot?.config.username ?? '')
  const [password, setPassword] = useState('')
  const [hasSavedPassword, setHasSavedPassword] = useState(Boolean(initialSnapshot?.config.hasPassword))
  const [clearPassword, setClearPassword] = useState(false)
  const [systemState, setSystemState] = useState<SystemProxyDetection>(
    initialSnapshot?.system ?? { detected: false, bypass: [], tunActive: false, tunInterfaces: [] },
  )

  const [detectingSystem, setDetectingSystem] = useState(false)
  const [scanningLocal, setScanningLocal] = useState(false)
  const [candidates, setCandidates] = useState<LocalProxyCandidate[] | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const addressInputRef = useRef<HTMLInputElement | null>(null)

  const hydrateFromSnapshot = useCallback((snap: NetworkProxySnapshot) => {
    setMode(snap.config.mode)
    setProtocol(snap.config.protocol)
    setAddress(formatLoginProxyAddress(snap.config.host, snap.config.port))
    setAuthEnabled(snap.config.authEnabled)
    setUsername(snap.config.username)
    setPassword('')
    setHasSavedPassword(snap.config.hasPassword)
    setClearPassword(false)
    setSystemState(snap.system)
  }, [])

  useEffect(() => {
    if (initialSnapshot || !api?.get) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void api
      .get()
      .then(snap => {
        if (cancelled || !snap) return
        hydrateFromSnapshot(snap)
      })
      .catch(err => {
        if (cancelled) return
        setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, hydrateFromSnapshot, initialSnapshot])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    const onLangChange = () => setLangRevision(rev => rev + 1)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('klaus:lang-change', onLangChange)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('klaus:lang-change', onLangChange)
    }
  }, [onClose])

  const handleAddressPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData?.getData('text') ?? ''
    const parsed = parsePastedProxyInput(pasted)
    if (!parsed || (!parsed.protocol && parsed.username === undefined)) return
    event.preventDefault()
    if (parsed.protocol) setProtocol(parsed.protocol)
    setAddress(parsed.port ? formatLoginProxyAddress(parsed.host, parsed.port) : parsed.host)
    if (parsed.username !== undefined) {
      setAuthEnabled(true)
      setUsername(parsed.username)
    }
    if (parsed.password !== undefined) {
      setAuthEnabled(true)
      setPassword(parsed.password)
      setClearPassword(false)
    }
    setAddressError('')
    setFeedback(null)
  }

  const handleRedetectSystem = async () => {
    if (!api?.detectSystem || detectingSystem) return
    setDetectingSystem(true)
    setFeedback(null)
    try {
      const res = await api.detectSystem()
      if (res?.system) setSystemState(res.system)
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setDetectingSystem(false)
    }
  }

  const handleScanLocal = async () => {
    if (!api?.scanLocal || scanningLocal) return
    setScanningLocal(true)
    setFeedback(null)
    try {
      const res = await api.scanLocal()
      setCandidates(res?.candidates ?? [])
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setScanningLocal(false)
    }
  }

  const applyCandidate = (candidate: LocalProxyCandidate) => {
    setProtocol(candidate.protocol)
    setAddress(formatLoginProxyAddress(candidate.host, candidate.port))
    setAddressError('')
    setFeedback(null)
  }

  const handleTest = async () => {
    if (!api?.test || testing || saving) return
    setAddressError('')
    setFeedback(null)
    const built = buildLoginProxyPatch({
      mode,
      protocol,
      address,
      authEnabled,
      username,
      password,
      clearPassword,
    })
    if (!built.ok) {
      setAddressError(t(built.errorKey))
      addressInputRef.current?.focus()
      return
    }
    setTesting(true)
    try {
      const reply = await api.test(built.patch)
      const result = reply?.result
      if (!result) {
        setFeedback({ kind: 'error', text: t('network_proxy_test_failed') })
        return
      }
      if (result.ok) {
        const ms = String(result.latencyMs ?? 1)
        const base = (result.effectiveProxyUrl ? t('network_proxy_test_ok') : t('network_proxy_test_direct_ok')).replace(
          '{ms}',
          ms,
        )
        const exitDetail = result.exitIp
          ? ' · ' +
            t('network_proxy_test_exit')
              .replace('{ip}', result.exitIp)
              .replace('{country}', result.exitCountry ? ` (${result.exitCountry})` : '')
          : ''
        setFeedback({ kind: 'ok', text: base + exitDetail })
      } else {
        setFeedback({
          kind: 'error',
          text: result.error
            ? `${t('network_proxy_test_failed')}: ${result.error}`
            : t('network_proxy_test_failed'),
        })
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    if (!api?.set || saving) return
    setAddressError('')
    setFeedback(null)
    const built = buildLoginProxyPatch({
      mode,
      protocol,
      address,
      authEnabled,
      username,
      password,
      clearPassword,
    })
    if (!built.ok) {
      setAddressError(t(built.errorKey))
      addressInputRef.current?.focus()
      return
    }
    setSaving(true)
    try {
      const updated = await api.set(built.patch)
      onSaved?.(updated)
      onClose()
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setSaving(false)
    }
  }

  const systemSummaryText = (() => {
    if (systemState.detected && systemState.host && systemState.port) {
      return t('network_proxy_system_detected')
        .replace('{protocol}', (systemState.protocol ?? 'http').toUpperCase())
        .replace('{address}', formatLoginProxyAddress(systemState.host, systemState.port))
    }
    if (systemState.tunActive) {
      return t('proxy_tun_active_no_guard')
    }
    return t('login_proxy_system_none')
  })()

  return (
    <div
      className={styles.backdrop}
      data-login-proxy-backdrop
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        id="login-proxy-dialog"
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="login-proxy-dialog-title"
        onMouseDown={event => event.stopPropagation()}
      >
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 id="login-proxy-dialog-title" className={styles.title}>
              {t('network_proxy_settings')}
            </h2>
            <p className={styles.subtitle}>{t('login_proxy_dialog_subtitle')}</p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            data-login-proxy-close
            aria-label={t('login_proxy_close_aria')}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className={styles.body}>
          <div className={styles.segmented} role="radiogroup" aria-label={t('login_proxy_mode_label')}>
            {(['system', 'manual', 'direct'] as const).map(option => {
              const active = mode === option
              const labelKey =
                option === 'system'
                  ? 'login_proxy_mode_system'
                  : option === 'manual'
                    ? 'login_proxy_mode_manual'
                    : 'login_proxy_mode_direct'
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-login-proxy-mode={option}
                  className={`${styles.segmentBtn} ${active ? styles.segmentBtnActive : ''}`}
                  disabled={loading || saving}
                  onClick={() => {
                    setMode(option)
                    setAddressError('')
                    setFeedback(null)
                  }}
                >
                  {t(labelKey)}
                </button>
              )
            })}
          </div>

          {mode === 'system' && (
            <div className={styles.panelCard} data-login-proxy-panel="system">
              <div className={styles.statusRow}>
                <span className={styles.statusText} data-login-proxy-system-status>
                  {systemSummaryText}
                </span>
                {api?.detectSystem && (
                  <button
                    type="button"
                    className={styles.inlineActionBtn}
                    data-login-proxy-redetect
                    disabled={detectingSystem || loading || saving}
                    onClick={() => void handleRedetectSystem()}
                  >
                    {detectingSystem ? t('network_proxy_detecting') : t('network_proxy_redetect')}
                  </button>
                )}
              </div>
            </div>
          )}

          {mode === 'manual' && (
            <div className={styles.panelCard} data-login-proxy-panel="manual">
              <div className={styles.fieldHeader}>
                <div className={styles.protocolGroup} role="group" aria-label={t('network_proxy_protocol_label')}>
                  {(['http', 'socks5'] as const).map(proto => (
                    <button
                      key={proto}
                      type="button"
                      data-login-proxy-protocol={proto}
                      aria-pressed={protocol === proto}
                      className={`${styles.protocolChip} ${protocol === proto ? styles.protocolChipActive : ''}`}
                      disabled={loading || saving}
                      onClick={() => {
                        setProtocol(proto)
                        setFeedback(null)
                      }}
                    >
                      {proto === 'socks5' ? 'SOCKS5' : 'HTTP'}
                    </button>
                  ))}
                </div>
                {api?.scanLocal && (
                  <button
                    type="button"
                    className={styles.inlineActionBtn}
                    data-login-proxy-scan
                    disabled={scanningLocal || loading || saving}
                    onClick={() => void handleScanLocal()}
                  >
                    {scanningLocal ? t('network_proxy_scanning') : t('network_proxy_scan_local_btn')}
                  </button>
                )}
              </div>

              <div className={styles.fieldGroup}>
                <label className={styles.fieldLabel} htmlFor="login-proxy-address-input">
                  {t('login_proxy_address_label')}
                </label>
                <input
                  ref={addressInputRef}
                  id="login-proxy-address-input"
                  data-login-proxy-address
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={address}
                  disabled={loading || saving}
                  placeholder={t('login_proxy_address_placeholder')}
                  className={`${styles.textInput} ${addressError ? styles.textInputInvalid : ''}`}
                  onPaste={handleAddressPaste}
                  onChange={event => {
                    setAddress(event.target.value)
                    if (addressError) setAddressError('')
                    if (feedback) setFeedback(null)
                  }}
                />
                {addressError && (
                  <div className={styles.fieldError} data-login-proxy-address-error role="alert">
                    {addressError}
                  </div>
                )}
              </div>

              {candidates !== null && (
                <div className={styles.candidatesWrap} data-login-proxy-candidates>
                  {candidates.length === 0 ? (
                    <span className={styles.candidatesHint}>{t('network_proxy_candidates_empty')}</span>
                  ) : (
                    <>
                      <span className={styles.candidatesHint}>{t('network_proxy_candidates_found')}</span>
                      {candidates.map(item => {
                        const addr = formatLoginProxyAddress(item.host, item.port)
                        return (
                          <button
                            key={`${item.protocol}:${addr}`}
                            type="button"
                            className={styles.candidateChip}
                            data-login-proxy-candidate={`${item.protocol}:${addr}`}
                            onClick={() => applyCandidate(item)}
                          >
                            {item.protocol.toUpperCase()} {addr}
                          </button>
                        )
                      })}
                    </>
                  )}
                </div>
              )}

              <div className={styles.authToggleRow}>
                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    data-login-proxy-auth-toggle
                    checked={authEnabled}
                    disabled={loading || saving}
                    onChange={event => {
                      setAuthEnabled(event.target.checked)
                      setFeedback(null)
                    }}
                  />
                  <span>{t('network_proxy_auth_title')}</span>
                </label>
                {hasSavedPassword && !clearPassword && (
                  <button
                    type="button"
                    className={styles.textActionBtn}
                    data-login-proxy-clear-auth
                    onClick={() => {
                      setClearPassword(true)
                      setHasSavedPassword(false)
                      setPassword('')
                      setUsername('')
                      setAuthEnabled(false)
                    }}
                  >
                    {t('network_proxy_auth_clear')}
                  </button>
                )}
              </div>

              {authEnabled && (
                <div className={styles.authGrid}>
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    data-login-proxy-username
                    className={styles.textInput}
                    placeholder={t('network_proxy_auth_username')}
                    value={username}
                    disabled={loading || saving}
                    onChange={event => setUsername(event.target.value)}
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    data-login-proxy-password
                    className={styles.textInput}
                    placeholder={
                      hasSavedPassword && !clearPassword
                        ? t('network_proxy_auth_password_saved')
                        : t('network_proxy_auth_password_placeholder')
                    }
                    value={password}
                    disabled={loading || saving}
                    onChange={event => {
                      setPassword(event.target.value)
                      if (event.target.value) setClearPassword(false)
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {mode === 'direct' && (
            <div className={styles.panelCard} data-login-proxy-panel="direct">
              <span className={styles.statusText}>{t('login_proxy_direct_hint')}</span>
            </div>
          )}

          {mode !== 'direct' && (
            <p className={styles.browserHint} data-login-proxy-browser-hint>
              {t('login_proxy_browser_hint')}
            </p>
          )}

          {feedback && (
            <div
              role="status"
              data-login-proxy-feedback={feedback.kind}
              className={`${styles.feedbackBanner} ${feedback.kind === 'ok' ? styles.feedbackOk : styles.feedbackError}`}
            >
              {feedback.text}
            </div>
          )}
        </div>

        <div className={styles.footer}>
          <div>
            {api?.test && (
              <button
                type="button"
                className={styles.secondaryBtn}
                data-login-proxy-test
                disabled={testing || saving || loading}
                onClick={() => void handleTest()}
              >
                {testing ? tt('network_proxy_testing') : tt('network_proxy_test_btn')}
              </button>
            )}
          </div>
          <div className={styles.footerRight}>
            <button
              type="button"
              className={styles.secondaryBtn}
              data-login-proxy-cancel
              disabled={saving}
              onClick={onClose}
            >
              {t('login_proxy_cancel_btn')}
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              data-login-proxy-save
              disabled={saving || loading}
              onClick={() => void handleSave()}
            >
              {saving ? t('login_proxy_saving') : t('login_proxy_save_btn')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

let mountedRoot: Root | null = null
let mountedContainer: HTMLElement | null = null
let dialogOpen = false

export function isLoginProxyDialogOpen(): boolean {
  return dialogOpen
}

export function closeLoginProxyDialog(): void {
  dialogOpen = false
  if (mountedRoot) {
    mountedRoot.unmount()
    mountedRoot = null
  }
  if (mountedContainer) {
    mountedContainer.innerHTML = ''
    mountedContainer = null
  }
}

export function openLoginProxyDialog(options?: {
  container?: HTMLElement | null
  initialSnapshot?: NetworkProxySnapshot | null
  onSaved?: (snapshot: NetworkProxySnapshot) => void
}): void {
  const host =
    options?.container ??
    document.getElementById('login-proxy-root') ??
    document.getElementById('login-screen')
  if (!host) return
  let target = host
  if (host.id === 'login-screen') {
    let slot = document.getElementById('login-proxy-root')
    if (!slot) {
      slot = document.createElement('div')
      slot.id = 'login-proxy-root'
      host.appendChild(slot)
    }
    target = slot
  }
  if (mountedRoot && mountedContainer !== target) {
    closeLoginProxyDialog()
  }
  if (!mountedRoot) {
    mountedContainer = target
    mountedRoot = createRoot(target)
  }
  dialogOpen = true
  mountedRoot.render(
    <LoginProxyDialog
      initialSnapshot={options?.initialSnapshot ?? null}
      onClose={closeLoginProxyDialog}
      onSaved={options?.onSaved}
    />,
  )
}
