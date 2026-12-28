export type FastCommandKind = 'stop' | 'pause' | 'clear_guides' | 'scroll_up' | 'scroll_down' | 'confirm_allow' | 'confirm_deny';

export interface FastCommandContext {
  /** True while a Computer Use control turn is active or soft-paused. */
  controlActive: boolean;
  /** True while at least one read-only screen guide annotation is visible. */
  guidesVisible: boolean;
  /** True while an in-place high-risk confirmation card is waiting for a decision. */
  confirmPending?: boolean;
}

export interface FastCommandMatch {
  kind: FastCommandKind;
  pages?: number;
  normalized: string;
}

export type FastCommandReason = 'inactive' | 'no-match' | 'no-target' | 'executed' | 'deduplicated' | 'failed';

export const PRETRANSCRIPTION_MIN_SILENCE_MS = 300;
export const PRETRANSCRIPTION_DEDUP_COOLDOWN_MS = 800;

const PRETRANSCRIPTION_EXACT: Readonly<Record<string, FastCommandMatch>> = {
  '停': { kind: 'stop', normalized: '停' },
  '停止': { kind: 'stop', normalized: '停止' },
  'stop': { kind: 'stop', normalized: 'stop' },
  '暂停': { kind: 'pause', normalized: '暂停' },
  'pause': { kind: 'pause', normalized: 'pause' },
  '清除标注': { kind: 'clear_guides', normalized: '清除标注' },
  '清空标注': { kind: 'clear_guides', normalized: '清空标注' },
  'clear guides': { kind: 'clear_guides', normalized: 'clear guides' },
  '向上滚': { kind: 'scroll_up', pages: 0.8, normalized: '向上滚' },
  'scroll up': { kind: 'scroll_up', pages: 0.8, normalized: 'scroll up' },
  '向下滚': { kind: 'scroll_down', pages: 0.8, normalized: '向下滚' },
  'scroll down': { kind: 'scroll_down', pages: 0.8, normalized: 'scroll down' },
};

const PRETRANSCRIPTION_CONFIRM_EXACT: Readonly<Record<string, FastCommandMatch>> = {
  '确认': { kind: 'confirm_allow', normalized: '确认' },
  '确认执行': { kind: 'confirm_allow', normalized: '确认执行' },
  '允许': { kind: 'confirm_allow', normalized: '允许' },
  '放行': { kind: 'confirm_allow', normalized: '放行' },
  'confirm': { kind: 'confirm_allow', normalized: 'confirm' },
  'allow': { kind: 'confirm_allow', normalized: 'allow' },
  '取消': { kind: 'confirm_deny', normalized: '取消' },
  '取消操作': { kind: 'confirm_deny', normalized: '取消操作' },
  '拒绝': { kind: 'confirm_deny', normalized: '拒绝' },
  'cancel': { kind: 'confirm_deny', normalized: 'cancel' },
  'deny': { kind: 'confirm_deny', normalized: 'deny' },
};

/**
 * Narrow exact-match gate for pre-transcribed interim speech during VAD pauses.
 * Requires >= 300ms silence, active control/guide state, and an exact full-utterance
 * match against the short allowlist (zero substring matching, zero questions/negations).
 */
export function matchPretranscriptionFastCommand(
  rawText: string,
  context: FastCommandContext & { silenceMs?: number },
): FastCommandMatch | null {
  if (!context.controlActive && !context.guidesVisible && !context.confirmPending) return null;
  const silenceMs = typeof context.silenceMs === 'number' && Number.isFinite(context.silenceMs) ? context.silenceMs : 0;
  if (silenceMs < PRETRANSCRIPTION_MIN_SILENCE_MS) return null;
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > 20) return null;
  if (QUESTION_PATTERN.test(trimmed)) return null;
  const normalized = stripPunctuation(trimmed.toLowerCase());
  if (context.confirmPending && PRETRANSCRIPTION_CONFIRM_EXACT[normalized]) {
    return PRETRANSCRIPTION_CONFIRM_EXACT[normalized]!;
  }
  if (NEGATION_PATTERN.test(trimmed)) return null;
  return PRETRANSCRIPTION_EXACT[normalized] ?? null;
}

/**
 * Deduplicates pre-transcribed fast commands against their finalized transcript
 * using utteranceId and an 800ms per-session/action cooldown window.
 */
export class FastCommandPretranscriptionDeduplicator {
  private readonly byUtterance = new Map<string, { action: FastCommandKind; atMs: number }>();
  private readonly byActionKey = new Map<string, number>();

  constructor(private readonly cooldownMs = PRETRANSCRIPTION_DEDUP_COOLDOWN_MS) {}

