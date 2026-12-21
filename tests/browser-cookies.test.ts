import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Cookie, CookiesGetFilter } from 'electron';
import {
  extractHttpHost,
  filterCookiesForActiveHost,
  filterCookieSitesByQuery,
  normalizeCookieSite,
} from '../contracts/browser-cookies';
import {
  buildCookieRemovalUrl,
  deleteBrowserCookies,
  listBrowserCookies,
  parseBrowserCookieDeleteRequest,
  parseBrowserCookiesQuery,
  sanitizeCookieItem,
  type BrowserCookieBackend,
} from '../main/browser/cookies';
import type { BrowserObject } from '../main/browser/types';
import { registerBrowserHandlers } from '../main/ipc/handlers/browser';
import { ChannelRegistry } from '../main/ipc/registry';
import type { BrowserManager } from '../main/browser/manager';
import { Harness } from './harness';

const h = new Harness();

interface SimulatedCookieRecord extends Cookie {
  /** Simulates Chromium scheme-bound cookies created over HTTPS without `Secure`. */
  sourceScheme?: 'http' | 'https';
}

/**
 * Stateful in-memory simulation of Electron's `Session.cookies` implementing
 * origin scheme matching, leading-dot domain matching, path prefix matching,
 * and `flushStore()` tracking.
 */
function createCookieBackend(seed: SimulatedCookieRecord[]): {
  backend: BrowserCookieBackend;
  records: () => SimulatedCookieRecord[];
  removals: Array<{ url: string; name: string }>;
  flushes: () => number;
} {
  let rows = seed.map(item => ({ ...item }));
  const removals: Array<{ url: string; name: string }> = [];
  let flushCount = 0;

  const urlMatchesRecord = (rawUrl: string, record: SimulatedCookieRecord): boolean => {
    const parsed = new URL(rawUrl);
    const scheme = parsed.protocol === 'https:' ? 'https' : parsed.protocol === 'http:' ? 'http' : '';
    if (!scheme) return false;
    if (record.secure && scheme !== 'https') return false;
    if (record.sourceScheme && record.sourceScheme !== scheme) return false;

    const urlHost = normalizeCookieSite(parsed.hostname);
    const cookieSite = normalizeCookieSite(record.domain);
    const isHostOnly = record.hostOnly === true || (!String(record.domain ?? '').startsWith('.') && record.hostOnly !== false);
    if (isHostOnly) {
      if (urlHost !== cookieSite) return false;
    } else if (urlHost !== cookieSite && !urlHost.endsWith(`.${cookieSite}`)) {
      return false;
    }

    const recordPath = record.path && record.path.startsWith('/') ? record.path : '/';
    const reqPath = parsed.pathname || '/';
    if (reqPath !== recordPath && !reqPath.startsWith(recordPath.endsWith('/') ? recordPath : `${recordPath}/`)) {
      return false;
    }
    return true;
  };

  const backend: BrowserCookieBackend = {
    async get(filter: CookiesGetFilter): Promise<Cookie[]> {
      return rows
        .filter(row => (filter.name ? row.name === filter.name : true))
        .map(({ sourceScheme: _ignored, ...cookie }) => ({ ...cookie }));
    },
    async remove(url: string, name: string): Promise<void> {
      removals.push({ url, name });
      rows = rows.filter(row => !(row.name === name && urlMatchesRecord(url, row)));
    },
    async flushStore(): Promise<void> {
      flushCount += 1;
    },
  };

  return {
    backend,
    records: () => rows.map(row => ({ ...row })),
    removals,
    flushes: () => flushCount,
  };
}

process.exitCode = 1;

