import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { DESKTOP_REMOTE_FORBIDDEN_PANEL_KINDS, DESKTOP_REMOTE_PROTOCOL_VERSION, desktopRemoteChannelAllowed, desktopRemotePanelAllowed } from '../contracts/desktop-remote';
import { EngineManager } from '../main/engine/manager';
import type { Json } from '../main/ipc/contract';
import { ChannelRegistry } from '../main/ipc/registry';
import { MobileBridgeService } from '../main/services/mobile/service';
import { RemoteDesktopClient } from '../main/services/remote-desktop-client';
import { RemoteExecutionHost } from '../main/services/remote-execution-host';
import { WorkspaceStore } from '../main/services/workspaces';

const REPO_ROOT = join(__dirname, '..', '..');
const ENGINE_CANDIDATES = [
  join(REPO_ROOT, 'resources', 'bin', 'darwin-arm64', 'klaus-agent-stdio'),
  join(REPO_ROOT, 'resources', 'bin', 'x86_64-apple-darwin', 'klaus-agent-stdio'),
  join(REPO_ROOT, 'resources', 'bin', 'x86_64-pc-windows-msvc', 'klaus-agent-stdio.exe'),
  join(REPO_ROOT, 'resources', 'bin', 'x86_64-unknown-linux-gnu', 'klaus-agent-stdio'),
];
const ENGINE_BINARY = process.env.KLAUS_ENGINE_BINARY ?? ENGINE_CANDIDATES.find(candidate => existsSync(candidate));

