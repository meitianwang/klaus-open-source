import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

import type { JsonObject } from './service-types';

export const BOT_COORDINATOR_GUARD_MATCHER = [
  // Scoped filesystem inspection & Bot-folder editing tools
  'read', 'write', 'edit', 'multi_edit', 'apply_patch', 'glob', 'grep', 'ls', 'file_search',
  'Read', 'Write', 'Edit', 'MultiEdit', 'ApplyPatch', 'Glob', 'Grep', 'LS', 'FileSearch',
  // Unconditionally blocked shell & interactive terminal tools
  'bash', 'Bash', 'exec_command', 'ExecCommand', 'write_stdin', 'WriteStdin',
  // Unconditionally blocked in-process sub-agent, workflow, orchestration, swarm & REPL tools
  'task', 'Task', 'spawn_agent', 'SpawnAgent', 'workflow', 'Workflow',
  'orchestrate_execution', 'OrchestrateExecution', 'REPL', 'repl',
  'TeamCreate', 'team_create', 'TeamDelete', 'team_delete',
  'WaitForTeammates', 'wait_for_teammates', 'SendMessage', 'send_message',
  'ListPeers', 'list_peers', 'TaskOutput', 'task_output', 'TaskStop', 'task_stop',
  // Unconditionally blocked blocking-wait, worktree-switching & notebook mutation tools
  'sleep', 'Sleep', 'Yield', 'yield',
  'EnterWorktree', 'enter_worktree', 'ExitWorktree', 'exit_worktree',
  'notebook_edit', 'NotebookEdit',
].join('|');

const GUARD_SCRIPT_FILENAME = '.coordinator-guard.cjs';
const GUARD_SCRIPT_VERSION = 'v4';
const PROTECTED_BOT_CONFIG_FILES = new Set([
  'bot.json',
  '.coordinator-guard.cjs',
  '.worker-standing-rules-guard.cjs',
  '.standing-approvals.json',
]);

export interface CoordinatorGuardPolicy {
  botDir: string;
  writableRoots: readonly string[];
  readOnlyRoots: readonly string[];
  projectRoots?: readonly string[];
}

export interface CoordinatorGuardInput {
  cwd?: string;
  sessionId?: string;
  toolName?: string;
  tool_name?: string;
  toolInput?: Record<string, unknown> | null;
  tool_input?: Record<string, unknown> | null;
}

export type CoordinatorGuardOutcome =
  | { decision: 'allow' }
  | { decision: 'block'; reason: string };

const SHELL_EXECUTION_TOOLS = new Set([
  'bash',
  'exec_command',
  'execcommand',
  'write_stdin',
  'writestdin',
]);

const IN_PROCESS_DELEGATION_TOOLS = new Set([
  'task',
  'spawn_agent',
  'spawnagent',
  'workflow',
  'orchestrate_execution',
  'orchestrateexecution',
  'repl',
  'teamcreate',
  'team_create',
  'teamdelete',
  'team_delete',
  'waitforteammates',
  'wait_for_teammates',
  'sendmessage',
  'send_message',
  'listpeers',
  'list_peers',
  'taskoutput',
  'task_output',
  'taskstop',
  'task_stop',
]);

const BLOCKING_OR_REPO_MUTATION_TOOLS = new Set([
  'sleep',
  'yield',
  'enterworktree',
  'enter_worktree',
  'exitworktree',
  'exit_worktree',
  'notebook_edit',
  'notebookedit',
]);

const READ_ONLY_FS_TOOLS = new Set([
  'read',
  'glob',
  'grep',
  'ls',
  'file_search',
  'filesearch',
]);

const SINGLE_PATH_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'multi_edit',
  'multiedit',
]);

