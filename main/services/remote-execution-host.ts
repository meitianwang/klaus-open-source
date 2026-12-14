import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { desktopRemoteChannelAllowed } from '../../contracts/desktop-remote';
import {
  defaultOfficeSaveAsExtension,
  extOfPath,
  isInPlaceWritableOfficeExtension,
  isOfficePreviewExtension,
  isPdfPreviewExtension,
  isTextSpreadsheetExtension,
  OFFICE_PREVIEW_MAX_BYTES,
  officePreviewFamily,
  PLAYABLE_AUDIO_EXTENSIONS,
  PLAYABLE_VIDEO_EXTENSIONS,
  UNSUPPORTED_AUDIO_EXTENSIONS,
  UNSUPPORTED_VIDEO_EXTENSIONS,
} from '../../contracts/office-preview';
import type { EngineEvent, EngineManager } from '../engine/manager';
import { rpcErrorMessage, type RpcError } from '../engine/protocol';
import type { Json } from '../ipc/contract';
import { ChannelRegistry, IpcHandlerError } from '../ipc/registry';
import { BASE_WORKSPACE_EXCLUDES, decodeWorkspacePreview, workspaceExcluded } from './files';
import { GitService, type LastTurnChanges } from './git';
import { GitProcess, type GitResult } from './git-process';
import type { DesktopNativeTransport, MobileCallContext } from './mobile/protocol';
import { parseCsvTsvBuffer, parseOfficeBuffer, parsePdfBuffer } from './office';
import { object, string, type JsonObject, type ServicePush } from './service-types';
import { sessionDir } from './session-init';
import { kvGet } from './settings';
import { sessionVisualizationsDir } from './visualizations';
import { pathInside, WorkspaceStore } from './workspaces';

const WRITE_LIMIT = 10 * 1024 * 1024;
const PREVIEW_LIMIT = 10 * 1024 * 1024;

const READONLY_EXTENSIONS = new Set([
  ...'svg png jpg jpeg gif webp bmp ico avif pdf'.split(' '),
  ...PLAYABLE_AUDIO_EXTENSIONS,
  ...PLAYABLE_VIDEO_EXTENSIONS,
  ...UNSUPPORTED_AUDIO_EXTENSIONS,
  ...UNSUPPORTED_VIDEO_EXTENSIONS,
]);

