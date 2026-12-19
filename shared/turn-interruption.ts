// Earlier failed turns persisted the Rust bounds diagnostic as the entire error.
// Match only a complete failure message, never fragments of tool or user text.
export function isInternalTurnInterruption(message: string): boolean {
  const text = message.trim();
  return text === 'An internal error interrupted this turn.'
    || /^index out of bounds: the len is \d+ but the index is \d+$/.test(text);
}

const CYBER_POLICY_ERROR_RE = /^(?:cyber_policy|This content was flagged for possible cybersecurity risk\.[\s\S]*)$/i;
const SAFETY_POLICY_ERROR_RE = /^(?:bio_policy|bio_policy_violation|misalignment_policy_violation|content_policy_violation|content_filter|prohibited_content|cursor_content_filter|[\s\S]*flagged for potentially violating our usage policy[\s\S]*|[\s\S]*violating our usage policy[\s\S]*)$/i;

export function isCyberPolicyRefusal(message: string, code?: string): boolean {
  const normalizedCode = code?.trim().toLowerCase();
  if (normalizedCode === 'cyber_policy') return true;
  return CYBER_POLICY_ERROR_RE.test(message.trim());
}

export function isSafetyPolicyRefusal(message: string, code?: string): boolean {
  const normalizedCode = code?.trim().toLowerCase();
  if (normalizedCode && [
    'bio_policy',
    'bio_policy_violation',
    'misalignment_policy_violation',
    'content_policy_violation',
    'content_filter',
    'prohibited_content',
    'cursor_content_filter',
  ].includes(normalizedCode)) {
    return true;
  }
  return SAFETY_POLICY_ERROR_RE.test(message.trim());
}

export function isLocalizableWorkerFailure(message: string): boolean {
  return isInternalTurnInterruption(message)
    || isCyberPolicyRefusal(message)
    || isSafetyPolicyRefusal(message);
}

export function workerFailureText(message: string, isChinese: boolean): string {
  if (isInternalTurnInterruption(message)) {
    return isChinese
      ? '内部错误导致本轮中断。请查看任务进度后重试。'
      : 'An internal error interrupted this turn. Check the task progress before retrying.';
  }
  if (isCyberPolicyRefusal(message)) {
    return isChinese
      ? '当前对话或工具输出触发了模型的网络安全风控拦截，请切换其他模型继续，或调整表述后重试。'
      : 'Conversation or tool output triggered the model\'s cybersecurity safeguard. Switch models to continue, or rephrase and retry.';
  }
  if (isSafetyPolicyRefusal(message)) {
    return isChinese
      ? '模型安全策略拒绝了当前请求，请尝试调整表述、切换其他模型或新建对话。'
      : 'The model declined to respond to this request due to its safety policy. Try rephrasing, switching to another model, or starting a new conversation.';
  }
  return message;
}
