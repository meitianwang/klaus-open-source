const PREFIX = 'device:'

export function deviceIdentity(hostId: string, id: string): string {
  return `${PREFIX}${encodeURIComponent(hostId)}:${encodeURIComponent(id)}`
}

export function parseDeviceIdentity(value: unknown): { hostId: string; id: string } | null {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) return null
  const parts = value.slice(PREFIX.length).split(':')
  if (parts.length !== 2) return null
  try {
    const hostId = decodeURIComponent(parts[0]!), id = decodeURIComponent(parts[1]!)
    return hostId && id ? { hostId, id } : null
  } catch { return null }
}

const ID_FIELDS = new Set(['sessionId', 'parentSessionId', 'childSessionId', 'threadId', 'forkedFrom', 'workspaceId', 'requestId'])
export interface IdentitySchema {
  channel: string
  kind: 'request' | 'response' | 'event'
}
const ENTITY_CHANNELS = new Set([
  'session:new', 'session:fork', 'session:list', 'session:list-archived',
  'side-task:list', 'side-task:create', 'terminal:start', 'terminal:data', 'terminal:exit',
  'session:updated', 'workspaces:save', 'workspaces:delete', 'side-task:touch', 'side-task:close',
  'terminal:write', 'terminal:resize', 'terminal:kill',
])
const RECORD_ARRAYS = new Set(['sessions', 'workspaces', 'requests', 'pending', 'approvals', 'elicitations', 'messages', 'agentNotifications'])
const RECORD_OBJECTS = new Set(['session', 'child', 'parent', 'request', 'approval', 'elicitation', 'question'])
const identityChannel = (channel: string) =>
  /^(session:|chat:|permission:|elicit:|question:|planning-input:|plan:|agents:|goal:|tasks:|side-task:|terminal:|workspaces:|workspace:|diff:|artifacts:|engine:|spec:|run-preview:|background-process:|digram:|model3d:|device-projects:|usage:)/.test(channel)
const requestEntityChannel = (channel: string) =>
  channel.startsWith('terminal:') || ['workspaces:save', 'workspaces:delete', 'side-task:touch', 'side-task:close'].includes(channel)

/** Rewrite only declared desktop envelopes; arbitrary tool JSON is opaque. */
export function mapDeviceIdentities(value: unknown, hostId: string, direction: 'to-host' | 'to-renderer', schema: boolean | IdentitySchema = false): any {
  const typed = typeof schema === 'object' ? schema : undefined
  const entity = typeof schema === 'boolean' ? schema : schema.kind === 'request' ? requestEntityChannel(schema.channel) : ENTITY_CHANNELS.has(schema.channel)
  if (typed && !identityChannel(typed.channel)) return value
  const identity = (item: string): string => {
    const parsed = parseDeviceIdentity(item)
    if (direction === 'to-host') {
      if (parsed && parsed.hostId !== hostId) throw new Error('A request cannot combine identities from different devices.')
      return parsed?.id ?? item
    }
    return parsed?.hostId === hostId ? item : deviceIdentity(hostId, item)
  }
  const record = (input: unknown, entityId = false): any => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input
    const out: Record<string, unknown> = { ...(input as Record<string, unknown>) }
    for (const [key, item] of Object.entries(out)) {
      if ((ID_FIELDS.has(key) || key === 'id' && entityId) && typeof item === 'string' && item) out[key] = identity(item)
      if (typed?.channel === 'session:runtime-state' && (key === 'sessionIds' || key === 'unavailableSessionIds') && Array.isArray(item)) {
        out[key] = item.map(entry => (typeof entry === 'string' && entry ? identity(entry) : entry))
        continue
      }
      // Requests have one typed envelope. Their contents and user-selected data
      // must not gain routing semantics merely by containing an identity key.
      if (typed?.kind === 'request' && !(typed.channel === 'agents:save-tasks' && key === 'tasks')) continue
      const containerChannel = typed?.channel || ''
      const structuredSessions = !typed || /^(session:|agents:|permission:|elicit:|question:|planning-input:|plan:)/.test(containerChannel) || typed.kind === 'event' && containerChannel === 'chat:event:batch'
      const structuredGroups = /^(workspaces:|device-projects:)/.test(containerChannel)
      if (typed?.kind === 'event' && typed.channel === 'chat:event:batch' && (input as any).type === 'agent_progress' && key === 'event') out[key] = record(item)
      else if (typed?.kind === 'response' && (typed.channel === 'device-projects:register-target' || typed.channel === 'device-projects:clone') && key === 'target') out[key] = record(item)
      else if (structuredSessions && RECORD_OBJECTS.has(key)) out[key] = record(item)
      else if (((structuredSessions && RECORD_ARRAYS.has(key)) || structuredGroups && key === 'workspaces') && Array.isArray(item)) {
        const rowsAreEntities = key === 'sessions' || key === 'workspaces'
        out[key] = item.map(row => record(row, rowsAreEntities))
      } else if (key === 'tasks' && (containerChannel.startsWith('agents:') || (input as any).type === 'tasks_changed') && item && typeof item === 'object' && !Array.isArray(item)) {
        out[key] = Object.fromEntries(Object.entries(item).map(([taskId, task]) => [taskId, record(task)]))
      }
    }
    return out
  }
  const visit = (input: unknown): any => Array.isArray(input) ? input.map(visit) : record(input, entity)
  return visit(value)
}

export function requestDevice(args: unknown[], channel?: string): { explicit: boolean; hostId: string | null } {
  if (channel && !identityChannel(channel)) return { explicit: false, hostId: null }
  let explicit = false, hostId: string | null = null
  let localSession = false
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    for (const key of ID_FIELDS) {
      const item = (value as Record<string, unknown>)[key]
      if (typeof item !== 'string' || !item) continue
      if (['sessionId', 'parentSessionId', 'threadId', 'requestId'].includes(key)) explicit = true
      const parsed = parseDeviceIdentity(item)
      if (!parsed && ['sessionId', 'parentSessionId', 'threadId'].includes(key)) localSession = true
      if (!parsed) continue
      if (hostId && hostId !== parsed.hostId) throw new Error('A request cannot target multiple devices.')
      hostId = parsed.hostId; explicit = true
    }
    const entity = !channel || requestEntityChannel(channel) ? parseDeviceIdentity((value as Record<string, unknown>).id) : null
    if (entity) {
      if (hostId && hostId !== entity.hostId) throw new Error('A request cannot target multiple devices.')
      hostId = entity.hostId; explicit = true
    }
  }
  args.forEach(visit)
  if (localSession && hostId) throw new Error('A request cannot combine local and remote sessions.')
  return { explicit, hostId }
}
