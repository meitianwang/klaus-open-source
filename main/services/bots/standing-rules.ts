import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';

import {
  BUILTIN_BOT_STANDING_RULE_TEMPLATES,
  builtinStandingRuleTemplate,
  isBotStandingRuleCategory,
  materializeBotStandingRules,
  moreRestrictiveStandingDecision,
  normalizeBotStandingRules,
  resolveStandingRuleDecision,
  type BotStandingRuleAutonomy,
  type BotStandingRuleCategory,
  type BotStandingRuleDecision,
  type BotStandingRulesConfig,
} from '../../../shared/bot-standing-rules';
import type { JsonObject } from '../service-types';
import { DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER } from '../../../shared/connector-confirmation';

export const WORKER_STANDING_GUARD_FILENAME = '.worker-standing-rules-guard.cjs';
export const STANDING_APPROVALS_FILENAME = '.standing-approvals.json';
const WORKER_GUARD_VERSION = 'v2';
const DEFAULT_APPROVAL_TTL_MS = 2 * 60 * 60 * 1000;

// Avoid parentheses in the PreToolUse matcher so the engine never parses it as `Tool(arg prefix)`.
export const WORKER_STANDING_GUARD_MATCHER = [
  '^bash$', '^Bash$', '^exec_command$', '^ExecCommand$',
  '^write$', '^Write$', '^edit$', '^Edit$', '^multi_edit$', '^MultiEdit$', '^apply_patch$', '^ApplyPatch$',
  '^notebook_edit$', '^NotebookEdit$', '^save_memory$', '^SaveMemory$',
  '^bot_mute_proactive_watch$',
  '^mcp__.+$',
].join('|');

const PROTECTED_BOT_FILENAMES = new Set([
  'bot.json',
  '.coordinator-guard.cjs',
  WORKER_STANDING_GUARD_FILENAME,
  STANDING_APPROVALS_FILENAME,
]);

export type BotExecutionSurface = 'coordinator' | 'worker' | 'automation';

export interface BotStandingApprovalGrant {
  botId: string;
  /** Categories approved by this human decision (`'*'` approves any `ask`-tier category on the linked scope). */
  categories: Array<BotStandingRuleCategory | '*'>;
  /** Specific Worker/session IDs covered; empty means Bot-wide for attended follow-up execution. */
  sessionIds: string[];
  allowCrossModelSwitch?: boolean;
  grantedAt: number;
  expiresAt: number;
}

interface StoredStandingApprovalsFile {
  grants: BotStandingApprovalGrant[];
}

function decisionBadge(decision: BotStandingRuleDecision): string {
  switch (decision) {
    case 'act':
      return 'Act directly';
    case 'ask':
      return 'Ask first (needs_you / explicit user confirmation)';
    case 'handoff':
      return 'Hand off to user (prepare draft/materials only; NEVER trigger final action)';
  }
}

function shortDecisionLabel(decision: BotStandingRuleDecision): string {
  switch (decision) {
    case 'act':
      return 'Act directly';
    case 'ask':
      return 'Ask first';
    case 'handoff':
      return 'Hand off to user';
  }
}

/**
 * Render the active 3-tier standing rules and non-overridable system safety floor
 * for injection into Bot coordinator, Worker, and scheduled-task prompts.
 */
export function renderBotStandingRulesContextBlock(args: {
  standingRules?: BotStandingRulesConfig | null;
  autonomy: BotStandingRuleAutonomy;
  surface: BotExecutionSurface;
}): string {
  const materialized = materializeBotStandingRules(args.standingRules, args.autonomy);
  const lines: string[] = ['### Standing Action Rules & Non-Overridable Safety Floor'];

  lines.push('Active 3-tier action policy for this Bot:');
  for (const template of BUILTIN_BOT_STANDING_RULE_TEMPLATES) {
    const verdict = resolveStandingRuleDecision(args.standingRules, args.autonomy, template.category);
    const builtinRow = materialized.rules.find(r => r.category === template.category);
    const title = builtinRow?.label?.trim() || template.runtimeTitle;
    const noteSuffix = builtinRow?.enabled && builtinRow.note?.trim()
      ? ` — Note: ${builtinRow.note.trim()}`
      : '';
    lines.push(`- **${title}** → **[${decisionBadge(verdict.decision)}]** (${template.runtimeScope})${noteSuffix}`);
  }

  const enabledCustom = materialized.rules.filter(r => r.category === 'custom' && r.enabled && r.label?.trim());
  if (enabledCustom.length > 0) {
    lines.push('Custom standing rules:');
    for (const custom of enabledCustom) {
      const noteSuffix = custom.note?.trim() ? ` — ${custom.note.trim()}` : '';
      const mapped = custom.enforcesCategory
        ? ` [applies to: ${builtinStandingRuleTemplate(custom.enforcesCategory).runtimeTitle}]`
        : '';
      lines.push(`- **${custom.label!.trim()}** → **[${decisionBadge(custom.decision)}]**${mapped}${noteSuffix}`);
    }
  }

  lines.push(
    '- **Drafting vs. executing**: Preparing a local draft, writing code in an isolated worktree, creating a local commit, or assembling a command snippet NEVER grants permission to send external messages/comments, push branches (`git push`), publish releases/deployments, or run destructive cleanup when those categories require **Ask first** or **Hand off to user**.',
  );
  if (args.surface === 'coordinator') {
    lines.push(
      '- When an action is **Ask first**, create or update a `needs_you` decision card via `bot_manage_item` and wait for the user\'s confirmation before executing or instructing a Worker to execute it. When an action is **Hand off to user**, have the Worker prepare all local drafts/commits/instructions, then present the ready materials for the user to trigger personally.',
    );
  } else {
    lines.push(
      '- When an action is **Ask first** and has not been explicitly approved by the user for this step, stop after preparing local drafts/commits/tests and report what needs confirmation so the Bot can raise a `needs_you` item. When an action is **Hand off to user**, prepare all local drafts, files, or exact commands and hand the final trigger back to the user personally — never run the final external/destructive trigger yourself.',
    );
  }

  lines.push(
    'Non-overridable system safety floor (always enforced in runtime code, even if every rule above is set to **Act directly**):',
    '1. **Coordinator isolation**: Resident Bot coordinator conversations physically cannot run local shell commands (`bash`/`exec_command`) or read/write external project repositories; repository work must run in a dispatched Worker conversation.',
    '2. **Cross-model switch approval**: Switching a Worker to a DIFFERENT model always requires checking read-only quota first and receiving explicit user approval (`needs_you`) for the target model; autonomous cross-model switching is prohibited.',
    '3. **Host confirmation & unattended boundaries**: Host `confirm: true` gates require live user agreement to the concrete change, and unattended scheduled runs can never execute `confirm`-gated, unapproved external-delivery, or destructive operations.',
  );

  return lines.join('\n');
}

/**
 * Render concise single-line summaries for `<system-reminder>` provenance blocks
 * attached to `create_thread` and `send_message_to_thread` deliveries.
 */
export function renderBotStandingRulesProvenanceLines(args: {
  standingRules?: BotStandingRulesConfig | null;
  autonomy: BotStandingRuleAutonomy;
}): string[] {
  const materialized = materializeBotStandingRules(args.standingRules, args.autonomy);
  const parts = BUILTIN_BOT_STANDING_RULE_TEMPLATES.map(template => {
    const verdict = resolveStandingRuleDecision(args.standingRules, args.autonomy, template.category);
    const builtinRow = materialized.rules.find(r => r.category === template.category);
    const note = builtinRow?.enabled && builtinRow.note?.trim()
      ? ` (${builtinRow.note.trim().replace(/[\r\n<>]+/g, ' ')})`
      : '';
    return `${template.runtimeTitle}: ${shortDecisionLabel(verdict.decision)}${note}`;
  });
  const customParts = materialized.rules
    .filter(r => r.category === 'custom' && r.enabled && r.label?.trim())
    .map(r => {
      const cleanLabel = r.label!.trim().replace(/[\r\n<>]+/g, ' ');
      const cleanNote = r.note?.trim() ? ` (${r.note.trim().replace(/[\r\n<>]+/g, ' ')})` : '';
      return `${cleanLabel}: ${shortDecisionLabel(r.decision)}${cleanNote}`;
    });

  return [
    `- Standing rules: ${[...parts, ...customParts].join(' | ')}.`,
    '- Enforcement rule: Local drafting/commits/tests do NOT authorize outbound sending, git push/publishing, or destructive cleanup when marked Ask first or Hand off to user. Actions marked Hand off to user must be prepared locally and left for the user to trigger personally.',
  ];
}

// ==================== Persistent Standing-Rule Approval Leases ====================

