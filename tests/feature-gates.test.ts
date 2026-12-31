// FeatureGatesService — the desktop host side of the server-controlled gates.
//
// The server owns eligibility (src/feature-gates.ts); this suite pins the host
// contract around it: fail-closed boot, cache bound to the account that
// fetched it, refresh keeping the last good value on failure, change-only
// pushes, and the onChanged hook that suspends/resumes gated background work.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import { ChannelRegistry } from '../main/ipc/registry';
import { CLIENT_DEFAULTS, FeatureGatesService, type FeatureGatesDeps } from '../main/services/feature-gates';
import { resolveTrustedRelayOrigin } from '../main/services/relay-endpoint';
import { registerFeatureGateHandlers } from '../main/ipc/handlers/feature-gates';
import { Harness } from './harness';

function fixture(config?: { features?: Record<string, boolean> | null; ok?: boolean }) {
  const configRoot = mkdtempSync(join(tmpdir(), 'klaus-feature-gates-'));
  let accountId: string | null = 'alice';
  const pushes: Record<string, boolean>[] = [];
  const changed: Record<string, boolean>[] = [];
  const logs: string[] = [];
  let next: Json = config?.ok === false
    ? { ok: false, error: 'config_unavailable' }
    : { ok: true, config: { features: config?.features ?? { teamCollaboration: true } } };
  const deps: FeatureGatesDeps = {
    configRoot,
    clientConfig: async () => next,
    accountId: () => accountId,
    push: features => pushes.push(features),
    onChanged: features => changed.push(features),
    log: message => logs.push(message),
  };
  const service = new FeatureGatesService(deps);
  return {
    configRoot, service, pushes, changed, logs, deps,
    setAccount: (value: string | null) => { accountId = value; },
    setResponse: (value: Json) => { next = value; },
    cacheFile: () => join(configRoot, 'feature-gates.json'),
    readCache: () => JSON.parse(readFileSync(join(configRoot, 'feature-gates.json'), 'utf8')) as { features: Record<string, boolean>; accountId: string | null; fetchedAt: number },
    close: () => service.close(),
  };
}

const h = new Harness(), deadline = setTimeout(() => { process.stderr.write('Feature gates fixture exceeded 30 seconds\n'); process.exit(1); }, 30_000);

