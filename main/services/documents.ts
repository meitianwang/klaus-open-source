import { constants } from 'node:fs';
import { lstat, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import { pathInside } from './workspaces';
import { isSpecialLocalPath } from './windows-file-target';
import {
  inspectMemoryIndexBudget,
  isMemoryIndexPath,
} from '../../contracts/memory-index-budget';
import { errorMessage, string, type JsonObject } from './service-types';

const MEMORY_LIMIT = 256 * 1024, SPEC_LIMIT = 8 * 1024 * 1024;
export interface DocumentOptions {
  configRoot: string;
  withFiles(paths: string[], work: () => Promise<Json>): Promise<Json>;
  openPath(path: string): Promise<void>;
  openMemoryWindow(path: string): Promise<void>;
  chooseSpecExportPath(name: string): Promise<string | undefined>;
  /** List a live session's project roots and explicitly owned plans. */
  specScope?(sessionId: string): Promise<{ roots: string[]; plans: string[] }>;
}

/** Bounded readers and explicitly chosen exports; engine memory remains engine-owned. */
export class DocumentService {
  private readonly root: string;
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  constructor(private readonly options: DocumentOptions) { this.root = resolve(options.configRoot); }
  private active(): void { if (this.closed) throw new IpcHandlerError('SERVICE_CLOSED', 'Document operations are closing'); }
  private track(work: () => Promise<Json>): Promise<Json> {
    this.active();
    const action = Promise.resolve().then(() => { this.active(); return work(); });
    this.pending.add(action); void action.finally(() => this.pending.delete(action)).catch(() => {}); return action;
  }
  private withDocument(
    input: string,
    operation: 'memory' | 'spec-read' | 'spec-open' | 'spec-save',
    work: (input: string) => Promise<Json>,
  ): Promise<Json> {
    return this.track(async () => {
      // A lease can resolve paths before the document scope check runs.
      if (isSpecialLocalPath(input)) {
        const error = operation === 'memory' ? 'invalid-path' : 'invalid spec path';
        return operation === 'spec-read' ? { error } : { ok: false, error };
      }
      return this.options.withFiles([operation === 'memory' ? this.root : input], () => work(input));
    });
  }
  private async candidateMemoryRoot(target: string, base: string): Promise<string | undefined> {
    if (!pathInside(target, base)) return undefined;
    const parts = relative(base, target).split(/[/\\]/).filter(Boolean);
    if (parts[0] === 'agent-memory') return join(base, 'agent-memory');
    const projectName = parts[1];
    if (parts[0] === 'projects' && projectName && parts[2] === 'memory') {
      const project = join(base, 'projects', projectName);
      try {
        if ((await lstat(project)).isDirectory()) return join(project, 'memory');
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
    return undefined;
  }
  private async memoryPath(input: string): Promise<string> {
    if (!input || input.includes('\0')) throw new Error('invalid-path');
    const target = resolve(this.root, input);
    let allowedRoot = await this.candidateMemoryRoot(target, this.root);
    if (!allowedRoot) {
      const canonicalConfig = await realpath(this.root).catch((error: NodeJS.ErrnoException) => {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code ?? '')) throw error;
        return undefined;
      });
      if (canonicalConfig && canonicalConfig !== this.root) {
        allowedRoot = await this.candidateMemoryRoot(target, canonicalConfig);
      }
    }
    if (!allowedRoot) throw new Error('path-escape');
    // Keep stat's missing-file error shape while separately verifying symlink scope.
    const info = await stat(target); if (!info.isFile()) throw new Error('not-a-file');
    const actual = await realpath(target), config = await realpath(this.root);
    const actualRoot = await realpath(allowedRoot);
    if (pathInside(actualRoot, config) && pathInside(actual, actualRoot)) return actual;
    throw new Error('path-escape');
  }
  private async specPath(input: string, sessionId?: string): Promise<string> {
    if (!input || input.includes('\0') || !isAbsolute(input) || !input.endsWith('.md')) throw new Error('invalid spec path');
    const target = resolve(input), parent = dirname(target), global = join(this.root, 'plans');
    const actualGlobal = await realpath(global).catch(() => '');
    const isGlobal = parent === global || parent === actualGlobal;
    const projectSpecs = basename(parent) === 'specs' && basename(dirname(parent)) === '.klaus';
    if (!isGlobal && !projectSpecs) throw new Error('not a spec document');
    let info;
    try { info = await stat(target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('spec document is missing'); throw error;
    }
    if (!info.isFile()) throw new Error('not a spec document');
    const actual = await realpath(target), actualParent = await realpath(parent);
    const expectedParent = isGlobal ? join(await realpath(this.root), 'plans')
      : join(await realpath(dirname(dirname(parent))), '.klaus', 'specs');
    if (actualParent !== expectedParent || !pathInside(actual, actualParent)) throw new Error('spec path escapes its document directory');
    if (sessionId) {
      if (!this.options.specScope) throw new Error('Scoped Spec documents are unavailable on this computer');
      const scope = await this.options.specScope(sessionId);
      const resolveOwned = (path: string) => isSpecialLocalPath(path) ? '' : realpath(path).catch(() => '');
      if (isGlobal) {
        const plans = await Promise.all(scope.plans.map(resolveOwned));
        if (!plans.includes(actual)) throw new Error('This plan does not belong to the selected conversation');
      } else {
        const roots = await Promise.all(scope.roots.map(resolveOwned));
        const project = await realpath(dirname(dirname(parent)));
        if (!roots.some(root => root && pathInside(project, root))) throw new Error('This Spec document is outside the selected conversation');
      }
    }
    return actual;
  }
  private async bytes(path: string, limit: number): Promise<{ bytes: Buffer; size: number }> {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat(); if (!info.isFile()) throw new Error('not-a-file');
      const bytes = Buffer.alloc(Math.min(limit, info.size)); let offset = 0;
      while (offset < bytes.length) { const read = await file.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead; }
      const after = await file.stat();
      if (offset !== bytes.length || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error('The document changed while it was being read');
      return { bytes: bytes.subarray(0, offset), size: info.size };
    } finally { await file.close(); }
  }
  readMemory(payload: JsonObject): Promise<Json> {
    return this.withDocument(string(payload.relPath) || string(payload.filePath), 'memory', async (input): Promise<Json> => {
      try {
        const path = await this.memoryPath(input);
        const { bytes, size } = await this.bytes(path, MEMORY_LIMIT); this.active();
        const content = bytes.toString('utf8');
        const indexBudget = isMemoryIndexPath(path) ? inspectMemoryIndexBudget(content, size) : undefined;
        return {
          ok: true,
          content,
          truncated: size > MEMORY_LIMIT,
          size,
          ...(payload.includePath === true ? { filePath: path } : {}),
          ...(indexBudget ? { indexBudget: { ...indexBudget } } : {}),
        };
      } catch (error) { return { ok: false, error: errorMessage(error) }; }
    });
  }
  openMemory(payload: JsonObject): Promise<Json> {
    return this.withDocument(string(payload.filePath), 'memory', async (input): Promise<Json> => {
      try { const path = await this.memoryPath(input); this.active(); await this.options.openMemoryWindow(path); return { ok: true }; }
      catch (error) { return { ok: false, error: errorMessage(error) }; }
    });
  }
  revealMemory(): Promise<Json> {
    return this.track(async (): Promise<Json> => {
      try { await this.options.openPath(this.root); return { ok: true, dir: this.root }; }
      catch (error) { return { ok: false, error: errorMessage(error) }; }
    });
  }
  readSpec(payload: JsonObject, assertCurrent?: () => void): Promise<Json> {
    return this.withDocument(string(payload.path), 'spec-read', async (input): Promise<Json> => {
      try {
        assertCurrent?.();
        const path = await this.specPath(input, string(payload.sessionId) || undefined), { bytes, size } = await this.bytes(path, SPEC_LIMIT + 1);
        if (size > SPEC_LIMIT || bytes.length > SPEC_LIMIT) throw new Error('Spec document exceeds the 8 MiB limit');
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        if (string(payload.sessionId) && await this.specPath(input, string(payload.sessionId)) !== path) throw new Error('The Spec document changed while it was being read');
        this.active(); assertCurrent?.();
        return { content, revision: createHash('sha256').update(bytes).digest('hex') };
      } catch (error) { return { error: errorMessage(error) }; }
    });
  }
  openSpec(payload: JsonObject, assertCurrent?: () => void, remote = false): Promise<Json> {
    if (remote) return this.readSpec(payload, assertCurrent).then((result): Json => {
      const value = result as JsonObject;
      return value.error ? { ok: false, error: value.error } : { ok: true, path: string(payload.path), ...value };
    });
    return this.withDocument(string(payload.path), 'spec-open', async (input): Promise<Json> => {
      try { const path = await this.specPath(input, string(payload.sessionId) || undefined); this.active(); assertCurrent?.(); await this.options.openPath(path); return { ok: true }; }
      catch (error) { return { ok: false, error: errorMessage(error) }; }
    });
  }
  saveSpec(payload: JsonObject, assertCurrent?: () => void): Promise<Json> {
    if (payload.path !== undefined || payload.sessionId !== undefined) return this.writeSpec(payload, assertCurrent);
    return this.track(async (): Promise<Json> => {
      try {
        if (typeof payload.content !== 'string') throw new Error('missing Spec content');
        const content = payload.content; if (Buffer.byteLength(content) > SPEC_LIMIT) throw new Error('Spec document exceeds the 8 MiB limit');
        const suggested = string(payload.name) || 'spec.md';
        if (isSpecialLocalPath(suggested)) throw new Error('invalid spec path');
        const rawName = basename(suggested).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 200) || 'spec.md';
        const name = rawName.endsWith('.md') ? rawName : rawName + '.md';
        if (isSpecialLocalPath(name)) throw new Error('invalid spec path');
        const path = await this.options.chooseSpecExportPath(name); this.active();
        if (!path) return { ok: false, canceled: true };
        if (!isAbsolute(path) || path.includes('\0') || isSpecialLocalPath(path)) throw new Error('The save dialog returned an invalid path');
        return await this.options.withFiles([path], async () => {
          const temporary = join(dirname(path), `.klaus-spec-${randomUUID()}.tmp`);
          try { this.active(); await writeFile(temporary, content, { flag: 'wx', mode: 0o600 }); this.active(); await rename(temporary, path); }
          finally { await rm(temporary, { force: true }); }
          return { ok: true, path };
        });
      } catch (error) { return { ok: false, error: errorMessage(error) }; }
    });
  }
  /** Scoped edits use a revision, and never invoke a native dialog on another host. */
  private writeSpec(payload: JsonObject, assertCurrent?: () => void): Promise<Json> {
    return this.withDocument(string(payload.path), 'spec-save', async (input): Promise<Json> => {
      try {
        if (!string(payload.sessionId) || typeof payload.content !== 'string' || !/^[a-f0-9]{64}$/.test(string(payload.revision))) throw new Error('A conversation, document and current revision are required');
        if (Buffer.byteLength(payload.content) > SPEC_LIMIT) throw new Error('Spec document exceeds the 8 MiB limit');
        assertCurrent?.();
        const path = await this.specPath(input, string(payload.sessionId));
        const current = await this.bytes(path, SPEC_LIMIT + 1);
        if (createHash('sha256').update(current.bytes).digest('hex') !== payload.revision) throw new Error('The Spec document changed; reload it before saving');
        const temporary = join(dirname(path), `.klaus-spec-${randomUUID()}.tmp`);
        try {
          this.active(); assertCurrent?.();
          await writeFile(temporary, payload.content, { flag: 'wx', mode: 0o600 });
          const checked = await this.specPath(input, string(payload.sessionId));
          const latest = await this.bytes(checked, SPEC_LIMIT + 1);
          if (checked !== path || createHash('sha256').update(latest.bytes).digest('hex') !== payload.revision) throw new Error('The Spec document changed; reload it before saving');
          this.active(); assertCurrent?.(); await rename(temporary, path);
        } finally { await rm(temporary, { force: true }); }
        return { ok: true, path, revision: createHash('sha256').update(payload.content).digest('hex') };
      } catch (error) { return { ok: false, error: errorMessage(error) }; }
    });
  }
  async close(deadlineMs = 5000): Promise<void> {
    this.closed = true; let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Document operations did not finish before the shutdown deadline')), deadlineMs); }),
    ]); } finally { if (timer) clearTimeout(timer); }
  }
}
