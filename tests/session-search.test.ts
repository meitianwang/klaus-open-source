// Cross-session full-text search host IPC and SessionService contract tests.

process.env.KLAUS_TEST = '1';

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { assert, assertDeepEqual, assertEqual, assertRejects, Harness } from './harness';
import { HostState } from '../main/services/host-state';
import { SessionService, type EngineAttacherLike, type EngineClientLike } from '../main/sessions/service';
import type { RpcRequestOptions } from '../main/engine/request-scheduler';
import type { Json } from '../main/ipc/contract';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerSessionHandlers } from '../main/ipc/handlers/sessions';
import { WorkspaceStore } from '../main/services/workspaces';
import type { SessionEventPump } from '../main/sessions/events';
import { withSettingsDb } from '../main/services/settings';

const h = new Harness();
const roots: string[] = [];

interface Call { method: string; params: Json; options?: RpcRequestOptions }

class SearchClient extends EventEmitter implements EngineClientLike {
  readonly calls: Call[] = [];
  closed = false;
  handler: (method: string, params: Json) => Promise<unknown> | unknown = async () => ({ items: [], hasMore: false });

  isClosed(): boolean { return this.closed; }

  async requestWithTimeout(method: string, params: Json, _timeoutMs?: number, options?: RpcRequestOptions): Promise<unknown> {
    this.calls.push({ method, params, options });
    return await this.handler(method, params);
  }
}

function makeService(client: SearchClient, opts?: { privateIds?: Set<string> }) {
  const root = mkdtempSync(join(tmpdir(), 'klaus-session-search-'));
  roots.push(root);
  const state = new HostState();
  const workspaces = new WorkspaceStore({
    configRoot: root,
    onSessionWorkdirChanged: () => {},
    push: () => {},
    pickDirectory: async () => null,
  });
  const manager: EngineAttacherLike = {
    attach: async () => ({ client, generation: 1 }),
    shutdownAll: async () => { client.closed = true; },
  };
  const service = new SessionService({
    manager,
    state,
    workspaces,
    spawnOptions: () => ({ command: '/bin/true', args: [], env: [] }),
    pushChatEvents: () => {},
    configRoot: root,
    isPrivateThread: (id: string) => opts?.privateIds?.has(id) ?? false,
  });
  return { root, state, workspaces, service };
}

h.test('session:search forwards archive scopes, isolates private threads, and preserves messageUuid', async () => {
  const client = new SearchClient();
  client.handler = (method, params) => {
    assertEqual(method, 'engine/searchSessions', 'search method name');
    const p = params as Record<string, Json>;
    assertEqual(p.query, 'token refresh', 'trimmed query');
    assertEqual(p.includeArchived, true, 'all archive scope forwards includeArchived');
    assertEqual(p.operationId, 'op-1', 'operationId forwarded');
    return {
      hasMore: true,
      items: [
        {
          thread: { id: 'sess-visible', createdAt: 100, updatedAt: 200, cwd: '/ws/alpha', model: 'm', title: 'Auth flow', archived: false },
          role: 'assistant',
          snippet: '…updated token refresh retry…',
          matches: 3,
          messageUuid: 'msg-42',
        },
        {
          thread: { id: 'sess-private', createdAt: 110, updatedAt: 210, cwd: '/ws/alpha', model: 'm', title: 'Hidden', archived: false },
          role: 'user',
          snippet: '…secret token refresh…',
          matches: 1,
          messageUuid: 'msg-99',
        },
        {
          thread: { id: 'sess-archived', createdAt: 90, updatedAt: 190, cwd: '/ws/beta', model: 'm', title: 'Old auth', archived: true },
          role: 'user',
          snippet: '…archived token refresh…',
          matches: 2,
          messageUuid: 'msg-7',
        },
      ],
    };
  };
  const { service } = makeService(client, { privateIds: new Set(['sess-private']) });
  const res = await service.searchSessions({
    query: '  token refresh  ',
    archiveScope: 'all',
    limit: 20,
    operationId: 'op-1',
  });
  assertEqual(res.hasMore, true, 'hasMore preserved');
  assertEqual(res.items.length, 2, 'private thread filtered out');
  assertEqual(res.items[0]!.session.id, 'sess-visible', 'first visible hit');
  assertEqual(res.items[0]!.role, 'assistant', 'hit role');
  assertEqual(res.items[0]!.matches, 3, 'hit matches');
  assertEqual(res.items[0]!.messageUuid, 'msg-42', 'messageUuid preserved');
  assertEqual(res.items[1]!.session.id, 'sess-archived', 'archived hit included');
  assertEqual(res.items[1]!.session.archived, true, 'archived flag preserved');
});

