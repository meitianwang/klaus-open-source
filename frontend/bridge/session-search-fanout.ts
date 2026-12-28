import { deviceIdentity, parseDeviceIdentity } from '../../contracts/desktop-remote'
import type {
  SessionSearchHit,
  SessionSearchRemoteFailure,
  SessionSearchRequest,
  SessionSearchResponse,
} from '../../contracts/session-search'

export interface FanOutDeviceDescriptor {
  id: string
  name?: string
  connected?: boolean
  status?: string
}

export interface SessionSearchFanOutDeps {
  callLocal(request: SessionSearchRequest): Promise<SessionSearchResponse>
  callRemote(hostId: string, request: SessionSearchRequest, timeoutMs: number): Promise<SessionSearchResponse>
  devices(): FanOutDeviceDescriptor[]
  remoteTimeoutMs?: number
}

const DEFAULT_REMOTE_SEARCH_TIMEOUT_MS = 2500

function classifyRemoteSearchError(error: unknown): { reason: SessionSearchRemoteFailure['reason']; message: string } {
  const message = error instanceof Error ? error.message : String(error ?? 'Remote search failed')
  const lower = message.toLowerCase()
  if (
    lower.includes('unsupported')
    || lower.includes('unknown channel')
    || lower.includes('not registered')
    || lower.includes('unavailable')
    || lower.includes('not allowed')
  ) {
    return { reason: 'unsupported', message }
  }
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('cancel') || lower.includes('abort')) {
    return { reason: 'timeout', message }
  }
  return { reason: 'error', message }
}

function tagRemoteHit(hit: SessionSearchHit, host: FanOutDeviceDescriptor): SessionSearchHit {
  const rawSession = (hit.session && typeof hit.session === 'object' ? hit.session : {}) as Record<string, unknown>
  const rawId = typeof rawSession.id === 'string' ? rawSession.id : ''
  const parsed = rawId ? parseDeviceIdentity(rawId) : null
  const wrappedId = rawId
    ? (parsed?.hostId === host.id ? rawId : deviceIdentity(host.id, parsed ? parsed.id : rawId))
    : ''
  const hostName = host.name || host.id
  return {
    ...hit,
    session: {
      ...rawSession,
      ...(wrappedId ? { id: wrappedId } : {}),
      hostId: host.id,
      hostName,
    },
    deviceId: host.id,
    deviceName: hostName,
  }
}

function hitTimestamp(hit: SessionSearchHit): number {
  const session = (hit.session && typeof hit.session === 'object' ? hit.session : {}) as Record<string, unknown>
  const updated = typeof session.updatedAt === 'number' ? session.updatedAt : 0
  const created = typeof session.createdAt === 'number' ? session.createdAt : 0
  const matched = typeof hit.matchedAt === 'number' ? hit.matchedAt : 0
  return Math.max(updated, created, matched)
}

/**
 * Parallel cross-computer session search fan-out:
 * - Local host always executes first-class with full cursor pagination.
 * - Online remote computers receive a non-recursive (`includeRemote: false`)
 *   copy over `callOnDeviceRead` with a bounded timeout.
 * - Offline, timed-out, or older remote computers degrade gracefully into
 *   `remoteFailures` without failing or blocking local results.
 */
export async function fanOutSessionSearch(
  rawRequest: SessionSearchRequest | undefined,
  deps: SessionSearchFanOutDeps,
): Promise<SessionSearchResponse> {
  const req: SessionSearchRequest = rawRequest && typeof rawRequest === 'object'
    ? { ...rawRequest }
    : { query: '' }
  const localReq: SessionSearchRequest = { ...req, includeRemote: false }

  const allDevices = deps.devices().filter(device => Boolean(device?.id))
  // Skip remote fan-out when explicitly disabled, when paginating a local cursor,
  // or when scoped to a local workspace/project root that remote machines do not own.
  const shouldFanOut = req.includeRemote !== false
    && allDevices.length > 0
    && !req.cursor
    && !req.workspaceId
    && !req.projectRoot

  if (!shouldFanOut) {
    return deps.callLocal(localReq)
  }

  const remoteFailures: SessionSearchRemoteFailure[] = []
  const onlineDevices: FanOutDeviceDescriptor[] = []
  for (const device of allDevices) {
    if (device.connected && device.status === 'online') {
      onlineDevices.push(device)
    } else {
      remoteFailures.push({
        hostId: device.id,
        deviceName: device.name || device.id,
        reason: 'offline',
      })
    }
  }

  const timeoutMs = deps.remoteTimeoutMs ?? DEFAULT_REMOTE_SEARCH_TIMEOUT_MS
  const remoteReq: SessionSearchRequest = {
    query: req.query,
    limit: Math.min(req.limit ?? 20, 20),
    archiveScope: req.archiveScope,
    ...(req.roles?.length ? { roles: req.roles } : {}),
    ...(req.sinceMs !== undefined ? { sinceMs: req.sinceMs } : {}),
    ...(req.untilMs !== undefined ? { untilMs: req.untilMs } : {}),
    ...(req.maxHitsPerSession !== undefined ? { maxHitsPerSession: req.maxHitsPerSession } : {}),
    budgetMs: Math.min(req.budgetMs ?? 1500, timeoutMs),
    includeRemote: false,
  }

  const [localOutcome, ...remoteOutcomes] = await Promise.allSettled([
    deps.callLocal(localReq),
    ...onlineDevices.map(device =>
      deps.callRemote(device.id, remoteReq, timeoutMs).then(res => ({ device, res })),
    ),
  ])

  const localRes: SessionSearchResponse = localOutcome.status === 'fulfilled'
    ? localOutcome.value
    : { items: [], hasMore: false, complete: false }

  const remoteHits: SessionSearchHit[] = []
  for (let i = 0; i < remoteOutcomes.length; i++) {
    const device = onlineDevices[i]!
    const outcome = remoteOutcomes[i]!
    if (outcome.status === 'fulfilled') {
      const items = Array.isArray(outcome.value.res?.items) ? outcome.value.res.items : []
      for (const hit of items) {
        remoteHits.push(tagRemoteHit(hit, device))
      }
    } else {
      const classified = classifyRemoteSearchError(outcome.reason)
      remoteFailures.push({
        hostId: device.id,
        deviceName: device.name || device.id,
        reason: classified.reason,
        message: classified.message,
      })
    }
  }

  // If local search failed AND no remote hits arrived, propagate the local error.
  if (localOutcome.status === 'rejected' && remoteHits.length === 0) {
    throw localOutcome.reason
  }

  const combined = [...(Array.isArray(localRes.items) ? localRes.items : []), ...remoteHits]
  const seen = new Set<string>()
  const deduped: SessionSearchHit[] = []
  for (const hit of combined) {
    const sid = typeof (hit.session as any)?.id === 'string' ? (hit.session as any).id : ''
    const key = `${sid}:${hit.subagentId ?? ''}:${hit.messageUuid ?? ''}:${hit.turnId ?? ''}:${hit.role}`
    if (!sid || seen.has(key)) continue
    seen.add(key)
    deduped.push(hit)
  }
  deduped.sort((a, b) => hitTimestamp(b) - hitTimestamp(a))

  return {
    ...localRes,
    items: deduped,
    ...(remoteFailures.length > 0 ? { remoteFailures } : {}),
  }
}