function readApprovalsFile(filePath: string, nowMs: number): BotStandingApprovalGrant[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredStandingApprovalsFile>;
    if (!Array.isArray(parsed.grants)) return [];
    return parsed.grants.filter(g =>
      g
      && typeof g.botId === 'string'
      && g.botId.trim().length > 0
      && Array.isArray(g.categories)
      && Array.isArray(g.sessionIds)
      && typeof g.expiresAt === 'number'
      && Number.isFinite(g.expiresAt)
      && g.expiresAt > nowMs,
    );
  } catch {
    return [];
  }
}

function writeApprovalsFile(filePath: string, grants: readonly BotStandingApprovalGrant[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const body: StoredStandingApprovalsFile = { grants: [...grants] };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

export function grantStandingRuleApproval(args: {
  approvalsFilePath: string;
  botId: string;
  categories?: ReadonlyArray<BotStandingRuleCategory | '*'>;
  sessionIds?: readonly string[];
  allowCrossModelSwitch?: boolean;
  nowMs?: number;
  ttlMs?: number;
}): BotStandingApprovalGrant {
  const now = args.nowMs ?? Date.now();
  const ttl = args.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const active = readApprovalsFile(args.approvalsFilePath, now);
  const categories: Array<BotStandingRuleCategory | '*'> = args.categories && args.categories.length > 0
    ? [...new Set(args.categories)]
    : ['*'];
  const sessionIds = [...new Set((args.sessionIds ?? []).map(s => s.trim()).filter(Boolean))];
  const grant: BotStandingApprovalGrant = {
    botId: args.botId.trim(),
    categories,
    sessionIds,
    ...(args.allowCrossModelSwitch ? { allowCrossModelSwitch: true } : {}),
    grantedAt: now,
    expiresAt: now + Math.max(1_000, ttl),
  };
  const pruned = active.filter(existing => !(
    existing.botId === grant.botId
    && JSON.stringify(existing.sessionIds) === JSON.stringify(grant.sessionIds)
    && JSON.stringify(existing.categories) === JSON.stringify(grant.categories)
  ));
  pruned.push(grant);
  try {
    writeApprovalsFile(args.approvalsFilePath, pruned.slice(-64));
  } catch {
    // Best-effort persistence on read-only/transient disk error.
  }
  return grant;
}

export function hasStandingRuleApproval(args: {
  approvalsFilePath: string;
  botId: string;
  category?: BotStandingRuleCategory;
  sessionId?: string | null;
  requireCrossModelSwitch?: boolean;
  nowMs?: number;
}): boolean {
  const now = args.nowMs ?? Date.now();
  const grants = readApprovalsFile(args.approvalsFilePath, now);
  const targetSession = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
  return grants.some(grant => {
    if (grant.botId !== args.botId) return false;
    if (args.requireCrossModelSwitch && grant.allowCrossModelSwitch !== true) return false;
    if (args.category && !grant.categories.includes('*') && !grant.categories.includes(args.category)) {
      return false;
    }
    if (grant.sessionIds.length > 0 && targetSession && !grant.sessionIds.includes(targetSession)) {
      return false;
    }
    return true;
  });
}

export function revokeStandingRuleApprovalsForBot(
  approvalsFilePath: string,
  botId: string,
  nowMs = Date.now(),
): void {
  const active = readApprovalsFile(approvalsFilePath, nowMs).filter(g => g.botId !== botId);
  try {
    writeApprovalsFile(approvalsFilePath, active);
  } catch {
    // Ignore transient disk write failure.
  }
}

// ==================== Host `klaus_action` & Dynamic Tool Classification ====================

const DESTRUCTIVE_CONTROL_ACTIONS = new Set([
  'session.delete',
  'workspace.delete',
  'workspaceSet.delete',
  'project.remove',
  'worktree.remove',
  'cron.delete',
  'cron.pruneRuns',
  'agents.delete',
  'command.delete',
  'skill.uninstall',
  'plugin.uninstall',
  'mcp.remove',
  'mcpProject.remove',
  'mcpLocal.remove',
  'browser.clearData',
  'voice.clearHistory',
  'model.delete',
  'mobileBridge.removeDevice',
]);

const EXTERNAL_DELIVERY_CONTROL_ACTIONS = new Set([
  'feedback.submit',
  'feedback.submitSuggestion',
  'channel.connect',
  'channel.disconnect',
]);

const PUBLISH_AND_PUSH_CONTROL_ACTIONS = new Set([
  'updater.install',
  'app.restart',
]);

const LOCAL_DRAFT_CONTROL_ACTIONS = new Set([
  'workspace.write',
  'workspace.rename',
  'worktree.create',
  'git.init',
  'git.checkout',
  'git.commitPaths',
  'diff.commit',
]);

const ACCOUNT_SENSITIVE_CONTROL_ACTIONS = new Set([
  'account.logout',
  'account.setRegion',
  'account.enterGuest',
  'mcp.revokeAuth',
  'networkProxy.set',
  'permission.addRule',
  'permission.deleteRule',
  'hook.set',
  'hook.setProject',
  'hook.trust',
  'computerUse.setEnabled',
  'computerUse.addAllowedApp',
  'browser.chromePolicyInstallExtension',
  'browser.chromePolicyUninstallExtension',
]);

export function classifyKlausControlWriteAction(
  key: string,
  action: string,
  payload: JsonObject = {},
): BotStandingRuleCategory | null {
  const compound = `${key}.${action}`;
  if (DESTRUCTIVE_CONTROL_ACTIONS.has(compound)) return 'destructive_cleanup';
  if ( compound === 'diff.applyReviewAction') {
    const reviewOp = typeof payload.action === 'string' ? payload.action.trim().toLowerCase() : '';
    if (reviewOp === 'discard' || reviewOp === 'revert' || reviewOp === 'restore') {
      return 'destructive_cleanup';
    }
    return 'local_draft_and_test';
  }
  if (EXTERNAL_DELIVERY_CONTROL_ACTIONS.has(compound) || key === 'channelDiscord') {
    return 'external_delivery';
  }
  if (compound === 'app.openExternal') {
    const url = typeof payload.url === 'string' ? payload.url.trim().toLowerCase() : '';
    if (url.startsWith('mailto:')) return 'external_delivery';
    return null;
  }
  if (PUBLISH_AND_PUSH_CONTROL_ACTIONS.has(compound)) return 'publish_and_push';
  if (LOCAL_DRAFT_CONTROL_ACTIONS.has(compound)) return 'local_draft_and_test';
  if (ACCOUNT_SENSITIVE_CONTROL_ACTIONS.has(compound)) return 'account_and_sensitive';
  if (key.endsWith('Auth')) {
    // Same-source `switchAccount` is intentionally permitted for same-model quota recovery.
    if (action === 'switchAccount') return null;
    if (action === 'logout' || action === 'consoleLogout' || action === 'setApiKey') {
      return 'account_and_sensitive';
    }
  }
  return null;
}

export function normalizeModelComparisonKey(model: string | null | undefined): string {
  const trimmed = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (!trimmed) return '';
  const colonIdx = trimmed.indexOf(':');
  return colonIdx >= 0 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
}

export function isDifferentModelSelection(
  currentModel: string | null | undefined,
  requestedModel: string | null | undefined,
): boolean {
  const currRaw = typeof currentModel === 'string' ? currentModel.trim().toLowerCase() : '';
  const reqRaw = typeof requestedModel === 'string' ? requestedModel.trim().toLowerCase() : '';
  if (!reqRaw || !currRaw) return false;
  if (currRaw === reqRaw) return false;
  const currBare = normalizeModelComparisonKey(currRaw);
  const reqBare = normalizeModelComparisonKey(reqRaw);
  return currBare !== reqBare;
}

function buildHandoffBlockMessage(
  botName: string,
  actionLabel: string,
  category: BotStandingRuleCategory,
  note?: string,
): string {
  const template = builtinStandingRuleTemplate(category);
  const noteClause = note?.trim() ? ` (Bot rule note: "${note.trim()}")` : '';
  return (
    `Standing rule blocked (${actionLabel}): Bot "${botName}" is configured with "Hand off to user" for "${template.runtimeTitle}"${noteClause}. `
    + `Prepare any local drafts, commits, parameters, or instructions first, then present them clearly so the user can perform this final action personally. Do not retry triggering ${actionLabel} directly.`
  );
}

function buildAskFirstBlockMessage(
  botName: string,
  actionLabel: string,
  category: BotStandingRuleCategory,
  surface: BotExecutionSurface,
  unattended: boolean,
  note?: string,
): string {
  const template = builtinStandingRuleTemplate(category);
  const noteClause = note?.trim() ? ` (Bot rule note: "${note.trim()}")` : '';
  if (unattended) {
    return (
      `Standing rule blocked (${actionLabel}): Bot "${botName}" requires "Ask first" for "${template.runtimeTitle}"${noteClause}, `
      + 'and an unattended scheduled run cannot obtain live user approval. Leave any prepared draft or findings in your report for the user to confirm in an attended conversation.'
    );
  }
  if (surface === 'coordinator') {
    return (
      `Standing rule blocked (${actionLabel}): Bot "${botName}" requires "Ask first" for "${template.runtimeTitle}"${noteClause}. `
      + 'Create or update a `needs_you` decision item via `bot_manage_item` (or ask the user directly) and wait for explicit user confirmation before executing this action.'
    );
  }
  return (
    `Standing rule blocked (${actionLabel}): Bot "${botName}" requires "Ask first" for "${template.runtimeTitle}"${noteClause}. `
    + 'Keep local drafts/commits/tests intact and report what needs approval so the Bot raises a `needs_you` confirmation item for the user.'
  );
}

export interface BotActionEvaluationContext {
  botId: string;
  botName: string;
  autonomy: BotStandingRuleAutonomy;
  standingRules?: BotStandingRulesConfig | null;
  surface: BotExecutionSurface;
  sessionId: string;
  unattended: boolean;
  isHumanInitiatedTurn: boolean;
  approvalsFilePath?: string;
  nowMs?: number;
}

export function evaluateBotKlausControlAction(args: {
  botContext: BotActionEvaluationContext;
  key: string;
  action: string;
  payload: JsonObject;
  asked: JsonObject;
  currentTargetSessionModel?: string | null;
}): void {
  const { botContext, key, action, payload, asked } = args;
  const compound = `${key}.${action}`;

  // Non-overridable System Safety Floor #2: cross-model switching requires explicit user approval.
  if (compound === 'session.setMainModel') {
    const requestedModel = typeof payload.model === 'string'
      ? payload.model
      : (typeof payload.value === 'string' ? payload.value : '');
    if (isDifferentModelSelection(args.currentTargetSessionModel, requestedModel)) {
      const hasLease = Boolean(
        botContext.approvalsFilePath
        && hasStandingRuleApproval({
          approvalsFilePath: botContext.approvalsFilePath,
          botId: botContext.botId,
          sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : botContext.sessionId,
          requireCrossModelSwitch: true,
          nowMs: botContext.nowMs,
        }),
      );
      const userConfirmedInHumanTurn = !botContext.unattended
        && botContext.isHumanInitiatedTurn
        && asked.confirm === true;
      if (!userConfirmedInHumanTurn && !hasLease) {
        throw new Error(
          `Safety floor blocked (session.setMainModel): Switching from "${args.currentTargetSessionModel}" to a different model "${requestedModel}" cannot run autonomously, even when standing rules allow direct execution. Check available quota read-only first, raise a needs_you decision item with concrete model options, and wait for the user's explicit model approval.`,
        );
      }
    }
  }

  const category = classifyKlausControlWriteAction(key, action, payload);
  if (!category) return;

  const verdict = resolveStandingRuleDecision(
    botContext.standingRules,
    botContext.autonomy,
    category,
  );
  const firstNote = verdict.matchedRules.find(r => r.note?.trim())?.note;

  if (verdict.decision === 'handoff') {
    throw new Error(buildHandoffBlockMessage(botContext.botName, compound, category, firstNote));
  }

  if (verdict.decision === 'ask') {
    if (botContext.unattended) {
      throw new Error(
        buildAskFirstBlockMessage(botContext.botName, compound, category, botContext.surface, true, firstNote),
      );
    }
    const hasLease = Boolean(
      botContext.approvalsFilePath
      && hasStandingRuleApproval({
        approvalsFilePath: botContext.approvalsFilePath,
        botId: botContext.botId,
        category,
        sessionId: botContext.sessionId,
        nowMs: botContext.nowMs,
      }),
    );
    const confirmedInHumanTurn = botContext.isHumanInitiatedTurn && asked.confirm === true;
    if (!confirmedInHumanTurn && !hasLease) {
      throw new Error(
        buildAskFirstBlockMessage(botContext.botName, compound, category, botContext.surface, false, firstNote),
      );
    }
  }
}

export function evaluateBotDynamicToolAction(args: {
  botContext: BotActionEvaluationContext;
  toolName: string;
  category: BotStandingRuleCategory;
}): void {
  const { botContext, toolName, category } = args;
  const verdict = resolveStandingRuleDecision(
    botContext.standingRules,
    botContext.autonomy,
    category,
  );
  const firstNote = verdict.matchedRules.find(r => r.note?.trim())?.note;

  if (verdict.decision === 'handoff') {
    throw new Error(buildHandoffBlockMessage(botContext.botName, toolName, category, firstNote));
  }

  if (verdict.decision === 'ask') {
    if (botContext.unattended) {
      throw new Error(
        buildAskFirstBlockMessage(botContext.botName, toolName, category, botContext.surface, true, firstNote),
      );
    }
    const hasLease = Boolean(
      botContext.approvalsFilePath
      && hasStandingRuleApproval({
        approvalsFilePath: botContext.approvalsFilePath,
        botId: botContext.botId,
        category,
        sessionId: botContext.sessionId,
        nowMs: botContext.nowMs,
      }),
    );
    if (!hasLease) {
      throw new Error(
        buildAskFirstBlockMessage(botContext.botName, toolName, category, botContext.surface, false, firstNote),
      );
    }
  }
}

export function evaluateBotCrossModelDelegation(args: {
  botContext: BotActionEvaluationContext;
  targetThreadId: string;
  currentWorkerModel: string | null | undefined;
  requestedModel: string | null | undefined;
  toolName?: 'send_message_to_thread' | 'continue_thread';
}): void {
  if (!isDifferentModelSelection(args.currentWorkerModel, args.requestedModel)) {
    return;
  }
  const { botContext } = args;
  const toolLabel = args.toolName ?? 'send_message_to_thread';
  if (botContext.unattended) {
    throw new Error(
      `Safety floor blocked (${toolLabel}): Unattended scheduled runs of Bot "${botContext.botName}" cannot switch Worker "${args.targetThreadId}" from "${args.currentWorkerModel}" to a different model "${args.requestedModel}". Report the quota/model blocker for the user to approve in an attended conversation.`,
    );
  }
  const hasLease = Boolean(
    botContext.approvalsFilePath
    && hasStandingRuleApproval({
      approvalsFilePath: botContext.approvalsFilePath,
      botId: botContext.botId,
      sessionId: args.targetThreadId,
      requireCrossModelSwitch: true,
      nowMs: botContext.nowMs,
    }),
  );
  if (!botContext.isHumanInitiatedTurn && !hasLease) {
    throw new Error(
      `Safety floor blocked (${toolLabel}): Autonomous cross-model switching on Worker "${args.targetThreadId}" (from "${args.currentWorkerModel}" to "${args.requestedModel}") is prohibited even when standing rules are set to "Act directly". Inspect read-only quota first via account.usage, create a needs_you item with concrete model options via bot_manage_item, and wait for the user's explicit model choice before switching models.`,
    );
  }
}

// ==================== Shell & File PreToolUse Classification for Workers ====================

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasToken = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function stripLeadingEnvAndWrappers(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      idx++;
      continue;
    }
    const base = basename(token).toLowerCase();
    if (base === 'env' || base === 'command' || base === 'nohup' || base === 'sudo') {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith('-') && base === 'sudo') idx++;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

const SAFE_LOCAL_SCRATCH_TARGETS = /^(?:dist|frontend-dist|build|out|coverage|\.next|\.turbo|\.cache|\.parcel-cache|node_modules(?:\/.*)?|\/tmp\/.+|\.?tmp[-_./].*)$/i;

function isSafeScratchRemovalTarget(target: string): boolean {
  const cleaned = target.trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '/' || cleaned === '.' || cleaned === '..' || cleaned.startsWith('..')) {
    return false;
  }
  return SAFE_LOCAL_SCRATCH_TARGETS.test(cleaned);
}

function classifySingleSegment(tokensRaw: readonly string[], depth = 0): {
  category: BotStandingRuleCategory;
  summary: string;
} | null {
  const tokens = stripLeadingEnvAndWrappers(tokensRaw);
  if (tokens.length === 0) return null;
  const head = basename(tokens[0]!).toLowerCase();

  // Unwrap nested `sh -c "..."` / `bash -c "..."` / `zsh -c "..."`.
  if (depth < 3 && (head === 'sh' || head === 'bash' || head === 'zsh')) {
    const cIndex = tokens.findIndex((t, i) => i > 0 && (t === '-c' || t === '-lc'));
    if (cIndex >= 0 && typeof tokens[cIndex + 1] === 'string') {
      return classifyShellCommandStandingCategory(tokens[cIndex + 1]!, depth + 1);
    }
  }

  // Git command classification
  if (head === 'git') {
    let subIdx = 1;
    while (subIdx < tokens.length) {
      const tok = tokens[subIdx]!;
      if (tok === '-C' || tok === '-c' || tok === '--git-dir' || tok === '--work-tree') {
        subIdx += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        subIdx++;
        continue;
      }
      break;
    }
    const sub = (tokens[subIdx] ?? '').toLowerCase();
    const rest = tokens.slice(subIdx + 1);
    if (sub === 'push') {
      if (rest.some(t => t === '--delete' || t === '-d')) {
        return { category: 'destructive_cleanup', summary: 'git push --delete' };
      }
      return { category: 'publish_and_push', summary: 'git push' };
    }
    if (sub === 'reset' && rest.includes('--hard')) {
      return { category: 'destructive_cleanup', summary: 'git reset --hard' };
    }
    if (sub === 'clean' && rest.some(t => /^-[a-zA-Z]*f/.test(t))) {
      return { category: 'destructive_cleanup', summary: 'git clean -f' };
    }
    if (sub === 'branch' && rest.some(t => t === '-D')) {
      return { category: 'destructive_cleanup', summary: 'git branch -D' };
    }
    if (sub === 'worktree' && rest[0]?.toLowerCase() === 'remove' && rest.includes('--force')) {
      return { category: 'destructive_cleanup', summary: 'git worktree remove --force' };
    }
    if (sub === 'commit' || sub === 'add' || sub === 'stash' || sub === 'checkout' || sub === 'switch' || sub === 'merge' || sub === 'rebase' || sub === 'apply' || sub === 'am') {
      return { category: 'local_draft_and_test', summary: `git ${sub}` };
    }
    return null;
  }

  // GitHub / GitLab CLI outbound & publishing actions
  if (head === 'gh' || head === 'glab') {
    const sub1 = (tokens[1] ?? '').toLowerCase();
    const sub2 = (tokens[2] ?? '').toLowerCase();
    if ((sub1 === 'pr' || sub1 === 'mr') && (sub2 === 'create' || sub2 === 'merge' || sub2 === 'ready')) {
      return { category: 'publish_and_push', summary: `${head} ${sub1} ${sub2}` };
    }
    if (sub1 === 'release' && (sub2 === 'create' || sub2 === 'upload')) {
      return { category: 'publish_and_push', summary: `${head} release ${sub2}` };
    }
    if (sub1 === 'release' && sub2 === 'delete') {
      return { category: 'destructive_cleanup', summary: `${head} release delete` };
    }
    if ((sub1 === 'pr' || sub1 === 'mr' || sub1 === 'issue') && (sub2 === 'comment' || sub2 === 'review' || sub2 === 'close' || sub2 === 'edit')) {
      return { category: 'external_delivery', summary: `${head} ${sub1} ${sub2}` };
    }
    if (sub1 === 'repo' && sub2 === 'delete') {
      return { category: 'destructive_cleanup', summary: `${head} repo delete` };
    }
  }

  // Package publishing & cloud deployment CLIs
  if (
    (head === 'npm' || head === 'pnpm' || head === 'yarn' || head === 'bun' || head === 'cargo')
    && tokens.slice(1).some(t => t.toLowerCase() === 'publish')
  ) {
    return { category: 'publish_and_push', summary: `${head} publish` };
  }
  if (head === 'twine' && (tokens[1] ?? '').toLowerCase() === 'upload') {
    return { category: 'publish_and_push', summary: 'twine upload' };
  }
  if (
    (head === 'vercel' || head === 'netlify' || head === 'wrangler' || head === 'fly' || head === 'flyctl')
    && tokens.slice(1).some(t => t.toLowerCase() === 'deploy' || t.toLowerCase() === 'publish')
  ) {
    return { category: 'publish_and_push', summary: `${head} deploy` };
  }
  if ((head === 'kubectl' || head === 'terraform' || head === 'helm') && tokens.slice(1).some(t => ['apply', 'destroy', 'delete', 'upgrade', 'uninstall'].includes(t.toLowerCase()))) {
    const verb = tokens.slice(1).find(t => ['apply', 'destroy', 'delete', 'upgrade', 'uninstall'].includes(t.toLowerCase()))!.toLowerCase();
    return {
      category: verb === 'destroy' || verb === 'delete' || verb === 'uninstall' ? 'destructive_cleanup' : 'publish_and_push',
      summary: `${head} ${verb}`,
    };
  }

  // Destructive filesystem deletion (`rm -rf` outside transient build/scratch dirs)
  if (head === 'rm') {
    const flags = tokens.slice(1).filter(t => t.startsWith('-'));
    const targets = tokens.slice(1).filter(t => !t.startsWith('-'));
    const hasRecursiveOrForce = flags.some(f => /^-[a-zA-Z]*[rf]/.test(f) || f === '--recursive' || f === '--force');
    if (hasRecursiveOrForce && targets.length > 0 && !targets.every(isSafeScratchRemovalTarget)) {
      return { category: 'destructive_cleanup', summary: `rm ${flags.join(' ')} ${targets[0]}`.trim() };
    }
  }

  return null;
}

export function classifyShellCommandStandingCategory(
  command: string,
  depth = 0,
): { category: BotStandingRuleCategory; summary: string } | null {
  if (!command || !command.trim()) return null;
  const segments = splitShellSegments(command);
  let selected: { category: BotStandingRuleCategory; summary: string } | null = null;
  const priority: Record<BotStandingRuleCategory, number> = {
    local_draft_and_test: 1,
    external_delivery: 3,
    publish_and_push: 4,
    destructive_cleanup: 4,
    account_and_sensitive: 5,
  };
  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg);
    const classified = classifySingleSegment(tokens, depth);
    if (!classified) continue;
    if (!selected || priority[classified.category] > priority[selected.category]) {
      selected = classified;
    }
  }
  return selected;
}

