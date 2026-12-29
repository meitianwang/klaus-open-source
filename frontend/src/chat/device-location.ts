import { rawIconHtml } from '../components/Icon'
import { escapeHtml } from './transcript/factories'
import {
  cachedDevices,
  cachedHostProjects,
  desktopDevices,
  getDraftDevice,
  setDraftDevice,
  type DesktopDevice,
} from '../../bridge/ipc'
import { parseDeviceIdentity } from '../../bridge/remote-identity'
import { matchingDeviceTarget, type DeviceProjectContext, type DeviceRoot } from './device-location-model'
import { DeviceDraftRevision } from './device-draft-selection'
import { claimOverlay, overlayIdForElement, registerOverlay } from '../app/overlay-registry'
import { autoUpdateFloating, ensureFloatingRoot, type FloatingAutoUpdateHandle } from '../app/floating-position'
import './device-location.css'

export type DeviceTargetSelection = {
  workdir: string | null
  workspaceId: string | null
}

export interface DeviceLocationHooks {
  target(): DeviceTargetSelection
  locked(): boolean
  error(message: string): void
  selectImmediate(hostId: string | null, target: DeviceTargetSelection): void
  openConnectModal(hostId?: string | null): void
  openRemoteSettings?(): void
  resetAfterAccountChange?(): void
}

export type DeviceLocationController = ReturnType<typeof mountDeviceLocation>

const SEARCH_FILTER_THRESHOLD = 8
const HOST_PROJECT_MEMORY_PREFIX = 'klaus_device_last_target_v2'

export function supportsRemoteExecution(host: DesktopDevice): boolean {
  const features = host.features || {}
  if (features.desktopRemoteControl === false || features.desktopRemoteExecution === false) return false
  return features.desktopSessions === 1
}

function disabledReasonKey(host: DesktopDevice): string | null {
  const features = host.features || {}
  if (features.desktopRemoteExecution === false || features.desktopSessions === 0) return 'device_execution_disabled'
  if (features.desktopRemoteControl === false || features.desktopSessions !== 1) return 'device_update_required'
  return null
}

export function formatDeviceSubtitle(host: DesktopDevice, t: (key: string) => string): string {
  const disabledKey = disabledReasonKey(host)
  if (disabledKey) return t(disabledKey)
  const connectedPrefix = host.connected === true ? `${t('device_connected_badge')} · ` : ''
  if (host.status === 'online') {
    const rtt = typeof host.rttMs === 'number' && Number.isFinite(host.rttMs) && host.rttMs >= 0
      ? ` · ${Math.max(1, Math.round(host.rttMs))}ms`
      : ''
    if (host.routeKind === 'lan') return `${connectedPrefix}${t('device_route_lan')}${rtt}`
    if (host.routeKind === 'vpn') return `${connectedPrefix}${t('device_route_direct')}${rtt}`
    if (host.routeKind === 'relay') return `${connectedPrefix}${t('device_route_relay')}${rtt}`
    return `${connectedPrefix}${t('device_online')}${rtt}`
  }
  if (host.status === 'reconnecting') return `${connectedPrefix}${t('device_reconnecting')}`
  return `${connectedPrefix}${t('device_offline')}`
}

