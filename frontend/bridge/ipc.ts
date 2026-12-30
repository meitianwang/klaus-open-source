// Renderer-to-host transport. The isolated Electron preload exposes only the
// role-specific desktop bridge; window.klaus remains the product API.
// Binary payloads use an explicit envelope shared with the host decoder.
import { DESKTOP_REMOTE_CHANNELS, type DesktopRouteKind } from '../../contracts/desktop-remote'
import { mapDeviceIdentities, parseDeviceIdentity, requestDevice } from './remote-identity'
import { fanOutSessionSearch } from './session-search-fanout'
import { DeviceSessionCatalog, type CatalogChannel } from './device-session-catalog'
import { transportErrorMessage } from './transport-errors'
import { WINDOW_LOCAL_NATIVE_PANEL_CHANNELS } from './window-presentation'

const host = () => (window as any).__KLAUS_DESKTOP__

/** Synthetic browser files have no local path. Other renderer roles lack this capability. */
export function localFilePath(file: File): string {
  return host()?.files?.getPathForFile(file) || ''
}

const unsupportedRemoteChannelsByHost = new Map<string, Map<string, Error>>()
const unsupportedRemoteInvocation = 'Invalid remote desktop invocation'

export function isUnsupportedRemoteInvocationError(error: unknown): boolean {
  const value = error as { message?: unknown; data?: unknown } | null
  if (String(value?.message ?? error).includes(unsupportedRemoteInvocation)) return true
  try { return JSON.stringify(value?.data)?.includes(unsupportedRemoteInvocation) ?? false } catch { return false }
}

function rememberUnsupportedRemoteChannel(hostId: string, channel: string, error: unknown): void {
  if (!isUnsupportedRemoteInvocationError(error)) return
  const channels = unsupportedRemoteChannelsByHost.get(hostId) ?? new Map<string, Error>()
  channels.set(channel, error instanceof Error ? error : new Error(unsupportedRemoteInvocation))
  unsupportedRemoteChannelsByHost.set(hostId, channels)
}

const remoteChannels = new Set<string>(DESKTOP_REMOTE_CHANNELS)

export interface DesktopDevice {
  id: string
  name: string
  status: string
  connected?: boolean
  features: Record<string, unknown>
  platform?: string | null
  appVersion?: string | null
  lastSeenAt?: number | null
  routeKind?: DesktopRouteKind | null
  rttMs?: number | null
  catalogError?: string
}

export interface CachedDeviceProjects {
  projects: any[]
  workspaces: any[]
  homeDir: string | null
  updatedAt?: number
}

let draftDevice: string | null = null
let knownDevices: DesktopDevice[] = []
let deviceAccount: string | null | undefined
let accountLinkedState = false
let remoteBridgeEnabledState = true
let bootstrapPromise: Promise<void> | null = null
const cachedProjectsByHost = new Map<string, CachedDeviceProjects>()
const clientRequestDevices = new Map<string, string>()

const sessionCatalog = new DeviceSessionCatalog({
  discover: signal => desktopDevices({ signal }),
  read: (hostId, channel, signal) => callOnDeviceRead(hostId, channel, [], { signal }),
  change: detail => {
    if (detail.status === 'updated') {
      const device = knownDevices.find(row => row.id === detail.hostId)
      if (device) delete device.catalogError
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('klaus:device-catalog', { detail }))
    }
  },
  status: (hostId, error) => {
    const device = knownDevices.find(row => row.id === hostId)
    if (device) device.catalogError = error
  },
})

export const catalogSnapshot = (channel: CatalogChannel) => {
  const snapshot = sessionCatalog.snapshot(channel)
  return {
    ...snapshot,
    rows: snapshot.rows
      .filter(row => {
        const device = knownDevices.find(item => item.id === row.hostId)
        return device ? device.connected === true : true
      })
      .map(row => {
        const device = knownDevices.find(item => item.id === row.hostId)
        return {
          ...row,
          hostName: device?.name || row.hostName || row.hostId,
          hostStatus: device?.status || 'unknown',
          ...(device?.routeKind ? { hostRouteKind: device.routeKind } : {}),
          ...(device?.catalogError ? { catalogError: device.catalogError } : {}),
        }
      }),
  }
}

const remoteListeners = new Map<string, Set<(...args: any[]) => void | Promise<void>>>()
let remoteEventsStarted = false
let remoteEventsEnabled = false

/** Synchronous snapshot of cached remote computers so pickers open in 0ms without IPC blocking. */
export function cachedDevices(): { accountLinked: boolean; enabled: boolean; accountId: string | null; hosts: DesktopDevice[] } {
  return {
    accountLinked: accountLinkedState,
    enabled: remoteBridgeEnabledState,
    accountId: deviceAccount ?? null,
    hosts: knownDevices,
  }
}