/**
 * Classify MCP connector tools (`mcp__<server>__<tool>`) against Bot standing-rule
 * categories so outbound email/IM sending and destructive deletion are gated
 * identically to shell commands and host actions, while read-only and draft-only
 * tools (`save_draft`, `create_draft`) remain permitted.
 */
export function classifyMcpToolStandingCategory(
  toolName: string,
): { category: BotStandingRuleCategory; summary: string } | null {
  const trimmed = typeof toolName === 'string' ? toolName.trim() : '';
  const match = /^mcp__([A-Za-z0-9_-]+)__(.+)$/.exec(trimmed);
  if (!match) return null;
  const action = match[2]!.trim().toLowerCase();
  if (!action) return null;

  if (DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER['dingtalk-docs']!.includes(trimmed.toLowerCase())) {
    return { category: action === 'delete_event' ? 'destructive_cleanup' : 'external_delivery', summary: trimmed };
  }
  if (DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER['wecom-docs']!.includes(trimmed.toLowerCase())) {
    const destructive = action === 'cancel_schedule' || action === 'overwrite_document';
    return { category: destructive ? 'destructive_cleanup' : 'external_delivery', summary: trimmed };
  }

  // Draft creation/saving and read-only inspection never authorize or trigger outbound delivery.
  if (
    /^(?:[a-z0-9]+_)?(?:save|create)_draft$/.test(action)
    || /^(?:list|read|get|search|find|check|inspect|count)_/.test(action)
  ) {
    return null;
  }

  // Outbound email / messaging / external comment or post actions.
  if (
    /^(?:[a-z0-9]+_)?(?:send|reply|forward)_(?:message|mail|email|sms|imessage|reply|notification)s?$/.test(action)
    || /^(?:[a-z0-9]+_)?(?:post_message|reply_to_thread|send_webhook|publish_comment|post_comment)$/.test(action)
  ) {
    return { category: 'external_delivery', summary: trimmed };
  }

  // Destructive deletion / trash / purge actions across mail, files, calendar, notes, contacts, and photos.
  if (
    /^(?:[a-z0-9]+_)?(?:delete|permanently_delete|trash|purge|expunge)_[a-z0-9_]+$/.test(action)
    || action === 'move_to_trash'
    || action === 'empty_trash'
    || action.endsWith('_destructive_action')
  ) {
    return { category: 'destructive_cleanup', summary: trimmed };
  }

  return null;
}

