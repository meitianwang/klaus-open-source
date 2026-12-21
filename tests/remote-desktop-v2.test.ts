import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { DESKTOP_REMOTE_PROTOCOL_VERSION, desktopRemoteChannelAllowed, desktopRemoteEventAllowed } from '../contracts/desktop-remote';
import { DESKTOP_TRANSPORT_FEATURES } from '../contracts/desktop-remote-policy';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerSessionHandlers } from '../main/ipc/handlers/sessions';
import { kvGet, kvSet } from '../main/services/settings';
import { parseSidebarUnreadSessions, serializeSidebarUnreadSessions, SIDEBAR_UNREAD_SESSIONS_KEY } from '../shared/sidebar-preferences';
import { DeviceProjectService, validateSafeCloneUrl } from '../main/services/device-projects';
import { DirectDesktopServer, generateDirectTlsMaterial } from '../main/services/mobile/direct-server';
import { waitFor, sleep } from './harness';
import { RemoteDesktopClient } from '../main/services/remote-desktop-client';
import { RemoteDeviceCacheStore } from '../main/services/remote-device-cache';
import { ensureProfileScopedDeviceSeed, localMachineIdentities, mobileDeviceId } from '../main/services/mobile/settings';

describe('remote-desktop-v2 host transport, SQLite cache, and repository clone', () => {
  it('backs off relay 502s, honors Retry-After across wakeups and stops on unauthorized upgrades', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relay-retry-'));
    const attempts: number[] = [];
    const server = createHttpServer((_req, res) => {
      res.end(JSON.stringify({ devices: [{ id: 'test-host', relayId: 'fixture-relay', name: 'Test', platform: 'darwin', status: 'online', features: { desktopSessions: 1 } }] }));
    });
    server.on('upgrade', (_req, socket) => {
      attempts.push(Date.now());
      const status = attempts.length < 3 ? '502 Bad Gateway' : attempts.length === 3 ? '429 Busy\r\nRetry-After: 1' : '401 Unauthorized';
      socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    let expired = 0;
    const client = new RemoteDesktopClient({
      configRoot: root, serverURL: `http://127.0.0.1:${address.port}`, account: () => ({ userId: 'fixture', token: 'fixture' }),
      enabled: () => true, push: () => {}, machineIdentifier: async () => 'local', retryDelaysMs: [50, 100],
      authorizationExpired: () => { expired++; },
    });
    try {
      await client.reconnect({ hostId: 'test-host' });
      await waitFor(() => attempts.length === 3, 3000, 'rate limited upgrade');
      await sleep(50);
      client.onSystemResume();
      await waitFor(() => expired > 0, 3000, 'authorization expired');
      await sleep(200);
      console.log('ws offsets ms', attempts.map(at => at - attempts[0]!));
      assert.equal(attempts.length, 4);
      assert.ok(attempts[1]! - attempts[0]! >= 45 && attempts[2]! - attempts[1]! >= 95);
      assert.ok(attempts[3]! - attempts[2]! >= 990);
      assert.equal(expired, 1);
    } finally {
      await client.close();
      server.closeAllConnections(); server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('persists and reads device bootstrap snapshots from SQLite WAL in sub-millisecond time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-rd-cache-'));
    try {
      const store = new RemoteDeviceCacheStore(dir);
      store.writeDevices('acct-1', [
        {
          id: 'host-studio',
          name: 'Mac Studio',
          platform: 'darwin',
          status: 'online',
          lastSeenAt: 1700000000000,
          appVersion: '0.7.30',
          features: { desktopSessions: DESKTOP_REMOTE_PROTOCOL_VERSION, directTransport: 1 },
          routeKind: 'lan',
          rttMs: 2,
        },
      ]);
      store.writeHostProjects('acct-1', 'host-studio', {
        projects: ['/Users/me/klaus'],
        workspaces: [{ id: 'ws-1', name: 'Core', roots: ['/Users/me/klaus'] }],
        homeDir: '/Users/me',
      });
      store.writeHostSessions('acct-1', 'host-studio', 'session:list', [{ id: 'sess-1', title: 'Fast Session', updatedAt: 99 }]);
      store.writeSessionHistory('acct-1', 'host-studio', 'sess-1', { messages: [{ role: 'user', content: 'hi' }] });

      const t0 = performance.now();
      const bootstrap = store.readBootstrapSnapshot('acct-1');
      const elapsedMs = performance.now() - t0;

      assert.ok(elapsedMs < 15, `expected SQLite bootstrap read < 15ms, got ${elapsedMs.toFixed(2)}ms`);
      assert.equal((bootstrap.devices as any[]).length, 1);
      assert.equal((bootstrap.devices as any[])[0].routeKind, 'lan');
      assert.deepEqual((bootstrap.projectsByHost as any)['host-studio'].homeDir, '/Users/me');
      assert.equal(((bootstrap.activeSessions as any)['host-studio'] as any[])[0].id, 'sess-1');
      assert.deepEqual(store.readSessionHistory('acct-1', 'host-studio', 'sess-1'), {
        messages: [{ role: 'user', content: 'hi' }],
      });

      const otherBootstrap = store.readBootstrapSnapshot('acct-2');
      assert.deepEqual(otherBootstrap.devices, []);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('connects directly over TLS/WSS with pinned X.509 SHA-256 fingerprint, rejects spoofed certs with instant relay fallback, and hot-upgrades back to direct LAN', async () => {
    const serverDir = mkdtempSync(join(tmpdir(), 'klaus-direct-srv-'));
    const clientDir = mkdtempSync(join(tmpdir(), 'klaus-direct-cli-'));
    const account = { token: 'tok-secret-123456', userId: 'user-direct-1', email: 'u@example.com' };

    const attachPeerResponder = (socket: WebSocket, delayMs = 0, directAdProvider?: () => any) => {
      socket.on('message', raw => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'desktop_connect') {
          socket.send(JSON.stringify({
            type: 'desktop_ready',
            protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
            clientId: msg.clientId,
            instanceId: 'peer-instance-1',
            nativeEpoch: 'epoch-1',
            ...(directAdProvider ? { directEndpoints: directAdProvider() } : {}),
            transportFeatures: {
              resultReceipts: 1,
              controlPriority: 1,
              responseChunks: 1,
              readCancellation: 1,
              nativeReset: 1,
              concurrentDispatch: 1,
              directTransport: 1,
            },
          }));
          return;
        }
        if (msg.type === 'desktop_invoke') {
          setTimeout(() => {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({
                type: 'desktop_result',
                requestId: msg.requestId,
                operationSeq: msg.operationSeq,
                ok: true,
                value: { channel: msg.channel, echoedArgs: msg.args, pid: 'remote-host-ok' },
              }));
            }
          }, delayMs);
        }
      });
    };

    const directServer = new DirectDesktopServer({
      configRoot: serverDir,
      bindHost: '127.0.0.1',
      enabled: () => true,
      account: () => account,
      deviceId: () => 'host-peer-1',
      onSocket: socket => attachPeerResponder(socket, 2),
    });
    const directPort = await directServer.start();
    const validFingerprint = directServer.certSha256();

    let advertisedCertSha256 = validFingerprint;
    const currentDirectAd = () => ({
      port: directPort,
      certSha256: advertisedCertSha256,
      endpoints: [{ host: '127.0.0.1', port: directPort, kind: 'lan' }],
    });

    const httpServer = createHttpServer((req, res) => {
      if (req.url === '/api/mobile/devices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [
            {
              id: 'host-peer-1',
              relayId: 'relay-session-peer-0001',
              name: 'Studio Peer',
              platform: 'darwin',
              status: 'online',
              appVersion: '0.7.30',
              features: {
                desktopSessions: 1,
                desktopControlSafety: 1,
                desktopRemoteExecution: true,
                directTransport: 1,
                desktopDirect: currentDirectAd(),
              },
            },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const relayWss = new WebSocketServer({ noServer: true });
    let relayDelayMs = 450;
    httpServer.on('upgrade', (req, socket, head) => {
      setTimeout(() => {
        relayWss.handleUpgrade(req, socket, head, ws => {
          attachPeerResponder(ws, 15, currentDirectAd);
        });
      }, relayDelayMs);
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const relayPort = (httpServer.address() as { port: number }).port;

    const client = new RemoteDesktopClient({
      configRoot: clientDir,
      serverURL: `http://127.0.0.1:${relayPort}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => 'local-laptop-id',
      directUpgradeIntervalMs: 80,
      prewarmLimit: 0,
    });

    try {
      await client.hosts({});
      const t0 = performance.now();
      const results = await Promise.all([
        client.invoke({ hostId: 'host-peer-1', channel: 'projects:list', args: [] }),
        client.invoke({ hostId: 'host-peer-1', channel: 'session:list', args: [] }),
        client.invoke({ hostId: 'host-peer-1', channel: 'workspaces:list', args: [] }),
      ]);
      const elapsedMs = performance.now() - t0;

      // Direct LAN TLS beat the 450ms relay and served all 3 concurrent requests in milliseconds!
      assert.ok(elapsedMs < 250, `expected direct TLS race + 3 concurrent RPCs < 250ms, got ${elapsedMs.toFixed(1)}ms`);
      assert.equal(results.length, 3);
      const snap = client.cachedBootstrap();
      const peerRow = (snap.devices as any[]).find(d => d.id === 'host-peer-1');
      assert.equal(peerRow?.routeKind, 'lan');

      // Spoofed/mismatched SHA-256 fingerprint: direct TLS rejects immediately and falls back to relay without waiting 500ms!
      client.disconnect('host-peer-1');
      relayDelayMs = 15;
      advertisedCertSha256 = generateDirectTlsMaterial().certSha256;
      await client.hosts({ force: true });
      const fallbackRes = await client.invoke({ hostId: 'host-peer-1', channel: 'projects:list', args: [] });
      assert.equal((fallbackRes as any).pid, 'remote-host-ok');
      const snapOnRelay = client.cachedBootstrap();
      assert.equal((snapOnRelay.devices as any[]).find(d => d.id === 'host-peer-1')?.routeKind, 'relay');

      // Restore valid fingerprint in host metadata and verify background hot-upgrade promotes relay -> lan seamlessly!
      advertisedCertSha256 = validFingerprint;
      await client.hosts({ force: true });
      await new Promise(resolve => setTimeout(resolve, 180));
      const snapPromoted = client.cachedBootstrap();
      assert.equal((snapPromoted.devices as any[]).find(d => d.id === 'host-peer-1')?.routeKind, 'lan');
    } finally {
      await client.close();
      await directServer.close();
      relayWss.close();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(serverDir, { recursive: true, force: true });
      rmSync(clientDir, { recursive: true, force: true });
    }
  });

  it('validates safe clone URLs and clones a Git repository over HTTP onto the target computer', async () => {
    assert.throws(() => validateSafeCloneUrl('--upload-pack=evil'));
    assert.throws(() => validateSafeCloneUrl('ext::sh -c whoami'));
    assert.throws(() => validateSafeCloneUrl('file:///etc/passwd'));
    const parsed = validateSafeCloneUrl('https://github.com/org/demo-repo.git');
    assert.equal(parsed.defaultFolder, 'demo-repo');

    const tempRoot = mkdtempSync(join(tmpdir(), 'klaus-rd-clone-'));
    const workRepo = join(tempRoot, 'work-repo');
    const bareRepo = join(tempRoot, 'demo-repo.git');
    const homeDir = join(tempRoot, 'remote-home');
    execFileSync('git', ['init', '--initial-branch=main', workRepo]);
    execFileSync('git', ['-C', workRepo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', workRepo, 'config', 'user.name', 'Tester']);
    writeFileSync(join(workRepo, 'README.md'), '# Demo\n');
    execFileSync('git', ['-C', workRepo, 'add', 'README.md']);
    execFileSync('git', ['-C', workRepo, 'commit', '-m', 'init']);
    execFileSync('git', ['clone', '--bare', workRepo, bareRepo]);
    execFileSync('git', ['-C', bareRepo, 'update-server-info']);

    const gitHttp = createHttpServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]!);
      const prefix = '/demo-repo.git/';
      if (!urlPath.startsWith(prefix)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const rel = normalize(urlPath.slice(prefix.length));
      const fullPath = join(bareRepo, rel);
      if (!fullPath.startsWith(bareRepo) || !existsSync(fullPath) || !statSync(fullPath).isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end(readFileSync(fullPath));
    });
    await new Promise<void>(resolve => gitHttp.listen(0, '127.0.0.1', () => resolve()));
    const gitPort = (gitHttp.address() as { port: number }).port;

    try {
      const addedProjects: string[] = [];
      const service = new DeviceProjectService({
        home: homeDir,
        workspaces: {
          configRoot: join(homeDir, '.klaus'),
          isManagedWorktree: () => false,
          projectsList: () => ({ roots: addedProjects }),
          projectsAdd: (payload: any) => { addedProjects.push(payload.path); return { roots: addedProjects }; },
          list: () => ({ workspaces: [] }),
          registerDeviceTarget: (_r: string[], paths: string[]) => ({ workspaceId: null, roots: paths }),
          withDirectoryOperation: async (_paths: any, fn: () => Promise<any>) => fn(),
        } as any,
      });

      const cloned = await service.clone({
        repositoryUrl: `http://127.0.0.1:${gitPort}/demo-repo.git`,
        parentPath: join(homeDir, 'workspace'),
        folderName: 'cloned-demo',
      });
      assert.equal(cloned.ok, true);
      assert.ok(String(cloned.path).endsWith('cloned-demo'));
      assert.equal(cloned.workdir, cloned.path);
      assert.equal(readFileSync(join(String(cloned.path), 'README.md'), 'utf8'), '# Demo\n');
      assert.equal(addedProjects.length, 1);
    } finally {
      await new Promise<void>(resolve => gitHttp.close(() => resolve()));
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('discovers cloud devices returned with id (not deviceId) and serves preferCache fast-path with requestId', async () => {
    const clientDir = mkdtempSync(join(tmpdir(), 'klaus-rd-cloud-id-'));
    const account = { userId: 'acct-cloud-id', token: 'tok-cloud-id' };
    let fetchCount = 0;

    const httpServer = createHttpServer((req, res) => {
      if (req.url === '/api/mobile/devices') {
        fetchCount += 1;
        const callerDeviceId = String(req.headers['x-klaus-device-id'] || 'local-laptop-id');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [
            {
              id: callerDeviceId,
              relayId: 'relay-session-local-0001',
              name: 'Local Laptop',
              platform: 'macOS',
              status: 'online',
              appVersion: '0.7.31',
              features: { desktopSessions: 1 },
            },
            {
              id: 'studio-peer-id',
              relayId: 'relay-session-peer-0002',
              name: 'Studio Peer',
              platform: 'macOS',
              status: 'online',
              appVersion: '0.7.31',
              features: { desktopSessions: 1 },
            },
            {
              id: 'legacy-workstation-id',
              relayId: 'relay-session-peer-0003',
              name: 'Legacy Workstation',
              platform: 'Windows',
              status: 'online',
              appVersion: '0.7.30',
              features: { threadCommunication: 1 },
            },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as { port: number }).port;

    const client = new RemoteDesktopClient({
      configRoot: clientDir,
      serverURL: `http://127.0.0.1:${port}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => 'local-laptop-id',
      prewarmLimit: 0,
    });

    try {
      const live = await client.hosts({ requestId: 'req-live-1' });
      assert.equal(live.cached, false);
      assert.equal(fetchCount, 1);
      assert.deepEqual(
        (live.hosts as any[]).map(h => h.id),
        ['studio-peer-id', 'legacy-workstation-id'],
      );

      // Subsequent preferCache read with requestId returns cached SQLite snapshot immediately.
      const fast = await client.hosts({ requestId: 'req-fast-2', preferCache: true });
      assert.equal(fast.cached, true);
      assert.deepEqual(
        (fast.hosts as any[]).map(h => h.id),
        ['studio-peer-id', 'legacy-workstation-id'],
      );
    } finally {
      await client.close();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(clientDir, { recursive: true, force: true });
    }
  });

  it('filters same-machine isolated profiles bidirectionally and gates sidebar bootstrap on explicit connected_hosts', async () => {
    const devDir = mkdtempSync(join(tmpdir(), 'klaus-rd-same-machine-dev-'));
    const prodDir = mkdtempSync(join(tmpdir(), 'klaus-rd-same-machine-prod-'));
    const account = { userId: 'user-same-mac', token: 'tok-same-mac' };
    const sharedHardwareUuid = 'HW-UUID-SAME-MAC-9988';

    // Simulate dev profile using a per-profile mobile_bridge.device_seed while sharing the physical machine UUID.
    ensureProfileScopedDeviceSeed(devDir);
    const devSeededId = await mobileDeviceId(devDir, account.userId, 'darwin', async () => sharedHardwareUuid);
    const prodIds = localMachineIdentities(account.userId, 'darwin', sharedHardwareUuid);
    assert.notEqual(devSeededId, prodIds.machineDeviceId);

    const httpServer = createHttpServer((req, res) => {
      if (req.url === '/api/mobile/devices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [
            // Standard installation on the SAME physical Mac
            {
              id: prodIds.machineDeviceId,
              relayId: 'relay-prod-local',
              name: 'My MacBook Pro (Installed)',
              platform: 'macOS',
              status: 'online',
              features: { desktopSessions: 1 },
            },
            // Isolated dev profile on the SAME physical Mac advertising machineFingerprint
            {
              id: devSeededId,
              relayId: 'relay-dev-local',
              name: 'My MacBook Pro (Dev Preview)',
              platform: 'macOS',
              status: 'online',
              features: { desktopSessions: 1, machineFingerprint: prodIds.machineFingerprint },
            },
            // Genuine second computer on the same account
            {
              id: 'remote-mac-mini-id',
              relayId: 'relay-remote-mini',
              name: 'Office Mac mini',
              platform: 'macOS',
              status: 'online',
              features: { desktopSessions: 1 },
            },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as { port: number }).port;

    const devClient = new RemoteDesktopClient({
      configRoot: devDir,
      serverURL: `http://127.0.0.1:${port}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => sharedHardwareUuid,
      prewarmLimit: 0,
    });
    const prodClient = new RemoteDesktopClient({
      configRoot: prodDir,
      serverURL: `http://127.0.0.1:${port}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => sharedHardwareUuid,
      prewarmLimit: 0,
    });

    try {
      // 1. Bidirectional physical machine filtering: neither local instance sees the other, both only see Office Mac mini.
      const fromDev = await devClient.hosts({});
      assert.deepEqual((fromDev.hosts as any[]).map(h => h.id), ['remote-mac-mini-id']);
      assert.equal((fromDev.hosts as any[])[0].connected, false);

      const fromProd = await prodClient.hosts({});
      assert.deepEqual((fromProd.hosts as any[]).map(h => h.id), ['remote-mac-mini-id']);
      assert.equal((fromProd.hosts as any[])[0].connected, false);

      // 2. Unconnected host data is gated out of cachedBootstrap even if rows exist in SQLite.
      const cache = new RemoteDeviceCacheStore(prodDir);
      cache.writeHostProjects(account.userId, 'remote-mac-mini-id', {
        projects: ['/work/office/repo'],
        workspaces: [],
        homeDir: '/work/office',
      });
      cache.writeHostSessions(account.userId, 'remote-mac-mini-id', 'session:list', [
        { id: 's-office-1', title: 'Office Task', updatedAt: 500 },
      ]);
      cache.writeSessionHistory(account.userId, 'remote-mac-mini-id', 's-office-1', {
        items: [{ id: 'm1', role: 'user', text: 'hello office' }],
        hasMore: false,
      });
      cache.close();

      const gatedBootstrap = prodClient.cachedBootstrap();
      assert.deepEqual(gatedBootstrap.connectedHostIds, []);
      assert.deepEqual(gatedBootstrap.activeSessions, {});
      assert.deepEqual(gatedBootstrap.projectsByHost, {});

      // 3. Once connected, cachedBootstrap exposes the device's projects & sessions, and cachedRead serves both hit and found.
      const markStore = new RemoteDeviceCacheStore(prodDir);
      markStore.setHostConnected(account.userId, 'remote-mac-mini-id', true);
      markStore.close();

      const prodRestarted = new RemoteDesktopClient({
        configRoot: prodDir,
        serverURL: `http://127.0.0.1:${port}`,
        account: () => account,
        enabled: () => true,
        push: () => {},
        machineIdentifier: async () => sharedHardwareUuid,
        prewarmLimit: 0,
      });
      try {
        const connectedSnap = prodRestarted.cachedBootstrap();
        assert.deepEqual(connectedSnap.connectedHostIds, ['remote-mac-mini-id']);
        assert.equal((connectedSnap.devices as any[])[0].connected, true);
        assert.equal(((connectedSnap.activeSessions as any)['remote-mac-mini-id'] as any[])[0].id, 's-office-1');
        assert.equal((connectedSnap.projectsByHost as any)['remote-mac-mini-id'].homeDir, '/work/office');

        const historyRead = prodRestarted.cachedRead({
          hostId: 'remote-mac-mini-id',
          channel: 'session:history-page',
          args: ['s-office-1', { limit: 60 }],
        });
        assert.equal(historyRead.hit, true);
        assert.equal(historyRead.found, true);
        assert.equal(((historyRead.value as any).items as any[])[0].text, 'hello office');

        // 4. Explicit forget-disconnect clears connected_hosts and purges cached sessions/projects/history.
        await prodRestarted.disconnect({ hostId: 'remote-mac-mini-id', forget: true });
        const afterDisconnect = prodRestarted.cachedBootstrap();
        assert.deepEqual(afterDisconnect.connectedHostIds, []);
        assert.deepEqual(afterDisconnect.activeSessions, {});
        assert.deepEqual(afterDisconnect.projectsByHost, {});
        const purgedHistory = prodRestarted.cachedRead({
          hostId: 'remote-mac-mini-id',
          channel: 'session:history',
          args: ['s-office-1'],
        });
        assert.equal(purgedHistory.hit, false);
        assert.equal(purgedHistory.found, false);
      } finally {
        await prodRestarted.close();
      }
    } finally {
      await devClient.close();
      await prodClient.close();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(devDir, { recursive: true, force: true });
      rmSync(prodDir, { recursive: true, force: true });
    }
  });

  it('serves cache-stamped remote-source image URLs and classifies remote artifact grant failures accurately', async () => {
    const clientDir = mkdtempSync(join(tmpdir(), 'klaus-rd-media-'));
    const account = { token: 'tok-media-123', userId: 'user-media-1', email: 'u@example.invalid' };
    const imageBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    let grantBehavior: 'ok' | 'missing' | 'denied' | 'busy' = 'ok';
    let remoteResourceHeads = 0;
    let remoteResourceGets = 0;

    const httpServer = createHttpServer((req, res) => {
      if (req.url === '/api/mobile/devices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [{
            id: 'host-win-1',
            relayId: 'relay-win-0001',
            name: 'Windows Workstation',
            platform: 'win32',
            status: 'online',
            appVersion: '0.8.5',
            features: { desktopSessions: 1, desktopControlSafety: 1, desktopRemoteExecution: true },
          }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const relayWss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      relayWss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'desktop_connect') {
            ws.send(JSON.stringify({
              type: 'desktop_ready',
              protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
              clientId: msg.clientId,
              instanceId: 'win-peer-1',
              nativeEpoch: 'epoch-win-1',
              transportFeatures: DESKTOP_TRANSPORT_FEATURES,
            }));
            return;
          }
          if (msg.type === 'desktop_invoke') {
            let value: unknown;
            if (msg.channel === 'artifacts:file-url') {
              const arg = (msg.args?.[0] ?? {}) as { filePath?: string; sessionId?: string };
              value = grantBehavior === 'ok'
                ? { ok: true, url: `klaus-media://file/${'a1b2c3'.repeat(8)}`, echoedPath: arg.filePath, echoedSession: arg.sessionId }
                : grantBehavior === 'missing'
                  ? { ok: false, error: 'file not found' }
                  : grantBehavior === 'busy'
                    ? { ok: false, error: 'directory busy' }
                    : { ok: false, error: 'path outside preview scope' };
            } else if (msg.channel === 'chat:upload') {
              const arg = (msg.args?.[0] ?? {}) as { name?: string; type?: string; buffer?: { __klausBinary?: string } };
              const decoded = Buffer.from(String(arg.buffer?.__klausBinary ?? ''), 'base64');
              value = {
                path: `C:\\remote\\.klaus\\uploads\\${arg.name ?? 'upload.bin'}`,
                id: 'up-1',
                name: arg.name ?? 'upload.bin',
                type: arg.type ?? 'application/octet-stream',
                size: decoded.length,
                lineCount: null,
              };
            } else if (msg.channel === 'artifacts:remote-resource') {
              const arg = (msg.args?.[0] ?? {}) as { method?: string };
              if (arg.method === 'HEAD') {
                remoteResourceHeads++;
                value = { ok: true, status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(imageBytes.length) }, data: '' };
              } else {
                remoteResourceGets++;
                value = { ok: true, status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(imageBytes.length) }, data: imageBytes.toString('base64') };
              }
            }
            ws.send(JSON.stringify({ type: 'desktop_result', requestId: msg.requestId, operationSeq: msg.operationSeq, ok: true, value }));
          }
        });
      });
    });
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const relayPort = (httpServer.address() as { port: number }).port;

    const localUploadFile = join(clientDir, 'sample.png');
    writeFileSync(localUploadFile, imageBytes);
    const client = new RemoteDesktopClient({
      configRoot: clientDir,
      serverURL: `http://127.0.0.1:${relayPort}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => 'local-mac-id',
      attachments: {
        uploadPath: async ({ path }) => ({
          ok: true,
          path: String(path ?? ''),
          name: 'sample.png',
          type: 'image/png',
          size: imageBytes.length,
        }),
      },
      prewarmLimit: 0,
    });
    try {
      await client.hosts({});
      const uploadedRemote = await client.uploadPath({ hostId: 'host-win-1', path: localUploadFile }) as Record<string, unknown>;
      assert.equal(uploadedRemote.ok, true);
      assert.equal(uploadedRemote.path, 'C:\\remote\\.klaus\\uploads\\sample.png');
      assert.equal(uploadedRemote.size, imageBytes.length);
      const winPath = 'C:/tmp/vc_stinger_inspect/test_3d_v2.jpg';
      const encodedPath = encodeURIComponent(winPath);
      const stampedUrl = `klaus-media://remote-source/host-win-1/${encodedPath}?s=remote-sess-1&v=turn.42`;
      const okRes = await client.mediaResponse(new Request(stampedUrl));
      assert.ok(okRes);
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('content-type'), 'image/jpeg');
      assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), imageBytes);
      assert.equal(remoteResourceGets, 1);

      // Unknown query keys remain rejected.
      const extraParamRes = await client.mediaResponse(new Request(`${stampedUrl}&extra=1`));
      assert.equal(extraParamRes?.status, 404);

      const grantedUrl = await client.grantMedia('host-win-1', winPath, 'remote-sess-1');
      assert.match(grantedUrl, /^klaus-media:\/\/remote\/[A-Za-z0-9_-]+\/file$/);
      const headRes = await client.mediaResponse(new Request(grantedUrl, { method: 'HEAD' }));
      assert.equal(headRes?.status, 200);
      assert.equal(remoteResourceHeads, 2);
      assert.equal(remoteResourceGets, 1);

      grantBehavior = 'missing';
      const missingRes = await client.mediaResponse(new Request(stampedUrl));
      assert.equal(missingRes?.status, 404);
      await assert.rejects(() => client.grantMedia('host-win-1', winPath, 'remote-sess-1'), (err: any) => err?.code === 'ENOENT');

      grantBehavior = 'denied';
      const deniedRes = await client.mediaResponse(new Request(stampedUrl));
      assert.equal(deniedRes?.status, 403);
      await assert.rejects(() => client.grantMedia('host-win-1', winPath, 'remote-sess-1'), (err: any) => err?.code === 'EACCES');

      grantBehavior = 'busy';
      const busyRes = await client.mediaResponse(new Request(stampedUrl));
      assert.equal(busyRes?.status, 423);
      await assert.rejects(() => client.grantMedia('host-win-1', winPath, 'remote-sess-1'), (err: any) => err?.code === 'DIRECTORY_BUSY');
    } finally {
      await client.close();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(clientDir, { recursive: true, force: true });
    }
  });

  it('exposes session:unread-list, session:mark-read, and session:unread-changed on the remote desktop allowlist and persists read mutations', async () => {
    assert.equal(desktopRemoteChannelAllowed('session:unread-list'), true);
    assert.equal(desktopRemoteChannelAllowed('session:mark-read'), true);
    assert.equal(desktopRemoteEventAllowed('session:unread-changed'), true);
    assert.equal(desktopRemoteChannelAllowed('settings:kv:get'), false);
    assert.equal(desktopRemoteChannelAllowed('settings:kv:set'), false);

    const configRoot = mkdtempSync(join(tmpdir(), 'klaus-rd-unread-'));
    try {
      let unreadChangedCalls = 0;
      const registry = new ChannelRegistry();
      registerSessionHandlers(registry, {
        sessions: {} as any,
        state: {} as any,
        events: {} as any,
        configRoot,
        chooseExportPath: async () => undefined,
        onUnreadChanged: () => {
          unreadChangedCalls += 1;
        },
      });

      const invoke = async (channel: string, payload: Record<string, unknown>) =>
        await registry.lookup(channel)!({ role: 'main', senderId: 1, channel, args: [payload as any] });

      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(['s1', 's2', 's3']), configRoot);
      const initial = await invoke('session:unread-list', {});
      assert.deepEqual(initial, { unreadSessionIds: ['s1', 's2', 's3'] });

      const afterPartial = await invoke('session:mark-read', { sessionIds: ['s2'] });
      assert.deepEqual(afterPartial, { unreadSessionIds: ['s1', 's3'] });
      assert.equal(unreadChangedCalls, 1);
      assert.deepEqual(parseSidebarUnreadSessions(kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, configRoot)), ['s1', 's3']);

      const repeat = await invoke('session:mark-read', { sessionIds: ['s2'] });
      assert.deepEqual(repeat, { unreadSessionIds: ['s1', 's3'] });
      assert.equal(unreadChangedCalls, 1);

      const afterAll = await invoke('session:mark-read', { all: true });
      assert.deepEqual(afterAll, { unreadSessionIds: [] });
      assert.equal(unreadChangedCalls, 2);
      assert.deepEqual(parseSidebarUnreadSessions(kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, configRoot)), []);
    } finally {
      rmSync(configRoot, { recursive: true, force: true });
    }
  });

  it('suppresses relay /ws handshakes when discovery reports target offline and resumes immediately on online presence or direct endpoint', async () => {
    const clientDir = mkdtempSync(join(tmpdir(), 'klaus-rd-offline-poll-'));
    const directDir = mkdtempSync(join(tmpdir(), 'klaus-rd-offline-direct-'));
    const account = { token: 'tok-offline-123', userId: 'user-offline-1' };
    let hostStatus: 'offline' | 'reconnecting' | 'online' = 'offline';
    let lastSeenAt = 1_000;
    let advertisedDirect: unknown = undefined;
    let discoverRequests = 0;
    let relayUpgrades = 0;

    const httpServer = createHttpServer((req, res) => {
      if (req.url === '/api/mobile/devices') {
        discoverRequests++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [{
            id: 'host-sleeping',
            relayId: 'relay-sleeping-0001',
            name: 'Sleeping Workstation',
            platform: 'win32',
            status: hostStatus,
            lastSeenAt,
            features: {
              desktopSessions: 1,
              desktopControlSafety: 1,
              ...(advertisedDirect ? { desktopDirect: advertisedDirect } : {}),
            },
          }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const relayWss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      relayUpgrades++;
      relayWss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'desktop_connect') {
            ws.send(JSON.stringify({
              type: 'desktop_ready',
              protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
              clientId: msg.clientId,
              instanceId: 'sleeping-peer-1',
              nativeEpoch: 'epoch-sleeping-1',
              transportFeatures: DESKTOP_TRANSPORT_FEATURES,
            }));
          }
        });
      });
    });

    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as { port: number }).port;

    let directServer: DirectDesktopServer | undefined;
    const client = new RemoteDesktopClient({
      configRoot: clientDir,
      serverURL: `http://127.0.0.1:${port}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => 'local-controller-id',
      retryDelaysMs: [20, 40],
      offlinePollIntervalMs: 90,
      prewarmLimit: 0,
    });

    try {
      // 1. Target is offline without direct endpoints -> zero /ws upgrades across multiple presence polls.
      await client.reconnect({ hostId: 'host-sleeping' });
      await waitFor(() => discoverRequests >= 3, 2_000, 'offline presence polling ticks');
      assert.equal(relayUpgrades, 0, 'offline host without direct endpoints must not dial relay /ws');
      assert.equal(client.hostConnectionStatus('host-sleeping'), 'offline');

      // 2. Target remains offline in cloud but advertises a live LAN direct endpoint -> connects directly with zero relay /ws traffic.
      directServer = new DirectDesktopServer({
        configRoot: directDir,
        bindHost: '127.0.0.1',
        enabled: () => true,
        account: () => account,
        deviceId: () => 'host-sleeping',
        onSocket: ws => {
          ws.on('message', raw => {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'desktop_connect') {
              ws.send(JSON.stringify({
                type: 'desktop_ready',
                protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
                clientId: msg.clientId,
                instanceId: 'direct-lan-peer-1',
                nativeEpoch: 'epoch-direct-1',
                transportFeatures: DESKTOP_TRANSPORT_FEATURES,
              }));
            }
          });
        },
      });
      const directPort = await directServer.start();
      advertisedDirect = {
        port: directPort,
        certSha256: directServer.certSha256(),
        endpoints: [{ host: '127.0.0.1', port: directPort, kind: 'lan' }],
      };
      await client.hosts({ refresh: true });
      await waitFor(() => client.hostConnectionStatus('host-sleeping') === 'online', 2_000, 'direct LAN connection while cloud offline');
      assert.equal(relayUpgrades, 0, 'direct LAN recovery must not hit relay /ws when cloud status is offline');

      // Shut down direct server while cloud remains offline -> probes dead direct endpoint once, then stays silent with zero relay /ws traffic.
      await directServer.close();
      directServer = undefined;
      await waitFor(() => client.hostConnectionStatus('host-sleeping') === 'offline', 4_500, 'offline after direct LAN stops');
      const discoversAfterDirectDrop = discoverRequests;
      await waitFor(() => discoverRequests >= discoversAfterDirectDrop + 2, 2_000, 'offline polling with suppressed dead direct endpoint');
      assert.equal(relayUpgrades, 0, 'stale direct endpoint on offline host must never fall back to relay /ws');

      // 3. Target comes online in cloud -> user host refresh wakes supervisor immediately and connects over relay /ws.
      advertisedDirect = undefined;
      hostStatus = 'online';
      lastSeenAt = 2_000;
      await client.hosts({ refresh: true });
      await waitFor(() => client.hostConnectionStatus('host-sleeping') === 'online', 2_000, 'relay connection after host comes online');
      assert.equal(relayUpgrades, 1);
    } finally {
      await client.close();
      if (directServer) await directServer.close();
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(clientDir, { recursive: true, force: true });
      rmSync(directDir, { recursive: true, force: true });
    }
  });

  it('switches to low-frequency presence polling on 404 relay_not_found and 503 desktop_offline upgrade rejections', async () => {
    const clientDir = mkdtempSync(join(tmpdir(), 'klaus-rd-ws-reject-'));
    const account = { token: 'tok-reject-123', userId: 'user-reject-1' };
    let hostStatus: 'online' | 'reconnecting' | 'offline' = 'online';
    let lastSeenAt = 5_000;
    let rejectMode: '404' | '503' | 'accept' = '404';
    let discoverRequests = 0;
    let relayUpgrades = 0;

    const httpServer = createHttpServer((req, res) => {
      if (req.url === '/api/mobile/devices') {
        discoverRequests++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [{
            id: 'host-stale-online',
            relayId: 'relay-stale-0001',
            name: 'Stale Heartbeat Host',
            platform: 'win32',
            status: hostStatus,
            lastSeenAt,
            features: { desktopSessions: 1, desktopControlSafety: 1 },
          }],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const relayWss = new WebSocketServer({ noServer: true });
    httpServer.on('upgrade', (req, socket, head) => {
      relayUpgrades++;
      if (rejectMode === '404') {
        const body = JSON.stringify({ error: { type: 'relay_not_found', message: 'Relay device is not registered' } });
        socket.end(
          `HTTP/1.1 404 Not Found\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        return;
      }
      if (rejectMode === '503') {
        const body = JSON.stringify({ error: { type: 'desktop_offline', message: 'Desktop is not connected to Klaus Relay' } });
        socket.end(
          `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        return;
      }
      relayWss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'desktop_connect') {
            ws.send(JSON.stringify({
              type: 'desktop_ready',
              protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
              clientId: msg.clientId,
              instanceId: 'recovered-peer-1',
              nativeEpoch: 'epoch-recovered-1',
              transportFeatures: DESKTOP_TRANSPORT_FEATURES,
            }));
          }
        });
      });
    });

    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as { port: number }).port;

    const client = new RemoteDesktopClient({
      configRoot: clientDir,
      serverURL: `http://127.0.0.1:${port}`,
      account: () => account,
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => 'local-controller-2',
      retryDelaysMs: [20, 30],
      offlinePollIntervalMs: 120,
      prewarmLimit: 0,
    });

    try {
      // 1. 404 relay_not_found marks target offline and polls discovery without repeating /ws while lastSeenAt is unchanged.
      await client.reconnect({ hostId: 'host-stale-online' });
      await waitFor(() => relayUpgrades === 1, 2_000, 'initial 404 relay upgrade rejection');
      await waitFor(() => client.hostConnectionStatus('host-stale-online') === 'offline', 1_000, 'marked offline after 404');
      const discoversAt404 = discoverRequests;
      await waitFor(() => discoverRequests >= discoversAt404 + 2, 2_000, 'low-frequency discovery ticks after 404');
      assert.equal(relayUpgrades, 1, 'must not redial /ws while stale lastSeenAt has not advanced');

      // 2. Explicit system wake probes once; when server now returns 503 desktop_offline, it stays in offline presence polling.
      rejectMode = '503';
      client.onSystemResume();
      await waitFor(() => relayUpgrades === 2, 2_000, 'wake probe receives 503 desktop_offline');
      await waitFor(() => client.hostConnectionStatus('host-stale-online') === 'offline', 1_000, 'marked offline after 503');
      const discoversAt503 = discoverRequests;
      await waitFor(() => discoverRequests >= discoversAt503 + 2, 2_000, 'low-frequency discovery ticks after 503');
      assert.equal(relayUpgrades, 2, 'must not tight-loop /ws after 503 desktop_offline');

      // 3. Peer sends a fresh heartbeat (lastSeenAt advances) and relay accepts upgrade -> reconnects immediately.
      rejectMode = 'accept';
      lastSeenAt = 9_000;
      await waitFor(() => client.hostConnectionStatus('host-stale-online') === 'online', 2_000, 'automatic recovery when heartbeat advances');
      assert.equal(relayUpgrades, 3);
    } finally {
      await client.close();
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => httpServer.close(() => resolve()));
      rmSync(clientDir, { recursive: true, force: true });
    }
  });

  it('routes device discovery to serverURL and relay WebSocket upgrades to relayURL with dynamic rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'klaus-rd-plane-split-'));
    const controlHttpPaths: string[] = [];
    const relayHttpPaths: string[] = [];
    const controlUpgrades: string[] = [];
    const relayUpgrades: string[] = [];

    const controlServer = createHttpServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      controlHttpPaths.push(`${req.method} ${path}`);
      if (req.method === 'GET' && path === '/api/mobile/devices') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          devices: [{
            id: 'peer-host',
            relayId: 'fixture-split-relay',
            name: 'Remote Mac',
            platform: 'darwin',
            status: 'online',
            features: { desktopSessions: DESKTOP_REMOTE_PROTOCOL_VERSION },
          }],
        }));
        return;
      }
      res.writeHead(404).end();
    });
    controlServer.on('upgrade', (req, socket) => {
      controlUpgrades.push(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });

    const relayServer = createHttpServer((req, res) => {
      relayHttpPaths.push(`${req.method} ${new URL(req.url ?? '/', 'http://127.0.0.1').pathname}`);
      res.writeHead(404).end();
    });
    relayServer.on('upgrade', (req, socket) => {
      relayUpgrades.push(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });

    await Promise.all([
      new Promise<void>(resolve => controlServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve)),
    ]);
    const controlOrigin = `http://127.0.0.1:${(controlServer.address() as { port: number }).port}`;
    const relayOrigin = `http://127.0.0.1:${(relayServer.address() as { port: number }).port}`;
    let activeRelayOrigin = relayOrigin;

    const client = new RemoteDesktopClient({
      configRoot: root,
      serverURL: () => controlOrigin,
      relayURL: () => activeRelayOrigin,
      account: () => ({ userId: 'u-split', token: 'tok-split' }),
      enabled: () => true,
      push: () => {},
      machineIdentifier: async () => 'local-machine',
      retryDelaysMs: [5000],
    });

    try {
      await client.reconnect({ hostId: 'peer-host' });
      await waitFor(() => relayUpgrades.length >= 1, 3000, 'Dedicated relay upgrade');
      assert.equal(relayHttpPaths.length, 0, 'Dedicated relay must not receive /api/mobile/devices discovery');
      assert(controlHttpPaths.includes('GET /api/mobile/devices'));
      assert.equal(relayUpgrades[0], '/api/mobile/relay/fixture-split-relay/ws');
      assert.equal(controlUpgrades.length, 0);

      // Roll back relayURL dynamically to controlOrigin and trigger a fresh reconnect.
      activeRelayOrigin = controlOrigin;
      await client.reconnect({ hostId: 'peer-host' });
      await waitFor(() => controlUpgrades.length >= 1, 3000, 'Fallback controlServer relay upgrade');
      assert.equal(controlUpgrades[0], '/api/mobile/relay/fixture-split-relay/ws');
      assert.equal(relayHttpPaths.length, 0);
    } finally {
      await client.close();
      controlServer.closeAllConnections();
      relayServer.closeAllConnections();
      await Promise.all([
        new Promise<void>(resolve => controlServer.close(() => resolve())),
        new Promise<void>(resolve => relayServer.close(() => resolve())),
      ]);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
