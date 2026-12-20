// Single owner of startup interrupted-session recovery presentation state.
// Reads host snapshots via pull + push, tracks the user's checkbox selection
// locally (defaulting to checked on first arrival), and never auto-resumes.
import {
  emptyInterruptedRecoverySnapshot,
  type InterruptedRecoverySnapshot,
  type RecoveryResolveRequest,
  type RecoveryResolveResult,
} from '../../../../contracts/session-recovery'

export interface SessionRecoveryUiSnapshot extends InterruptedRecoverySnapshot {
  selectedIds: string[]
}

interface SessionRecoveryBridge {
  recoveryState?: () => Promise<InterruptedRecoverySnapshot>
  recoveryResolve?: (request: RecoveryResolveRequest) => Promise<RecoveryResolveResult>
}

interface HostApi {
  session?: SessionRecoveryBridge
  on?: {
    sessionRecoveryState?: (cb: (snapshot: InterruptedRecoverySnapshot) => void) => unknown
  }
}

function host(): HostApi {
  if (typeof window === 'undefined') return {}
  return (window as unknown as { klaus?: HostApi }).klaus ?? {}
}

type Listener = () => void

const listeners = new Set<Listener>()
let hostSnapshot: InterruptedRecoverySnapshot = emptyInterruptedRecoverySnapshot()
let selectedSet = new Set<string>()
let knownIds = new Set<string>()
let uiSnapshot: SessionRecoveryUiSnapshot = { ...hostSnapshot, selectedIds: [] }

function rebuild(): void {
  const orderedSelected = hostSnapshot.items
    .filter(item => selectedSet.has(item.sessionId))
    .map(item => item.sessionId)
  uiSnapshot = {
    ...hostSnapshot,
    items: hostSnapshot.items.map(item => ({ ...item })),
    selectedIds: orderedSelected,
  }
}

function emit(): void {
  rebuild()
  for (const listener of Array.from(listeners)) listener()
}

export function applySessionRecoverySnapshot(next: InterruptedRecoverySnapshot | null | undefined): void {
  const safe = next && Array.isArray(next.items) ? next : emptyInterruptedRecoverySnapshot()
  const nextIds = new Set(safe.items.map(item => item.sessionId))
  const updatedSelected = new Set<string>()
  for (const item of safe.items) {
    // New arrivals default to checked so a post-update batch is one click away,
    // while existing items keep whatever the user already toggled.
    if (!knownIds.has(item.sessionId) || selectedSet.has(item.sessionId)) {
      updatedSelected.add(item.sessionId)
    }
  }
  hostSnapshot = {
    visible: Boolean(safe.visible && safe.items.length > 0),
    scanning: Boolean(safe.scanning),
    busy: Boolean(safe.busy),
    items: safe.items.map(item => ({ ...item })),
    lastError: typeof safe.lastError === 'string' ? safe.lastError : null,
  }
  knownIds = nextIds
  selectedSet = updatedSelected
  emit()
}

export function toggleRecoveryItem(sessionId: string): void {
  if (hostSnapshot.busy) return
  if (!knownIds.has(sessionId)) return
  if (selectedSet.has(sessionId)) selectedSet.delete(sessionId)
  else selectedSet.add(sessionId)
  emit()
}

export function setAllRecoveryItemsSelected(selected: boolean): void {
  if (hostSnapshot.busy) return
  selectedSet = selected ? new Set(knownIds) : new Set()
  emit()
}

export async function resumeSelectedRecoveryItems(): Promise<RecoveryResolveResult | null> {
  if (hostSnapshot.busy || selectedSet.size === 0) return null
  const api = host().session
  if (!api?.recoveryResolve) return null
  const resumeIds = hostSnapshot.items
    .filter(item => selectedSet.has(item.sessionId))
    .map(item => item.sessionId)
  if (resumeIds.length === 0) return null
  hostSnapshot = { ...hostSnapshot, busy: true, lastError: null }
  emit()
  try {
    const result = await api.recoveryResolve({ action: 'resume', resumeIds })
    if (result?.snapshot) applySessionRecoverySnapshot(result.snapshot)
    return result
  } catch (error) {
    hostSnapshot = {
      ...hostSnapshot,
      busy: false,
      lastError: error instanceof Error ? error.message : String(error),
    }
    emit()
    return null
  }
}

export async function keepAllRecoveryItemsPaused(): Promise<RecoveryResolveResult | null> {
  if (hostSnapshot.busy) return null
  const api = host().session
  if (!api?.recoveryResolve) return null
  hostSnapshot = { ...hostSnapshot, busy: true, lastError: null }
  emit()
  try {
    const result = await api.recoveryResolve({ action: 'pause-all' })
    if (result?.snapshot) applySessionRecoverySnapshot(result.snapshot)
    return result
  } catch (error) {
    hostSnapshot = {
      ...hostSnapshot,
      busy: false,
      lastError: error instanceof Error ? error.message : String(error),
    }
    emit()
    return null
  }
}

export function sessionRecoverySnapshot(): SessionRecoveryUiSnapshot {
  return uiSnapshot
}

export function subscribeSessionRecovery(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

let started = false
let unsubscribeHost: Array<() => void> = []

export function startSessionRecovery(): void {
  if (started || typeof window === 'undefined') return
  started = true
  const api = host()
  void api.session?.recoveryState?.().then(next => applySessionRecoverySnapshot(next)).catch(() => {})
  const sub = api.on?.sessionRecoveryState?.(next => applySessionRecoverySnapshot(next))
  if (typeof sub === 'function') unsubscribeHost = [sub as () => void]
}

export function resetSessionRecovery(): void {
  for (const unsubscribe of unsubscribeHost) unsubscribe()
  unsubscribeHost = []
  started = false
  hostSnapshot = emptyInterruptedRecoverySnapshot()
  selectedSet = new Set()
  knownIds = new Set()
  listeners.clear()
  rebuild()
}