export function cachedHostProjects(hostId: string | null): CachedDeviceProjects | null {
  if (!hostId) return null
  return cachedProjectsByHost.get(hostId) ?? null
}

function mergeKnownDevices(rows: unknown): DesktopDevice[] {
  if (!Array.isArray(rows)) return []
  return rows.map((raw: any) => {
    const previous = knownDevices.find(item => item.id === raw?.id)
    const error = previous?.catalogError
    return Object.assign(previous || {}, raw, error ? { catalogError: error } : {})
  })
}

function applyAccountTransition(nextAccountId: string | null): void {
  if (deviceAccount !== undefined && deviceAccount !== nextAccountId) {
    unsupportedRemoteChannelsByHost.clear()
    knownDevices = []
    cachedProjectsByHost.clear()
    sessionCatalog.reset(nextAccountId)
    clientRequestDevices.clear()
    setDraftDevice(null)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('klaus:device-account', { detail: { accountId: nextAccountId } }))
    }
  }
  sessionCatalog.setAccount(nextAccountId)
  deviceAccount = nextAccountId
}

/** Hydrate SQLite-persisted remote devices, projects, and sessions at cold start in <1ms. */
export function bootstrapRemoteDesktopCache(): Promise<void> {
  if (bootstrapPromise) return bootstrapPromise
  if (!host()?.core?.invoke) return Promise.resolve()
  bootstrapPromise = callLocal('remote-desktop:bootstrap')
    .then((snapshot: any) => {
      if (!snapshot || typeof snapshot !== 'object') return
      accountLinkedState = Boolean(snapshot.accountLinked)
      remoteBridgeEnabledState = snapshot.enabled !== false
      const nextAccountId = typeof snapshot.accountId === 'string' ? snapshot.accountId : null
      applyAccountTransition(nextAccountId)
      if (Array.isArray(snapshot.devices) && snapshot.devices.length > 0 && knownDevices.length === 0) {
        knownDevices = mergeKnownDevices(snapshot.devices)
      }
      if (snapshot.projectsByHost && typeof snapshot.projectsByHost === 'object') {
        for (const [hostId, entry] of Object.entries(snapshot.projectsByHost as Record<string, any>)) {
          if (!entry || typeof entry !== 'object' || cachedProjectsByHost.has(hostId)) continue
          cachedProjectsByHost.set(hostId, {
            projects: Array.isArray(entry.projects) ? entry.projects : [],
            workspaces: Array.isArray(entry.workspaces)
              ? mapDeviceIdentities({ workspaces: entry.workspaces }, hostId, 'to-renderer', { channel: 'workspaces:list', kind: 'response' })?.workspaces ?? []
              : [],
            homeDir: typeof entry.homeDir === 'string' ? entry.homeDir : null,
            updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : undefined,
          })
        }
      }
      const mapSeed = (channel: CatalogChannel, rawByHost: unknown): Record<string, any[]> => {
        const out: Record<string, any[]> = {}
        if (!rawByHost || typeof rawByHost !== 'object') return out
        for (const [hostId, rows] of Object.entries(rawByHost as Record<string, unknown>)) {
          if (!Array.isArray(rows)) continue
          out[hostId] = remoteResult(channel, rows, hostId)
        }
        return out
      }
      sessionCatalog.seed(nextAccountId, {
        'session:list': mapSeed('session:list', snapshot.activeSessions),
        'session:list-archived': mapSeed('session:list-archived', snapshot.archivedSessions),
      })
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('klaus:device-bootstrap', { detail: cachedDevices() }))
      }
    })
    .catch(() => {})
  return bootstrapPromise
}

/** Only the main window's product bridge admits account device events. */
export function initializeRemoteDesktopBridge(): void {
  remoteEventsEnabled = true
  startRemoteEvents()
  void bootstrapRemoteDesktopCache()
}

export function setDraftDevice(hostId: string | null): void {
  if (draftDevice === hostId) return
  draftDevice = hostId
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('klaus:draft-device-changed', { detail: { hostId } }))
  }
}
export function getDraftDevice(): string | null { return draftDevice }
export function currentDevice(): string | null {
  return (window as any).currentSessionId ? parseDeviceIdentity((window as any).currentSessionId)?.hostId ?? null : draftDevice
}

export function syncRemoteDeviceReconnecting(hostId: string, options?: { connect?: boolean }): void {
  unsupportedRemoteChannelsByHost.delete(hostId)
  initializeRemoteDesktopBridge()
  const device = knownDevices.find(item => item.id === hostId)
  if (device && options?.connect !== false && !device.connected) {
    device.connected = true
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('klaus:devices-changed', { detail: cachedDevices() }))
    }
  }
}

