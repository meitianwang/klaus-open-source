// Shared contract types for startup recovery of interrupted local sessions.
// Kept free of Node or DOM dependencies so main, bridge, and renderer share one shape.

export type RecoveryInterruptReason = 'update' | 'restart' | 'quit' | 'crash';

export type RecoveryTailStatus = 'interrupted' | 'failed' | 'unfinished';

export interface InterruptedRecoveryItem {
  sessionId: string;
  title: string;
  projectName: string | null;
  reason: RecoveryInterruptReason;
  tailStatus: RecoveryTailStatus;
  tailTurnId: string | null;
  interruptedAtMs: number;
  isBot: boolean;
  error: string | null;
}

export interface InterruptedRecoverySnapshot {
  visible: boolean;
  scanning: boolean;
  busy: boolean;
  items: InterruptedRecoveryItem[];
  lastError: string | null;
}

export interface RecoveryResolveRequest {
  action: 'resume' | 'pause-all';
  resumeIds?: string[];
}

export interface RecoveryResolveFailure {
  sessionId: string;
  error: string;
}

export interface RecoveryResolveResult {
  ok: boolean;
  resumedIds: string[];
  pausedIds: string[];
  failed: RecoveryResolveFailure[];
  snapshot: InterruptedRecoverySnapshot;
}

export function emptyInterruptedRecoverySnapshot(): InterruptedRecoverySnapshot {
  return {
    visible: false,
    scanning: false,
    busy: false,
    items: [],
    lastError: null,
  };
}