h.test('session:search resolves workspace worktrees and forwards ssh:// local project scopes', async () => {
  const client = new SearchClient();
  const { root, service } = makeService(client);
  withSettingsDb(root, db => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS session_workspaces (session_id TEXT PRIMARY KEY, workspace_id TEXT);
      CREATE TABLE IF NOT EXISTS session_workdirs (session_id TEXT PRIMARY KEY, workdir TEXT);
      CREATE TABLE IF NOT EXISTS managed_worktree_origins (path TEXT PRIMARY KEY, repo_root TEXT);
    `);
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      'workspace.groups',
      JSON.stringify([{ id: 'ws-1', name: 'Alpha', roots: ['/repos/alpha'] }]),
    );
    db.prepare('INSERT OR REPLACE INTO session_workspaces (session_id, workspace_id) VALUES (?, ?)').run('sess-wt', 'ws-1');
    db.prepare('INSERT OR REPLACE INTO session_workdirs (session_id, workdir) VALUES (?, ?)').run('sess-wt', '/tmp/wt-alpha');
    db.prepare('INSERT OR REPLACE INTO managed_worktree_origins (path, repo_root) VALUES (?, ?)').run('/tmp/wt-alpha', '/repos/alpha');
  });

  // SSH project root rollouts live locally and are forwarded to engine/searchSessions via workspacePaths.
  client.handler = (_method, params) => {
    const p = params as Record<string, Json>;
    const paths = p.workspacePaths as string[];
    assert(Array.isArray(paths) && paths.includes('ssh://devbox/repo'), `expected ssh:// root in workspacePaths: ${JSON.stringify(paths)}`);
    return {
      hasMore: false,
      complete: true,
      backend: 'scan',
      indexState: 'none',
      items: [
        {
          thread: { id: 'sess-ssh', createdAt: 100, updatedAt: 200, cwd: 'ssh://devbox/repo', model: 'm', title: 'SSH work', archived: false },
          role: 'assistant',
          snippet: 'needle over ssh',
          highlightSpans: [{ start: 0, end: 6 }],
          matches: 1,
          turnId: 'turn-ssh-1',
          messageUuid: 'msg-ssh-1',
          isArchived: false,
        },
      ],
    };
  };
  const remoteRes = await service.searchSessions({ query: 'needle', projectRoot: 'ssh://devbox/repo' });
  assertEqual(remoteRes.items.length, 1, 'ssh scope returns local ssh rollout hit');
  assertEqual(remoteRes.items[0]!.turnId, 'turn-ssh-1', 'turnId preserved');
  assertDeepEqual(remoteRes.items[0]!.highlightSpans, [{ start: 0, end: 6 }], 'highlightSpans preserved');

  client.handler = (_method, params) => {
    const p = params as Record<string, Json>;
    const paths = p.workspacePaths as string[];
    assert(
      Array.isArray(paths) && paths.includes('/repos/alpha') && paths.includes('/tmp/wt-alpha'),
      `expected workspace roots + worktree in workspacePaths: ${JSON.stringify(paths)}`,
    );
    return {
      hasMore: false,
      complete: true,
      backend: 'scan',
      indexState: 'none',
      items: [
        {
          thread: { id: 'sess-wt', createdAt: 100, updatedAt: 200, cwd: '/tmp/wt-alpha', model: 'm', title: 'Worktree fix', archived: false },
          role: 'user',
          snippet: 'needle in worktree',
          matches: 1,
        },
        {
          thread: { id: 'sess-other', createdAt: 90, updatedAt: 190, cwd: '/repos/other', model: 'm', title: 'Other repo', archived: false },
          role: 'user',
          snippet: 'needle in other',
          matches: 1,
        },
      ],
    };
  };

  const res = await service.searchSessions({ query: 'needle', workspaceId: 'ws-1' });
  assertEqual(res.items.length, 1, 'non-workspace hit filtered out');
  assertEqual(res.items[0]!.session.id, 'sess-wt', 'worktree session kept');
  assertEqual(res.items[0]!.session.workspaceId, 'ws-1', 'workspaceId decorated');
});