function canonicalizePath(targetPath: string): string {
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

function isWithinRoot(candidateCanonical: string, rootCanonical: string): boolean {
  if (candidateCanonical === rootCanonical) return true;
  const prefix = rootCanonical.endsWith(sep) ? rootCanonical : `${rootCanonical}${sep}`;
  return candidateCanonical.startsWith(prefix);
}

function isWithinAnyRoot(candidatePath: string, roots: readonly string[]): boolean {
  const canonicalCandidate = canonicalizePath(candidatePath);
  for (const root of roots) {
    if (!root) continue;
    const canonicalRoot = canonicalizePath(root);
    if (isWithinRoot(canonicalCandidate, canonicalRoot)) return true;
  }
  return false;
}

function expandLeadingTilde(rawPath: string, home: string): string {
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

function resolveAgainstCwd(rawPath: string, baseCwd: string, home: string): string {
  const expanded = expandLeadingTilde(rawPath.trim(), home);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);
}

function extractApplyPatchPaths(patchText: string): string[] {
  const out: string[] = [];
  const lines = patchText.split(/\r?\n/);
  for (const line of lines) {
    const fileMatch = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$/.exec(line.trim());
    if (fileMatch?.[1]) {
      out.push(fileMatch[1].trim());
      continue;
    }
    const moveMatch = /^\*\*\*\s+Move\s+to:\s*(.+)$/.exec(line.trim());
    if (moveMatch?.[1]) {
      out.push(moveMatch[1].trim());
    }
  }
  return out;
}

function buildPathBlockReason(botDir: string, offendingTarget: string): string {
  return (
    `Coordinator boundary: This Bot coordinator conversation only accesses its own Bot folder (${botDir}). `
    + `Do not inspect or modify external project paths ("${offendingTarget}") inline — call list_projects and create_thread `
    + `(or send_message_to_thread for an active Worker) so repository work runs in a dedicated Worker conversation.`
  );
}

function buildShellBlockReason(botDir: string, toolLabel: string): string {
  return (
    `Coordinator boundary: Shell execution ("${toolLabel}") is disabled in this Bot coordinator conversation so it stays fast and responsive. `
    + `Use read/edit/write for your own Bot files (${botDir}), or call list_projects and create_thread `
    + `(or send_message_to_thread for an active Worker) to run commands, builds, git operations, or tests in a dedicated Worker conversation.`
  );
}

function buildInProcessDelegationBlockReason(toolLabel: string): string {
  return (
    `Coordinator boundary: In-process sub-agents, workflows, and REPL loops ("${toolLabel}") are disabled in this Bot coordinator conversation. `
    + `Dispatch repository exploration, research, or implementation asynchronously via create_thread `
    + `(using environment: { type: "worktree" } for Git code changes or "local" for read-only questions), `
    + `or forward follow-ups to an active Worker via send_message_to_thread, then end your turn immediately.`
  );
}

function buildBlockingOrMutationBlockReason(toolLabel: string): string {
  return (
    `Coordinator boundary: "${toolLabel}" is disabled in this Bot coordinator conversation. `
    + `Never block waiting in the coordinator or mutate worktrees/notebooks inline — dispatch work via create_thread `
    + `(with environment: { type: "worktree" } when repository isolation is needed) and end your turn immediately.`
  );
}

export function evaluateCoordinatorToolGuard(
  input: CoordinatorGuardInput,
  policy: CoordinatorGuardPolicy,
): CoordinatorGuardOutcome {
  const rawToolSource = typeof input.toolName === 'string' && input.toolName
    ? input.toolName
    : (typeof input.tool_name === 'string' ? input.tool_name : '');
  const trimmedTool = rawToolSource.trim();
  const rawTool = trimmedTool.toLowerCase();
  if (!rawTool) return { decision: 'allow' };

  if (SHELL_EXECUTION_TOOLS.has(rawTool)) {
    return { decision: 'block', reason: buildShellBlockReason(policy.botDir, trimmedTool) };
  }

  if (IN_PROCESS_DELEGATION_TOOLS.has(rawTool)) {
    return { decision: 'block', reason: buildInProcessDelegationBlockReason(trimmedTool) };
  }

  if (BLOCKING_OR_REPO_MUTATION_TOOLS.has(rawTool)) {
    return { decision: 'block', reason: buildBlockingOrMutationBlockReason(trimmedTool) };
  }

  const home = homedir();
  const baseCwd = typeof input.cwd === 'string' && input.cwd.trim()
    ? resolve(input.cwd.trim())
    : resolve(policy.botDir);

  const scratchRoot = join(tmpdir(), 'klaus-bot-scratch');
  const writableRoots = [policy.botDir, ...policy.writableRoots, scratchRoot].filter(Boolean);
  const readOnlyRoots = [...writableRoots, ...policy.readOnlyRoots].filter(Boolean);

  const rawArgs = input.toolInput ?? input.tool_input;
  const args: Record<string, unknown> = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? rawArgs
    : {};

  if (READ_ONLY_FS_TOOLS.has(rawTool)) {
    const rawTarget = typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
    const target = rawTarget ? resolveAgainstCwd(rawTarget, baseCwd, home) : baseCwd;
    if (!isWithinAnyRoot(target, readOnlyRoots)) {
      return { decision: 'block', reason: buildPathBlockReason(policy.botDir, rawTarget || target) };
    }
    return { decision: 'allow' };
  }

  if (SINGLE_PATH_WRITE_TOOLS.has(rawTool)) {
    const rawTarget = typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
    const target = rawTarget ? resolveAgainstCwd(rawTarget, baseCwd, home) : baseCwd;
    if (!isWithinAnyRoot(target, writableRoots)) {
      return { decision: 'block', reason: buildPathBlockReason(policy.botDir, rawTarget || target) };
    }
    const targetCanonical = canonicalizePath(target);
    const targetBase = targetCanonical.split(/[\\/]/).pop() ?? '';
    if (PROTECTED_BOT_CONFIG_FILES.has(targetBase)) {
      return {
        decision: 'block',
        reason: 'Coordinator boundary: Bot configuration and standing-rule control files (bot.json) can only be edited by the user in Bot Settings.',
      };
    }
    return { decision: 'allow' };
  }

  if (rawTool === 'apply_patch' || rawTool === 'applypatch') {
    const patchText = typeof args.patch === 'string' ? args.patch : '';
    if (!patchText.trim()) return { decision: 'allow' };
    const targets = extractApplyPatchPaths(patchText);
    if (targets.length === 0) {
      return { decision: 'block', reason: buildPathBlockReason(policy.botDir, 'unrecognized patch header') };
    }
    for (const rawTarget of targets) {
      const resolved = resolveAgainstCwd(rawTarget, baseCwd, home);
      if (!isWithinAnyRoot(resolved, writableRoots)) {
        return { decision: 'block', reason: buildPathBlockReason(policy.botDir, rawTarget) };
      }
      const targetCanonical = canonicalizePath(resolved);
      const targetBase = targetCanonical.split(/[\\/]/).pop() ?? '';
      if (PROTECTED_BOT_CONFIG_FILES.has(targetBase)) {
        return {
          decision: 'block',
          reason: 'Coordinator boundary: Bot configuration and standing-rule control files (bot.json) can only be edited by the user in Bot Settings.',
        };
      }
    }
    return { decision: 'allow' };
  }

  return { decision: 'allow' };
}

function posixSingleQuote(value: string): string {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return `'${normalized.replace(/'/g, `'\\''`)}'`;
}

const STANDALONE_GUARD_SCRIPT_SOURCE = `// ${GUARD_SCRIPT_VERSION} — Auto-generated coordinator boundary hook.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SHELL_EXECUTION_TOOLS = new Set([
  'bash', 'exec_command', 'execcommand', 'write_stdin', 'writestdin',
]);