export function syncRemoteDeviceReconnected(options?: { connect?: boolean }): void {
  if (options?.connect !== false) {
    sessionCatalog.refresh('session:list', true)
    sessionCatalog.refresh('session:list-archived', true)
  }
}

export function syncRemoteDeviceDisconnected(hostId: string, forget = true): void {
  unsupportedRemoteChannelsByHost.delete(hostId)
  initializeRemoteDesktopBridge()
  if (forget && hostId) {
    const device = knownDevices.find(item => item.id === hostId)
    if (device) {
      device.connected = false
      delete device.catalogError
    }
    cachedProjectsByHost.delete(hostId)
    sessionCatalog.evictHost(hostId)
    if (draftDevice === hostId) setDraftDevice(null)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('klaus:devices-changed', { detail: cachedDevices() }))
    }
  }
}

export async function desktopDevices(options: { signal?: AbortSignal; preferCache?: boolean } = {}): Promise<{ accountLinked: boolean; enabled: boolean; accountId: string | null; hosts: DesktopDevice[] }> {
  initializeRemoteDesktopBridge()
  const result = await discoverDevicesRead(options.signal, options.preferCache === true)
  const nextAccountId = typeof result?.accountId === 'string' ? result.accountId : null
  accountLinkedState = Boolean(result?.accountLinked)
  remoteBridgeEnabledState = result?.enabled !== false
  applyAccountTransition(nextAccountId)
  knownDevices = mergeKnownDevices(result?.hosts)
  for (const device of knownDevices) {
    if (!device.connected) {
      cachedProjectsByHost.delete(device.id)
      sessionCatalog.evictHost(device.id)
    }
  }
  return {
    accountLinked: accountLinkedState,
    enabled: remoteBridgeEnabledState,
    accountId: nextAccountId,
    hosts: knownDevices,
  }
}