h.test('session:search handles cancellation gracefully and session:cancel-search forwards critical RPC', async () => {
  const client = new SearchClient();
  const { service } = makeService(client);
  // Unattached cancel is a safe no-op.
  assertDeepEqual(await service.cancelSessionSearch('op-none'), { cancelled: false }, 'unattached cancel no-op');
  assertEqual(client.calls.length, 0, 'no RPC sent when unattached');

  client.handler = (method) => {
    if (method === 'engine/searchSessions') throw new Error('session_search_cancelled');
    if (method === 'engine/cancelSessionSearch') return { cancelled: true };
    throw new Error(`unexpected ${method}`);
  };
  const cancelledRes = await service.searchSessions({ query: 'slow', operationId: 'op-cancel' });
  assertDeepEqual(cancelledRes, { items: [], hasMore: false, complete: false, cancelled: true }, 'cancelled resolves cleanly');

  const cancelReply = await service.cancelSessionSearch('op-cancel');
  assertDeepEqual(cancelReply, { cancelled: true }, 'cancel forwards reply');
  assertEqual(client.calls[1]!.method, 'engine/cancelSessionSearch', 'cancel RPC method');
  assertEqual(client.calls[1]!.options?.priority, 'critical', 'cancel uses critical priority');
});

h.test('IPC handlers validate session:search, session:search-index-status, session:cancel-search, and aroundTurnId', async () => {
  const client = new SearchClient();
  client.handler = (method, params) => {
    if (method === 'engine/searchIndexStatus') {
      return { backend: 'scan', state: 'none', indexedSessions: 0, totalSessions: 3, pendingDirty: 0 };
    }
    if (method === 'engine/readThreadHistory') {
      const p = params as Record<string, Json>;
      assertEqual(p.aroundTurnId, 'turn-4', 'aroundTurnId forwarded');
      return { history: [], turns: [], page: { hasMore: false } };
    }
    return { items: [], hasMore: false, complete: true, backend: 'scan', indexState: 'none' };
  };
  const { root, state, service } = makeService(client);
  const registry = new ChannelRegistry();
  registerSessionHandlers(registry, {
    sessions: service,
    state,
    events: {} as SessionEventPump,
    configRoot: root,
    chooseExportPath: async () => undefined,
  });
  const searchHandler = registry.lookup('session:search');
  const statusHandler = registry.lookup('session:search-index-status');
  const cancelHandler = registry.lookup('session:cancel-search');
  const historyPageHandler = registry.lookup('session:history-page');
  assert(searchHandler && statusHandler && cancelHandler && historyPageHandler, 'search, status, cancel, and history-page IPC handlers registered');
  const ctx = (channel: string, arg: Json) => ({ channel, role: 'main', senderId: 1, args: [arg] });

  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: '' })); }, 'empty query rejected');
  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: 'a'.repeat(513) })); }, 'overlong query rejected');
  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: 'ok', archiveScope: 'invalid' })); }, 'invalid archiveScope rejected');
  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: 'ok', limit: 51 })); }, 'overlimit > 50 rejected');
  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: 'ok', roles: ['bogus'] })); }, 'unknown role rejected');
  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: 'ok', budgetMs: 6000 })); }, 'over-budget rejected');
  await assertRejects(async () => { await searchHandler!(ctx('session:search', { query: 'ok', operationId: 'bad id!' })); }, 'invalid operationId rejected');
  await assertRejects(async () => { await cancelHandler!(ctx('session:cancel-search', { operationId: '' })); }, 'empty cancel operationId rejected');
  await assertRejects(async () => { await cancelHandler!(ctx('session:cancel-search', { operationId: '../escape' })); }, 'unsafe cancel operationId rejected');
  await assertRejects(async () => { await historyPageHandler!(ctx('session:history-page', { sessionId: 's1', cursor: 'turn-1', aroundTurnId: 'turn-4' })); }, 'cursor+aroundTurnId rejected');

  const ok = await searchHandler!(ctx('session:search', { query: 'hello', archiveScope: 'archived', limit: 10, operationId: 'op_1:2' }));
  assertDeepEqual(ok, { items: [], hasMore: false, complete: true, backend: 'scan', indexState: 'none' }, 'valid payload succeeds');

  const status = await statusHandler!(ctx('session:search-index-status', {}));
  assertDeepEqual(status, { backend: 'scan', state: 'none', indexedSessions: 0, totalSessions: 3, pendingDirty: 0 }, 'index status forwarded');

  await historyPageHandler!(ctx('session:history-page', { sessionId: 's1', aroundTurnId: 'turn-4', limit: 6 }));
});

void (async () => {
  const code = await h.finish(join(__dirname, 'session-search-result.json'), 'session-search');
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
  process.exit(code);
})();