const IN_PROCESS_DELEGATION_TOOLS = new Set([
  'task', 'spawn_agent', 'spawnagent', 'workflow', 'orchestrate_execution', 'orchestrateexecution',
  'repl', 'teamcreate', 'team_create', 'teamdelete', 'team_delete',
  'waitforteammates', 'wait_for_teammates', 'sendmessage', 'send_message',
  'listpeers', 'list_peers', 'taskoutput', 'task_output', 'taskstop', 'task_stop',
]);

const BLOCKING_OR_REPO_MUTATION_TOOLS = new Set([
  'sleep', 'yield', 'enterworktree', 'enter_worktree', 'exitworktree', 'exit_worktree',
  'notebook_edit', 'notebookedit',
]);

const READ_ONLY_FS_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'file_search', 'filesearch']);
const SINGLE_PATH_WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'multiedit']);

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

function isWithinRoot(candidateCanonical, rootCanonical) {
  if (candidateCanonical === rootCanonical) return true;
  const prefix = rootCanonical.endsWith(path.sep) ? rootCanonical : rootCanonical + path.sep;
  return candidateCanonical.startsWith(prefix);
}

function isWithinAnyRoot(candidatePath, roots) {
  const canonicalCandidate = canonicalizePath(candidatePath);
  for (const root of roots) {
    if (!root) continue;
    if (isWithinRoot(canonicalCandidate, canonicalizePath(root))) return true;
  }
  return false;
}

