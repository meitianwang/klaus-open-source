import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendPrivateJsonLine, ensurePrivateDirectory, ensurePrivateFileMode } from './private-file';

export const COMPUTER_USE_ACTION_LEDGER_FILE = 'computer-use-action-ledger.jsonl';
export const COMPUTER_USE_ACTION_LEDGER_MAX_BYTES = 1024 * 1024;
export const COMPUTER_USE_ACTION_LEDGER_MAX_LIST = 200;
const MAX_SUMMARY_CHARS = 120;

export type ComputerUseActionKind = 'observe' | 'guide' | 'pointer' | 'keyboard' | 'app' | 'system';
export type ComputerUseActionTrack = 'fast' | 'strong' | 'local';
export type ComputerUseActionStatus = 'completed' | 'error' | 'cancelled' | 'paused';
export type ComputerUseUndoHint = 'clear_guide' | 'restore_focus' | 'manual_only' | 'none';

export interface ComputerUseLedgerEntry {
  id: string;
  at: string;
  sessionId: string;
  turnId: string;
  toolName: string;
  actionKind: ComputerUseActionKind;
  appSelector?: string;
  targetSummary?: string;
  redactedInput?: boolean;
  modelSource?: string;
  modelId?: string;
  track?: ComputerUseActionTrack;
  frameSkipped?: boolean;
  durationMs: number;
  status: ComputerUseActionStatus;
  undoHint: ComputerUseUndoHint;
  previousFocusApp?: string;
  batchId?: string;
  batchStepIndex?: number;
}

export type ComputerUseLedgerInput = Omit<ComputerUseLedgerEntry, 'id' | 'at'> & {
  id?: string;
  at?: string;
};

export interface ComputerUseLedgerListOptions {
  sessionId?: string;
  limit?: number;
}

export interface ComputerUseActionLedgerOptions {
  maxBytes?: number;
  log?: (message: string) => void;
}

export interface ComputerUseUndoResult {
  ok: boolean;
  kind: ComputerUseUndoHint | 'not_found';
  message: string;
}

const PASSWORD_FIELD_PATTERN = /(?:axsecuretextfield|securetext|password|passcode|pin\s*code|secret|otp|token)/i;
const IMAGE_DATA_PATTERN = /(?:data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]{16,}|\/9j\/[a-z0-9+/=]{24,}|iVBORw0KGgo[a-z0-9+/=]{16,})/i;

/** Detect whether an accessibility element looks like a password/secret input field. */
export function isSensitiveTargetElement(element?: {
  role?: string;
  subrole?: string;
  name?: string;
  description?: string;
  isPassword?: boolean;
} | null): boolean {
  if (!element) return false;
  if (element.isPassword === true) return true;
  const hay = [element.role, element.subrole, element.name, element.description]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ');
  return PASSWORD_FIELD_PATTERN.test(hay);
}

/**
 * Produce a privacy-minimized summary of text input without ever storing
 * plaintext values. Sensitive/password inputs hide even the character length.
 */
export function summarizeTextInput(text: string | undefined, sensitive: boolean): { summary: string; redactedInput: boolean } {
  if (sensitive) {
    return { summary: 'redacted_password_input', redactedInput: true };
  }
  const length = typeof text === 'string' ? Array.from(text).length : 0;
  return { summary: `text(len=${length})`, redactedInput: false };
}

/** Clamp and scrub any free-form target summary so screenshots or control chars never enter disk. */
export function sanitizeTargetSummary(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (IMAGE_DATA_PATTERN.test(cleaned)) return '[image_omitted]';
  return cleaned.length > MAX_SUMMARY_CHARS ? `${cleaned.slice(0, MAX_SUMMARY_CHARS - 1)}…` : cleaned;
}

