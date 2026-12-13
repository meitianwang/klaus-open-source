import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerNativeHandlers } from '../main/ipc/handlers/native';
import type { NativeCapabilities } from '../main/native/service';
import { DEFAULT_EXTENSION_SCAN_TIMEOUT_MS, ExtensionDiscovery } from '../main/services/extensions/discovery';
import { DEFAULT_FILE_LIST_TIMEOUT_MS, FileService } from '../main/services/files';
import { WorkspaceStore } from '../main/services/workspaces';

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `klaus-${prefix}-`));
}

test('native workspaceFileSearch returns partial hits instead of throwing on truncation and timeout', async () => {
  const registry = new ChannelRegistry();
  const seenDeadlines: number[] = [];
  const fakeCapabilities = {
    registerOwner: () => {},
    closeOwner: async () => ({ complete: true, resources: [], pendingOperations: [] }),
    search: (_owner: string, opts: { root: string; query: string; limit: number; deadlineMs: number }) => {
      seenDeadlines.push(opts.deadlineMs);
      if (opts.root === '/root/slow') {
        return {
          cancel: () => true,
          result: Promise.reject(new Error('DEADLINE_EXCEEDED: search timed out')),
        };
      }
      return {
        cancel: () => true,
        result: Promise.resolve({
          hits: [{ rel: 'src/app.ts', name: 'app.ts', isDir: false }],
          scanned: 100,
          truncated: true,
        }),
      };
    },
    openSearchSession: async () => ({
      sessionId: 'sess-partial',
      info: { roots: 1, scanned: 500, truncated: true },
      query: () => ({
        cancel: () => true,
        result: Promise.resolve({ hits: [], scanned: 0, truncated: true }),
      }),
      stop: async () => true,
    }),
    closeSearchSession: async () => true,
  } as unknown as NativeCapabilities;

  const handlers = registerNativeHandlers(registry, {
    capabilities: fakeCapabilities,
    resolveSearchRoots: async () => ({ root: '/root/main', extraRoots: ['/root/slow'] }),
    resolveTerminalOptions: async () => { throw new Error('unused'); },
    deliver: () => {},
  });
  handlers.attachOwner(1);

  const invoke = (channel: string, payload: Record<string, unknown>) =>
    registry.lookup(channel)!({ role: 'main', senderId: 1, channel, args: [payload as never] });

  // Bare-array compatibility: preserves partial hits even when truncated and second root times out.
  const bare = await invoke('engine:workspaceFileSearch', { query: 'app', limit: 20 });
  assert.deepEqual(bare, [{ rel: 'src/app.ts', name: 'app.ts', isDir: false }]);
  assert.ok(seenDeadlines[0]! > 15_000 && seenDeadlines[0]! <= 30_000, `expected 30s default budget, got ${seenDeadlines[0]}`);

  // Optional includeMeta surfaces truncation + timeout flags alongside partial hits.
  const meta = await invoke('engine:workspaceFileSearch', { query: 'app', limit: 20, includeMeta: true }) as {
    hits: unknown[];
    truncated: boolean;
    timedOut: boolean;
  };
  assert.deepEqual(meta.hits, [{ rel: 'src/app.ts', name: 'app.ts', isDir: false }]);
  assert.equal(meta.truncated, true);
  assert.equal(meta.timedOut, true);

  // Persistent session start keeps truncated sessions open and exposes truncated=true.
  const started = await invoke('engine:workspaceFileSearchSessionStart', { sessionId: 'chat-1' }) as {
    sessionId: string;
    roots: number;
    scanned: number;
    truncated: boolean;
  };
  assert.equal(started.sessionId, 'sess-partial');
  assert.equal(started.truncated, true);
  assert.equal(started.scanned, 500);
});

