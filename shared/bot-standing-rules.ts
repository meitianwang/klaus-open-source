/**
 * Shared schema, built-in templates, normalization, and tier-resolution helpers
 * for per-Bot fine-grained standing action rules.
 *
 * Each rule classifies an action category into one of three execution tiers:
 * - `act`: execute directly within authorized boundaries without interrupting each time;
 * - `ask`: pause and obtain explicit user approval (`needs_you` decision card or confirmation gate) before executing;
 * - `handoff`: prepare local drafts, commits, or context only, and hand the final trigger back to the user personally.
 *
 * Non-overridable system safety boundaries (coordinator filesystem/shell isolation,
 * cross-model Worker switch approval, and host `confirm: true` / unattended restrictions)
 * are enforced independently and can never be weakened by any rule here.
 */

export type BotStandingRuleAutonomy = 'ask' | 'auto';

export const BOT_STANDING_RULE_DECISIONS = ['act', 'ask', 'handoff'] as const;
export type BotStandingRuleDecision = typeof BOT_STANDING_RULE_DECISIONS[number];

export const BOT_STANDING_RULE_CATEGORIES = [
  'local_draft_and_test',
  'external_delivery',
  'publish_and_push',
  'destructive_cleanup',
  'account_and_sensitive',
] as const;
export type BotStandingRuleCategory = typeof BOT_STANDING_RULE_CATEGORIES[number];

export const BOT_STANDING_RULE_LIMITS = {
  maxCustomRules: 8,
  maxTotalRules: 13,
  maxIdChars: 64,
  maxLabelChars: 80,
  maxNoteChars: 160,
} as const;

export interface BotStandingRule {
  id: string;
  category: BotStandingRuleCategory | 'custom';
  enabled: boolean;
  decision: BotStandingRuleDecision;
  /** Required for `custom` rules; optional custom display title override. */
  label?: string;
  /** Optional concise condition or boundary note supplied by the user. */
  note?: string;
  /** Optional runtime category bound to a custom rule so code-level interception enforces it too. */
  enforcesCategory?: BotStandingRuleCategory | null;
}

export interface BotStandingRulesConfig {
  rules: BotStandingRule[];
}

export interface BuiltinBotStandingRuleTemplate {
  id: string;
  category: BotStandingRuleCategory;
  runtimeTitle: string;
  runtimeScope: string;
}

export const BUILTIN_BOT_STANDING_RULE_TEMPLATES: readonly BuiltinBotStandingRuleTemplate[] = [
  {
    id: 'local-draft-and-test',
    category: 'local_draft_and_test',
    runtimeTitle: 'Local drafting & isolated worktree testing',
    runtimeScope: 'Write local drafts, edit files in an isolated worktree, create local commits, and run local builds/tests (preparing a draft never grants permission to send or publish)',
  },
  {
    id: 'external-delivery',
    category: 'external_delivery',
    runtimeTitle: 'Outbound messages, comments & external notifications',
    runtimeScope: 'Send actual messages, replies, comments, feedback, or notifications to external channels, peers, or third-party platforms (local draft preparation remains separate)',
  },
  {
    id: 'publish-and-push',
    category: 'publish_and_push',
    runtimeTitle: 'Code push, releases & deployments',
    runtimeScope: 'Run git push, open or merge pull requests, publish packages/releases, trigger deployments, or restart/install application updates',
  },
  {
    id: 'destructive-cleanup',
    category: 'destructive_cleanup',
    runtimeTitle: 'Destructive deletion & cleanup',
    runtimeScope: 'Delete files, conversations, worktrees, branches, scheduled tasks, extensions, or discard uncommitted changes irreversibly',
  },
  {
    id: 'account-and-sensitive',
    category: 'account_and_sensitive',
    runtimeTitle: 'Credentials, proxy & global security settings',
    runtimeScope: 'Sign out accounts, overwrite API keys, revoke credentials, change network proxy settings, or modify global permission/hook rules',
  },
] as const;

