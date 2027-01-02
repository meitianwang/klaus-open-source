export interface SessionPendingPromptRequest {
  requestId: string
  sessionId?: string
  turnId?: string
  toolName?: string
  toolCallId?: string
  toolInput?: { planFilePath?: unknown; questions?: unknown[] } & Record<string, unknown>
  prompt?: string
  metadata?: Record<string, unknown>
  responseChannel?: 'elicit' | 'async-question'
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
  resolveAsyncQuestion?: (resolution: {
    sessionId: string
    requestId: string
    turnId: string
    state: 'pending' | 'answered' | 'expired' | 'cancelled'
    answers: Record<string, string>
  }) => void
  readAsyncQuestionTurnId?: (sessionId: string, requestId: string) => string | null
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

export function resolvePendingAsyncQuestionPrompt(resolution: {
  sessionId: string
  requestId: string
  turnId: string
  state: 'pending' | 'answered' | 'expired' | 'cancelled'
  answers: Record<string, string>
}): void {
  binding?.resolveAsyncQuestion?.(resolution)
}

export function readPendingAsyncQuestionTurnId(sessionId: string, requestId: string): string | null {
  return binding?.readAsyncQuestionTurnId?.(sessionId, requestId) ?? null
}
