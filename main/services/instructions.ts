import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  FALLBACK_INSTRUCTION_FILE,
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_FILE_CHARS,
  MAX_TOTAL_INSTRUCTION_CHARS,
  PRIMARY_INSTRUCTION_FILE,
  countInstructionChars,
  trimInstructionText,
  type InstructionEntrySummary,
  type InstructionErrorCode,
  type InstructionFallbackInfo,
  type InstructionGetReply,
  type InstructionSetReply,
  type InstructionSnapshot,
  type InstructionTier,
} from '../../contracts/instructions';
import { DirectoryMutations } from './extensions/directory-mutations';
import { managedPath, missing } from './extensions/file-store';
import { frontmatter } from './extensions/frontmatter';
import { registeredRoots } from './extensions/scopes';
import { errorMessage, type JsonObject } from './service-types';
import type { WorkspaceStore } from './workspaces';

export interface InstructionsServiceDeps {
  workspaces: WorkspaceStore;
  onChanged: (scope: 'global' | 'project', projectRoot?: string) => Promise<void>;
  diagnostic?: (path: string, error: unknown) => void;
}

class InstructionsError extends Error {
  constructor(readonly code: InstructionErrorCode, message: string, readonly current?: InstructionSnapshot) {
    super(message);
  }
}

interface RawFileRead {
  exists: boolean;
  content: string;
  revision: string | null;
  mtimeMs: number | null;
  bytes: number;
}