const BUILTIN_TEMPLATE_BY_CATEGORY = new Map<BotStandingRuleCategory, BuiltinBotStandingRuleTemplate>(
  BUILTIN_BOT_STANDING_RULE_TEMPLATES.map(item => [item.category, item]),
);

const BUILTIN_TEMPLATE_BY_ID = new Map<string, BuiltinBotStandingRuleTemplate>(
  BUILTIN_BOT_STANDING_RULE_TEMPLATES.map(item => [item.id, item]),
);

const DECISION_SEVERITY: Record<BotStandingRuleDecision, number> = {
  act: 0,
  ask: 1,
  handoff: 2,
};

export function isBotStandingRuleDecision(value: unknown): value is BotStandingRuleDecision {
  return value === 'act' || value === 'ask' || value === 'handoff';
}

export function isBotStandingRuleCategory(value: unknown): value is BotStandingRuleCategory {
  return typeof value === 'string' && (BOT_STANDING_RULE_CATEGORIES as readonly string[]).includes(value);
}

export function builtinStandingRuleTemplate(
  category: BotStandingRuleCategory,
): BuiltinBotStandingRuleTemplate {
  return BUILTIN_TEMPLATE_BY_CATEGORY.get(category)!;
}

/**
 * Derive the baseline tier for an action category from the coarse `autonomy`
 * setting when no custom standing-rule override is stored.
 */
export function defaultStandingRuleDecisionForCategory(
  category: BotStandingRuleCategory,
  autonomy: BotStandingRuleAutonomy = 'ask',
): BotStandingRuleDecision {
  if (category === 'local_draft_and_test') {
    return 'act';
  }
  if (category === 'account_and_sensitive') {
    return autonomy === 'auto' ? 'ask' : 'handoff';
  }
  return autonomy === 'auto' ? 'act' : 'ask';
}

export function createDefaultBotStandingRules(
  autonomy: BotStandingRuleAutonomy = 'ask',
): BotStandingRulesConfig {
  return {
    rules: BUILTIN_BOT_STANDING_RULE_TEMPLATES.map(template => ({
      id: template.id,
      category: template.category,
      enabled: true,
      decision: defaultStandingRuleDecisionForCategory(template.category, autonomy),
    })),
  };
}

function sanitizeInlineText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\0\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeRuleId(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, BOT_STANDING_RULE_LIMITS.maxIdChars);
  return cleaned || fallback;
}

/**
 * Deterministically map common user-authored custom rule phrases to a runtime
 * enforcement category when `enforcesCategory` was not set explicitly.
 */
export function inferCustomStandingRuleCategory(
  label: string,
  note = '',
): BotStandingRuleCategory | null {
  const combined = `${label} ${note}`.toLowerCase();
  if (!combined.trim()) return null;
  if (
    /\b(?:git\s+push|push|publish|deploy|release|merge|rollout)\b/u.test(combined)
    || /(?:推送|发版|发布|部署|上线|合入|合并)/u.test(combined)
  ) {
    return 'publish_and_push';
  }
  if (
    /\b(?:send|reply|comment|post|email|mail|notify|message|webhook|outbound)\b/u.test(combined)
    || /(?:外发|发送|发出|回复|评论|发消息|通知|邮件|群发)/u.test(combined)
  ) {
    return 'external_delivery';
  }
  if (
    /\b(?:delete|remove|drop|wipe|purge|destroy|reset\s+--hard|rm\s+-rf|cleanup|clean\s+up)\b/u.test(combined)
    || /(?:删除|清空|清理|移除|销毁|回滚|重置)/u.test(combined)
  ) {
    return 'destructive_cleanup';
  }
  if (
    /\b(?:credential|api\s*key|secret|token|logout|sign\s*out|proxy|permission|auth|account)\b/u.test(combined)
    || /(?:凭据|密钥|令牌|退出登录|登出|代理|权限|账号)/u.test(combined)
  ) {
    return 'account_and_sensitive';
  }
  if (
    /\b(?:draft|worktree|local\s+test|unit\s+test)\b/u.test(combined)
    || /(?:草稿|本地测试|单测|工作树)/u.test(combined)
  ) {
    return 'local_draft_and_test';
  }
  return null;
}