function canonicalizePathSafe(targetPath: string): string {
  const abs = resolve(targetPath);
  let cursor = abs;
  const suffixParts: string[] = [];
  for (let depth = 0; depth < 32; depth++) {
    if (existsSync(cursor)) {
      try {
        const real = realpathSync(cursor);
        return suffixParts.length > 0 ? resolve(real, ...suffixParts.reverse()) : real;
      } catch {
        return normalize(abs);
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    suffixParts.push(cursor.slice(parent.length).replace(/^[\\/]+/, ''));
    cursor = parent;
  }
  return normalize(abs);
}

export function isProtectedBotControlFile(targetPath: string, botsRoot?: string | null): boolean {
  const canonical = canonicalizePathSafe(targetPath);
  const base = basename(canonical);
  if (!PROTECTED_BOT_FILENAMES.has(base)) return false;
  if (!botsRoot) return base !== 'bot.json';
  const canonicalRoot = canonicalizePathSafe(botsRoot);
  return canonical === canonicalRoot
    || canonical.startsWith(`${canonicalRoot}/`)
    || canonical.startsWith(`${canonicalRoot}\\`);
}

function extractPatchTargets(patchText: string): string[] {
  const out: string[] = [];
  for (const line of patchText.split(/\r?\n/)) {
    const m = /^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s*(.+)$/.exec(line.trim());
    if (m?.[1]) out.push(m[1].trim());
  }
  return out;
}

function resolveToolPath(rawPath: string, baseCwd: string): string {
  const trimmed = rawPath.trim();
  const home = homedir();
  const expanded = trimmed === '~'
    ? home
    : (trimmed.startsWith('~/') || trimmed.startsWith('~\\') ? join(home, trimmed.slice(2)) : trimmed);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);
}

export interface WorkerStandingRuleGuardInput {
  cwd?: string;
  sessionId?: string;
  session_id?: string;
  toolName?: string;
  tool_name?: string;
  toolInput?: Record<string, unknown> | null;
  tool_input?: Record<string, unknown> | null;
}

export interface WorkerStandingRuleGuardPolicy {
  botId: string;
  botName: string;
  botsRoot?: string;
  autonomy: BotStandingRuleAutonomy;
  standingRules?: BotStandingRulesConfig | null;
  approvalsFilePath?: string;
  unattended?: boolean;
  nowMs?: number;
}

export type WorkerStandingRuleGuardOutcome =
  | { decision: 'allow' }
  | { decision: 'block'; reason: string };

export function evaluateWorkerToolStandingRule(
  input: WorkerStandingRuleGuardInput,
  policy: WorkerStandingRuleGuardPolicy,
): WorkerStandingRuleGuardOutcome {
  const rawTool = (input.toolName ?? input.tool_name ?? '').trim().toLowerCase();
  if (!rawTool) return { decision: 'allow' };

  const baseCwd = typeof input.cwd === 'string' && input.cwd.trim() ? resolve(input.cwd.trim()) : process.cwd();
  const rawArgs = input.toolInput ?? input.tool_input;
  const args: Record<string, unknown> = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const sessionId = (input.sessionId ?? input.session_id ?? '').trim();

  // Protect Bot configuration & standing-rule approval ledgers from self-modification.
  if (rawTool === 'write' || rawTool === 'edit' || rawTool === 'multi_edit' || rawTool === 'multiedit') {
    const rawTarget = typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
    if (rawTarget) {
      const target = resolveToolPath(rawTarget, baseCwd);
      if (isProtectedBotControlFile(target, policy.botsRoot)) {
        return {
          decision: 'block',
          reason: 'Safety floor blocked: Bot configuration and standing-rule control files can only be modified by the user in Bot Settings.',
        };
      }
    }
    const draftVerdict = resolveStandingRuleDecision(policy.standingRules, policy.autonomy, 'local_draft_and_test');
    const draftNote = draftVerdict.matchedRules.find(r => r.note?.trim())?.note;
    if (draftVerdict.decision === 'handoff') {
      return {
        decision: 'block',
        reason: buildHandoffBlockMessage(policy.botName, rawTool, 'local_draft_and_test', draftNote),
      };
    }
    if (draftVerdict.decision === 'ask') {
      const approved = Boolean(
        !policy.unattended
        && policy.approvalsFilePath
        && hasStandingRuleApproval({
          approvalsFilePath: policy.approvalsFilePath,
          botId: policy.botId,
          category: 'local_draft_and_test',
          sessionId,
          nowMs: policy.nowMs,
        }),
      );
      if (!approved) {
        return {
          decision: 'block',
          reason: buildAskFirstBlockMessage(policy.botName, rawTool, 'local_draft_and_test', 'worker', Boolean(policy.unattended), draftNote),
        };
      }
    }
    return { decision: 'allow' };
  }

  if (rawTool === 'apply_patch' || rawTool === 'applypatch') {
    const patchText = typeof args.patch === 'string' ? args.patch : '';
    for (const rawTarget of extractPatchTargets(patchText)) {
      const target = resolveToolPath(rawTarget, baseCwd);
      if (isProtectedBotControlFile(target, policy.botsRoot)) {
        return {
          decision: 'block',
          reason: 'Safety floor blocked: Bot configuration and standing-rule control files can only be modified by the user in Bot Settings.',
        };
      }
    }
    const draftVerdict = resolveStandingRuleDecision(policy.standingRules, policy.autonomy, 'local_draft_and_test');
    const draftNote = draftVerdict.matchedRules.find(r => r.note?.trim())?.note;
    if (draftVerdict.decision === 'handoff') {
      return {
        decision: 'block',
        reason: buildHandoffBlockMessage(policy.botName, 'apply_patch', 'local_draft_and_test', draftNote),
      };
    }
    if (draftVerdict.decision === 'ask') {
      const approved = Boolean(
        !policy.unattended
        && policy.approvalsFilePath
        && hasStandingRuleApproval({
          approvalsFilePath: policy.approvalsFilePath,
          botId: policy.botId,
          category: 'local_draft_and_test',
          sessionId,
          nowMs: policy.nowMs,
        }),
      );
      if (!approved) {
        return {
          decision: 'block',
          reason: buildAskFirstBlockMessage(policy.botName, 'apply_patch', 'local_draft_and_test', 'worker', Boolean(policy.unattended), draftNote),
        };
      }
    }
    return { decision: 'allow' };
  }

  if (rawTool === 'bash' || rawTool === 'exec_command' || rawTool === 'execcommand') {
    const command = typeof args.command === 'string'
      ? args.command
      : (typeof args.cmd === 'string' ? args.cmd : '');
    if (!command.trim()) return { decision: 'allow' };

    // Prevent shell writes directly targeting `bot.json` / `.standing-approvals.json` under botsRoot.
    if (
      policy.botsRoot
      && (command.includes(STANDING_APPROVALS_FILENAME) || command.includes(WORKER_STANDING_GUARD_FILENAME) || (command.includes('bot.json') && command.includes(policy.botsRoot)))
      && /(?:>|tee\s|mv\s|cp\s|rm\s|sed\s+-i|perl\s+-i|writeFileSync)/u.test(command)
    ) {
      return {
        decision: 'block',
        reason: 'Safety floor blocked: Bot configuration and standing-rule control files can only be modified by the user in Bot Settings.',
      };
    }

    const classified = classifyShellCommandStandingCategory(command);
    if (!classified) return { decision: 'allow' };

    // Non-overridable unattended scheduled-run safety floor for external push/publish/outbound delivery.
    if (
      policy.unattended
      && (classified.category === 'publish_and_push' || classified.category === 'external_delivery')
    ) {
      return {
        decision: 'block',
        reason: `Safety floor blocked (${classified.summary}): Unattended scheduled Bot runs cannot execute external publishing, git push, or outbound delivery commands even when standing rules allow direct execution. Leave local findings or drafts for an attended conversation.`,
      };
    }

    const verdict = resolveStandingRuleDecision(
      policy.standingRules,
      policy.autonomy,
      classified.category,
    );
    const firstNote = verdict.matchedRules.find(r => r.note?.trim())?.note;

    if (verdict.decision === 'handoff') {
      return {
        decision: 'block',
        reason: buildHandoffBlockMessage(policy.botName, classified.summary, classified.category, firstNote),
      };
    }

    if (verdict.decision === 'ask') {
      const approved = Boolean(
        !policy.unattended
        && policy.approvalsFilePath
        && hasStandingRuleApproval({
          approvalsFilePath: policy.approvalsFilePath,
          botId: policy.botId,
          category: classified.category,
          sessionId,
          nowMs: policy.nowMs,
        }),
      );
      if (!approved) {
        return {
          decision: 'block',
          reason: buildAskFirstBlockMessage(
            policy.botName,
            classified.summary,
            classified.category,
            'worker',
            Boolean(policy.unattended),
            firstNote,
          ),
        };
      }
    }
  }

  if (rawTool.startsWith('mcp__')) {
    const originalTool = (input.toolName ?? input.tool_name ?? '').trim();
    const classified = classifyMcpToolStandingCategory(originalTool);
    if (!classified) return { decision: 'allow' };

    if (
      policy.unattended
      && (classified.category === 'publish_and_push' || classified.category === 'external_delivery')
    ) {
      return {
        decision: 'block',
        reason: `Safety floor blocked (${classified.summary}): Unattended scheduled Bot runs cannot execute external publishing, git push, or outbound delivery tools even when standing rules allow direct execution. Save a draft or leave findings for an attended conversation.`,
      };
    }

    const verdict = resolveStandingRuleDecision(
      policy.standingRules,
      policy.autonomy,
      classified.category,
    );
    const firstNote = verdict.matchedRules.find(r => r.note?.trim())?.note;

    if (verdict.decision === 'handoff') {
      return {
        decision: 'block',
        reason: buildHandoffBlockMessage(policy.botName, classified.summary, classified.category, firstNote),
      };
    }

    if (verdict.decision === 'ask') {
      const approved = Boolean(
        !policy.unattended
        && policy.approvalsFilePath
        && hasStandingRuleApproval({
          approvalsFilePath: policy.approvalsFilePath,
          botId: policy.botId,
          category: classified.category,
          sessionId,
          nowMs: policy.nowMs,
        }),
      );
      if (!approved) {
        return {
          decision: 'block',
          reason: buildAskFirstBlockMessage(
            policy.botName,
            classified.summary,
            classified.category,
            'worker',
            Boolean(policy.unattended),
            firstNote,
          ),
        };
      }
    }
  }

  return { decision: 'allow' };
}

function posixSingleQuote(value: string): string {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return `'${normalized.replace(/'/g, `'\\''`)}'`;
}

const STANDALONE_WORKER_GUARD_SCRIPT_SOURCE = `// ${WORKER_GUARD_VERSION} — Auto-generated Bot standing-rules PreToolUse hook.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROTECTED_FILES = new Set([
  'bot.json',
  '.coordinator-guard.cjs',
  '${WORKER_STANDING_GUARD_FILENAME}',
  '${STANDING_APPROVALS_FILENAME}',
]);

