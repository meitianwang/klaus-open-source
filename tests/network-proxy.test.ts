import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectSystemProxy,
  parseMacOsScutilProxy,
  parseMacOsTunState,
  parseNodeNetworkTunInterfaces,
  parseWindowsRegistryProxy,
  parseWindowsTunInterfaces,
  probeLoopbackProxyPort,
  toElectronProxyConfig,
} from '../main/app/system-proxy';
import { NetworkProxyService, type SecretCipher } from '../main/services/network-proxy';
import { AccountService } from '../main/services/account-service';
import { probeHttpThroughProxy, scanLocalProxyPorts } from '../main/services/proxy-tunnel';
import type { Json } from '../main/ipc/contract';
import { Harness, assert, assertDeepEqual, assertEqual } from './harness';

function listenServer(server: http.Server | net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function trackSockets(server: http.Server | net.Server): Set<net.Socket> {
  const sockets = new Set<net.Socket>();
  server.on('connection', (sock: net.Socket) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  return sockets;
}

function closeServer(server: http.Server | net.Server, sockets?: Set<net.Socket>): Promise<void> {
  for (const sock of sockets ?? []) sock.destroy();
  return new Promise(resolve => server.close(() => resolve()));
}

/** Minimal HTTP forward + CONNECT proxy server for loopback integration tests. */
function createHttpProxyServer(expectedBasicToken?: string) {
  const seenRequests: string[] = [];
  const server = http.createServer((req, res) => {
    if (expectedBasicToken && req.headers['proxy-authorization'] !== `Basic ${expectedBasicToken}`) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' });
      res.end('proxy auth required');
      return;
    }
    if (req.url === '*') {
      res.writeHead(200);
      res.end();
      return;
    }
    const targetUrl = new URL(req.url ?? 'http://127.0.0.1/');
    seenRequests.push(`${req.method} ${targetUrl.href}`);
    const forwardHost = targetUrl.hostname.endsWith('.example.invalid') ? '127.0.0.1' : targetUrl.hostname;
    const proxyReq = http.request(
      {
        hostname: forwardHost,
        port: Number(targetUrl.port) || 80,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method,
        headers: { ...req.headers, host: targetUrl.host },
      },
      proxyRes => {
        res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', err => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(proxyReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    if (expectedBasicToken && req.headers['proxy-authorization'] !== `Basic ${expectedBasicToken}`) {
      clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const [host, portStr] = (req.url ?? '').split(':');
    const port = Number(portStr) || 443;
    seenRequests.push(`CONNECT ${host}:${port}`);
    const upstream = net.connect(port, host || '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  return { server, seenRequests };
}

/** Minimal SOCKS5 (RFC 1928 + RFC 1929 username/password + ATYP 0x01/0x03) server. */
function createSocks5ProxyServer(auth?: { username: string; password: string }) {
  const seenTargets: string[] = [];
  const server = net.createServer(socket => {
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buf = Buffer.alloc(0);

    const processBuffer = () => {
      if (stage === 'greeting') {
        if (buf.length < 1) return;
        if (buf[0] !== 0x05) {
          socket.destroy();
          return;
        }
        if (buf.length < 2) return;
        const nmethods = buf[1]!;
        if (buf.length < 2 + nmethods) return;
        const methods = buf.subarray(2, 2 + nmethods);
        buf = buf.subarray(2 + nmethods);
        if (auth) {
          if (!methods.includes(0x02)) {
            socket.end(Buffer.from([0x05, 0xff]));
            return;
          }
          socket.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          socket.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        }
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ulen = buf[1]!;
        if (buf.length < 3 + ulen) return;
        const plen = buf[2 + ulen]!;
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString('utf8');
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buf = buf.subarray(3 + ulen + plen);
        if (user !== auth?.username || pass !== auth?.password) {
          socket.end(Buffer.from([0x01, 0x01]));
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
      }

      if (stage === 'request') {
        if (buf.length < 4) return;
        const atyp = buf[3]!;
        let targetHost = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          targetHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const domainLen = buf[4]!;
          if (buf.length < 5 + domainLen + 2) return;
          targetHost = buf.subarray(5, 5 + domainLen).toString('utf8');
          offset = 5 + domainLen;
        } else {
          socket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const targetPort = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        stage = 'tunnel';
        seenTargets.push(`${targetHost}:${targetPort}`);

        const connectHost = targetHost.endsWith('.example.invalid')
          ? '127.0.0.1'
          : targetHost;
        const upstream = net.connect(targetPort, connectHost, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length) upstream.write(rest);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
      }
    };

    socket.on('data', chunk => {
      if (stage === 'tunnel') return;
      buf = Buffer.concat([buf, chunk]);
      processBuffer();
    });
  });

  return { server, seenTargets };
}

const h = new Harness();

void h.test('parses macOS scutil proxy and distinguishes idle utun from active TUN default route', () => {
  const scutilSample = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : *.corp.example.invalid
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}`;
  const parsed = parseMacOsScutilProxy(scutilSample);
  assertEqual(parsed.detected, true, 'macOS proxy detected');
  assertEqual(parsed.protocol, 'http', 'macOS protocol');
  assertEqual(parsed.host, '127.0.0.1', 'macOS host');
  assertEqual(parsed.port, 7897, 'macOS port');
  assertDeepEqual(parsed.bypass, ['127.0.0.1', '*.corp.example.invalid'], 'macOS bypass');

  const idleTun = parseMacOsTunState(
    '   route to: default\n  interface: en0\n',
    'IPv4 network interface information\n   en0 : flags      : 0x5\nIPv6 network interface information\n   utun0 : flags : 0x1\n',
  );
  assertEqual(idleTun.tunActive, false, 'idle IPv6 utun0 must not trigger TUN hint');

  const activeTun = parseMacOsTunState(
    '   route to: default\n  interface: utun4\n',
    'IPv4 network interface information\n   utun4 : flags : 0x7\n',
  );
  assertEqual(activeTun.tunActive, true, 'default route utun4 marks TUN active');
  assertDeepEqual(activeTun.tunInterfaces, ['utun4'], 'active TUN interface list');
});

void h.test('parses Windows Internet Settings proxy and Electron proxy rules', async () => {
  const winHttp = parseWindowsRegistryProxy({
    proxyEnable: '0x1',
    proxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7891',
    proxyOverride: 'localhost;*.internal.example.invalid;<local>',
  });
  assertEqual(winHttp.detected, true, 'Windows proxy enabled');
  assertEqual(winHttp.protocol, 'http', 'Windows HTTPS proxy protocol');
  assertEqual(winHttp.port, 7891, 'Windows prefers https= entry');

  const winTun = parseWindowsTunInterfaces(
    'Idx     Met         MTU          State                Name\n  12      5        1500          connected     sing-box-tun\n',
  );
  assertEqual(winTun.tunActive, true, 'Windows TUN detected');
  assertDeepEqual(winTun.tunInterfaces, ['sing-box-tun'], 'Windows TUN interface');

  const zhWinTun = parseWindowsTunInterfaces([
    'Idx     Met         MTU          状态                名称',
    '---  ----------  ----------  ------------  ---------------------------',
    '  1          75  4294967295  已连接           Loopback Pseudo-Interface 1',
    ' 14          25        1500  已连接           以太网',
    ' 15          25        1500  已连接           Teredo Tunneling Pseudo-Interface',
    ' 18           5        1500  已连接           ClashMeta',
    ' 19           5        1500  已断开连接        singbox_tun',
    ' 20           5        1500  已連線           Mihomo',
  ].join('\n'));
  assertEqual(zhWinTun.tunActive, true, 'Localized Chinese Windows TUN detected');
  assertDeepEqual(zhWinTun.tunInterfaces, ['ClashMeta', 'Mihomo'], 'Only connected TUN interfaces match');

  const nodeTun = parseNodeNetworkTunInterfaces({
    '以太网': [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '192.168.1.10/24' }],
    'Clash': [{ address: '172.19.0.1', netmask: '255.255.255.252', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '172.19.0.1/30' }],
    '本地连接 2': [{ address: '198.18.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.18.0.1/16' }],
  });
  assertEqual(nodeTun.tunActive, true, 'Locale-independent os.networkInterfaces TUN detected');
  assertDeepEqual(nodeTun.tunInterfaces, ['Clash', '本地连接 2'], 'Named TUN and RFC 2544 fake-IP TUN both detected');

  const winPacOnly = parseWindowsRegistryProxy({
    proxyEnable: '0x0',
    proxyServer: '',
    autoConfigUrl: 'http://127.0.0.1:7890/pac',
  });
  assertEqual(winPacOnly.detected, false, 'PAC-only Windows registry has no fixed proxy endpoint');
  assertEqual(winPacOnly.pacEnabled, true, 'Windows AutoConfigURL enables pacEnabled');

  const winNoPac = parseWindowsRegistryProxy({
    proxyEnable: '0x0',
    proxyServer: '',
    autoConfigUrl: '',
  });
  assertEqual(winNoPac.pacEnabled, undefined, 'Empty AutoConfigURL does not enable pacEnabled');

  const winDetected = await detectSystemProxy(
    'win32',
    async (file, args) => {
      if (file === 'reg.exe' && args.includes('ProxyEnable')) return '    ProxyEnable    REG_DWORD    0x0\n';
      if (file === 'reg.exe' && args.includes('AutoConfigURL')) return '    AutoConfigURL    REG_SZ    http://127.0.0.1:7897/proxy.pac\n';
      // Simulate garbled GBK/CP936 state column decoded as UTF-8 replacement characters.
      if (file === 'netsh.exe') return ' 18  5  1500  \uFFFD\uFFFD\uFFFD\uFFFD  Clash\n';
      return '';
    },
    {
      env: {},
      networkInterfaces: () => ({
        Clash: [{ address: '198.18.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.18.0.1/16' }],
      }),
    },
  );
  assertEqual(winDetected.pacEnabled, true, 'detectSystemProxy reads Windows AutoConfigURL PAC');
  assertEqual(winDetected.tunActive, true, 'detectSystemProxy detects TUN via os.networkInterfaces even when netsh is garbled');
  assertDeepEqual(winDetected.tunInterfaces, ['Clash'], 'detectSystemProxy merges TUN interface names');

  const electronCfg = toElectronProxyConfig({ protocol: 'socks5', host: '127.0.0.1', port: 10808 }, ['*.corp.example.invalid']);
  assertEqual(electronCfg.mode, 'fixed_servers', 'Electron fixed_servers mode');
  assertEqual(electronCfg.proxyRules, 'socks5://127.0.0.1:10808', 'Electron socks5 rule');
  assert(electronCfg.proxyBypassRules?.includes('<-loopback>'), 'Electron loopback bypass preserved');
  assert(electronCfg.proxyBypassRules?.includes('*.corp.example.invalid'), 'Electron custom bypass preserved');
});

void h.test('scans local HTTP and SOCKS5 ports, encrypts proxy credentials, and runs end-to-end connectivity probes', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-network-proxy-test-'));
  let region = "SG";
  let signedIn = true;
  const targetServer = http.createServer((req, res) => {
    if (req.url?.startsWith('/cdn-cgi/trace')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`ip=198.51.100.42\nloc=${req.url.includes('claude') ? 'CN' : region}\n`);
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":"unauthorized_ok_reachable"}');
  });
  const targetSockets = trackSockets(targetServer);
  const httpProxy = createHttpProxyServer();
  const httpSockets = trackSockets(httpProxy.server);
  const socksCreds = { username: 'klaus-proxy', password: ['sec', 'ret', '99'].join('-') };
  const socksProxy = createSocks5ProxyServer(socksCreds);
  const socksSockets = trackSockets(socksProxy.server);

  const [targetPort, httpProxyPort, socksProxyPort] = await Promise.all([
    listenServer(targetServer),
    listenServer(httpProxy.server),
    listenServer(socksProxy.server),
  ]);

  try {
    const candidates = await scanLocalProxyPorts([httpProxyPort, socksProxyPort], '127.0.0.1', 1500);
    assertEqual(candidates.length, 2, 'both HTTP and SOCKS5 local proxy ports discovered');
    assertEqual(candidates.find(c => c.port === httpProxyPort)?.protocol, 'http', 'HTTP port classified');
    assertEqual(candidates.find(c => c.port === socksProxyPort)?.protocol, 'socks5', 'SOCKS5 port classified');

    // Verify SOCKS5 with RFC 1929 authentication + ATYP 0x03 remote domain name resolution!
    const socksProbe = await probeHttpThroughProxy(
      `http://trace.example.invalid:${targetPort}/cdn-cgi/trace`,
      {
        protocol: 'socks5',
        host: '127.0.0.1',
        port: socksProxyPort,
        username: socksCreds.username,
        password: socksCreds.password,
      },
      { method: 'GET', timeoutMs: 3000 },
    );
    assertEqual(socksProbe.status, 200, 'SOCKS5 authenticated tunnel status');
    assert(socksProbe.body.includes('ip=198.51.100.42'), 'SOCKS5 tunnel returned trace body');
    assert(
      socksProxy.seenTargets.includes(`trace.example.invalid:${targetPort}`),
      'SOCKS5 sent ATYP 0x03 hostname without leaking local DNS',
    );

    const schemaPath = join(process.cwd(), 'contracts', 'engine', 'klaus-app-server.schema.json');
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
      requests?: Record<
        string,
        {
          params?: { properties?: Record<string, unknown>; additionalProperties?: boolean };
          result?: { required?: string[]; properties?: Record<string, unknown> };
        }
      >;
    };
    const configResultSchema = schema.requests?.['config/read']?.result;
    const configResultKeys = new Set(Object.keys(configResultSchema?.properties ?? {}));
    assert(configResultKeys.has('values'), 'ConfigResult schema defines values');
    assert(!configResultKeys.has('config'), 'ConfigResult schema never uses legacy config key');

    const buildWireConfigResult = (desktopNetworkProxy: Json, version: string): Record<string, Json> => {
      const reply: Record<string, Json> = {
        path: join(scratch, 'config.toml'),
        version,
        values: { desktop: { networkProxy: desktopNetworkProxy } },
        resolved: {},
        sources: {},
      };
      for (const reqKey of configResultSchema?.required ?? []) {
        assert(reqKey in reply, `mock ConfigResult missing required wire field "${reqKey}"`);
      }
      for (const key of Object.keys(reply)) {
        assert(configResultKeys.has(key), `mock ConfigResult returned undeclared wire field "${key}"`);
      }
      return reply;
    };

    // Verify NetworkProxyService encrypted secret storage, config/batchWrite redaction, and engine sync
    let persistedDesktopProxy: Json = null;
    let configVersionSeq = 1;
    let injectNextWriteConflict = false;
    const engineConfigureCalls: Json[] = [];
    const xorCipher: SecretCipher = {
      isAvailable: () => true,
      encrypt: plain => Buffer.from(Buffer.from(plain, 'utf8').map(b => b ^ 0x5a)),
      decrypt: enc => Buffer.from(enc.map(b => b ^ 0x5a)).toString('utf8'),
    };

    const service = new NetworkProxyService({
      configRoot: scratch,
      platform: 'darwin',
      exec: async () => '',
      cipher: xorCipher,
      traceUrls: [`http://trace.example.invalid:${targetPort}/cdn-cgi/trace`],
      claudeTraceUrl: `http://trace.example.invalid:${targetPort}/cdn-cgi/trace?claude`,
      sourceProbeUrls: {
        antigravity: `http://anthropic.example.invalid:${targetPort}/antigravity`,
        subscription: `http://anthropic.example.invalid:${targetPort}/v1/messages`,
        qoder: `http://127.0.0.1:${targetPort}/qoder`,
        bailian: `http://anthropic.example.invalid:${targetPort}/bailian-intl`,
      },
      sourceStatus: async (source): Promise<Json> => {
        if (source === 'subscription') return { loggedIn: signedIn };
        if (source === 'qoder') return { loggedIn: true };
        if (source === 'bailian') return { loggedIn: true, region: 'intl' };
        return { loggedIn: false };
      },
      request: async (method, params) => {
        if (method === 'config/read') {
          return buildWireConfigResult(persistedDesktopProxy, `v${configVersionSeq}`);
        }
        if (method === 'config/batchWrite') {
          if (injectNextWriteConflict) {
            injectNextWriteConflict = false;
            configVersionSeq += 1;
            throw new Error('CONFIG_VERSION_CONFLICT: expectedVersion mismatch');
          }
          const payload = (params ?? {}) as { expectedVersion?: string; edits: Array<{ value: Json }> };
          if (payload.expectedVersion && payload.expectedVersion !== `v${configVersionSeq}`) {
            throw new Error('CONFIG_VERSION_CONFLICT: stale version');
          }
          configVersionSeq += 1;
          persistedDesktopProxy = payload.edits[0]?.value ?? null;
          return buildWireConfigResult(persistedDesktopProxy, `v${configVersionSeq}`);
        }
        if (method === 'engine/configureNetworkProxy') {
          engineConfigureCalls.push(params ?? null);
          const payload = (params ?? {}) as Record<string, unknown>;
          return { generation: engineConfigureCalls.length, hasPassword: Boolean(payload.password) };
        }
        return { ok: true };
      },
    });

    const paramSchema = schema.requests?.['engine/configureNetworkProxy']?.params;
    assert(Boolean(paramSchema?.properties), 'EngineConfigureNetworkProxyParams exists in app-server schema');
    assertEqual(paramSchema?.additionalProperties, false, 'EngineConfigureNetworkProxyParams enforces additionalProperties:false');
    const allowedRpcKeys = new Set(Object.keys(paramSchema?.properties ?? {}));
    const assertValidRpcParams = (payload: Record<string, unknown>) => {
      for (const key of Object.keys(payload)) {
        assert(allowedRpcKeys.has(key), `engine/configureNetworkProxy sent undeclared field "${key}"`);
      }
    };

    const updated = await service.updateConfig({
      mode: 'manual',
      protocol: 'socks5',
      host: '127.0.0.1',
      port: socksProxyPort,
      authEnabled: true,
      username: socksCreds.username,
      password: socksCreds.password,
      bypass: ['*.corp.example.invalid'],
    });

    assertEqual(updated.config.hasPassword, true, 'snapshot reports encrypted password exists');
    assert(!('password' in (persistedDesktopProxy as unknown as Record<string, unknown>)), 'plaintext password never written to config.toml');
    const rawSecretBytes = readFileSync(join(scratch, 'network-proxy-auth.bin'));
    assert(!rawSecretBytes.toString('utf8').includes(socksCreds.password), 'disk secret file is encrypted');
    assertDeepEqual(updated.internationalSources, ['bailian'], 'dual-site international Bailian detected');
    assert(engineConfigureCalls.length >= 1, 'engine/configureNetworkProxy invoked');
    for (const call of engineConfigureCalls) {
      assertValidRpcParams((call ?? {}) as Record<string, unknown>);
    }
    const lastEngineSync = engineConfigureCalls.at(-1) as Record<string, unknown>;
    assertEqual(lastEngineSync.password, socksCreds.password, 'engine received password over IPC for CredentialStore');
    assertEqual(lastEngineSync.systemProxyUrl, null, 'absent OS proxy sent as explicit null to clear stale runtime state');

    // Run end-to-end testConnection: should probe trace + signed-in overseas (`subscription`) + signed-in intl (`bailian`), NOT domestic (`qoder`)!
    const testReply = await service.testConnection();
    assertEqual(testReply.result.ok, true, 'end-to-end proxy test succeeded');
    assertEqual(testReply.result.exitIp, '198.51.100.42', 'parsed exit IP');
    assertEqual(testReply.result.exitCountry, 'SG', 'parsed exit country');
    const probedSources = testReply.result.sources.map(s => s.source).sort();
    assertDeepEqual(probedSources, ['antigravity', 'bailian', 'subscription'], 'preflight and connected sources are probed');
    assert(testReply.result.sources.every(s => s.ok), 'all proxied source probes reachable');

    signedIn = false;
    region = 'HK';
    const hk = (await service.testConnection()).result;
    assertEqual(hk.regionSupported, false, 'Hong Kong exit is unsupported');
    assert(hk.sources.some(source => source.source === 'subscription' && source.ok), 'probes signed-out subscription');
    assert(hk.sources.some(source => source.source === 'antigravity' && source.ok), 'probes signed-out Antigravity');
    region = 'US';
    const split = (await service.testConnection()).result;
    assertEqual(split.exitCountry, 'US', 'general trace uses US exit');
    assertEqual(split.claudeExitCountry, 'CN', 'Claude trace uses CN exit');
    assertEqual(split.claudeTraceMatch, false, 'split egress is flagged');

    // Verify engine respawn / boot sync re-hydrates decrypted password, and clearPassword sends password=""
    await service.syncToEngine();
    assertEqual((engineConfigureCalls.at(-1) as Record<string, unknown>).password, socksCreds.password, 'respawn sync re-hydrates cached encrypted password');
    const cleared = await service.updateConfig({ authEnabled: false, username: '', clearPassword: true });
    assertEqual(cleared.config.hasPassword, false, 'password cleared from snapshot');
    assertEqual((engineConfigureCalls.at(-1) as Record<string, unknown>).password, '', 'clearPassword maps to wire password=""');

    // Verify mode switching (`manual` -> `direct` -> `system`) and per-source overrides persist across `getSnapshot()` reads
    // against real `wire::ConfigResult.values` (and survive a concurrent expectedVersion conflict).
    injectNextWriteConflict = true;
    const switchedDirect = await service.updateConfig({ mode: 'direct' });
    assertEqual(switchedDirect.config.mode, 'direct', 'updateConfig returns mode=direct');
    const rereadDirect = await service.getSnapshot();
    assertEqual(rereadDirect.config.mode, 'direct', 'getSnapshot reads mode=direct from ConfigResult.values without snapping back to system');

    await service.updateConfig({ mode: 'system', sourceOverrides: { qoder: true, cursor: false } });
    const rereadOverrides = await service.getSnapshot();
    assertEqual(rereadOverrides.config.mode, 'system', 'getSnapshot reads mode=system');
    assertDeepEqual(rereadOverrides.config.sourceOverrides, { qoder: true, cursor: false }, 'getSnapshot preserves sourceOverrides');

    await service.updateConfig({ sourceOverrides: { qoder: null } });
    const rereadPartialClear = await service.getSnapshot();
    assertDeepEqual(rereadPartialClear.config.sourceOverrides, { cursor: false }, 'null entry removes single source override while keeping others');
  } finally {
    await Promise.all([
      closeServer(targetServer, targetSockets),
      closeServer(httpProxy.server, httpSockets),
      closeServer(socksProxy.server, socksSockets),
    ]);
    rmSync(scratch, { recursive: true, force: true });
  }
});

void h.test('system proxy watcher automatically syncs dynamic OS proxy enable and disable transitions', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-proxy-watch-test-'));
  let osProxyEnabled = false;
  const syncedUrls: Array<string | null> = [];
  const service = new NetworkProxyService({
    configRoot: scratch,
    platform: 'darwin',
    exec: async (_file, args) => {
      if (args.includes('--proxy')) {
        return osProxyEnabled
          ? '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n}\n'
          : '<dictionary> {\n  HTTPSEnable : 0\n}\n';
      }
      return '';
    },
    request: async (method, params) => {
      if (method === 'config/read') {
        return {
          path: join(scratch, 'config.toml'),
          version: 'v1',
          values: { desktop: { networkProxy: { mode: 'system' } } },
          resolved: {},
          sources: {},
        };
      }
      if (method === 'engine/configureNetworkProxy') {
        syncedUrls.push(((params as Record<string, unknown>)?.systemProxyUrl as string | null) ?? null);
        return { generation: syncedUrls.length, hasPassword: false };
      }
      return { ok: true };
    },
  });

  try {
    await service.syncToEngine();
    assertEqual(syncedUrls.at(-1), null, 'boot without OS proxy sends null');
    service.startSystemWatcher(25);

    osProxyEnabled = true;
    const deadline1 = Date.now() + 1500;
    while (syncedUrls.at(-1) !== 'http://127.0.0.1:7890' && Date.now() < deadline1) {
      await new Promise(r => setTimeout(r, 15));
    }
    assertEqual(syncedUrls.at(-1), 'http://127.0.0.1:7890', 'turning on OS proxy automatically syncs to engine');

    osProxyEnabled = false;
    const deadline2 = Date.now() + 1500;
    while (syncedUrls.at(-1) !== null && Date.now() < deadline2) {
      await new Promise(r => setTimeout(r, 15));
    }
    assertEqual(syncedUrls.at(-1), null, 'turning off OS proxy automatically clears engine system proxy');
  } finally {
    service.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

void h.test('preserves Chromium system PAC mode, honors HTTPS_PROXY env fallback, and ignores dead loopback zombie proxies', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-proxy-compat-test-'));
  const liveProxy = http.createServer((_req, res) => res.end('ok'));
  const livePort = await listenServer(liveProxy);

  // Allocate and immediately close a port so it is guaranteed ECONNREFUSED on loopback.
  const deadServer = net.createServer();
  const deadPort = await listenServer(deadServer);
  await new Promise<void>(resolve => deadServer.close(() => resolve()));

  try {
    // 1. Dead zombie loopback entry in scutil --proxy must be ignored instead of breaking connectivity.
    const zombieDetected = await detectSystemProxy(
      'darwin',
      async (_file, args) =>
        args.includes('--proxy')
          ? `<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : ${deadPort}\n}\n`
          : '',
      { env: {}, probeLoopback: probeLoopbackProxyPort },
    );
    assertEqual(zombieDetected.detected, false, 'closed loopback OS proxy port is ignored');

    // 2. Ambient HTTPS_PROXY environment variable is honored when OS system proxy is off.
    const envDetected = await detectSystemProxy(
      'darwin',
      async (_file, args) => (args.includes('--proxy') ? '<dictionary> {\n  HTTPSEnable : 0\n}\n' : ''),
      {
        env: { HTTPS_PROXY: `http://127.0.0.1:${livePort}`, NO_PROXY: 'corp.example.invalid' },
        probeLoopback: probeLoopbackProxyPort,
      },
    );
    assertEqual(envDetected.detected, true, 'live HTTPS_PROXY env fallback is detected on macOS');
    assertEqual(envDetected.proxyUrl, `http://127.0.0.1:${livePort}`, 'HTTPS_PROXY normalized');
    assert(envDetected.bypass.includes('corp.example.invalid'), 'NO_PROXY merged');

    // 3. Electron sessions stay on { mode: 'system' } (preserving PAC scripts) when mode='system' has no fixed endpoint,
    //    and only switch to { mode: 'direct' } when mode='direct' or surface toggle is disabled.
    const appliedBrowserConfigs: unknown[] = [];
    const appliedSubConfigs: unknown[] = [];
    const fakeBrowserSession = {
      setProxy: async (cfg: unknown) => { appliedBrowserConfigs.push(cfg); },
    } as unknown as Electron.Session;
    const modelRoute: unknown[] = [];
    const fakeModel = {
      setProxy: async (cfg: unknown) => { modelRoute.push(cfg); },
      fetch: async (_url: string, init: RequestInit) => { modelRoute.push(init.credentials); return new Response('ok'); },
    } as unknown as Electron.Session;
    const fakeSubSession = {
      setProxy: async (cfg: unknown) => { appliedSubConfigs.push(cfg); },
    } as unknown as Electron.Session;

    let currentDesktopCfg: Record<string, unknown> = { mode: 'system', browserAndSearch: true };
    const service = new NetworkProxyService({
      configRoot: scratch,
      platform: 'darwin',
      exec: async (_file, args) =>
        args.includes('--proxy')
          ? '<dictionary> {\n  HTTPSEnable : 0\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://pac.example.invalid/proxy.pac\n}\n'
          : '',
      browserSessions: () => [fakeBrowserSession],
      defaultSession: () => undefined,
      createPartitionSession: name => (name === 'network-proxy-subscriptions' ? fakeSubSession : name === 'network-proxy-models' ? fakeModel : undefined),
      request: async (method, params) => {
        if (method === 'config/read') {
          return {
            path: join(scratch, 'config.toml'),
            version: 'v1',
            values: { desktop: { networkProxy: currentDesktopCfg as Json } },
            resolved: {},
            sources: {},
          };
        }
        if (method === 'config/batchWrite') {
          const edits = (params as { edits?: Array<{ value: Record<string, unknown> }> }).edits ?? [];
          if (edits[0]?.value) currentDesktopCfg = edits[0].value;
          return {
            path: join(scratch, 'config.toml'),
            version: 'v2',
            values: { desktop: { networkProxy: currentDesktopCfg as Json } },
            resolved: {},
            sources: {},
          };
        }
        return { generation: 1, hasPassword: false };
      },
    });

    await service.syncToEngine();
    assertDeepEqual(
      appliedBrowserConfigs.at(-1),
      { mode: 'system' },
      'mode=system without fixed host:port preserves Chromium { mode: "system" } for PAC',
    );
    assertDeepEqual(
      appliedSubConfigs.at(-1),
      { mode: 'system' },
      'subscription partition also preserves { mode: "system" } for PAC',
    );

    await service.updateConfig({ browserAndSearch: false });
    await service.customModelFetch('https://example.invalid', {}, true);
    assertDeepEqual(modelRoute, [{ mode: 'system' }, 'omit'], 'custom route retains PAC without browser cookies');
    assertDeepEqual(
      appliedBrowserConfigs.at(-1),
      { mode: 'direct' },
      'disabling browserAndSearch explicitly sets { mode: "direct" }',
    );

    await service.updateConfig({ mode: 'direct', browserAndSearch: true });
    assertDeepEqual(
      appliedBrowserConfigs.at(-1),
      { mode: 'direct' },
      'mode=direct explicitly sets { mode: "direct" }',
    );
  } finally {
    await new Promise<void>(resolve => liveProxy.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  }
});

void h.test('guards zombie proxies and persists protection across restart', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-proxy-guard-'));
  let advertised = true;
  let alive = false;
  const applied: unknown[] = [];
  let config: Json = { mode: 'system' };
  const createService = () => new NetworkProxyService({
    configRoot: scratch,
    platform: 'darwin',
    exec: async (_file, args) => advertised && args.includes('--proxy')
      ? 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 18080' : '',
    probeLoopback: async () => alive,
    defaultSession: () => undefined,
    createPartitionSession: () => ({
      setProxy: async (value: unknown) => { applied.push(value); },
      fetch: async () => { throw new Error('unexpected fetch'); },
    }) as unknown as Electron.Session,
    request: async (method, params) => {
      if (method === 'config/batchWrite') config = (params as { edits: Array<{ value: Json }> }).edits[0]!.value;
      return { values: { desktop: { networkProxy: config } } };
    },
  });
  try {
    const first = createService();
    await first.syncToEngine();
    const zombie = await first.getSnapshot();
    assertEqual(zombie.system.unreachableProxyUrl, 'http://127.0.0.1:18080', 'retains zombie endpoint');
    assertEqual((await first.ensureSourceEgressAllowed('qoder')).useProxy, false, 'qoder remains direct');
    assertEqual((await first.ensureSourceEgressAllowed('subscription')).allowed, false, 'subscription is blocked');
    assert(applied.some(value => (value as { proxyRules?: string }).proxyRules === 'http=127.0.0.1:1;https=127.0.0.1:1'), 'applies sink proxy');
    assertEqual(await first.subscriptionFetch('https://example.invalid').then(() => '', (error: Error) => error.message), 'proxy_guard_blocked', 'rejects before fetch');
    assertEqual(await first.customModelFetch('https://example.invalid', {}, true).then(() => '', (error: Error) => error.message), 'proxy_guard_blocked', 'model route cannot leak to direct');
    const bypass = await first.updateConfig({ allowDirectOnce: true });
    assertEqual(bypass.protection.blocked, false, 'allows direct despite advertised dead proxy');
    assertDeepEqual(applied.at(-2), { mode: 'direct' }, 'does not reuse dead OS proxy');
    await first.updateConfig({ failClosed: true });
    assertEqual(first.getProtectionStatus().blocked, true, 'explicit setting clears the exception');
    alive = true;
    assertEqual((await first.ensureSourceEgressAllowed('subscription')).allowed, true, 'recovers upon probe');
    first.close();
    advertised = false;
    const restarted = createService();
    await restarted.syncToEngine();
    assertEqual((await restarted.ensureSourceEgressAllowed('subscription')).allowed, false, 'cold start preserves the guard');
    advertised = true;
    assertEqual((await restarted.ensureSourceEgressAllowed('subscription')).allowed, true, 'cold start recovers immediately');
    advertised = false;
    const reset = await restarted.updateConfig({ allowDirectOnce: true });
    assertEqual(reset.protection.armed, false, 'explicit reset disarms');
    assertEqual(reset.protection.blocked, false, 'explicit reset allows direct');
    restarted.close();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

void h.test('isolates per-source checks and classifies all four environment states accurately', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-proxy-isolation-'));
  let baselineCountry = 'US';
  let claudeStatus = 200;
  let claudeCountry = 'US';
  let googleAuthStatus = 302;
  let antigravityApiStatus = 404;
  let claudeApiStatus = 405;
  const seenPaths: string[] = [];

  const targetServer = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    seenPaths.push(reqUrl);
    if (reqUrl === '/trace') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`ip=203.0.113.10\nloc=${baselineCountry}\n`);
      return;
    }
    if (reqUrl === '/claude-trace') {
      res.writeHead(claudeStatus, { 'content-type': 'text/plain' });
      res.end(claudeStatus === 200 ? `ip=203.0.113.20\nloc=${claudeCountry}\n` : 'blocked');
      return;
    }
    if (reqUrl === '/google-auth') {
      res.writeHead(googleAuthStatus);
      res.end();
      return;
    }
    if (reqUrl === '/antigravity-api') {
      res.writeHead(antigravityApiStatus);
      res.end();
      return;
    }
    if (reqUrl === '/claude-api') {
      res.writeHead(claudeApiStatus);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });

  const httpProxy = createHttpProxyServer();
  const targetSockets = trackSockets(targetServer);
  const httpSockets = trackSockets(httpProxy.server);
  const [targetPort, httpProxyPort] = await Promise.all([
    listenServer(targetServer),
    listenServer(httpProxy.server),
  ]);

  try {
    const config: Json = {
      mode: 'manual',
      failClosed: true,
      protocol: 'http',
      host: '127.0.0.1',
      port: httpProxyPort,
    };
    const service = new NetworkProxyService({
      configRoot: scratch,
      platform: 'darwin',
      exec: async () => '',
      traceUrls: [`http://127.0.0.1:${targetPort}/trace`],
      claudeTraceUrl: `http://127.0.0.1:${targetPort}/claude-trace`,
      googleAuthProbeUrl: `http://127.0.0.1:${targetPort}/google-auth`,
      sourceProbeUrls: {
        antigravity: `http://127.0.0.1:${targetPort}/antigravity-api`,
        subscription: `http://127.0.0.1:${targetPort}/claude-api`,
      },
      request: async () => ({ values: { desktop: { networkProxy: config } } }),
    });

    // 1. Antigravity card isolation: even when claude.ai exits CN, Antigravity never probes claude.ai
    baselineCountry = 'US';
    claudeCountry = 'CN';
    googleAuthStatus = 302;
    antigravityApiStatus = 404;
    seenPaths.length = 0;
    const agOk = (await service.testConnection({ focusSource: 'antigravity' })).result;
    assertEqual(agOk.ok, true, 'antigravity check passes');
    assertEqual(agOk.focusSource, 'antigravity', 'focusSource echoed');
    assertEqual(agOk.claudeTraceMatch, undefined, 'antigravity check omits claudeTraceMatch');
    assertEqual(agOk.claudeExitCountry, undefined, 'antigravity check omits claudeExitCountry');
    assert(!seenPaths.includes('/claude-trace'), 'antigravity check never hits claude.ai trace');
    assert(seenPaths.includes('/google-auth'), 'antigravity check probes accounts.google.com');
    assert(seenPaths.includes('/antigravity-api'), 'antigravity check probes cloudcode-pa.googleapis.com');
    assert(!seenPaths.includes('/claude-api'), 'antigravity check skips api.anthropic.com');
    assertDeepEqual(
      agOk.domainChecks?.map(c => ({ source: c.source, domain: c.domain, status: c.status })),
      [{ source: 'antigravity', domain: 'accounts.google.com', status: 'ok' }],
      'antigravity domainChecks contains only accounts.google.com',
    );
    assertEqual(agOk.sources.length, 1, 'antigravity probes only antigravity API');
    assertEqual(agOk.sources[0]?.source, 'antigravity', 'probed source is antigravity');
    assertEqual(agOk.sources[0]?.domain, 'cloudcode-pa.googleapis.com', 'canonical antigravity domain reported');
    assertEqual(agOk.sources[0]?.ok, true, 'HTTP 404 on root API path counts as reachable');
    assert(!('oauthWindowProtected' in (agOk.guardChecks ?? {})), 'guardChecks omits retired oauthWindowProtected flag');

    // 2. Antigravity blocked by HTTP 403 on Google auth
    googleAuthStatus = 403;
    const agBlocked = (await service.testConnection({ focusSource: 'antigravity' })).result;
    assertEqual(agBlocked.domainChecks?.[0]?.status, 'blocked', 'HTTP 403 classified as blocked');
    assertEqual(agBlocked.domainChecks?.[0]?.httpStatus, 403, 'HTTP status preserved');
    googleAuthStatus = 302;

    // 3. Claude Code card isolation & 4-state verdict:
    // State (a): claude.ai -> CN (unsupported region) while baseline -> US
    baselineCountry = 'US';
    claudeStatus = 200;
    claudeCountry = 'CN';
    seenPaths.length = 0;
    const claudeUnsupported = (await service.testConnection({ focusSource: 'subscription' })).result;
    assert(!seenPaths.includes('/google-auth'), 'claude check never hits accounts.google.com');
    assert(seenPaths.includes('/claude-trace'), 'claude check hits claude.ai');
    assert(seenPaths.includes('/claude-api'), 'claude check hits api.anthropic.com');
    assertEqual(claudeUnsupported.domainChecks?.[0]?.domain, 'claude.ai', 'domain explicitly claude.ai');
    assertEqual(claudeUnsupported.domainChecks?.[0]?.status, 'unsupported_region', 'CN classified as unsupported_region');
    assertEqual(claudeUnsupported.domainChecks?.[0]?.exitCountry, 'CN', 'exitCountry=CN');
    assertEqual(claudeUnsupported.domainChecks?.[0]?.baselineCountry, 'US', 'baselineCountry=US');

    // State (b): claude.ai -> JP (supported) while baseline -> US (supported) => cross_region
    claudeCountry = 'JP';
    const claudeCross = (await service.testConnection({ focusSource: 'subscription' })).result;
    assertEqual(claudeCross.domainChecks?.[0]?.status, 'cross_region', 'JP vs US classified as cross_region');
    assertEqual(claudeCross.domainChecks?.[0]?.exitCountry, 'JP', 'exitCountry=JP');
    assertEqual(claudeCross.domainChecks?.[0]?.baselineCountry, 'US', 'baselineCountry=US');

    // State (c): claude.ai -> HTTP 503 => blocked
    claudeStatus = 503;
    const claudeBlocked = (await service.testConnection({ focusSource: 'subscription' })).result;
    assertEqual(claudeBlocked.domainChecks?.[0]?.status, 'blocked', 'HTTP 503 classified as blocked');
    assertEqual(claudeBlocked.domainChecks?.[0]?.httpStatus, 503, 'httpStatus=503');

    // State (d): all OK (claude.ai -> US, baseline -> US, API -> 405)
    claudeStatus = 200;
    claudeCountry = 'US';
    claudeApiStatus = 405;
    const claudeOk = (await service.testConnection({ focusSource: 'subscription' })).result;
    assertEqual(claudeOk.domainChecks?.[0]?.status, 'ok', 'matching US classified as ok');
    assertEqual(claudeOk.sources[0]?.domain, 'api.anthropic.com', 'canonical claude API domain');
    assertEqual(claudeOk.sources[0]?.ok, true, 'API probe reachable');

    // API HTTP 403 is flagged as failed for subscription/antigravity
    claudeApiStatus = 403;
    const claudeApiBlocked = (await service.testConnection({ focusSource: 'subscription' })).result;
    assertEqual(claudeApiBlocked.sources[0]?.ok, false, 'API HTTP 403 marks source probe failed');
    assertEqual(claudeApiBlocked.sources[0]?.status, 403, 'API HTTP 403 status preserved');
  } finally {
    await Promise.all([
      closeServer(targetServer, targetSockets),
      closeServer(httpProxy.server, httpSockets),
    ]);
    rmSync(scratch, { recursive: true, force: true });
  }
});

void h.test('AccountService routes pre-login clientConfig and desktop poll requests through NetworkProxyService.accountFetch', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-account-proxy-test-'));
  const authRequests: Array<{ method: string; url: string; body: string }> = [];
  let pollCounter = 0;

  const authServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      authRequests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
      if (req.url?.startsWith('/api/client/config')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ featureGates: { proxyReady: true } }));
        return;
      }
      if (req.url === '/api/auth/desktop/poll' && req.method === 'POST') {
        pollCounter += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (pollCounter === 1) {
          res.end(JSON.stringify({ status: 'pending' }));
          return;
        }
        res.end(
          JSON.stringify({
            status: 'ok',
            token: 'tok-proxied-login',
            user: { id: 'u-proxy-1', email: 'proxy-user@example.com', displayName: 'Proxy User' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  const authSockets = trackSockets(authServer);

  const httpProxy = createHttpProxyServer();
  const httpSockets = trackSockets(httpProxy.server);
  const socksCreds = { username: 'corp-user', password: ['p', 'a', 's', 's', '77'].join('-') };
  const socksProxy = createSocks5ProxyServer(socksCreds);
  const socksSockets = trackSockets(socksProxy.server);

  const deadServer = net.createServer();
  const [authPort, httpProxyPort, socksProxyPort, closedPort] = await Promise.all([
    listenServer(authServer),
    listenServer(httpProxy.server),
    listenServer(socksProxy.server),
    listenServer(deadServer),
  ]);
  await closeServer(deadServer);

  let persistedProxy: Json = {
    mode: 'manual',
    failClosed: true,
    protocol: 'http',
    host: '127.0.0.1',
    port: closedPort,
  };

  const cipher: SecretCipher = {
    isAvailable: () => true,
    encrypt: plain => Buffer.from(plain, 'utf8'),
    decrypt: buf => buf.toString('utf8'),
  };

  const networkProxy = new NetworkProxyService({
    configRoot: scratch,
    platform: 'darwin',
    exec: async () => '',
    cipher,
    request: async (method, params) => {
      if (method === 'config/read') {
        return { values: { desktop: { networkProxy: persistedProxy } }, version: 'v1' };
      }
      if (method === 'config/batchWrite') {
        const edits = (params as { edits?: Array<{ value?: Json }> })?.edits ?? [];
        if (edits[0]?.value !== undefined) {
          persistedProxy = edits[0].value;
        }
        return { values: { desktop: { networkProxy: persistedProxy } }, version: 'v2' };
      }
      return { ok: true };
    },
  });

  const account = new AccountService({
    configRoot: scratch,
    serverUrl: `http://auth.klaus.example.invalid:${authPort}`,
    appVersion: '0.8.18',
    pollIntervalMs: 10,
    requestTimeoutMs: 1200,
    fetch: (input, init) => networkProxy.accountFetch(input, init),
    request: async () => ({ ok: true }),
    openExternal: async () => {},
    push: () => {},
    onAuthChanged: async () => {},
  });

  try {
    // 1. Before syncToEngine runs, accountFetch hydrates persisted manual proxy (dead port) and blocks direct leak.
    const blockedCfg = (await account.clientConfig()) as { ok: boolean; error?: string };
    assertEqual(blockedCfg.ok, false, 'unreachable manual proxy blocks clientConfig without leaking direct');
    assertEqual(authRequests.length, 0, 'zero direct requests reached authServer while manual proxy was down');

    const blockedLogin = (await account.login()) as { ok: boolean; error?: string };
    assertEqual(blockedLogin.ok, false, 'unreachable manual proxy fails login poll cleanly');
    assertEqual(blockedLogin.error, 'login_server_unreachable', 'unreachable manual proxy surfaces login_server_unreachable');
    assertEqual(authRequests.length, 0, 'still zero direct requests reached authServer');

    // 2. User saves working local HTTP proxy on #login-screen -> clientConfig and login poll route through HTTP proxy.
    await networkProxy.updateConfig({
      mode: 'manual',
      protocol: 'http',
      host: '127.0.0.1',
      port: httpProxyPort,
    });

    const httpCfg = (await account.clientConfig()) as { ok: boolean; config?: { featureGates?: { proxyReady?: boolean } } };
    assertEqual(httpCfg.ok, true, 'clientConfig succeeds through manual HTTP proxy');
    assertEqual(httpCfg.config?.featureGates?.proxyReady, true, 'clientConfig payload parsed');
    assert(
      httpProxy.seenRequests.some(r => r.startsWith(`GET http://auth.klaus.example.invalid:${authPort}/api/client/config`)),
      'HTTP proxy observed GET /api/client/config',
    );

    const httpLogin = (await account.login()) as { ok: boolean; user?: { email?: string } };
    assertEqual(httpLogin.ok, true, 'desktop login completes over manual HTTP proxy');
    assertEqual(httpLogin.user?.email, 'proxy-user@example.com', 'authenticated user persisted');
    assert(
      httpProxy.seenRequests.filter(r => r === `POST http://auth.klaus.example.invalid:${authPort}/api/auth/desktop/poll`).length >= 2,
      'HTTP proxy forwarded POST /api/auth/desktop/poll requests with JSON body',
    );
    assert(
      authRequests.some(r => r.url === '/api/auth/desktop/poll' && r.body.includes('"code_verifier"')),
      'upstream received PKCE code_verifier JSON body through proxy',
    );

    // 3. Switch to authenticated SOCKS5 proxy -> logout & subsequent clientConfig route through SOCKS5 tunnel.
    await networkProxy.updateConfig({
      mode: 'manual',
      protocol: 'socks5',
      host: '127.0.0.1',
      port: socksProxyPort,
      authEnabled: true,
      username: socksCreds.username,
      password: socksCreds.password,
    });
    await account.logout(false);
    const socksCfg = (await account.clientConfig()) as { ok: boolean };
    assertEqual(socksCfg.ok, true, 'clientConfig succeeds through authenticated SOCKS5 proxy');
    assert(
      socksProxy.seenTargets.includes(`auth.klaus.example.invalid:${authPort}`),
      'SOCKS5 proxy forwarded account requests with ATYP 0x03 hostname',
    );
  } finally {
    await account.close();
    networkProxy.close();
    await Promise.all([
      closeServer(authServer, authSockets),
      closeServer(httpProxy.server, httpSockets),
      closeServer(socksProxy.server, socksSockets),
    ]);
    rmSync(scratch, { recursive: true, force: true });
  }
});

void h.test('fast local-only snapshot returns saved proxy configuration immediately while OS and source probes are stalled', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'klaus-fast-proxy-snapshot-'));
  let stallProbes = true;
  let execCalls = 0;
  let sourceStatusCalls = 0;
  let persistedProxy: Json = {
    mode: 'system',
    failClosed: true,
    protocol: 'socks5',
    host: '127.0.0.1',
    port: 10808,
    authEnabled: true,
    username: 'fast-user',
    sourceOverrides: { qoder: true },
  };
  const secretValue = ['sec', 'ret', 'fast'].join('-');
  const xorCipher: SecretCipher = {
    isAvailable: () => true,
    encrypt: plain => Buffer.from(Buffer.from(plain, 'utf8').map(b => b ^ 0x33)),
    decrypt: enc => Buffer.from(enc.map(b => b ^ 0x33)).toString('utf8'),
  };

  const service = new NetworkProxyService({
    configRoot: scratch,
    platform: 'darwin',
    cipher: xorCipher,
    exec: async (_file, args) => {
      execCalls += 1;
      if (stallProbes) return await new Promise<string>(() => {});
      if (args.includes('--proxy')) {
        return '<dictionary> {\n  HTTPSEnable : 0\n}\n';
      }
      if (args.includes('get') && args.includes('default')) {
        return '   interface: utun7\n';
      }
      return '';
    },
    sourceStatus: async source => {
      sourceStatusCalls += 1;
      if (stallProbes) return await new Promise<Json>(() => {});
      return { loggedIn: source === 'subscription' };
    },
    request: async (method, params) => {
      if (method === 'config/read') {
        return { values: { desktop: { networkProxy: persistedProxy } }, version: 'v1' };
      }
      if (method === 'config/batchWrite') {
        const edits = (params as { edits?: Array<{ value?: Json }> })?.edits ?? [];
        if (edits[0]?.value !== undefined) persistedProxy = edits[0].value;
        return { values: { desktop: { networkProxy: persistedProxy } }, version: 'v2' };
      }
      return { ok: true };
    },
  });

  try {
    // Write encrypted secret file directly via an initial non-stalled update, then create a fresh cold instance.
    stallProbes = false;
    await service.updateConfig({ password: secretValue });
    service.close();

    stallProbes = true;
    execCalls = 0;
    sourceStatusCalls = 0;
    const coldService = new NetworkProxyService({
      configRoot: scratch,
      platform: 'darwin',
      cipher: xorCipher,
      exec: async () => {
        execCalls += 1;
        return await new Promise<string>(() => {});
      },
      sourceStatus: async () => {
        sourceStatusCalls += 1;
        return await new Promise<Json>(() => {});
      },
      request: async method => {
        if (method === 'config/read') {
          return { values: { desktop: { networkProxy: persistedProxy } }, version: 'v2' };
        }
        return { ok: true };
      },
    });

    const fastSnap = await coldService.getSnapshot({ localOnly: true });
    assertEqual(execCalls, 0, 'fast local-only snapshot skips OS proxy subprocesses');
    assertEqual(sourceStatusCalls, 0, 'fast local-only snapshot skips 15-source status fanout');
    assertEqual(fastSnap.config.mode, 'system', 'fast snapshot returns stored mode');
    assertDeepEqual(fastSnap.config.sourceOverrides, { qoder: true }, 'fast snapshot returns stored source overrides');
    assertEqual(fastSnap.config.hasPassword, true, 'fast snapshot reports encrypted password presence');
    assert(!('password' in (fastSnap.config as unknown as Record<string, unknown>)), 'fast snapshot never leaks plaintext password');
    assertEqual(fastSnap.systemPending, true, 'cold fast snapshot marks OS detection pending');
    coldService.close();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const outDir = join(__dirname, '..', '..', 'dist', 'test-results');
mkdirSync(outDir, { recursive: true });
void h.finish(join(outDir, 'network-proxy.json'), 'network-proxy').then(code => {
  process.exitCode = code;
});
