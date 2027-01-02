import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react'
import {
  ALL_BUILTIN_MODEL_SOURCES,
  BUILTIN_PROXY_BYPASS_RULES,
  DEFAULT_NETWORK_PROXY_CONFIG,
  DOMESTIC_MODEL_SOURCES,
  DUAL_SITE_MODEL_SOURCES,
  OVERSEAS_MODEL_SOURCES,
  defaultUseProxyForCustomEndpoint,
  defaultUseProxyForSource,
  effectiveUseProxyForSource,
  normalizeBypassList,
  normalizeNetworkProxyConfig,
  parsePastedProxyInput,
  type LocalProxyCandidate,
  type NetworkProxyConfig,
  type NetworkProxyMode,
  type NetworkProxyProtocol,
  type NetworkProxySnapshot,
  type NetworkProxyTestResult,
  type NetworkProxyUpdatePatch,
} from '../../../../contracts/network-proxy-settings'
import { AsyncButtonContent } from '../../components/AsyncAction'
import { useT } from '../../i18n'
import { SettingsPage } from './kv'
import { modelSourceIconHtml, sourceLabel } from './model-shared'
import { settingsErrorText } from './settings-error-text'
import { onClearSettingsSnapshots, useSettingsSnapshot } from './settings-snapshot'
import {
  currentUiLocale,
  evaluateNetworkProxyTest,
  formatCountryLabel,
  handoffProxyIssueToKlaus,
} from './network-proxy-diagnostics'
import { openModelSettings } from './shell'
import proxyStyles from './network-proxy-card.module.css'
import settingsStyles from './settings.module.css'

const w = () => window as any

export const DOMESTIC_AND_DUAL_MODEL_SOURCES = [
  ...DOMESTIC_MODEL_SOURCES,
  ...DUAL_SITE_MODEL_SOURCES,
] as const

export interface CustomModelSummary {
  total: number
  proxied: number
  direct: number
}

export function summarizeCustomModelsProxy(models: ReadonlyArray<{ baseUrl?: string; useProxy?: boolean }>): CustomModelSummary {
  let proxied = 0
  let direct = 0
  for (const model of models) {
    const enabled =
      typeof model?.useProxy === 'boolean'
        ? model.useProxy
        : defaultUseProxyForCustomEndpoint(model?.baseUrl)
    if (enabled) proxied += 1
    else direct += 1
  }
  return { total: models.length, proxied, direct }
}

export function sortSourcesConnectedFirst(
  sources: readonly string[],
  connected: ReadonlySet<string>,
): string[] {
  const connectedRows: string[] = []
  const disconnectedRows: string[] = []
  for (const source of sources) {
    if (connected.has(source)) connectedRows.push(source)
    else disconnectedRows.push(source)
  }
  return [...connectedRows, ...disconnectedRows]
}

export function summarizeBuiltinSourcesProxy(
  config: NetworkProxyConfig,
  internationalSources: ReadonlySet<string>,
): { proxied: number; direct: number } {
  let proxied = 0
  let direct = 0
  for (const source of ALL_BUILTIN_MODEL_SOURCES) {
    if (effectiveUseProxyForSource(config, source, internationalSources)) proxied += 1
    else direct += 1
  }
  return { proxied, direct }
}

export function buildGroupOverrideMap(
  currentOverrides: Record<string, boolean>,
  groupSources: readonly string[],
  targetUseProxy: boolean,
  internationalSources: ReadonlySet<string>,
): Record<string, boolean> {
  const next = { ...currentOverrides }
  for (const source of groupSources) {
    const defaultVal = defaultUseProxyForSource(source, internationalSources)
    if (defaultVal === targetUseProxy) delete next[source]
    else next[source] = targetUseProxy
  }
  return next
}

export function formatAddressField(host: string, port: number | null): string {
  const trimmed = host.trim()
  if (!trimmed || !port) return ''
  const bracketed = trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed
  return `${bracketed}:${port}`
}

export function resolveModeOnEnable(
  config: Pick<NetworkProxyConfig, 'port'>,
  rememberedMode?: 'system' | 'manual' | null,
): 'system' | 'manual' {
  if (rememberedMode === 'system' || rememberedMode === 'manual') {
    return rememberedMode
  }
  return config.port !== null ? 'manual' : 'system'
}

export function applyOptimisticProxyPatch(
  prev: NetworkProxySnapshot,
  patch: NetworkProxyUpdatePatch,
): NetworkProxySnapshot {
  const nextOverrides: Record<string, boolean> =
    patch.sourceOverrides !== undefined
      ? Object.fromEntries(
          Object.entries(patch.sourceOverrides).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
        )
      : prev.config.sourceOverrides
  const clearGuardBanner =
    prev.protection?.blocked &&
    (patch.allowDirectOnce === true || patch.mode === 'direct' || patch.failClosed === false)
  const nextProtection = clearGuardBanner
    ? {
        ...prev.protection,
        failClosed: patch.failClosed ?? prev.protection.failClosed,
        blocked: false,
        reason: undefined,
      }
    : patch.failClosed !== undefined
      ? { ...prev.protection, failClosed: patch.failClosed }
      : prev.protection
  return {
    ...prev,
    protection: nextProtection,
    config: {
      ...prev.config,
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.failClosed !== undefined ? { failClosed: patch.failClosed } : {}),
      ...(patch.protocol !== undefined ? { protocol: patch.protocol } : {}),
      ...(patch.host !== undefined ? { host: patch.host } : {}),
      ...(patch.port !== undefined ? { port: patch.port } : {}),
      ...(patch.authEnabled !== undefined ? { authEnabled: patch.authEnabled } : {}),
      ...(patch.username !== undefined ? { username: patch.username } : {}),
      ...(patch.bypass !== undefined ? { bypass: patch.bypass } : {}),
      ...(patch.sourceOverrides !== undefined ? { sourceOverrides: nextOverrides } : {}),
      ...(patch.browserAndSearch !== undefined ? { browserAndSearch: patch.browserAndSearch } : {}),
      ...(patch.channels !== undefined ? { channels: patch.channels } : {}),
      ...(patch.terminal !== undefined ? { terminal: patch.terminal } : {}),
    },
  }
}

export interface NetworkProxyViewCache {
  snapshot: NetworkProxySnapshot
  customSummary: CustomModelSummary
  hydratedFromHost: boolean
}

const NETWORK_PROXY_MIRROR_KEY = 'klaus_network_proxy_snapshot_v1'
const EMPTY_CUSTOM_SUMMARY: CustomModelSummary = { total: 0, proxied: 0, direct: 0 }

export function createDefaultNetworkProxySnapshot(): NetworkProxySnapshot {
  const config = normalizeNetworkProxyConfig(DEFAULT_NETWORK_PROXY_CONFIG)
  return {
    ok: true,
    config,
    system: { detected: false, bypass: [], tunActive: false, tunInterfaces: [] },
    protection: { failClosed: config.failClosed, armed: false, blocked: false },
    connectedSources: {},
    internationalSources: [],
    systemPending: true,
  }
}