/** Infer action kind and default undo hint for a Computer Use tool call. */
export function classifyToolAction(toolName: string, hasPreviousFocusApp = false): {
  actionKind: ComputerUseActionKind;
  undoHint: ComputerUseUndoHint;
} {
  if (toolName === 'show_screen_guide') {
    return { actionKind: 'guide', undoHint: 'clear_guide' };
  }
  if (toolName === 'clear_screen_guide') {
    return { actionKind: 'guide', undoHint: 'none' };
  }
  if (toolName === 'open_app') {
    return {
      actionKind: 'app',
      undoHint: hasPreviousFocusApp ? 'restore_focus' : 'none',
    };
  }
  if (toolName === 'get_app_state' || toolName === 'get_desktop_screenshot' || toolName === 'list_apps') {
    return {
      actionKind: hasPreviousFocusApp ? 'app' : 'observe',
      undoHint: hasPreviousFocusApp ? 'restore_focus' : 'none',
    };
  }
  if (
    toolName === 'type_text' || toolName === 'set_value' || toolName === 'paste'
    || toolName === 'press_key' || toolName === 'desktop_type_text'
    || toolName === 'desktop_paste' || toolName === 'desktop_press_key'
  ) {
    return { actionKind: 'keyboard', undoHint: 'manual_only' };
  }
  if (
    toolName === 'click' || toolName === 'drag' || toolName === 'scroll'
    || toolName === 'perform_secondary_action' || toolName === 'desktop_click'
    || toolName === 'desktop_move' || toolName === 'desktop_scroll'
    || toolName === 'desktop_drag' || toolName === 'desktop_drag_handle'
  ) {
    return { actionKind: 'pointer', undoHint: 'manual_only' };
  }
  if (toolName === 'batch_actions') {
    return { actionKind: 'pointer', undoHint: 'manual_only' };
  }
  if (toolName === 'quota_guard_switch' || toolName === 'quota_guard_pause' || toolName === 'fast_command') {
    return { actionKind: 'system', undoHint: 'none' };
  }
  return { actionKind: 'system', undoHint: 'none' };
}

function readJsonLines(filePath: string): ComputerUseLedgerEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, 'utf8');
    const entries: ComputerUseLedgerEntry[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<ComputerUseLedgerEntry>;
        if (typeof parsed.id === 'string' && typeof parsed.toolName === 'string' && typeof parsed.at === 'string') {
          entries.push(parsed as ComputerUseLedgerEntry);
        }
      } catch {
        // Ignore malformed partial lines.
      }
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Privacy-minimized local action ledger for Computer Use.
 *
 * Stored as owner-only (`0o700` dir / `0o600` file) JSON lines under the config
 * root, capped at 1 MiB with one `.previous` generation. Never stores raw
 * screenshots, image paths, or plaintext typed/password input.
 */
export class ComputerUseActionLedger {
  constructor(private readonly root: string, private readonly options: ComputerUseActionLedgerOptions = {}) {}

  get filePath(): string {
    return join(this.root, COMPUTER_USE_ACTION_LEDGER_FILE);
  }

  get previousPath(): string {
    return `${this.filePath}.previous`;
  }

