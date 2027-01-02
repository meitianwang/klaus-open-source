import {
  countInstructionChars,
  trimInstructionText,
  type InstructionSnapshot,
} from '../../../../contracts/instructions'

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

export const GLOBAL_INSTRUCTION_SHRINK_MIN_CHARS = 100
export const GLOBAL_INSTRUCTION_SHRINK_RATIO = 0.6

export interface GlobalInstructionShrinkWarning {
  kind: 'clear' | 'shrink'
  previousChars: number
  nextChars: number
  removedPercent: number
}

export function assessGlobalInstructionShrink(
  snapshot: Pick<InstructionSnapshot, 'scope' | 'exists' | 'content'> | null,
  draft: string,
): GlobalInstructionShrinkWarning | null {
  if (!snapshot || snapshot.scope !== 'global' || !snapshot.exists) return null
  const previousChars = countInstructionChars(trimInstructionText(snapshot.content))
  if (previousChars <= 0) return null
  const nextChars = countInstructionChars(trimInstructionText(draft))
  if (nextChars >= previousChars) return null
  if (nextChars === 0) {
    return {
      kind: 'clear',
      previousChars,
      nextChars: 0,
      removedPercent: 100,
    }
  }
  const removedChars = previousChars - nextChars
  const removedRatio = removedChars / previousChars
  if (previousChars >= GLOBAL_INSTRUCTION_SHRINK_MIN_CHARS && removedRatio > GLOBAL_INSTRUCTION_SHRINK_RATIO) {
    return {
      kind: 'shrink',
      previousChars,
      nextChars,
      removedPercent: Math.min(99, Math.max(1, Math.round(removedRatio * 100))),
    }
  }
  return null
}