function validBasename(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

function clampDimension(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(num) ? Math.max(min, Math.min(max, Math.floor(num))) : fallback;
}

function toEngineError(error: unknown): Error {
  if (error instanceof Error) return error;
  const candidate = error as Partial<RpcError> | undefined;
  if (candidate && typeof candidate === 'object' && typeof candidate.kind === 'string') {
    return new IpcHandlerError('ENGINE_RPC_ERROR', rpcErrorMessage(candidate as RpcError));
  }
  return new Error(String(error));
}

export type EngineRequestFn = (method: string, params?: JsonObject, signal?: AbortSignal) => Promise<Json>;

/**
 * GitProcess implementation that executes bounded git argv commands through the
 * engine's `command/exec` JSON-RPC method rather than spawning local host
 * child processes directly.
 */
export class EngineGitProcess extends GitProcess {
  private engineClosed = false;
  private inflight = 0;

  constructor(private readonly requestEngine: EngineRequestFn) {
    super();
  }

  override async run(
    cwd: string,
    args: string[],
    options: { maxBytes?: number; timeoutMs?: number; stdin?: Buffer | string; rawStdout?: boolean } = {},
  ): Promise<GitResult> {
    if (this.engineClosed) {
      throw new IpcHandlerError('SERVICE_CLOSED', 'The git service is closed');
    }
    const limit = options.maxBytes ?? 8 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const stdinBytes = options.stdin === undefined
      ? undefined
      : Buffer.isBuffer(options.stdin)
        ? options.stdin
        : Buffer.from(options.stdin, 'utf8');
    const env: Record<string, string | null> = {
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
      GIT_DIR: null,
      GIT_WORK_TREE: null,
      GIT_INDEX_FILE: null,
      GIT_OBJECT_DIRECTORY: null,
      GIT_COMMON_DIR: null,
      GIT_PREFIX: null,
    };
    this.inflight++;
    try {
      const raw = object(await this.requestEngine('command/exec', {
        command: ['git', '--literal-pathspecs', '-c', 'color.ui=false', ...args],
        cwd,
        env,
        ...(stdinBytes ? { stdinBase64: stdinBytes.toString('base64') } : {}),
        timeoutMs,
        maxOutputBytes: limit,
      }));
      const stdoutBytes = Buffer.from(string(raw.stdoutBase64), 'base64');
      const timedOut = raw.timedOut === true;
      const truncated = raw.truncated === true;
      const exitCode = typeof raw.exitCode === 'number' ? raw.exitCode : -1;
      const stderr = timedOut ? 'git command timed out' : string(raw.stderr);
      return {
        code: timedOut ? -1 : exitCode,
        stdout: stdoutBytes.toString('utf8'),
        ...(options.rawStdout ? { stdoutBytes } : {}),
        stderr,
        truncated,
      };
    } catch (error) {
      throw toEngineError(error);
    } finally {
      this.inflight--;
    }
  }

  override activeCount(): number {
    return this.inflight;
  }

  override async close(): Promise<void> {
    this.engineClosed = true;
    await super.close();
  }
}

interface RemoteLease {
  readonly senderId: number;
  readonly ownerTag: string;
  readonly deliver: (channel: string, value: Json) => Promise<void>;
  closed: boolean;
}

interface RemoteTerminalRecord {
  readonly id: string;
  readonly senderId: number;
  readonly ownerTag: string;
  readonly resourceId: string;
  readonly decoder: StringDecoder;
  closing: boolean;
  writes: Promise<void>;
  pendingWrites: number;
}

interface EngineFileMeta {
  exists: boolean;
  isFile: boolean;
  isDirectory: boolean;
  isSymlink: boolean;
  size: number;
  modifiedMs: number;
  canonicalPath: string | null;
}

export interface RemoteExecutionHostDeps {
  configRoot: string;
  workspaces: WorkspaceStore;
  headlessRegistry: ChannelRegistry;
  requestEngine: EngineRequestFn;
  engineEvents?: Pick<EngineManager, 'on' | 'off'>;
  push: ServicePush;
  sideQuestion: (sessionId: string, question: string) => Promise<{ response: string }>;
  readLastTurn?: (sessionId: string, turnId?: string) => Promise<LastTurnChanges>;
  mediaScope?: (path: string, sessionId: string) => Promise<boolean>;
  producedBySession?: (path: string, sessionId: string) => boolean;
  log?: (kind: string, detail: string) => void;
}

/**
 * Window-free remote execution host for peer desktop connections.
 *
 * Workspace files (`fs/*`), bounded git/diff commands (`command/exec`), fuzzy
 * file search (`workspace/fileSearch*`), and interactive PTYs (`process/*`)
 * execute directly through the `klaus app-server` engine. Remaining session,
 * queue, approval, project, worktree, and model-catalog operations invoke
 * headless handlers directly without routing through `IpcRouter` or simulating
 * an Electron `BrowserWindow` role.
 */
export class RemoteExecutionHost implements DesktopNativeTransport {
  private closed = false;
  private nextLeaseSenderId = -2;
  private nextPeerOwnerId = -10_000;
  private readonly leases = new Map<number, RemoteLease>();
  private readonly peerOwnerIds = new Map<string, number>();
  private readonly terminals = new Map<string, RemoteTerminalRecord>();
  private readonly pendingWrites = new Map<string, Promise<unknown>>();
  private readonly gitProcess: EngineGitProcess;
  private readonly git: GitService;
  private readonly onEngineEvent = (event: EngineEvent): void => {
    if (event.type !== 'productEvent') return;
    if (event.method === 'process/output') {
      void this.handleProcessOutput(object(event.params));
    } else if (event.method === 'process/exited') {
      void this.handleProcessExited(object(event.params));
    }
  };
  private readonly onEngineExit = (): void => {
    this.terminals.clear();
  };

  constructor(private readonly deps: RemoteExecutionHostDeps) {
    this.gitProcess = new EngineGitProcess(deps.requestEngine);
    this.git = new GitService({
      workspaces: deps.workspaces,
      push: deps.push,
      process: this.gitProcess,
      sideQuestion: deps.sideQuestion,
      readLastTurn: deps.readLastTurn,
      openPath: async () => {
        throw new IpcHandlerError('REMOTE_WORKSPACE', 'Remote files cannot open a window on the target computer.');
      },
      revealPath: () => {
        throw new IpcHandlerError('REMOTE_WORKSPACE', 'Remote files cannot open Finder on the target computer.');
      },
    });
    deps.engineEvents?.on('event', this.onEngineEvent);
    deps.engineEvents?.on('exit', this.onEngineExit);
  }

  attach(deliver: (channel: string, value: Json) => Promise<void>): number {
    if (this.closed) throw new IpcHandlerError('APP_CLOSING', 'Remote execution host is shutting down');
    const senderId = this.nextLeaseSenderId--;
    const ownerTag = `remote-peer:${randomUUID()}`;
    this.leases.set(senderId, { senderId, ownerTag, deliver, closed: false });
    return senderId;
  }

  async detach(senderId: number): Promise<void> {
    const lease = this.leases.get(senderId);
    if (!lease) return;
    lease.closed = true;
    this.leases.delete(senderId);
    for (const [id, term] of this.terminals) {
      if (term.senderId === senderId) {
        term.closing = true;
        this.terminals.delete(id);
      }
    }
    try {
      await this.deps.requestEngine('process/releaseOwner', { ownerTag: lease.ownerTag });
    } catch (error) {
      this.deps.log?.('remote-release-owner', error instanceof Error ? error.message : String(error));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.deps.engineEvents?.off('event', this.onEngineEvent);
    this.deps.engineEvents?.off('exit', this.onEngineExit);
    const activeSenderIds = [...this.leases.keys()];
    await Promise.allSettled(activeSenderIds.map(id => this.detach(id)));
    this.terminals.clear();
    await this.git.close();
  }

  private ownerIdForPeer(context: MobileCallContext & { desktopClientId?: string }): number {
    if (typeof context.desktopSenderId === 'number') return context.desktopSenderId;
    const clientId = context.desktopClientId;
    if (!clientId) return -1;
    let id = this.peerOwnerIds.get(clientId);
    if (id === undefined) {
      if (this.peerOwnerIds.size >= 2048) {
        const oldest = this.peerOwnerIds.keys().next().value;
        if (oldest !== undefined) this.peerOwnerIds.delete(oldest);
      }
      id = this.nextPeerOwnerId--;
      this.peerOwnerIds.set(clientId, id);
    }
    return id;
  }

  private requireLease(senderId: number | undefined, resourceName: string): RemoteLease {
    const lease = senderId !== undefined ? this.leases.get(senderId) : undefined;
    if (!lease || lease.closed) {
      throw new IpcHandlerError('RESOURCE_NOT_OWNED', `Remote caller does not own ${resourceName}`);
    }
    return lease;
  }

  async invoke(
    channel: string,
    args: Json[],
    context: MobileCallContext & { desktopClientId?: string; assertCurrent?: () => void },
  ): Promise<Json> {
    if (this.closed) throw new IpcHandlerError('APP_CLOSING', 'Remote execution host is shutting down');
    if (!desktopRemoteChannelAllowed(channel)) {
      throw new IpcHandlerError('FORBIDDEN_CHANNEL', `Channel "${channel}" is not exposed to remote desktop peers`);
    }
    context.signal.throwIfAborted();
    context.assertCurrent?.();
    const payload = object(args[0]);

    switch (channel) {
      // Engine-backed workspace filesystem (`fs/*`)
      case 'workspace:get-excludes':
        return { patterns: this.workspacePatterns() };
      case 'workspace:open':
        return { error: 'This folder lives on another computer and cannot be opened in local Finder.' };
      case 'workspace:list':
        return this.workspaceList(payload, context.signal);
      case 'workspace:write':
        return this.workspaceWrite(payload, context.signal);
      case 'workspace:rename':
        return this.workspaceRename(payload, context.signal);
      case 'workspace:delete':
        return this.workspaceDelete(payload, context.signal);
      case 'artifacts:read':
        return this.artifactRead(payload, context.signal);

      // Engine-backed git and diff (`command/exec`)
      case 'git:branches':
        return this.git.branches(payload);
      case 'git:uncommitted':
        return this.git.uncommitted(payload);
      case 'git:init':
        return this.git.init(payload);
      case 'git:checkout':
        return this.git.checkout(payload);
      case 'git:commit-paths':
        return this.git.commitPaths(payload);
      case 'diff:summary':
        return this.git.summary(payload);
      case 'diff:hunks':
        return this.git.hunks(payload);
      case 'diff:commit':
        return this.git.commit(payload);
      case 'diff:generateCommitMessage':
        return this.git.generateCommitMessage(payload);

      // Engine-backed workspace fuzzy file search (`workspace/fileSearch*`)
      case 'engine:workspaceFileSearch':
        return this.workspaceFileSearch(payload, this.requireLease(context.desktopSenderId, 'workspace search'), context.signal);
      case 'engine:workspaceFileSearchSessionStart':
        return this.workspaceFileSearchSessionStart(payload, this.requireLease(context.desktopSenderId, 'workspace search'), context.signal);
      case 'engine:workspaceFileSearchSessionQuery':
        return this.workspaceFileSearchSessionQuery(payload, this.requireLease(context.desktopSenderId, 'workspace search'), context.signal);
      case 'engine:workspaceFileSearchSessionStop':
        return this.workspaceFileSearchSessionStop(payload, this.requireLease(context.desktopSenderId, 'workspace search'), context.signal);

      // Engine-backed interactive PTYs (`process/*`)
      case 'terminal:start':
        return this.terminalStart(payload, this.requireLease(context.desktopSenderId, 'a terminal'), context.signal);
      case 'terminal:write':
        return this.terminalWrite(payload, this.requireLease(context.desktopSenderId, 'a terminal'), context.signal);
      case 'terminal:resize':
        return this.terminalResize(payload, this.requireLease(context.desktopSenderId, 'a terminal'), context.signal);
      case 'terminal:kill':
        return this.terminalKill(payload, this.requireLease(context.desktopSenderId, 'a terminal'), context.signal);

      default: {
        // Headless session, approval, queue, project, worktree, spec, goal, and auth-catalog handlers.
        const handler = this.deps.headlessRegistry.lookup(channel);
        if (!handler) {
          throw new IpcHandlerError('NOT_MIGRATED', `Remote channel "${channel}" is not registered`);
        }
        return await handler({
          role: 'mobile',
          senderId: this.ownerIdForPeer(context),
          channel,
          args,
          assertCurrent: context.assertCurrent,
          signal: context.signal,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Engine `fs/*` workspace and artifact file operations
  // ---------------------------------------------------------------------------

  private workspacePatterns(): string[] {
    try {
      const raw = kvGet('workspace.excludes', this.deps.configRoot);
      const parsed = typeof raw === 'string' && raw ? JSON.parse(raw) : [];
      const custom = Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string').map(s => s.trim()).filter(Boolean)
        : [];
      return [...BASE_WORKSPACE_EXCLUDES, ...custom];
    } catch {
      return [...BASE_WORKSPACE_EXCLUDES];
    }
  }

  private async engineMetadata(targetPath: string, signal?: AbortSignal): Promise<EngineFileMeta> {
    const res = object(await this.deps.requestEngine('fs/getMetadata', { path: targetPath }, signal));
    return {
      exists: res.exists === true,
      isFile: res.isFile === true,
      isDirectory: res.isDirectory === true,
      isSymlink: res.isSymlink === true,
      size: typeof res.size === 'number' ? res.size : 0,
      modifiedMs: typeof res.modifiedMs === 'number' ? res.modifiedMs : 0,
      canonicalPath: typeof res.canonicalPath === 'string' && res.canonicalPath ? res.canonicalPath : null,
    };
  }

  private async engineReadBytes(targetPath: string, offset: number, maxBytes: number, signal?: AbortSignal): Promise<{
    bytes: Buffer;
    size: number;
    modifiedMs: number;
    truncated: boolean;
  }> {
    const res = object(await this.deps.requestEngine('fs/readFile', {
      path: targetPath,
      offset,
      maxBytes,
    }, signal));
    return {
      bytes: Buffer.from(string(res.dataBase64), 'base64'),
      size: typeof res.size === 'number' ? res.size : 0,
      modifiedMs: typeof res.modifiedMs === 'number' ? res.modifiedMs : 0,
      truncated: res.truncated === true,
    };
  }

  private async checkedWorkspacePath(
    payload: JsonObject,
    preview: boolean,
    signal?: AbortSignal,
  ): Promise<{ root: string; scopeRoot: string; path: string; realPath: string; sessionId: string; meta: EngineFileMeta }> {
    const sessionId = string(payload.sessionId);
    const targetPath = string(payload.filePath);
    if (!sessionId) throw new Error(preview ? 'invalid path' : 'invalid sessionId');
    if (!targetPath || targetPath.includes('\0') || !isAbsolute(targetPath)) throw new Error('invalid path');
    const mediaDir = join(this.deps.configRoot, 'media');
    const pooledMediaCandidate = preview
      && Boolean(this.deps.mediaScope)
      && READONLY_EXTENSIONS.has(extname(targetPath).slice(1).toLowerCase())
      && pathInside(targetPath, mediaDir);
    const checkPooledMedia = async (): Promise<{ root: string; scopeRoot: string; path: string; realPath: string; sessionId: string; meta: EngineFileMeta }> => {
      const meta = await this.engineMetadata(targetPath, signal);
      if (!meta.exists || !meta.canonicalPath) throw new Error('file not found');
      const mediaMeta = await this.engineMetadata(mediaDir, signal).catch(() => null);
      if (!mediaMeta?.exists || !mediaMeta.canonicalPath || !pathInside(meta.canonicalPath, mediaMeta.canonicalPath)) {
        throw new Error('path outside preview scope');
      }
      if (!this.deps.mediaScope || !await this.deps.mediaScope(meta.canonicalPath, sessionId)) {
        throw new Error('path outside preview scope');
      }
      return { root: mediaMeta.canonicalPath, scopeRoot: mediaMeta.canonicalPath, path: resolve(targetPath), realPath: meta.canonicalPath, sessionId, meta };
    };
    let root: string;
    try {
      root = await this.deps.workspaces.sessionDirectory(sessionId);
    } catch (error) {
      if (pooledMediaCandidate) return checkPooledMedia();
      throw error;
    }
    if (root.startsWith('ssh://')) {
      if (pooledMediaCandidate) return checkPooledMedia();
      throw new IpcHandlerError('REMOTE_WORKSPACE', 'SSH workspace files are managed by the owning computer.');
    }
    const roots = [root, ...this.deps.workspaces.extraRoots(sessionId)];
    if (preview) {
      roots.push(join(this.deps.configRoot, 'uploads'));
      roots.push(join(this.deps.configRoot, 'pasted-text'));
      const visDir = sessionVisualizationsDir(this.deps.configRoot, sessionId);
      if (pathInside(targetPath, visDir)) roots.push(visDir);
    }
    const scopeError = preview ? 'path outside preview scope' : 'path outside session workspace';
    const allowed = roots.filter(candidate => pathInside(targetPath, candidate));
    let recordedOnly = false;
    const sharedMedia = preview && READONLY_EXTENSIONS.has(extname(targetPath).slice(1).toLowerCase())
      ? this.deps.mediaScope
      : undefined;
    if (!allowed.length && preview && this.deps.producedBySession?.(resolve(targetPath), sessionId)) {
      allowed.push(dirname(resolve(targetPath)));
      recordedOnly = true;
    }
    if (!allowed.length && !sharedMedia) throw new Error(scopeError);

    const meta = await this.engineMetadata(targetPath, signal);
    if (!meta.exists || !meta.canonicalPath) throw new Error('file not found');
    const realPath = meta.canonicalPath;

    if (recordedOnly && !this.deps.producedBySession?.(realPath, sessionId)) throw new Error(scopeError);
    if (sharedMedia) {
      if (!await sharedMedia(realPath, sessionId)) throw new Error(scopeError);
      return { root, scopeRoot: dirname(realPath), path: resolve(targetPath), realPath, sessionId, meta };
    }
    let scopeRoot: string | undefined;
    for (const candidate of allowed) {
      const candidateMeta = await this.engineMetadata(candidate, signal).catch(() => null);
      if (candidateMeta?.exists && candidateMeta.canonicalPath && pathInside(realPath, candidateMeta.canonicalPath)) {
        scopeRoot = candidate;
        break;
      }
    }
    if (!scopeRoot) throw new Error(scopeError);
    return { root, scopeRoot, path: resolve(targetPath), realPath, sessionId, meta };
  }

  private emitWorkspaceChanged(sessionId: string, events: Json[]): void {
    if (!this.closed) {
      this.deps.push('chat:event', { type: 'workspace:changed', sessionId, events });
    }
  }

  private async serializeWrite(key: string, operation: () => Promise<Json>): Promise<Json> {
    const previous = this.pendingWrites.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const chain = previous.then(() => gate);
    this.pendingWrites.set(key, chain);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.pendingWrites.get(key) === chain) this.pendingWrites.delete(key);
    }
  }

  private async workspaceList(payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    try {
      const sessionId = string(payload.sessionId);
      if (!sessionId) return { error: 'invalid sessionId' };
      const root = await this.deps.workspaces.sessionDirectory(sessionId);
      if (root.startsWith('ssh://')) return { error: 'SSH workspace unavailable over peer link' };
      const rootMeta = await this.engineMetadata(root, signal);
      if (!rootMeta.exists || !rootMeta.canonicalPath) return { error: 'workspace directory not found' };
      const extraCandidates = await Promise.all(
        this.deps.workspaces.extraRoots(sessionId).map(async p => {
          const m = await this.engineMetadata(p, signal).catch(() => null);
          return m?.exists && m.canonicalPath ? { path: p, real: m.canonicalPath } : null;
        }),
      );
      const roots = [
        { path: root, real: rootMeta.canonicalPath },
        ...extraCandidates.filter((item): item is { path: string; real: string } => item !== null),
      ];
      const patterns = this.workspacePatterns();
      const requested = string(payload.filePath);
      const checked = requested ? await this.checkedWorkspacePath(payload, false, signal) : null;
      const owner = checked ? roots.find(c => pathInside(checked.path, c.path)) ?? roots[0]! : roots[0]!;
      const directory = checked ? checked.path : root;
      const segments = relative(owner.path, directory).replaceAll('\\', '/').split('/').filter(Boolean);
      if (segments.some((_, idx) => workspaceExcluded(segments.slice(0, idx + 1).join('/'), patterns))) {
        return { error: 'directory is excluded' };
      }

      const scanOneLevel = async (dir: string, base: string, realBase: string): Promise<{
        tree: JsonObject[];
        childrenLoaded: boolean;
        truncated: boolean;
      }> => {
        const dirMeta = await this.engineMetadata(dir, signal);
        if (!dirMeta.exists || !dirMeta.canonicalPath || !pathInside(dirMeta.canonicalPath, realBase)) {
          return { tree: [], childrenLoaded: false, truncated: false };
        }
        const rawDir = object(await this.deps.requestEngine('fs/readDirectory', { path: dir }, signal));
        const rawEntries = Array.isArray(rawDir.entries) ? rawDir.entries : [];
        let scanned = 0;
        let truncated = false;
        const nodes: JsonObject[] = [];
        for (const rawEntry of rawEntries) {
          if (scanned >= 500) {
            truncated = true;
            break;
          }
          const entry = object(rawEntry);
          const name = string(entry.fileName);
          if (!name) continue;
          scanned++;
          const fullPath = join(dir, name);
          if (workspaceExcluded(relative(base, fullPath).replaceAll('\\', '/'), patterns)) continue;
          let isDir = entry.isDirectory === true;
          let isFile = entry.isFile === true;
          let size = typeof entry.size === 'number' ? entry.size : 0;
          let mtimeMs = typeof entry.modifiedMs === 'number' ? Math.floor(entry.modifiedMs) : 0;
          if (entry.isSymlink === true) {
            const targetMeta = await this.engineMetadata(fullPath, signal).catch(() => null);
            if (!targetMeta?.exists || !targetMeta.canonicalPath || !pathInside(targetMeta.canonicalPath, realBase)) continue;
            isDir = targetMeta.isDirectory;
            isFile = targetMeta.isFile;
            size = targetMeta.size;
            mtimeMs = Math.floor(targetMeta.modifiedMs);
          }
          if (isDir) {
            nodes.push({ name, path: fullPath, isDir: true, mtimeMs, children: [], childrenLoaded: false, truncated: false });
          } else if (isFile) {
            nodes.push({ name, path: fullPath, isDir: false, mtimeMs, size });
          }
        }
        nodes.sort((a, b) => Number(b.isDir) - Number(a.isDir) || string(a.name).toLowerCase().localeCompare(string(b.name).toLowerCase()));
        return { tree: nodes, childrenLoaded: true, truncated };
      };

      if (checked) {
        const scanned = await scanOneLevel(directory, owner.path, owner.real);
        return { root: owner.path, roots: roots.map(c => c.path), directory, ...scanned };
      }
      const tree: JsonObject[] = [];
      let truncated = false;
      for (const [index, candidate] of roots.entries()) {
        const result = await scanOneLevel(candidate.path, candidate.path, candidate.real);
        if (index === 0) {
          tree.push(...result.tree);
          truncated = result.truncated;
        } else {
          tree.push({
            name: basename(candidate.path),
            path: candidate.path,
            isDir: true,
            mtimeMs: 0,
            children: result.tree,
            childrenLoaded: result.childrenLoaded,
            truncated: result.truncated,
          });
        }
        truncated = truncated || result.truncated;
      }
      return { root, roots: roots.map(c => c.path), directory, tree, childrenLoaded: true, truncated };
    } catch (error) {
      return { error: toEngineError(error).message };
    }
  }

  private async workspaceWrite(payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    try {
      const checked = await this.checkedWorkspacePath(payload, true, signal);
      if (typeof payload.content !== 'string') return { error: 'invalid content' };
      const buffer = Buffer.from(payload.content, 'utf8');
      if (buffer.length > WRITE_LIMIT) return { error: 'file too large' };
      if (!checked.meta.isFile) return { error: 'not a file' };
      if (READONLY_EXTENSIONS.has(extname(checked.path).slice(1).toLowerCase()) || isOfficePreviewExtension(checked.path)) {
        return { error: 'file is preview-only' };
      }
      const validOptions = (payload.expectedMtimeMs == null || (typeof payload.expectedMtimeMs === 'number' && Number.isFinite(payload.expectedMtimeMs) && payload.expectedMtimeMs >= 0))
        && (payload.force == null || typeof payload.force === 'boolean');
      if (!validOptions) return { error: 'invalid write options' };

      return await this.serializeWrite(`engine:${checked.realPath}`, async (): Promise<Json> => {
        const currentMeta = await this.engineMetadata(checked.realPath, signal);
        if (!currentMeta.exists || !currentMeta.isFile) return { error: 'not a file' };
        if (currentMeta.size > 0) {
          const probe = await this.engineReadBytes(checked.realPath, 0, Math.min(currentMeta.size, 512), signal);
          if (decodeWorkspacePreview(probe.bytes).binary) return { error: 'file seems to be binary' };
        }
        if (payload.force !== true && typeof payload.expectedMtimeMs === 'number'
          && Math.abs(currentMeta.modifiedMs - payload.expectedMtimeMs) > 1) {
          const latest = await this.engineReadBytes(checked.realPath, 0, Math.min(currentMeta.size, WRITE_LIMIT), signal);
          return {
            ok: false,
            error: 'file changed on disk',
            conflict: true,
            content: decodeWorkspacePreview(latest.bytes).content,
            mtimeMs: currentMeta.modifiedMs,
            truncated: currentMeta.size > WRITE_LIMIT,
          };
        }
        await this.deps.requestEngine('fs/writeFile', {
          path: checked.realPath,
          dataBase64: buffer.toString('base64'),
          createParents: false,
        }, signal);
        const savedMeta = await this.engineMetadata(checked.realPath, signal);
        this.emitWorkspaceChanged(checked.sessionId, [{ kind: 'change', path: checked.path, isDir: false }]);
        return { ok: true, path: checked.path, mtimeMs: savedMeta.modifiedMs || currentMeta.modifiedMs };
      });
    } catch (error) {
      return { error: toEngineError(error).message };
    }
  }

  private async workspaceRename(payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    try {
      const checked = await this.checkedWorkspacePath(payload, false, signal);
      const name = string(payload.newName).trim();
      if (!validBasename(name)) return { error: 'invalid name' };
      if (resolve(checked.path) === resolve(checked.root)) return { error: 'path outside session workspace' };
      const target = join(dirname(checked.path), name);
      if (checked.path !== target) {
        const targetMeta = await this.engineMetadata(target, signal);
        if (targetMeta.exists && targetMeta.canonicalPath !== checked.realPath) {
          return { error: 'target already exists' };
        }
      }
      await this.deps.requestEngine('fs/rename', { fromPath: checked.path, toPath: target }, signal);
      this.emitWorkspaceChanged(checked.sessionId, [
        { kind: 'unlink', path: checked.path, isDir: checked.meta.isDirectory },
        { kind: 'add', path: target, isDir: checked.meta.isDirectory },
      ]);
      return { ok: true, path: target, name };
    } catch (error) {
      return { error: toEngineError(error).message };
    }
  }

  private async workspaceDelete(payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    try {
      const checked = await this.checkedWorkspacePath(payload, false, signal);
      if (resolve(checked.path) === resolve(checked.root)) return { error: 'cannot delete workspace root' };
      await this.deps.requestEngine('fs/remove', {
        path: checked.path,
        recursive: checked.meta.isDirectory,
        force: false,
      }, signal);
      this.emitWorkspaceChanged(checked.sessionId, [
        { kind: 'unlink', path: checked.path, isDir: checked.meta.isDirectory },
      ]);
      return { ok: true };
    } catch (error) {
      return { error: toEngineError(error).message };
    }
  }

  private async artifactRead(payload: JsonObject, signal?: AbortSignal): Promise<Json> {
    try {
      const checked = await this.checkedWorkspacePath(payload, true, signal);
      if (!checked.meta.isFile) return { error: 'not a file' };
      const family = isPdfPreviewExtension(checked.path) ? 'pdf' : officePreviewFamily(checked.path);
      if (family) {
        const officeWritable = family !== 'pdf' && isInPlaceWritableOfficeExtension(checked.path);
        const saveAsExt = family === 'pdf' ? 'pdf' : defaultOfficeSaveAsExtension(checked.path, family);
        const base = {
          filePath: checked.path,
          fileName: basename(checked.path),
          size: checked.meta.size,
          mtimeMs: checked.meta.modifiedMs,
          readonly: true,
          binary: false,
          encoding: family === 'pdf' ? 'pdf' : 'office',
          officeWritable,
          saveAsExt,
        };
        if (checked.meta.size > OFFICE_PREVIEW_MAX_BYTES) {
          return {
            ...base,
            officeWritable: false,
            truncated: false,
            content: '',
            office: { kind: 'error', family, code: 'too_large', maxBytes: OFFICE_PREVIEW_MAX_BYTES },
          };
        }
        const { bytes } = await this.engineReadBytes(checked.realPath, 0, Math.max(1, checked.meta.size), signal);
        const parsed = family === 'pdf' ? await parsePdfBuffer(bytes) : await parseOfficeBuffer(checked.path, bytes);
        const isErr = (parsed.office as { kind?: string }).kind === 'error';
        return {
          ...base,
          officeWritable: officeWritable && !isErr && !parsed.truncated,
          truncated: parsed.truncated,
          content: parsed.plainText,
          office: parsed.office as unknown as JsonObject,
        };
      }
      const { bytes, truncated: readTruncated } = await this.engineReadBytes(
        checked.realPath,
        0,
        Math.min(Math.max(1, checked.meta.size), PREVIEW_LIMIT),
        signal,
      );
      const sizeTruncated = checked.meta.size > PREVIEW_LIMIT || readTruncated;
      if (isTextSpreadsheetExtension(checked.path)) {
        const csvParsed = parseCsvTsvBuffer(checked.path, bytes);
        return {
          filePath: checked.path,
          fileName: basename(checked.path),
          size: checked.meta.size,
          mtimeMs: checked.meta.modifiedMs,
          truncated: sizeTruncated || csvParsed.truncated,
          readonly: sizeTruncated,
          content: csvParsed.text,
          binary: false,
          encoding: 'utf8',
          office: csvParsed.office as unknown as JsonObject,
          officeWritable: !sizeTruncated && !csvParsed.truncated,
          saveAsExt: extOfPath(checked.path),
        };
      }
      const preview = decodeWorkspacePreview(bytes);
      return {
        filePath: checked.path,
        fileName: basename(checked.path),
        size: checked.meta.size,
        mtimeMs: checked.meta.modifiedMs,
        truncated: sizeTruncated,
        readonly: sizeTruncated,
        ...preview,
      };
    } catch (error) {
      return { error: toEngineError(error).message };
    }
  }

  // ---------------------------------------------------------------------------
  // Engine `workspace/fileSearch*` operations
  // ---------------------------------------------------------------------------

  private async resolveConversationRoots(payload: JsonObject, signal?: AbortSignal): Promise<{ root: string; extraRoots: string[] }> {
    const sessionId = string(payload.sessionId);
    if (!sessionId) throw new IpcHandlerError('INVALID_SESSION', 'A conversation sessionId is required');
    const root = await this.deps.workspaces.sessionDirectory(sessionId).catch(() => sessionDir(sessionId, this.deps.configRoot));
    if (root.startsWith('ssh://')) {
      throw new IpcHandlerError('REMOTE_WORKSPACE', 'File search for a remote workspace runs through the remote_find and remote_grep tools.');
    }
    const rootMeta = await this.engineMetadata(root, signal);
    if (!rootMeta.exists || !rootMeta.canonicalPath) {
      throw new IpcHandlerError('INVALID_ROOT', 'Conversation workspace directory does not exist');
    }
    const extraRoots: string[] = [];
    for (const extra of this.deps.workspaces.extraRoots(sessionId)) {
      if (extra.startsWith('ssh://')) continue;
      const meta = await this.engineMetadata(extra, signal).catch(() => null);
      if (meta?.exists && meta.canonicalPath) extraRoots.push(meta.canonicalPath);
    }
    return { root: rootMeta.canonicalPath, extraRoots };
  }

  private async workspaceFileSearch(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const query = typeof payload.query === 'string' ? payload.query : '';
    const limit = typeof payload.limit === 'number' && Number.isFinite(payload.limit) ? Math.trunc(payload.limit) : 40;
    if (limit < -2147483648 || limit > 2147483647) {
      throw new IpcHandlerError('INVALID_LIMIT', 'File-search limit exceeds the supported integer range');
    }
    const roots = await this.resolveConversationRoots(payload, signal);
    const includeMeta = payload.includeMeta === true;
    const hits: Array<{ rel: string; name: string; isDir: boolean }> = [];
    let truncated = false;
    for (const [index, root] of [roots.root, ...(limit < 0 ? [] : roots.extraRoots)].entries()) {
      if (limit >= 0 && hits.length >= limit) break;
      const res = object(await this.deps.requestEngine('workspace/fileSearch', {
        roots: [root],
        query,
        limit: limit < 0 ? limit : limit - hits.length,
      }, signal));
      if (res.truncated === true) truncated = true;
      const rows = Array.isArray(res.hits) ? res.hits : [];
      for (const rawHit of rows) {
        const hit = object(rawHit);
        const rel = string(hit.rel);
        hits.push({
          rel: index === 0 ? rel : join(root, rel),
          name: string(hit.name),
          isDir: hit.isDir === true,
        });
      }
    }
    if (includeMeta) return { hits, truncated, timedOut: false };
    return hits;
  }

  private async workspaceFileSearchSessionStart(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const roots = await this.resolveConversationRoots(payload, signal);
    const sessionRoots = [roots.root, ...roots.extraRoots];
    const res = object(await this.deps.requestEngine('workspace/fileSearchSessionStart', {
      roots: sessionRoots,
      ownerTag: lease.ownerTag,
    }, signal));
    const searchSessionId = string(res.searchSessionId) || string(res.sessionId);
    return {
      sessionId: searchSessionId,
      roots: Array.isArray(res.roots) ? (res.roots as Json[]) : sessionRoots,
      scanned: typeof res.scanned === 'number' ? res.scanned : 0,
      truncated: res.truncated === true,
    };
  }

  private async workspaceFileSearchSessionQuery(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const searchSessionId = string(payload.sessionId);
    if (!searchSessionId) {
      throw new IpcHandlerError('INVALID_SESSION', 'A search-session query needs a sessionId');
    }
    const query = typeof payload.query === 'string' ? payload.query : '';
    const limit = typeof payload.limit === 'number' && Number.isFinite(payload.limit) ? Math.trunc(payload.limit) : 40;
    if (limit < -2147483648 || limit > 2147483647) {
      throw new IpcHandlerError('INVALID_LIMIT', 'File-search limit exceeds the supported integer range');
    }
    const res = object(await this.deps.requestEngine('workspace/fileSearchSessionQuery', {
      searchSessionId,
      query,
      limit,
      ownerTag: lease.ownerTag,
    }, signal));
    const rows = Array.isArray(res.hits) ? res.hits : [];
    return rows.map(rawHit => {
      const hit = object(rawHit);
      return { rel: string(hit.rel), name: string(hit.name), isDir: hit.isDir === true };
    });
  }

  private async workspaceFileSearchSessionStop(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const searchSessionId = string(payload.sessionId);
    if (!searchSessionId) return { ok: true };
    await this.deps.requestEngine('workspace/fileSearchSessionStop', {
      searchSessionId,
      ownerTag: lease.ownerTag,
    }, signal);
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // Engine `process/*` interactive PTY operations
  // ---------------------------------------------------------------------------

  private async resolveTerminalCwd(payload: JsonObject, signal?: AbortSignal): Promise<string> {
    const roots = await this.resolveConversationRoots(payload, signal);
    const allowedRoots = [roots.root, ...roots.extraRoots];
    const requested = string(payload.cwd).trim();
    if (!requested) return roots.root;
    if (requested.startsWith('ssh://')) {
      throw new IpcHandlerError('REMOTE_WORKSPACE', 'The terminal runs on the owning computer; SSH workspaces use remote_exec.');
    }
    if (!isAbsolute(requested) || requested.includes('\0')) {
      throw new IpcHandlerError('INVALID_CWD', 'Terminal cwd must be an absolute path inside the conversation workspace');
    }
    const meta = await this.engineMetadata(requested, signal);
    if (!meta.exists || !meta.isDirectory || !meta.canonicalPath) {
      throw new IpcHandlerError('INVALID_CWD', 'Terminal cwd does not exist');
    }
    if (!allowedRoots.some(candidate => pathInside(meta.canonicalPath!, candidate))) {
      throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'Terminal cwd is outside the conversation workspace');
    }
    return meta.canonicalPath;
  }

  private defaultShell(): { command: string; args: string[] } {
    if (process.platform === 'win32') {
      return { command: process.env.COMSPEC || 'cmd.exe', args: [] };
    }
    const configured = process.env.SHELL;
    const command = configured && !configured.includes('\0') && existsSync(configured)
      ? configured
      : existsSync('/bin/zsh')
        ? '/bin/zsh'
        : existsSync('/bin/bash')
          ? '/bin/bash'
          : '/bin/sh';
    const args = basename(command).includes('sh') ? ['-l'] : [];
    return { command, args };
  }

  private ownedTerminal(id: string, lease: RemoteLease): RemoteTerminalRecord | undefined {
    const record = this.terminals.get(id);
    if (record && record.ownerTag !== lease.ownerTag) {
      throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'Terminal belongs to another caller');
    }
    return record;
  }

  private async terminalStart(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const id = string(payload.id).trim();
    if (!id || !/^[A-Za-z0-9._:-]{1,128}$/u.test(id)) {
      return { ok: false, error: 'INVALID_ID: terminal id is required' };
    }
    const existing = this.ownedTerminal(id, lease);
    if (existing) {
      return existing.closing
        ? { ok: false, error: 'Terminal is closing' }
        : { ok: true, id, cwd: string(payload.cwd), shell: '' };
    }
    if (this.terminals.size >= 16) {
      return { ok: false, error: 'BUSY: at most 16 terminals may be pending or running' };
    }
    const record: RemoteTerminalRecord = {
      id,
      senderId: lease.senderId,
      ownerTag: lease.ownerTag,
      resourceId: `pty:${randomUUID()}`,
      decoder: new StringDecoder('utf8'),
      closing: false,
      writes: Promise.resolve(),
      pendingWrites: 0,
    };
    this.terminals.set(id, record);
    try {
      const cwd = await this.resolveTerminalCwd(payload, signal);
      const { command, args } = this.defaultShell();
      const cols = clampDimension(payload.cols, 80, 20, 400);
      const rows = clampDimension(payload.rows, 24, 4, 120);
      const res = object(await this.deps.requestEngine('process/spawn', {
        processId: id,
        ownerTag: lease.ownerTag,
        command,
        args,
        cwd,
        env: {
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          PWD: cwd,
        },
        tty: true,
        cols,
        rows,
      }, signal));
      return {
        ok: true,
        id,
        cwd: string(res.cwd) || cwd,
        shell: string(res.shell) || command,
      };
    } catch (error) {
      if (this.terminals.get(id) === record) this.terminals.delete(id);
      return { ok: false, error: toEngineError(error).message };
    }
  }

  private async terminalWrite(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const id = string(payload.id);
    const record = this.ownedTerminal(id, lease);
    if (!record || record.closing) return { ok: false, error: 'Terminal not found or closing' };
    const data = typeof payload.data === 'string' ? payload.data : '';
    if (Buffer.byteLength(data) > 1024 * 1024) return { ok: false, error: 'Terminal paste exceeds 1 MiB' };
    if (record.pendingWrites >= 8) return { ok: false, error: 'BACKPRESSURE: terminal input queue is full' };
    record.pendingWrites++;
    const writeOp = record.writes.then(async () => {
      const bytes = Buffer.from(data, 'utf8');
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        if (record.closing) throw new Error('CLOSED: terminal paste was interrupted');
        const slice = bytes.subarray(offset, offset + 64 * 1024);
        await this.deps.requestEngine('process/writeStdin', {
          processId: id,
          ownerTag: lease.ownerTag,
          dataBase64: slice.toString('base64'),
        }, signal);
      }
    });
    record.writes = writeOp.catch(() => undefined);
    try {
      await writeOp;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: toEngineError(error).message };
    } finally {
      record.pendingWrites--;
    }
  }

  private async terminalResize(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const id = string(payload.id);
    const record = this.ownedTerminal(id, lease);
    if (!record || record.closing) return { ok: false, error: 'Terminal not found or closing' };
    try {
      const cols = clampDimension(payload.cols, 80, 20, 400);
      const rows = clampDimension(payload.rows, 24, 4, 120);
      await this.deps.requestEngine('process/resizePty', {
        processId: id,
        ownerTag: lease.ownerTag,
        cols,
        rows,
      }, signal);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: toEngineError(error).message };
    }
  }

  private async terminalKill(payload: JsonObject, lease: RemoteLease, signal?: AbortSignal): Promise<Json> {
    const id = string(payload.id);
    const record = this.ownedTerminal(id, lease);
    if (!record) return { ok: true };
    record.closing = true;
    this.terminals.delete(id);
    try {
      await this.deps.requestEngine('process/kill', {
        processId: id,
        ownerTag: lease.ownerTag,
      }, signal);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: toEngineError(error).message };
    }
  }

  private async handleProcessOutput(params: JsonObject): Promise<void> {
    const id = string(params.processId);
    const record = this.terminals.get(id);
    if (!record) return;
    const lease = this.leases.get(record.senderId);
    if (!lease || lease.closed) return;
    const chunk = Buffer.from(string(params.dataBase64), 'base64');
    const data = record.decoder.write(chunk);
    if (!data) return;
    const sequence = typeof params.sequence === 'number' ? params.sequence : 0;
    try {
      await lease.deliver('terminal:data', {
        id,
        data,
        resourceId: record.resourceId,
        sequence,
      });
    } catch (error) {
      this.deps.log?.('remote-terminal-output', error instanceof Error ? error.message : String(error));
    }
  }

  private async handleProcessExited(params: JsonObject): Promise<void> {
    const id = string(params.processId);
    const record = this.terminals.get(id);
    if (!record) return;
    this.terminals.delete(id);
    const lease = this.leases.get(record.senderId);
    if (!lease || lease.closed) return;
    const sequence = typeof params.sequence === 'number' ? params.sequence : 0;
    const tail = record.decoder.end();
    try {
      if (tail) {
        await lease.deliver('terminal:data', {
          id,
          data: tail,
          resourceId: record.resourceId,
          sequence,
        });
      }
      const exitCode = typeof params.exitCode === 'number' ? params.exitCode : null;
      const signalName = typeof params.signal === 'string' ? params.signal : null;
      const errText = string(params.error);
      await lease.deliver('terminal:exit', {
        id,
        exitCode,
        signal: signalName,
        resourceId: record.resourceId,
        sequence,
        ...(errText ? { error: errText } : {}),
        outputComplete: params.outputComplete !== false,
      });
    } catch (error) {
      this.deps.log?.('remote-terminal-exit', error instanceof Error ? error.message : String(error));
    }
  }
}
