export interface NeedsYouDecisionOption {
  displayLabel: string
  rawLabel: string
  description?: string
  recommended: boolean
}

export interface NeedsYouDecisionDraft {
  selectedIndices: number[]
  reply: string
}

export interface NeedsYouDecisionSubmission {
  displayLabels: string[]
  rawLabels: string[]
  customReply: string
  canSubmit: boolean
}

export function initialNeedsYouSelectedOptionIndices(
  options: readonly NeedsYouDecisionOption[],
  multiSelect: boolean,
): number[] {
  if (multiSelect || options.length === 0) return []
  const recommendedIdx = options.findIndex(opt => opt.recommended)
  return recommendedIdx >= 0 ? [recommendedIdx] : []
}

export function initialNeedsYouDecisionDraft(
  options: readonly NeedsYouDecisionOption[],
  multiSelect: boolean,
): NeedsYouDecisionDraft {
  return {
    selectedIndices: initialNeedsYouSelectedOptionIndices(options, multiSelect),
    reply: '',
  }
}

export function selectNeedsYouOption(
  draft: NeedsYouDecisionDraft,
  index: number,
  multiSelect: boolean,
): NeedsYouDecisionDraft {
  if (multiSelect) {
    const nextSelected = draft.selectedIndices.includes(index)
      ? draft.selectedIndices.filter(i => i !== index)
      : [...draft.selectedIndices, index].sort((a, b) => a - b)
    return { ...draft, selectedIndices: nextSelected }
  }
  // Single-select keeps radio semantics: selecting a preset option activates
  // that option while retaining any typed custom draft if the user returns to
  // the input field.
  return { ...draft, selectedIndices: [index] }
}

export function focusNeedsYouCustomInput(
  draft: NeedsYouDecisionDraft,
  hasOptions: boolean,
  multiSelect: boolean,
): NeedsYouDecisionDraft {
  if (!hasOptions || multiSelect || draft.selectedIndices.length === 0) return draft
  return { ...draft, selectedIndices: [] }
}

export function changeNeedsYouCustomInput(
  draft: NeedsYouDecisionDraft,
  reply: string,
  hasOptions: boolean,
  multiSelect: boolean,
): NeedsYouDecisionDraft {
  if (!hasOptions || multiSelect) {
    return { ...draft, reply }
  }
  return { selectedIndices: [], reply }
}

export function resolveNeedsYouDecisionSubmission(
  draft: NeedsYouDecisionDraft,
  options: readonly NeedsYouDecisionOption[],
  multiSelect: boolean,
): NeedsYouDecisionSubmission {
  const chosen = draft.selectedIndices
    .map(idx => options[idx])
    .filter((opt): opt is NeedsYouDecisionOption => Boolean(opt))
  const displayLabels = chosen.map(opt => opt.displayLabel)
  const rawLabels = chosen.map(opt => opt.rawLabel)
  const trimmedReply = draft.reply.trim()
  // Single-select is mutually exclusive with custom input: a selected preset
  // option submits alone, and custom text submits alone when no option is
  // selected. Multi-select includes custom text alongside any checked options.
  const customReply = multiSelect || chosen.length === 0 ? trimmedReply : ''
  return {
    displayLabels,
    rawLabels,
    customReply,
    canSubmit: chosen.length > 0 || trimmedReply.length > 0,
  }
}
