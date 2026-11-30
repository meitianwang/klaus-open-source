import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

import type { JsonObject } from './service-types';

export const BOT_COORDINATOR_GUARD_MATCHER = [
  'read', 'write', 'edit', 'multi_edit', 'apply_patch', 'glob', 'grep', 'ls', 'file_search', 'bash', 'notebook_edit',
  'Read', 'Write', 'Edit', 'MultiEdit', 'ApplyPatch', 'Glob', 'Grep', 'LS', 'FileSearch', 'Bash', 'NotebookEdit',
].join('|');

const GUARD_SCRIPT_FILENAME = '.coordinator-guard.cjs';
const GUARD_SCRIPT_VERSION = 'v2';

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

function isSystemExecutablePrefix(canonicalTarget: string, home: string): boolean {
  const systemPrefixes = [
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/opt/homebrew',
    '/usr/local',
    '/System',
    '/Library',
    '/etc',
    '/dev',
    join(home, '.nvm'),
    join(home, '.cargo'),
    join(home, '.rustup'),
    join(home, '.bun'),
    join(home, '.local'),
    join(home, '.pyenv'),
  ];
  return systemPrefixes.some(prefix => isWithinRoot(canonicalTarget, canonicalizePath(prefix)));
}

function buildBlockReason(botDir: string, offendingTarget: string): string {
  return (
    `Coordinator boundary: This Bot coordinator conversation only accesses its own Bot folder (${botDir}). `
    + `Do not inspect or modify external project paths ("${offendingTarget}") inline — call list_projects and create_thread `
    + `(or send_message_to_thread for an active Worker) so repository work runs in a dedicated Worker conversation.`
  );
}

