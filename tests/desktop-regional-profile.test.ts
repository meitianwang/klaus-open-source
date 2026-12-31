import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { configRootFrom, defaultConfigRootFrom, homeFrom, canonicalProfilePath } from '../main/services/config-root';
import { getDesktopEdition, resolveDesktopEditionId } from '../main/services/desktop-edition';
import { CloudRegionStore } from '../main/services/cloud-region';
import { AccountService } from '../main/services/account-service';
import { RemoteDeviceCacheStore } from '../main/services/remote-device-cache';
import { FriendMessageStore } from '../main/services/friend-message-store';
import { CollaborationStore } from '../main/services/team-collaboration/store';
import {
  migrateLegacyInternationalKeychain,
  migrateLegacyInternationalProfile,
  type KeychainCredentialPort,
} from '../main/app/legacy-international-migration';
import { mcpOAuthServerKey } from '../main/services/mcp/oauth-schema';
import { instanceIdentity } from '../main/app/instance-identity';
import { instanceActivation } from '../main/native/instance-guard';
import { parseDeepLink, teamIssueDeepLink } from '../main/app/deep-links';
import { parseFriendInvite } from '../shared/friends';
import { systemRelaunchPreservesProfile } from '../main/updater/relaunch-profile';
import { MobileSettingsStore } from '../main/services/mobile/settings';
import { withSettingsTransaction } from '../main/services/settings';
import { NativeSubscriptionCredentials } from '../main/native/credentials';
import type { NativeAddon } from '../main/native/binding';
import type { Json } from '../main/ipc/contract';
import { Harness } from './harness';