  record(input: ComputerUseLedgerInput): ComputerUseLedgerEntry | undefined {
    const targetSummary = input.redactedInput
      ? 'redacted_password_input'
      : sanitizeTargetSummary(input.targetSummary);
    const appSelector = sanitizeTargetSummary(input.appSelector);
    const previousFocusApp = sanitizeTargetSummary(input.previousFocusApp);
    const entry: ComputerUseLedgerEntry = {
      id: input.id && input.id.trim() ? input.id.trim() : randomUUID(),
      at: input.at && input.at.trim() ? input.at.trim() : new Date().toISOString(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName: input.toolName,
      actionKind: input.actionKind,
      ...(appSelector ? { appSelector } : {}),
      ...(targetSummary ? { targetSummary } : {}),
      ...(input.redactedInput === true ? { redactedInput: true } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.track ? { track: input.track } : {}),
      ...(typeof input.frameSkipped === 'boolean' ? { frameSkipped: input.frameSkipped } : {}),
      durationMs: Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0)),
      status: input.status,
      undoHint: input.undoHint,
      ...(input.actionKind === 'app' && previousFocusApp ? { previousFocusApp } : {}),
      ...(typeof input.batchId === 'string' && input.batchId.trim() ? { batchId: input.batchId.trim() } : {}),
      ...(typeof input.batchStepIndex === 'number' && Number.isInteger(input.batchStepIndex) && input.batchStepIndex >= 0
        ? { batchStepIndex: input.batchStepIndex }
        : {}),
    };
    try {
      const maxBytes = this.options.maxBytes ?? COMPUTER_USE_ACTION_LEDGER_MAX_BYTES;
      appendPrivateJsonLine(this.root, this.filePath, `${JSON.stringify(entry)}\n`, maxBytes);
      return entry;
    } catch (error) {
      try { this.options.log?.(`action ledger write failed: ${String(error)}`); } catch { /* best-effort */ }
      return undefined;
    }
  }

  list(options: ComputerUseLedgerListOptions = {}): ComputerUseLedgerEntry[] {
    const limit = Math.max(1, Math.min(COMPUTER_USE_ACTION_LEDGER_MAX_LIST, Math.floor(options.limit ?? 50)));
    const all = [...readJsonLines(this.previousPath), ...readJsonLines(this.filePath)];
    const filtered = options.sessionId
      ? all.filter(entry => entry.sessionId === options.sessionId)
      : all;
    return filtered.slice(-limit).reverse();
  }

  find(entryId: string): ComputerUseLedgerEntry | undefined {
    const target = entryId.trim();
    if (!target) return undefined;
    const all = [...readJsonLines(this.previousPath), ...readJsonLines(this.filePath)];
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i]!.id === target) return all[i];
    }
    return undefined;
  }

  clear(): { ok: true; removedFiles: number } {
    let removedFiles = 0;
    for (const candidate of [this.filePath, this.previousPath]) {
      if (existsSync(candidate)) {
        rmSync(candidate, { force: true });
        removedFiles++;
      }
    }
    return { ok: true, removedFiles };
  }

  /**
   * Delete action-ledger records for completed sessions while preserving every
   * record belonging to active or paused sessions.
   */
  clearCompleted(protectedSessionIds: ReadonlySet<string>): { ok: true; removedEntries: number; keptEntries: number } {
    const all = [...readJsonLines(this.previousPath), ...readJsonLines(this.filePath)];
    const kept = all.filter(entry => protectedSessionIds.has(entry.sessionId));
    const removedEntries = all.length - kept.length;
    if (existsSync(this.previousPath)) {
      rmSync(this.previousPath, { force: true });
    }
    if (kept.length === 0) {
      if (existsSync(this.filePath)) rmSync(this.filePath, { force: true });
      return { ok: true, removedEntries, keptEntries: 0 };
    }
    ensurePrivateDirectory(this.root);
    const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, `${kept.map(item => JSON.stringify(item)).join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    ensurePrivateFileMode(tmp);
    renameSync(tmp, this.filePath);
    ensurePrivateFileMode(this.filePath);
    return { ok: true, removedEntries, keptEntries: kept.length };
  }

  /** Build a compact turn-completion receipt directly from persisted ledger entries. */
  summarizeTurnReceipt(sessionId: string, turnId?: string, actionsOnly = false): {
    sessionId: string;
    completedAt: string;
    stepCount: number;
    totalDurationMs: number;
    appName?: string;
    steps: Array<{ toolName: string; targetSummary?: string; status: string; durationMs: number }>;
  } | undefined {
    const all = [...readJsonLines(this.previousPath), ...readJsonLines(this.filePath)]
      .filter(entry => entry.sessionId === sessionId && (!turnId || entry.turnId === turnId)
        && (!actionsOnly || (entry.actionKind !== 'observe' && entry.status === 'completed')));
    if (!all.length) return undefined;
    const recent = all.slice(-12);
    const totalDurationMs = recent.reduce((sum, entry) => sum + entry.durationMs, 0);
    const lastWithApp = [...recent].reverse().find(entry => entry.appSelector);
    return {
      sessionId,
      completedAt: recent[recent.length - 1]!.at,
      stepCount: all.length,
      totalDurationMs,
      ...(lastWithApp?.appSelector ? { appName: lastWithApp.appSelector } : {}),
      steps: recent.map(entry => ({
        toolName: entry.toolName,
        ...(entry.targetSummary ? { targetSummary: entry.targetSummary } : {}),
        status: entry.status,
        durationMs: entry.durationMs,
      })),
    };
  }
}