describe('remote-execution-host-live end-to-end over WebSocket + klaus app-server', { skip: !ENGINE_BINARY }, () => {
  it('executes workspace files, git/diff, fuzzy file search, and PTYs through klaus app-server without a BrowserWindow and rejects rich-media channels', async () => {
    const rawTmp = mkdtempSync(join(tmpdir(), 'klaus-remote-exec-live-'));
    const rootDir = realpathSync(rawTmp);
    const serverConfigDir = join(rootDir, 'server-config');
    const clientConfigDir = join(rootDir, 'client-config');
    const repoDir = join(rootDir, 'sample-repo');
    mkdirSync(serverConfigDir, { recursive: true });
    mkdirSync(clientConfigDir, { recursive: true });
    mkdirSync(join(repoDir, 'src'), { recursive: true });

    writeFileSync(join(repoDir, 'src', 'hello.ts'), 'export const greeting = "hello";\n', 'utf8');
    writeFileSync(join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'src', 'hello.ts'), 'export const greeting = "hello remote engine";\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'extra.ts'), 'export const extra = 42;\n', 'utf8');

    const prevConfigEnv = process.env.KLAUS_CONFIG_DIR;
    const prevShellEnv = process.env.SHELL;
    process.env.KLAUS_CONFIG_DIR = serverConfigDir;
    process.env.SHELL = '/bin/sh';

    const engineManager = new EngineManager('0.7.31-test');
    let managedEngine: Awaited<ReturnType<EngineManager['attach']>> | undefined;

    const account = { token: 'tok-live-remote-exec-123456', userId: 'user-live-1', email: 'live@example.com' };
    let bridge: MobileBridgeService | undefined;
    let client: RemoteDesktopClient | undefined;
    const relayHttp = createHttpServer();
    const relayWss = new WebSocketServer({ noServer: true });
    const receivedEvents: Array<{ channel: string; args: unknown[] }> = [];

    try {
      managedEngine = await engineManager.attach({
        command: ENGINE_BINARY!,
        args: [],
        cwd: repoDir,
        env: [['KLAUS_CONFIG_DIR', serverConfigDir]],
      });

      const workspaces = new WorkspaceStore({
        configRoot: serverConfigDir,
        onSessionWorkdirChanged: () => {},
        push: () => {},
        pickDirectory: async () => null,
      });
      workspaces.projectsAdd({ path: repoDir });
      await workspaces.setWorkdir({ sessionId: 'sess-remote-1', dir: repoDir });

      const headlessRegistry = new ChannelRegistry();
      headlessRegistry.register('projects:list', () => workspaces.projectsList(), 'test');
      headlessRegistry.register('session:list', () => [{ id: 'sess-remote-1', title: 'Remote Engine Session', cwd: repoDir, updatedAt: Date.now() }], 'test');

      const remoteHost = new RemoteExecutionHost({
        configRoot: serverConfigDir,
        headlessRegistry,
        workspaces,
        requestEngine: (method, params) => managedEngine!.client.request(method, (params ?? {}) as Record<string, Json>) as Promise<Json>,
        engineEvents: engineManager,
        push: () => {},
        sideQuestion: async () => ({ response: 'stub summary' }),
      });

      let currentDirectAd: { version?: number; certSha256?: string; endpoints?: Array<{ host: string; port: number; kind: string }> } | null = null;
      let registeredDeviceId = '';
      let registeredRelayId = '';
      relayHttp.on('request', (req, res) => {
        if (req.url?.startsWith('/api/mobile/devices/')) {
          let body = '';
          req.on('data', chunk => { body += String(chunk); });
          req.on('end', () => {
            try {
              const parsed = JSON.parse(body || '{}');
              if (typeof parsed?.deviceId === 'string' && parsed.deviceId) registeredDeviceId = parsed.deviceId;
              if (typeof parsed?.relayId === 'string' && parsed.relayId) registeredRelayId = parsed.relayId;
              if (parsed?.features?.desktopDirect) {
                const rawAd = parsed.features.desktopDirect;
                const port = rawAd?.endpoints?.[0]?.port;
                currentDirectAd = port
                  ? { ...rawAd, endpoints: [{ host: '127.0.0.1', port, kind: 'lan' }, ...(rawAd.endpoints ?? [])] }
                  : rawAd;
              }
            } catch {}
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          });
          return;
        }
        if (req.url === '/api/mobile/devices') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            devices: registeredDeviceId ? [
              {
                id: registeredDeviceId,
                relayId: registeredRelayId || 'relay-sess-0001',
                name: 'Remote Engine Peer',
                platform: process.platform,
                status: 'online',
                appVersion: '0.7.31',
                features: {
                  desktopSessions: DESKTOP_REMOTE_PROTOCOL_VERSION,
                  desktopControlSafety: 1,
                  desktopRemoteExecution: true,
                  directTransport: 1,
                  appServerWorkspace: 1,
                  ...(currentDirectAd ? { desktopDirect: currentDirectAd } : {}),
                },
              },
            ] : [],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      let hostBridgeSocket: import('ws').WebSocket | undefined;
      const relayClients = new Map<string, import('ws').WebSocket>();
      relayHttp.on('upgrade', (req, socket, head) => {
        relayWss.handleUpgrade(req, socket, head, ws => {
          if (req.url?.endsWith('/desktop')) {
            hostBridgeSocket = ws;
            ws.on('message', raw => {
              try {
                const frame = JSON.parse(String(raw));
                if (frame.type === 'desktop_hello' && frame.friendsMessaging === 3) {
                  ws.send(JSON.stringify({ type: 'desktop_hello_ack', friendsMessaging: 3, remoteAccessEnabled: frame.remoteAccessEnabled }));
                } else if (frame.type === 'mobile_ws_message' && typeof frame.clientId === 'string') {
                  const target = relayClients.get(frame.clientId);
                  if (target && target.readyState === target.OPEN) target.send(String(frame.data ?? ''));
                } else if (frame.type === 'mobile_ws_close' && typeof frame.clientId === 'string') {
                  relayClients.get(frame.clientId)?.close(frame.code ?? 1000, frame.reason ?? '');
                }
              } catch {}
            });
            return;
          }
          const relayClientId = `rc-${Math.random().toString(36).slice(2, 10)}`;
          relayClients.set(relayClientId, ws);
          hostBridgeSocket?.send(JSON.stringify({ type: 'mobile_ws_open', clientId: relayClientId }));
          ws.on('message', data => {
            hostBridgeSocket?.send(JSON.stringify({ type: 'mobile_ws_message', clientId: relayClientId, data: String(data) }));
          });
          ws.on('close', () => {
            relayClients.delete(relayClientId);
            hostBridgeSocket?.send(JSON.stringify({ type: 'mobile_ws_close', clientId: relayClientId }));
          });
        });
      });

      await new Promise<void>(resolve => relayHttp.listen(0, '127.0.0.1', () => resolve()));
      const relayPort = (relayHttp.address() as { port: number }).port;
      const serverURL = `http://127.0.0.1:${relayPort}`;

      const engineOwner = { engine: managedEngine, generation: managedEngine.generation };
      bridge = new MobileBridgeService({
        configRoot: serverConfigDir,
        relayURL: serverURL,
        account: () => account,
        engineOwner: () => engineOwner,
        dispatch: async () => ({}),
        desktopDispatch: (channel, args, context) => remoteHost.invoke(channel, args, context),
        desktopNative: remoteHost,
        machineIdentifier: async () => 'server-machine-id-001',
        hostname: 'remote-mac',
      });
      await bridge.set({ enabled: true, allowDesktopRemoteExecution: true });

      // Wait briefly for device registration + relay desktop socket + DirectDesktopServer advertisement
      const waitDeadline = Date.now() + 5_000;
      while ((!registeredDeviceId || !hostBridgeSocket) && Date.now() < waitDeadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      assert.equal(Boolean(registeredDeviceId && hostBridgeSocket), true, 'expected target peer to register deviceId and connect relay desktop socket');
      const targetHostId = registeredDeviceId;

      client = new RemoteDesktopClient({
        configRoot: clientConfigDir,
        serverURL,
        account: () => account,
        enabled: () => true,
        requestTimeoutMs: 10_000,
        push: (channel, value) => {
          if (channel === 'remote-desktop:event' && value && typeof value === 'object') {
            const payload = value as { channel?: string; args?: unknown[] };
            if (payload.channel) receivedEvents.push({ channel: payload.channel, args: payload.args ?? [] });
          }
        },
        machineIdentifier: async () => 'client-machine-id-002',
        prewarmLimit: 0,
      });

      const hostsReply = await client.hosts({}) as { hosts: Array<{ id: string }> };
      assert.equal(hostsReply.hosts.some(h => h.id === targetHostId), true);

      // 1. Workspace tree + read + write + rename + delete via klaus app-server fs/*
      const tree = await client.invoke({
        hostId: targetHostId,
        channel: 'workspace:list',
        args: [{ sessionId: 'sess-remote-1' }],
      }) as { root: string; tree: Array<{ name: string; isDir?: boolean }> };
      assert.equal(tree.root, repoDir);
      assert.equal(tree.tree.some(e => e.name === 'src' && e.isDir === true), true);

      const readHello = await client.invoke({
        hostId: targetHostId,
        channel: 'artifacts:read',
        args: [{ sessionId: 'sess-remote-1', filePath: join(repoDir, 'src', 'hello.ts') }],
      }) as { content: string };
      assert.match(readHello.content, /hello remote engine/);

      const notePath = join(repoDir, 'src', 'notes.txt');
      writeFileSync(notePath, 'initial\n', 'utf8');
      const renamedPath = join(repoDir, 'src', 'notes-renamed.txt');
      const writeReply = await client.invoke({
        hostId: targetHostId,
        channel: 'workspace:write',
        args: [{ sessionId: 'sess-remote-1', filePath: notePath, content: 'written via app-server\n' }],
      }) as { ok?: boolean; error?: string };
      assert.equal(writeReply.ok, true, writeReply.error);
      assert.equal(readFileSync(notePath, 'utf8'), 'written via app-server\n');

      const renameReply = await client.invoke({
        hostId: targetHostId,
        channel: 'workspace:rename',
        args: [{ sessionId: 'sess-remote-1', filePath: notePath, newName: 'notes-renamed.txt' }],
      }) as { ok?: boolean; error?: string };
      assert.equal(renameReply.ok, true, renameReply.error);
      assert.equal(existsSync(notePath), false);
      assert.equal(readFileSync(renamedPath, 'utf8'), 'written via app-server\n');

      const deleteReply = await client.invoke({
        hostId: targetHostId,
        channel: 'workspace:delete',
        args: [{ sessionId: 'sess-remote-1', filePath: renamedPath }],
      }) as { ok?: boolean; error?: string };
      assert.equal(deleteReply.ok, true, deleteReply.error);
      assert.equal(existsSync(renamedPath), false);

      // 2. Git branches + diff summary + hunks via klaus app-server command/exec
      const branches = await client.invoke({
        hostId: targetHostId,
        channel: 'git:branches',
        args: [{ workdir: repoDir }],
      }) as { ok: boolean; current: string; branches: string[] };
      assert.equal(branches.ok, true);
      assert.equal(branches.current, 'main');

      const summary = await client.invoke({
        hostId: targetHostId,
        channel: 'diff:summary',
        args: [{ sessionId: 'sess-remote-1', source: 'uncommitted' }],
      }) as { files: Array<{ path: string }> };
      const changedPaths = summary.files.map(f => f.path).sort();
      assert.deepEqual(changedPaths, ['src/extra.ts', 'src/hello.ts']);

      const hunks = await client.invoke({
        hostId: targetHostId,
        channel: 'diff:hunks',
        args: [{ sessionId: 'sess-remote-1', source: 'uncommitted', filePath: 'src/hello.ts' }],
      }) as { ok: boolean; files?: Array<{ hunks?: unknown[] }> };
      assert.equal(hunks.ok, true);
      assert.equal(Array.isArray(hunks.files?.[0]?.hunks) && hunks.files[0].hunks.length > 0, true);

      // 3. Fuzzy file search via klaus app-server workspace/fileSearch*
      const oneShotSearch = await client.invoke({
        hostId: targetHostId,
        channel: 'engine:workspaceFileSearch',
        args: [{ sessionId: 'sess-remote-1', query: 'hello', limit: 10 }],
      }) as Array<{ rel: string; name: string }>;
      assert.equal(Array.isArray(oneShotSearch) && oneShotSearch.some(f => f.rel.endsWith('hello.ts')), true);

      const searchSession = await client.invoke({
        hostId: targetHostId,
        channel: 'engine:workspaceFileSearchSessionStart',
        args: [{ sessionId: 'sess-remote-1' }],
      }) as { sessionId: string; scanned: number };
      assert.equal(Boolean(searchSession.sessionId), true);

      const sessionSearchReply = await client.invoke({
        hostId: targetHostId,
        channel: 'engine:workspaceFileSearchSessionQuery',
        args: [{ sessionId: searchSession.sessionId, query: 'extra', limit: 10 }],
      }) as Array<{ rel: string; name: string }>;
      assert.equal(Array.isArray(sessionSearchReply) && sessionSearchReply.some(f => f.rel.endsWith('extra.ts')), true);

      await client.invoke({
        hostId: targetHostId,
        channel: 'engine:workspaceFileSearchSessionStop',
        args: [{ sessionId: searchSession.sessionId }],
      });

      // 4. Interactive PTY via klaus app-server process/*
      const termStarted = await client.invoke({
        hostId: targetHostId,
        channel: 'terminal:start',
        args: [{ id: 'term-remote-1', sessionId: 'sess-remote-1', cols: 80, rows: 24 }],
      }) as { ok: boolean; id: string; error?: string };
      assert.equal(termStarted.ok, true, termStarted.error);
      assert.equal(termStarted.id, 'term-remote-1');

      await client.invoke({
        hostId: targetHostId,
        channel: 'terminal:write',
        args: [{ id: termStarted.id, data: 'printf "REMOTE_PTY_OK_%s\\n" "$((20+22))"\nexit 0\n' }],
      });

      const ptyDeadline = Date.now() + 8_000;
      let combinedPty = '';
      let sawExit = false;
      while (Date.now() < ptyDeadline && (!combinedPty.includes('REMOTE_PTY_OK_42') || !sawExit)) {
        combinedPty = receivedEvents
          .filter(e => e.channel === 'terminal:data' && (e.args[0] as { id?: string })?.id === termStarted.id)
          .map(e => String((e.args[0] as { data?: string })?.data ?? ''))
          .join('');
        sawExit = receivedEvents.some(e => e.channel === 'terminal:exit' && (e.args[0] as { id?: string })?.id === termStarted.id);
        if (!combinedPty.includes('REMOTE_PTY_OK_42') || !sawExit) {
          await new Promise(r => setTimeout(r, 40));
        }
      }
      assert.match(combinedPty, /REMOTE_PTY_OK_42/);
      assert.equal(sawExit, true);

      // 5. Forbidden rich-media / local-window channels are rejected at the contract boundary
      for (const forbidden of ['digram:list', 'model3d:get', 'browser-use:state', 'canvas:panel-show', 'artifacts:widget-url', 'run-preview:open']) {
        assert.equal(desktopRemoteChannelAllowed(forbidden), false, `${forbidden} must not be allowed remotely`);
        await assert.rejects(
          () => client!.invoke({ hostId: targetHostId, channel: forbidden, args: [{ sessionId: 'sess-remote-1' }] }),
        );
      }
      for (const forbiddenPanel of DESKTOP_REMOTE_FORBIDDEN_PANEL_KINDS) {
        assert.equal(desktopRemotePanelAllowed(forbiddenPanel), false);
      }
    } finally {
      await client?.close().catch(() => {});
      await bridge?.close().catch(() => {});
      remoteHostCleanup(managedEngine, engineManager);
      relayWss.close();
      await new Promise<void>(resolve => relayHttp.close(() => resolve()));
      if (prevConfigEnv === undefined) delete process.env.KLAUS_CONFIG_DIR;
      else process.env.KLAUS_CONFIG_DIR = prevConfigEnv;
      if (prevShellEnv === undefined) delete process.env.SHELL;
      else process.env.SHELL = prevShellEnv;
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

function remoteHostCleanup(
  managedEngine: Awaited<ReturnType<EngineManager['attach']>> | undefined,
  engineManager: EngineManager,
): void {
  if (managedEngine) {
    void engineManager.release(managedEngine.key).catch(() => {});
  }
  void engineManager.shutdownAll().catch(() => {});
}