export function sortDevicesDeterministically(hosts: readonly DesktopDevice[]): DesktopDevice[] {
  return [...hosts].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

export interface DeviceAvailabilityView {
  visible: boolean
  status: 'reconnecting' | 'offline' | null
  message: string
  showReconnectAction: boolean
  reconnectLabel: string
  showSwitchLocalAction: boolean
  switchLocalLabel: string
}

export function resolveDeviceAvailabilityView(input: {
  remote: boolean
  hostId: string | null
  host: DesktopDevice | undefined
  reconnectingInFlight: boolean
  locked: boolean
  t: (key: string) => string
}): DeviceAvailabilityView {
  const { remote, hostId, host, reconnectingInFlight, locked, t } = input
  if (!remote || !hostId || host?.status === 'online') {
    return {
      visible: false,
      status: null,
      message: '',
      showReconnectAction: false,
      reconnectLabel: '',
      showSwitchLocalAction: false,
      switchLocalLabel: '',
    }
  }
  const name = host?.name || hostId
  const reconnecting = reconnectingInFlight || host?.status === 'reconnecting'
  const showReconnectAction = !reconnecting
  const showSwitchLocalAction = !locked
  return {
    visible: true,
    status: reconnecting ? 'reconnecting' : 'offline',
    message: (reconnecting ? t('device_banner_reconnecting') : t('device_banner_offline')).replace('{device}', name),
    showReconnectAction,
    reconnectLabel: showReconnectAction ? t('device_reconnect_action') : '',
    showSwitchLocalAction,
    switchLocalLabel: showSwitchLocalAction ? t('device_switch_local_action') : '',
  }
}

export function mountDeviceLocation(hooks: DeviceLocationHooks) {
  const button = document.getElementById('device-location-btn') as HTMLButtonElement | null
  if (!button) {
    return {
      refresh() {},
      canCreate: () => true,
      rememberHostTarget(_hostId: string | null, _target: DeviceTargetSelection) {},
      savedHostTarget: (_hostId: string) => null as DeviceTargetSelection | null,
      async ensureOnlineBeforeSend() { return true },
      draftChanged() {},
    }
  }
  const location = button
  const availabilityRow = document.getElementById('device-availability') as HTMLElement | null
  const availabilityMessage = document.getElementById('device-availability-message') as HTMLElement | null
  const availabilityActions = document.getElementById('device-availability-actions') as HTMLElement | null
  const availabilityReconnectBtn = document.getElementById('device-availability-reconnect') as HTMLButtonElement | null
  const availabilityLocalBtn = document.getElementById('device-availability-local') as HTMLButtonElement | null

  const overlayId = overlayIdForElement(location, 'device-location')
  const t = (key: string) => (window as any).tt?.(key) || key
  const api = () => (window as any).klaus?.remoteDesktop
  const draftRevision = new DeviceDraftRevision()

  let menu: HTMLDivElement | null = null
  let search = ''
  let refreshingDiscovery = false
  const reconnectingHosts = new Set<string>()
  let discoveryController: AbortController | null = null
  let localContextCache: DeviceProjectContext | null = null

  function memoryStorageKey(): string {
    const accountId = cachedDevices().accountId || 'anonymous'
    return `${HOST_PROJECT_MEMORY_PREFIX}:${accountId}`
  }

  function readSavedMap(): Record<string, DeviceTargetSelection> {
    try {
      const parsed = JSON.parse(localStorage.getItem(memoryStorageKey()) || '{}')
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }

  function savedHostTarget(hostId: string): DeviceTargetSelection | null {
    const entry = readSavedMap()[hostId]
    if (!entry || typeof entry !== 'object') return null
    return {
      workdir: typeof entry.workdir === 'string' && entry.workdir ? entry.workdir : null,
      workspaceId: typeof entry.workspaceId === 'string' && entry.workspaceId ? entry.workspaceId : null,
    }
  }

  function rememberHostTarget(hostId: string | null, target: DeviceTargetSelection): void {
    if (!hostId) return
    try {
      const map = readSavedMap()
      map[hostId] = { workdir: target.workdir || null, workspaceId: target.workspaceId || null }
      const keys = Object.keys(map)
      while (keys.length > 32) delete map[keys.shift()!]
      localStorage.setItem(memoryStorageKey(), JSON.stringify(map))
    } catch {
      // Storage quota errors do not block an optimistic selection.
    }
  }

  function resolveInitialTargetForHost(hostId: string | null): DeviceTargetSelection {
    if (!hostId) return { workdir: null, workspaceId: null }
    const remembered = savedHostTarget(hostId)
    if (remembered && (remembered.workdir || remembered.workspaceId)) return remembered
    const cached = cachedHostProjects(hostId)
    if (cached && localContextCache && localContextCache.roots.length > 0) {
      const remoteCtx: DeviceProjectContext = {
        roots: [],
        projects: (cached.projects || []).filter((p: any) => p && typeof p.path === 'string') as DeviceRoot[],
        workspaces: (cached.workspaces || []).filter((w: any) => w && Array.isArray(w.roots)),
        homeDir: cached.homeDir,
      }
      const matched = matchingDeviceTarget(localContextCache, remoteCtx)
      if (matched && (matched.workdir || matched.workspaceId)) {
        return { workdir: matched.workdir, workspaceId: matched.workspaceId }
      }
    }
    if (cached?.projects?.length === 1 && typeof cached.projects[0]?.path === 'string') {
      return { workdir: cached.projects[0].path, workspaceId: null }
    }
    return { workdir: null, workspaceId: null }
  }

  function selectedState(): { remote: boolean; hostId: string | null; host: DesktopDevice | undefined } {
    const sessionId = (window as any).currentSessionId as string | null
    const bound = parseDeviceIdentity(sessionId)
    const hostId = bound ? bound.hostId : sessionId ? null : getDraftDevice()
    const host = hostId ? cachedDevices().hosts.find(item => item.id === hostId) : undefined
    return { remote: Boolean(hostId), hostId, host }
  }

  function syncAvailabilityBanner(): void {
    if (!availabilityRow || !availabilityMessage) return
    const { remote, hostId, host } = selectedState()
    const view = resolveDeviceAvailabilityView({
      remote,
      hostId,
      host,
      reconnectingInFlight: Boolean(hostId && reconnectingHosts.has(hostId)),
      locked: Boolean((window as any).currentSessionId && hooks.locked()),
      t,
    })
    if (!view.visible || !view.status) {
      availabilityRow.hidden = true
      delete availabilityRow.dataset.status
      return
    }
    availabilityRow.dataset.status = view.status
    availabilityMessage.textContent = view.message
    if (availabilityReconnectBtn) {
      availabilityReconnectBtn.hidden = !view.showReconnectAction
      availabilityReconnectBtn.disabled = false
      if (view.showReconnectAction) availabilityReconnectBtn.textContent = view.reconnectLabel
    }
    if (availabilityLocalBtn) {
      availabilityLocalBtn.hidden = !view.showSwitchLocalAction
      if (view.showSwitchLocalAction) availabilityLocalBtn.textContent = view.switchLocalLabel
    }
    if (availabilityActions) {
      availabilityActions.hidden = !view.showReconnectAction && !view.showSwitchLocalAction
    }
    availabilityRow.hidden = false
  }

  let lastButtonLabel = ''
  let lastButtonOffline: boolean | null = null
  let lastButtonDisabled: boolean | null = null
  let lastButtonAria = ''

  function refresh(): void {
    const { remote, hostId, host } = selectedState()
    const name = remote ? (host?.name || hostId || t('device_this')) : t('device_this')
    const offlineSuffix = remote && (!host || host.status !== 'online')
      ? ` · ${t(host?.status === 'reconnecting' || (hostId && reconnectingHosts.has(hostId)) ? 'device_reconnecting_short' : 'device_offline')}`
      : ''
    const nextLabel = name + offlineSuffix
    const nextOffline = Boolean(remote && (!host || host.status !== 'online'))
    const nextDisabled = hooks.locked()
    const nextAria = t('device_work_location')
    const changed = nextLabel !== lastButtonLabel
      || nextOffline !== lastButtonOffline
      || nextDisabled !== lastButtonDisabled
      || nextAria !== lastButtonAria
    if (nextLabel !== lastButtonLabel || lastButtonOffline === null) {
      lastButtonLabel = nextLabel
      location.innerHTML = `${rawIconHtml('run-mode-local', { cls: 'branch-icon', size: 14 })}<span class="branch-label">${escapeHtml(nextLabel)}</span>${rawIconHtml('workdir-caret', { cls: 'branch-caret', size: 12 })}`
    }
    if (nextOffline !== lastButtonOffline) {
      lastButtonOffline = nextOffline
      location.classList.toggle('is-offline', nextOffline)
    }
    if (nextDisabled !== lastButtonDisabled) {
      lastButtonDisabled = nextDisabled
      location.disabled = nextDisabled
    }
    if (nextAria !== lastButtonAria) {
      lastButtonAria = nextAria
      location.setAttribute('aria-label', nextAria)
    }
    syncAvailabilityBanner()
    if (menu && changed) renderMenu()
  }

  let floatingHandle: FloatingAutoUpdateHandle | null = null

  function positionMenu(): void {
    if (!menu) return
    if (floatingHandle) {
      floatingHandle.update()
      return
    }
    floatingHandle = autoUpdateFloating(location, menu, {
      placement: 'top',
      align: 'start',
      offset: 8,
      margin: 8,
      scrollBehavior: 'reposition',
      onDisconnect: close,
    })
  }

  function close(): void {
    discoveryController?.abort()
    discoveryController = null
    floatingHandle?.dispose()
    floatingHandle = null
    menu?.remove()
    menu = null
    location.setAttribute('aria-expanded', 'false')
    location.classList.remove('open')
  }

  registerOverlay(overlayId, () => {
    if (menu) close()
  })

  async function triggerReconnect(hostId: string): Promise<void> {
    if (!hostId || reconnectingHosts.has(hostId)) return
    reconnectingHosts.add(hostId)
    refresh()
    try {
      await api()?.reconnect?.(hostId)
      await desktopDevices({ preferCache: false }).catch(() => {})
    } catch (error) {
      hooks.error((error as Error)?.message || t('device_load_failed'))
    } finally {
      reconnectingHosts.delete(hostId)
      refresh()
    }
  }

  function selectHostOptimistically(hostId: string | null): void {
    draftRevision.invalidate()
    const checkCurrent = draftRevision.capture()
    const initialTarget = hostId ? resolveInitialTargetForHost(hostId) : { workdir: null, workspaceId: null }
    setDraftDevice(hostId)
    close()
    hooks.selectImmediate(hostId, initialTarget)
    refresh()

    // Non-blocking background connection registration, warmup, and repository suggestion refinement.
    if (hostId) {
      void (async () => {
        try {
          await api()?.reconnect?.(hostId)?.catch?.(() => {})
          if (!localContextCache) {
            const currentLocal = hooks.target()
            localContextCache = await api()?.projectContext?.(null, currentLocal).catch(() => null)
          }
          const remoteCtx = await api()?.projectContext?.(hostId, initialTarget).catch(() => null)
          if (!checkCurrent() || getDraftDevice() !== hostId || (window as any).currentSessionId) return
          if (!initialTarget.workdir && !initialTarget.workspaceId && remoteCtx && localContextCache?.roots?.length) {
            const matched = matchingDeviceTarget(localContextCache, remoteCtx)
            if (matched && (matched.workdir || matched.workspaceId)) {
              rememberHostTarget(hostId, { workdir: matched.workdir, workspaceId: matched.workspaceId })
              hooks.selectImmediate(hostId, { workdir: matched.workdir, workspaceId: matched.workspaceId })
            }
          }
        } catch {
          // Background warmup failures never revert an optimistic device selection.
        }
      })()
    }
  }

  function renderMenu(): void {
    if (!menu) return
    const snapshot = cachedDevices()
    const ordered = sortDevicesDeterministically(snapshot.hosts)
    const showSearch = ordered.length > SEARCH_FILTER_THRESHOLD
    const query = showSearch ? search.trim().toLowerCase() : ''
    const filtered = query ? ordered.filter(host => host.name.toLowerCase().includes(query)) : ordered
    const { remote, hostId: activeHostId } = selectedState()

    const prevInput = menu.querySelector<HTMLInputElement>('input[type="search"]')
    const hadFocus = prevInput && document.activeElement === prevInput
    const selectionRange = hadFocus && prevInput ? [prevInput.selectionStart, prevInput.selectionEnd] : null

    menu.innerHTML = `
      <div class="device-menu-header">
        <span class="device-menu-title">${escapeHtml(t('device_work_location'))}</span>
        <button type="button" class="device-menu-refresh-btn" data-device-action="refresh" aria-label="${escapeHtml(t('device_refresh'))}">
          ${rawIconHtml('refresh', { size: 13 })}
        </button>
      </div>
      ${showSearch ? `<div class="project-picker-search"><span class="project-picker-search-icon">${rawIconHtml('search')}</span><input type="search" placeholder="${escapeHtml(t('device_search'))}" value="${escapeHtml(search)}"></div>` : ''}
      <div class="project-picker-list device-menu-list">
        <button type="button" class="project-picker-item device-menu-item${!remote ? ' is-selected' : ''}" data-host-select="">
          <span class="project-picker-icon">${rawIconHtml('run-mode-local')}</span>
          <span class="project-picker-label device-menu-copy">
            <span class="device-menu-name-row"><span>${escapeHtml(t('device_this'))}</span></span>
            <span class="device-menu-detail">${escapeHtml(t('device_this_detail'))}</span>
          </span>
          <span class="project-picker-check">${!remote ? rawIconHtml('chat-project-picker-check') : ''}</span>
        </button>
        ${filtered.map(host => {
          const isSelected = remote && activeHostId === host.id
          const supported = supportsRemoteExecution(host)
          const isOffline = host.status !== 'online'
          const isReconnecting = reconnectingHosts.has(host.id) || host.status === 'reconnecting'
          const dotCls = host.status === 'online' ? 'is-online' : isReconnecting ? 'is-reconnecting' : ''
          return `<div class="device-menu-row">
            <button type="button" class="project-picker-item device-menu-item${isSelected ? ' is-selected' : ''}" data-host-select="${escapeHtml(host.id)}" ${supported ? '' : 'disabled'}>
              <span class="project-picker-icon">${rawIconHtml('run-mode-local')}</span>
              <span class="project-picker-label device-menu-copy">
                <span class="device-menu-name-row">
                  <span class="device-menu-dot ${dotCls}" aria-hidden="true"></span>
                  <span>${escapeHtml(host.name)}</span>
                </span>
                <span class="device-menu-detail">${escapeHtml(formatDeviceSubtitle(host, t))}</span>
              </span>
              <span class="project-picker-check">${isSelected ? rawIconHtml('chat-project-picker-check') : ''}</span>
            </button>
            ${supported && isOffline ? `<button type="button" class="device-menu-inline-btn" data-reconnect-host="${escapeHtml(host.id)}" ${isReconnecting ? 'disabled' : ''}>${escapeHtml(isReconnecting ? t('device_reconnecting_short') : t('device_reconnect_action'))}</button>` : ''}
          </div>`
        }).join('')}
      </div>
      ${ordered.length === 0 ? `<div class="device-menu-empty" role="status">${escapeHtml(!snapshot.accountLinked ? t('device_signin') : !snapshot.enabled ? t('device_bridge_disabled_hint') : refreshingDiscovery ? t('device_discovering') : t('device_empty'))}</div>` : ''}
      <div class="project-picker-separator"></div>
      <div class="project-picker-actions">
        <button type="button" class="project-picker-item project-picker-action" data-device-action="connect-modal">
          <span class="project-picker-icon">${rawIconHtml('folder-open')}</span>
          <span class="project-picker-label">${escapeHtml(t('project_connect_remote_device'))}</span>
        </button>
        ${(!snapshot.accountLinked || !snapshot.enabled) && hooks.openRemoteSettings ? `<button type="button" class="project-picker-item project-picker-action" data-device-action="settings">
          <span class="project-picker-icon">${rawIconHtml('arrow-up-right')}</span>
          <span class="project-picker-label">${escapeHtml(t('device_open_remote_settings'))}</span>
        </button>` : ''}
      </div>
    `

    menu.querySelectorAll<HTMLButtonElement>('[data-host-select]').forEach(row => {
      row.addEventListener('click', () => {
        const raw = row.dataset.hostSelect || ''
        selectHostOptimistically(raw ? raw : null)
      })
    })
    menu.querySelectorAll<HTMLButtonElement>('[data-reconnect-host]').forEach(btn => {
      btn.addEventListener('click', event => {
        event.stopPropagation()
        const id = btn.dataset.reconnectHost
        if (id) void triggerReconnect(id)
      })
    })
    menu.querySelector('[data-device-action="refresh"]')?.addEventListener('click', () => {
      void refreshDiscoveryInBackground(false)
    })
    menu.querySelector('[data-device-action="connect-modal"]')?.addEventListener('click', () => {
      const current = selectedState().hostId
      close()
      hooks.openConnectModal(current)
    })
    menu.querySelector('[data-device-action="settings"]')?.addEventListener('click', () => {
      close()
      hooks.openRemoteSettings?.()
    })
    const nextInput = menu.querySelector<HTMLInputElement>('input[type="search"]')
    if (nextInput) {
      nextInput.addEventListener('input', () => {
        search = nextInput.value
        renderMenu()
      })
      if (hadFocus) {
        nextInput.focus()
        if (selectionRange && selectionRange[0] != null && selectionRange[1] != null) {
          nextInput.setSelectionRange(selectionRange[0], selectionRange[1])
        }
      }
    }
    positionMenu()
  }

  async function refreshDiscoveryInBackground(preferCache: boolean): Promise<void> {
    discoveryController?.abort()
    discoveryController = new AbortController()
    const signal = discoveryController.signal
    refreshingDiscovery = true
    if (menu) renderMenu()
    try {
      await desktopDevices({ signal, preferCache })
    } catch {
      // Cached snapshot remains authoritative if live discovery times out.
    } finally {
      if (discoveryController?.signal === signal) refreshingDiscovery = false
      refresh()
    }
  }

  function openMenu(): void {
    if (hooks.locked()) return
    claimOverlay(overlayId)
    search = ''
    menu = document.createElement('div')
    menu.className = 'project-picker-popover device-menu'
    menu.setAttribute('role', 'dialog')
    menu.setAttribute('aria-label', t('device_work_location'))
    ;(ensureFloatingRoot(document) ?? document.body).appendChild(menu)
    location.setAttribute('aria-expanded', 'true')
    location.classList.add('open')
    // Render synchronously in 0ms from cachedDevices(), then refresh in background.
    renderMenu()
    void refreshDiscoveryInBackground(true)
  }

  location.addEventListener('click', () => {
    if (menu) close()
    else openMenu()
  })

  availabilityReconnectBtn?.addEventListener('click', () => {
    const { hostId } = selectedState()
    if (hostId) void triggerReconnect(hostId)
  })
  availabilityLocalBtn?.addEventListener('click', () => {
    selectHostOptimistically(null)
  })

  document.addEventListener('pointerdown', event => {
    if (menu && !menu.contains(event.target as Node) && !location.contains(event.target as Node)) {
      close()
    }
  })
  document.addEventListener('keydown', event => {
    if (!menu) return
    if (event.key === 'Escape') {
      close()
      location.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !menu.contains(document.activeElement)) return
    const items = [...menu.querySelectorAll<HTMLButtonElement>('.device-menu-item:not(:disabled)')]
    if (!items.length) return
    event.preventDefault()
    const idx = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (idx + 1) % items.length
          : idx < 0 ? items.length - 1 : (idx + items.length - 1) % items.length
    items[next]?.focus()
  })
  window.addEventListener('resize', positionMenu)
  window.addEventListener('klaus:session-change', () => {
    close()
    refresh()
  })
  window.addEventListener('klaus:device-status', () => refresh())
  window.addEventListener('klaus:devices-changed', () => refresh())
  window.addEventListener('klaus:device-bootstrap', () => refresh())
  window.addEventListener('klaus:device-account', () => {
    draftRevision.invalidate()
    localContextCache = null
    close()
    setDraftDevice(null)
    hooks.resetAfterAccountChange?.()
    refresh()
  })

  refresh()

  return {
    refresh,
    canCreate: () => true,
    rememberHostTarget,
    savedHostTarget,
    async ensureOnlineBeforeSend(): Promise<boolean> {
      const { remote, hostId, host } = selectedState()
      if (!remote || !hostId) return true
      if (host?.status === 'online') {
        if (!supportsRemoteExecution(host)) throw new Error(t(disabledReasonKey(host) || 'device_update_required'))
        return true
      }
      const latest = await desktopDevices({ preferCache: false }).catch(() => cachedDevices())
      const refreshed = latest.hosts.find(item => item.id === hostId)
      refresh()
      if (refreshed?.status === 'online') {
        if (!supportsRemoteExecution(refreshed)) throw new Error(t(disabledReasonKey(refreshed) || 'device_update_required'))
        return true
      }
      return false
    },
    draftChanged(explicit: boolean, hostId?: string | null) {
      draftRevision.invalidate()
      close()
      if (explicit && hostId !== undefined) setDraftDevice(hostId)
      refresh()
    },
  }
}