void (async () => {
  await h.test('buildCookieRemovalUrl handles leading-dot domains, secure schemes, IPv6 literals, and special path characters', () => {
    assert.equal(
      buildCookieRemovalUrl({ domain: '.example.com', path: '/dashboard/settings', secure: true }),
      'https://example.com/dashboard/settings',
    );
    assert.equal(
      buildCookieRemovalUrl({ domain: 'app.example.com', path: '', secure: false }),
      'http://app.example.com/',
    );
    assert.equal(
      buildCookieRemovalUrl({ domain: '::1', path: 'local', secure: false }),
      'http://[::1]/local',
    );
    assert.equal(
      buildCookieRemovalUrl({ domain: '[::1]', path: '/v1/session?raw#frag', secure: true }),
      'https://[::1]/v1/session%3Fraw%23frag',
    );
    assert.throws(() => buildCookieRemovalUrl({ domain: '...', path: '/', secure: true }));
  });

  await h.test('listBrowserCookies aggregates per site and strips every raw cookie value', async () => {
    const secretA = 'TOP_SECRET_SESSION_TOKEN_ALPHA';
    const secretB = 'TOP_SECRET_CSRF_TOKEN_BETA';
    const secretC = 'TOP_SECRET_OTHER_SITE_GAMMA';
    const store = createCookieBackend([
      {
        name: 'sid',
        value: secretA,
        domain: '.Example.com',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        session: false,
        expirationDate: 1_900_000_000,
        sameSite: 'lax',
      },
      {
        name: 'csrf',
        value: secretB,
        domain: 'example.com',
        hostOnly: true,
        path: '/account',
        secure: false,
        httpOnly: false,
        session: true,
        sameSite: 'strict',
      },
      {
        name: 'prefs',
        value: secretC,
        domain: '.other.test',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: false,
        session: true,
        sameSite: 'no_restriction',
      },
    ]);

    const snapshot = await listBrowserCookies(store.backend, { activeUrl: 'https://docs.example.com/intro' });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.totalSites, 2);
    assert.equal(snapshot.totalCookies, 3);
    assert.equal(snapshot.activeHost, 'docs.example.com');
    assert.deepEqual(snapshot.sites.map(site => site.site), ['example.com', 'other.test']);

    const exampleGroup = snapshot.sites[0]!;
    assert.equal(exampleGroup.cookieCount, 2);
    assert.equal(exampleGroup.sessionCount, 1);
    assert.equal(exampleGroup.persistentCount, 1);
    assert.equal(exampleGroup.secureCount, 1);

    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes(secretA), false);
    assert.equal(serialized.includes(secretB), false);
    assert.equal(serialized.includes(secretC), false);
    for (const site of snapshot.sites) {
      for (const item of site.cookies) {
        assert.equal('value' in (item as unknown as Record<string, unknown>), false);
      }
    }

    const sanitized = sanitizeCookieItem({
      name: 'tok',
      value: 'NEVER_EXPOSE_ME',
      domain: '.sub.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      session: true,
      sameSite: 'unspecified',
    });
    assert.ok(sanitized);
    assert.equal('value' in (sanitized as unknown as Record<string, unknown>), false);

    // Active host filter includes parent domain cookies (!hostOnly) and omits hostOnly parent cookies
    const activeScoped = filterCookiesForActiveHost(snapshot.sites, snapshot.activeHost);
    assert.equal(activeScoped.length, 1);
    assert.equal(activeScoped[0]?.site, 'example.com');
    assert.deepEqual(activeScoped[0]?.cookies.map(cookie => cookie.name), ['sid']);

    // Search query matches cookie names as well as site domains
    const byCookieName = filterCookieSitesByQuery(snapshot.sites, 'csrf');
    assert.equal(byCookieName.length, 1);
    assert.deepEqual(byCookieName[0]?.cookies.map(cookie => cookie.name), ['csrf']);
  });

  await h.test('deleteBrowserCookies removes one site or single cookie cleanly without touching other sites or partitions', async () => {
    // Separate host/account partition store that must remain completely untouched
    const hostAppPartitionStore = createCookieBackend([
      {
        name: 'host_account_jwt',
        value: 'HOST_PARTITION_JWT',
        domain: '.example.com',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        session: false,
        expirationDate: 1_950_000_000,
        sameSite: 'lax',
      },
    ]);

    const builtInBrowserStore = createCookieBackend([
      {
        name: 'auth_token',
        value: 'SITE_ONE_SECRET_1',
        domain: '.example.com',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        session: false,
        expirationDate: 1_950_000_000,
        sameSite: 'lax',
      },
      {
        name: 'scheme_bound_pref',
        value: 'SITE_ONE_SECRET_2',
        domain: 'example.com',
        hostOnly: true,
        path: '/app',
        secure: false,
        sourceScheme: 'https',
        httpOnly: false,
        session: true,
        sameSite: 'unspecified',
      },
      {
        name: 'keep_logged_in',
        value: 'SITE_TWO_SECRET',
        domain: '.workspace.test',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        session: false,
        expirationDate: 1_950_000_000,
        sameSite: 'lax',
      },
    ]);

    // 1. Delete single cookie (`scheme_bound_pref`, non-secure but scheme-bound to HTTPS)
    const singleRemoved = await deleteBrowserCookies(builtInBrowserStore.backend, {
      site: 'example.com',
      cookie: {
        name: 'scheme_bound_pref',
        domain: 'example.com',
        path: '/app',
        secure: false,
        hostOnly: true,
      },
    });
    assert.equal(singleRemoved.ok, true);
    assert.equal(singleRemoved.removedCount, 1);
    assert.equal(builtInBrowserStore.flushes(), 1);
    assert.deepEqual(
      singleRemoved.snapshot.sites.find(site => site.site === 'example.com')?.cookies.map(c => c.name),
      ['auth_token'],
    );
    assert.equal(
      singleRemoved.snapshot.sites.find(site => site.site === 'workspace.test')?.cookieCount,
      1,
    );

    // 2. Clear remaining cookies for `example.com` while preserving `workspace.test` and host partition
    const siteCleared = await deleteBrowserCookies(builtInBrowserStore.backend, { site: 'example.com' });
    assert.equal(siteCleared.ok, true);
    assert.equal(siteCleared.removedCount, 1);
    assert.equal(builtInBrowserStore.flushes(), 2);
    assert.deepEqual(siteCleared.snapshot.sites.map(site => site.site), ['workspace.test']);
    assert.equal(hostAppPartitionStore.records().length, 1);
    assert.equal(hostAppPartitionStore.flushes(), 0);
  });

  await h.test('request parsers validate inputs and IPC handlers enforce main-window ownership', async () => {
    assert.throws(() => parseBrowserCookiesQuery({ query: 123 as unknown as string }));
    assert.throws(() => parseBrowserCookieDeleteRequest({ site: '' }));
    assert.throws(() =>
      parseBrowserCookieDeleteRequest({
        site: 'example.com',
        cookie: { name: 'sid', domain: '.evil.test', path: '/' },
      }),
    );
    assert.equal(extractHttpHost('https://Sub.Example.com:8443/path'), 'sub.example.com');
    assert.equal(extractHttpHost('about:blank'), null);
    assert.equal(extractHttpHost('file:///tmp/index.html'), null);

    const store = createCookieBackend([
      {
        name: 'session_id',
        value: 'HIDDEN_SECRET_VALUE',
        domain: '.portal.test',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        session: true,
        sameSite: 'lax',
      },
    ]);

    const fakeManager = {
      windowId: 1,
      isEnabled: () => true,
      isAvailable: () => true,
      listCookies: async (fields: BrowserObject) =>
        listBrowserCookies(store.backend, parseBrowserCookiesQuery(fields)),
      deleteCookies: async (fields: BrowserObject) =>
        deleteBrowserCookies(store.backend, parseBrowserCookieDeleteRequest(fields)),
    } as unknown as BrowserManager;

    const registry = new ChannelRegistry();
    registerBrowserHandlers(registry, { manager: fakeManager });

    // Non-main role (e.g., canvas / artifact renderer) is strictly rejected
    const forbiddenList = await registry.lookup('settings:browser-use:cookies')!({
      role: 'canvas',
      senderId: 99,
      channel: 'settings:browser-use:cookies',
      args: [{}],
    }) as Record<string, unknown>;
    assert.equal(forbiddenList.ok, false);
    assert.equal(forbiddenList.code, 'FORBIDDEN_CHANNEL');

    const forbiddenDelete = await registry.lookup('settings:browser-use:cookies-delete')!({
      role: 'artifact',
      senderId: 99,
      channel: 'settings:browser-use:cookies-delete',
      args: [{ site: 'portal.test' }],
    }) as Record<string, unknown>;
    assert.equal(forbiddenDelete.ok, false);
    assert.equal(forbiddenDelete.code, 'FORBIDDEN_CHANNEL');

    // Main role lists metadata without values and deletes per site
    const listed = await registry.lookup('settings:browser-use:cookies')!({
      role: 'main',
      senderId: 1,
      channel: 'settings:browser-use:cookies',
      args: [{}],
    }) as Record<string, unknown>;
    assert.equal(listed.ok, true);
    assert.equal(JSON.stringify(listed).includes('HIDDEN_SECRET_VALUE'), false);

    const deleted = await registry.lookup('settings:browser-use:cookies-delete')!({
      role: 'main',
      senderId: 1,
      channel: 'settings:browser-use:cookies-delete',
      args: [{ site: 'portal.test' }],
    }) as unknown as { ok: boolean; removedCount: number; snapshot: { totalCookies: number } };
    assert.equal(deleted.ok, true);
    assert.equal(deleted.removedCount, 1);
    assert.equal(deleted.snapshot.totalCookies, 0);
  });

  process.exitCode = await h.finish(join(__dirname, 'browser-cookies-result.json'), 'browser-cookies');
})();
