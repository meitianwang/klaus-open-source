import { EventEmitter } from "node:events";
import { OAuthLoginWindowManager, extractLoopbackCallbackOrigin, isAllowedOAuthNavigation } from "../main/services/oauth-login-window";

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SubscriptionAuthService, type SubscriptionAuthDeps } from '../main/services/subscription-auth';
import { rpcAdmission } from '../main/engine/request-scheduler';
import { object, type JsonObject } from '../main/services/service-types';
import type { Json } from '../main/ipc/contract';
import { waitFor, type Harness } from './harness';

export function registerAntigravityLoginTests(h: Harness): void {
  registerOAuthWindowTest(h);

  const vector = () => readFile(join(__dirname, '../../contracts/vectors/antigravity-login-vectors.json'), 'utf8').then(raw => JSON.parse(raw));
  async function fixture(reply?: (method: string, params: JsonObject) => Promise<Json>, override: Partial<SubscriptionAuthDeps> = {}) {
    const root = await mkdtemp(join(tmpdir(), 'klaus-antigravity-login-'));
    const data = await vector(), calls: Array<{ method: string; params: JsonObject }> = [], urls: string[] = [];
    let publications = 0;
    const service = new SubscriptionAuthService({ configRoot: root, homeDir: root,
      request: async (method, params) => {
        calls.push({ method, params: object(params) });
        if (reply) return reply(method, object(params));
        return method === 'antigravity/loginStart' ? data.start
          : method === 'antigravity/loginPoll' || method === 'antigravity/adoptCredential' ? data.complete : data.cancelled;
      }, openExternal: async url => { urls.push(url); }, onAuthChanged: () => { publications++; }, ...override,
    });
    return { root, data, calls, urls, service, publications: () => publications,
      close: async () => { await service.close(); await rm(root, { recursive: true, force: true }); } };
  }

  h.test('proxy protection rejects login before opening a browser or starting OAuth', async () => {
    let windows = 0;
    const f = await fixture(undefined, {
      checkSourceEgress: async () => ({ allowed: false, hasIsolatedProxy: false }),
      openOAuthWindow: async () => { windows++; return { handled: true }; },
    });
    try {
      assert.deepEqual(await f.service.antigravityStart(), { ok: false, error: 'antigravity_proxy_blocked' });
      assert.deepEqual(await f.service.claudeLogin(), { ok: false, error: 'proxy_guard_blocked' });
      assert.deepEqual(f.calls, []);
      assert.deepEqual(f.urls, []);
      assert.equal(windows, 0);
    } finally { await f.close(); }
  });

  h.test('both Antigravity and Claude Code launch the system browser even when isolated proxy is active', async () => {
    let embeddedWindows = 0;
    const checkedSources: string[] = [];
    const f = await fixture(undefined, {
      credentials: {
        readClaudeOAuth: async () => ({ value: null }),
        readClaudeAccounts: async () => ({ accounts: [] }),
        writeClaudeAccounts: async () => ({ success: true }),
        writeClaudeOAuth: async () => ({ success: true }),
        removeClaudeOAuth: async () => true,
        readLocalClaudeCredential: async () => ({ present: false }),
        readCursorCredential: async () => ({ present: false }),
        readQoderIdeCredential: async () => ({ present: false }),
        readAntigravityKeychainSecret: async () => ({ present: false }),
        readQwenWorkCredential: async () => ({ present: false }),
        readWorkBuddyCredential: async () => ({ present: false }),
      },
      checkSourceEgress: async source => {
        checkedSources.push(source);
        return { allowed: true, hasIsolatedProxy: true };
      },
      openOAuthWindow: async () => { embeddedWindows++; return { handled: true }; },
    });
    try {
      const agStart = await f.service.antigravityStart();
      assert.deepEqual(agStart, f.data.start);
      assert.equal(embeddedWindows, 0, 'Antigravity never opens an embedded Electron OAuth window');
      assert.deepEqual(f.urls, [f.data.start.authUrl], 'Antigravity opens the system external browser');
      assert.deepEqual(checkedSources, ['antigravity']);

      const claudePending = f.service.claudeLogin();
      await waitFor(() => f.urls.length === 2, 3000, 'Claude Code opens the system external browser');
      assert.equal(embeddedWindows, 0, 'Claude Code never opens an embedded Electron OAuth window');
      assert(f.urls[1]!.includes('/oauth/authorize'), 'Claude Code authorization URL opened externally');
      assert.deepEqual(checkedSources, ['antigravity', 'subscription']);
      await f.service.close();
      const claudeResult = await claudePending as { ok?: boolean };
      assert.equal(claudeResult.ok, false);
    } finally { await f.close(); }
  });

  h.test('Claude OAuth callback server accepts both IPv6 ::1 and IPv4 127.0.0.1 while preserving localhost redirect_uri', async () => {
    for (const host of ['[::1]', '127.0.0.1'] as const) {
      const exchangedBodies: string[] = [];
      const savedAccounts: Json[][] = [];
      const f = await fixture(undefined, {
        credentials: {
          readClaudeOAuth: async () => ({ value: null }),
          readClaudeAccounts: async () => ({ accounts: [] }),
          writeClaudeAccounts: async accounts => { savedAccounts.push(accounts); return { success: true }; },
          writeClaudeOAuth: async () => ({ success: true }),
          removeClaudeOAuth: async () => true,
          readLocalClaudeCredential: async () => ({ present: false }),
          readCursorCredential: async () => ({ present: false }),
          readQoderIdeCredential: async () => ({ present: false }),
          readAntigravityKeychainSecret: async () => ({ present: false }),
          readQwenWorkCredential: async () => ({ present: false }),
          readWorkBuddyCredential: async () => ({ present: false }),
        },
        fetch: async (input, init) => {
          const url = String(input);
          if (url.includes('/oauth/token')) {
            exchangedBodies.push(String(init?.body ?? ''));
            return new Response(JSON.stringify({
              access_token: `acc-${host}`,
              refresh_token: `ref-${host}`,
              expires_in: 3600,
              scope: 'user:inference user:profile',
              account: { uuid: `acct-${host}`, email_address: 'user@example.com' },
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return new Response(JSON.stringify({ organization: { organization_type: 'claude_pro' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      try {
        const pending = f.service.claudeLogin();
        await waitFor(() => f.urls.length === 1, 3000, `Claude authorize URL opened for ${host}`);
        const authUrl = new URL(f.urls[0]!);
        const redirectUri = authUrl.searchParams.get('redirect_uri') ?? '';
        const state = authUrl.searchParams.get('state') ?? '';
        assert(/^http:\/\/localhost:\d+\/callback$/u.test(redirectUri), `redirect_uri stays localhost: ${redirectUri}`);
        const port = new URL(redirectUri).port;
        const callbackUrl = `http://${host}:${port}/callback?code=test-code-${host === '[::1]' ? 'v6' : 'v4'}&state=${encodeURIComponent(state)}`;
        const callbackResp = await fetch(callbackUrl, { redirect: 'manual' });
        assert.equal(callbackResp.status, 302, `callback over ${host} returns 302 redirect`);
        const result = await pending as { ok?: boolean };
        assert.equal(result.ok, true, `claudeLogin completes over ${host}`);
        assert.equal(savedAccounts.length, 1, `account persisted over ${host}`);
        assert(exchangedBodies[0]?.includes(redirectUri), `token exchange sends localhost redirect_uri`);
      } finally { await f.close(); }
    }
  });

  h.test('browser authorization uses named login methods and publishes only a completed account', async () => {
    const data = await vector(); let polls = 0;
    const f = await fixture(async method => method === 'antigravity/loginStart' ? data.start
      : method === 'antigravity/loginPoll' ? (++polls === 1 ? data.pending : data.complete) : data.cancelled);
    try {
      assert.deepEqual(await f.service.antigravityStart(), data.start);
      assert.deepEqual(f.urls, [data.start.authUrl]);
      assert.deepEqual(await f.service.antigravityPoll(data.start.flowId), data.pending);
      assert.equal(f.publications(), 0);
      assert.deepEqual(await f.service.antigravityPoll(data.start.flowId), data.complete);
      assert.equal(f.publications(), 1);
      await f.service.close();
      assert.deepEqual(f.calls.map(row => row.method), ['antigravity/loginStart', 'antigravity/loginPoll', 'antigravity/loginPoll']);
      assert.deepEqual(f.calls[1]!.params, { flow: { flowId: data.start.flowId } });
      assert.equal(rpcAdmission('antigravity/loginCancel', { flow: { flowId: data.start.flowId } }, 1000).priority, 'critical');
    } finally { await f.close(); }
  });

  h.test('an invalid authorization URL or failed browser handoff cancels only its own login', async () => {
    const data = await vector();
    for (const authUrl of ['not-a-url', 'https://example.invalid/o/oauth2/auth', 'https://accounts.google.com/other', 'https://name@accounts.google.com/o/oauth2/auth']) {
      const f = await fixture(async method => method === 'antigravity/loginStart' ? { ...data.start, authUrl } : data.cancelled);
      try {
        assert.deepEqual(await f.service.antigravityStart(), { ok: false, error: 'antigravity_login_url_invalid' });
        assert.equal(f.urls.length, 0);
        assert.deepEqual(f.calls.map(row => row.method), ['antigravity/loginStart', 'antigravity/loginCancel']);
      } finally { await f.close(); }
    }
    const f = await fixture(undefined, { openExternal: async () => { throw new Error('private platform detail'); } });
    try {
      assert.deepEqual(await f.service.antigravityStart(), { ok: false, error: 'antigravity_login_browser_failed' });
      assert.equal(f.calls.at(-1)!.method, 'antigravity/loginCancel');
    } finally { await f.close(); }
  });

  h.test('signing out while browser login starts prevents browser launch and stale success', async () => {
    const data = await vector(); let release!: (value: Json) => void;
    const started = new Promise<Json>(resolve => { release = resolve; });
    const f = await fixture(async method => method === 'antigravity/loginStart' ? started : data.cancelled);
    try {
      const start = f.service.antigravityStart();
      await waitFor(() => f.calls.length === 1, 1000, 'browser login starts');
      const logout = f.service.antigravityLogout();
      release(data.start);
      assert.deepEqual(await start, { ok: false, error: 'antigravity_login_cancelled' });
      await logout;
      assert.equal(f.urls.length, 0);
      assert.deepEqual(f.calls.map(row => row.method), ['antigravity/loginStart', 'antigravity/loginCancel', 'antigravity/logout']);
    } finally { release(data.start); await f.close(); }
  });

  h.test('a cancelled delayed poll cannot publish or remove a newer browser login', async () => {
    const data = await vector(); let starts = 0, release!: (value: Json) => void;
    const delayed = new Promise<Json>(resolve => { release = resolve; });
    const f = await fixture(async (method, params) => method === 'antigravity/loginStart'
      ? { ...data.start, flowId: ++starts === 1 ? 'old-flow' : 'new-flow' }
      : method === 'antigravity/loginPoll' ? object(params.flow).flowId === 'old-flow' ? delayed : data.complete : data.cancelled);
    try {
      await f.service.antigravityStart();
      const poll = f.service.antigravityPoll('old-flow');
      await waitFor(() => f.calls.some(row => row.method === 'antigravity/loginPoll'), 1000, 'the old login poll starts');
      await f.service.antigravityCancel('old-flow');
      const newer = f.service.antigravityStart();
      release(data.complete);
      assert.deepEqual(await poll, { ok: false, error: 'antigravity_login_cancelled' });
      assert.equal(object(await newer).flowId, 'new-flow');
      const before = f.calls.length;
      await f.service.antigravityCancel('old-flow');
      assert.equal(f.calls.length, before, 'a late cancellation cannot touch the new flow');
      assert.equal(object(await f.service.antigravityPoll('new-flow')).ok, true);
      assert.equal(f.publications(), 1);
      assert(!f.calls.some(row => row.method === 'antigravity/logout'));
    } finally { release(data.complete); await f.close(); }
  });

  h.test('cancellation during account publication uses flow ownership instead of signing out another account', async () => {
    const data = await vector(); let publishing = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(undefined, { onAuthChanged: async () => { publishing = true; await gate; } });
    try {
      await f.service.antigravityStart();
      const poll = f.service.antigravityPoll(data.start.flowId);
      await waitFor(() => publishing, 1000, 'account publication starts');
      await f.service.antigravityCancel(data.start.flowId); release();
      assert.deepEqual(await poll, { ok: false, error: 'antigravity_login_cancelled' });
      assert(f.calls.some(row => row.method === 'antigravity/loginCancel'));
      assert(!f.calls.some(row => row.method === 'antigravity/logout'));
    } finally { release(); await f.close(); }
  });

  h.test('local credential reuse cancels a pending browser flow and keeps the external credential unchanged', async () => {
    const f = await fixture();
    try {
      const file = join(f.root, '.gemini', 'jetski-standalone-oauth-token');
      await mkdir(join(f.root, '.gemini'));
      const raw = JSON.stringify({ auth_method: 'consumer', token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' } });
      await writeFile(file, raw);
      await f.service.antigravityStart();
      assert.equal(object(await f.service.antigravityImportLocal()).loggedIn, true);
      assert.deepEqual(f.calls.map(row => row.method), ['antigravity/loginStart', 'antigravity/loginCancel', 'antigravity/adoptCredential']);
      assert.equal(await readFile(file, 'utf8'), raw);
      assert.equal(f.publications(), 1);
    } finally { await f.close(); }
  });

  h.test('closing the account service cancels its active browser flow and rejects later polls', async () => {
    const f = await fixture();
    try {
      await f.service.antigravityStart();
      await f.service.close();
      assert.deepEqual(f.calls.map(row => row.method), ['antigravity/loginStart', 'antigravity/loginCancel']);
      assert.deepEqual(await f.service.antigravityPoll(f.data.start.flowId), { ok: false, error: 'antigravity_login_cancelled' });
    } finally { await f.close(); }
  });

  h.test('closing a queued replacement cannot forget the previous native login flow', async () => {
    for (const action of ['start', 'reuse', 'logout'] as const) {
      const f = await fixture();
      try {
        await f.service.antigravityStart();
        const replacement = action === 'start' ? f.service.antigravityStart()
          : action === 'reuse' ? f.service.antigravityImportLocal() : f.service.antigravityLogout();
        const closing = f.service.close();
        assert.equal(object(await replacement).ok, false);
        await closing;
        assert.deepEqual(f.calls.filter(row => row.method === 'antigravity/loginCancel').map(row => row.params),
          [{ flow: { flowId: f.data.start.flowId } }]);
        assert.equal(f.calls.filter(row => row.method === 'antigravity/loginStart').length, 1);
        assert.equal(f.publications(), 0);
      } finally { await f.close(); }
    }
  });
}

export function registerOAuthWindowTest(h: Harness): void {
  h.test('isolates OAuth navigation, proxy setup, and close ownership', async () => {
    const url = 'https://example.invalid/?redirect_uri=http%3A%2F%2Flocalhost%3A44001%2Fcallback';
    const origins = extractLoopbackCallbackOrigin(url);
    for (const target of [url, 'http://localhost:44001/callback', 'http://127.0.0.1:44001/callback']) assert(isAllowedOAuthNavigation(target, origins));
    for (const target of ['http://localhost:9999', 'http://example.invalid', 'file:///tmp/x', 'javascript:void(0)']) assert(!isAllowedOAuthNavigation(target, origins));
    let cancelled = 0, external = '', proxyApplied = false;
    let win: EventEmitter & { close(): void };
    let menu: Electron.MenuItemConstructorOptions[] = [];
    const headers = { 'Sec-CH-UA': '"Chrome";v="1", "Electron";v="2"', 'Sec-CH-UA-Full-Version-List': '"Electron";v="2"' };
    const sess = {
      getUserAgent: () => 'Mozilla Chrome/1 Electron/2 Klaus/3',
      setUserAgent: (ua: string) => assert.equal(ua, 'Mozilla Chrome/1'),
      webRequest: { onBeforeSendHeaders: (listener: Function) => listener({ requestHeaders: headers }, () => {}) },
    } as unknown as Electron.Session;
    const manager = new OAuthLoginWindowManager({
      getSession: partition => { assert.equal(partition, 'persist:klaus-oauth-antigravity'); return sess; },
      createWindow: () => {
        win = Object.assign(new EventEmitter(), {
          close() { win.emit('closed'); }, isDestroyed: () => false,
          loadURL: async () => assert(proxyApplied),
          setMenu: () => {},
          webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: () => {},
            setWebRTCIPHandlingPolicy: (policy: string) => assert.equal(policy, 'disable_non_proxied_udp') }),
        });
        return win as unknown as Electron.BrowserWindow;
      },
      openExternal: async target => { external = target; }, copy: () => {},
      menu: items => { menu = items[0]?.submenu as Electron.MenuItemConstructorOptions[]; return {} as Electron.Menu; },
    });
    const open = async () => {
      proxyApplied = false;
      await manager.open({ source: 'antigravity', url,
        applyProxy: async () => { await Promise.resolve(); proxyApplied = true; }, onUserClosed: () => { cancelled++; } });
    };
    await open();
    assert.deepEqual(headers, { 'Sec-CH-UA': '"Chrome";v="1"', 'Sec-CH-UA-Full-Version-List': '' });
    win!.close();
    assert.equal(cancelled, 1);
    await open();
    (menu[0]?.click as () => void)();
    await Promise.resolve();
    assert.equal(external, url);
    assert.equal(manager.activeSessions().length, 0);
    assert.equal(cancelled, 1);
    await open();
    manager.close('antigravity');
    assert.equal(manager.activeSessions().length, 0);
    assert.equal(cancelled, 1);
  });
}
