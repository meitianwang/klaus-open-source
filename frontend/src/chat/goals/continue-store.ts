import { useSyncExternalStore } from 'react'

export interface GoalContinueSessionState {
  resumable: boolean
  continuing: boolean
}

const DEFAULT_STATE: GoalContinueSessionState = Object.freeze({
  resumable: false,
  continuing: false,
})

const states = new Map<string, GoalContinueSessionState>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

export function subscribeGoalContinueState(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getGoalContinueSessionState(sessionId: string | null | undefined): GoalContinueSessionState {
  if (!sessionId) return DEFAULT_STATE
  return states.get(sessionId) ?? DEFAULT_STATE
}

export function setGoalContinueSessionState(sessionId: string, next: GoalContinueSessionState): void {
  if (!sessionId) return
  const prev = states.get(sessionId) ?? DEFAULT_STATE
  if (prev.resumable === next.resumable && prev.continuing === next.continuing) return
  if (!next.resumable && !next.continuing) {
    if (!states.delete(sessionId)) return
  } else {
    states.set(sessionId, Object.freeze({ resumable: next.resumable, continuing: next.continuing }))
  }
  emit()
}

export function forgetGoalContinueSessionState(sessionId: string): void {
  if (sessionId && states.delete(sessionId)) emit()
}

export function resetGoalContinueSessionStates(): void {
  if (states.size === 0) return
  states.clear()
  emit()
}

export function useGoalContinueSessionState(sessionId: string | null | undefined): GoalContinueSessionState {
  const getSnapshot = () => getGoalContinueSessionState(sessionId)
  return useSyncExternalStore(
    subscribeGoalContinueState,
    getSnapshot,
    getSnapshot,
  )
}

export function triggerGoalResumeContinue(sessionId: string): void {
  if (!sessionId) return
  const win = typeof window !== 'undefined' ? (window as any) : undefined
  if (typeof win?.klausRequestTurnContinue === 'function') {
    win.klausRequestTurnContinue(sessionId)
    return
  }
  void win?.klaus?.chat?.continueTurn?.(sessionId)
}