const BUILTIN_TITLES = {
  local_draft_and_test: 'Local drafting & isolated worktree testing',
  external_delivery: 'Outbound messages, comments & external notifications',
  publish_and_push: 'Code push, releases & deployments',
  destructive_cleanup: 'Destructive deletion & cleanup',
  account_and_sensitive: 'Credentials, proxy & global security settings',
};

const SEVERITY = { act: 0, ask: 1, handoff: 2 };
const SAFE_SCRATCH = /^(?:dist|frontend-dist|build|out|coverage|\\.next|\\.turbo|\\.cache|\\.parcel-cache|node_modules(?:\\/.*)?|\\/tmp\\/.+|\\.?tmp[-_./].*)$/i;

function emitBlock(reason) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
}

function defaultDecision(category, autonomy) {
  if (category === 'local_draft_and_test') return 'act';
  if (category === 'account_and_sensitive') return autonomy === 'auto' ? 'ask' : 'handoff';
  return autonomy === 'auto' ? 'act' : 'ask';
}

function inferCustomCategory(label, note) {
  const combined = ((label || '') + ' ' + (note || '')).toLowerCase();
  if (!combined.trim()) return null;
  if (/\\b(?:git\\s+push|push|publish|deploy|release|merge|rollout)\\b/u.test(combined) || /(?:推送|发版|发布|部署|上线|合入|合并)/u.test(combined)) return 'publish_and_push';
  if (/\\b(?:send|reply|comment|post|email|mail|notify|message|webhook|outbound)\\b/u.test(combined) || /(?:外发|发送|发出|回复|评论|发消息|通知|邮件|群发)/u.test(combined)) return 'external_delivery';
  if (/\\b(?:delete|remove|drop|wipe|purge|destroy|reset\\s+--hard|rm\\s+-rf|cleanup|clean\\s+up)\\b/u.test(combined) || /(?:删除|清空|清理|移除|销毁|回滚|重置)/u.test(combined)) return 'destructive_cleanup';
  if (/\\b(?:credential|api\\s*key|secret|token|logout|sign\\s*out|proxy|permission|auth|account)\\b/u.test(combined) || /(?:凭据|密钥|令牌|退出登录|登出|代理|权限|账号)/u.test(combined)) return 'account_and_sensitive';
  if (/\\b(?:draft|worktree|local\\s+test|unit\\s+test)\\b/u.test(combined) || /(?:草稿|本地测试|单测|工作树)/u.test(combined)) return 'local_draft_and_test';
  return null;
}