/** Discovery has its own cancellation identity, including before a socket exists. */
async function discoverDevicesRead(signal?: AbortSignal, preferCache = false): Promise<any> {
  signal?.throwIfAborted()
  const requestId = crypto.randomUUID()
  let timer: ReturnType<typeof setTimeout> | undefined, finished = false
  let rejectAbort!: (error: Error) => void
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const cancel = () => {
    if (finished) return
    finished = true
    void callLocal('remote-desktop:cancel', { hostId: null, requestId }).catch(() => {})
    rejectAbort(new Error('Computer discovery was cancelled or timed out.'))
  }
  signal?.addEventListener('abort', cancel, { once: true })
  timer = setTimeout(cancel, preferCache ? 2500 : 6000)
  try {
    return await Promise.race([callLocal('remote-desktop:hosts', { requestId, ...(preferCache ? { preferCache: true } : {}) }), aborted])
  } finally {
    finished = true
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

function remoteResult(channel: string, value: any, hostId: string): any {
  const entity = ['session:new', 'session:fork', 'session:list', 'session:list-archived', 'side-task:list', 'side-task:create', 'terminal:start'].includes(channel)
  const mapped = mapDeviceIdentities(value, hostId, 'to-renderer', { channel, kind: 'response' })
  const tag = (row: any) => ({ ...row, hostId, hostName: knownDevices.find(device => device.id === hostId)?.name || hostId })
  if (channel === 'projects:list' && Array.isArray(mapped?.roots)) {
    const prev = cachedProjectsByHost.get(hostId)
    cachedProjectsByHost.set(hostId, {
      projects: mapped.roots.map((root: any) => (typeof root === 'string' ? { path: root } : root)),
      workspaces: prev?.workspaces ?? [],
      homeDir: prev?.homeDir ?? null,
      updatedAt: Date.now(),
    })
  } else if (channel === 'workspaces:list' && Array.isArray(mapped?.workspaces)) {
    const prev = cachedProjectsByHost.get(hostId)
    cachedProjectsByHost.set(hostId, {
      projects: prev?.projects ?? [],
      workspaces: mapped.workspaces,
      homeDir: prev?.homeDir ?? null,
      updatedAt: Date.now(),
    })
  } else if (channel === 'device-projects:context' && mapped && typeof mapped === 'object') {
    cachedProjectsByHost.set(hostId, {
      projects: Array.isArray(mapped.projects) ? mapped.projects : [],
      workspaces: Array.isArray(mapped.workspaces) ? mapped.workspaces : [],
      homeDir: typeof mapped.homeDir === 'string' ? mapped.homeDir : null,
      updatedAt: Date.now(),
    })
  }
  if (entity) return Array.isArray(mapped) ? mapped.map(tag) : mapped && typeof mapped === 'object' ? tag(mapped) : mapped
  return mapped
}

export async function callOnDevice(hostId: string | null, channel: string, ...args: unknown[]): Promise<any> {
  if (!hostId) return callLocal(channel, ...args)
  if (channel === 'chat:upload-path') return callLocal('remote-desktop:upload-path', { hostId, path: (args[0] as any)?.path })
  if (!remoteChannels.has(channel)) throw unavailableAction(channel)
  startRemoteEvents()
  const nativeArgs = JSON.parse(JSON.stringify(mapDeviceIdentities(encodeBinary(args), hostId, 'to-host', { channel, kind: 'request' })))
  if (channel === 'chat:side-question' && typeof nativeArgs?.[0]?.requestId === 'string') clientRequestDevices.set(nativeArgs[0].requestId, hostId)
  try {
    const unsupported = unsupportedRemoteChannelsByHost.get(hostId)?.get(channel)
    if (unsupported) throw unsupported
    const result = await callLocal('remote-desktop:invoke', { hostId, channel, args: nativeArgs })
    const mapped = remoteResult(channel, result, hostId)
    if (
      channel === 'session:new'
      || channel === 'device-projects:add'
      || channel === 'device-projects:register-target'
      || channel === 'device-projects:clone'
    ) {
      const device = knownDevices.find(item => item.id === hostId)
      if (device && !device.connected) {
        device.connected = true
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('klaus:devices-changed', { detail: cachedDevices() }))
        }
      }
    }
    if (channel === 'session:new' && mapped?.id) sessionCatalog.upsertSession('session:list', hostId, mapped)
    return mapped
  } catch (error) {
    rememberUnsupportedRemoteChannel(hostId, channel, error)
    if (isUnsupportedRemoteInvocationError(error)) {
      if (channel === 'chat:pasted-text-create') {
        const text = typeof (args[0] as any)?.text === 'string' ? (args[0] as any).text : ''
        const uploaded = await callOnDevice(hostId, 'chat:upload', {
          name: 'pasted-text.txt',
          type: 'text/plain',
          buffer: new TextEncoder().encode(text),
        })
        return uploaded?.path
          ? { ok: true, path: uploaded.path, characterCount: text.length }
          : { ok: false, error: 'upload_failed' }
      }
      if (channel === 'chat:pasted-text-read') return { ok: false, error: 'pasted_text_unavailable' }
      if (channel === 'chat:pasted-text-remove') return { ok: true }
      if (channel === 'chat:pasted-text-release') return null
    }
    if (
      (channel === 'session:history' || (channel === 'session:history-page' && !nativeArgs?.[0]?.cursor && !nativeArgs?.[0]?.aroundTurnId))
      && typeof nativeArgs?.[0]?.sessionId === 'string'
    ) {
      const cached = await callLocal('remote-desktop:cached-read', {
        hostId,
        channel,
        sessionId: nativeArgs[0].sessionId,
      }).catch(() => null)
      if ((cached?.hit || cached?.found) && cached.value && typeof cached.value === 'object') {
        if (channel === 'session:history' || Array.isArray(cached.value.turns) || cached.value.page) {
          const mapped = remoteResult(channel, cached.value, hostId)
          return { ...mapped, cachedOffline: true, cachedUpdatedAt: cached.updatedAt }
        }
      }
    }
    throw error
  }
}

const listenIpcChannel = (channel: string, handler: (event: any) => void | Promise<void>) =>
  host()?.event?.listen(`ipc:${channel}`, handler)