function sanitizeNetworkProxySnapshot(value: unknown, fallbackSystemPending = false): NetworkProxySnapshot | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<NetworkProxySnapshot>
  if (!raw.config || typeof raw.config !== 'object') return null
  const config = normalizeNetworkProxyConfig(raw.config)
  const rawSystem = raw.system && typeof raw.system === 'object' ? raw.system : undefined
  const system = {
    detected: rawSystem?.detected === true,
    ...(rawSystem?.pacEnabled === true ? { pacEnabled: true } : {}),
    ...(typeof rawSystem?.unreachableProxyUrl === 'string' ? { unreachableProxyUrl: rawSystem.unreachableProxyUrl } : {}),
    ...(rawSystem?.protocol === 'http' || rawSystem?.protocol === 'socks5' ? { protocol: rawSystem.protocol } : {}),
    ...(typeof rawSystem?.host === 'string' ? { host: rawSystem.host } : {}),
    ...(typeof rawSystem?.port === 'number' ? { port: rawSystem.port } : {}),
    ...(typeof rawSystem?.proxyUrl === 'string' ? { proxyUrl: rawSystem.proxyUrl } : {}),
    bypass: Array.isArray(rawSystem?.bypass) ? rawSystem.bypass.filter((entry): entry is string => typeof entry === 'string') : [],
    tunActive: rawSystem?.tunActive === true,
    tunInterfaces: Array.isArray(rawSystem?.tunInterfaces)
      ? rawSystem.tunInterfaces.filter((entry): entry is string => typeof entry === 'string')
      : [],
  }
  const rawProtection = raw.protection && typeof raw.protection === 'object' ? raw.protection : undefined
  const protection = {
    failClosed: typeof rawProtection?.failClosed === 'boolean' ? rawProtection.failClosed : config.failClosed,
    armed: rawProtection?.armed === true,
    blocked: rawProtection?.blocked === true,
    ...(rawProtection?.reason ? { reason: rawProtection.reason } : {}),
    ...(typeof rawProtection?.unreachableProxyUrl === 'string'
      ? { unreachableProxyUrl: rawProtection.unreachableProxyUrl }
      : {}),
  }
  const connectedSources: Record<string, boolean> = {}
  if (raw.connectedSources && typeof raw.connectedSources === 'object') {
    for (const [key, flag] of Object.entries(raw.connectedSources)) {
      if (typeof flag === 'boolean') connectedSources[key] = flag
    }
  }
  const internationalSources = Array.isArray(raw.internationalSources)
    ? raw.internationalSources.filter((entry): entry is string => typeof entry === 'string')
    : []
  const systemPending = raw.systemPending === true || fallbackSystemPending
  return {
    ok: true,
    config,
    system,
    protection,
    connectedSources,
    internationalSources,
    ...(systemPending ? { systemPending: true } : {}),
  }
}

function readInitialNetworkProxyViewCache(): NetworkProxyViewCache {
  try {
    const raw = window.localStorage?.getItem(NETWORK_PROXY_MIRROR_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { snapshot?: unknown; customSummary?: Partial<CustomModelSummary> }
      const snapshot = sanitizeNetworkProxySnapshot(parsed?.snapshot)
      if (snapshot) {
        const cs = parsed?.customSummary
        const customSummary: CustomModelSummary =
          cs && typeof cs.total === 'number' && typeof cs.proxied === 'number' && typeof cs.direct === 'number'
            ? { total: cs.total, proxied: cs.proxied, direct: cs.direct }
            : EMPTY_CUSTOM_SUMMARY
        return { snapshot, customSummary, hydratedFromHost: false }
      }
    }
  } catch {
    // Storage access errors are non-fatal; fall back to built-in defaults.
  }
  return {
    snapshot: createDefaultNetworkProxySnapshot(),
    customSummary: EMPTY_CUSTOM_SUMMARY,
    hydratedFromHost: false,
  }
}

function writePersistedNetworkProxyViewCache(snapshot: NetworkProxySnapshot, customSummary: CustomModelSummary): void {
  const clean = sanitizeNetworkProxySnapshot(snapshot)
  if (!clean) return
  try {
    window.localStorage?.setItem(
      NETWORK_PROXY_MIRROR_KEY,
      JSON.stringify({ snapshot: clean, customSummary }),
    )
  } catch {
    // Storage quota or private context errors are non-fatal.
  }
}

onClearSettingsSnapshots(prefix => {
  if (!'network-proxy:view'.startsWith(prefix)) return
  try {
    window.localStorage?.removeItem(NETWORK_PROXY_MIRROR_KEY)
  } catch {
    // Ignore storage access failures in headless test environments.
  }
})

export function NetworkProxySettingsTab() {
  const t = useT()
  return (
    <SettingsPage title={t('network_proxy_settings')} subtitle={t('network_proxy_page_desc')}>
      <NetworkProxySection defaultSourcesExpanded standalone />
    </SettingsPage>
  )
}

