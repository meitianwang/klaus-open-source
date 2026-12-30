import { mkdir, open, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { IpcHandlerError } from '../ipc/registry';
import { GitProcess } from './git-process';
import { object, string, type JsonObject } from './service-types';
import {
  INSTALLATION_DIRECTORY_ERROR_MESSAGE,
  isPathInsideInstallationDirectory,
  pathInside,
  WorkspaceStore,
} from './workspaces';

export const DEVICE_DIRECTORY_LIMIT = 256;
export const DEVICE_DIRECTORY_SCAN_LIMIT = 4096;
export const DEVICE_PROJECT_DISCOVERY_LIMIT = 512;
export const DEVICE_PROJECT_DISCOVERY_CONCURRENCY = 4;
export const DEVICE_PROJECT_DISCOVERY_BUDGET_MS = 10_000;
export const DEVICE_PROJECT_CACHE_TTL_MS = 60_000;
export const DEVICE_PROJECT_CLONE_TIMEOUT_MS = 180_000;

export interface DeviceProjectRoot extends JsonObject {
  path: string;
  gitRoot: string | null;
  repository: string | null;
  relativePath: string;
}

export interface DeviceProjectDeps {
  workspaces: WorkspaceStore;
  git?: Pick<GitProcess, 'run'>;
  home?: string;
  discoveryBudgetMs?: number;
  discoveryCacheTtlMs?: number;
  cloneTimeoutMs?: number;
}

interface ProjectExpectation {
  repository: string | null;
  relativePath: string;
}

interface ValidatedProject {
  root: DeviceProjectRoot;
  target: DeviceProjectRoot;
}

interface CachedProject {
  metadata: DeviceProjectRoot;
  stamp: string;
  expiresAt: number;
}

class MissingTargetDirectory extends IpcHandlerError {
  constructor(readonly root: DeviceProjectRoot, readonly path: string) {
    super('DIRECTORY_MISSING', 'The matching project subdirectory does not exist');
  }
}

async function boundedMap<T, R>(values: T[], operation: (value: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(DEVICE_PROJECT_DISCOVERY_CONCURRENCY, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await operation(values[index]!);
    }
  }));
  return results;
}

/** Repository identity contains no authentication, transport scheme, query or fragment. */
export function deviceRepositoryIdentity(value: string): string | null {
  const origin = value.trim();
  if (!origin || origin.length > 4096 || /[\s\0\\]/u.test(origin)
    || /(?:\/|:)(?:\.|%2e){1,2}(?=\/|$)/iu.test(origin)) return null;
  let host: string;
  let path: string;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(origin)) {
      const url = new URL(origin);
      if (!['http:', 'https:', 'ssh:', 'git:', 'git+ssh:'].includes(url.protocol)) return null;
      host = url.hostname.toLowerCase();
      const defaultPort = url.protocol === 'ssh:' || url.protocol === 'git+ssh:' ? '22' : url.protocol === 'git:' ? '9418' : '';
      if (url.port && url.port !== defaultPort) host += ':' + url.port;
      path = url.pathname;
    } else {
      const scp = /^(?:[^@/:]+@)?(\[[^\]]+\]|[^/:]+):(.+)$/u.exec(origin);
      if (!scp) return null;
      host = scp[1]!.toLowerCase();
      path = scp[2]!;
      if (path.includes('?') || path.includes('#')) return null;
    }
  } catch {
    return null;
  }
  path = path.replace(/^\/+|\/+$/gu, '').replace(/\.git$/iu, '');
  if (!host || !path || path.split('/').some(part => !part || part === '.' || part === '..') || /[@:]/u.test(path)) return null;
  return host + '/' + (host === 'github.com' ? path.toLowerCase() : path);
}