function startRemoteEvents(): void {
  if (!remoteEventsEnabled || remoteEventsStarted || !host()?.event?.listen) return
  remoteEventsStarted = true
  void listenIpcChannel('remote-desktop:event', async (event: any) => {
    const frame = event.payload?.args?.[0]
    if (!frame || typeof frame.hostId !== 'string' || typeof frame.channel !== 'string' || !Array.isArray(frame.args)) return
    if (['engine:status', 'engine:process-crashed'].includes(frame.channel) && currentDevice() !== frame.hostId) return
    const args = mapDeviceIdentities(frame.args, frame.hostId, 'to-renderer', { channel: frame.channel, kind: 'event' })
    if (frame.channel === 'chat:event:batch') for (const batch of args) {
      if (!Array.isArray(batch)) continue
      for (const item of batch) {
        const request = parseDeviceIdentity(item?.requestId)
        if (request && clientRequestDevices.get(request.id) === frame.hostId && String(item.type).startsWith('side_question')) item.requestId = request.id
      }
    }
    if (frame.channel === 'session:updated' && args[0] && typeof args[0] === 'object') {
      const updated = { ...args[0], hostId: frame.hostId, hostName: knownDevices.find(d => d.id === frame.hostId)?.name || frame.hostId }
      sessionCatalog.upsertSession('session:list', frame.hostId, updated)
    }
    if (frame.channel === 'session:unread-changed' && args[0] && typeof args[0] === 'object') {
      args[0] = { ...args[0], hostId: frame.hostId }
    }
    await Promise.all([...(remoteListeners.get(frame.channel) || [])].map(async listener => {
      try { await listener(...args) }
      catch (error) { console.error('[remote-device] event failed', error); throw error }
    }))
  })
  void listenIpcChannel('remote-desktop:status', (event: any) => {
    const state = event.payload?.args?.[0]
    if (!state || typeof state.hostId !== 'string') return
    if (state.status === 'online') unsupportedRemoteChannelsByHost.delete(state.hostId)
    const device = knownDevices.find(row => row.id === state.hostId)
    if (device) {
      device.status = state.status
      if ('routeKind' in state) device.routeKind = state.routeKind ?? null
      if ('rttMs' in state) device.rttMs = state.rttMs ?? null
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('klaus:device-status', { detail: state }))
    }
    if (state.status === 'online') {
      const connected = knownDevices.find(row => row.id === state.hostId)?.connected
      if (connected !== false) {
        sessionCatalog.refresh('session:list', true)
        sessionCatalog.refresh('session:list-archived', true)
      }
    }
  })
  void listenIpcChannel('remote-desktop:devices-changed', (event: any) => {
    const payload = event.payload?.args?.[0]
    if (!payload || typeof payload !== 'object') return
    const nextAccountId = typeof payload.accountId === 'string' ? payload.accountId : deviceAccount ?? null
    if ('accountLinked' in payload) accountLinkedState = Boolean(payload.accountLinked)
    if ('enabled' in payload) remoteBridgeEnabledState = payload.enabled !== false
    applyAccountTransition(nextAccountId)
    if (Array.isArray(payload.hosts)) {
      knownDevices = mergeKnownDevices(payload.hosts)
      for (const device of knownDevices) {
        if (!device.connected) {
          cachedProjectsByHost.delete(device.id)
          sessionCatalog.evictHost(device.id)
        }
      }
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('klaus:devices-changed', { detail: cachedDevices() }))
    }
  })
}

async function allDeviceSessionRuntimeState(input: unknown): Promise<{ sessions: any[]; unavailableSessionIds: string[] }> {
  const rawIds = Array.isArray((input as any)?.sessionIds) ? ((input as any).sessionIds as string[]) : undefined
  if (!rawIds) {
    const localReply = await callLocal('session:runtime-state', input)
    const connectedHosts = knownDevices.filter(device => device.connected && device.status === 'online')
    if (connectedHosts.length === 0) return localReply
    const remoteReplies = await Promise.all(
      connectedHosts.map(device =>
        callOnDevice(device.id, 'session:runtime-state', {}).catch(() => ({ sessions: [], unavailableSessionIds: [] })),
      ),
    )
    return {
      sessions: [
        ...(Array.isArray(localReply?.sessions) ? localReply.sessions : []),
        ...remoteReplies.flatMap(reply => (Array.isArray(reply?.sessions) ? reply.sessions : [])),
      ],
      unavailableSessionIds: [
        ...(Array.isArray(localReply?.unavailableSessionIds) ? localReply.unavailableSessionIds : []),
        ...remoteReplies.flatMap(reply => (Array.isArray(reply?.unavailableSessionIds) ? reply.unavailableSessionIds : [])),
      ],
    }
  }
  const localIds: string[] = []
  const byHost = new Map<string, string[]>()
  for (const id of rawIds) {
    if (typeof id !== 'string' || !id) continue
    const parsed = parseDeviceIdentity(id)
    if (!parsed) {
      localIds.push(id)
      continue
    }
    const bucket = byHost.get(parsed.hostId) ?? []
    bucket.push(id)
    byHost.set(parsed.hostId, bucket)
  }
  const tasks: Array<Promise<{ sessions: any[]; unavailableSessionIds: string[] }>> = []
  if (localIds.length > 0) {
    tasks.push(callLocal('session:runtime-state', { sessionIds: localIds }))
  }
  for (const [hostId, hostSessionIds] of byHost.entries()) {
    tasks.push(
      callOnDevice(hostId, 'session:runtime-state', { sessionIds: hostSessionIds })
        .catch(() => ({ sessions: [], unavailableSessionIds: hostSessionIds })),
    )
  }
  const replies = await Promise.all(tasks)
  return {
    sessions: replies.flatMap(reply => (Array.isArray(reply?.sessions) ? reply.sessions : [])),
    unavailableSessionIds: replies.flatMap(reply => (Array.isArray(reply?.unavailableSessionIds) ? reply.unavailableSessionIds : [])),
  }
}