const h = new Harness();
const vector = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/desktop-regional-profile-vectors.json'), 'utf8')) as {
  editions: Array<{ id: string; application: string; configDirectory: string; protocol: string; mobilePort: number; keychainService: string }>;
  dynamicCloudRegions: {
    defaultLocaleCases: Array<{ locale: string; timeZone: string; expected: 'domestic' | 'international' }>;
  };
};
function fixture(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'klaus-regional-profile-'));
  try { run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function production(run: () => void): void {
  const nodeEnv = process.env.NODE_ENV, test = process.env.KLAUS_TEST;
  delete process.env.NODE_ENV; delete process.env.KLAUS_TEST;
  try { run(); } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv;
    if (test === undefined) delete process.env.KLAUS_TEST; else process.env.KLAUS_TEST = test;
  }
}
h.test('canonical vectors pin edition defaults without language-based identity', () => {
  fixture(root => {
    for (const expected of vector.editions) {
      const edition = getDesktopEdition(expected.id);
      for (const [key, value] of Object.entries(expected)) assert.equal(edition[key as keyof typeof edition], value);
      const defaultRoot = join(root, expected.configDirectory);
      assert.equal(configRootFrom({ HOME: root, LANG: 'zh_CN', KLAUS_DESKTOP_EDITION: expected.id }), expected.id === 'international' ? canonicalProfilePath(defaultRoot) : defaultRoot);
      assert.equal(defaultConfigRootFrom({ HOME: root }, edition), join(root, expected.configDirectory));
    }
  });
  assert.equal(resolveDesktopEditionId({ klausDesktopLayoutVersion: 1 }, { KLAUS_DESKTOP_EDITION: 'international' }), 'domestic');
  assert.equal(resolveDesktopEditionId({ klausDesktopLayoutVersion: 1, klausDesktopEdition: 'international' }, { KLAUS_DESKTOP_EDITION: 'domestic' }), 'international');
  assert.equal(homeFrom({ HOME: '', USERPROFILE: '/synthetic' }), '/synthetic');
  assert.equal(homeFrom({ HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\fixture' }), 'C:\\Users\\fixture');
  assert.equal(homeFrom({}), undefined);
});
h.test('production overrides refuse opposite profiles and aliases while independent roots remain valid', () => {
  fixture(root => production(() => {
    const alias = join(root, 'alias'); symlinkSync(root, alias, 'dir');
    for (const id of ['domestic', 'international'] as const) {
      const edition = getDesktopEdition(id), other = getDesktopEdition(id === 'domestic' ? 'international' : 'domestic');
      const env = { HOME: root, KLAUS_DESKTOP_EDITION: id };
      const expectedPath = (value: string) => id === 'international' ? canonicalProfilePath(value) : value;
      for (const path of [join(root, other.configDirectory), join(alias, other.configDirectory), join(root, 'unused', '..', other.configDirectory), join(alias, other.configDirectory, 'nested')]) {
        assert.throws(() => configRootFrom({ ...env, KLAUS_CONFIG_DIR: path }), /another edition/);
      }
      const directAlias = join(root, id + '-direct'); symlinkSync(join(root, other.configDirectory), directAlias, 'dir');
      assert.throws(() => configRootFrom({ ...env, KLAUS_CONFIG_DIR: directAlias }), /another edition/);
      assert.equal(configRootFrom({ ...env, KLAUS_CONFIG_DIR: join(root, edition.configDirectory) }), expectedPath(join(root, edition.configDirectory)));
      assert.equal(configRootFrom({ ...env, KLAUS_CONFIG_DIR: join(root, 'custom-' + id) }), expectedPath(join(root, 'custom-' + id)));
      assert.equal(configRootFrom({ ...env, KLAUS_CONFIG_DIR: '~/custom' }), expectedPath(join(root, 'custom')));
      if (id === 'domestic') assert.equal(configRootFrom({ ...env, KLAUS_CONFIG_DIR: ' ' }), ' ');
      else assert.throws(() => configRootFrom({ ...env, KLAUS_CONFIG_DIR: ' ' }), /whitespace/);
    }
    mkdirSync(join(root, '.klaus'));
    symlinkSync(join(root, '.klaus'), join(root, '.klaus-international'), 'dir');
    for (const id of ['domestic', 'international']) {
      assert.throws(() => configRootFrom({ HOME: root, KLAUS_DESKTOP_EDITION: id }), /another edition/);
    }
  }));
});
h.test('test guard protects both real profiles even through normalized and symbolic aliases', () => {
  fixture(root => {
    const old = process.env.KLAUS_TEST;
    process.env.KLAUS_TEST = '1';
    try {
      const alias = join(root, 'home-alias'); symlinkSync(homedir(), alias, 'dir');
      for (const id of ['domestic', 'international'] as const) {
        const directory = getDesktopEdition(id).configDirectory;
        for (const path of [join(homedir(), directory), join(alias, directory), join(alias, directory, 'tests')]) {
          assert.throws(() => configRootFrom({ HOME: root, KLAUS_CONFIG_DIR: path, KLAUS_DESKTOP_EDITION: id }), /REAL profile/);
        }
      }
      assert.equal(configRootFrom({ HOME: root, KLAUS_CONFIG_DIR: join(root, 'independent') }), join(root, 'independent'));
    } finally { if (old === undefined) delete process.env.KLAUS_TEST; else process.env.KLAUS_TEST = old; }
  });
});
h.test('international instance identity cannot borrow the development fixture bypass', () => {
  assert.equal(instanceIdentity({ application: 'ai.klaus.desktop.international', packaged: false, configRoot: '/missing', defaultConfigRoot: '/default', env: { KLAUS_TEST: '1', KLAUS_INSTANCE_FIXTURE_ID: 'ai.klaus.instance-fixture.fake' } }), 'ai.klaus.desktop.international');
  assert.throws(() => instanceIdentity({ application: 'arbitrary', packaged: true, configRoot: '/fixture', defaultConfigRoot: '/default', env: {} }), /identity/);
});
h.test('deep links and invites only accept their injected protocol in both directions', () => {
  const project = '00000000-0000-0000-0000-000000000001', issue = '00000000-0000-0000-0000-000000000002';
  for (const protocol of ['klaus', 'klaus-international']) {
    const other = protocol === 'klaus' ? 'klaus-international' : 'klaus';
    const invite = `${protocol}:friend?v=1&email=owner%40example.com`;
    assert.deepEqual(parseFriendInvite(invite, protocol), { email: 'owner@example.com' });
    assert.equal(parseFriendInvite(invite, other), null);
    assert.equal(parseDeepLink(`${other}://settings`, protocol), undefined);
    assert.deepEqual(parseDeepLink(`${protocol}://new`, protocol), { kind: 'new' });
    assert.deepEqual(instanceActivation([`${other}://new`, `${protocol}://settings`], protocol), { deepLink: `${protocol}://settings` });
    assert.deepEqual(instanceActivation([invite], protocol), { deepLink: invite });
    const link = teamIssueDeepLink(project, issue, protocol);
    assert.deepEqual(parseDeepLink(link, protocol), { kind: 'issue', projectId: project, issueId: issue });
    assert.equal(parseDeepLink(link, other), undefined);
    assert.deepEqual(instanceActivation([link], protocol), { deepLink: link });
  }
  assert.deepEqual(parseFriendInvite('owner@example.com', 'klaus-international'), { email: 'owner@example.com' });
  assert.equal(parseDeepLink('https://new', 'https'), undefined);
});
h.test('trusted international default remains eligible for system relaunch including missing leaves', () => {
  fixture(root => {
    const alias = join(root, 'alias'); symlinkSync(root, alias, 'dir');
    const defaultRoot = join(root, '.klaus-international');
    assert.equal(systemRelaunchPreservesProfile(join(alias, '.klaus-international'), defaultRoot), true);
    assert.equal(systemRelaunchPreservesProfile(join(root, 'custom'), defaultRoot), false);
    assert.equal(canonicalProfilePath(join(alias, '.klaus-international')), canonicalProfilePath(defaultRoot));
  });
});
h.test('mobile defaults are injected per edition while saved ports win', () => {
  fixture(root => {
    const domestic = new MobileSettingsStore(join(root, 'domestic'), 'https://relay.example.test', {});
    const international = new MobileSettingsStore(join(root, 'international'), 'https://relay.example.test', {}, 27190);
    assert.equal(domestic.read().port, 27189); assert.equal(international.read().port, 27190);
    assert.equal(international.read({ port: 30001 }).port, 30001);
    withSettingsTransaction(international.configRoot, db => db.prepare('UPDATE settings SET value=? WHERE key=?').run('99999', 'mobile_bridge.port'));
    assert.equal(international.read().port, 27190);
    assert.throws(() => new MobileSettingsStore(join(root, 'invalid'), 'https://relay.example.test', {}, -1), /port/);
  });
});
h.test('native credentials pass a restricted service and preserve the real user home', () => {
  let args: unknown[] = [];
  const addon = { credentialKeychainServices: () => ['agent-engine', 'agent-engine-international'], NativeCredentials: class { constructor(...values: unknown[]) { args = values; } } } as unknown as NativeAddon;
  fixture(root => {
    mkdirSync(join(root, 'config'));
    new NativeSubscriptionCredentials({ configRoot: join(root, 'config'), userHome: homedir(), keychainService: 'agent-engine-international', addon });
    assert.equal(args[1], join(root, 'config')); assert.equal(args[2], homedir()); assert.equal(args[3], 'agent-engine-international');
    new NativeSubscriptionCredentials({ configRoot: root, userHome: homedir(), keychainService: 'agent-engine', addon });
    assert.equal(args[3], 'agent-engine');
    assert.throws(() => new NativeSubscriptionCredentials({ configRoot: root, userHome: homedir(), keychainService: 'invalid', addon }), /INVALID_KEYCHAIN_SERVICE/);
  });
});
h.test('international credentials reject legacy native addons before constructing a resource', () => {
  let constructed = false;
  const addon = { NativeCredentials: class { constructor() { constructed = true; } } } as unknown as NativeAddon;
  fixture(root => {
    assert.throws(() => new NativeSubscriptionCredentials({ configRoot: root, userHome: root, keychainService: 'agent-engine-international', addon }), /CREDENTIALS_EDITION_UNSUPPORTED/);
    assert.equal(constructed, false);
  });
});

async function asyncFixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'klaus-regional-async-'));
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

h.test('dynamic cloud region store preserves signed-in accounts, enforces custom locks, and applies locale vectors', () => {
  fixture(root => {
    const edition = getDesktopEdition('domestic');
    for (const [index, sample] of vector.dynamicCloudRegions.defaultLocaleCases.entries()) {
      const store = new CloudRegionStore({
        configRoot: join(root, `locale-${index}`),
        edition,
        env: {},
        localeSignals: () => ({ locale: sample.locale, timeZone: sample.timeZone }),
      });
      assert.equal(store.region(), sample.expected, `locale=${sample.locale} tz=${sample.timeZone}`);
      assert.equal(store.switchable, true);
    }

    // Signed-in accounts keep their bound region even when OS locale points elsewhere.
    const signedInRoot = join(root, 'signed-in-intl');
    mkdirSync(signedInRoot, { recursive: true });
    writeFileSync(join(signedInRoot, 'klaus-auth.json'), JSON.stringify({
      token: 'tok-intl',
      user: { id: 'u-1', email: 'intl@example.test' },
      serverUrl: 'https://klaus-ai.site',
    }));
    const signedInStore = new CloudRegionStore({
      configRoot: signedInRoot,
      edition,
      env: {},
      localeSignals: () => ({ locale: 'zh-CN', timeZone: 'Asia/Shanghai' }),
    });
    assert.equal(signedInStore.region(), 'international');
    assert.equal(signedInStore.serverUrl(), 'https://klaus-ai.site');

    // Manual unsigned selection persists across restarts.
    const manualRoot = join(root, 'manual');
    const first = new CloudRegionStore({
      configRoot: manualRoot,
      edition,
      env: {},
      localeSignals: () => ({ locale: 'zh-CN', timeZone: 'Asia/Shanghai' }),
    });
    assert.equal(first.region(), 'domestic');
    assert.deepEqual(first.setRegion('international'), { region: 'international', manual: true, switchable: true });
    const reopened = new CloudRegionStore({
      configRoot: manualRoot,
      edition,
      env: {},
      localeSignals: () => ({ locale: 'zh-CN', timeZone: 'Asia/Shanghai' }),
    });
    assert.equal(reopened.region(), 'international');
    assert.equal(reopened.status().manual, true);

    // Custom enterprise editions stay locked and unswitchable.
    const customEdition = { ...edition, serverUrl: 'https://enterprise.example.internal' };
    const locked = new CloudRegionStore({ configRoot: join(root, 'enterprise'), edition: customEdition, env: {} });
    assert.equal(locked.switchable, false);
    assert.equal(locked.serverUrl(), 'https://enterprise.example.internal');
    assert.equal(locked.siteUrl(), 'https://enterprise.example.internal');
  });
});

h.test('legacy ~/.klaus-international migration supports full adoption, non-destructive dual-profile merge, and idempotent keychain copy', async () => {
  await asyncFixture(async root => {
    const edition = getDesktopEdition('domestic');

    // Case 1: Pure legacy international user -> full migration, pinned international region, prefixed SQLite rows, preserved backup.
    const legacyFull = join(root, 'full-legacy');
    const unifiedFull = join(root, 'full-unified');
    mkdirSync(join(legacyFull, 'sessions', 's-intl-1'), { recursive: true });
    mkdirSync(join(legacyFull, 'bots', 'bot-1'), { recursive: true });
    writeFileSync(join(legacyFull, 'sessions', 's-intl-1', 'rollout.jsonl'), '{"event":"intl"}\n');
    writeFileSync(join(legacyFull, 'bots', 'bot-1', 'bot.json'), '{"name":"IntlBot"}');
    writeFileSync(join(legacyFull, 'klaus-auth.json'), JSON.stringify({
      token: 'legacy-intl-token',
      user: { id: 'user-42', email: 'legacy@example.test' },
    }));
    const legacyTeam = new CollaborationStore(legacyFull);
    legacyTeam.bind('user-42', 'proj-1', '/work/intl-project');
    const legacyDeviceCache = new RemoteDeviceCacheStore(legacyFull);
    legacyDeviceCache.writeDevices('user-42', [{
      id: 'host-1', name: 'Mac Studio', status: 'online', platform: 'darwin',
      appVersion: '0.8.6', lastSeenAt: 100, features: {}, routeKind: null, rttMs: 12,
    }]);

    const firstFull = migrateLegacyInternationalProfile({
      configRoot: unifiedFull,
      legacyConfigRoot: legacyFull,
      platform: 'darwin',
    });
    assert.equal(firstFull.mode, 'full');
    assert.equal(firstFull.profileMigrated, true);
    assert.equal(firstFull.keychainMigrated, false);
    assert.equal(existsSync(join(legacyFull, 'sessions', 's-intl-1', 'rollout.jsonl')), true);
    assert.equal(readFileSync(join(unifiedFull, 'sessions', 's-intl-1', 'rollout.jsonl'), 'utf8'), '{"event":"intl"}\n');

    const migratedStore = new CloudRegionStore({
      configRoot: unifiedFull,
      edition,
      env: {},
      localeSignals: () => ({ locale: 'zh-CN', timeZone: 'Asia/Shanghai' }),
    });
    assert.equal(migratedStore.region(), 'international');
    const migratedTeam = new CollaborationStore(unifiedFull, (id: string) => migratedStore.scopeAccountId(id));
    assert.equal(migratedTeam.binding('user-42', 'proj-1'), '/work/intl-project');
    const migratedCache = new RemoteDeviceCacheStore(unifiedFull, id => migratedStore.scopeAccountId(id));
    assert.equal(migratedCache.readDevices('user-42')[0]?.name, 'Mac Studio');

    // Idempotent repeat call returns recorded marker without re-copying.
    const secondFull = migrateLegacyInternationalProfile({
      configRoot: unifiedFull,
      legacyConfigRoot: legacyFull,
      platform: 'darwin',
    });
    assert.equal(secondFull.mode, 'full');

    // Keychain additive copy brings over missing Claude accounts and MCP OAuth parts without overwriting existing ones.
    const serverCfg = { transport: 'http', url: 'https://mcp.example.test/sse' };
    const serverKey = mcpOAuthServerKey({ transport: 'http', url: 'https://mcp.example.test/sse' });
    let currentAccounts: Json[] = [{ accountUuid: 'acc-domestic', email: 'dom@example.test' }];
    const currentMcp = new Map<string, Json>([[`${serverKey}:client`, { clientId: 'keep-existing' }]]);
    const makePort = (accountsRef: () => Json[], setAccounts: (next: Json[]) => void, mcpMap: Map<string, Json>): KeychainCredentialPort => ({
      readClaudeAccounts: async () => ({ accounts: accountsRef() }),
      readClaudeOAuth: async () => ({ value: null }),
      writeClaudeAccounts: async next => { setAccounts(next); return { success: true }; },
      readMcpOAuthRecord: async (k, part) => ({ value: mcpMap.get(`${k}:${part}`) ?? null }),
      writeMcpOAuthRecord: async (k, part, val) => { mcpMap.set(`${k}:${part}`, val); return { success: true }; },
    });
    const legacyMcp = new Map<string, Json>([
      [`${serverKey}:client`, { clientId: 'legacy-should-not-overwrite' }],
      [`${serverKey}:tokens`, { accessToken: 'legacy-mcp-token' }],
    ]);
    const keychainResult = await migrateLegacyInternationalKeychain({
      configRoot: unifiedFull,
      legacyConfigRoot: legacyFull,
      userHome: root,
      platform: 'darwin',
      serverConfigs: [serverCfg],
      currentCredentials: makePort(() => currentAccounts, next => { currentAccounts = next; }, currentMcp),
      legacyCredentials: makePort(
        () => [
          { accountUuid: 'acc-domestic', email: 'dom@example.test' },
          { accountUuid: 'acc-intl', email: 'intl@example.test' },
        ],
        () => {},
        legacyMcp,
      ),
    });
    assert.equal(keychainResult.skipped, false);
    assert.equal(keychainResult.migratedClaudeAccounts, 1);
    assert.equal(keychainResult.migratedMcpRecords, 1);
    assert.equal(currentAccounts.length, 2);
    assert.deepEqual(currentMcp.get(`${serverKey}:client`), { clientId: 'keep-existing' });
    assert.deepEqual(currentMcp.get(`${serverKey}:tokens`), { accessToken: 'legacy-mcp-token' });

    const keychainRepeat = await migrateLegacyInternationalKeychain({
      configRoot: unifiedFull,
      legacyConfigRoot: legacyFull,
      userHome: root,
      platform: 'darwin',
      currentCredentials: makePort(() => currentAccounts, () => {}, currentMcp),
      legacyCredentials: makePort(() => [{ accountUuid: 'acc-third' }], () => {}, legacyMcp),
    });
    assert.equal(keychainRepeat.skipped, true);

    // Case 2: Dual installation -> preserves domestic session and auth while merging non-conflicting international sessions.
    const dualLegacy = join(root, 'dual-legacy');
    const dualUnified = join(root, 'dual-unified');
    mkdirSync(join(dualUnified, 'sessions', 'shared-session'), { recursive: true });
    writeFileSync(join(dualUnified, 'sessions', 'shared-session', 'rollout.jsonl'), 'domestic-content');
    writeFileSync(join(dualUnified, 'klaus-auth.json'), JSON.stringify({
      token: 'domestic-token',
      user: { id: 'dom-user', email: 'dom@example.test' },
      region: 'domestic',
    }));
    mkdirSync(join(dualLegacy, 'sessions', 'shared-session'), { recursive: true });
    mkdirSync(join(dualLegacy, 'sessions', 'intl-only-session'), { recursive: true });
    writeFileSync(join(dualLegacy, 'sessions', 'shared-session', 'rollout.jsonl'), 'intl-should-not-overwrite');
    writeFileSync(join(dualLegacy, 'sessions', 'intl-only-session', 'rollout.jsonl'), 'intl-preserved');

    const merged = migrateLegacyInternationalProfile({
      configRoot: dualUnified,
      legacyConfigRoot: dualLegacy,
      platform: 'linux',
    });
    assert.equal(merged.mode, 'merged');
    assert.equal(readFileSync(join(dualUnified, 'sessions', 'shared-session', 'rollout.jsonl'), 'utf8'), 'domestic-content');
    assert.equal(readFileSync(join(dualUnified, 'sessions', 'intl-only-session', 'rollout.jsonl'), 'utf8'), 'intl-preserved');
    assert.equal((JSON.parse(readFileSync(join(dualUnified, 'klaus-auth.json'), 'utf8')) as { token: string }).token, 'domestic-token');
  });
});

h.test('switching cloud regions cancels active login polling, logs out only the cloud token, and isolates SQLite account caches', async () => {
  await asyncFixture(async root => {
    const configRoot = join(root, 'profile');
    mkdirSync(join(configRoot, 'sessions', 'local-chat'), { recursive: true });
    writeFileSync(join(configRoot, 'sessions', 'local-chat', 'rollout.jsonl'), 'keep-local-chat');
    writeFileSync(join(configRoot, 'klaus-auth.json'), JSON.stringify({
      token: 'dom-bearer',
      user: { id: 'same-uuid', email: 'user@example.test' },
      region: 'domestic',
    }));

    const logoutUrls: string[] = [];
    let authChangeCount = 0;
    let regionChanges: string[] = [];
    const pushes: Array<{ channel: string; payload: Json }> = [];
    const account = new AccountService({
      configRoot,
      appVersion: '0.8.7',
      pollIntervalMs: 30,
      regionUrls: {
        domestic: 'https://domestic.example.test',
        international: 'https://international.example.test',
      },
      request: async () => null,
      openExternal: async () => {},
      push: (channel, payload) => { pushes.push({ channel, payload }); },
      onAuthChanged: async () => { authChangeCount++; },
      onRegionChanged: async region => { regionChanges.push(region); },
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/auth/desktop/logout')) {
          logoutUrls.push(url);
          return new Response('{}', { status: 200 });
        }
        if (url.endsWith('/api/auth/desktop/poll')) {
          return new Response(JSON.stringify({ status: 'pending' }), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch,
    });

    try {
      assert.equal(account.region(), 'domestic');
      assert.equal(account.scopeAccountId('same-uuid'), 'same-uuid');

      const deviceCache = new RemoteDeviceCacheStore(configRoot, id => account.scopeAccountId(id));
      const friendStore = new FriendMessageStore(configRoot, id => account.scopeAccountId(id));
      const teamStore = new CollaborationStore(configRoot, (id: string) => account.scopeAccountId(id));

      deviceCache.writeDevices('same-uuid', [{
        id: 'cn-host', name: 'Beijing Mac', status: 'online', platform: 'darwin',
        appVersion: '0.8.7', lastSeenAt: 1, features: {}, routeKind: null, rttMs: 5,
      }]);
      friendStore.queueSend('same-uuid', { requestId: 'req-1', text: 'domestic-outbox' });
      teamStore.bind('same-uuid', 'proj-shared', '/cn/folder');

      // Start an in-flight browser login poll, then switch to international mid-poll.
      const loginPromise = account.login();
      await new Promise(resolveWait => setTimeout(resolveWait, 15));
      const switched = await account.setRegion('international') as { ok: boolean; region: string; signedOut: boolean };
      const loginOutcome = await loginPromise as { ok: boolean; error?: string };

      assert.equal(switched.ok, true);
      assert.equal(switched.region, 'international');
      assert.equal(switched.signedOut, true);
      assert.equal(loginOutcome.ok, false);
      assert.equal(loginOutcome.error, 'login cancelled');
      assert.deepEqual(logoutUrls, ['https://domestic.example.test/api/auth/desktop/logout']);
      assert.deepEqual(regionChanges, ['international']);
      assert.ok(authChangeCount >= 1);
      assert.equal(existsSync(join(configRoot, 'klaus-auth.json')), false);
      assert.equal(existsSync(join(configRoot, 'klaus-guest-mode')), true, 'workbench stays in guest mode without shrinking window');
      assert.equal(readFileSync(join(configRoot, 'sessions', 'local-chat', 'rollout.jsonl'), 'utf8'), 'keep-local-chat');

      // International scope is isolated from domestic rows even when account UUIDs match, and domestic rows remain intact when switching back.
      assert.equal(account.scopeAccountId('same-uuid'), 'international:same-uuid');
      assert.deepEqual(deviceCache.readDevices('same-uuid'), []);
      assert.deepEqual(friendStore.pendingSends('same-uuid'), []);
      assert.equal(teamStore.binding('same-uuid', 'proj-shared'), null);

      teamStore.bind('same-uuid', 'proj-shared', '/intl/folder');
      assert.equal(teamStore.binding('same-uuid', 'proj-shared'), '/intl/folder');

      await account.setRegion('domestic');
      assert.equal(teamStore.binding('same-uuid', 'proj-shared'), '/cn/folder');
      assert.equal(deviceCache.readDevices('same-uuid')[0]?.name, 'Beijing Mac');
      assert.equal(friendStore.pendingSends('same-uuid').length, 1);
      assert.ok(pushes.some(item => item.channel === 'klausAuth:updated' && (item.payload as { region?: string; keepWorkbench?: boolean }).region === 'international' && (item.payload as { keepWorkbench?: boolean }).keepWorkbench === true));
      deviceCache.close();
    } finally {
      await account.close();
    }
  });
});
h.test('transitional bridge keeps dual-region switching active and never loses conversations created before or after initial profile migration', async () => {
  await asyncFixture(async root => {
    // 1. Verify that while running the 0.8.7 transitional bridge, CloudRegionStore defaults to international and remains switchable.
    const bridgeLiveRoot = join(root, 'bridge-live', '.klaus-international');
    mkdirSync(bridgeLiveRoot, { recursive: true });
    const bridgeRegion = new CloudRegionStore({
      configRoot: bridgeLiveRoot,
      edition: getDesktopEdition('international'),
      env: {},
    });
    assert.equal(bridgeRegion.region(), 'international');
    assert.equal(bridgeRegion.status().switchable, true);

    const legacyRoot = join(root, '.klaus-international');
    const unifiedRoot = join(root, '.klaus');
    mkdirSync(legacyRoot, { recursive: true });

    // Subcase 1: Even if unified ~/.klaus previously wrote a mode='none' marker when ~/.klaus-international had no data,
    // sessions and credentials created in the 0.8.7 transitional bridge still migrate in full once ~/.klaus-international has user data.
    mkdirSync(unifiedRoot, { recursive: true });
    const emptyCheck = migrateLegacyInternationalProfile({
      configRoot: unifiedRoot,
      legacyConfigRoot: legacyRoot,
      platform: 'darwin',
      now: () => 1_000,
    });
    assert.equal(emptyCheck.mode, 'none');

    mkdirSync(join(legacyRoot, 'sessions', 's-bridge-1'), { recursive: true });
    writeFileSync(join(legacyRoot, 'sessions', 's-bridge-1', 'rollout.jsonl'), '{"id":"bridge-chat-1"}\n');
    mkdirSync(join(legacyRoot, 'bots', 'bot-bridge'), { recursive: true });
    writeFileSync(join(legacyRoot, 'bots', 'bot-bridge', 'bot.json'), '{"name":"BridgeBot"}\n');
    writeFileSync(join(legacyRoot, 'klaus-auth.json'), JSON.stringify({
      token: 'intl-bridge-token',
      user: { id: 'u-bridge', email: 'bridge@example.com' },
      serverUrl: 'https://klaus-ai.site',
    }));

    const fullAfterNone = migrateLegacyInternationalProfile({
      configRoot: unifiedRoot,
      legacyConfigRoot: legacyRoot,
      platform: 'darwin',
      now: () => 2_000,
    });
    assert.equal(fullAfterNone.mode, 'full');
    assert.equal(fullAfterNone.keychainMigrated, false, 'darwin keychain migration must remain armed after replacing mode=none');
    assert.equal(readFileSync(join(unifiedRoot, 'sessions', 's-bridge-1', 'rollout.jsonl'), 'utf8'), '{"id":"bridge-chat-1"}\n');
    assert.equal(readFileSync(join(unifiedRoot, 'bots', 'bot-bridge', 'bot.json'), 'utf8'), '{"name":"BridgeBot"}\n');

    // Subcase 2: User deletes an already-migrated old session in ~/.klaus, then opens 0.8.7 bridge one last time
    // and chats a new session + adds a new OAuth file -> incremental catch-up brings ONLY the newer session without resurrecting deleted history.
    const oldSessionFile = join(legacyRoot, 'sessions', 's-bridge-1', 'rollout.jsonl');
    utimesSync(oldSessionFile, 1.5, 1.5); // mtime = 1_500 ms (<= migratedAt 2_000 ms)
    rmSync(join(unifiedRoot, 'sessions', 's-bridge-1'), { recursive: true, force: true });

    mkdirSync(join(legacyRoot, 'sessions', 's-bridge-new'), { recursive: true });
    const newSessionFile = join(legacyRoot, 'sessions', 's-bridge-new', 'rollout.jsonl');
    writeFileSync(newSessionFile, '{"id":"bridge-chat-after-t1"}\n');
    utimesSync(newSessionFile, 3.0, 3.0); // mtime = 3_000 ms (> migratedAt 2_000 ms)

    const deltaCatchUp = migrateLegacyInternationalProfile({
      configRoot: unifiedRoot,
      legacyConfigRoot: legacyRoot,
      platform: 'darwin',
      now: () => 4_000,
    });
    assert.equal(deltaCatchUp.migratedAt, 4_000);
    assert.equal(deltaCatchUp.keychainMigrated, false, 'incremental bridge delta re-arms additive keychain sync on darwin');
    assert.equal(existsSync(join(unifiedRoot, 'sessions', 's-bridge-1')), false, 'previously migrated session deleted by user must not resurrect');
    assert.equal(readFileSync(join(unifiedRoot, 'sessions', 's-bridge-new', 'rollout.jsonl'), 'utf8'), '{"id":"bridge-chat-after-t1"}\n');
  });
});
h.test('AccountService.clientConfig attaches desktop client, version, OS, and arch and coalesces concurrent calls', async () => {
  await asyncFixture(async root => {
    const configRoot = join(root, '.klaus');
    mkdirSync(configRoot, { recursive: true });
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const account = new AccountService({
      configRoot,
      request: async () => ({}),
      push: () => {},
      appVersion: '0.8.18',
      platform: 'win32',
      arch: 'x64',
      clientConfigCacheTtlMs: 30_000,
      serverUrl: 'https://config.example.test',
      openExternal: async () => {},
      onAuthChanged: async () => {},
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
        seen.push({ url: String(input), headers });
        await new Promise(resolveWait => setTimeout(resolveWait, 15));
        return new Response(JSON.stringify({
          version: 1,
          minClientVersion: '0.8.15',
          endpoints: {},
          features: {},
          announcement: null,
          guide: null,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    try {
      const [first, second] = await Promise.all([account.clientConfig(), account.clientConfig()]);
      assert.equal((first as { ok?: boolean }).ok, true);
      assert.equal((second as { ok?: boolean }).ok, true);
      assert.equal(seen.length, 1, 'concurrent callers share one in-flight request');
      const parsed = new URL(seen[0]!.url);
      assert.equal(parsed.pathname, '/api/client/config');
      assert.equal(parsed.searchParams.get('client'), 'desktop');
      assert.equal(parsed.searchParams.get('version'), '0.8.18');
      assert.equal(parsed.searchParams.get('os'), 'win32');
      assert.equal(parsed.searchParams.get('arch'), 'x64');
      assert.equal(seen[0]!.headers['x-klaus-client'], 'desktop');
      assert.equal(seen[0]!.headers['x-klaus-version'], '0.8.18');
      assert.equal(seen[0]!.headers['x-klaus-os'], 'win32');
      assert.equal(seen[0]!.headers['x-klaus-arch'], 'x64');

      // Subsequent call within TTL reuses the short in-memory cache.
      const third = await account.clientConfig();
      assert.equal((third as { ok?: boolean }).ok, true);
      assert.equal(seen.length, 1);
    } finally {
      await account.close();
    }
  });
});
void h.finish(join(__dirname, 'desktop-regional-profile-result.json'), 'desktop-regional-profile').then(code => { process.exitCode = code; });