test('Discovery bounds session-startup scans by scanTimeoutMs, warns, and avoids caching timed-out skills', async () => {
  assert.equal(DEFAULT_EXTENSION_SCAN_TIMEOUT_MS, 30_000);
  const root = await tempDir('disc-timeout');
  const configRoot = join(root, 'config');
  const projectRoot = join(root, 'project');
  try {
    await mkdir(join(projectRoot, '.klaus', 'skills', 'alpha'), { recursive: true });
    await writeFile(
      join(projectRoot, '.klaus', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Alpha skill\n---\nBody\n',
    );
    await mkdir(join(configRoot, 'agents'), { recursive: true });
    await writeFile(join(configRoot, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reviewer\n---\nPrompt\n');

    const warnings: string[] = [];
    const zeroBudget = new ExtensionDiscovery({
      configRoot,
      scanTimeoutMs: 0,
      diagnostic: (_path: string, err: unknown) => { warnings.push(err instanceof Error ? err.message : String(err)); },
    });

    const skills = await zeroBudget.skills(projectRoot, false);
    assert.deepEqual(skills, []);
    const agents = await zeroBudget.agents();
    assert.deepEqual(agents, []);
    const ext = await zeroBudget.sessionExtensions(projectRoot);
    assert.ok(warnings.some((msg) => msg.includes('timed out') || msg.includes('exceeded')));
    assert.ok(typeof ext === 'object');

    // Slow pluginCommandSources must not block commands() past budget.
    const slowCommands = new ExtensionDiscovery({
      configRoot,
      scanTimeoutMs: 30,
      pluginCommandSources: () => new Promise<string[]>(() => {}),
      diagnostic: (_path: string, err: unknown) => { warnings.push(err instanceof Error ? err.message : String(err)); },
    });
    const t0 = Date.now();
    const cmds = await slowCommands.commands(projectRoot);
    const elapsed = Date.now() - t0;
    assert.deepEqual(cmds, []);
    assert.ok(elapsed < 2_000, `commands() should return promptly on timeout, took ${elapsed}ms`);

    // Normal 30s default budget still loads skills and agents cleanly.
    const normal = new ExtensionDiscovery({ configRoot });
    const fullSkills = await normal.skills(projectRoot, false);
    assert.equal(fullSkills.length, 1);
    assert.equal(fullSkills[0]!.name, 'alpha');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('FileService.list respects listTimeoutMs budget and returns truncated partial response with warning', async () => {
  assert.equal(DEFAULT_FILE_LIST_TIMEOUT_MS, 30_000);
  const root = await tempDir('files-timeout');
  const configRoot = join(root, 'config');
  const workspaceRoot = join(root, 'workspace');
  try {
    await mkdir(configRoot, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(workspaceRoot, 'a.txt'), 'hello');

    const workspaces = new WorkspaceStore({
      configRoot,
      push: () => {},
      onSessionWorkdirChanged: () => {},
      pickDirectory: async () => null,
    });
    workspaces.bindSession('sess-1', { workdir: workspaceRoot });
    const logs: string[] = [];
    const service = new FileService({
      workspaces,
      push: () => {},
      openPath: async () => {},
      revealPath: async () => {},
      trashPath: async () => {},
      openPreviewWindow: async () => {},
      requestSession: async () => ({}),
      log: (msg) => logs.push(msg),
      watch: false,
      listTimeoutMs: 0,
    });

    const result = await service.list({ sessionId: 'sess-1' }) as {
      tree: unknown[];
      truncated: boolean;
      timedOut?: boolean;
    };
    assert.equal(result.truncated, true);
    assert.equal(result.timedOut, true);
    assert.ok(Array.isArray(result.tree));
    assert.ok(logs.some((line) => line.includes('file list timed out')));

    // Normal budget lists files without timedOut flag.
    const normalService = new FileService({
      workspaces,
      push: () => {},
      openPath: async () => {},
      revealPath: async () => {},
      trashPath: async () => {},
      openPreviewWindow: async () => {},
      requestSession: async () => ({}),
      watch: false,
    });
    const full = await normalService.list({ sessionId: 'sess-1' }) as {
      tree: Array<{ name: string }>;
      truncated: boolean;
      timedOut?: boolean;
    };
    assert.equal(full.truncated, false);
    assert.equal(full.timedOut, undefined);
    assert.equal(full.tree.length, 1);
    assert.equal(full.tree[0]!.name, 'a.txt');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
