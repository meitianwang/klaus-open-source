// Earlier failed turns persisted the Rust bounds diagnostic as the entire error.
// Match only a complete failure message, never fragments of tool or user text.
export function isInternalTurnInterruption(message: string): boolean {
  const text = message.trim();
  return text === 'An internal error interrupted this turn.'
    || /^index out of bounds: the len is \d+ but the index is \d+$/.test(text);
}

export function workerFailureText(message: string, isChinese: boolean): string {
  if (!isInternalTurnInterruption(message)) return message;
  return isChinese
    ? '内部错误导致本轮中断。请查看任务进度后重试。'
    : 'An internal error interrupted this turn. Check the task progress before retrying.';
}
