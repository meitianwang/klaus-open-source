/** Shared contract for the global and project instruction file editor.
 *  Constants and trimming match crates/core/src/context/memory_files.rs. */

/** Maximum characters retained from a single instruction file by the engine. */
export const MAX_INSTRUCTION_FILE_CHARS = 40_000;

/** Maximum cumulative characters retained across all instruction files in one session. */
export const MAX_TOTAL_INSTRUCTION_CHARS = 64_000;

/** Warning threshold as a fraction of either cap. */
export const INSTRUCTION_BUDGET_WARN_RATIO = 0.8;

/** Maximum raw UTF-8 byte size accepted by the host when reading or saving a file. */
export const MAX_INSTRUCTION_FILE_BYTES = 1024 * 1024;

export const PRIMARY_INSTRUCTION_FILE = 'AGENTS.md';
export const FALLBACK_INSTRUCTION_FILE = 'KLAUS.md';

export type InstructionScope =
  | { scope: 'global' }
  | { scope: 'project'; projectRoot: string };

export type InstructionTier = 'user' | 'project' | 'local';

export interface InstructionEntrySummary {
  tier: InstructionTier;
  kind: 'file' | 'dotdir' | 'local' | 'rule';
  label: string;
  path: string;
  chars: number;
  bytes: number;
  keptChars: number;
}

export interface InstructionFallbackInfo {
  fileName: typeof FALLBACK_INSTRUCTION_FILE;
  path: string;
  chars: number;
  bytes: number;
}

export interface InstructionSnapshot {
  scope: 'global' | 'project';
  projectRoot?: string;
  fileName: typeof PRIMARY_INSTRUCTION_FILE;
  path: string;
  exists: boolean;
  content: string;
  revision: string | null;
  mtimeMs: number | null;
  chars: number;
  bytes: number;
  fallback: InstructionFallbackInfo | null;
  otherEntries: InstructionEntrySummary[];
  limits: {
    maxFileChars: number;
    maxTotalChars: number;
    maxFileBytes: number;
  };
}

export type InstructionErrorCode =
  | 'INVALID_SCOPE'
  | 'UNKNOWN_PROJECT'
  | 'PATH_ESCAPE'
  | 'NOT_A_FILE'
  | 'TOO_LARGE'
  | 'INVALID_UTF8'
  | 'CONFLICT'
  | 'INVALID_CONTENT'
  | 'CLOSED'
  | 'IO_ERROR';

export type InstructionGetReply =
  | ({ ok: true } & InstructionSnapshot)
  | { ok: false; code: InstructionErrorCode; error: string };

export type InstructionSetReply =
  | ({ ok: true } & InstructionSnapshot)
  | {
      ok: false;
      code: InstructionErrorCode;
      error: string;
      current?: InstructionSnapshot;
    };

export type InstructionBudgetStatus = 'ok' | 'warning' | 'exceeded';

export interface InstructionBudget {
  rawBytes: number;
  fileChars: number;
  fileKeptChars: number;
  fileRatio: number;
  fileLimit: number;
  fileExceeded: boolean;
  fileTooLargeToSave: boolean;
  fallbackActive: boolean;
  otherChars: number;
  otherKeptChars: number;
  totalChars: number;
  totalRatio: number;
  totalLimit: number;
  totalExceeded: boolean;
  status: InstructionBudgetStatus;
  remainingFileChars: number;
  remainingTotalChars: number;
}

const TRIM_CHARS = /^[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+|[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+$/g;
const UTF8_ENCODER = new TextEncoder();

/** Trim the exact ECMAScript whitespace set (including BOM) used by the engine loader. */
export function trimInstructionText(text: string): string {
  return text.replace(TRIM_CHARS, '');
}

/** Count Unicode scalar values, matching Rust `str::chars().count()`. */
export function countInstructionChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export function computeInstructionBudget(
  draft: string,
  otherEntries: readonly InstructionEntrySummary[],
  fallback: InstructionFallbackInfo | null,
  limits: { maxFileChars?: number; maxTotalChars?: number; maxFileBytes?: number } = {},
): InstructionBudget {
  const maxFileChars = limits.maxFileChars ?? MAX_INSTRUCTION_FILE_CHARS;
  const maxTotalChars = limits.maxTotalChars ?? MAX_TOTAL_INSTRUCTION_CHARS;
  const maxFileBytes = limits.maxFileBytes ?? MAX_INSTRUCTION_FILE_BYTES;

  const rawBytes = utf8ByteLength(draft);
  const trimmed = trimInstructionText(draft);
  const fileChars = countInstructionChars(trimmed);
  const fallbackActive = fileChars === 0 && fallback !== null && fallback.chars > 0;
  const effectiveChars = fallbackActive ? fallback.chars : fileChars;
  const fileKeptChars = Math.min(effectiveChars, maxFileChars);

  let otherChars = 0;
  let otherKeptChars = 0;
  for (const entry of otherEntries) {
    otherChars += entry.chars;
    otherKeptChars += Math.min(entry.chars, maxFileChars);
  }

  const totalChars = effectiveChars + otherChars;
  const fileExceeded = effectiveChars > maxFileChars;
  const totalExceeded = totalChars > maxTotalChars;
  const fileTooLargeToSave = rawBytes > maxFileBytes;

  const fileRatio = maxFileChars > 0 ? effectiveChars / maxFileChars : 0;
  const totalRatio = maxTotalChars > 0 ? totalChars / maxTotalChars : 0;

  let status: InstructionBudgetStatus = 'ok';
  if (fileExceeded || totalExceeded || fileTooLargeToSave) status = 'exceeded';
  else if (fileRatio >= INSTRUCTION_BUDGET_WARN_RATIO || totalRatio >= INSTRUCTION_BUDGET_WARN_RATIO) status = 'warning';

  return {
    rawBytes,
    fileChars: effectiveChars,
    fileKeptChars,
    fileRatio,
    fileLimit: maxFileChars,
    fileExceeded,
    fileTooLargeToSave,
    fallbackActive,
    otherChars,
    otherKeptChars,
    totalChars,
    totalRatio,
    totalLimit: maxTotalChars,
    totalExceeded,
    status,
    remainingFileChars: Math.max(0, maxFileChars - effectiveChars),
    remainingTotalChars: Math.max(0, maxTotalChars - totalChars),
  };
}