export function validateSafeCloneUrl(value: unknown): { url: string; identity: string; defaultFolder: string } {
  if (typeof value !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'A repository URL is required');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\0\r\n]/u.test(trimmed) || trimmed.startsWith('-')) {
    throw new IpcHandlerError('BAD_REQUEST', 'The repository URL is invalid');
  }
  const identity = deviceRepositoryIdentity(trimmed);
  if (!identity) throw new IpcHandlerError('BAD_REQUEST', 'Only standard HTTPS, SSH, or Git repository URLs can be cloned');
  const tail = identity.split('/').at(-1) || 'repository';
  const safeName = tail.replace(/[^A-Za-z0-9._-]/gu, '-').replace(/^\.+|\.+$/gu, '') || 'repository';
  return { url: trimmed, identity, defaultFolder: safeName };
}

function directoryError(error: unknown): never {
  if (error instanceof IpcHandlerError) throw error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw new IpcHandlerError('DIRECTORY_MISSING', 'The selected directory does not exist');
  if (code === 'EACCES' || code === 'EPERM') throw new IpcHandlerError('DIRECTORY_ACCESS_DENIED', 'The selected directory cannot be accessed');
  if (code === 'ELOOP') throw new IpcHandlerError('DIRECTORY_SYMLINK_LOOP', 'The selected directory contains a symbolic link loop');
  throw new IpcHandlerError('DIRECTORY_ERROR', 'The selected directory could not be opened');
}

/** Device project discovery, directory browsing, target validation, and repository cloning. */
export class DeviceProjectService {
  private readonly home: string;
  private readonly git: Pick<GitProcess, 'run'>;
  private readonly cache = new Map<string, CachedProject>();
  private readonly inspecting = new Map<string, Promise<DeviceProjectRoot>>();
  private registryKey = '';

  constructor(private readonly deps: DeviceProjectDeps) {
    this.home = deps.home ?? homedir();
    this.git = deps.git ?? new GitProcess();
  }