async function allDeviceSessionUnreadList(input: unknown): Promise<{ unreadSessionIds: string[] }> {
  const targetHostId = typeof (input as any)?.hostId === 'string' ? (input as any).hostId.trim() : ''
  if (targetHostId) {
    const remoteReply = await callOnDevice(targetHostId, 'session:unread-list', {}).catch(() => ({ unreadSessionIds: [] }))
    return {
      unreadSessionIds: Array.isArray(remoteReply?.unreadSessionIds) ? remoteReply.unreadSessionIds : [],
    }
  }
  const localReply = await callLocal('session:unread-list', {})
  const connectedHosts = knownDevices.filter(device => device.connected && device.status === 'online')
  if (connectedHosts.length === 0) {
    return {
      unreadSessionIds: Array.isArray(localReply?.unreadSessionIds) ? localReply.unreadSessionIds : [],
    }
  }
  const remoteReplies = await Promise.all(
    connectedHosts.map(device =>
      callOnDevice(device.id, 'session:unread-list', {}).catch(() => ({ unreadSessionIds: [] })),
    ),
  )
  return {
    unreadSessionIds: [
      ...(Array.isArray(localReply?.unreadSessionIds) ? localReply.unreadSessionIds : []),
      ...remoteReplies.flatMap(reply => (Array.isArray(reply?.unreadSessionIds) ? reply.unreadSessionIds : [])),
    ],
  }
}

async function allDeviceSessionMarkRead(input: unknown): Promise<{ unreadSessionIds: string[] }> {
  const clearAll = (input as any)?.all === true
  if (clearAll) {
    const connectedHosts = knownDevices.filter(device => device.connected && device.status === 'online')
    const [localReply, ...remoteReplies] = await Promise.all([
      callLocal('session:mark-read', { all: true }),
      ...connectedHosts.map(device =>
        callOnDevice(device.id, 'session:mark-read', { all: true }).catch(() => ({ unreadSessionIds: [] })),
      ),
    ])
    return {
      unreadSessionIds: [
        ...(Array.isArray(localReply?.unreadSessionIds) ? localReply.unreadSessionIds : []),
        ...remoteReplies.flatMap(reply => (Array.isArray(reply?.unreadSessionIds) ? reply.unreadSessionIds : [])),
      ],
    }
  }
  const rawIds = Array.isArray((input as any)?.sessionIds) ? ((input as any).sessionIds as string[]) : []
  const localIds: string[] = []
  const byHost = new Map<string, string[]>()
  for (const id of rawIds) {
    if (typeof id !== 'string' || !id) continue
    const parsed = parseDeviceIdentity(id)
    if (!parsed) {
      localIds.push(id)
      continue
    }
    const bucket = byHost.get(parsed.hostId) ?? []
    bucket.push(id)
    byHost.set(parsed.hostId, bucket)
  }
  const tasks: Array<Promise<{ unreadSessionIds: string[] }>> = []
  if (localIds.length > 0) {
    tasks.push(callLocal('session:mark-read', { sessionIds: localIds }))
  }
  for (const [hostId, hostSessionIds] of byHost.entries()) {
    tasks.push(
      callOnDevice(hostId, 'session:mark-read', { sessionIds: hostSessionIds }).catch(() => ({ unreadSessionIds: [] })),
    )
  }
  const replies = await Promise.all(tasks)
  return {
    unreadSessionIds: replies.flatMap(reply => (Array.isArray(reply?.unreadSessionIds) ? reply.unreadSessionIds : [])),
  }
}

async function allDeviceSessions(channel: CatalogChannel): Promise<any[]> {
  await bootstrapRemoteDesktopCache()
  const local = await callLocal(channel)
  sessionCatalog.refresh(channel)
  return [...(Array.isArray(local) ? local : []), ...catalogSnapshot(channel).rows]
}

const REMOTE_READ_CHANNELS = new Set<string>([
  'session:list', 'session:list-archived', 'session:history', 'session:history-page', 'session:history-items', 'session:search', 'session:search-index-status',
  'session:get-workdir', 'session:get-resolved-workdir',
  'session:get-main-model', 'session:get-main-model-options', 'session:get-custom-main-model-options',
  'session:get-thinking-level', 'session:get-ultra-mode', 'session:get-orchestration-mode', 'session:get-collaboration-mode',
  'session:get-fast-mode', 'session:get-spec-mode', 'session:get-permission-mode', 'session:runtime-state', 'session:unread-list',
  'projects:list', 'projects:resolve-root', 'workspaces:list',
  'device-projects:context', 'device-projects:browse', 'device-projects:validate',
  'git:branches', 'git:status', 'worktree:status',
  'agents:snapshot', 'agents:history', 'permission:pending', 'elicit:pending', 'question:pending',
  'planning-input:pending', 'plan:get',
  'spec:read-doc', 'spec:capabilities',
  'chat:pasted-text-read',
  'usage:subscriptions',
])

