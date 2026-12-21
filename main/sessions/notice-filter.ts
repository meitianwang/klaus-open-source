// Transcript notice hygiene filter shared across stored session history and live
// engine notifications for both desktop and mobile chat clients.
//
// Only actionable blocks, warnings, user-directed reminders, or state changes that
// explain visible recovery behavior belong in the conversation transcript. Routine
// "check passed / 0 findings / allowed" confirmations and internal engine retry or
// tool-table housekeeping notifications stay silent.

const RAW_INTERNAL_ENVELOPE_RE =
  /^<(?:system-reminder|task-notification|klaus-delegation|peer-delegation|local-command-[a-z-]+)(?:\s|>)/i;

const INTERNAL_ENGINE_TELEMETRY_PATTERNS: readonly RegExp[] = [
  /^MCP tools refreshed:\s*\d+\s*(?:→|->)\s*\d+/i,
  /^token-budget continuation\b/i,
  /^output not valid JSON;\s*re-sampling\.?$/i,
  /^the model returned an empty response;\s*asking it to close or continue\.?$/i,
  /^Possible loop detected\s*[—-]\s*nudging the model to change approach\.?$/i,
  /^the model spent its whole\b[\s\S]*\boutput budget on reasoning and returned no visible answer;\s*asking it to respond directly\.?$/i,
  /^a tool call was cut off by the output limit;\s*retrying with a\b/i,
  /^the response stopped at the model's\b[\s\S]*\boutput limit and is cut off;\s*continuing\b/i,
];

const ACTIONABLE_OR_NEGATIVE_SIGNAL_RE =
  /\b(?:blocked|rejected|denied|failed|failure|error|warn|warning|alert|halted|reminder|caution|attention|action\s+required|unable|cannot|invalid|expired|timeout|fallback|switching|reconnecting|retrying)\b|(?:拦截|阻止|拒绝|失败|错误|报错|异常|告警|警告|提醒|注意|需确认|请检查|未通过|不通过|切换|重连|重试)/i;

const NON_ZERO_FINDINGS_RE =
  /(?:^|[^\d])[1-9]\d*\s*(?:findings?|issues?|violations?|warnings?|errors?|problems?|(?:项|个|处)?(?:问题|告警|风险|异常|违规))/i;

const ROUTINE_PASS_PATTERNS: readonly RegExp[] = [
  /\b(?:0|no|zero)\s+(?:findings?|issues?|violations?|warnings?|errors?|problems?)\b/i,
  /(?:^|[^\d])0\s*(?:项|个|处)?(?:问题|告警|风险|异常|违规|findings?)/i,
  /(?:未发现|无)(?:任何)?(?:问题|异常|风险|违规|告警)/,
  /\b(?:pre-?check|check|checks|guard|audit|scan|validation|lint|verification|policy|hook)s?\s+(?:passed|succeeded|ok|clean)\b/i,
  /\b(?:allowed|approved|permitted)\s+by\s+(?:hook|policy|guard|rule)s?\b/i,
  /(?:预检|检查|校验|扫描|守卫|审核|合规|门禁)(?:已)?通过/,
];

export function shouldSuppressTranscriptNotice(rawText: string | null | undefined): boolean {
  if (typeof rawText !== 'string') return true;
  const trimmed = rawText.trim();
  if (!trimmed) return true;
  if (RAW_INTERNAL_ENVELOPE_RE.test(trimmed)) return true;

  for (const pattern of INTERNAL_ENGINE_TELEMETRY_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }

  if (!ACTIONABLE_OR_NEGATIVE_SIGNAL_RE.test(trimmed) && !NON_ZERO_FINDINGS_RE.test(trimmed)) {
    for (const pattern of ROUTINE_PASS_PATTERNS) {
      if (pattern.test(trimmed)) return true;
    }
  }

  return false;
}
