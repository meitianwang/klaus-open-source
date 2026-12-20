export {
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_FILE_CHARS,
  MAX_TOTAL_INSTRUCTION_CHARS,
  INSTRUCTION_BUDGET_WARN_RATIO,
  PRIMARY_INSTRUCTION_FILE,
  FALLBACK_INSTRUCTION_FILE,
  computeInstructionBudget,
  countInstructionChars,
  trimInstructionText,
  utf8ByteLength,
  type InstructionBudget,
  type InstructionBudgetStatus,
  type InstructionEntrySummary,
  type InstructionErrorCode,
  type InstructionFallbackInfo,
  type InstructionGetReply,
  type InstructionScope,
  type InstructionSetReply,
  type InstructionSnapshot,
  type InstructionTier,
} from '../../../../contracts/instructions'

export function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

export function clampRatioPercent(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0
  if (ratio >= 1) return 100
  return Math.round(ratio * 1000) / 10
}

export function isRemoteProjectPath(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(path.trim())
}