  private path(value: unknown, optional = false): string {
    if ((value === undefined || value === null || value === '') && optional) return resolve(this.home);
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\0\r\n]/u.test(value)) {
      throw new IpcHandlerError('BAD_REQUEST', 'An absolute directory path is required');
    }
    const input = value.trim();
    const path = input === '~' ? this.home : input.startsWith('~/') ? join(this.home, input.slice(2)) : input;
    if (!isAbsolute(path)) throw new IpcHandlerError('BAD_REQUEST', 'An absolute directory path is required');
    return resolve(path);
  }

  private async step<T>(operation: Promise<T>, deadline?: number): Promise<T> {
    if (deadline === undefined) return operation;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      void operation.catch(() => {});
      throw new IpcHandlerError('PROJECT_DISCOVERY_TIMEOUT', 'Project discovery exceeded its time limit');
    }
    let timer!: NodeJS.Timeout;
    try {
      return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new IpcHandlerError('PROJECT_DISCOVERY_TIMEOUT', 'Project discovery exceeded its time limit')), remaining);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async directory(path: string, deadline?: number): Promise<string> {
    try {
      const canonical = await this.step(realpath(path), deadline);
      if (!(await this.step(stat(canonical), deadline)).isDirectory()) {
        throw new IpcHandlerError('NOT_DIRECTORY', 'The selected path is not a directory');
      }
      return canonical;
    } catch (error) {
      return directoryError(error);
    }
  }

  private generated(path: string): boolean {
    return pathInside(path, join(this.deps.workspaces.configRoot, 'sessions')) || this.deps.workspaces.isManagedWorktree(path);
  }

  private async metadata(path: string, deadline?: number): Promise<DeviceProjectRoot & { originUrl?: string | null }> {
    const canonical = await this.directory(path, deadline);
    const timeout = () => (deadline === undefined ? 5000 : Math.max(1, Math.min(5000, deadline - Date.now())));
    const result = await this.step(this.git.run(canonical, ['rev-parse', '--show-toplevel'], { maxBytes: 4096, timeoutMs: timeout() }), deadline);
    if (result.code !== 0) {
      if (result.code === 128 && result.stderr.includes('not a git repository')) {
        return { path: canonical, gitRoot: null, repository: null, relativePath: '' };
      }
      throw new IpcHandlerError('PROJECT_GIT_UNAVAILABLE', 'The selected project repository could not be inspected');
    }
    const gitRoot = await this.directory(result.stdout.trim(), deadline);
    if (!pathInside(canonical, gitRoot)) {
      throw new IpcHandlerError('PROJECT_GIT_UNAVAILABLE', 'The selected project is outside its repository');
    }
    const origin = await this.step(this.git.run(canonical, ['config', '--get', 'remote.origin.url'], { maxBytes: 4096, timeoutMs: timeout() }), deadline);
    if (origin.code !== 0 && origin.code !== 1) {
      throw new IpcHandlerError('PROJECT_GIT_UNAVAILABLE', 'The selected project origin could not be inspected');
    }
    const rawOrigin = origin.code === 0 ? origin.stdout.trim() : '';
    return {
      path: canonical,
      gitRoot,
      repository: rawOrigin ? deviceRepositoryIdentity(rawOrigin) : null,
      relativePath: relative(gitRoot, canonical).split(process.platform === 'win32' ? '\\' : '/').join('/'),
      ...(rawOrigin ? { originUrl: rawOrigin } : {}),
    };
  }

  private async available(path: unknown, deadline?: number): Promise<string | null> {
    if (typeof path !== 'string' || !isAbsolute(path) || this.generated(path)) return null;
    try {
      const canonical = await this.directory(path, deadline);
      return this.generated(canonical) ? null : canonical;
    } catch (error) {
      if (error instanceof IpcHandlerError && ['DIRECTORY_MISSING', 'NOT_DIRECTORY'].includes(error.code)) return null;
      throw error;
    }
  }

  private deadline(): number {
    return Date.now() + (this.deps.discoveryBudgetMs ?? DEVICE_PROJECT_DISCOVERY_BUDGET_MS);
  }

  private async shortFile(path: string, deadline: number): Promise<string> {
    const opening = open(path, 'r');
    let handle: Awaited<typeof opening>;
    try {
      handle = await this.step(opening, deadline);
    } catch (error) {
      void opening.then(late => late.close()).catch(() => {});
      throw error;
    }
    try {
      const buffer = Buffer.alloc(4096);
      const result = await this.step(handle.read(buffer, 0, buffer.length, 0), deadline);
      return buffer.subarray(0, result.bytesRead).toString('utf8');
    } finally {
      const closing = handle.close();
      if (Date.now() < deadline) await this.step(closing, deadline);
      else void closing.catch(() => {});
    }
  }

  private async stamp(metadata: DeviceProjectRoot, deadline: number): Promise<string> {
    const paths = [metadata.path];
    if (metadata.gitRoot) {
      const dotGit = join(metadata.gitRoot, '.git');
      paths.push(dotGit);
      const entry = await this.step(stat(dotGit), deadline);
      let gitDirectory = dotGit;
      if (entry.isFile()) {
        const content = await this.shortFile(dotGit, deadline);
        const match = /^gitdir:\s*(.+)\s*$/u.exec(content.trim());
        if (!match) throw new IpcHandlerError('PROJECT_GIT_UNAVAILABLE', 'The selected project repository could not be inspected');
        gitDirectory = resolve(metadata.gitRoot, match[1]!);
      }
      paths.push(join(gitDirectory, 'config'), join(gitDirectory, 'config.worktree'), join(gitDirectory, 'HEAD'), join(gitDirectory, 'commondir'));
      try {
        const common = (await this.shortFile(join(gitDirectory, 'commondir'), deadline)).trim();
        if (common) paths.push(join(resolve(gitDirectory, common), 'config'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return JSON.stringify(await Promise.all(paths.map(async path => {
      try {
        const row = await this.step(stat(path), deadline);
        return [path, row.ino, row.size, row.mtimeMs, row.ctimeMs];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [path, null];
        throw error;
      }
    })));
  }

  private async discovered(path: string, deadline: number): Promise<DeviceProjectRoot> {
    if (Date.now() >= deadline) throw new IpcHandlerError('PROJECT_DISCOVERY_TIMEOUT', 'Project discovery exceeded its time limit');
    const cached = this.cache.get(path);
    if (cached && cached.expiresAt > Date.now()) {
      try {
        if (cached.stamp === await this.stamp(cached.metadata, deadline)) return cached.metadata;
      } catch (error) {
        if (error instanceof IpcHandlerError && error.code === 'PROJECT_DISCOVERY_TIMEOUT') throw error;
      }
    }
    const pending = this.inspecting.get(path);
    if (pending) return this.step(pending, deadline);
    const operation = (async () => {
      const metadata = await this.metadata(path, deadline);
      this.cache.set(path, {
        metadata,
        stamp: await this.stamp(metadata, deadline),
        expiresAt: Date.now() + (this.deps.discoveryCacheTtlMs ?? DEVICE_PROJECT_CACHE_TTL_MS),
      });
      return metadata;
    })();
    this.inspecting.set(path, operation);
    try {
      return await operation;
    } finally {
      if (this.inspecting.get(path) === operation) this.inspecting.delete(path);
    }
  }

  async context(payload: JsonObject): Promise<JsonObject> {
    const saved = object(this.deps.workspaces.projectsList());
    const groups = object(this.deps.workspaces.list());
    const projectRows = (Array.isArray(saved.roots) ? saved.roots : []).map(object);
    const workspaceRows = (Array.isArray(groups.workspaces) ? groups.workspaces : []).map(object);
    const registryKey = JSON.stringify([projectRows, workspaceRows]);
    if (this.registryKey !== registryKey) {
      this.registryKey = registryKey;
      this.cache.clear();
    }
    const deadline = this.deadline();
    const issues: JsonObject[] = [];
    const registered = [...new Set([
      ...projectRows.map(row => string(row.path)),
      ...workspaceRows.flatMap(row => (Array.isArray(row.roots) ? row.roots.map(value => string(value)) : [])),
    ])];
    let roots: DeviceProjectRoot[] = [];
    if (payload.workspaceId !== undefined && payload.workspaceId !== null && payload.workspaceId !== '') {
      if (typeof payload.workspaceId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'workspaceId must be a string');
      const selected = workspaceRows.find(group => group.id === payload.workspaceId);
      if (!selected) throw new IpcHandlerError('UNKNOWN_WORKSPACE', 'The selected workspace is unavailable on this computer');
      const paths = Array.isArray(selected.roots) ? selected.roots : [];
      if (!paths.length) throw new IpcHandlerError('UNKNOWN_WORKSPACE', 'The selected workspace has no folders');
      roots = await boundedMap(paths, async value => {
        const path = await this.directory(this.path(value), deadline);
        if (this.generated(path)) throw new IpcHandlerError('MANAGED_DIRECTORY', 'The selected workspace contains a generated folder');
        return this.metadata(path, deadline);
      });
    } else if (payload.workdir !== undefined && payload.workdir !== null && payload.workdir !== '' && !String(payload.workdir).startsWith('ssh://')) {
      const input = this.path(payload.workdir);
      const path = await this.directory(input, deadline);
      const candidates = registered.filter(root => isAbsolute(root) && !this.generated(root));
      const relevant = candidates.filter(root => pathInside(input, root) || pathInside(path, root));
      const known = await boundedMap(relevant, async root => {
        try { return await this.available(root, deadline); } catch { return null; }
      });
      let authorized = known.some(root => root && pathInside(path, root));
      if (!authorized && this.deps.workspaces.isManagedWorktree(path)) {
        let candidate = path;
        while (this.deps.workspaces.isManagedWorktree(candidate)) {
          const origin = this.deps.workspaces.resolveProjectRoot(candidate);
          if (origin && candidates.some(root => resolve(root) === resolve(origin))) { authorized = true; break; }
          const parent = dirname(candidate);
          if (parent === candidate) break;
          candidate = parent;
        }
      }
      if (!authorized && !relevant.length) {
        for (let start = 0; start < candidates.length && !authorized; start += DEVICE_PROJECT_DISCOVERY_CONCURRENCY) {
          if (Date.now() >= deadline) throw new IpcHandlerError('PROJECT_DISCOVERY_TIMEOUT', 'Project discovery exceeded its time limit');
          const aliases = await boundedMap(candidates.slice(start, start + DEVICE_PROJECT_DISCOVERY_CONCURRENCY), async root => {
            try { return await this.available(root, deadline); } catch { return null; }
          });
          authorized = aliases.some(root => root && pathInside(path, root));
        }
      }
      if (!authorized) throw new IpcHandlerError('UNKNOWN_PROJECT', 'The selected folder is not a registered project or workspace folder');
      roots = [await this.metadata(path, deadline)];
    }
    const selectedByPath = new Map(roots.map(root => [root.path, root]));
    const entries = registered.slice(0, DEVICE_PROJECT_DISCOVERY_LIMIT);
    const discovered = await boundedMap(entries, async path => {
      try {
        if (Date.now() >= deadline) throw new IpcHandlerError('PROJECT_DISCOVERY_TIMEOUT', 'Project discovery exceeded its time limit');
        const canonical = await this.available(path, deadline);
        if (!canonical) return null;
        return selectedByPath.get(canonical) ?? await this.discovered(canonical, deadline);
      } catch (error) {
        const failure = error instanceof IpcHandlerError ? error : new IpcHandlerError('PROJECT_GIT_UNAVAILABLE', 'The project repository could not be inspected');
        issues.push({ path, code: failure.code, message: failure.message });
        return null;
      }
    });
    const byPath = new Map<string, DeviceProjectRoot>();
    for (let index = 0; index < entries.length; index++) {
      const item = discovered[index];
      if (item) {
        byPath.set(entries[index]!, item);
        byPath.set(item.path, item);
      }
    }
    const seenProjects = new Set<string>();
    const projects: DeviceProjectRoot[] = [];
    for (const row of projectRows) {
      const item = byPath.get(string(row.path));
      if (!item || seenProjects.has(item.path)) continue;
      seenProjects.add(item.path);
      projects.push(item);
    }
    const workspaces = workspaceRows.flatMap(group => {
      const paths = Array.isArray(group.roots) ? group.roots.map(value => string(value)) : [];
      const members = paths.map(path => byPath.get(path));
      return paths.length && members.every(Boolean)
        ? [{ id: string(group.id), name: string(group.name), roots: members as DeviceProjectRoot[] }]
        : [];
    });
    return {
      homeDir: resolve(this.home),
      roots,
      projects,
      workspaces,
      issues,
      truncated: registered.length > DEVICE_PROJECT_DISCOVERY_LIMIT,
    };
  }

  async browse(payload: JsonObject): Promise<JsonObject> {
    const path = await this.directory(this.path(payload.path, true));
    return this.deps.workspaces.withDirectoryOperation(async () => [path], async (): Promise<JsonObject> => {
      const entries: JsonObject[] = [];
      let inspected = 0;
      let truncated = false;
      try {
        const directory = await opendir(path);
        for await (const entry of directory) {
          if (++inspected > DEVICE_DIRECTORY_SCAN_LIMIT) { truncated = true; break; }
          let isDirectory = entry.isDirectory();
          if (entry.isSymbolicLink()) {
            try { isDirectory = (await stat(join(path, entry.name))).isDirectory(); }
            catch { continue; }
          }
          if (!isDirectory) continue;
          if (entries.length >= DEVICE_DIRECTORY_LIMIT) { truncated = true; break; }
          entries.push({ name: entry.name, path: join(path, entry.name) });
        }
      } catch (error) {
        return directoryError(error);
      }
      entries.sort((a, b) => string(a.name).localeCompare(string(b.name)));
      return { path, parent: dirname(path) === path ? null : dirname(path), homeDir: resolve(this.home), entries, truncated };
    });
  }

  private expectation(value: unknown): ProjectExpectation | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new IpcHandlerError('BAD_REQUEST', 'A project expectation must be an object');
    }
    const expected = object(value);
    const repository = expected.repository;
    const relativePath = expected.relativePath;
    if (repository !== null && (typeof repository !== 'string' || !repository || repository.length > 4096 || /[\s\0]/u.test(repository))) {
      throw new IpcHandlerError('BAD_REQUEST', 'The expected repository identity is invalid');
    }
    if (typeof relativePath !== 'string' || relativePath.length > 4096 || /[\0\r\n:]/u.test(relativePath)
      || relativePath.startsWith('/') || relativePath.startsWith('\\')
      || (relativePath && relativePath.split(/[\\/]/u).some(part => !part || part === '.' || part === '..'))) {
      throw new IpcHandlerError('BAD_REQUEST', 'The expected project-relative directory is invalid');
    }
    return { repository: repository as string | null, relativePath: relativePath.replaceAll('\\', '/') };
  }

  private async validated(path: string, expected: ProjectExpectation | undefined, deadline: number): Promise<ValidatedProject> {
    const root = await this.metadata(path, deadline);
    if (this.generated(root.path)) {
      throw new IpcHandlerError('MANAGED_DIRECTORY', 'Choose a project folder outside generated session and worktree directories');
    }
    if (!expected?.repository) return { root, target: root };
    if (root.repository !== expected.repository || !root.gitRoot) {
      throw new IpcHandlerError('PROJECT_REPOSITORY_MISMATCH', 'The selected directory belongs to a different repository');
    }
    const targetPath = resolve(root.gitRoot, ...expected.relativePath.split('/'));
    if (!pathInside(targetPath, root.gitRoot)) {
      throw new IpcHandlerError('PROJECT_REPOSITORY_MISMATCH', 'The target directory is outside the selected repository');
    }
    let target: DeviceProjectRoot;
    try {
      target = await this.metadata(targetPath, deadline);
    } catch (error) {
      if (expected.relativePath && error instanceof IpcHandlerError && error.code === 'DIRECTORY_MISSING') {
        throw new MissingTargetDirectory(root, targetPath);
      }
      throw error;
    }
    const relativeMatches = process.platform === 'win32'
      ? target.relativePath.toLowerCase() === expected.relativePath.toLowerCase()
      : target.relativePath === expected.relativePath;
    if (target.repository !== expected.repository || target.gitRoot !== root.gitRoot || !relativeMatches) {
      throw new IpcHandlerError('PROJECT_REPOSITORY_MISMATCH', 'The target directory belongs to a different repository');
    }
    return { root, target };
  }

  /** Inspect one explicit checkout without changing any project or workspace preference. */
  async validate(payload: JsonObject): Promise<JsonObject> {
    const path = this.path(payload.path);
    const expected = this.expectation(payload.expected);
    return this.deps.workspaces.withDirectoryOperation(async () => [path], async (): Promise<JsonObject> => {
      try {
        return { ...await this.validated(path, expected, this.deadline()) };
      } catch (error) {
        if (error instanceof MissingTargetDirectory) {
          return { root: error.root, target: null, issue: { code: error.code, message: error.message, path: error.path } };
        }
        throw error;
      }
    });
  }

  /** Validate the complete selection first, then commit all registry changes together. */
  async registerTarget(payload: JsonObject, assertCurrent?: () => void): Promise<JsonObject> {
    if (!Array.isArray(payload.roots) || !payload.roots.length || payload.roots.length > 64) {
      throw new IpcHandlerError('BAD_REQUEST', 'A device target needs between one and 64 folders');
    }
    const selections = payload.roots.map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new IpcHandlerError('BAD_REQUEST', 'Each target folder must be an object');
      }
      const row = object(value);
      return { path: this.path(row.path), expected: this.expectation(row.expected) };
    });
    let workspaceName: string | undefined;
    if (payload.workspace !== undefined) {
      const workspace = object(payload.workspace);
      if (!payload.workspace || Array.isArray(payload.workspace) || typeof workspace.name !== 'string' || workspace.name.length > 512 || /[\0\r\n]/u.test(workspace.name)) {
        throw new IpcHandlerError('BAD_REQUEST', 'The target workspace name is invalid');
      }
      workspaceName = workspace.name;
    }
    if (selections.length > 1 && workspaceName === undefined) {
      throw new IpcHandlerError('BAD_REQUEST', 'A target with multiple folders requires a workspace');
    }
    return this.deps.workspaces.withDirectoryOperation(async () => selections.map(row => row.path), async () => {
      assertCurrent?.();
      const deadline = this.deadline();
      const validated = await boundedMap(selections, row => this.validated(row.path, row.expected, deadline));
      assertCurrent?.();
      const paths = validated.map(row => row.target.path);
      const saved = this.deps.workspaces.registerDeviceTarget(validated.map(row => row.root.path), paths, workspaceName, assertCurrent);
      this.cache.clear();
      return { target: { workdir: paths[0]!, workspaceId: saved.workspaceId, roots: paths }, metadata: validated.map(row => row.target) };
    });
  }

  private insideInstallationDirectory(target: string): boolean {
    return typeof this.deps.workspaces.isInsideInstallationDirectory === 'function'
      ? this.deps.workspaces.isInsideInstallationDirectory(target)
      : isPathInsideInstallationDirectory(target);
  }

  async add(payload: JsonObject, assertCurrent?: () => void): Promise<JsonObject> {
    const path = this.path(payload.path);
    const expected = this.expectation(payload.expected);
    if (payload.create !== undefined && typeof payload.create !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'create must be a boolean');
    if (payload.register !== undefined && typeof payload.register !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'register must be a boolean');
    if (payload.register === false && payload.create !== true) {
      throw new IpcHandlerError('BAD_REQUEST', 'Skipping registration requires explicit directory creation');
    }
    if (payload.label !== undefined && (typeof payload.label !== 'string' || payload.label.length > 512 || /[\0\r\n]/u.test(payload.label))) {
      throw new IpcHandlerError('BAD_REQUEST', 'The project label is invalid');
    }
    if (this.generated(path)) {
      throw new IpcHandlerError('MANAGED_DIRECTORY', 'Choose a project folder outside generated session and worktree directories');
    }
    if (this.insideInstallationDirectory(path)) {
      throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
    }
    return this.deps.workspaces.withDirectoryOperation(async () => [path], async () => {
      assertCurrent?.();
      if (payload.create === true) {
        if (expected?.repository) {
          throw new IpcHandlerError('PROJECT_REPOSITORY_MISMATCH', 'Create the matching repository before selecting this directory');
        }
        let ancestor = path;
        while (true) {
          try {
            const destination = resolve(await realpath(ancestor), relative(ancestor, path));
            if (this.generated(destination)) {
              throw new IpcHandlerError('MANAGED_DIRECTORY', 'Choose a project folder outside generated session and worktree directories');
            }
            if (this.insideInstallationDirectory(destination)) {
              throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
            }
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            const parent = dirname(ancestor);
            if (parent === ancestor) return directoryError(error);
            ancestor = parent;
          }
        }
        assertCurrent?.();
        try { await mkdir(path, { recursive: true }); } catch (error) { return directoryError(error); }
      }
      const canonical = await this.directory(path);
      if (this.generated(canonical)) {
        throw new IpcHandlerError('MANAGED_DIRECTORY', 'Choose a project folder outside generated session and worktree directories');
      }
      if (this.insideInstallationDirectory(canonical)) {
        throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
      }
      const validated = await this.validated(canonical, expected, this.deadline());
      assertCurrent?.();
      if (payload.register === false) return { path: canonical, target: validated.target };
      const state = object(this.deps.workspaces.projectsAdd({
        path: canonical,
        ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
      }));
      if (state.error) throw new IpcHandlerError('PROJECT_REGISTRATION_FAILED', 'The selected project could not be registered');
      this.cache.clear();
      return { path: canonical, target: validated.target, ...await this.context({ workdir: canonical }) };
    });
  }

  /** Clone a Git repository into a safe directory on this computer and register it as a project. */
  async clone(payload: JsonObject, assertCurrent?: () => void): Promise<JsonObject> {
    const { url, defaultFolder } = validateSafeCloneUrl(payload.repositoryUrl);
    const parentInput = payload.parentDir ?? payload.parentPath;
    const parentRaw = parentInput ? this.path(parentInput) : join(resolve(this.home), 'workspace');
    if (this.insideInstallationDirectory(parentRaw)) {
      throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
    }
    let parentDir: string;
    try {
      await mkdir(parentRaw, { recursive: true });
      parentDir = await this.directory(parentRaw);
    } catch {
      parentDir = await this.directory(resolve(this.home));
    }
    if (this.generated(parentDir)) {
      throw new IpcHandlerError('MANAGED_DIRECTORY', 'Choose a parent folder outside generated session and worktree directories');
    }
    if (this.insideInstallationDirectory(parentDir)) {
      throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
    }
    const requestedFolder = typeof payload.folderName === 'string' && payload.folderName.trim()
      ? payload.folderName.trim()
      : defaultFolder;
    if (requestedFolder.length > 256 || /[\\/\0\r\n]/u.test(requestedFolder) || requestedFolder === '.' || requestedFolder === '..') {
      throw new IpcHandlerError('BAD_REQUEST', 'The target folder name is invalid');
    }
    const targetDir = join(parentDir, requestedFolder);
    if (!pathInside(targetDir, parentDir) || targetDir === parentDir || this.generated(targetDir)) {
      throw new IpcHandlerError('BAD_REQUEST', 'The target clone directory is invalid');
    }
    if (this.insideInstallationDirectory(targetDir)) {
      throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
    }
    const relativeSubdir = typeof payload.relativePath === 'string' && payload.relativePath.trim()
      ? this.expectation({ repository: null, relativePath: payload.relativePath })!.relativePath
      : '';
    return this.deps.workspaces.withDirectoryOperation(async () => [parentDir, targetDir], async () => {
      assertCurrent?.();
      try {
        const existingStat = await stat(targetDir);
        if (existingStat.isDirectory()) {
          const existingMeta = await this.metadata(targetDir, this.deadline());
          if (existingMeta.gitRoot) {
            const finalPath = relativeSubdir ? resolve(existingMeta.gitRoot, ...relativeSubdir.split('/')) : existingMeta.path;
            const canonicalFinal = await this.directory(finalPath);
            this.deps.workspaces.projectsAdd({ path: canonicalFinal, label: basename(canonicalFinal) });
            this.cache.clear();
            return { ok: true, reusedExisting: true, path: canonicalFinal, workdir: canonicalFinal, gitRoot: existingMeta.gitRoot } as JsonObject;
          }
        }
        throw new IpcHandlerError('DIRECTORY_EXISTS', 'The target directory already exists and is not a matching Git checkout');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const cloneResult = await this.git.run(parentDir, ['clone', '--', url, targetDir], {
        maxBytes: 64 * 1024,
        timeoutMs: this.deps.cloneTimeoutMs ?? DEVICE_PROJECT_CLONE_TIMEOUT_MS,
      });
      if (cloneResult.code !== 0) {
        const detail = (cloneResult.stderr || cloneResult.stdout || '').trim().slice(0, 400);
        throw new IpcHandlerError('GIT_CLONE_FAILED', detail || 'Git clone failed on the remote computer');
      }
      assertCurrent?.();
      const canonicalClone = await this.directory(targetDir);
      const finalPath = relativeSubdir ? resolve(canonicalClone, ...relativeSubdir.split('/')) : canonicalClone;
      const canonicalFinal = await this.directory(finalPath);
      const state = object(this.deps.workspaces.projectsAdd({ path: canonicalFinal, label: basename(canonicalFinal) }));
      if (state.error) throw new IpcHandlerError('PROJECT_REGISTRATION_FAILED', 'The cloned repository could not be registered');
      this.cache.clear();
      const meta = await this.metadata(canonicalFinal, this.deadline());
      return { ok: true, reusedExisting: false, path: canonicalFinal, workdir: canonicalFinal, gitRoot: meta.gitRoot, target: meta } as JsonObject;
    });
  }
}
