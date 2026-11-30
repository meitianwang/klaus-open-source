export interface DeviceRoot {
  path: string
  gitRoot: string | null
  repository: string | null
  relativePath: string
}

export interface DeviceProjectContext {
  roots: DeviceRoot[]
  projects: DeviceRoot[]
  workspaces: Array<{ id: string; name: string; roots: DeviceRoot[] }>
  homeDir?: string | null
}

export interface DeviceRunTarget {
  workdir: string | null
  workspaceId: string | null
  roots: string[]
}

function childPath(root: string, relative: string): string {
  const separator = root.includes('\\') ? '\\' : '/'
  return relative ? root.replace(/[\\/]+$/, '') + separator + relative.replace(/[\\/]/g, separator) : root
}

/** Match repository identity across computers and retain every selected root's relative directory. */
export function matchingDeviceTarget(source: DeviceProjectContext, remote: DeviceProjectContext): DeviceRunTarget | null {
  if (!source.roots.length) return { workdir: null, workspaceId: null, roots: [] }
  const candidates = [...remote.projects, ...remote.workspaces.flatMap(workspace => workspace.roots)]
  const paths: string[] = []
  for (const root of source.roots) {
    if (!root.repository) return null
    const match = candidates.find(candidate => candidate.repository === root.repository && candidate.gitRoot)
    if (!match?.gitRoot) return null
    paths.push(childPath(match.gitRoot, root.relativePath))
  }
  if (paths.length > 1) {
    const workspace = remote.workspaces.find(candidate => candidate.roots.length === paths.length
      && candidate.roots.every((root, index) => root.path === paths[index]))
    return { workdir: paths[0], workspaceId: workspace?.id ?? null, roots: paths }
  }
  return { workdir: paths[0], workspaceId: null, roots: paths }
}

const DEVICE_PROJECT_PREFIX = 'device:'
const DEVICE_WORKSPACE_PREFIX = 'ws:device:'

export function deviceProjectKey(hostId: string, workdir: string): string {
  return `${DEVICE_PROJECT_PREFIX}${hostId}:${workdir}`
}

export function parseDeviceProjectKey(key: string | null | undefined): { hostId: string; workdir: string } | null {
  if (!key || !key.startsWith(DEVICE_PROJECT_PREFIX)) return null
  const rest = key.slice(DEVICE_PROJECT_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  const hostId = rest.slice(0, sep)
  const workdir = rest.slice(sep + 1)
  return hostId && workdir ? { hostId, workdir } : null
}

export function deviceWorkspaceKey(hostId: string, workspaceId: string): string {
  return `${DEVICE_WORKSPACE_PREFIX}${hostId}:${workspaceId}`
}

export function parseDeviceWorkspaceKey(key: string | null | undefined): { hostId: string; workspaceId: string } | null {
  if (!key || !key.startsWith(DEVICE_WORKSPACE_PREFIX)) return null
  const rest = key.slice(DEVICE_WORKSPACE_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  const hostId = rest.slice(0, sep)
  const workspaceId = rest.slice(sep + 1)
  return hostId && workspaceId ? { hostId, workspaceId } : null
}