  private prune(nowMs: number): void {
    const expiry = Math.max(this.cooldownMs * 8, 10_000);
    for (const [id, entry] of this.byUtterance) {
      if (nowMs - entry.atMs > expiry) this.byUtterance.delete(id);
    }
    for (const [key, atMs] of this.byActionKey) {
      if (nowMs - atMs > this.cooldownMs) this.byActionKey.delete(key);
    }
    while (this.byUtterance.size > 64) {
      this.byUtterance.delete(this.byUtterance.keys().next().value!);
    }
  }

  record(entry: { utteranceId?: string; sessionId?: string; action: FastCommandKind; nowMs?: number }): void {
    const nowMs = entry.nowMs ?? Date.now();
    this.prune(nowMs);
    const uid = entry.utteranceId?.trim();
    if (uid) this.byUtterance.set(uid, { action: entry.action, atMs: nowMs });
    this.byActionKey.set(`${entry.sessionId ?? '*'}::${entry.action}`, nowMs);
  }

  isDuplicate(query: { utteranceId?: string; sessionId?: string; action?: FastCommandKind; nowMs?: number }): boolean {
    const nowMs = query.nowMs ?? Date.now();
    this.prune(nowMs);
    const uid = query.utteranceId?.trim();
    if (uid) {
      const seen = this.byUtterance.get(uid);
      if (seen && (!query.action || seen.action === query.action)) return true;
    }
    if (query.action) {
      const key = `${query.sessionId ?? '*'}::${query.action}`;
      const at = this.byActionKey.get(key);
      if (at !== undefined && nowMs - at <= this.cooldownMs) return true;
    }
    return false;
  }

  clear(): void {
    this.byUtterance.clear();
    this.byActionKey.clear();
  }
}

export interface FastCommandResult {
  handled: boolean;
  action?: FastCommandKind;
  reason?: FastCommandReason;
  feedback?: string;
}

const DEFAULT_SCROLL_PAGES = 0.8;
const LARGE_SCROLL_PAGES = 1.5;
const MAX_RAW_LENGTH = 24;
const MAX_NORMALIZED_LENGTH = 18;
const MAX_ENGLISH_WORDS = 5;

const STOP_EXACT = new Set<string>([
  '停', '停止', '停下', '停下来', '别动', '马上停', '立刻停', '停止操作', '停止控制', '停一下',
  'stop', 'halt', 'abort', 'stop now', 'stop control', 'stop controlling',
]);

const PAUSE_EXACT = new Set<string>([
  '暂停', '等一下', '等等', '稍等', '暂停操作', '暂停控制', '暂停一下',
  'pause', 'hold on', 'wait', 'wait a second', 'pause control',
]);

const CLEAR_GUIDES_EXACT = new Set<string>([
  '清标注', '清除标注', '清空标注', '清掉标注', '把标注清掉', '清掉圆圈', '把圆圈清掉', '清圆圈', '清除圆圈',
  '清除引导', '清空引导', '清引导', '去掉标注', '消掉标注', '隐藏标注',
  'clear guides', 'clear guide', 'clear annotations', 'clear annotation', 'clear overlay', 'hide guides',
]);

const SCROLL_DOWN_NORMAL = new Set<string>([
  '往下滚', '向下滚', '往下滑', '向下滑', '下翻', '往下翻', '向下翻', '滚下去', '往下滚动', '向下滚动',
  'scroll down', 'page down',
]);

const SCROLL_DOWN_LARGE = new Set<string>([
  '往下多滚一点', '再往下多滚一点', '多往下滚', '多往下滚一点', '大幅往下滚', '往下滚多一点',
  'scroll down more', 'scroll down a lot', 'scroll further down',
]);

const SCROLL_UP_NORMAL = new Set<string>([
  '往上滚', '向上滚', '往上滑', '向上滑', '上翻', '往上翻', '向上翻', '滚上去', '往上滚动', '向上滚动',
  'scroll up', 'page up',
]);

const SCROLL_UP_LARGE = new Set<string>([
  '往上多滚一点', '再往上多滚一点', '多往上滚', '多往上滚一点', '大幅往上滚', '往上滚多一点',
  'scroll up more', 'scroll up a lot', 'scroll further up',
]);

const CONFIRM_ALLOW_EXACT = new Set<string>([
  '确认', '允许', '允许一次', '放行', '继续', '继续执行', '确认执行', '点吧', '可以', '好', '好的',
  'confirm', 'allow', 'allow once', 'approve', 'approved', 'proceed', 'continue', 'yes', 'go ahead',
]);

const CONFIRM_DENY_EXACT = new Set<string>([
  '取消', '取消操作', '拒绝', '别点', '不要点', '不许点', '不行', '算了', '撤销',
  'cancel', 'deny', 'reject', 'decline', 'abort action', 'do not click', "don't click", 'no',
]);