export function evaluateCoordinatorToolGuard(
  input: CoordinatorGuardInput,
  policy: CoordinatorGuardPolicy,
): CoordinatorGuardOutcome {
  const rawToolSource = typeof input.toolName === 'string' && input.toolName
    ? input.toolName
    : (typeof input.tool_name === 'string' ? input.tool_name : '');
  const rawTool = rawToolSource.trim().toLowerCase();
  if (!rawTool) return { decision: 'allow' };

  const home = homedir();
  const baseCwd = typeof input.cwd === 'string' && input.cwd.trim()
    ? resolve(input.cwd.trim())
    : resolve(policy.botDir);
  const scratchRoot = join(tmpdir(), 'klaus-bot-scratch');
  const writableRoots = [
    policy.botDir,
    ...policy.writableRoots,
    scratchRoot,
  ].filter(Boolean);
  const readOnlyRoots = [
    ...writableRoots,
    ...policy.readOnlyRoots,
  ].filter(Boolean);

  const rawArgs = input.toolInput ?? input.tool_input;
  const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs))
    ? rawArgs
    : {};

  const readOnlyTools = new Set(['read', 'glob', 'grep', 'ls', 'file_search', 'filesearch']);
  const singlePathWriteTools = new Set(['write', 'edit', 'multi_edit', 'multiedit', 'notebook_edit', 'notebookedit']);

  if (readOnlyTools.has(rawTool)) {
    const rawTarget = typeof args.path === 'string' && args.path.trim()
      ? args.path.trim()
      : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
    const target = rawTarget ? resolveAgainstCwd(rawTarget, baseCwd, home) : baseCwd;
    if (!isWithinAnyRoot(target, readOnlyRoots)) {
      return { decision: 'block', reason: buildBlockReason(policy.botDir, rawTarget || target) };
    }
    return { decision: 'allow' };
  }

  if (singlePathWriteTools.has(rawTool)) {
    const rawTarget = typeof args.notebook_path === 'string' && args.notebook_path.trim()
      ? args.notebook_path.trim()
      : (typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : (typeof args.file_path === 'string' ? args.file_path.trim() : ''));
    if (!rawTarget) return { decision: 'allow' };
    const target = resolveAgainstCwd(rawTarget, baseCwd, home);
    if (!isWithinAnyRoot(target, writableRoots)) {
      return { decision: 'block', reason: buildBlockReason(policy.botDir, rawTarget) };
    }
    return { decision: 'allow' };
  }

  if (rawTool === 'apply_patch' || rawTool === 'applypatch') {
    const patchText = typeof args.patch === 'string' ? args.patch : '';
    const targets = extractApplyPatchPaths(patchText);
    for (const rawTarget of targets) {
      const resolved = resolveAgainstCwd(rawTarget, baseCwd, home);
      if (!isWithinAnyRoot(resolved, writableRoots)) {
        return { decision: 'block', reason: buildBlockReason(policy.botDir, rawTarget) };
      }
    }
    return { decision: 'allow' };
  }

  if (rawTool === 'bash') {
    if (typeof args.cwd === 'string' && args.cwd.trim()) {
      const explicitCwd = resolveAgainstCwd(args.cwd.trim(), baseCwd, home);
      if (!isWithinAnyRoot(explicitCwd, writableRoots)) {
        return { decision: 'block', reason: buildBlockReason(policy.botDir, args.cwd.trim()) };
      }
    }
    const command = typeof args.command === 'string' ? args.command : '';
    if (!command.trim()) return { decision: 'allow' };

    if (/(?:^|[;&|()\s])cd\s+\.\.(?:[\\/\s;&|)]|$)/.test(command)) {
      return { decision: 'block', reason: buildBlockReason(policy.botDir, '..') };
    }

    for (const projectRoot of policy.projectRoots ?? []) {
      const trimmedRoot = projectRoot.trim().replace(/[\\/]+$/, '');
      if (!trimmedRoot) continue;
      if (command.includes(trimmedRoot)) {
        return { decision: 'block', reason: buildBlockReason(policy.botDir, trimmedRoot) };
      }
      if (trimmedRoot.startsWith(home)) {
        const tildeForm = `~${trimmedRoot.slice(home.length)}`;
        if (tildeForm.length > 2 && command.includes(tildeForm)) {
          return { decision: 'block', reason: buildBlockReason(policy.botDir, tildeForm) };
        }
      }
    }

    const tokenRegex = /(?:^|[\s"'=:(])((?:~\/|\/|[A-Za-z]:[\\/])[^\s"';&|<>()`$]+)/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(command)) !== null) {
      const rawToken = match[1]?.replace(/[,:;]+$/, '') ?? '';
      if (!rawToken || rawToken === '/' || rawToken.startsWith('//')) continue;
      const resolvedToken = resolveAgainstCwd(rawToken, baseCwd, home);
      const canonicalToken = canonicalizePath(resolvedToken);
      if (isSystemExecutablePrefix(canonicalToken, home)) continue;
      if (isWithinAnyRoot(canonicalToken, readOnlyRoots)) continue;
      return { decision: 'block', reason: buildBlockReason(policy.botDir, rawToken) };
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

function isSystemExecutablePrefix(canonicalTarget, home) {
  const prefixes = [
    '/usr', '/bin', '/sbin', '/lib', '/opt/homebrew', '/usr/local', '/System', '/Library', '/etc', '/dev',
    path.join(home, '.nvm'), path.join(home, '.cargo'), path.join(home, '.rustup'),
    path.join(home, '.bun'), path.join(home, '.local'), path.join(home, '.pyenv'),
  ];
  return prefixes.some(p => isWithinRoot(canonicalTarget, canonicalizePath(p)));
}

function parseJsonArrayEnv(key) {
  try {
    const parsed = JSON.parse(process.env[key] || '[]');
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v) : [];
  } catch {
    return [];
  }
}

function block(botDir, offendingTarget) {
  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: 'Coordinator boundary: This Bot coordinator conversation only accesses its own Bot folder (' + botDir + '). Do not inspect or modify external project paths ("' + offendingTarget + '") inline — call list_projects and create_thread (or send_message_to_thread for an active Worker) so repository work runs in a dedicated Worker conversation.',
  }));
  process.exit(0);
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
    const rawTool = rawToolSource.trim().toLowerCase();
    if (!rawTool) process.exit(0);
    const botDir = process.env.KLAUS_BOT_DIR || input.cwd || process.cwd();
    const home = os.homedir();
    const baseCwd = typeof input.cwd === 'string' && input.cwd.trim() ? path.resolve(input.cwd.trim()) : path.resolve(botDir);
    const scratchRoot = path.join(os.tmpdir(), 'klaus-bot-scratch');
    const writableRoots = [botDir, ...parseJsonArrayEnv('KLAUS_BOT_WRITABLE_ROOTS'), scratchRoot].filter(Boolean);
    const readOnlyRoots = [...writableRoots, ...parseJsonArrayEnv('KLAUS_BOT_READONLY_ROOTS')].filter(Boolean);
    const projectRoots = parseJsonArrayEnv('KLAUS_BOT_PROJECT_ROOTS');
    const rawArgs = input.tool_input || input.toolInput;
    const args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? rawArgs : {};

    const readOnlyTools = new Set(['read', 'glob', 'grep', 'ls', 'file_search', 'filesearch']);
    const writeTools = new Set(['write', 'edit', 'multi_edit', 'multiedit', 'notebook_edit', 'notebookedit']);

    if (readOnlyTools.has(rawTool)) {
      const rawTarget = typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : (typeof args.file_path === 'string' && args.file_path.trim() ? args.file_path.trim() : '');
      const target = rawTarget ? resolveAgainstCwd(rawTarget, baseCwd, home) : baseCwd;
      if (!isWithinAnyRoot(target, readOnlyRoots)) block(botDir, rawTarget || target);
      process.exit(0);
    }

    if (writeTools.has(rawTool)) {
      const rawTarget = typeof args.notebook_path === 'string' && args.notebook_path.trim()
        ? args.notebook_path.trim()
        : (typeof args.path === 'string' && args.path.trim() ? args.path.trim() : (typeof args.file_path === 'string' ? args.file_path.trim() : ''));
      if (rawTarget) {
        const target = resolveAgainstCwd(rawTarget, baseCwd, home);
        if (!isWithinAnyRoot(target, writableRoots)) block(botDir, rawTarget);
      }
      process.exit(0);
    }

    if (rawTool === 'apply_patch' || rawTool === 'applypatch') {
      const patchText = typeof args.patch === 'string' ? args.patch : '';
      for (const line of patchText.split(/\\r?\\n/)) {
        const m = /^\\*\\*\\*\\s+(?:(?:Add|Update|Delete)\\s+File|Move\\s+to):\\s*(.+)$/.exec(line.trim());
        if (m && m[1]) {
          const resolved = resolveAgainstCwd(m[1].trim(), baseCwd, home);
          if (!isWithinAnyRoot(resolved, writableRoots)) block(botDir, m[1].trim());
        }
      }
      process.exit(0);
    }

    if (rawTool === 'bash') {
      if (typeof args.cwd === 'string' && args.cwd.trim()) {
        const explicitCwd = resolveAgainstCwd(args.cwd.trim(), baseCwd, home);
        if (!isWithinAnyRoot(explicitCwd, writableRoots)) block(botDir, args.cwd.trim());
      }
      const command = typeof args.command === 'string' ? args.command : '';
      if (/(?:^|[;&|()\\s])cd\\s+\\.\\.(?:[\\\\/\\s;&|)]|$)/.test(command)) block(botDir, '..');
      for (const root of projectRoots) {
        const trimmed = root.trim().replace(/[\\\\/]+$/, '');
        if (!trimmed) continue;
        if (command.includes(trimmed)) block(botDir, trimmed);
        if (trimmed.startsWith(home)) {
          const tilde = '~' + trimmed.slice(home.length);
          if (tilde.length > 2 && command.includes(tilde)) block(botDir, tilde);
        }
      }
      const tokenRegex = /(?:^|[\\s"'=:(])((?:~\\/|\\/|[A-Za-z]:[\\\\/])[^\\s"';&|<>()\`$]+)/g;
      let match;
      while ((match = tokenRegex.exec(command)) !== null) {
        const rawToken = (match[1] || '').replace(/[,:;]+$/, '');
        if (!rawToken || rawToken === '/' || rawToken.startsWith('//')) continue;
        const canonicalToken = canonicalizePath(resolveAgainstCwd(rawToken, baseCwd, home));
        if (isSystemExecutablePrefix(canonicalToken, home)) continue;
        if (isWithinAnyRoot(canonicalToken, readOnlyRoots)) continue;
        block(botDir, rawToken);
      }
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