void (async () => {
  await h.test('gated features are fail-closed until the server resolves them', () => {
    const f = fixture();
    try {
      assert.equal(CLIENT_DEFAULTS.teamCollaboration, false);
      assert.deepEqual(f.service.snapshot(), { features: { teamCollaboration: false, adaptiveThreadTitles: false } });
      assert.equal(f.service.enabled('teamCollaboration'), false);
      // An unknown key with no server value is closed too.
      assert.equal(f.service.enabled('someOtherGatedFeature'), false);
    } finally { f.close(); }
  });

  await h.test('a successful refresh adopts server values, caches them bound to the account, and pushes once', async () => {
    const f = fixture({ features: { teamCollaboration: true, futureFeature: false } });
    try {
      await f.service.refresh();
      assert.deepEqual(f.service.snapshot().features, { teamCollaboration: true, futureFeature: false, adaptiveThreadTitles: false });
      const cache = f.readCache();
      assert.deepEqual(cache.features, { teamCollaboration: true, futureFeature: false });
      assert.equal(cache.accountId, 'alice');
      assert.equal(typeof cache.fetchedAt, 'number');
      assert.equal(f.pushes.length, 1, 'one change from the closed default to the server answer');
      assert.equal(f.changed.length, 1);
      // A second identical refresh is silent: no push, no onChanged.
      await f.service.refresh();
      assert.equal(f.pushes.length, 1);
      assert.equal(f.changed.length, 1);
    } finally { f.close(); }
  });

  await h.test('boot adopts a matching-account cache synchronously and ignores another account\u2019s gates', async () => {
    const first = fixture({ features: { teamCollaboration: true } });
    await first.service.refresh();
    const configRoot = first.configRoot;
    first.close();

    // Same account: the cache answers the very first snapshot, no flash of closed.
    const sameAccount = new FeatureGatesService({
      configRoot, clientConfig: async () => ({ ok: false }), accountId: () => 'alice',
      push: () => {}, log: () => {},
    });
    assert.equal(sameAccount.enabled('teamCollaboration'), true, 'cached gates apply at construction');
    sameAccount.close();

    // Different account on the same machine: cached gates must NOT apply.
    const otherAccount = new FeatureGatesService({
      configRoot, clientConfig: async () => ({ ok: false }), accountId: () => 'bob',
      push: () => {}, log: () => {},
    });
    assert.equal(otherAccount.enabled('teamCollaboration'), false, 'another user\u2019s rollout must not leak');
    otherAccount.close();

    // Guest (null account) never inherits a signed-in cache either.
    const guest = new FeatureGatesService({
      configRoot, clientConfig: async () => ({ ok: false }), accountId: () => null,
      push: () => {}, log: () => {},
    });
    assert.equal(guest.enabled('teamCollaboration'), false);
    guest.close();
  });

  await h.test('refresh failure keeps the last known gates instead of flipping features off', async () => {
    const f = fixture({ features: { teamCollaboration: true } });
    try {
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), true);
      // Control plane goes away: {ok:false} or a config with no feature map.
      // Neither is a revocation, so the cached answer is held.
      f.setResponse({ ok: false, error: 'config_unavailable' });
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), true, 'unreachable server keeps the cached answer');
      f.setResponse({ ok: true, config: {} });
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), true, 'a config with no feature map is not a revocation');
      assert.equal(f.pushes.length, 1, 'no spurious change pushes while holding the last good value');
    } finally { f.close(); }
  });

  await h.test('a corrupt per-key value falls back to the fail-closed default, not the stale open value', async () => {
    const f = fixture({ features: { teamCollaboration: true } });
    try {
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), true);
      // A well-formed response whose value is garbage: dropping the key must
      // fail CLOSED (false), which is safer than keeping the prior open value.
      f.setResponse({ ok: true, config: { features: { teamCollaboration: 'yes' } } });
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), false, 'non-boolean value is dropped to the closed default');
    } finally { f.close(); }
  });

  await h.test('an explicit server revocation flips the gate off and notifies consumers', async () => {
    const f = fixture({ features: { teamCollaboration: true } });
    try {
      await f.service.refresh();
      f.setResponse({ ok: true, config: { features: { teamCollaboration: false } } });
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), false);
      assert.equal(f.pushes.length, 2);
      assert.equal(f.changed.length, 2);
      assert.equal(f.changed[1]!.teamCollaboration, false);
    } finally { f.close(); }
  });

  await h.test('account change drops the previous user\u2019s gates synchronously and re-pulls their own', async () => {
    const f = fixture({ features: { teamCollaboration: true } });
    try {
      await f.service.refresh();
      assert.equal(f.service.enabled('teamCollaboration'), true);
      // bob is not in the rollout: server answers false for him. Before the
      // response lands, alice's open gate must already be gone.
      f.setAccount('bob');
      let slow!: (value: Json) => void;
      f.deps.clientConfig = () => new Promise<Json>(resolve => { slow = resolve; });
      const pending = f.service.accountChanged();
      assert.equal(f.service.enabled('teamCollaboration'), false, 'fail-closed the moment the account changes');
      f.setResponse({ ok: true, config: { features: { teamCollaboration: false } } });
      slow({ ok: true, config: { features: { teamCollaboration: false } } });
      await pending;
      assert.equal(f.service.enabled('teamCollaboration'), false);
      assert.equal(f.readCache().accountId, 'bob');
    } finally { f.close(); }
  });

  await h.test('a response resolving for a superseded account is discarded', async () => {
    const f = fixture({ features: { teamCollaboration: true } });
    try {
      let release!: (value: Json) => void;
      const pending = new Promise<Json>(resolve => { release = resolve; });
      f.setResponse({ ok: true, config: { features: { teamCollaboration: true } } });
      const original = f.deps.clientConfig;
      f.deps.clientConfig = () => pending;
      const inflight = f.service.refresh();
      // The account logs out mid-flight; the late answer must not land.
      f.setAccount(null);
      release({ ok: true, config: { features: { teamCollaboration: true } } });
      await inflight;
      assert.equal(f.service.enabled('teamCollaboration'), false, 'stale-account response discarded');
      f.deps.clientConfig = original;
    } finally { f.close(); }
  });

  await h.test('the snapshot IPC channel answers the resolved map to the renderer', async () => {
    const f = fixture({ features: { teamCollaboration: true } });
    const registry = new ChannelRegistry();
    registerFeatureGateHandlers(registry, f.service);
    try {
      await f.service.refresh();
      const handler = registry.lookup('featureGates:snapshot')!;
      const result = await handler({ role: 'main', senderId: 1, channel: 'featureGates:snapshot', args: [] });
      assert.deepEqual(result, { features: { teamCollaboration: true, adaptiveThreadTitles: false } });
    } finally { f.close(); }
  });

  await h.test('a corrupt cache file is ignored, never fatal', () => {
    const configRoot = mkdtempSync(join(tmpdir(), 'klaus-feature-gates-'));
    writeFileSync(join(configRoot, 'feature-gates.json'), '{ not json');
    const service = new FeatureGatesService({
      configRoot, clientConfig: async () => ({ ok: false }), accountId: () => 'alice',
      push: () => {}, log: () => {},
    });
    try {
      assert.deepEqual(service.snapshot(), { features: { teamCollaboration: false, adaptiveThreadTitles: false } });
    } finally { service.close(); }
  });

  await h.test('resolveTrustedRelayOrigin enforces same-region HTTPS allowlisting and rejects spoofing', () => {
    assert.equal(resolveTrustedRelayOrigin('https://klaus-ai.cn', 'https://relay.klaus-ai.cn'), 'https://relay.klaus-ai.cn');
    assert.equal(resolveTrustedRelayOrigin('https://klaus-ai.cn/', '  https://relay.klaus-ai.cn/  '), 'https://relay.klaus-ai.cn');
    assert.equal(resolveTrustedRelayOrigin('https://api.klaus-ai.cn', 'https://klaus-ai.cn'), 'https://klaus-ai.cn');

    for (const invalidDomestic of [
      undefined,
      null,
      42,
      '',
      '   ',
      'https://klaus-ai.site',
      'https://relay.klaus-ai.site',
      'https://klaus-ai.cn.evil.com',
      'https://relay.klaus-ai.cn.evil.com',
      'https://evilklaus-ai.cn',
      'http://relay.klaus-ai.cn',
      'wss://relay.klaus-ai.cn',
      'ftp://relay.klaus-ai.cn',
      ['https://fixture-user', 'fixture-pass@relay.klaus-ai.cn'].join(':'),
      'https://token@relay.klaus-ai.cn',
      'https://relay.klaus-ai.cn:8443',
      'https://relay.klaus-ai.cn//',
      'https://relay.klaus-ai.cn/api/mobile/relay',
      'https://relay.klaus-ai.cn?next=1',
      'https://relay.klaus-ai.cn#frag',
    ]) {
      assert.equal(
        resolveTrustedRelayOrigin('https://klaus-ai.cn', invalidDomestic),
        'https://klaus-ai.cn',
        `expected domestic fallback for ${String(invalidDomestic)}`,
      );
    }

    assert.equal(resolveTrustedRelayOrigin('https://klaus-ai.site', 'https://relay.klaus-ai.site'), 'https://relay.klaus-ai.site');
    for (const invalidIntl of [
      'https://klaus-ai.cn',
      'https://relay.klaus-ai.cn',
      'https://klaus-ai.site.evil.com',
      'https://evilklaus-ai.site',
      'http://relay.klaus-ai.site',
      'https://relay.klaus-ai.site:9443',
    ]) {
      assert.equal(
        resolveTrustedRelayOrigin('https://klaus-ai.site', invalidIntl),
        'https://klaus-ai.site',
        `expected international fallback for ${invalidIntl}`,
      );
    }

    // Custom HTTPS deployments only allow exact origin matches.
    assert.equal(
      resolveTrustedRelayOrigin('https://enterprise.example.org:8443', 'https://enterprise.example.org:8443/'),
      'https://enterprise.example.org:8443',
    );
    assert.equal(
      resolveTrustedRelayOrigin('https://enterprise.example.org:8443', 'https://relay.enterprise.example.org:8443'),
      'https://enterprise.example.org:8443',
    );
    assert.equal(
      resolveTrustedRelayOrigin('https://enterprise.example.org:8443', 'https://relay.klaus-ai.cn'),
      'https://enterprise.example.org:8443',
    );

    // Plain HTTP is rejected everywhere except exact same-origin local loopback fixtures.
    assert.equal(resolveTrustedRelayOrigin('http://127.0.0.1:4100', 'http://127.0.0.1:4100/'), 'http://127.0.0.1:4100');
    assert.equal(resolveTrustedRelayOrigin('http://localhost:4100', 'http://localhost:4100'), 'http://localhost:4100');
    assert.equal(resolveTrustedRelayOrigin('http://127.0.0.1:4100', 'http://127.0.0.1:4101'), 'http://127.0.0.1:4100');
    assert.equal(resolveTrustedRelayOrigin('http://127.0.0.1:4100', 'http://localhost:4100'), 'http://127.0.0.1:4100');
    assert.equal(resolveTrustedRelayOrigin('http://127.0.0.1:4100', 'https://relay.klaus-ai.cn'), 'http://127.0.0.1:4100');
  });

  await h.test('FeatureGatesService tracks endpoints.relayUrl, clears on empty rollback, and isolates across server switches', async () => {
    const configRoot = mkdtempSync(join(tmpdir(), 'klaus-feature-gates-relay-'));
    let accountId: string | null = 'domestic:alice';
    let currentServer = 'https://klaus-ai.cn';
    let response: Json = {
      ok: true,
      config: {
        features: { teamCollaboration: true },
        endpoints: { relayUrl: '  https://relay.klaus-ai.cn  ' },
      },
    };
    const service = new FeatureGatesService({
      configRoot,
      clientConfig: async () => response,
      accountId: () => accountId,
      serverUrl: () => currentServer,
      push: () => {},
      log: () => {},
    });
    try {
      assert.equal(service.relayUrl(), undefined);
      await service.refresh();
      assert.equal(service.relayUrl(), 'https://relay.klaus-ai.cn');

      // Transient outage retains the last known relayUrl.
      response = { ok: false, error: 'temporary_failure' };
      await service.refresh();
      assert.equal(service.relayUrl(), 'https://relay.klaus-ai.cn');

      // Clearing endpoints.relayUrl in platform_settings rolls back immediately without restart.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: true },
          endpoints: { relayUrl: '' },
        },
      };
      await service.refresh();
      assert.equal(service.relayUrl(), undefined);
      const clearedCache = JSON.parse(readFileSync(join(configRoot, 'feature-gates.json'), 'utf8')) as Record<string, unknown>;
      assert.equal('relayUrl' in clearedCache, false);

      // Re-enable dedicated relay and verify cache isolation across regions.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: true },
          endpoints: { relayUrl: 'https://relay.klaus-ai.cn' },
        },
      };
      await service.refresh();
      assert.equal(service.relayUrl(), 'https://relay.klaus-ai.cn');

      const coldSameRegion = new FeatureGatesService({
        configRoot,
        clientConfig: async () => ({ ok: false }),
        accountId: () => 'domestic:alice',
        serverUrl: () => 'https://klaus-ai.cn/',
        push: () => {},
        log: () => {},
      });
      assert.equal(coldSameRegion.relayUrl(), 'https://relay.klaus-ai.cn');
      coldSameRegion.close();

      const coldOtherRegion = new FeatureGatesService({
        configRoot,
        clientConfig: async () => ({ ok: false }),
        accountId: () => 'domestic:alice',
        serverUrl: () => 'https://klaus-ai.site',
        push: () => {},
        log: () => {},
      });
      assert.equal(coldOtherRegion.relayUrl(), undefined);
      coldOtherRegion.close();

      // Switching serverUrl drops the previous region's relayUrl immediately and re-pulls after an in-flight request.
      let releaseDomestic!: (value: Json) => void;
      let calls = 0;
      const switchedService = new FeatureGatesService({
        configRoot,
        clientConfig: () => {
          calls += 1;
          if (calls === 1) {
            return new Promise<Json>(resolve => { releaseDomestic = resolve; });
          }
          return Promise.resolve({
            ok: true,
            config: {
              features: { teamCollaboration: false },
              endpoints: { relayUrl: '' },
            },
          });
        },
        accountId: () => accountId,
        serverUrl: () => currentServer,
        push: () => {},
        log: () => {},
      });
      try {
        assert.equal(switchedService.relayUrl(), 'https://relay.klaus-ai.cn');
        const firstRefresh = switchedService.refresh();
        currentServer = 'https://klaus-ai.site';
        accountId = 'international:alice';
        // Synchronous read before accountChanged finishes already refuses cross-region relayUrl.
        assert.equal(switchedService.relayUrl(), undefined);
        const switchPromise = switchedService.accountChanged();
        releaseDomestic({
          ok: true,
          config: {
            features: { teamCollaboration: true },
            endpoints: { relayUrl: 'https://relay.klaus-ai.cn' },
          },
        });
        await Promise.all([firstRefresh, switchPromise]);
        assert.equal(calls, 2);
        assert.equal(switchedService.relayUrl(), undefined);
        assert.equal(switchedService.enabled('teamCollaboration'), false);
      } finally {
        switchedService.close();
      }
    } finally {
      service.close();
    }
  });

  await h.test('FeatureGatesService notifies onRelayUrlChanged only when the normalized trusted relay origin changes', async () => {
    const configRoot = mkdtempSync(join(tmpdir(), 'klaus-feature-gates-relay-notify-'));
    let currentServer = 'https://klaus-ai.cn';
    let accountId: string | null = 'domestic:alice';
    let response: Json = {
      ok: true,
      config: {
        features: { teamCollaboration: false },
        endpoints: { relayUrl: 'https://relay.klaus-ai.cn' },
      },
    };
    const notified: Array<string | undefined> = [];
    const service = new FeatureGatesService({
      configRoot,
      clientConfig: async () => response,
      accountId: () => accountId,
      serverUrl: () => currentServer,
      push: () => {},
      onRelayUrlChanged: origin => notified.push(origin),
      log: () => {},
    });
    try {
      // 1. Upgrade first launch (no cached relayUrl): first config fetch notifies once with the dedicated relay origin.
      await service.refresh();
      assert.deepEqual(notified, ['https://relay.klaus-ai.cn']);

      // 2. Subsequent refreshes with the same origin (even with whitespace, uppercase, or trailing slash) do not re-notify.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: '  HTTPS://RELAY.KLAUS-AI.CN/  ' },
        },
      };
      await service.refresh();
      assert.deepEqual(notified, ['https://relay.klaus-ai.cn']);

      // Transient config failure keeps the last known relayUrl without firing a spurious notification.
      response = { ok: false, error: 'temporary_outage' };
      await service.refresh();
      assert.deepEqual(notified, ['https://relay.klaus-ai.cn']);

      // Switching to another trusted same-region relay origin notifies once.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: 'https://relay2.klaus-ai.cn' },
        },
      };
      await service.refresh();
      assert.deepEqual(notified, ['https://relay.klaus-ai.cn', 'https://relay2.klaus-ai.cn']);

      // 3. Clearing relayUrl to "" rolls back to the control-plane origin and notifies once; missing key / repeated "" stays silent.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: '' },
        },
      };
      await service.refresh();
      assert.deepEqual(notified, ['https://relay.klaus-ai.cn', 'https://relay2.klaus-ai.cn', 'https://klaus-ai.cn']);

      response = { ok: true, config: { features: { teamCollaboration: false } } };
      await service.refresh();
      assert.equal(notified.length, 3, 'missing endpoints key after rollback must not re-notify');

      // 4. Untrusted, cross-region, non-HTTPS, or malformed relayUrl candidates fall back to control-plane without jitter.
      for (const untrusted of [
        'https://relay.klaus-ai.site',
        'https://klaus-ai.cn.evil.example',
        'http://relay.klaus-ai.cn',
        'https://relay.klaus-ai.cn:8443',
        'https://relay.klaus-ai.cn/custom',
        'not-a-valid-url',
      ]) {
        response = {
          ok: true,
          config: {
            features: { teamCollaboration: false },
            endpoints: { relayUrl: untrusted },
          },
        };
        await service.refresh();
      }
      assert.equal(notified.length, 3, 'rejected untrusted relayUrl candidates must not trigger reconnect jitter');

      // Re-enable dedicated relay, then verify an untrusted override safely rolls back once to control-plane.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: 'https://relay.klaus-ai.cn' },
        },
      };
      await service.refresh();
      assert.deepEqual(notified, ['https://relay.klaus-ai.cn', 'https://relay2.klaus-ai.cn', 'https://klaus-ai.cn', 'https://relay.klaus-ai.cn']);

      // Cold boot from the persisted cache already has relay.klaus-ai.cn, so a matching refresh is silent.
      const warmNotified: Array<string | undefined> = [];
      const warmBoot = new FeatureGatesService({
        configRoot,
        clientConfig: async () => ({
          ok: true,
          config: {
            features: { teamCollaboration: false },
            endpoints: { relayUrl: 'https://relay.klaus-ai.cn/' },
          },
        }),
        accountId: () => accountId,
        serverUrl: () => currentServer,
        push: () => {},
        onRelayUrlChanged: origin => warmNotified.push(origin),
        log: () => {},
      });
      try {
        await warmBoot.refresh();
        assert.deepEqual(warmNotified, [], 'warm boot with matching cached relayUrl must not trigger reconnect');
      } finally {
        warmBoot.close();
      }

      // Untrusted origin while on dedicated relay falls back once to control-plane, then clearing stays silent.
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: 'https://relay.klaus-ai.site' },
        },
      };
      await service.refresh();
      assert.equal(notified.length, 5);
      assert.equal(notified[4], 'https://klaus-ai.cn');

      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: '' },
        },
      };
      await service.refresh();
      assert.equal(notified.length, 5, 'clearing an already-rejected relayUrl must not re-notify');

      // Multi-site switch: cross-region candidate on the new site is rejected silently; trusted new-site relay notifies once.
      currentServer = 'https://klaus-ai.site';
      accountId = 'international:alice';
      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: 'https://relay.klaus-ai.cn' },
        },
      };
      await service.accountChanged();
      assert.equal(notified.length, 5, 'cross-region relayUrl on international site must be rejected without notifying');

      response = {
        ok: true,
        config: {
          features: { teamCollaboration: false },
          endpoints: { relayUrl: 'https://relay.klaus-ai.site' },
        },
      };
      await service.refresh();
      assert.equal(notified.length, 6);
      assert.equal(notified[5], 'https://relay.klaus-ai.site');
    } finally {
      service.close();
    }
  });

  process.exitCode = await h.finish(join(__dirname, 'feature-gates-result.json'), 'feature-gates');
  clearTimeout(deadline);
})().catch(error => { clearTimeout(deadline); process.stderr.write(String(error) + '\n'); process.exitCode = 1; });