/** Cancel the owned IPC read when its budget, account or caller changes. */
export async function callOnDeviceRead(hostId: string | null, channel: string, args: unknown[] = [], options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<any> {
  if (!REMOTE_READ_CHANNELS.has(channel)) throw new Error('Only read operations can use a cancellable device request.')
  if (!hostId) return callLocal(channel, ...args)
  if (!remoteChannels.has(channel)) throw unavailableAction(channel)
  options.signal?.throwIfAborted()
  const unsupported = unsupportedRemoteChannelsByHost.get(hostId)?.get(channel)
  if (unsupported) throw unsupported
  startRemoteEvents()
  const requestId = crypto.randomUUID()
  const nativeArgs = JSON.parse(JSON.stringify(mapDeviceIdentities(encodeBinary(args), hostId, 'to-host', { channel, kind: 'request' })))
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectAbort!: (error: Error) => void
  let finished = false
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const cancel = () => {
    if (finished) return
    finished = true
    void callLocal('remote-desktop:cancel', { hostId, requestId }).catch(() => {})
    rejectAbort(new Error('The computer read was cancelled or timed out.'))
  }
  options.signal?.addEventListener('abort', cancel, { once: true })
  timer = setTimeout(cancel, Math.max(1, Math.min(options.timeoutMs ?? 6000, 30_000)))
  try {
    const operation = callLocal('remote-desktop:invoke', { hostId, channel, args: nativeArgs, requestId })
    const result = await Promise.race([operation, aborted])
    finished = true
    return remoteResult(channel, result, hostId)
  } catch (error) {
    rememberUnsupportedRemoteChannel(hostId, channel, error)
    throw error
  } finally {
    finished = true
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
  }
}

const AUTH_CHANNEL_PREFIX = /^(?:auth:|codex-auth:|cursor-auth:|qoder-auth:|trae-auth:|kiro-auth:|antigravity-auth:|gemini-auth:|qwenwork-auth:|workbuddy-auth:|kimi-auth:|bailian-auth:|minimax-auth:|zhipu-auth:|ark-auth:)/
const LOCAL_ONLY_CHANNEL_PREFIX = /^(?:settings:|klausAuth:|keymap:|klaus:hooks:|permission:rules:|computer-use:|computer-use-pip:|storage:|profile:|featureGates:|onboardingGuide:|friends:|collaboration:|app:|updater:|system:|voice:|site-references:|end-resources:|power:)/

// A session switch changes currentDevice before the window detaches its old
// native page. Only presentation bookkeeping follows the window.
const LOCAL_ONLY_CHANNELS = new Set([
  'worktree:list', 'worktree:configure', 'worktree:storage-delete',
  'browser-use:hide', 'browser-use:set-bounds', 'browser-use:set-conversation',
  ...WINDOW_LOCAL_NATIVE_PANEL_CHANNELS,
])

function unavailableAction(channel: string): Error {
  if (AUTH_CHANNEL_PREFIX.test(channel)) {
    const id = currentDevice(), name = knownDevices.find(item => item.id === id)?.name || id || 'the selected computer'
    const text = (window as any).tt?.('device_model_setup') || 'Configure models on {device}. Settings here apply to this computer.'
    return new Error(text.replace('{device}', name))
  }
  const key = channel.startsWith('browser') ? 'device_browser_unavailable' : 'device_action_unavailable'
  const message = (window as any).tt?.(key)
  return new Error(message && message !== key ? message : 'This action is not available on the selected computer. Update Klaus there and reconnect.')
}

const BINARY_KEY = '__klausBinary'

type Base64Capable = Uint8Array & { toBase64?: () => string }

function toBase64(bytes: Uint8Array): string {
  const native = (bytes as Base64Capable).toBase64
  if (typeof native === 'function') return native.call(bytes)
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk) as any)
  }
  return btoa(binary)
}

function encodeBinary(value: unknown, depth = 0): unknown {
  if (depth > 4 || value == null) return value
  if (value instanceof ArrayBuffer) {
    return { [BINARY_KEY]: toBase64(new Uint8Array(value)) }
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const view = value as Uint8Array
    return { [BINARY_KEY]: toBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)) }
  }
  if (Array.isArray(value)) return value.map((item) => encodeBinary(item, depth + 1))
  if (Object.prototype.toString.call(value) === '[object Object]') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as object)) {
      out[key] = encodeBinary((value as Record<string, unknown>)[key], depth + 1)
    }
    return out
  }
  return value
}