export function NetworkProxySection({
  defaultSourcesExpanded = false,
  standalone = false,
}: {
  defaultSourcesExpanded?: boolean
  standalone?: boolean
} = {}) {
  const t = useT()
  const [viewState, setViewState] = useSettingsSnapshot<NetworkProxyViewCache>(
    'network-proxy:view',
    readInitialNetworkProxyViewCache,
  )
  const snapshot = viewState.snapshot
  const customSummary = viewState.customSummary
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [actionError, setActionError] = useState('')

  // Manual server draft fields initialized immediately from the cached or default config
  const [addressDraft, setAddressDraft] = useState(() => formatAddressField(snapshot.config.host, snapshot.config.port))
  const [addressError, setAddressError] = useState('')
  const [usernameDraft, setUsernameDraft] = useState(() => snapshot.config.username)
  const [passwordDraft, setPasswordDraft] = useState('')
  const [passwordTouched, setPasswordTouched] = useState(false)
  const [bypassDraft, setBypassDraft] = useState(() => snapshot.config.bypass.join('\n'))

  // Collapsible panels
  const [authOpen, setAuthOpen] = useState(() => Boolean(snapshot.config.authEnabled || snapshot.config.hasPassword))
  const [bypassOpen, setBypassOpen] = useState(() => snapshot.config.bypass.length > 0)
  const [sourcesExpanded, setSourcesExpanded] = useState(defaultSourcesExpanded)
  const [otherExpanded, setOtherExpanded] = useState(false)

  // Probes & diagnostics
  const [detectingSystem, setDetectingSystem] = useState(false)
  const [scanningLocal, setScanningLocal] = useState(false)
  const [localCandidates, setLocalCandidates] = useState<LocalProxyCandidate[] | null>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<NetworkProxyTestResult | null>(null)

  // Remember the last active non-direct mode within this session, and guard auto-scan so it runs once per transition
  const rememberedActiveModeRef = useRef<'system' | 'manual' | null>(null)
  const autoScanKeyRef = useRef<string>('')
  const addressInputRef = useRef<HTMLInputElement | null>(null)
  const mutationSeqRef = useRef(0)
  const pendingMutationsRef = useRef(0)
  const suppressExternalRefreshUntilRef = useRef(0)
  const draftDirtyRef = useRef(false)
  const viewStateRef = useRef(viewState)
  viewStateRef.current = viewState
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const updateSnapshot = useCallback(
    (updater: NetworkProxySnapshot | ((prev: NetworkProxySnapshot) => NetworkProxySnapshot), markHydrated = false) => {
      setViewState(prev => {
        const nextSnapshot = typeof updater === 'function' ? updater(prev.snapshot) : updater
        const hydratedFromHost = prev.hydratedFromHost || markHydrated
        writePersistedNetworkProxyViewCache(nextSnapshot, prev.customSummary)
        return { ...prev, snapshot: nextSnapshot, hydratedFromHost }
      })
    },
    [setViewState],
  )

  const updateCustomSummary = useCallback(
    (nextSummary: CustomModelSummary) => {
      setViewState(prev => {
        writePersistedNetworkProxyViewCache(prev.snapshot, nextSummary)
        return { ...prev, customSummary: nextSummary }
      })
    },
    [setViewState],
  )

  const syncDraftsFromConfig = useCallback((next: NetworkProxySnapshot, force = false) => {
    if (!force && (draftDirtyRef.current || pendingMutationsRef.current > 0)) return
    draftDirtyRef.current = false
    setAddressDraft(formatAddressField(next.config.host, next.config.port))
    setAddressError('')
    setUsernameDraft(next.config.username)
    setPasswordDraft('')
    setPasswordTouched(false)
    setBypassDraft(next.config.bypass.join('\n'))
    if (next.config.authEnabled || next.config.hasPassword) setAuthOpen(true)
    if (next.config.bypass.length > 0) setBypassOpen(true)
  }, [])

  const loadAll = useCallback(async () => {
    setLoadError('')
    const api = w().klaus?.settings?.networkProxy ?? w().settingsApi?.networkProxy
    if (!api?.get) {
      setLoadError(t('settings_section_load_failed'))
      return
    }
    const seqAtStart = mutationSeqRef.current
    let fullSettled = false

    const listFn = w().settingsApi?.models?.list ?? w().klaus?.settings?.models?.list
    if (typeof listFn === 'function') {
      void Promise.resolve(listFn())
        .then((models: unknown) => {
          if (mountedRef.current && Array.isArray(models)) {
            updateCustomSummary(summarizeCustomModelsProxy(models))
          }
        })
        .catch(() => {})
    }

    if (!viewStateRef.current.hydratedFromHost) {
      void Promise.resolve(api.get({ localOnly: true }))
        .then((fastRaw: unknown) => {
          if (!mountedRef.current || fullSettled || seqAtStart !== mutationSeqRef.current) return
          const fastSnap = sanitizeNetworkProxySnapshot(fastRaw)
          if (!fastSnap) return
          updateSnapshot(prev => {
            // Preserve previously cached connection badges and system proxy hints while the
            // unprobed fast snapshot only carries stored config and empty probe maps.
            const keepPrevProbes = Boolean(fastSnap.systemPending && !prev.systemPending)
            const hasPrevConnections = Object.keys(prev.connectedSources).length > 0
            const hasFastConnections = Object.keys(fastSnap.connectedSources).length > 0
            return {
              ...fastSnap,
              ...(keepPrevProbes
                ? { system: prev.system, systemPending: undefined }
                : {}),
              ...(!hasFastConnections && hasPrevConnections
                ? {
                    connectedSources: prev.connectedSources,
                    internationalSources: prev.internationalSources,
                  }
                : {}),
            }
          }, false)
          syncDraftsFromConfig(fastSnap)
        })
        .catch(() => {
          // The full snapshot request below owns retryable error reporting.
        })
    }

    try {
      const fullRaw = await api.get()
      fullSettled = true
      if (!mountedRef.current || seqAtStart !== mutationSeqRef.current) return
      const fullSnap = sanitizeNetworkProxySnapshot(fullRaw)
      if (!fullSnap) throw new Error(t('settings_section_load_failed'))
      const resolvedSnap: NetworkProxySnapshot = { ...fullSnap, systemPending: undefined }
      updateSnapshot(resolvedSnap, true)
      syncDraftsFromConfig(resolvedSnap)
    } catch (reason: unknown) {
      fullSettled = true
      if (mountedRef.current) {
        setLoadError(settingsErrorText('network-proxy-load', reason, 'settings_section_load_failed'))
      }
    }
  }, [syncDraftsFromConfig, t, updateCustomSummary, updateSnapshot])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    let active = true
    const refreshModels = () => {
      const listFn = w().settingsApi?.models?.list ?? w().klaus?.settings?.models?.list
      if (typeof listFn !== 'function') return
      void listFn().then((models: unknown) => {
        if (active && Array.isArray(models)) updateCustomSummary(summarizeCustomModelsProxy(models))
      }).catch(() => {})
    }
    const refreshProxy = (event?: Event) => {
      const isExternalProxyBroadcast = event?.type === 'klaus:network-proxy-changed'
      if (isExternalProxyBroadcast) {
        const detail = (event as CustomEvent<{ external?: boolean }> | undefined)?.detail
        if (!detail?.external) return
        if (pendingMutationsRef.current > 0 || Date.now() < suppressExternalRefreshUntilRef.current) return
      }
      const getFn = w().klaus?.settings?.networkProxy?.get ?? w().settingsApi?.networkProxy?.get
      if (typeof getFn !== 'function') return
      const seqAtStart = mutationSeqRef.current
      void getFn().then((rawSnap: NetworkProxySnapshot) => {
        const snap = sanitizeNetworkProxySnapshot(rawSnap)
        if (!active || !snap || seqAtStart !== mutationSeqRef.current) return
        const resolvedSnap: NetworkProxySnapshot = { ...snap, systemPending: undefined }
        updateSnapshot(resolvedSnap, true)
        if (isExternalProxyBroadcast) syncDraftsFromConfig(resolvedSnap, true)
      }).catch(() => {})
    }
    window.addEventListener('klaus:models-changed', refreshModels)
    window.addEventListener('klaus:auth-mode-changed', refreshProxy)
    window.addEventListener('klaus:network-proxy-changed', refreshProxy)
    return () => {
      active = false
      window.removeEventListener('klaus:models-changed', refreshModels)
      window.removeEventListener('klaus:auth-mode-changed', refreshProxy)
      window.removeEventListener('klaus:network-proxy-changed', refreshProxy)
    }
  }, [syncDraftsFromConfig, updateCustomSummary, updateSnapshot])

  const applyPatch = useCallback(async (patch: NetworkProxyUpdatePatch): Promise<NetworkProxySnapshot | null> => {
    const api = w().klaus?.settings?.networkProxy ?? w().settingsApi?.networkProxy
    if (!api?.set) return null
    const seq = ++mutationSeqRef.current
    pendingMutationsRef.current += 1
    let previousSnapshot: NetworkProxySnapshot | null = null
    updateSnapshot(prev => {
      previousSnapshot = prev
      return applyOptimisticProxyPatch(prev, patch)
    })
    setSaving(true)
    setActionError('')
    try {
      const updatedRaw = await api.set(patch)
      const updated = sanitizeNetworkProxySnapshot(updatedRaw) ?? (updatedRaw as NetworkProxySnapshot)
      suppressExternalRefreshUntilRef.current = Date.now() + 250
      if (seq === mutationSeqRef.current && updated?.config) {
        updateSnapshot({ ...updated, systemPending: undefined }, true)
      }
      window.dispatchEvent(new Event('klaus:network-proxy-changed'))
      return updated
    } catch (reason: unknown) {
      if (seq === mutationSeqRef.current && previousSnapshot) {
        updateSnapshot(previousSnapshot)
      }
      const msg = settingsErrorText('network-proxy-save', reason, 'settings_failed')
      setActionError(msg)
      w().showToast?.(msg)
      return null
    } finally {
      pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1)
      setSaving(pendingMutationsRef.current > 0)
    }
  }, [updateSnapshot])

  useEffect(() => {
    const mode = snapshot?.config.mode
    if (mode === 'system' || mode === 'manual') {
      rememberedActiveModeRef.current = mode
    }
  }, [snapshot?.config.mode])

  const scanLocalPorts = useCallback(async () => {
    const api = w().klaus?.settings?.networkProxy ?? w().settingsApi?.networkProxy
    if (!api?.scanLocal) return
    setScanningLocal(true)
    setActionError('')
    try {
      const reply = await api.scanLocal()
      const candidates: LocalProxyCandidate[] = Array.isArray(reply?.candidates) ? reply.candidates : []
      setLocalCandidates(candidates)
    } catch (reason: unknown) {
      setActionError(settingsErrorText('network-proxy-scan', reason, 'settings_failed'))
    } finally {
      setScanningLocal(false)
    }
  }, [])

  useEffect(() => {
    if (snapshot.systemPending) return
    const { config: curCfg, system: curSys } = snapshot
    if (curCfg.mode === 'system' && !curSys.detected) {
      const key = `${curCfg.mode}:${curSys.detected ? '1' : '0'}`
      if (autoScanKeyRef.current !== key) {
        autoScanKeyRef.current = key
        void scanLocalPorts()
      }
    } else {
      autoScanKeyRef.current = ''
    }
  }, [snapshot, scanLocalPorts])

  const internationalSet = useMemo(
    () => new Set<string>(snapshot.internationalSources ?? []),
    [snapshot.internationalSources],
  )
  const connectedSet = useMemo(
    () =>
      new Set<string>(
        Object.entries(snapshot.connectedSources ?? {})
          .filter(([, ok]) => ok === true)
          .map(([source]) => source),
      ),
    [snapshot.connectedSources],
  )

  const connectionTitle = standalone ? t('network_proxy_connection_section') : t('network_proxy_section_title')

  const { config, system } = snapshot
  const hasPassword = config.hasPassword
  const builtinCounts = summarizeBuiltinSourcesProxy(config, internationalSet)
  const overseasSorted = sortSourcesConnectedFirst(OVERSEAS_MODEL_SOURCES, connectedSet)
  const domesticSorted = sortSourcesConnectedFirst(DOMESTIC_AND_DUAL_MODEL_SOURCES, connectedSet)
  const hasAnyOverride = Object.keys(config.sourceOverrides).length > 0

  const otherEnabledLabels: string[] = []
  if (config.browserAndSearch) otherEnabledLabels.push(t('network_proxy_other_browser_short'))
  if (config.channels) otherEnabledLabels.push(t('network_proxy_other_channels_short'))
  if (config.terminal) otherEnabledLabels.push(t('network_proxy_other_terminal_short'))

  const commitAddressInput = async (rawValue: string, protocolOverride?: NetworkProxyProtocol) => {
    const trimmed = rawValue.trim()
    if (!trimmed) {
      setAddressError('')
      const cleared = await applyPatch({
        ...(protocolOverride ? { protocol: protocolOverride } : {}),
        host: '127.0.0.1',
        port: null,
      })
      if (cleared) draftDirtyRef.current = false
      return
    }
    const parsed = parsePastedProxyInput(trimmed)
    if (!parsed || !parsed.port) {
      setAddressError(t('network_proxy_address_invalid'))
      return
    }
    setAddressError('')
    const nextProtocol = parsed.protocol ?? protocolOverride ?? config.protocol
    setAddressDraft(formatAddressField(parsed.host, parsed.port))
    setTestResult(null)
    const patch: NetworkProxyUpdatePatch = {
      protocol: nextProtocol,
      host: parsed.host,
      port: parsed.port,
    }
    if (parsed.username !== undefined) {
      setAuthOpen(true)
      setUsernameDraft(parsed.username)
      patch.authEnabled = true
      patch.username = parsed.username
      if (parsed.password !== undefined) {
        patch.password = parsed.password
        setPasswordDraft('')
        setPasswordTouched(false)
      }
    }
    const saved = await applyPatch(patch)
    if (saved) draftDirtyRef.current = false
  }

  const handleAddressPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData?.getData('text') ?? ''
    if (!text.includes('://') && !text.includes('@')) return
    const parsed = parsePastedProxyInput(text)
    if (!parsed) return
    event.preventDefault()
    void commitAddressInput(text)
  }

  const handleModeChange = (nextMode: NetworkProxyMode) => {
    if (nextMode === config.mode) return
    setTestResult(null)
    void applyPatch({ mode: nextMode })
  }

  const handleMasterToggle = (enabled: boolean) => {
    setTestResult(null)
    if (!enabled) {
      void applyPatch({ mode: 'direct' })
      return
    }
    const nextMode = resolveModeOnEnable(config, rememberedActiveModeRef.current)
    void applyPatch({ mode: nextMode })
  }

  const switchToManualAndFocus = () => {
    setTestResult(null)
    void applyPatch({ mode: 'manual' })
    requestAnimationFrame(() => {
      addressInputRef.current?.focus()
    })
  }

  const handleUseCandidate = (candidate: LocalProxyCandidate) => {
    setAddressDraft(formatAddressField(candidate.host, candidate.port))
    setAddressError('')
    setTestResult(null)
    void applyPatch({
      mode: 'manual',
      protocol: candidate.protocol,
      host: candidate.host,
      port: candidate.port,
    })
  }

  const handleProtocolChange = (nextProtocol: NetworkProxyProtocol) => {
    if (nextProtocol === config.protocol) return
    setTestResult(null)
    void applyPatch({ protocol: nextProtocol })
  }

  const handleDetectSystem = async () => {
    const api = w().klaus?.settings?.networkProxy ?? w().settingsApi?.networkProxy
    if (!api?.detectSystem) return
    setDetectingSystem(true)
    setActionError('')
    try {
      const reply = await api.detectSystem()
      const fresh = sanitizeNetworkProxySnapshot(await api.get?.())
      if (fresh) updateSnapshot({ ...fresh, systemPending: undefined }, true)
      window.dispatchEvent(new Event('klaus:network-proxy-changed'))
      const nextSystem = reply?.system
      if (nextSystem && !fresh) {
        updateSnapshot(prev => ({ ...prev, system: nextSystem, systemPending: undefined }), true)
        if (!nextSystem.detected) {
          await scanLocalPorts()
        }
      }
    } catch (reason: unknown) {
      setActionError(settingsErrorText('network-proxy-detect', reason, 'settings_failed'))
    } finally {
      setDetectingSystem(false)
    }
  }

  const handleScanLocal = async () => {
    await scanLocalPorts()
  }

  const handleTestConnection = async () => {
    const api = w().klaus?.settings?.networkProxy ?? w().settingsApi?.networkProxy
    if (!api?.test) return
    const candidatePatch: Partial<NetworkProxyUpdatePatch> = { mode: config.mode }
    if (config.mode === 'manual') {
      const parsed = parsePastedProxyInput(addressDraft)
      if (!parsed || !parsed.port) {
        setAddressError(t('network_proxy_address_invalid'))
        return
      }
      setAddressError('')
      candidatePatch.protocol = parsed.protocol ?? config.protocol
      candidatePatch.host = parsed.host
      candidatePatch.port = parsed.port
      const hasDraftCredentials = Boolean(
        usernameDraft.trim() && (passwordTouched ? passwordDraft.length > 0 : hasPassword),
      )
      candidatePatch.authEnabled = config.authEnabled || hasDraftCredentials
      candidatePatch.username = usernameDraft.trim()
      if (passwordTouched) candidatePatch.password = passwordDraft
    }
    setTesting(true)
    setActionError('')
    try {
      const reply = await api.test(candidatePatch)
      if (reply?.result) setTestResult(reply.result)
    } catch (reason: unknown) {
      setActionError(settingsErrorText('network-proxy-test', reason, 'settings_failed'))
    } finally {
      setTesting(false)
    }
  }

  const handleSaveAuth = async () => {
    const trimmedUser = usernameDraft.trim()
    const hasEffectivePassword = passwordTouched ? passwordDraft.length > 0 : hasPassword
    const shouldEnableAuth = Boolean(trimmedUser && hasEffectivePassword) ? true : config.authEnabled
    const patch: NetworkProxyUpdatePatch = {
      authEnabled: shouldEnableAuth,
      username: trimmedUser,
    }
    if (passwordTouched) {
      if (passwordDraft) patch.password = passwordDraft
      else patch.clearPassword = true
    }
    const updated = await applyPatch(patch)
    if (updated) {
      draftDirtyRef.current = false
      setPasswordDraft('')
      setPasswordTouched(false)
    }
  }

  const handleClearPassword = async () => {
    const updated = await applyPatch({ authEnabled: false, username: '', clearPassword: true })
    if (updated) {
      draftDirtyRef.current = false
      setUsernameDraft('')
      setPasswordDraft('')
      setPasswordTouched(false)
    }
  }

  const handleCommitBypass = async () => {
    const nextList = normalizeBypassList(bypassDraft)
    setBypassDraft(nextList.join('\n'))
    const updated = await applyPatch({ bypass: nextList })
    if (updated) draftDirtyRef.current = false
  }

  const toggleSourceProxy = (source: string) => {
    const current = effectiveUseProxyForSource(config, source, internationalSet)
    const nextVal = !current
    const defaultVal = defaultUseProxyForSource(source, internationalSet)
    const nextOverrides = { ...config.sourceOverrides }
    if (nextVal === defaultVal) delete nextOverrides[source]
    else nextOverrides[source] = nextVal
    void applyPatch({ sourceOverrides: nextOverrides })
  }

  const setGroupAll = (groupSources: readonly string[], targetUseProxy: boolean) => {
    const nextOverrides = buildGroupOverrideMap(config.sourceOverrides, groupSources, targetUseProxy, internationalSet)
    void applyPatch({ sourceOverrides: nextOverrides })
  }

  const isEnabled = config.mode !== 'direct'
  const systemPending = Boolean(snapshot.systemPending && !system.detected && !system.tunActive)
  const showEmptySystemHint =
    !systemPending &&
    config.mode === 'system' &&
    !system.detected &&
    !scanningLocal &&
    localCandidates !== null &&
    localCandidates.length === 0

  return (
    <div className={proxyStyles['section-stack']} id="klaus-network-proxy-root">
      {loadError && (
        <div className={proxyStyles.card} role="alert" data-proxy-load-error>
          <div className={proxyStyles.row}>
            <div className={proxyStyles['row-copy']}>
              <div className={proxyStyles['row-desc']}>{loadError}</div>
            </div>
            <button type="button" className={proxyStyles['action-btn']} onClick={() => { void loadAll() }}>
              {t('auth_status_retry')}
            </button>
          </div>
        </div>
      )}
      <div className="settings-section">
        <div className="settings-section-title">{connectionTitle}</div>
        <div className={proxyStyles.card}>
          <div className={proxyStyles.row}>
            <div className={proxyStyles['row-copy']}>
              <div className={proxyStyles['row-title']} id="klaus-proxy-enable-title">
                {t('network_proxy_enable_label')}
              </div>
              <div className={proxyStyles['row-desc']}>
                {isEnabled ? t('network_proxy_enable_desc_on') : t('network_proxy_enable_desc_off')}
              </div>
            </div>
            <label className={settingsStyles['pref-switch']}>
              <input
                id="klaus-proxy-enable-switch"
                data-proxy-enable-switch
                type="checkbox"
                aria-labelledby="klaus-proxy-enable-title"
                checked={isEnabled}
                onChange={e => handleMasterToggle(e.target.checked)}
              />
              <span className={settingsStyles['pref-switch-track']} />
            </label>
          </div>

          {isEnabled && (
            <div
              className={proxyStyles.panel}
              data-proxy-address-panel={config.mode}
            >
              <div className={proxyStyles.row}>
                <div className={proxyStyles['row-copy']}>
                  <div className={proxyStyles['row-title']} id="klaus-proxy-fail-closed-title">{t('proxy_fail_closed')}</div>
                  <div className={proxyStyles['row-desc']} id="klaus-proxy-fail-closed-desc">{t('proxy_fail_closed_desc')}</div>
                </div>
                <label className={settingsStyles['pref-switch']}>
                  <input id="klaus-proxy-fail-closed-switch" data-proxy-fail-closed-switch type="checkbox"
                    aria-labelledby="klaus-proxy-fail-closed-title" aria-describedby="klaus-proxy-fail-closed-desc"
                    checked={config.failClosed} onChange={event => { void applyPatch({ failClosed: event.target.checked }) }} />
                  <span className={settingsStyles['pref-switch-track']} />
                </label>
              </div>
              {snapshot.protection?.blocked && <div role="alert" data-proxy-guard-banner className={proxyStyles['guard-warning']}>
                <span>{t('proxy_guard_banner')}</span>
                <div className={proxyStyles['row-actions']}>
                  <button
                    className={proxyStyles['primary-btn']}
                    type="button"
                    data-proxy-fix-with-klaus="networkProxy"
                    onClick={() => {
                      handoffProxyIssueToKlaus({ target: 'networkProxy', snapshot, result: testResult, t })
                    }}
                  >
                    {t('proxy_fix_with_klaus')}
                  </button>
                  <button className={proxyStyles['action-btn']} type="button" onClick={() => void handleDetectSystem()}>{t('proxy_redetect')}</button>
                  {(snapshot.protection.reason === 'proxy_disconnected' || snapshot.protection.reason === 'system_proxy_unreachable') && <button className={proxyStyles['ghost-btn']} type="button" onClick={() => void applyPatch({ allowDirectOnce: true })}>{t('proxy_allow_direct')}</button>}
                </div>
              </div>}
              {config.mode === 'system' && !system.detected && system.tunActive && !snapshot.protection?.blocked &&
                <div className={proxyStyles['status-line']}>
                  <div className={proxyStyles['status-indicator']}>
                    <span className={`${proxyStyles.dot} ${proxyStyles['dot-ok']}`} />
                    {t(config.failClosed ? 'proxy_tun_active' : 'proxy_tun_active_no_guard')}
                  </div>
                  <div className={proxyStyles['row-actions']}>
                    <button className={proxyStyles['action-btn']} type="button" disabled={testing} onClick={() => void handleTestConnection()}>
                      {testing ? t('network_proxy_testing') : t('network_proxy_test_btn')}
                    </button>
                    <button className={proxyStyles['ghost-btn']} type="button" onClick={switchToManualAndFocus}>{t('network_proxy_custom_link')}</button>
                  </div>
                </div>}
              {config.mode === 'system' && system.detected && (
                <div className={proxyStyles['status-line']} data-proxy-system-detected>
                  <div className={proxyStyles['status-indicator']}>
                    <span className={`${proxyStyles.dot} ${proxyStyles['dot-ok']}`} />
                    <span>
                      {t('network_proxy_system_detected')
                        .replace('{protocol}', (system.protocol ?? 'http').toUpperCase())
                        .replace('{address}', `${system.host ?? '127.0.0.1'}:${system.port ?? ''}`)}
                    </span>
                  </div>
                  <div className={proxyStyles['row-actions']}>
                    <button
                      type="button"
                      data-proxy-test-btn
                      className={proxyStyles['action-btn']}
                      disabled={testing}
                      onClick={() => { void handleTestConnection() }}
                    >
                      {testing ? t('network_proxy_testing') : t('network_proxy_test_btn')}
                    </button>
                    <button
                      type="button"
                      data-proxy-use-custom
                      className={proxyStyles['ghost-btn']}
                      onClick={switchToManualAndFocus}
                    >
                      {t('network_proxy_custom_link')}
                    </button>
                  </div>
                </div>
              )}

              {config.mode === 'system' && systemPending && !snapshot.protection?.blocked && (
                <div className={proxyStyles['status-line']} data-proxy-system-detecting>
                  <div className={proxyStyles['status-indicator']}>
                    <span className={proxyStyles.dot} />
                    <span>{t('network_proxy_detecting')}</span>
                  </div>
                  <div className={proxyStyles['row-actions']}>
                    <button
                      type="button"
                      data-proxy-redetect-btn
                      className={proxyStyles['ghost-btn']}
                      aria-busy="true"
                      disabled
                    >
                      <AsyncButtonContent busy busyLabel={t('network_proxy_detecting')}>
                        {t('network_proxy_redetect')}
                      </AsyncButtonContent>
                    </button>
                    <button
                      type="button"
                      data-proxy-use-custom
                      className={proxyStyles['ghost-btn']}
                      onClick={switchToManualAndFocus}
                    >
                      {t('network_proxy_custom_link')}
                    </button>
                  </div>
                </div>
              )}
              {config.mode === 'system' && !systemPending && !system.detected && !system.tunActive && !snapshot.protection?.blocked && (
                <>
                  <div className={proxyStyles['status-line']} data-proxy-system-missing>
                    <div className={proxyStyles['status-indicator']}>
                      <span className={`${proxyStyles.dot} ${proxyStyles['dot-warn']}`} />
                      <span>{t('network_proxy_system_none')}</span>
                    </div>
                    <div className={proxyStyles['row-actions']}>
                      <button
                        type="button"
                        data-proxy-redetect-btn
                        className={showEmptySystemHint ? proxyStyles['action-btn'] : proxyStyles['ghost-btn']}
                        aria-busy={detectingSystem || scanningLocal || undefined}
                        disabled={detectingSystem || scanningLocal}
                        onClick={() => { void handleDetectSystem() }}
                      >
                        <AsyncButtonContent busy={detectingSystem || scanningLocal} busyLabel={t('network_proxy_detecting')}>
                          {t('network_proxy_redetect')}
                        </AsyncButtonContent>
                      </button>
                      <button
                        type="button"
                        data-proxy-use-custom
                        className={proxyStyles['ghost-btn']}
                        onClick={switchToManualAndFocus}
                      >
                        {showEmptySystemHint ? t('network_proxy_fill_address_btn') : t('network_proxy_custom_link')}
                      </button>
                    </div>
                  </div>

                  {localCandidates && localCandidates.length > 0 && (
                    <div className={proxyStyles['candidate-bar']} data-proxy-candidates>
                      <span className={proxyStyles['candidate-label']}>
                        {t('network_proxy_local_found_label')}
                      </span>
                      {localCandidates.map(candidate => {
                        const protoText = candidate.protocol.toUpperCase()
                        const addrText = `${candidate.host}:${candidate.port}`
                        return (
                          <button
                            key={`${candidate.protocol}:${addrText}`}
                            type="button"
                            data-proxy-use-candidate={`${candidate.protocol}:${addrText}`}
                            aria-label={t('network_proxy_local_use_aria')
                              .replace('{protocol}', protoText)
                              .replace('{address}', addrText)}
                            className={proxyStyles['candidate-chip']}
                            onClick={() => handleUseCandidate(candidate)}
                          >
                            <span>{protoText} {addrText} · {candidate.latencyMs} ms</span>
                            <span className={proxyStyles['candidate-use']}>{t('network_proxy_local_use_action')}</span>
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {showEmptySystemHint && (
                    <div className={proxyStyles['subtle-hint']} data-proxy-local-empty>
                      {t('network_proxy_local_empty_hint')}
                    </div>
                  )}
                </>
              )}

              {config.mode === 'manual' && (
                <>
                  <div className={proxyStyles['manual-head']} data-proxy-manual-panel>
                    <span className={proxyStyles['manual-title']}>{t('network_proxy_custom_title')}</span>
                    <button
                      type="button"
                      data-proxy-back-to-auto
                      className={proxyStyles['ghost-btn']}
                      onClick={() => handleModeChange('system')}
                    >
                      {t('network_proxy_back_to_auto')}
                    </button>
                  </div>

                  <div className={proxyStyles['server-bar']}>
                    <div className={proxyStyles.segmented} role="radiogroup" aria-label={t('network_proxy_protocol_label')}>
                      {(['http', 'socks5'] as const).map(proto => (
                        <button
                          key={proto}
                          type="button"
                          role="radio"
                          aria-checked={config.protocol === proto}
                          data-proxy-protocol={proto}
                          className={`${proxyStyles['seg-btn']} ${config.protocol === proto ? proxyStyles['seg-btn-active'] : ''}`}
                          onClick={() => handleProtocolChange(proto)}
                        >
                          {proto.toUpperCase()}
                        </button>
                      ))}
                    </div>
                    <input
                      ref={addressInputRef}
                      id="klaus-proxy-address"
                      type="text"
                      className={proxyStyles['address-input']}
                      placeholder="127.0.0.1:7890"
                      value={addressDraft}
                      onChange={e => {
                        draftDirtyRef.current = true
                        setAddressDraft(e.target.value)
                        if (addressError) setAddressError('')
                      }}
                      onPaste={handleAddressPaste}
                      onBlur={() => { void commitAddressInput(addressDraft) }}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          void commitAddressInput(addressDraft)
                        }
                      }}
                    />
                    <button
                      type="button"
                      id="klaus-proxy-test-btn"
                      data-proxy-test-btn
                      className={proxyStyles['action-btn']}
                      aria-busy={testing || undefined}
                      disabled={testing}
                      onClick={() => { void handleTestConnection() }}
                    >
                      <AsyncButtonContent busy={testing} busyLabel={t('network_proxy_testing')}>
                        {t('network_proxy_test_btn')}
                      </AsyncButtonContent>
                    </button>
                    <button
                      type="button"
                      id="klaus-proxy-scan-btn"
                      className={proxyStyles['ghost-btn']}
                      aria-busy={scanningLocal || undefined}
                      disabled={scanningLocal}
                      onClick={() => { void handleScanLocal() }}
                    >
                      <AsyncButtonContent busy={scanningLocal} busyLabel={t('network_proxy_scanning')}>
                        {t('network_proxy_scan_local_btn')}
                      </AsyncButtonContent>
                    </button>
                  </div>

                  {addressError ? (
                    <div className={proxyStyles['field-error']} role="alert">{addressError}</div>
                  ) : !config.port ? (
                    <div className={proxyStyles['subtle-hint']} data-proxy-manual-empty>
                      {t('network_proxy_manual_empty_hint')}
                    </div>
                  ) : null}

                  {localCandidates !== null && (
                    <div className={proxyStyles['candidate-bar']} data-proxy-candidates>
                      <span className={proxyStyles['candidate-label']}>
                        {localCandidates.length > 0
                          ? t('network_proxy_candidates_found')
                          : t('network_proxy_candidates_empty')}
                      </span>
                      {localCandidates.map(candidate => {
                        const active =
                          config.protocol === candidate.protocol &&
                          config.host === candidate.host &&
                          config.port === candidate.port
                        const protoText = candidate.protocol.toUpperCase()
                        const addrText = `${candidate.host}:${candidate.port}`
                        return (
                          <button
                            key={`${candidate.protocol}:${addrText}`}
                            type="button"
                            data-proxy-use-candidate={`${candidate.protocol}:${addrText}`}
                            aria-label={t('network_proxy_local_use_aria')
                              .replace('{protocol}', protoText)
                              .replace('{address}', addrText)}
                            className={`${proxyStyles['candidate-chip']} ${active ? proxyStyles['candidate-chip-active'] : ''}`}
                            onClick={() => handleUseCandidate(candidate)}
                          >
                            <span>{protoText} {addrText} · {candidate.latencyMs} ms</span>
                            {!active && (
                              <span className={proxyStyles['candidate-use']}>{t('network_proxy_local_use_action')}</span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </>
              )}

              {testResult && (config.mode === 'manual' || system.detected || system.tunActive) && (
                <ProxyTestResultBanner
                  result={testResult}
                  snapshot={snapshot}
                  testing={testing}
                  onRetest={() => { void handleTestConnection() }}
                  t={t}
                />
              )}

              {system.tunActive && (
                <div className={proxyStyles['tun-banner']} data-proxy-tun-banner>
                  {t('network_proxy_tun_hint').replace(
                    '{interfaces}',
                    system.tunInterfaces.length > 0 ? system.tunInterfaces.join(', ') : 'TUN',
                  )}
                </div>
              )}

              <div className={proxyStyles['disclosure-group']}>
                <div className={proxyStyles['disclosure-toggles-row']}>
                  {config.mode === 'manual' && (
                    <button
                      type="button"
                      className={proxyStyles['disclosure-toggle']}
                      aria-expanded={authOpen}
                      data-proxy-auth-disclosure
                      onClick={() => setAuthOpen(v => !v)}
                    >
                      <span className={`${proxyStyles['disclosure-chevron']} ${authOpen ? proxyStyles['disclosure-chevron-open'] : ''}`} aria-hidden="true">
                        <svg viewBox="0 0 12 12" width="12" height="12" fill="none">
                          <path d="M4.5 2.75L7.75 6L4.5 9.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </span>
                      <span>{t('network_proxy_auth_title')}</span>
                      {(config.authEnabled || hasPassword) && (
                        <span className={proxyStyles.badge}>{t('network_proxy_auth_configured_badge')}</span>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    className={proxyStyles['disclosure-toggle']}
                    aria-expanded={bypassOpen}
                    data-proxy-bypass-disclosure
                    onClick={() => setBypassOpen(v => !v)}
                  >
                    <span className={`${proxyStyles['disclosure-chevron']} ${bypassOpen ? proxyStyles['disclosure-chevron-open'] : ''}`} aria-hidden="true">
                      <svg viewBox="0 0 12 12" width="12" height="12" fill="none">
                        <path d="M4.5 2.75L7.75 6L4.5 9.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                    <span>{t('network_proxy_bypass_title')}</span>
                    {config.bypass.length > 0 && (
                      <span className={proxyStyles.badge}>+{config.bypass.length}</span>
                    )}
                  </button>
                </div>

                {config.mode === 'manual' && authOpen && (
                  <div className={proxyStyles['disclosure-body']} data-proxy-auth-body>
                    <div className={proxyStyles['status-line']}>
                      <span className={proxyStyles['field-label']}>{t('network_proxy_auth_enable')}</span>
                      <label className={settingsStyles['pref-switch']}>
                        <input
                          id="klaus-proxy-auth-enabled"
                          type="checkbox"
                          checked={config.authEnabled}
                          onChange={e => { void applyPatch({ authEnabled: e.target.checked }) }}
                        />
                        <span className={settingsStyles['pref-switch-track']} />
                      </label>
                    </div>
                    <div className={proxyStyles['auth-grid']}>
                      <div className={proxyStyles['field-col']}>
                        <label className={proxyStyles['field-label']} htmlFor="klaus-proxy-username">
                          {t('network_proxy_auth_username')}
                        </label>
                        <input
                          id="klaus-proxy-username"
                          type="text"
                          autoComplete="off"
                          className={proxyStyles['text-input']}
                          value={usernameDraft}
                          onChange={e => {
                            draftDirtyRef.current = true
                            setUsernameDraft(e.target.value)
                          }}
                          onBlur={() => {
                            if (usernameDraft.trim() !== config.username) {
                              void handleSaveAuth()
                            }
                          }}
                        />
                      </div>
                      <div className={proxyStyles['field-col']}>
                        <label className={proxyStyles['field-label']} htmlFor="klaus-proxy-password">
                          {t('network_proxy_auth_password')}
                        </label>
                        <input
                          id="klaus-proxy-password"
                          type="password"
                          autoComplete="off"
                          data-1p-ignore
                          data-lpignore="true"
                          className={proxyStyles['text-input']}
                          placeholder={hasPassword ? t('network_proxy_auth_password_saved') : t('network_proxy_auth_password_placeholder')}
                          value={passwordDraft}
                          onChange={e => {
                            draftDirtyRef.current = true
                            setPasswordDraft(e.target.value)
                            setPasswordTouched(true)
                          }}
                        />
                      </div>
                    </div>
                    <div className={proxyStyles['row-actions']}>
                      <button
                        type="button"
                        className={proxyStyles['action-btn']}
                        disabled={saving}
                        onClick={() => { void handleSaveAuth() }}
                      >
                        {t('save')}
                      </button>
                      {(hasPassword || config.username) && (
                        <button
                          type="button"
                          className={proxyStyles['ghost-btn']}
                          disabled={saving}
                          onClick={() => { void handleClearPassword() }}
                        >
                          {t('network_proxy_auth_clear')}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {bypassOpen && (
                  <div className={proxyStyles['disclosure-body']} data-proxy-bypass-body>
                    <div className={proxyStyles['bypass-note']}>
                      {t('network_proxy_bypass_builtin')}{' '}
                      <span className={proxyStyles['bypass-code']}>{BUILTIN_PROXY_BYPASS_RULES.join(', ')}</span>
                    </div>
                    <textarea
                      id="klaus-proxy-bypass"
                      className={proxyStyles['bypass-textarea']}
                      placeholder="*.internal.example.com, 100.64.0.0/10"
                      value={bypassDraft}
                      onChange={e => {
                        draftDirtyRef.current = true
                        setBypassDraft(e.target.value)
                      }}
                      onBlur={() => { void handleCommitBypass() }}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {actionError && (
            <div className={proxyStyles.panel} role="alert">
              <div className={proxyStyles['field-error']}>{actionError}</div>
            </div>
          )}
        </div>
      </div>

      <div className="settings-section" data-proxy-scope-section>
        <div className="settings-section-title">{t('network_proxy_scope_title')}</div>
        <div className={proxyStyles.card}>
          {!isEnabled ? (
            <div className={proxyStyles.row} data-proxy-scope-disabled>
              <div className={proxyStyles['row-copy']}>
                <div className={proxyStyles['row-desc']}>{t('network_proxy_scope_disabled_note')}</div>
              </div>
            </div>
          ) : (
            <>
              {/* 1. Built-in Model Sources */}
              <div className={proxyStyles.row}>
                <div className={proxyStyles['row-copy']}>
                  <div className={proxyStyles['row-title']}>{t('network_proxy_scope_sources')}</div>
                  <div className={proxyStyles['row-desc']}>
                    {t('network_proxy_scope_counts')
                      .replace('{proxied}', String(builtinCounts.proxied))
                      .replace('{direct}', String(builtinCounts.direct))}
                  </div>
                </div>
                <button
                  type="button"
                  data-proxy-adjust-sources
                  aria-expanded={sourcesExpanded}
                  className={proxyStyles['action-btn']}
                  onClick={() => setSourcesExpanded(v => !v)}
                >
                  {sourcesExpanded ? t('network_proxy_collapse_btn') : t('network_proxy_adjust_btn')}
                </button>
              </div>

              {sourcesExpanded && (
                <div className={proxyStyles.panel} data-proxy-sources-panel>
                  <div className={proxyStyles['scope-toolbar']}>
                    <span className={proxyStyles['scope-hint']}>{t('network_proxy_sources_hint')}</span>
                    {hasAnyOverride && (
                      <button
                        type="button"
                        data-proxy-reset-sources
                        className={proxyStyles['ghost-btn']}
                        onClick={() => { void applyPatch({ sourceOverrides: {} }) }}
                      >
                        {t('network_proxy_reset_recommended')}
                      </button>
                    )}
                  </div>

                  <div className={proxyStyles['source-group']}>
                    <div className={proxyStyles['source-group-head']}>
                      <span className={proxyStyles['source-group-title']}>{t('network_proxy_group_overseas')}</span>
                      <div className={proxyStyles['row-actions']}>
                        <button
                          type="button"
                          className={proxyStyles['ghost-btn']}
                          onClick={() => setGroupAll(OVERSEAS_MODEL_SOURCES, true)}
                        >
                          {t('network_proxy_group_all_proxy')}
                        </button>
                        <button
                          type="button"
                          className={proxyStyles['ghost-btn']}
                          onClick={() => setGroupAll(OVERSEAS_MODEL_SOURCES, false)}
                        >
                          {t('network_proxy_group_all_direct')}
                        </button>
                      </div>
                    </div>
                    <div className={proxyStyles['source-grid']}>
                      {overseasSorted.map(source => (
                        <SourceRoutingTile
                          key={source}
                          source={source}
                          checked={effectiveUseProxyForSource(config, source, internationalSet)}
                          connected={connectedSet.has(source)}
                          international={false}
                          disabled={false}
                          onToggle={() => toggleSourceProxy(source)}
                          t={t}
                        />
                      ))}
                    </div>
                  </div>

                  <div className={proxyStyles['source-group']}>
                    <div className={proxyStyles['source-group-head']}>
                      <span className={proxyStyles['source-group-title']}>{t('network_proxy_group_domestic')}</span>
                      <div className={proxyStyles['row-actions']}>
                        <button
                          type="button"
                          className={proxyStyles['ghost-btn']}
                          onClick={() => setGroupAll(DOMESTIC_AND_DUAL_MODEL_SOURCES, false)}
                        >
                          {t('network_proxy_group_all_direct')}
                        </button>
                        <button
                          type="button"
                          className={proxyStyles['ghost-btn']}
                          onClick={() => setGroupAll(DOMESTIC_AND_DUAL_MODEL_SOURCES, true)}
                        >
                          {t('network_proxy_group_all_proxy')}
                        </button>
                      </div>
                    </div>
                    <div className={proxyStyles['source-grid']}>
                      {domesticSorted.map(source => (
                        <SourceRoutingTile
                          key={source}
                          source={source}
                          checked={effectiveUseProxyForSource(config, source, internationalSet)}
                          connected={connectedSet.has(source)}
                          international={internationalSet.has(source)}
                          disabled={false}
                          onToggle={() => toggleSourceProxy(source)}
                          t={t}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* 2. Custom Models */}
              <div className={proxyStyles.row}>
                <div className={proxyStyles['row-copy']}>
                  <div className={proxyStyles['row-title']}>{t('network_proxy_scope_custom')}</div>
                  <div className={proxyStyles['row-desc']}>
                    {customSummary.total > 0
                      ? t('network_proxy_scope_counts')
                          .replace('{proxied}', String(customSummary.proxied))
                          .replace('{direct}', String(customSummary.direct))
                      : t('network_proxy_scope_custom_empty')}
                  </div>
                </div>
                <button
                  type="button"
                  data-proxy-manage-custom
                  className={proxyStyles['action-btn']}
                  onClick={() => openModelSettings('custom')}
                >
                  {t('network_proxy_manage_btn')}
                </button>
              </div>

              {/* 3. Other Network Capabilities */}
              <div className={proxyStyles.row}>
                <div className={proxyStyles['row-copy']}>
                  <div className={proxyStyles['row-title']}>{t('network_proxy_scope_other')}</div>
                  <div className={proxyStyles['row-desc']}>
                    {otherEnabledLabels.length > 0
                      ? t('network_proxy_other_summary_on').replace('{items}', otherEnabledLabels.join(' · '))
                      : t('network_proxy_other_summary_off')}
                  </div>
                </div>
                <button
                  type="button"
                  data-proxy-adjust-other
                  aria-expanded={otherExpanded}
                  className={proxyStyles['action-btn']}
                  onClick={() => setOtherExpanded(v => !v)}
                >
                  {otherExpanded ? t('network_proxy_collapse_btn') : t('network_proxy_adjust_btn')}
                </button>
              </div>

              {otherExpanded && (
                <div className={proxyStyles.panel} data-proxy-other-panel>
                  <div className={proxyStyles['other-list']}>
                    <div className={proxyStyles['other-item']}>
                      <div className={proxyStyles['row-copy']}>
                        <div className={proxyStyles['row-title']}>{t('network_proxy_other_browser')}</div>
                        <div className={proxyStyles['row-desc']}>{t('network_proxy_other_browser_desc')}</div>
                      </div>
                      <label className={settingsStyles['pref-switch']}>
                        <input
                          id="klaus-proxy-scope-browser"
                          type="checkbox"
                          checked={config.browserAndSearch}
                          onChange={e => { void applyPatch({ browserAndSearch: e.target.checked }) }}
                        />
                        <span className={settingsStyles['pref-switch-track']} />
                      </label>
                    </div>

                    <div className={proxyStyles['other-item']}>
                      <div className={proxyStyles['row-copy']}>
                        <div className={proxyStyles['row-title']}>{t('network_proxy_other_channels')}</div>
                        <div className={proxyStyles['row-desc']}>{t('network_proxy_other_channels_desc')}</div>
                      </div>
                      <label className={settingsStyles['pref-switch']}>
                        <input
                          id="klaus-proxy-scope-channels"
                          type="checkbox"
                          checked={config.channels}
                          onChange={e => { void applyPatch({ channels: e.target.checked }) }}
                        />
                        <span className={settingsStyles['pref-switch-track']} />
                      </label>
                    </div>

                    <div className={proxyStyles['other-item']}>
                      <div className={proxyStyles['row-copy']}>
                        <div className={proxyStyles['row-title']}>{t('network_proxy_other_terminal')}</div>
                        <div className={proxyStyles['row-desc']}>{t('network_proxy_other_terminal_desc')}</div>
                      </div>
                      <label className={settingsStyles['pref-switch']}>
                        <input
                          id="klaus-proxy-scope-terminal"
                          type="checkbox"
                          checked={config.terminal}
                          onChange={e => { void applyPatch({ terminal: e.target.checked }) }}
                        />
                        <span className={settingsStyles['pref-switch-track']} />
                      </label>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function SourceRoutingTile({
  source,
  checked,
  connected,
  international,
  disabled,
  onToggle,
  t,
}: {
  source: string
  checked: boolean
  connected: boolean
  international: boolean
  disabled: boolean
  onToggle: () => void
  t: (key: string) => string
}) {
  const iconHtml = modelSourceIconHtml(source)
  return (
    <label
      data-proxy-source-tile={source}
      className={`${proxyStyles['source-tile']} ${checked ? proxyStyles['source-tile-active'] : ''}`}
    >
      <div className={proxyStyles['source-tile-left']}>
        {iconHtml ? (
          <span className={proxyStyles['source-icon']} dangerouslySetInnerHTML={{ __html: iconHtml }} />
        ) : null}
        <span className={proxyStyles['source-name']}>{sourceLabel(source, t)}</span>
        {international && (
          <span className={proxyStyles.badge} data-proxy-intl-badge={source}>
            {t('network_proxy_badge_intl')}
          </span>
        )}
        {connected && (
          <span className={`${proxyStyles.badge} ${proxyStyles['badge-connected']}`}>
            {t('network_proxy_badge_connected')}
          </span>
        )}
      </div>
      <span className={settingsStyles['pref-switch']}>
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
        />
        <span className={settingsStyles['pref-switch-track']} />
      </span>
    </label>
  )
}

export function ProxyTestResultBanner({
  result,
  snapshot,
  testing = false,
  onRetest,
  t,
}: {
  result: NetworkProxyTestResult
  snapshot?: NetworkProxySnapshot | null
  testing?: boolean
  onRetest?: () => void
  t: (key: string) => string
}) {
  const locale = currentUiLocale()
  const summary = evaluateNetworkProxyTest(result, 'networkProxy', t, locale)
  const cardToneClass =
    summary.tone === 'ok'
      ? proxyStyles['test-card-ok']
      : summary.tone === 'warn'
        ? proxyStyles['test-card-warn']
        : proxyStyles['test-card-fail']
  const dotClass =
    summary.tone === 'ok'
      ? proxyStyles['dot-ok']
      : summary.tone === 'warn'
        ? proxyStyles['dot-warn']
        : proxyStyles['dot-error']

  const headText = !result.ok
    ? `${t('network_proxy_test_failed')}${result.error ? `: ${result.error}` : ''}`
    : summary.tone === 'error'
      ? t('network_proxy_test_partial_fail').replace('{ms}', String(result.latencyMs ?? 0))
      : summary.tone === 'warn'
        ? t('network_proxy_test_warn').replace('{ms}', String(result.latencyMs ?? 0))
        : t(result.effectiveProxyUrl ? 'network_proxy_test_ok' : 'network_proxy_test_direct_ok').replace(
            '{ms}',
            String(result.latencyMs ?? 0),
          )

  return (
    <div
      data-proxy-test-result={summary.tone}
      className={`${proxyStyles['test-card']} ${cardToneClass}`}
    >
      <div className={proxyStyles['test-head']}>
        <div className={proxyStyles['status-indicator']}>
          <span className={`${proxyStyles.dot} ${dotClass}`} data-proxy-dot-tone={summary.tone} />
          <span>{headText}</span>
        </div>
        {result.ok && result.exitIp && (
          <span className={proxyStyles['test-meta']}>
            {t('network_proxy_test_exit')
              .replace('{ip}', result.exitIp)
              .replace('{country}', result.exitCountry ? ` · ${formatCountryLabel(result.exitCountry, locale)}` : '')}
          </span>
        )}
      </div>

      {result.ok && result.guardChecks && (
        <div data-proxy-guard-pills className={proxyStyles['guard-pills']}>
          {Object.entries(result.guardChecks).map(([key, enabled]) => (
            <span key={key}>{enabled ? '✓' : '–'} {t(`proxy_check_${key}`)}</span>
          ))}
        </div>
      )}

      {Array.isArray(result.sources) && result.sources.length > 0 && (
        <div className={proxyStyles['test-sources']}>
          {result.sources.map(item => (
            <span key={item.source} className={proxyStyles['source-probe-pill']}>
              <span className={`${proxyStyles.dot} ${item.ok ? proxyStyles['dot-ok'] : proxyStyles['dot-error']}`} />
              <span>{sourceLabel(item.source, t)}</span>
              <span>
                {item.ok
                  ? `${item.latencyMs ?? 0} ms`
                  : item.error || t('network_proxy_probe_unreachable')}
              </span>
            </span>
          ))}
        </div>
      )}

      {summary.hasIssue && (
        <div
          role="alert"
          data-proxy-test-alert={summary.tone}
          className={`${proxyStyles['guard-alert']} ${summary.tone === 'error' ? proxyStyles['guard-alert-error'] : proxyStyles['guard-alert-warn']}`}
        >
          <div className={proxyStyles['guard-alert-lines']}>
            {summary.findings.map(finding => (
              <p key={finding.id} className={proxyStyles['guard-alert-line']} data-finding-id={finding.id}>
                {finding.message}
              </p>
            ))}
          </div>
          <div className={proxyStyles['row-actions']}>
            <button
              className={proxyStyles['primary-btn']}
              type="button"
              data-proxy-fix-with-klaus="networkProxy"
              onClick={() => {
                handoffProxyIssueToKlaus({
                  target: 'networkProxy',
                  snapshot: snapshot ?? null,
                  result,
                  t,
                  locale,
                })
              }}
            >
              {t('proxy_fix_with_klaus')}
            </button>
            {onRetest && (
              <button
                className={proxyStyles['action-btn']}
                type="button"
                data-proxy-recheck="networkProxy"
                disabled={testing}
                onClick={onRetest}
              >
                {t(testing ? 'network_proxy_testing' : 'proxy_recheck')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