function resolveCategoryDecision(standingRules, autonomy, category) {
  if (!standingRules || !Array.isArray(standingRules.rules)) {
    return { decision: defaultDecision(category, autonomy), note: '' };
  }
  const matched = [];
  for (const r of standingRules.rules) {
    if (!r || r.enabled === false) continue;
    const dec = (r.decision === 'act' || r.decision === 'ask' || r.decision === 'handoff') ? r.decision : defaultDecision(category, autonomy);
    if (r.category === category) {
      matched.push({ decision: dec, note: typeof r.note === 'string' ? r.note.trim() : '' });
    } else if (r.category === 'custom') {
      const target = typeof r.enforcesCategory === 'string' ? r.enforcesCategory : inferCustomCategory(r.label, r.note);
      if (target === category) {
        matched.push({ decision: dec, note: typeof r.note === 'string' ? r.note.trim() : '' });
      }
    }
  }
  if (matched.length === 0) return { decision: defaultDecision(category, autonomy), note: '' };
  let effective = matched[0].decision;
  let note = matched[0].note || '';
  for (let i = 1; i < matched.length; i++) {
    if (SEVERITY[matched[i].decision] >= SEVERITY[effective]) effective = matched[i].decision;
    if (!note && matched[i].note) note = matched[i].note;
  }
  return { decision: effective, note };
}

function hasApprovalLease(approvalsPath, botId, category, sessionId) {
  if (!approvalsPath || !fs.existsSync(approvalsPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(approvalsPath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.grants)) return false;
    const now = Date.now();
    return parsed.grants.some(g => {
      if (!g || g.botId !== botId || typeof g.expiresAt !== 'number' || g.expiresAt <= now) return false;
      const cats = Array.isArray(g.categories) ? g.categories : [];
      if (!cats.includes('*') && !cats.includes(category)) return false;
      const sids = Array.isArray(g.sessionIds) ? g.sessionIds : [];
      if (sids.length > 0 && sessionId && !sids.includes(sessionId)) return false;
      return true;
    });
  } catch {
    return false;
  }
}