const MISS_IS_UNDEFINED = new Set(['settings:kv:get'])

async function allDeviceSessionSearch(input: unknown): Promise<any> {
  await bootstrapRemoteDesktopCache()
  return fanOutSessionSearch(input as any, {
    callLocal: req => callLocal('session:search', req),
    callRemote: (hostId, req, timeoutMs) => callOnDeviceRead(hostId, 'session:search', [req], { timeoutMs }),
    devices: () => knownDevices,
  })
}

/** Invoke a host channel and resolve with its result. */
export function call(channel: string, ...args: unknown[]): Promise<any> {
  if (channel === 'session:list' || channel === 'session:list-archived') return allDeviceSessions(channel)
  if (channel === 'session:runtime-state') return allDeviceSessionRuntimeState(args[0])
  if (channel === 'session:unread-list') return allDeviceSessionUnreadList(args[0])
  if (channel === 'session:mark-read') return allDeviceSessionMarkRead(args[0])
  if (channel === 'session:search') return allDeviceSessionSearch(args[0])
  if (channel.startsWith('projects:') || channel === 'workspaces:list') return callLocal(channel, ...args)
  if (LOCAL_ONLY_CHANNEL_PREFIX.test(channel) || LOCAL_ONLY_CHANNELS.has(channel)) {
    return callLocal(channel, ...args)
  }
  const target = requestDevice(args, channel)
  if (!target.explicit && (channel === 'workspaces:save' || channel === 'workspaces:delete')) return callLocal(channel, ...args)
  const requestId = (args[0] as any)?.requestId
  const localTerminal = channel.startsWith('terminal:') && typeof (args[0] as any)?.id === 'string'
    && !parseDeviceIdentity((args[0] as any).id) && !target.explicit
  const hostId = channel === 'chat:side-question:cancel' && clientRequestDevices.has(requestId)
    ? clientRequestDevices.get(requestId)! : target.explicit ? target.hostId : localTerminal ? null : currentDevice()
  if (hostId && channel === 'chat:upload-path') return callLocal('remote-desktop:upload-path', { hostId, path: (args[0] as any)?.path })
  if (hostId && remoteChannels.has(channel)) return callOnDevice(hostId, channel, ...args)
  if (hostId && (target.explicit || /^(?:session:|chat:|permission:|elicit:|question:|planning-input:|plan:|agents:|goal:|workspace:|worktree:|git:|diff:|artifacts:|terminal:|browser-use:|browser:|run-preview:|canvas:|digram:|model3d:|prototype:|video-editing:|ppt:|design:|photo-editing:|motion-graphics:|equity-research:|novel-studio:|composer-predictions:|spec:|usage:)/.test(channel) || AUTH_CHANNEL_PREFIX.test(channel))) {
    return Promise.reject(unavailableAction(channel))
  }
  return callLocal(channel, ...args)
}

export function callLocal(channel: string, ...args: unknown[]): Promise<any> {
  return host()
    .core.invoke('ipc_invoke', { channel, args: encodeBinary(args) })
    .then(
      (value: unknown) =>
        value === null && MISS_IS_UNDEFINED.has(channel) ? undefined : value,
      (raw: any) => {
        const message = transportErrorMessage(raw, (window as any).tt)
        const err = new Error(message)
        ;(err as any).data = raw
        throw err
      },
    )
}

/** Fire a host channel and ignore its result. */
export function post(channel: string, ...args: unknown[]): void {
  void call(channel, ...args).catch(() => {})
}

/** Disposer returned by every subscription so the UI can detach. */
export type Unsubscribe = () => void

/** Subscribe to a host→UI push channel. */
export function subscribe<Args extends unknown[]>(
  channel: string,
  cb: (...args: Args) => void | Promise<void>,
): Unsubscribe {
  startRemoteEvents()
  let listeners = remoteListeners.get(channel)
  if (!listeners) { listeners = new Set(); remoteListeners.set(channel, listeners) }
  listeners.add(cb)
  const pending = host().event.listen(`ipc:${channel}`, (event: any) => {
    if (['engine:status', 'engine:process-crashed'].includes(channel) && currentDevice()) return
    const args = (event.payload && event.payload.args) || []
    return cb(...(args as Args))
  })
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    listeners!.delete(cb)
    pending.then((dispose: () => void) => dispose()).catch(() => {})
  }
}

/** Publish an API object onto the window for the UI scripts to pick up. */
export function expose(key: string, api: unknown): void {
  ;(window as any)[key] = api
}
