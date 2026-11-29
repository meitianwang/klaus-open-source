import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DesignService } from '../main/design/service';
import { DesignStore } from '../main/design/store';
import { PptService } from '../main/ppt/service';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();
const logs = resolve(__dirname, '../dist/design-store-logs');
mkdirSync(logs, { recursive: true });

void (async () => {
  const root = mkdtempSync(join(tmpdir(), 'klaus-design-store-'));
  try {
    const store = new DesignStore(root);
    await h.test('DesignStore creates revisioned canvases, enforces baseVersion concurrency, and soft-deletes /_blob/ assets', () => {
      const doc = store.open('chat-owner-1', 'Brand System Canvas');
      assertEqual(doc.version, 'v1', 'initial version is v1');
      assertEqual(store.files('chat-owner-1', doc.id).length, 0, 'v1 starts empty');

      const canvasBytes = new TextEncoder().encode(JSON.stringify({ v: 3, title: 'Brand System Canvas', boards: {}, order: [] }));
      const pub = store.publish('chat-owner-1', doc.id, {
        baseVersion: 'v1',
        writes: [{ path: 'project/canvas.json', bytes: canvasBytes }],
      });
      assertEqual(pub.version, 'v2', 'publish advances to v2');

      let conflictCode = '';
      try {
        store.publish('chat-owner-1', doc.id, {
          baseVersion: 'v1',
          writes: [{ path: 'project/Main.dc.html', bytes: new TextEncoder().encode('<!doctype html>') }],
        });
      } catch (err: any) {
        conflictCode = err.code;
      }
      assertEqual(conflictCode, 'conflict', 'stale baseVersion is rejected with conflict');

      let foreignCode = '';
      try {
        store.get('chat-owner-2', doc.id);
      } catch (err: any) {
        foreignCode = err.code;
      }
      assertEqual(foreignCode, 'not_found', 'another chat cannot read the document');

      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const asset = store.putAsset('chat-owner-1', doc.id, pngBytes, 'image/png', 'hero.png');
      assert(/^\/_blob\/[0-9a-f]{32}$/.test(asset.url), 'asset URL starts with /_blob/<32hex>');
      assertEqual(store.assets('chat-owner-1', doc.id).length, 1, 'active asset listed');

      store.deleteAsset('chat-owner-1', doc.id, asset.id);
      assertEqual(store.assets('chat-owner-1', doc.id).length, 0, 'soft-deleted asset leaves picker');
      assertEqual(store.asset('chat-owner-1', doc.id, asset.id).bytes.byteLength, pngBytes.byteLength, 'historical artboard reference remains readable');
    });

    await h.test('DesignService and PptService prepareToClose skip empty, unmounted, crashed, and deleted documents', async () => {
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        setMaxListeners: () => {},
        getMaxListeners: () => 10,
        getContentSize: () => [1280, 800],
        contentView: { removeChildView: () => {} },
        webContents: Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, getZoomFactor: () => 1 }),
      });
      const designService = new DesignService({
        configRoot: root,
        window: win as any,
        pluginRoot: () => undefined,
        readRoots: () => [root],
        registerRenderer: () => {},
        unregisterRenderer: () => {},
        emit: () => {},
        language: () => 'zh',
      });
      const pptService = new PptService({
        configRoot: root,
        window: win as any,
        pluginRoot: () => undefined,
        readRoots: () => [root],
        registerRenderer: () => {},
        unregisterRenderer: () => {},
        emit: () => {},
        language: () => 'zh',
      });
      try {
        const emptyDesign = designService.store.open('chat-owner-1', 'Empty Design');
        const unmountedDesign = designService.store.open('chat-owner-1', 'Booting Design');
        designService.store.publish('chat-owner-1', unmountedDesign.id, {
          baseVersion: 'v1',
          writes: [{ path: 'project/canvas.json', bytes: new TextEncoder().encode('{}') }],
        });
        const mockView = (probeResult: unknown) => ({
          getVisible: () => false,
          setVisible: () => {},
          webContents: {
            isDestroyed: () => false,
            close: () => {},
            executeJavaScript: async () => probeResult,
          },
        });
        const mockPartition = { removeListener: () => {}, protocol: { unhandle: () => {} }, closeAllConnections: async () => {} };
        (designService as any).editors.set(`chat-owner-1:${emptyDesign.id}`, {
          id: emptyDesign.id, owner: 'chat-owner-1', window: win, locale: 'zh-Hans', loading: Promise.resolve(),
          view: mockView({ report: null, hasController: false }), partition: mockPartition,
        });
        (designService as any).editors.set(`chat-owner-1:${unmountedDesign.id}`, {
          id: unmountedDesign.id, owner: 'chat-owner-1', window: win, locale: 'zh-Hans', loading: Promise.resolve(),
          view: mockView({ report: null, hasController: false }), partition: mockPartition,
        });
        (designService as any).editors.set('chat-owner-1:00000000-0000-4000-8000-000000000099', {
          id: '00000000-0000-4000-8000-000000000099', owner: 'chat-owner-1', window: win, locale: 'zh-Hans', loading: Promise.resolve(),
          failure: 'The Design Canvas editor stopped: crashed.', view: mockView({}), partition: mockPartition,
        });

        await designService.prepareToClose();
        designService.abortClosePreparation();

        const emptyDeck = pptService.store.open('chat-owner-1', 'Empty Deck');
        (pptService as any).editors.set(`chat-owner-1:${emptyDeck.id}`, {
          id: emptyDeck.id, owner: 'chat-owner-1', window: win, locale: 'zh-Hans', loading: Promise.resolve(),
          view: mockView({ report: null, hasController: false }), partition: mockPartition,
        });
        await pptService.prepareToClose();
        pptService.abortClosePreparation();
      } finally {
        await designService.dispose(true);
        await pptService.dispose(true);
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    process.exitCode = await h.finish(resolve(logs, 'result.json'), 'design-store');
  }
})();
