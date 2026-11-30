import { cachedDevices, cachedHostProjects, callOnDevice } from '../../bridge/ipc'
import { parseDeviceIdentity } from '../../bridge/remote-identity'
import { deviceProjectKey, deviceWorkspaceKey, parseDeviceProjectKey, parseDeviceWorkspaceKey } from './device-location-model'

export interface RemoteWorkspaceEntry {
  id: string
  name: string
  roots: string[]
}

export interface RemoteProjectRow {
  key: string
  workdir: string
  name: string
  hostId: string
  updatedAt: number
}

const deviceProjectRegistries = new Map<string, { roots: string[]; labels: Record<string, string>; activeRoot: string | null }>()
const deviceWorkspaceRegistries = new Map<string, RemoteWorkspaceEntry[]>()
const remoteHostProjectsInflight = new Set<string>()

function basenameOf(target: string): string {
  const trimmed = target.replace(/[\\/]+$/, '')
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

export function deviceDisplayName(hostId: string): string {
  return cachedDevices().hosts.find(device => device.id === hostId)?.name || hostId
}

export function clearRemoteDeviceRegistries(): void {
  deviceProjectRegistries.clear()
  deviceWorkspaceRegistries.clear()
}

export function evictRemoteHostRegistry(hostId: string): void {
  if (!hostId) return
  deviceProjectRegistries.delete(hostId)
  deviceWorkspaceRegistries.delete(hostId)
}

export function hasRemoteHostProjectRegistry(hostId: string): boolean {
  return deviceProjectRegistries.has(hostId)
}

export function setRemoteHostProjectRegistry(
  hostId: string,
  next: { roots: string[]; labels: Record<string, string>; activeRoot: string | null },
): void {
  deviceProjectRegistries.set(hostId, next)
}

export function remoteHostWorkspaces(hostId: string): RemoteWorkspaceEntry[] {
  return deviceWorkspaceRegistries.get(hostId) || []
}

export function allRemoteHostWorkspaces(): Array<[string, RemoteWorkspaceEntry[]]> {
  return [...deviceWorkspaceRegistries.entries()]
}

export function knownRemoteProjectHostIds(): string[] {
  return [...deviceProjectRegistries.keys()]
}

export function hostProjectRegistry(
  hostId: string,
  normalizeWorkdir: (raw: string | null | undefined) => string | null,
): { roots: string[]; labels: Record<string, string>; activeRoot: string | null } {
  const existing = deviceProjectRegistries.get(hostId)
  if (existing) return existing
  const cached = cachedHostProjects(hostId)
  if (cached) {
    const roots = Array.isArray(cached.projects)
      ? cached.projects
          .map((root: unknown) => normalizeWorkdir(typeof root === 'string' ? root : (root as { path?: string } | null)?.path))
          .filter((r): r is string => !!r)
      : []
    const seeded = {
      roots: [...new Set(roots)],
      labels: {},
      activeRoot: roots[0] ?? null,
    }
    deviceProjectRegistries.set(hostId, seeded)
    if (Array.isArray(cached.workspaces) && !deviceWorkspaceRegistries.has(hostId)) {
      deviceWorkspaceRegistries.set(
        hostId,
        cached.workspaces
          .map((w: { id?: string; name?: string; roots?: Array<string | { path?: string }> }) => ({
            id: parseDeviceIdentity(w?.id)?.id ?? String(w?.id || ''),
            name: String(w?.name || ''),
            roots: Array.isArray(w?.roots)
              ? w.roots.map((r: string | { path?: string }) => typeof r === 'string' ? r : r?.path).filter((r): r is string => !!r)
              : [],
          }))
          .filter((w: RemoteWorkspaceEntry) => !!w.id && w.roots.length > 0),
      )
    }
    return seeded
  }
  return { roots: [], labels: {}, activeRoot: null }
}

export async function refreshRemoteHostProjects(
  hostId: string,
  normalizeWorkdir: (raw: string | null | undefined) => string | null,
  onUpdated: () => void,
): Promise<void> {
  if (!hostId || remoteHostProjectsInflight.has(hostId)) return
  remoteHostProjectsInflight.add(hostId)
  try {
    const [projRes, wsRes] = await Promise.all([
      callOnDevice(hostId, 'projects:list').catch(() => null) as Promise<{ roots?: Array<string | { path?: string }>; labels?: Record<string, string>; activeRoot?: string | null } | null>,
      callOnDevice(hostId, 'workspaces:list').catch(() => null) as Promise<{ workspaces?: Array<{ id?: string; name?: string; roots?: string[] }> } | null>,
    ])
    if (projRes && Array.isArray(projRes.roots)) {
      const roots = projRes.roots
        .map((root: string | { path?: string }) => normalizeWorkdir(typeof root === 'string' ? root : root?.path))
        .filter((r): r is string => !!r)
      deviceProjectRegistries.set(hostId, {
        roots: [...new Set(roots)],
        labels: projRes.labels && typeof projRes.labels === 'object' ? projRes.labels : {},
        activeRoot: normalizeWorkdir(projRes.activeRoot),
      })
    }
    if (wsRes && Array.isArray(wsRes.workspaces)) {
      deviceWorkspaceRegistries.set(
        hostId,
        wsRes.workspaces
          .map((w: { id?: string; name?: string; roots?: string[] }) => ({
            id: parseDeviceIdentity(w?.id)?.id ?? String(w?.id || ''),
            name: String(w?.name || ''),
            roots: Array.isArray(w?.roots) ? w.roots.filter((r: unknown): r is string => typeof r === 'string') : [],
          }))
          .filter((w: RemoteWorkspaceEntry) => !!w.id && w.roots.length > 0),
      )
    }
    onUpdated()
  } finally {
    remoteHostProjectsInflight.delete(hostId)
  }
}

export function remoteProjectRowsForHost<TSession extends { id: string; workdir?: string | null; projectRoot?: string | null; workspaceId?: string | null; friendGroupId?: string | null; threadSource?: string | null; automation?: { taskId?: string | null } | null; updatedAt?: number }>(
  hostId: string,
  sessions: readonly TSession[],
  normalizeWorkdir: (raw: string | null | undefined) => string | null,
  comparisonKey: (workdir: string) => string,
  isChatSession: (session: TSession) => boolean,
  options: { withHostSuffix?: boolean } = {},
): RemoteProjectRow[] {
  const registry = hostProjectRegistry(hostId, normalizeWorkdir)
  const hostSuffix = options.withHostSuffix ? ` · ${deviceDisplayName(hostId)}` : ''
  const projects = new Map<string, RemoteProjectRow>()
  const pushRemote = (rawWorkdir: string | null | undefined, session: TSession | null = null) => {
    const normalized = normalizeWorkdir(rawWorkdir)
    if (!normalized) return
    const key = deviceProjectKey(hostId, normalized)
    const baseName = registry.labels[normalized] || basenameOf(normalized) || normalized
    const existing = projects.get(key) || {
      key,
      workdir: normalized,
      name: `${baseName}${hostSuffix}`,
      hostId,
      updatedAt: 0,
    }
    if (session) existing.updatedAt = Math.max(existing.updatedAt, session.updatedAt || 0)
    projects.set(key, existing)
  }
  for (const root of registry.roots) pushRemote(root)
  for (const session of sessions) {
    const remote = parseDeviceIdentity(session.id)
    if (!remote || remote.hostId !== hostId) continue
    if (session.workspaceId || session.friendGroupId || session.threadSource === 'automation' || session.automation?.taskId) continue
    if (!isChatSession(session)) continue
    pushRemote(normalizeWorkdir(session.projectRoot) || normalizeWorkdir(session.workdir), session)
  }
  const rank = new Map(registry.roots.map((root, index) => [comparisonKey(root), index]))
  return [...projects.values()].sort((a, b) => {
    const ar = rank.get(comparisonKey(a.workdir))
    const br = rank.get(comparisonKey(b.workdir))
    if (ar !== undefined && br !== undefined) return ar - br
    if (ar !== undefined && br !== undefined) return 0
    if (ar !== undefined) return -1
    if (br !== undefined) return 1
    return a.name.localeCompare(b.name) || a.workdir.localeCompare(b.workdir)
  })
}

export { deviceProjectKey, deviceWorkspaceKey, parseDeviceProjectKey, parseDeviceWorkspaceKey }