const LOCAL_NAMES = ['AGENTS.local.md', 'KLAUS.local.md'] as const;
const CANDIDATE_NAMES = [PRIMARY_INSTRUCTION_FILE, FALLBACK_INSTRUCTION_FILE] as const;

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function formatReadError(error: unknown): InstructionsError {
  if (error instanceof InstructionsError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  const msg = errorMessage(error);
  if (msg === 'path-escape') return new InstructionsError('PATH_ESCAPE', 'Instruction file path escapes its allowed directory.');
  if (msg === 'not-a-file') return new InstructionsError('NOT_A_FILE', 'Instruction target exists but is not a regular file.');
  if (msg === 'Extension file is too large') return new InstructionsError('TOO_LARGE', `Instruction file exceeds the ${MAX_INSTRUCTION_FILE_BYTES} byte limit.`);
  if (error instanceof TypeError && /encoded|utf-?8|decoding/i.test(msg)) {
    return new InstructionsError('INVALID_UTF8', 'Instruction file is not valid UTF-8 text.');
  }
  if (code === 'EEXIST') return new InstructionsError('CONFLICT', 'Instruction file was created externally before saving.');
  return new InstructionsError('IO_ERROR', msg);
}

async function readBoundedUtf8(filePath: string, limit = MAX_INSTRUCTION_FILE_BYTES): Promise<RawFileRead> {
  let handle;
  try {
    handle = await open(filePath, 'r');
  } catch (error) {
    if (missing(error)) {
      return { exists: false, content: '', revision: null, mtimeMs: null, bytes: 0 };
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new InstructionsError('NOT_A_FILE', 'Instruction target exists but is not a regular file.');
    if (info.size > limit) throw new InstructionsError('TOO_LARGE', `Instruction file exceeds the ${limit} byte limit.`);
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new InstructionsError('TOO_LARGE', `Instruction file exceeds the ${limit} byte limit.`);
    const slice = buffer.subarray(0, length);
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(slice);
    } catch {
      throw new InstructionsError('INVALID_UTF8', 'Instruction file is not valid UTF-8 text.');
    }
    return {
      exists: true,
      content,
      revision: sha256Hex(slice),
      mtimeMs: info.mtimeMs,
      bytes: slice.byteLength,
    };
  } finally {
    await handle.close();
  }
}

async function readOptionalSummary(
  root: string,
  relativePath: string,
  tier: InstructionTier,
  kind: InstructionEntrySummary['kind'],
  label: string,
  skipConditionalRules = false,
): Promise<InstructionEntrySummary | null> {
  let filePath: string;
  try {
    filePath = await managedPath(root, relativePath, false);
  } catch {
    return null;
  }
  let read: RawFileRead;
  try {
    read = await readBoundedUtf8(filePath);
  } catch {
    return null;
  }
  if (!read.exists) return null;
  let effectiveText = read.content;
  if (skipConditionalRules) {
    const parsed = frontmatter(read.content);
    const paths = parsed.data.paths;
    if (typeof paths === 'string' && paths.trim()) return null;
    if (Array.isArray(paths) && paths.length > 0) return null;
    effectiveText = parsed.body;
  }
  const trimmed = trimInstructionText(effectiveText);
  if (!trimmed) return null;
  const chars = countInstructionChars(trimmed);
  return {
    tier,
    kind,
    label,
    path: filePath,
    chars,
    bytes: read.bytes,
    keptChars: Math.min(chars, MAX_INSTRUCTION_FILE_CHARS),
  };
}

async function readFirstCandidateSummary(
  root: string,
  relativeDir: string,
  names: readonly string[],
  tier: InstructionTier,
  kind: InstructionEntrySummary['kind'],
): Promise<InstructionEntrySummary | null> {
  for (const name of names) {
    const rel = relativeDir ? `${relativeDir}/${name}` : name;
    const summary = await readOptionalSummary(root, rel, tier, kind, rel);
    if (summary) return summary;
  }
  return null;
}

async function readRuleSummaries(
  root: string,
  relativeRulesDir: string,
  tier: InstructionTier,
): Promise<InstructionEntrySummary[]> {
  let dirPath: string;
  try {
    dirPath = await managedPath(root, relativeRulesDir, false);
  } catch {
    return [];
  }
  let entries: string[];
  try {
    const info = await lstat(dirPath);
    if (!info.isDirectory() || info.isSymbolicLink()) return [];
    entries = (await readdir(dirPath)).sort();
  } catch {
    return [];
  }
  const results: InstructionEntrySummary[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.md')) continue;
    const rel = `${relativeRulesDir}/${entry}`;
    const summary = await readOptionalSummary(root, rel, tier, 'rule', rel, true);
    if (summary) results.push(summary);
  }
  return results;
}

interface ResolvedScope {
  scope: 'global' | 'project';
  root: string;
  projectRoot?: string;
}

export class InstructionsService {
  private closed = false;
  private readonly mutations: DirectoryMutations;

  constructor(private readonly deps: InstructionsServiceDeps) {
    this.mutations = new DirectoryMutations(deps.workspaces);
  }

  private active(): void {
    if (this.closed) throw new InstructionsError('CLOSED', 'The instructions service is closed.');
  }

  private resolveScope(payload: JsonObject): ResolvedScope {
    if (payload.filePath !== undefined) {
      throw new InstructionsError('INVALID_SCOPE', 'Direct file paths are not accepted; specify global or a registered projectRoot.');
    }
    const rawScope = payload.scope;
    const rawProject = payload.projectRoot;
    if (rawScope === 'global' || (rawScope === undefined && (rawProject === undefined || rawProject === null || rawProject === ''))) {
      if (rawProject !== undefined && rawProject !== null && rawProject !== '') {
        throw new InstructionsError('INVALID_SCOPE', 'Global scope cannot include a projectRoot.');
      }
      return { scope: 'global', root: this.deps.workspaces.configRoot };
    }
    if (rawScope !== undefined && rawScope !== 'project') {
      throw new InstructionsError('INVALID_SCOPE', 'Scope must be "global" or "project".');
    }
    if (typeof rawProject !== 'string') {
      throw new InstructionsError('INVALID_SCOPE', 'Project scope requires a projectRoot string.');
    }
    const trimmed = rawProject.trim();
    if (!trimmed || trimmed.includes('\0') || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      throw new InstructionsError('INVALID_SCOPE', 'Project root is invalid or remote.');
    }
    const root = resolve(trimmed);
    const allowed = registeredRoots(this.deps.workspaces).map(entry => resolve(entry));
    if (!allowed.includes(root)) {
      throw new InstructionsError('UNKNOWN_PROJECT', 'Project root is not registered in this workspace.');
    }
    return { scope: 'project', root, projectRoot: root };
  }

  private async collectFallback(root: string): Promise<InstructionFallbackInfo | null> {
    let fallbackPath: string;
    try {
      fallbackPath = await managedPath(root, FALLBACK_INSTRUCTION_FILE, false);
    } catch {
      return null;
    }
    try {
      const read = await readBoundedUtf8(fallbackPath);
      if (!read.exists) return null;
      const trimmed = trimInstructionText(read.content);
      if (!trimmed) return null;
      return {
        fileName: FALLBACK_INSTRUCTION_FILE,
        path: fallbackPath,
        chars: countInstructionChars(trimmed),
        bytes: read.bytes,
      };
    } catch {
      return null;
    }
  }

  private async collectOtherEntries(resolved: ResolvedScope): Promise<InstructionEntrySummary[]> {
    const entries: InstructionEntrySummary[] = [];
    const configRoot = this.deps.workspaces.configRoot;
    if (resolved.scope === 'global') {
      entries.push(...await readRuleSummaries(configRoot, 'rules', 'user'));
      return entries;
    }

    // Project scope: global tier counts first, then project dotdir, local, and rules.
    const globalPrimary = await readFirstCandidateSummary(configRoot, '', CANDIDATE_NAMES, 'user', 'file');
    if (globalPrimary) entries.push(globalPrimary);
    entries.push(...await readRuleSummaries(configRoot, 'rules', 'user'));

    const dotDir = await readFirstCandidateSummary(resolved.root, '.klaus', CANDIDATE_NAMES, 'project', 'dotdir');
    if (dotDir) entries.push(dotDir);
    const localFile = await readFirstCandidateSummary(resolved.root, '', LOCAL_NAMES, 'local', 'local');
    if (localFile) entries.push(localFile);
    entries.push(...await readRuleSummaries(resolved.root, '.klaus/rules', 'project'));
    return entries;
  }

  private async readSnapshot(resolved: ResolvedScope): Promise<InstructionSnapshot> {
    const filePath = await managedPath(resolved.root, PRIMARY_INSTRUCTION_FILE, false);
    const raw = await readBoundedUtf8(filePath);
    const trimmed = trimInstructionText(raw.content);
    const chars = countInstructionChars(trimmed);
    const [fallback, otherEntries] = await Promise.all([
      this.collectFallback(resolved.root),
      this.collectOtherEntries(resolved),
    ]);
    return {
      scope: resolved.scope,
      ...(resolved.projectRoot ? { projectRoot: resolved.projectRoot } : {}),
      fileName: PRIMARY_INSTRUCTION_FILE,
      path: filePath,
      exists: raw.exists,
      content: raw.content,
      revision: raw.revision,
      mtimeMs: raw.mtimeMs,
      chars,
      bytes: raw.bytes,
      fallback,
      otherEntries,
      limits: {
        maxFileChars: MAX_INSTRUCTION_FILE_CHARS,
        maxTotalChars: MAX_TOTAL_INSTRUCTION_CHARS,
        maxFileBytes: MAX_INSTRUCTION_FILE_BYTES,
      },
    };
  }

  async get(payload: JsonObject = {}): Promise<InstructionGetReply> {
    try {
      this.active();
      const resolved = this.resolveScope(payload);
      const snapshot = await this.readSnapshot(resolved);
      return { ok: true, ...snapshot };
    } catch (error) {
      const formatted = formatReadError(error);
      this.deps.diagnostic?.('instructions:get', formatted);
      return { ok: false, code: formatted.code, error: formatted.message };
    }
  }

  async set(payload: JsonObject = {}): Promise<InstructionSetReply> {
    let resolved: ResolvedScope;
    try {
      this.active();
      resolved = this.resolveScope(payload);
    } catch (error) {
      const formatted = formatReadError(error);
      return { ok: false, code: formatted.code, error: formatted.message };
    }

    const content = payload.content;
    if (typeof content !== 'string') {
      return { ok: false, code: 'INVALID_CONTENT', error: 'Content must be a string.' };
    }
    const contentBytes = Buffer.byteLength(content, 'utf8');
    if (contentBytes > MAX_INSTRUCTION_FILE_BYTES) {
      return {
        ok: false,
        code: 'TOO_LARGE',
        error: `Content exceeds the ${MAX_INSTRUCTION_FILE_BYTES} byte limit.`,
      };
    }
    const expectedRevision = payload.expectedRevision;
    if (expectedRevision !== null && typeof expectedRevision !== 'string') {
      return {
        ok: false,
        code: 'CONFLICT',
        error: 'Saving requires expectedRevision (string or null for new files).',
      };
    }

    return this.mutations.run(async (): Promise<InstructionSetReply> => {
      try {
        this.active();
        // Re-validate scope inside the serialized mutation lock.
        const currentScope = this.resolveScope(payload);
        const filePath = await managedPath(currentScope.root, PRIMARY_INSTRUCTION_FILE, true);
        const existing = await readBoundedUtf8(filePath);

        if (existing.revision !== expectedRevision) {
          const snapshot = await this.readSnapshot(currentScope);
          const message = !existing.exists
            ? 'The instruction file was removed externally. Reload or save again to recreate it.'
            : expectedRevision === null
              ? 'The instruction file was created externally before saving.'
              : 'The instruction file changed externally since it was loaded.';
          return { ok: false, code: 'CONFLICT', error: message, current: snapshot };
        }

        let mode = 0o644;
        if (existing.exists) {
          try {
            mode = (await stat(filePath)).mode & 0o777;
          } catch (error) {
            if (!missing(error)) throw error;
          }
        }

        await mkdir(dirname(filePath), { recursive: true });
        const temp = join(dirname(filePath), '.klaus-write-' + randomBytes(8).toString('hex'));
        const handle = await open(temp, 'wx', mode);
        try {
          await handle.writeFile(content, 'utf8');
          await handle.sync();
        } catch (error) {
          await handle.close();
          await unlink(temp).catch(() => {});
          throw error;
        }
        await handle.close();

        try {
          await managedPath(currentScope.root, PRIMARY_INSTRUCTION_FILE, false);
          if (expectedRevision === null) {
            await link(temp, filePath);
            await unlink(temp);
          } else {
            await rename(temp, filePath);
          }
        } catch (error) {
          await unlink(temp).catch(() => {});
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
            const snapshot = await this.readSnapshot(currentScope).catch(() => undefined);
            return {
              ok: false,
              code: 'CONFLICT',
              error: 'The instruction file was created externally before saving.',
              ...(snapshot ? { current: snapshot } : {}),
            };
          }
          throw error;
        }

        await this.deps.onChanged(currentScope.scope, currentScope.projectRoot);
        const snapshot = await this.readSnapshot(currentScope);
        return { ok: true, ...snapshot };
      } catch (error) {
        const formatted = formatReadError(error);
        this.deps.diagnostic?.('instructions:set', formatted);
        return { ok: false, code: formatted.code, error: formatted.message };
      }
    }, async () => [resolved.root]).catch(error => {
      const formatted = formatReadError(error);
      return { ok: false, code: formatted.code, error: formatted.message };
    });
  }

  close(): Promise<void> {
    this.closed = true;
    return this.mutations.close();
  }
}