/**
 * Normalize an incoming or stored `standingRules` payload.
 *
 * - `undefined` -> `undefined` (preserves legacy omitted field in `bot.json` and patch semantics)
 * - `null` -> `undefined` (allows explicit reset back to coarse `autonomy` defaults)
 * - `{ rules: [...] }` -> canonicalized list containing all 5 built-in category rows
 *   followed by up to `maxCustomRules` sanitized custom rows.
 */
export function normalizeBotStandingRules(
  raw: unknown,
  autonomy: BotStandingRuleAutonomy = 'ask',
): BotStandingRulesConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawRules = (raw as { rules?: unknown }).rules;
  if (!Array.isArray(rawRules)) return undefined;

  const builtinOverrides = new Map<BotStandingRuleCategory, BotStandingRule>();
  const customRules: BotStandingRule[] = [];
  const usedIds = new Set<string>(BUILTIN_BOT_STANDING_RULE_TEMPLATES.map(t => t.id));

  for (let index = 0; index < rawRules.length; index++) {
    const entry = rawRules[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const rawCategory = row.category;
    const matchedBuiltin = isBotStandingRuleCategory(rawCategory)
      ? BUILTIN_TEMPLATE_BY_CATEGORY.get(rawCategory) ?? null
      : (typeof row.id === 'string' ? BUILTIN_TEMPLATE_BY_ID.get(row.id.trim()) ?? null : null);

    if (matchedBuiltin) {
      const decision = isBotStandingRuleDecision(row.decision)
        ? row.decision
        : defaultStandingRuleDecisionForCategory(matchedBuiltin.category, autonomy);
      const enabled = typeof row.enabled === 'boolean' ? row.enabled : true;
      const note = sanitizeInlineText(row.note, BOT_STANDING_RULE_LIMITS.maxNoteChars);
      const label = sanitizeInlineText(row.label, BOT_STANDING_RULE_LIMITS.maxLabelChars);
      builtinOverrides.set(matchedBuiltin.category, {
        id: matchedBuiltin.id,
        category: matchedBuiltin.category,
        enabled,
        decision,
        ...(label ? { label } : {}),
        ...(note ? { note } : {}),
      });
      continue;
    }

    if (rawCategory !== 'custom' && rawCategory !== undefined) continue;
    if (customRules.length >= BOT_STANDING_RULE_LIMITS.maxCustomRules) continue;
    const label = sanitizeInlineText(row.label, BOT_STANDING_RULE_LIMITS.maxLabelChars);
    if (!label) continue;
    const note = sanitizeInlineText(row.note, BOT_STANDING_RULE_LIMITS.maxNoteChars);
    const decision: BotStandingRuleDecision = isBotStandingRuleDecision(row.decision) ? row.decision : 'ask';
    const enabled = typeof row.enabled === 'boolean' ? row.enabled : true;
    const baseId = sanitizeRuleId(row.id, `custom-rule-${customRules.length + 1}`);
    let uniqueId = baseId;
    let suffix = 2;
    while (usedIds.has(uniqueId)) {
      uniqueId = `${baseId.slice(0, 56)}-${suffix++}`;
    }
    usedIds.add(uniqueId);

    const explicitEnforces = isBotStandingRuleCategory(row.enforcesCategory)
      ? row.enforcesCategory
      : (row.enforcesCategory === null ? null : undefined);
    const resolvedEnforces = explicitEnforces !== undefined
      ? explicitEnforces
      : inferCustomStandingRuleCategory(label, note);

    customRules.push({
      id: uniqueId,
      category: 'custom',
      enabled,
      decision,
      label,
      ...(note ? { note } : {}),
      ...(resolvedEnforces ? { enforcesCategory: resolvedEnforces } : {}),
    });
  }

  const normalizedBuiltins: BotStandingRule[] = BUILTIN_BOT_STANDING_RULE_TEMPLATES.map(template => {
    const override = builtinOverrides.get(template.category);
    if (override) return override;
    return {
      id: template.id,
      category: template.category,
      enabled: true,
      decision: defaultStandingRuleDecisionForCategory(template.category, autonomy),
    };
  });

  return {
    rules: [...normalizedBuiltins, ...customRules],
  };
}

