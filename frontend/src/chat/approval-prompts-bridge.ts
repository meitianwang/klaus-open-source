export interface SessionPendingPromptRequest {
  requestId: string
  sessionId?: string
  toolName?: string
  toolCallId?: string
  toolInput?: { planFilePath?: unknown; questions?: unknown[] } & Record<string, unknown>
  prompt?: string
  metadata?: Record<string, unknown>
  responseChannel?: 'elicit'
  agentType?: string
  snapshotTimestamp?: string
}

export interface SessionPendingPromptItem {
  kind: 'permission' | 'ask' | 'elicit'
  req: SessionPendingPromptRequest
  sessionId: string
  startedAt: number
}

interface ApprovalPromptsBridgeBinding {
  listForSessions: (sessionIds: readonly string[]) => SessionPendingPromptItem[]
  subscribeExternal?: (listener: () => void) => () => void
  resolveLiveApproval?: (sessionId: string, requestId: string, resolution: unknown) => void
}

let binding: ApprovalPromptsBridgeBinding | null = null
const listeners = new Set<() => void>()
let externalUnsub: (() => void) | null = null

export function bindApprovalPromptsBridge(next: ApprovalPromptsBridgeBinding | null): void {
  externalUnsub?.()
  externalUnsub = null
  binding = next
  if (next?.subscribeExternal) {
    externalUnsub = next.subscribeExternal(() => {
      for (const listener of listeners) listener()
    })
  }
  for (const listener of listeners) listener()
}

export function notifyApprovalPromptsChanged(): void {
  for (const listener of listeners) listener()
}

export function subscribeSessionApprovalPrompts(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function listPendingPromptsForSessions(sessionIds: readonly string[]): SessionPendingPromptItem[] {
  if (!binding || !sessionIds || sessionIds.length === 0) return []
  return binding.listForSessions(sessionIds)
}

export function resolvePendingApprovalPrompt(sessionId: string, requestId: string, resolution: unknown): void {
  binding?.resolveLiveApproval?.(sessionId, requestId, resolution)
}
