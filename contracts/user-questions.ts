export interface QuestionAnsweredBy {
  kind: 'bot';
  botId: string;
  botName: string;
}

export type CoordinatorPromptChannel = 'ask_user_async' | 'ask_user' | 'request_user_input';

export type RestrictedCoordinatorPromptCategory =
  | 'tool_permission'
  | 'host_confirm'
  | 'model_switch_approval'
  | 'mcp_elicitation'
  | 'mcp_authorization'
  | 'system_elicitation';

export interface CoordinatorPendingQuestionItem {
  id: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
}

export interface CoordinatorPendingQuestion {
  requestId: string;
  turnId?: string;
  toolCallId?: string;
  channel: CoordinatorPromptChannel;
  questions: CoordinatorPendingQuestionItem[];
}

export interface CoordinatorRestrictedPrompt {
  requestId: string;
  category: RestrictedCoordinatorPromptCategory;
  detail: string;
}

export interface CoordinatorThreadPromptSnapshot {
  questions: CoordinatorPendingQuestion[];
  restricted: CoordinatorRestrictedPrompt[];
}

export interface CoordinatorQuestionAnswerOutcome {
  ok: true;
  threadId: string;
  requestId: string;
  channel: CoordinatorPromptChannel;
  turnId?: string;
  userMessageId?: string;
  state: string;
  answers: Record<string, string | string[]>;
  answeredBy: QuestionAnsweredBy;
  remainingQuestionRequestIds: string[];
}

export function questionAnsweredBy(value: unknown): QuestionAnsweredBy | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  const botId = typeof row.botId === 'string' ? row.botId.trim() : ''
  const botName = typeof row.botName === 'string' ? row.botName.trim() : ''
  if (row.kind !== 'bot' || !botId || botId.length > 256 || !botName || botName.length > 256) return undefined
  return { kind: 'bot', botId, botName }
}

/** New questions use stable IDs; historical questions retain their original key. */
export function questionAnswerKey(question: { id?: string; question: string }): string {
  return question.id ?? question.question
}

/** Keep historical prompt aliases unambiguous relative to canonical IDs. */
export function uniqueQuestionKeys(questions: Array<{ id?: string; question: string }>): boolean {
  const keys = questions.map(questionAnswerKey)
  return keys.every(key => key.trim().length > 0) && new Set(keys).size === keys.length
    && questions.every((question, index) => questions.every((other, otherIndex) => index === otherIndex
      || questionAnswerKey(question) !== other.question))
}

/** Preserve older clients only when a prompt identifies exactly one question. */
export function canonicalQuestionMap<T>(questions: Array<{ id?: string; question: string }>, values: Record<string, T>): Record<string, T> | undefined {
  if (!uniqueQuestionKeys(questions)) return undefined
  const entries: Array<[string, T]> = []
  const seen = new Set<string>()
  for (const [key, value] of Object.entries(values)) {
    const matches = questions.filter(question => questionAnswerKey(question) === key || question.question === key)
    if (matches.length !== 1) return undefined
    const target = questionAnswerKey(matches[0]!)
    if (seen.has(target)) return undefined
    seen.add(target)
    entries.push([target, value])
  }
  return Object.fromEntries(entries)
}