const QUESTION_PATTERN = /[?？]|吗$|呢$|是不是|能不能|可以吗|为什么|怎么|\b(?:what|why|how|should|could|would|can you|do you|is it)\b/i;
const NEGATION_PATTERN = /(?:不要|不用|先不|先别|别停|别清|别滚|不是|没有|没必要|\b(?:don't|dont|do not|never|not|no)\b)/i;

const LEADING_FILLERS = /^(?:(?:嗯|啊|哦|那个|麻烦|帮我|请|先|快|赶紧|马上|立刻|hey|ok|okay|please|just|klaus)[\s,，、。!！~～]*)+/iu;
const TRAILING_FILLERS = /(?:[\s,，、。!！~～]*(?:吧|呀|啊|哦|呢|一下|一下子|please|now))+$/iu;

function stripPunctuation(text: string): string {
  return text
    .replace(/^[\s"'`“”‘’.,，。!！~～、;；:：-]+/u, '')
    .replace(/[\s"'`“”‘’.,，。!！~～、;；:：-]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function lookupExact(candidate: string): FastCommandMatch | null {
  if (STOP_EXACT.has(candidate)) return { kind: 'stop', normalized: candidate };
  if (PAUSE_EXACT.has(candidate)) return { kind: 'pause', normalized: candidate };
  if (CLEAR_GUIDES_EXACT.has(candidate)) return { kind: 'clear_guides', normalized: candidate };
  if (SCROLL_DOWN_LARGE.has(candidate)) return { kind: 'scroll_down', pages: LARGE_SCROLL_PAGES, normalized: candidate };
  if (SCROLL_DOWN_NORMAL.has(candidate)) return { kind: 'scroll_down', pages: DEFAULT_SCROLL_PAGES, normalized: candidate };
  if (SCROLL_UP_LARGE.has(candidate)) return { kind: 'scroll_up', pages: LARGE_SCROLL_PAGES, normalized: candidate };
  if (SCROLL_UP_NORMAL.has(candidate)) return { kind: 'scroll_up', pages: DEFAULT_SCROLL_PAGES, normalized: candidate };
  return null;
}

function normalizePhrase(raw: string): string {
  let value = stripPunctuation(raw.toLowerCase());
  // Protect exact phrases (such as "别动" or "等一下") before stripping fillers.
  if (value === '别动' || value === '先别动') return '别动';
  if (lookupExact(value)) return value;
  for (let pass = 0; pass < 3; pass++) {
    const next = stripPunctuation(value.replace(LEADING_FILLERS, '').replace(TRAILING_FILLERS, ''));
    if (!next || next === value) break;
    value = next;
    if (lookupExact(value)) return value;
  }
  return value;
}

/**
 * Match a deterministic, zero-LLM local command while screen control or a
 * screen guide is active. Questions, negations, long sentences, and anything
 * outside active control/guide sessions always fall through to the model.
 */
export function matchFastCommand(rawText: string, context: FastCommandContext): FastCommandMatch | null {
  if (!context.controlActive && !context.guidesVisible && !context.confirmPending) return null;
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > MAX_RAW_LENGTH) return null;
  if (QUESTION_PATTERN.test(trimmed)) return null;
  const compact = stripPunctuation(trimmed.toLowerCase());
  if (context.confirmPending) {
    if (CONFIRM_DENY_EXACT.has(compact)) return { kind: 'confirm_deny', normalized: compact };
    if (CONFIRM_ALLOW_EXACT.has(compact)) return { kind: 'confirm_allow', normalized: compact };
  }
  if (!context.controlActive && !context.guidesVisible) return null;
  if (compact !== '别动' && compact !== '先别动' && NEGATION_PATTERN.test(trimmed)) return null;

  const normalized = normalizePhrase(trimmed);
  if (!normalized || normalized.length > MAX_NORMALIZED_LENGTH) return null;
  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length > MAX_ENGLISH_WORDS) return null;

  return lookupExact(normalized);
}

export function fastCommandFeedback(kind: FastCommandKind, language: 'zh' | 'en'): string {
  if (language === 'zh') {
    switch (kind) {
      case 'stop': return '已停止控制';
      case 'pause': return '已暂停控制';
      case 'clear_guides': return '已清除标注';
      case 'scroll_down': return '已向下滚动';
      case 'scroll_up': return '已向上滚动';
      case 'confirm_allow': return '已语音放行操作';
      case 'confirm_deny': return '已取消高危操作';
    }
  }
  switch (kind) {
    case 'stop': return 'Control stopped';
    case 'pause': return 'Control paused';
    case 'clear_guides': return 'Screen guides cleared';
    case 'scroll_down': return 'Scrolled down';
    case 'scroll_up': return 'Scrolled up';
    case 'confirm_allow': return 'Action confirmed by voice';
    case 'confirm_deny': return 'Action cancelled by voice';
  }
}
