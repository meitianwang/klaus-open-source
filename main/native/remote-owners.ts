import { isAbsolute, relative, sep } from 'node:path';
import type { Json } from '../ipc/contract';
import { IpcHandlerError, type HandlerContext } from '../ipc/registry';

export interface DesktopNativeTransport {
  attach(sink: (channel: string, value: Json) => Promise<void>): number;
  detach(senderId: number): Promise<void>;
}

/** Negative sender IDs isolate each remote desktop client lease from positive Electron webContents IDs. */
export class RemoteNativeOwners implements DesktopNativeTransport {
  private nextId = -1;
  private closed = false;
  private readonly owners = new Map<number, (channel: string, value: Json) => Promise<void>>();

  constructor(private readonly deps: {
    attach(ownerId: number): void;
    detach(ownerId: number): Promise<{ complete: boolean }>;
    searchRoots?(sessionId: string): Promise<{ root: string; extraRoots: string[] }>;
    canonical(path: string): Promise<string>;
  }) {}

  attach(sink: (channel: string, value: Json) => Promise<void>): number {
    if (this.closed) throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'Native resources are shutting down');
    const id = this.nextId--;
    this.owners.set(id, sink);
    this.deps.attach(id);
    return id;
  }

  owns(id: number): boolean {
    return !this.closed && id < 0 && this.owners.has(id);
  }

  assert(context: HandlerContext): void {
    if (!this.owns(context.senderId) || context.role !== 'mobile') {
      throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'This remote client does not own native workspace resources');
    }
  }

  async searchRoots(context: HandlerContext, payload: Record<string, Json>): Promise<{ root: string; extraRoots: string[] }> {
    this.assert(context);
    const id = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!id || !this.deps.searchRoots) {
      throw new IpcHandlerError('BAD_REQUEST', 'A conversation is required for remote workspace resources');
    }
    const roots = await this.deps.searchRoots(id);
    this.assert(context);
    if ([roots.root, ...roots.extraRoots].some(root => root.startsWith('ssh://'))) {
      throw new IpcHandlerError(
        'REMOTE_WORKSPACE',
        context.channel.startsWith('terminal:')
          ? 'The terminal runs on this computer; this chat’s workspace is on another machine. Use remote_exec for remote commands.'
          : 'File search for a remote workspace runs through the remote_find and remote_grep tools.',
      );
    }
    return roots;
  }

  async terminalDirectory(context: HandlerContext, payload: Record<string, Json>): Promise<string> {
    const roots = await this.searchRoots(context, payload);
    const requested = payload.cwd === undefined || payload.cwd === '' ? roots.root : payload.cwd;
    if (typeof requested !== 'string' || !isAbsolute(requested) || requested.includes('\0')) {
      throw new IpcHandlerError('INVALID_CWD', 'The remote terminal requires an absolute workspace directory');
    }
    const [cwd, allowed] = await Promise.all([
      this.deps.canonical(requested),
      Promise.all([roots.root, ...roots.extraRoots].map(root => this.deps.canonical(root))),
    ]);
    this.assert(context);
    const insideAllowed = allowed.some(root => {
      const rel = relative(root, cwd);
      return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
    });
    if (!insideAllowed) {
      throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'The terminal directory is outside this conversation workspace');
    }
    return cwd;
  }

  deliver(id: number, channel: string, value: Json): Promise<void> {
    const sink = this.owners.get(id);
    if (!this.owns(id) || !sink) {
      return Promise.reject(new IpcHandlerError('RESOURCE_NOT_OWNED', 'The remote terminal owner was revoked'));
    }
    return sink(channel, value);
  }

  async detach(id: number): Promise<void> {
    if (!this.owners.delete(id)) return;
    await this.deps.detach(id);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.owners.keys()].map(id => this.detach(id)));
  }
}