function expandLeadingTilde(rawPath, home) {
  if (rawPath === '~') return home;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\\\')) return path.join(home, rawPath.slice(2));
  return rawPath;
}

function resolveAgainstCwd(rawPath, baseCwd, home) {
  const expanded = expandLeadingTilde(rawPath.trim(), home);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
}

function parseJsonArrayEnv(key) {
  try {
    const parsed = JSON.parse(process.env[key] || '[]');
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v) : [];
  } catch {
    return [];
  }
}

function emitBlock(reason) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
}

function blockPath(botDir, offendingTarget) {
  emitBlock(
    'Coordinator boundary: This Bot coordinator conversation only accesses its own Bot folder (' + botDir + '). '
    + 'Do not inspect or modify external project paths ("' + offendingTarget + '") inline — call list_projects and create_thread '
    + '(or send_message_to_thread for an active Worker) so repository work runs in a dedicated Worker conversation.'
  );
}

let rawStdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { rawStdin += chunk; });
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(rawStdin || '{}');
    const rawToolSource = typeof input.tool_name === 'string' && input.tool_name
      ? input.tool_name
      : (typeof input.toolName === 'string' ? input.toolName : '');
    const trimmedTool = rawToolSource.trim();
    const rawTool = trimmedTool.toLowerCase();
    if (!rawTool) process.exit(0);
    const botDir = process.env.KLAUS_BOT_DIR || input.cwd || process.cwd();

    if (SHELL_EXECUTION_TOOLS.has(rawTool)) {
      emitBlock(
        'Coordinator boundary: Shell execution ("' + trimmedTool + '") is disabled in this Bot coordinator conversation so it stays fast and responsive. '
        + 'Use read/edit/write for your own Bot files (' + botDir + '), or call list_projects and create_thread '
        + '(or send_message_to_thread for an active Worker) to run commands, builds, git operations, or tests in a dedicated Worker conversation.'
      );
    }

    if (IN_PROCESS_DELEGATION_TOOLS.has(rawTool)) {
      emitBlock(
        'Coordinator boundary: In-process sub-agents, workflows, and REPL loops ("' + trimmedTool + '") are disabled in this Bot coordinator conversation. '
        + 'Dispatch repository exploration, research, or implementation asynchronously via create_thread '
        + '(using environment: { type: "worktree" } for Git code changes or "local" for read-only questions), '
        + 'or forward follow-ups to an active Worker via send_message_to_thread, then end your turn immediately.'
      );
    }

    if (BLOCKING_OR_REPO_MUTATION_TOOLS.has(rawTool)) {
      emitBlock(
        'Coordinator boundary: "' + trimmedTool + '" is disabled in this Bot coordinator conversation. '
        + 'Never block waiting in the coordinator or mutate worktrees/notebooks inline — dispatch work via create_thread '
        + '(with environment: { type: "worktree" } when repository isolation is needed) and end your turn immediately.'
      );
    }

    const home = os.homedir();
    const baseCwd = typeof input.cwd === 'string' && input.cwd.trim() ? path.resolve(input.cwd.trim()) : path.resolve(botDir);
    const scratchRoot = path.join(os.tmpdir(), 'klaus-bot-scratch');
    const writableRoots = [botDir, ...parseJsonArrayEnv('KLAUS_BOT_WRITABLE_ROOTS'), scratchRoot].filter(Boolean);
    const readOnlyRoots = [...writableRoots, ...parseJsonArrayEnv('KLAUS_BOT_READONLY_ROOTS')].filter(Boolean);
    const rawArgs = input.tool_input || input.toolInput;
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? rawArgs : {};

    if (READ_ONLY_FS_TOOLS.has(rawTool)) {
      const rawTarget = typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
      const target = rawTarget ? resolveAgainstCwd(rawTarget, baseCwd, home) : baseCwd;
      if (!isWithinAnyRoot(target, readOnlyRoots)) blockPath(botDir, rawTarget || target);
      process.exit(0);
    }

    if (SINGLE_PATH_WRITE_TOOLS.has(rawTool)) {
      const rawTarget = typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
      const target = rawTarget ? resolveAgainstCwd(rawTarget, baseCwd, home) : baseCwd;
      if (!isWithinAnyRoot(target, writableRoots)) blockPath(botDir, rawTarget || target);
      const base = path.basename(canonicalizePath(target));
      if (base === 'bot.json' || base === '.coordinator-guard.cjs' || base === '.worker-standing-rules-guard.cjs' || base === '.standing-approvals.json') {
        emitBlock('Coordinator boundary: Bot configuration and standing-rule control files (bot.json) can only be edited by the user in Bot Settings.');
      }
      process.exit(0);
    }

    if (rawTool === 'apply_patch' || rawTool === 'applypatch') {
      const patchText = typeof args.patch === 'string' ? args.patch : '';
      if (!patchText.trim()) process.exit(0);
      const targets = [];
      for (const line of patchText.split(/\\r?\\n/)) {
        const m = /^\\*\\*\\*\\s+(?:(?:Add|Update|Delete)\\s+File|Move\\s+to):\\s*(.+)$/.exec(line.trim());
        if (m && m[1]) targets.push(m[1].trim());
      }
      if (targets.length === 0) blockPath(botDir, 'unrecognized patch header');
      for (const rawTarget of targets) {
        const resolved = resolveAgainstCwd(rawTarget, baseCwd, home);
        if (!isWithinAnyRoot(resolved, writableRoots)) blockPath(botDir, rawTarget);
        const base = path.basename(canonicalizePath(resolved));
        if (base === 'bot.json' || base === '.coordinator-guard.cjs' || base === '.worker-standing-rules-guard.cjs' || base === '.standing-approvals.json') {
          emitBlock('Coordinator boundary: Bot configuration and standing-rule control files (bot.json) can only be edited by the user in Bot Settings.');
        }
      }
      process.exit(0);
    }
  } catch {
    // Degrade gracefully on malformed stdin.
  }
  process.exit(0);
});
`;

export function ensureCoordinatorGuardScript(botsRoot: string): string {
  mkdirSync(botsRoot, { recursive: true });
  const scriptPath = join(botsRoot, GUARD_SCRIPT_FILENAME);
  try {
    if (existsSync(scriptPath)) {
      const current = readFileSync(scriptPath, 'utf8');
      if (current === STANDALONE_GUARD_SCRIPT_SOURCE) {
        return scriptPath;
      }
    }
    const tmp = `${scriptPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, STANDALONE_GUARD_SCRIPT_SOURCE, 'utf8');
    renameSync(tmp, scriptPath);
  } catch {
    // Ignore transient disk write failures.
  }
  return scriptPath;
}

export function buildCoordinatorPreToolCommandHook(args: {
  guardScriptPath: string;
  policy: CoordinatorGuardPolicy;
  execPath?: string;
}): JsonObject {
  const execBinary = args.execPath ?? process.execPath;
  const command = [
    'ELECTRON_RUN_AS_NODE=1',
    `KLAUS_BOT_DIR=${posixSingleQuote(args.policy.botDir)}`,
    `KLAUS_BOT_WRITABLE_ROOTS=${posixSingleQuote(JSON.stringify(args.policy.writableRoots))}`,
    `KLAUS_BOT_READONLY_ROOTS=${posixSingleQuote(JSON.stringify(args.policy.readOnlyRoots))}`,
    `KLAUS_BOT_PROJECT_ROOTS=${posixSingleQuote(JSON.stringify(args.policy.projectRoots ?? []))}`,
    posixSingleQuote(execBinary),
    posixSingleQuote(args.guardScriptPath),
  ].join(' ');

  return {
    event: 'PreToolUse',
    matcher: BOT_COORDINATOR_GUARD_MATCHER,
    command,
    timeoutMs: 5_000,
    isAsync: false,
  };
}