function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  let cursor = abs;
  const suffixParts = [];
  for (let depth = 0; depth < 32; depth++) {
    if (fs.existsSync(cursor)) {
      try {
        const real = fs.realpathSync(cursor);
        return suffixParts.length > 0 ? path.resolve(real, ...suffixParts.reverse()) : real;
      } catch {
        return path.normalize(abs);
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffixParts.push(cursor.slice(parent.length).replace(/^[\\\\/]+/, ''));
    cursor = parent;
  }
  return path.normalize(abs);
}

function isProtectedFile(targetPath, botsRoot) {
  const canonical = canonicalizePath(targetPath);
  const base = path.basename(canonical);
  if (!PROTECTED_FILES.has(base)) return false;
  if (!botsRoot) return base !== 'bot.json';
  const rootCanonical = canonicalizePath(botsRoot);
  return canonical === rootCanonical || canonical.startsWith(rootCanonical + path.sep);
}

function resolveAgainstCwd(rawPath, baseCwd) {
  const trimmed = rawPath.trim();
  const home = os.homedir();
  const expanded = trimmed === '~' ? home : ((trimmed.startsWith('~/') || trimmed.startsWith('~\\\\')) ? path.join(home, trimmed.slice(2)) : trimmed);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
}

function splitSegments(command) {
  const out = [];
  let cur = '', quote = null, esc = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\\\' && quote !== "'") { cur += ch; esc = true; continue; }
    if (quote) { if (ch === quote) quote = null; cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\\n') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (cur.trim()) out.push(cur.trim()); cur = ''; i++; continue;
    }
    if (ch === '|') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenize(seg) {
  const tokens = [];
  let cur = '', quote = null, esc = false, has = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (esc) { cur += ch; has = true; esc = false; continue; }
    if (ch === '\\\\' && quote !== "'") { esc = true; has = true; continue; }
    if (quote) { if (ch === quote) quote = null; else cur += ch; has = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue; }
    if (/\\s/.test(ch)) { if (has) { tokens.push(cur); cur = ''; has = false; } continue; }
    cur += ch; has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

function stripWrappers(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx++; continue; }
    const b = path.basename(tok).toLowerCase();
    if (b === 'env' || b === 'command' || b === 'nohup' || b === 'sudo') {
      idx++;
      while (idx < tokens.length && tokens[idx].startsWith('-') && b === 'sudo') idx++;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function isSafeScratch(t) {
  const cleaned = t.trim().replace(/^\\.\\/+/, '').replace(/\\/+$/, '');
  if (!cleaned || cleaned === '/' || cleaned === '.' || cleaned === '..' || cleaned.startsWith('..')) return false;
  return SAFE_SCRATCH.test(cleaned);
}

function classifyCommand(command, depth) {
  if (!command || !command.trim()) return null;
  const prio = { local_draft_and_test: 1, external_delivery: 3, publish_and_push: 4, destructive_cleanup: 4, account_and_sensitive: 5 };
  let best = null;
  for (const seg of splitSegments(command)) {
    const tokens = stripWrappers(tokenize(seg));
    if (!tokens.length) continue;
    const head = path.basename(tokens[0]).toLowerCase();
    let hit = null;
    if ((depth || 0) < 3 && (head === 'sh' || head === 'bash' || head === 'zsh')) {
      const ci = tokens.findIndex((t, i) => i > 0 && (t === '-c' || t === '-lc'));
      if (ci >= 0 && typeof tokens[ci + 1] === 'string') hit = classifyCommand(tokens[ci + 1], (depth || 0) + 1);
    } else if (head === 'git') {
      let si = 1;
      while (si < tokens.length) {
        const tk = tokens[si];
        if (tk === '-C' || tk === '-c' || tk === '--git-dir' || tk === '--work-tree') { si += 2; continue; }
        if (tk.startsWith('-')) { si++; continue; }
        break;
      }
      const sub = (tokens[si] || '').toLowerCase();
      const rest = tokens.slice(si + 1);
      if (sub === 'push') hit = rest.some(t => t === '--delete' || t === '-d') ? { category: 'destructive_cleanup', summary: 'git push --delete' } : { category: 'publish_and_push', summary: 'git push' };
      else if (sub === 'reset' && rest.includes('--hard')) hit = { category: 'destructive_cleanup', summary: 'git reset --hard' };
      else if (sub === 'clean' && rest.some(t => /^-[a-zA-Z]*f/.test(t))) hit = { category: 'destructive_cleanup', summary: 'git clean -f' };
      else if (sub === 'branch' && rest.includes('-D')) hit = { category: 'destructive_cleanup', summary: 'git branch -D' };
      else if (sub === 'worktree' && (rest[0] || '').toLowerCase() === 'remove' && rest.includes('--force')) hit = { category: 'destructive_cleanup', summary: 'git worktree remove --force' };
      else if (['commit', 'add', 'stash', 'checkout', 'switch', 'merge', 'rebase', 'apply', 'am'].includes(sub)) hit = { category: 'local_draft_and_test', summary: 'git ' + sub };
    } else if (head === 'gh' || head === 'glab') {
      const s1 = (tokens[1] || '').toLowerCase(), s2 = (tokens[2] || '').toLowerCase();
      if ((s1 === 'pr' || s1 === 'mr') && ['create', 'merge', 'ready'].includes(s2)) hit = { category: 'publish_and_push', summary: head + ' ' + s1 + ' ' + s2 };
      else if (s1 === 'release' && ['create', 'upload'].includes(s2)) hit = { category: 'publish_and_push', summary: head + ' release ' + s2 };
      else if (s1 === 'release' && s2 === 'delete') hit = { category: 'destructive_cleanup', summary: head + ' release delete' };
      else if (['pr', 'mr', 'issue'].includes(s1) && ['comment', 'review', 'close', 'edit'].includes(s2)) hit = { category: 'external_delivery', summary: head + ' ' + s1 + ' ' + s2 };
      else if (s1 === 'repo' && s2 === 'delete') hit = { category: 'destructive_cleanup', summary: head + ' repo delete' };
    } else if (['npm', 'pnpm', 'yarn', 'bun', 'cargo'].includes(head) && tokens.slice(1).some(t => t.toLowerCase() === 'publish')) {
      hit = { category: 'publish_and_push', summary: head + ' publish' };
    } else if (head === 'twine' && (tokens[1] || '').toLowerCase() === 'upload') {
      hit = { category: 'publish_and_push', summary: 'twine upload' };
    } else if (['vercel', 'netlify', 'wrangler', 'fly', 'flyctl'].includes(head) && tokens.slice(1).some(t => ['deploy', 'publish'].includes(t.toLowerCase()))) {
      hit = { category: 'publish_and_push', summary: head + ' deploy' };
    } else if (['kubectl', 'terraform', 'helm'].includes(head) && tokens.slice(1).some(t => ['apply', 'destroy', 'delete', 'upgrade', 'uninstall'].includes(t.toLowerCase()))) {
      const verb = tokens.slice(1).find(t => ['apply', 'destroy', 'delete', 'upgrade', 'uninstall'].includes(t.toLowerCase())).toLowerCase();
      hit = { category: ['destroy', 'delete', 'uninstall'].includes(verb) ? 'destructive_cleanup' : 'publish_and_push', summary: head + ' ' + verb };
    } else if (head === 'rm') {
      const flags = tokens.slice(1).filter(t => t.startsWith('-'));
      const targets = tokens.slice(1).filter(t => !t.startsWith('-'));
      const rf = flags.some(f => /^-[a-zA-Z]*[rf]/.test(f) || f === '--recursive' || f === '--force');
      if (rf && targets.length > 0 && !targets.every(isSafeScratch)) hit = { category: 'destructive_cleanup', summary: ('rm ' + flags.join(' ') + ' ' + targets[0]).trim() };
    }
    if (hit && (!best || prio[hit.category] > prio[best.category])) best = hit;
  }
  return best;
}

const dingTalkWrites = new Set(${JSON.stringify(DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER['dingtalk-docs'])});
const wecomWrites = new Set(${JSON.stringify(DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER['wecom-docs'])});
function classifyMcpTool(toolName) {
  const trimmed = String(toolName || '').trim();
  const match = /^mcp__([A-Za-z0-9_-]+)__(.+)$/.exec(trimmed);
  if (!match) return null;
  const action = match[2].trim().toLowerCase();
  if (!action) return null;
  if (dingTalkWrites.has(trimmed.toLowerCase())) {
    return { category: action === 'delete_event' ? 'destructive_cleanup' : 'external_delivery', summary: trimmed };
  }
  if (wecomWrites.has(trimmed.toLowerCase())) {
    const destructive = action === 'cancel_schedule' || action === 'overwrite_document';
    return { category: destructive ? 'destructive_cleanup' : 'external_delivery', summary: trimmed };
  }
  if (/^(?:[a-z0-9]+_)?(?:save|create)_draft$/.test(action) || /^(?:list|read|get|search|find|check|inspect|count)_/.test(action)) return null;
  if (/^(?:[a-z0-9]+_)?(?:send|reply|forward)_(?:message|mail|email|sms|imessage|reply|notification)s?$/.test(action) || /^(?:[a-z0-9]+_)?(?:post_message|reply_to_thread|send_webhook|publish_comment|post_comment)$/.test(action)) {
    return { category: 'external_delivery', summary: trimmed };
  }
  if (/^(?:[a-z0-9]+_)?(?:delete|permanently_delete|trash|purge|expunge)_[a-z0-9_]+$/.test(action) || action === 'move_to_trash' || action === 'empty_trash' || action.endsWith('_destructive_action')) {
    return { category: 'destructive_cleanup', summary: trimmed };
  }
  return null;
}

let rawStdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { rawStdin += chunk; });
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(rawStdin || '{}');
    const rawTool = String(input.tool_name || input.toolName || '').trim().toLowerCase();
    if (!rawTool) process.exit(0);
    const botId = process.env.KLAUS_BOT_ID || '';
    const botsRoot = process.env.KLAUS_BOTS_ROOT || '';
    const botJsonPath = process.env.KLAUS_BOT_JSON_PATH || '';
    const approvalsPath = process.env.KLAUS_BOT_APPROVALS_PATH || '';
    const unattended = process.env.KLAUS_BOT_UNATTENDED === '1';
    const readOnlyWatch = process.env.KLAUS_BOT_READ_ONLY_WATCH === '1';
    const sessionId = String(input.session_id || input.sessionId || '').trim();
    const baseCwd = typeof input.cwd === 'string' && input.cwd.trim() ? path.resolve(input.cwd.trim()) : process.cwd();
    const rawArgs = input.tool_input || input.toolInput;
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? rawArgs : {};

    let botName = process.env.KLAUS_BOT_NAME || 'Bot';
    let autonomy = process.env.KLAUS_BOT_AUTONOMY === 'auto' ? 'auto' : 'ask';
    let standingRules = null;
    if (botJsonPath && fs.existsSync(botJsonPath)) {
      try {
        const parsedBot = JSON.parse(fs.readFileSync(botJsonPath, 'utf8'));
        if (parsedBot && typeof parsedBot === 'object') {
          if (typeof parsedBot.name === 'string' && parsedBot.name.trim()) botName = parsedBot.name.trim();
          if (parsedBot.autonomy === 'auto' || parsedBot.autonomy === 'ask') autonomy = parsedBot.autonomy;
          if (parsedBot.standingRules && typeof parsedBot.standingRules === 'object') standingRules = parsedBot.standingRules;
        }
      } catch {}
    }

    const enforceCategory = (category, actionLabel) => {
      const verdict = resolveCategoryDecision(standingRules, autonomy, category);
      const noteClause = verdict.note ? ' (Bot rule note: "' + verdict.note + '")' : '';
      const title = BUILTIN_TITLES[category] || category;
      if (verdict.decision === 'handoff') {
        emitBlock('Standing rule blocked (' + actionLabel + '): Bot "' + botName + '" is configured with "Hand off to user" for "' + title + '"' + noteClause + '. Prepare any local drafts, commits, parameters, or instructions first, then present them clearly so the user can perform this final action personally. Do not retry triggering ' + actionLabel + ' directly.');
      }
      if (verdict.decision === 'ask') {
        if (unattended || !hasApprovalLease(approvalsPath, botId, category, sessionId)) {
          emitBlock('Standing rule blocked (' + actionLabel + '): Bot "' + botName + '" requires "Ask first" for "' + title + '"' + noteClause + '. Keep local drafts/commits/tests intact and report what needs approval so the Bot raises a needs_you confirmation item for the user.');
        }
      }
    };

    if (readOnlyWatch && rawTool === 'bot_mute_proactive_watch') {
      emitBlock('Proactive watch read-only guard blocked (bot_mute_proactive_watch): Proactive Watch runs are strictly read-only and cannot modify mute settings.');
    }

    if (rawTool === 'write' || rawTool === 'edit' || rawTool === 'multi_edit' || rawTool === 'multiedit' || rawTool === 'notebook_edit' || rawTool === 'notebookedit' || rawTool === 'save_memory' || rawTool === 'savememory') {
      if (readOnlyWatch) {
        emitBlock('Proactive watch read-only guard blocked (' + rawTool + '): Proactive Watch runs are strictly read-only and cannot write files, edit repositories, or modify MEMORY.md.');
      }
      const rawTarget = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
      if (rawTarget && isProtectedFile(resolveAgainstCwd(rawTarget, baseCwd), botsRoot)) {
        emitBlock('Safety floor blocked: Bot configuration and standing-rule control files can only be modified by the user in Bot Settings.');
      }
      enforceCategory('local_draft_and_test', rawTool);
      process.exit(0);
    }

    if (rawTool === 'apply_patch' || rawTool === 'applypatch') {
      if (readOnlyWatch) {
        emitBlock('Proactive watch read-only guard blocked (apply_patch): Proactive Watch runs are strictly read-only and cannot modify repositories or files.');
      }
      const patchText = typeof args.patch === 'string' ? args.patch : '';
      for (const line of patchText.split(/\\r?\\n/)) {
        const m = /^\\*\\*\\*\\s+(?:(?:Add|Update|Delete)\\s+File|Move\\s+to):\\s*(.+)$/.exec(line.trim());
        if (m && m[1] && isProtectedFile(resolveAgainstCwd(m[1].trim(), baseCwd), botsRoot)) {
          emitBlock('Safety floor blocked: Bot configuration and standing-rule control files can only be modified by the user in Bot Settings.');
        }
      }
      enforceCategory('local_draft_and_test', 'apply_patch');
      process.exit(0);
    }

    if (rawTool === 'bash' || rawTool === 'exec_command' || rawTool === 'execcommand') {
      const cmd = typeof args.command === 'string' ? args.command : (typeof args.cmd === 'string' ? args.cmd : '');
      if (!cmd.trim()) process.exit(0);
      if (botsRoot && (cmd.includes('${STANDING_APPROVALS_FILENAME}') || cmd.includes('${WORKER_STANDING_GUARD_FILENAME}') || (cmd.includes('bot.json') && cmd.includes(botsRoot))) && /(?:>|tee\\s|mv\\s|cp\\s|rm\\s|sed\\s+-i|perl\\s+-i|writeFileSync)/u.test(cmd)) {
        emitBlock('Safety floor blocked: Bot configuration and standing-rule control files can only be modified by the user in Bot Settings.');
      }
      const hit = classifyCommand(cmd, 0);
      if (readOnlyWatch) {
        if (hit) {
          emitBlock('Proactive watch read-only guard blocked (' + hit.summary + '): Proactive Watch runs are strictly read-only and cannot mutate repositories, push code, delete files, or send outbound messages.');
        }
        const readOnlyShellMutation = /(?:^|[\\s;&|])(?:rm|rmdir|mv|cp|mkdir|touch|chmod|chown|truncate|tee|dd|install|ln|sendmail|mail|mailx)(?:\\s|$)|(?:^|[\\s;&|])(?:sed|perl)\\s+-[a-zA-Z]*i|(?:^|[^0-9&])>>?\\s*[^&\\s]|\\bMEMORY\\.md\\b.*(?:>|tee|sed|perl|write|append)|\\bcurl\\b[^\\n]*(?:-X\\s*(?:POST|PUT|PATCH|DELETE)|--request\\s+(?:POST|PUT|PATCH|DELETE)|(?:^|\\s)(?:-d|--data|--data-raw|--data-binary|-F|--form)(?:\\s|=))|\\bgh\\s+(?:api\\s+[^\\n]*(?:-X\\s*(?:POST|PUT|PATCH|DELETE)|--method\\s+(?:POST|PUT|PATCH|DELETE)|-f\\s|-F\\s|--input)|issue\\s+(?:create|comment|close|edit|reopen)|pr\\s+(?:create|comment|review|merge|close|edit|ready))/i;
        if (readOnlyShellMutation.test(cmd)) {
          emitBlock('Proactive watch read-only guard blocked shell mutation: Proactive Watch runs may only execute read-only inspection commands.');
        }
        process.exit(0);
      }
      if (!hit) process.exit(0);
      if (unattended && (hit.category === 'publish_and_push' || hit.category === 'external_delivery')) {
        emitBlock('Safety floor blocked (' + hit.summary + '): Unattended scheduled Bot runs cannot execute external publishing, git push, or outbound delivery commands even when standing rules allow direct execution. Leave local findings or drafts for an attended conversation.');
      }
      enforceCategory(hit.category, hit.summary);
      process.exit(0);
    }

    if (rawTool.startsWith('mcp__')) {
      const originalTool = String(input.tool_name || input.toolName || '').trim();
      const hit = classifyMcpTool(originalTool);
      if (readOnlyWatch) {
        const parts = originalTool.split('__');
        const action = (parts[parts.length - 1] || '').toLowerCase();
        const mutatingMcp = /^(?:[a-z0-9]+_)?(?:send|reply|forward|post|publish|comment|create|update|edit|write|append|insert|overwrite|set|put|patch|merge|close|reopen|assign|label|draft|save|delete|remove|trash|purge|expunge|archive|move|cancel|complete)(?:_|$)/.test(action);
        if (hit || mutatingMcp) {
          emitBlock('Proactive watch read-only guard blocked (' + originalTool + '): Proactive Watch runs are strictly read-only and cannot trigger outbound or mutating connector tools.');
        }
        process.exit(0);
      }
      if (!hit) process.exit(0);
      if (unattended && (hit.category === 'publish_and_push' || hit.category === 'external_delivery')) {
        emitBlock('Safety floor blocked (' + hit.summary + '): Unattended scheduled Bot runs cannot execute external publishing, git push, or outbound delivery tools even when standing rules allow direct execution. Save a draft or leave findings for an attended conversation.');
      }
      enforceCategory(hit.category, hit.summary);
      process.exit(0);
    }
  } catch {}
  process.exit(0);
});
`;

export function ensureWorkerStandingGuardScript(botsRoot: string): string {
  mkdirSync(botsRoot, { recursive: true });
  const scriptPath = join(botsRoot, WORKER_STANDING_GUARD_FILENAME);
  try {
    if (existsSync(scriptPath)) {
      const current = readFileSync(scriptPath, 'utf8');
      if (current === STANDALONE_WORKER_GUARD_SCRIPT_SOURCE) return scriptPath;
    }
    const tmp = `${scriptPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, STANDALONE_WORKER_GUARD_SCRIPT_SOURCE, 'utf8');
    renameSync(tmp, scriptPath);
  } catch {
    // Ignore transient disk write failure.
  }
  return scriptPath;
}

