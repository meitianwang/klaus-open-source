import { deepEqual, equal, throws } from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EquityResearchService } from '../main/equity-research/service';
import { EquityResearchStore } from '../main/equity-research/store';
import { Harness } from './harness';

const h = new Harness();
function withStore(run: (store: EquityResearchStore) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'equity-research-test-'));
  try { run(new EquityResearchStore(root)); } finally { rmSync(root, { recursive: true, force: true }); }
}
const document = { schema: 1, security: { secucode: 'NVDA' } };

h.test('creates and discards owner-scoped workspaces', () => withStore(store => {
  const project = store.open('owner', { title: 'Research' });
  equal(project.title, 'Research');
  equal(store.resolveId('owner'), project.id);
  deepEqual(store.runtimeLoad(project.id, 'owner'), { document: null, version: 0 });
  deepEqual(store.list('other'), []);
  throws(() => store.open('other', { id: project.id }));
  throws(() => store.discard(project.id, 'other'));
  store.discard(project.id, 'owner');
  deepEqual(store.list('owner'), []);
}));

h.test('returns the current generation on conflict and rejects a different security', () => withStore(store => {
  const { id } = store.open('owner');
  equal(store.saveDocument(id, 'owner', { expectedVersion: 0, document }).version, 1);
  deepEqual(store.saveDocument(id, 'owner', { expectedVersion: 0, document }), {
    ok: false, conflict: true, version: 1, current: { version: 1, document },
  });
  throws(() => store.saveDocument(id, 'owner', {
    expectedVersion: 1, document: { ...document, security: { secucode: 'AMD' } },
  }), /equity_open/);
  deepEqual(store.runtimeLoad(id, 'owner'), { version: 1, document });
}));

h.test('retains at most 24 published generations', () => withStore(store => {
  const { id } = store.open('owner');
  for (let expectedVersion = 0; expectedVersion < 26; expectedVersion++) {
    equal(store.saveDocument(id, 'owner', { expectedVersion, document }).ok, true);
  }
  const generations = readdirSync(join(store.root, id)).filter(name => /^\d+\.json$/.test(name));
  equal(generations.length, 24);
  equal(generations.includes('2.json'), false);
  equal(store.runtimeLoad(id, 'owner').version, 26);
}));

h.test('EquityResearchService auto-saves debounced dirty edits on close and preserves visible panels on idle session close', async () => {
  const root = mkdtempSync(join(tmpdir(), 'equity-research-service-close-'));
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    setMaxListeners: () => {},
    getMaxListeners: () => 10,
    getContentSize: () => [1280, 800],
    contentView: { removeChildView: () => {} },
    webContents: Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, getZoomFactor: () => 1 }),
  });
  const service = new EquityResearchService({
    configRoot: root,
    window: win as any,
    pluginRoot: () => undefined,
    readRoots: () => [root],
    writeRoots: () => [root],
    registerRenderer: () => {},
    unregisterRenderer: () => {},
    emit: () => {},
    language: () => 'zh',
  });
  try {
    const project = service.store.open('owner', { title: 'NVDA Model' });
    const editors = (service as any).editors as Map<string, any>;
    let visible = true;
    editors.set(project.id, {
      id: project.id,
      owner: 'owner',
      window: win,
      ready: true,
      runtimeVersion: '1.0.0',
      waits: new Set(),
      loading: Promise.resolve(),
      queue: Promise.resolve(),
      lastUsed: Date.now(),
      partition: { protocol: { unhandle: () => {} }, closeAllConnections: async () => {}, clearStorageData: async () => {} },
      view: {
        getVisible: () => visible,
        setVisible: (next: boolean) => { visible = next; },
        webContents: {
          isDestroyed: () => false,
          close: () => {},
          executeJavaScript: async () => ({
            dirty: true,
            version: 0,
            document: { schema: 1, security: { secucode: 'NVDA' }, valuationOverrides: { wacc: 0.095 } },
          }),
        },
      },
    });

    const deleted = service.store.open('owner', { title: 'Removed' });
    service.store.discard(deleted.id, 'owner');
    editors.set(deleted.id, {
      id: deleted.id,
      owner: 'owner',
      window: win,
      ready: true,
      runtimeVersion: '1.0.0',
      waits: new Set(),
      loading: Promise.resolve(),
      queue: Promise.resolve(),
      lastUsed: Date.now(),
      partition: { protocol: { unhandle: () => {} }, closeAllConnections: async () => {}, clearStorageData: async () => {} },
      view: {
        getVisible: () => false,
        setVisible: () => {},
        webContents: {
          isDestroyed: () => false,
          close: () => {},
          executeJavaScript: async () => { throw new Error('should not inspect discarded workspace'); },
        },
      },
    });

    // Idle session close removes hidden editors without ripping out the visible workspace.
    await service.releaseSession('owner');
    equal(editors.has(project.id), true);
    equal(editors.has(deleted.id), false);

    // Quit barrier persists pending debounced slider edits instead of rejecting quit.
    await service.prepareToClose();
    const persisted = service.store.runtimeLoad(project.id, 'owner');
    equal(persisted.version, 1);
    deepEqual(persisted.document, { schema: 1, security: { secucode: 'NVDA' }, valuationOverrides: { wacc: 0.095 } });

    await service.dispose(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void h.finish(join(__dirname, 'equity-research-store-result.json'), 'equity-research-store').then(code => { process.exitCode = code; });