/**
 * Always return a full 5-category + custom rules table for display or evaluation,
 * falling back smoothly to `autonomy` defaults when `config` is absent.
 */
export function materializeBotStandingRules(
  config: BotStandingRulesConfig | null | undefined,
  autonomy: BotStandingRuleAutonomy = 'ask',
): BotStandingRulesConfig {
  return normalizeBotStandingRules(config, autonomy) ?? createDefaultBotStandingRules(autonomy);
}

export function moreRestrictiveStandingDecision(
  left: BotStandingRuleDecision,
  right: BotStandingRuleDecision,
): BotStandingRuleDecision {
  return DECISION_SEVERITY[left] >= DECISION_SEVERITY[right] ? left : right;
}

export interface ResolvedStandingRuleVerdict {
  category: BotStandingRuleCategory;
  decision: BotStandingRuleDecision;
  matchedRules: BotStandingRule[];
  usedAutonomyFallback: boolean;
}

/**
 * Resolve the effective tier for an action category.
 *
 * - If one or more enabled rules match `category` (the built-in category row and/or
 *   custom rules mapped to `category`), the most restrictive tier wins (`handoff > ask > act`).
 * - If the built-in row was disabled and no enabled custom rule matches `category`,
 *   execution falls back to the coarse `autonomy` baseline for `category`.
 */
export function resolveStandingRuleDecision(
  config: BotStandingRulesConfig | null | undefined,
  autonomy: BotStandingRuleAutonomy,
  category: BotStandingRuleCategory,
): ResolvedStandingRuleVerdict {
  if (!config) {
    // Legacy compatibility: when no fine-grained rules were stored on `bot.json`,
    // `autonomy` governs routine categories while keeping `local_draft_and_test` open.
    const fallbackDecision: BotStandingRuleDecision = category === 'local_draft_and_test'
      ? 'act'
      : (autonomy === 'auto'
        ? (category === 'account_and_sensitive' ? 'ask' : 'act')
        : (category === 'account_and_sensitive' ? 'handoff' : 'ask'));
    return {
      category,
      decision: fallbackDecision,
      matchedRules: [],
      usedAutonomyFallback: true,
    };
  }

  const materialized = materializeBotStandingRules(config, autonomy);
  const matched: BotStandingRule[] = [];
  for (const rule of materialized.rules) {
    if (!rule.enabled) continue;
    if (rule.category === category) {
      matched.push(rule);
      continue;
    }
    if (rule.category === 'custom') {
      const targetCategory = rule.enforcesCategory !== undefined
        ? rule.enforcesCategory
        : inferCustomStandingRuleCategory(rule.label ?? '', rule.note ?? '');
      if (targetCategory === category) {
        matched.push(rule);
      }
    }
  }

  if (matched.length === 0) {
    return {
      category,
      decision: defaultStandingRuleDecisionForCategory(category, autonomy),
      matchedRules: [],
      usedAutonomyFallback: true,
    };
  }

  let effective: BotStandingRuleDecision = matched[0]!.decision;
  for (let i = 1; i < matched.length; i++) {
    effective = moreRestrictiveStandingDecision(effective, matched[i]!.decision);
  }
  return {
    category,
    decision: effective,
    matchedRules: matched,
    usedAutonomyFallback: false,
  };
}

export function areBotStandingRulesEqual(
  left: BotStandingRulesConfig | null | undefined,
  right: BotStandingRulesConfig | null | undefined,
  autonomy: BotStandingRuleAutonomy = 'ask',
): boolean {
  const a = materializeBotStandingRules(left, autonomy);
  const b = materializeBotStandingRules(right, autonomy);
  return JSON.stringify(a) === JSON.stringify(b);
}
