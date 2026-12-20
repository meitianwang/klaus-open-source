import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovelStudioService } from '../main/novel-studio/service';
import { NovelStudioStore } from '../main/novel-studio/store';
import { novelStudioTools } from '../main/novel-studio/tools';
import { assert, assertEqual, Harness } from './harness';

const h = new Harness();

function withStore(run: (store: NovelStudioStore, dir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'novel-studio-store-test-'));
  try {
    run(new NovelStudioStore(root), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

h.test('NovelStudioStore deduplicates by projectDir within a chat and isolates across chats', () => {
  withStore((store, root) => {
    const dirA = join(root, 'book-a');
    const first = store.open('session-a', { projectDir: dirA, title: 'Book A', view: 'manuscript' });
    const reopened = store.open('session-a', { projectDir: dirA, view: 'world', chapter: '1/3' });
    assertEqual(reopened.id, first.id, 'reopening the same folder in the same chat reuses its workspace id');
    assertEqual(reopened.view, 'world', 'reopen updates target view');
    assertEqual(reopened.chapter, '1/3', 'reopen updates target chapter');

    let crossError = '';
    try {
      store.load(first.id, 'session-b');
    } catch (error) {
      crossError = error instanceof Error ? error.message : String(error);
    }
    assert(crossError.includes('not found in this chat'), 'another chat cannot read this workspace id');

    const bumped = store.bump(first.id, 'session-a', { title: 'Book A Revised' });
    assertEqual(bumped.version, first.version + 1, 'bump increments version');
    assertEqual(bumped.title, 'Book A Revised', 'bump updates title');
  });
});

h.test('NovelStudioService exposes scoped tools and flushes pending edits on release/close', async () => {
  const tools = novelStudioTools();
  assertEqual(
    tools.map(t => t.name).join(','),
    'novel_open,novel_refresh,novel_inspect,novel_preview',
    'host tools cover open, refresh, inspect, and preview',
  );

  const root = mkdtempSync(join(tmpdir(), 'novel-studio-service-test-'));
  let flushedCount = 0;
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { id: 1, getZoomFactor: () => 1 }),
    getContentSize: () => [1280, 860],
    contentView: { addChildView() {}, removeChildView() {} },
  });

  try {
    const service = new NovelStudioService({
      configRoot: root,
      window: win as never,
      pluginRoot: () => root,
      readRoots: () => [root],
      writeRoots: () => [root],
      registerRenderer() {},
      unregisterRenderer() {},
      emit() {},
    });
    const project = service.store.open('session-a', { projectDir: join(root, 'novel-dir'), title: 'Draft Novel' });
    let closed = false;
    (service as unknown as { editors: Map<string, unknown> }).editors.set(project.id, {
      id: project.id,
      owner: 'session-a',
      window: win,
      ready: true,
      runtimeVersion: '1.0.0',
      waits: new Set(),
      loading: Promise.resolve(),
      queue: Promise.resolve(),
      lastUsed: Date.now(),
      suppressWatchUntilMs: 0,
      partition: {
        protocol: { unhandle() {} },
        closeAllConnections: async () => {},
        clearStorageData: async () => {},
      },
      view: {
        getVisible: () => false,
        setVisible() {},
        webContents: {
          id: 42,
          isDestroyed: () => closed,
          close: () => { closed = true; },
          executeJavaScript: async (code: string) => {
            if (code.includes('flushSave')) flushedCount += 1;
            return { ok: true };
          },
        },
      },
    });

    await service.releaseSession('session-a');
    assertEqual(flushedCount, 1, 'releasing an invisible editor flushes pending manuscript edits');
    assert(closed, 'invisible editor view is closed on session release');
    await service.prepareToClose();
    service.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

h.test('NovelStudioService resolves new subdirectories under symlinked roots and returns structured tool errors outside roots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'novel-studio-path-test-'));
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), { id: 1, getZoomFactor: () => 1 }),
    getContentSize: () => [1280, 860],
    contentView: { addChildView() {}, removeChildView() {} },
  });
  let currentTheme: 'light' | 'dark' = 'dark';
  const pluginDir = join(process.cwd(), '..', '..', 'content', 'plugins-official', 'plugins', 'novel-studio');

  try {
    const service = new NovelStudioService({
      configRoot: root,
      window: win as never,
      pluginRoot: () => pluginDir,
      readRoots: () => [root],
      writeRoots: () => [root],
      theme: () => currentTheme,
      registerRenderer() {},
      unregisterRenderer() {},
      emit() {},
    });

    const newSubdir = join(root, 'nested', 'new-novel');
    const opened = await service.call('session-a', 'novel_open', {
      project_dir: newSubdir,
      title: '灰炉记',
      view: 'world',
    }) as { isError?: boolean; content: Array<{ text: string }> };
    assert(!opened.isError, 'opening a new nested directory inside allowed root succeeds');
    const parsed = JSON.parse(opened.content[0]?.text || '{}');
    const stored = service.store.load(parsed.id, 'session-a');
    assertEqual(stored.view, 'world', 'stored workspace carries requested view');

    const rootOpened = await service.call('session-root', 'novel_open', {
      project_dir: root,
      title: '废丹房的修仙账',
      view: 'world',
    }) as { isError?: boolean; content: Array<{ text: string }> };
    assert(!rootOpened.isError, 'passing the exact chat workspace root as project_dir succeeds');

    const discoveredDir = mkdtempSync(join(tmpdir(), 'novel-studio-discover-test-'));
    try {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(join(discoveredDir, '.novel'), { recursive: true });
      writeFileSync(
        join(discoveredDir, '.novel', 'novel.json'),
        JSON.stringify({ schema: 1, title: '废丹房的修仙账', genre: 'mortal-cultivation' }),
        'utf8',
      );
      const discoveryService = new NovelStudioService({
        configRoot: root,
        window: win as never,
        pluginRoot: () => pluginDir,
        readRoots: () => [discoveredDir],
        writeRoots: () => [discoveredDir],
        theme: () => currentTheme,
        registerRenderer() {},
        unregisterRenderer() {},
        emit() {},
      });
      const inspected = await discoveryService.call('session-discovered', 'novel_inspect', {}) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      assert(!inspected.isError, 'novel_inspect auto-discovers an existing .novel/novel.json directory without HTTP 500');
      const inspectedData = JSON.parse(inspected.content[0]?.text || '{}');
      assertEqual(inspectedData.title, '废丹房的修仙账', 'auto-discovered novel reads book title from .novel/novel.json');

      const emptyInspect = await discoveryService.call('session-empty', 'novel_inspect', {}) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      // session-empty also points at discoveredDir above; test an uninitialized dir for structured error
      const blankDir = mkdtempSync(join(tmpdir(), 'novel-studio-blank-test-'));
      try {
        const blankService = new NovelStudioService({
          configRoot: root,
          window: win as never,
          pluginRoot: () => pluginDir,
          readRoots: () => [blankDir],
          writeRoots: () => [blankDir],
          registerRenderer() {},
          unregisterRenderer() {},
          emit() {},
        });
        const uninitializedInspect = await blankService.call('session-blank', 'novel_inspect', {}) as {
          isError?: boolean;
          content: Array<{ text: string }>;
        };
        assertEqual(uninitializedInspect.isError, true, 'inspecting before novel_open on an empty folder returns structured isError instead of HTTP 500');
        void emptyInspect;
        blankService.dispose();
      } finally {
        rmSync(blankDir, { recursive: true, force: true });
      }
      discoveryService.dispose();
    } finally {
      rmSync(discoveredDir, { recursive: true, force: true });
    }

    const denied = await service.call('session-a', 'novel_open', {
      project_dir: join(root, '..', 'outside-forbidden-novel'),
    }) as { isError?: boolean; content: Array<{ text: string }> };
    assertEqual(denied.isError, true, 'outside-root path returns structured isError without HTTP 500 throw');
    service.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void h.finish(join(__dirname, 'novel-studio-store-result.json'), 'novel-studio-store').then(code => {
  process.exitCode = code;
});