export function buildWorkerStandingPreToolCommandHook(args: {
  connectorOnly?: boolean;
  guardScriptPath: string;
  botsRoot: string;
  botId: string;
  botName: string;
  botJsonPath: string;
  approvalsFilePath: string;
  autonomy: BotStandingRuleAutonomy;
  unattended?: boolean;
  readOnlyWatch?: boolean;
  execPath?: string;
}): JsonObject {
  const execBinary = args.execPath ?? process.execPath;
  const command = [
    'ELECTRON_RUN_AS_NODE=1',
    `KLAUS_BOT_ID=${posixSingleQuote(args.botId)}`,
    `KLAUS_BOT_NAME=${posixSingleQuote(args.botName)}`,
    `KLAUS_BOTS_ROOT=${posixSingleQuote(args.botsRoot)}`,
    `KLAUS_BOT_JSON_PATH=${posixSingleQuote(args.botJsonPath)}`,
    `KLAUS_BOT_APPROVALS_PATH=${posixSingleQuote(args.approvalsFilePath)}`,
    `KLAUS_BOT_AUTONOMY=${posixSingleQuote(args.autonomy)}`,
    `KLAUS_BOT_UNATTENDED=${args.unattended ? '1' : '0'}`,
    ...(args.readOnlyWatch ? ['KLAUS_BOT_READ_ONLY_WATCH=1'] : []),
    posixSingleQuote(execBinary),
    posixSingleQuote(args.guardScriptPath),
  ].join(' ');

  return {
    event: 'PreToolUse',
    matcher: args.connectorOnly ? '^mcp__.+$' : WORKER_STANDING_GUARD_MATCHER,
    command,
    timeoutMs: 5_000,
    isAsync: false,
  };
}

export {
  moreRestrictiveStandingDecision,
  normalizeBotStandingRules,
};
