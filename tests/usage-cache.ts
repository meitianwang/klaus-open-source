import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerUsageHandlers } from '../main/ipc/handlers/usage';
import { RemoteExecutionHost } from '../main/services/remote-execution-host';
import { object, type JsonObject } from '../main/services/service-types';
import { SubscriptionAuthService } from '../main/services/subscription-auth';
import { antigravityUsageCacheKey, claudeUsageCacheKey, codexWindows, cursorUsage, qoderUsage, UsageService, type UsageDeps } from '../main/services/usage';
import { WorkspaceStore } from '../main/services/workspaces';
import { assert, assertDeepEqual, assertEqual, type Harness } from './harness';

function testJwt(claims: JsonObject): string {
  const encode = (value: JsonObject): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(claims)}.sig`;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => { resolve = settle; });
  return { promise, resolve };
}
function allowance(id = 'account-one', usedPercent = 10): Json {
  return { signedIn: true, accounts: [{ id, label: id, state: 'ok', windows: [{ id: 'five_hour', usedPercent }] }] };
}
function snapshot(value: Json): Record<string, Json> { return object(object(value).snapshot); }
function provider(value: Json): Record<string, Json> { return object(snapshot(value).provider); }
function service(deps: Partial<UsageDeps> = {}): UsageService {
  return new UsageService({ authMode: () => 'subscription', models: () => [], codexAccessToken: async () => undefined,
    request: async () => allowance(), keepAliveEnabled: false, ...deps });
}

export function registerUsageCacheTests(h: Harness): void {
  h.test('Claude usage combines concurrent reads across chats and retains the original fetch time until expiry', async () => {
    let now = 1_000, calls = 0;
    const started = deferred<void>(), reply = deferred<Json>();
    const usage = service({ now: () => now, claudeCacheKey: () => 'generation-one', request: async () => {
      calls++; started.resolve(); return calls === 1 ? reply.promise : allowance();
    } });
    try {
      const first = usage.query('chat-one');
      await started.promise;
      const second = usage.query('chat-two');
      reply.resolve(allowance());
      const [a, b] = await Promise.all([first, second]);
      assertEqual(calls, 1, 'concurrent chats share one upstream read');
      assertDeepEqual(a, b, 'coalesced replies agree');
      now += 29_999;
      const cached = await usage.query('chat-three');
      assertEqual(calls, 1, 'fresh allowance is reused');
      assertEqual(snapshot(cached).fetchedAt, 1_000, 'a cache hit does not claim a new upstream fetch');
      object((provider(cached).accounts as Json[])[0]).label = 'caller-mutation';
      assertEqual(object((provider(await usage.query()).accounts as Json[])[0]).label, 'account-one', 'callers cannot modify the cached value');
      now++;
      await usage.query();
      assertEqual(calls, 2, 'the successful response expires after thirty seconds');
    } finally { await usage.close(); }
  });

  h.test('Claude usage respects a cooldown for a rate-limited account and preserves healthy account windows', async () => {
    let now = 5_000, calls = 0;
    const usage = service({ now: () => now, request: async () => {
      calls++;
      return calls === 1 ? { signedIn: true, accounts: [
        { id: 'limited', label: 'limited', state: 'error', error: 'Usage request failed (HTTP 429)' },
        { id: 'healthy', label: 'healthy', state: 'ok', windows: [{ id: 'seven_day', usedPercent: 18 }] },
      ] } : allowance('healthy');
    } });
    try {
      const first = await usage.query();
      assertEqual(provider(first).error, 'Usage request failed (HTTP 429)', 'the upstream limit remains visible');
      const accounts = provider(first).accounts as Json[];
      assertDeepEqual(object(accounts[1]).windows, [{ id: 'seven_day', usedPercent: 18 }], 'other accounts retain their allowance');
      now += 59_999;
      assertDeepEqual(await usage.query(), first, 'manual refreshes reuse the result during cooldown');
      assertEqual(calls, 1, 'a refresh does not hit the limited endpoint again');
      now++;
      assertEqual(provider(await usage.query()).state, 'ok', 'a later read can recover');
      assertEqual(calls, 2, 'the cooldown ends after sixty seconds');
    } finally { await usage.close(); }
  });

  h.test('a facade-level Claude 429 also cools down while other errors remain briefly retryable', async () => {
    let now = 0, calls = 0;
    const usage = service({ now: () => now, request: async () => {
      calls++;
      if (calls === 1) throw new Error('Usage request failed (HTTP 429)');
      if (calls === 2) throw new Error('Network temporarily unavailable');
      return allowance();
    } });
    try {
      assertEqual(provider(await usage.query()).error, 'Usage request failed (HTTP 429)', 'facade failures preserve the HTTP status');
      now = 59_999; await usage.query();
      assertEqual(calls, 1, 'the facade error is subject to cooldown');
      now = 60_000; await usage.query();
      assertEqual(calls, 2, 'the rate-limit cooldown expires');
      now += 4_999; await usage.query();
      assertEqual(calls, 2, 'a short-lived transport failure does not trigger a click storm');
      now++;
      assertEqual(provider(await usage.query()).state, 'ok', 'transient failures retry after five seconds');
      assertEqual(calls, 3, 'a failed response is not cached as a successful long-lived result');
    } finally { await usage.close(); }
  });

  h.test('Claude account order and login generation invalidate cached allowance immediately', async () => {
    let key = 'first-login', calls = 0;
    const usage = service({ claudeCacheKey: () => key, request: async () => { calls++; return allowance('account-' + calls); } });
    try {
      await usage.query();
      key = 'second-login';
      assertEqual(provider(await usage.query()).id, 'account-2', 'a new login does not reuse the previous allowance');
      key = 'rotated-queue';
      assertEqual(provider(await usage.query()).id, 'account-3', 'an engine queue rotation refreshes the current account');
      usage.invalidateClaude();
      assertEqual(provider(await usage.query()).id, 'account-4', 'the authentication callback invalidates even an unchanged key');
      assertEqual(calls, 4, 'each identity transition reads exactly once');
    } finally { await usage.close(); }
  });

  h.test('an authentication change during an allowance read never returns or recaches the old account result', async () => {
    const started = deferred<void>(), oldReply = deferred<Json>();
    let calls = 0;
    const usage = service({ request: async () => {
      calls++;
      if (calls === 1) { started.resolve(); return oldReply.promise; }
      return allowance('new-account');
    } });
    try {
      const oldRead = usage.query();
      await started.promise;
      usage.invalidateClaude();
      assertEqual(provider(await usage.query()).id, 'new-account', 'the new login reads independently of the old pending request');
      oldReply.resolve(allowance('old-account'));
      assertEqual(provider(await oldRead).id, 'new-account', 'a stale completion converges to the current result');
      assertEqual(provider(await usage.query()).id, 'new-account', 'a stale completion cannot replace the new cache');
      assertEqual(calls, 2, 'the stale caller reuses the current result');
    } finally { await usage.close(); }
  });

  h.test('an engine queue change during an allowance read is detected without a host authentication callback', async () => {
    const started = deferred<void>(), oldReply = deferred<Json>();
    let key = 'queue-one', calls = 0;
    const usage = service({ claudeCacheKey: () => key, request: async () => {
      calls++;
      if (calls === 1) { started.resolve(); return oldReply.promise; }
      return allowance('queue-two');
    } });
    try {
      const first = usage.query(); await started.promise;
      key = 'queue-two';
      oldReply.resolve(allowance('queue-one'));
      assertEqual(provider(await first).id, 'queue-two', 'the in-flight caller rechecks the local queue before returning');
      assertEqual(calls, 2, 'a changed queue reads the new identity once');
    } finally { await usage.close(); }
  });

  h.test('Claude usage caching leaves other source reads and source-switch ownership intact', async () => {
    let mode = 'subscription', claudeCalls = 0, otherCalls = 0;
    const keyRead = deferred<string>();
    const usage = service({ authMode: () => mode, claudeCacheKey: () => keyRead.promise, request: async method => {
      if (method === 'claude/usage') { claudeCalls++; return allowance(); }
      otherCalls++; return { signedIn: true, quota: {} };
    } });
    try {
      const first = usage.query('same-chat');
      mode = 'qoder';
      assertEqual(snapshot(await usage.query('same-chat')).mode, 'qoder', 'switching sources does not consume a Claude cache');
      await usage.query('same-chat');
      assertEqual(otherCalls, 2, 'other providers keep their existing refresh behavior');
      keyRead.resolve('login');
      assertEqual(snapshot(await first).mode, 'subscription', 'the delayed read retains the source selected when it started');
      mode = 'subscription'; await usage.query();
      assertEqual(claudeCalls, 1, 'returning to the same Claude login reuses its cache');
    } finally { await usage.close(); }
  });

  h.test('closing usage cancels a coalesced read and prevents reads of a completed cache', async () => {
    const started = deferred<void>();
    const usage = service({ request: async (_method, _params, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      started.resolve();
    }) });
    const first = usage.query(), second = usage.query();
    const settled = Promise.allSettled([first, second]);
    await started.promise;
    await usage.close();
    const outcomes = await settled;
    assert(outcomes.every(outcome => outcome.status === 'rejected'), 'shutdown rejects every waiting caller');
    const after = await Promise.allSettled([usage.query()]);
    assertEqual(after[0]!.status, 'rejected', 'a closed service never returns cached allowance');
  });

  h.test('the Claude cache identity tracks account order and login generation without containing credentials', () => {
    const first = { id: 'account-one', tokens: { refreshToken: 'synthetic-first-login', accessToken: 'synthetic-first-access' } };
    const second = { id: 'account-two', tokens: { refreshToken: 'synthetic-second-login' } };
    const initial = claudeUsageCacheKey([first, second]);
    assertEqual(initial.length, 64, 'the cache key is a fixed-length digest');
    assert(!initial.includes('synthetic'), 'the cache key never embeds a token');
    assert(initial !== claudeUsageCacheKey([second, first]), 'queue order changes the key');
    assert(initial !== claudeUsageCacheKey([{ ...first, tokens: { refreshToken: 'synthetic-new-login' } }, second]), 'a renewed login changes the key');
    assertEqual(initial, claudeUsageCacheKey([{ ...first, tokens: { ...first.tokens, accessToken: 'synthetic-refreshed-access' } }, second]), 'an access refresh within the login lineage does not change its identity');
  });

  h.test('QwenWork quota read rereads the official store after a dead copied session and retries once', async () => {
    let reads = 0, recovers = 0;
    const quota: Json = { signedIn: true, account: 'fixture', quota: { userType: 'enterprise', userQuota: { total: 100, used: 25, remaining: 75, unit: 'credits' } } };
    const usage = service({ authMode: () => 'qwenwork', qwenworkRecover: async () => { recovers++; return true; },
      request: async method => {
        assertEqual(method, 'qwenwork/usage', 'the quota read targets the QwenWork facade method');
        reads++;
        if (reads === 1) throw new Error('qwenwork_refresh_failed');
        return quota;
      } });
    try {
      const row = provider(await usage.query());
      assertEqual(row.state, 'ok', 'the adopted session answers the retry');
      assertEqual(reads, 2, 'one refused read plus one retry');
      assertEqual(recovers, 1, 'the reread runs once');
      assertEqual(object(row.credits).remaining, 75, 'the retry quota is projected');
    } finally { await usage.close(); }
  });

  h.test('QwenWork quota read keeps the refresh failure when the reread finds nothing', async () => {
    let reads = 0, recovers = 0;
    const usage = service({ authMode: () => 'qwenwork', qwenworkRecover: async () => { recovers++; return false; },
      request: async () => { reads++; throw new Error('qwenwork_refresh_failed'); } });
    try {
      const row = provider(await usage.query());
      assertEqual(row.state, 'error', 'an unrecovered dead session surfaces as an error');
      assertEqual(row.error, 'qwenwork_refresh_failed', 'the stable code reaches the quota panel');
      assertEqual(reads, 1, 'no retry behind a failed reread');
      assertEqual(recovers, 1, 'the reread was attempted');
    } finally { await usage.close(); }
  });

  h.test('QwenWork quota read leaves unrelated failures to the caller without a reread', async () => {
    let recovers = 0;
    const usage = service({ authMode: () => 'qwenwork', qwenworkRecover: async () => { recovers++; return true; },
      request: async () => { throw new Error('Usage request failed (HTTP 500)'); } });
    try {
      const row = provider(await usage.query());
      assertEqual(row.state, 'error', 'a transport failure still surfaces as an error');
      assertEqual(row.error, 'Usage request failed (HTTP 500)', 'the transport failure keeps its wording');
      assertEqual(recovers, 0, 'a non-auth failure does not touch the official store');
    } finally { await usage.close(); }
  });

  h.test('qoderUsage keeps remaining-only balances without fabricating a zero cap or 100% remaining', () => {
    const personal = qoderUsage({
      signedIn: true,
      account: 'personal-user',
      quota: { userType: 'personal', userQuota: { remaining: 2065.9378, unit: 'credits' } },
    });
    assertDeepEqual(personal, {
      state: 'ok',
      account: 'personal-user',
      plan: 'personal',
      credits: { remaining: 2065.9378, unit: 'credits' },
    }, 'remaining-only balance omits total, used, and usedPercent');

    const zeroTotalWithBalance = qoderUsage({
      signedIn: true,
      account: 'legacy-zero-total',
      quota: { userType: 'personal', userQuota: { total: 0, used: 0, remaining: 120.5, unit: 'credits' } },
    });
    assertDeepEqual(zeroTotalWithBalance.credits, { remaining: 120.5, unit: 'credits' }, 'zero total with a balance projects remaining-only instead of 0/0');

    const zeroAll = qoderUsage({
      signedIn: true,
      account: 'zero-user',
      quota: { userType: 'personal', userQuota: { total: 0, used: 0, remaining: 0, unit: 'credits' } },
    });
    assertDeepEqual(zeroAll.credits, { remaining: 0, unit: 'credits' }, 'zero cap and zero remaining does not claim 100% remaining');

    const empty = qoderUsage({
      signedIn: true,
      account: 'empty-user',
      quota: { userType: 'enterprise' },
    });
    assertEqual(empty.credits, undefined, 'absent credit pools remain omitted');
  });

  h.test('Antigravity usage coalesces concurrent reads, bypasses ok cache on force refresh, and keeps rate-limit cooldowns', async () => {
    let now = 2_000, calls = 0;
    const seenParams: Json[] = [];
    const started = deferred<void>(), reply = deferred<Json>();
    const antigravityOk = (usedPercent: number): Json => ({
      signedIn: true,
      plan: 'Google AI Ultra',
      windows: [{ id: 'five-hour', groupLabel: 'Gemini Models', source: 'summary', windowKind: 'duration', windowToken: '5h', usedPercent }],
      accounts: [{
        id: 'ag-1', label: 'ag-1@example.test', isCurrent: true, state: 'ok', plan: 'Google AI Ultra',
        windows: [{ id: 'five-hour', groupLabel: 'Gemini Models', source: 'summary', windowKind: 'duration', windowToken: '5h', usedPercent }],
      }],
    });
    const usage = service({
      authMode: () => 'antigravity',
      now: () => now,
      antigravityCacheKey: () => 'ag-queue-1',
      request: async (method, params) => {
        assertEqual(method, 'antigravity/usage', 'queries target antigravity/usage');
        calls++;
        seenParams.push(params);
        if (calls === 1) { started.resolve(); return reply.promise; }
        if (calls === 2) return antigravityOk(35);
        if (calls === 3) {
          return {
            signedIn: true,
            accounts: [
              { id: 'ag-1', label: 'ag-1@example.test', isCurrent: true, state: 'error', error: 'antigravity_rate_limited' },
              { id: 'ag-2', label: 'ag-2@example.test', isCurrent: false, state: 'ok', windows: [{ id: 'five-hour', groupLabel: 'Gemini Models', source: 'summary', windowKind: 'duration', windowToken: '5h', usedPercent: 10 }] },
            ],
          };
        }
        return antigravityOk(12);
      },
    });
    try {
      const first = usage.query('chat-a');
      await started.promise;
      const second = usage.query('chat-b');
      reply.resolve(antigravityOk(20));
      const [a, b] = await Promise.all([first, second]);
      assertEqual(calls, 1, 'concurrent Antigravity reads share a single facade call');
      assertDeepEqual(seenParams[0], {}, 'default read omits force flag');
      assertDeepEqual(a, b, 'coalesced Antigravity replies match');

      now += 15_000;
      await usage.query('chat-c');
      assertEqual(calls, 1, 'fresh Antigravity cache serves subsequent opens');

      const forced = await usage.query('chat-c', { force: true });
      assertEqual(calls, 2, 'manual force refresh bypasses normal cache');
      assertDeepEqual(seenParams[1], { force: true }, 'force flag reaches antigravity/usage');
      assertEqual(object((object((provider(forced).accounts as Json[])[0]).windows as Json[])[0]).usedPercent, 35, 'forced read updates cached percentage');

      now += 30_000;
      const limited = await usage.query('chat-c');
      assertEqual(calls, 3, 'expired cache triggers fresh read');
      assertEqual(object((provider(limited).accounts as Json[])[0]).error, 'antigravity_rate_limited', 'rate-limited head account is surfaced');

      now += 59_999;
      await usage.query('chat-c', { force: true });
      assertEqual(calls, 3, 'even forced refresh honors sixty-second rate-limit cooldown');

      now += 1;
      const recovered = await usage.query('chat-c');
      assertEqual(calls, 4, 'cooldown expires after sixty seconds');
      assertEqual(provider(recovered).state, 'ok', 'later read recovers');
    } finally { await usage.close(); }
  });

  h.test('the Antigravity cache key tracks queue order and generation without embedding tokens', () => {
    const accOne = { id: 'ag-one', generation: 'gen-1', accessToken: 'secret-access-1', refreshToken: 'secret-refresh-1' };
    const accTwo = { id: 'ag-two', generation: 'gen-2', accessToken: 'secret-access-2', refreshToken: 'secret-refresh-2' };
    const base = antigravityUsageCacheKey({ accounts: [accOne, accTwo] });
    assertEqual(base.length, 64, 'digest has sha256 hex length');
    assert(!base.includes('secret'), 'digest never embeds raw tokens');
    assert(base !== antigravityUsageCacheKey({ accounts: [accTwo, accOne] }), 'queue rotation changes digest');
    assert(base !== antigravityUsageCacheKey({ accounts: [{ ...accOne, generation: 'gen-3' }, accTwo] }), 're-authentication changes digest');
    assertEqual(base, antigravityUsageCacheKey({ accounts: [{ ...accOne, accessToken: 'rotated-access-token' }, accTwo] }), 'token refresh within generation keeps digest stable');
    assertEqual(antigravityUsageCacheKey({}), 'signed-out', 'empty store maps to signed-out sentinel');
  });

  h.test('Cursor usage honors explicit plan display enablement and never fabricates full allowance from zero-limit payloads', async () => {
    const vectors = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/usage-source-vectors.json'), 'utf8')) as {
      cursorUsage: Array<{ name: string; answer: Json; expected: Json }>;
    };
    assert(vectors.cursorUsage.length >= 4, 'cursor usage contract vectors are loaded');
    for (const entry of vectors.cursorUsage) {
      assertDeepEqual(cursorUsage(entry.answer), entry.expected, entry.name);
    }
    const zeroPlan = vectors.cursorUsage[1]!.answer;
    const usage = service({
      authMode: () => 'cursor',
      request: async method => {
        assertEqual(method, 'cursor/usage', 'queries target cursor/usage');
        return zeroPlan;
      },
    });
    try {
      assertDeepEqual(provider(await usage.query()), { state: 'ok', quotaAvailable: false }, 'omitted enabled on zero-dollar period stays unavailable');
    } finally {
      await usage.close();
    }
  });

  h.test('Codex usage projects contract vectors and fetches usage-based monthly spend allowances', async () => {
    const vectors = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/usage-source-vectors.json'), 'utf8')) as {
      codexUsage: Array<{ name: string; payload: JsonObject; expectedWindows: Json[] }>;
    };
    assert(vectors.codexUsage.length >= 4, 'codex usage contract vectors are loaded');
    for (const entry of vectors.codexUsage) {
      assertDeepEqual(codexWindows(entry.payload), entry.expectedWindows, entry.name);
    }

    const seenUrls: string[] = [];
    const seenAccountHeaders: string[] = [];
    const usage = service({
      authMode: () => 'codex',
      codexURL: 'https://chatgpt.com/backend-api/wham/usage',
      codexAccessToken: async () => ({ accessToken: 'tok-ws', accountId: 'ws-team-42' }),
      fetch: async (url, init) => {
        seenUrls.push(url);
        const headers = new Headers(init.headers);
        seenAccountHeaders.push(headers.get('ChatGPT-Account-Id') ?? '');
        if (url.endsWith('/wham/usage')) {
          return new Response(JSON.stringify({
            email: 'member@team.example',
            plan_type: 'self_serve_business_usage_based',
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1765018000 },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.includes('/accounts/ws-team-42/spend-controls/current-user/monthly-usage')) {
          return new Response(JSON.stringify({
            balance_unit: 'credit',
            current_month_usage: 280,
            reset_at: 1766000000,
            effective_monthly_limit: {
              limit_mode: 'capped',
              limit_amount: { unit: 'credit', amount: 1000 },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
      },
    });
    try {
      const result = provider(await usage.query());
      assertDeepEqual(seenAccountHeaders, ['ws-team-42', 'ws-team-42'], 'both usage requests carry the workspace ChatGPT-Account-Id header');
      assertEqual(seenUrls.length, 2, 'usage-based plans query monthly spend when spend_control is absent');
      assertDeepEqual(result, {
        state: 'ok',
        account: 'member@team.example',
        plan: 'self_serve_business_usage_based',
        windows: [{ id: 'month_total', usedPercent: 28, resetsAt: 1766000000000 }],
      }, 'monthly spend allowance replaces the idle placeholder window');
    } finally {
      await usage.close();
    }
  });

  h.test('Codex credentials preserve workspace account IDs across refreshes and follow local workspace switches', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'klaus-codex-auth-'));
    const configRoot = join(temp, 'config');
    const homeDir = join(temp, 'home');
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    let authChangedCount = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = testJwt({
      sub: 'user-123',
      email: 'dev@team.example',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-personal', chatgpt_user_id: 'user-123' },
    });
    const personalAccess = testJwt({
      sub: 'user-123',
      iat: nowSec - 600,
      exp: nowSec + 3600,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-personal', chatgpt_user_id: 'user-123' },
    });
    writeFileSync(join(homeDir, '.codex', 'auth.json'), JSON.stringify({
      tokens: {
        access_token: personalAccess,
        refresh_token: 'rt-1',
        id_token: idToken,
        account_id: 'acct-personal',
      },
    }));

    let refreshedAccess = '';
    const auth = new SubscriptionAuthService({
      configRoot,
      homeDir,
      codexAuthUrl: 'https://auth.example.test',
      request: async () => ({}),
      openExternal: async () => {},
      onAuthChanged: () => { authChangedCount++; },
      fetch: async url => {
        assert(url.endsWith('/oauth/token'), 'refresh targets oauth/token');
        return new Response(JSON.stringify({
          access_token: refreshedAccess,
          refresh_token: 'rt-2',
          // OAuth refresh keeps the personal account on id_token even when a workspace was active.
          id_token: idToken,
          expires_in: 7200,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      const imported = object(await auth.codexImportLocal());
      assertEqual(imported.ok, true, 'initial local import succeeds');
      assertEqual(imported.accountId, 'acct-personal', 'initial import starts on personal account');
      assertEqual(authChangedCount, 1, 'import notifies auth listeners');

      // User switches to a Team workspace in ~/.codex/auth.json while personalAccess is still unexpired.
      const workspaceAccess = testJwt({
        sub: 'user-123',
        iat: nowSec - 60,
        exp: nowSec + 7200,
        'https://api.openai.com/auth': { chatgpt_account_id: 'ws-team', chatgpt_user_id: 'user-123' },
      });
      writeFileSync(join(homeDir, '.codex', 'auth.json'), JSON.stringify({
        tokens: {
          access_token: workspaceAccess,
          refresh_token: 'rt-1',
          id_token: idToken,
          account_id: 'ws-team',
        },
      }));

      const synced = await auth.codexAccessToken();
      assertDeepEqual(synced, { accessToken: workspaceAccess, accountId: 'ws-team' }, 'workspace switch in ~/.codex/auth.json is adopted immediately');
      assertEqual(authChangedCount, 2, 'workspace sync notifies auth listeners');

      // Expire both stored and local access tokens so OAuth refresh runs, and verify ws-team is preserved.
      const expiredWorkspaceAccess = testJwt({
        sub: 'user-123',
        iat: nowSec - 8000,
        exp: nowSec - 120,
        'https://api.openai.com/auth': { chatgpt_account_id: 'ws-team', chatgpt_user_id: 'user-123' },
      });
      writeFileSync(join(homeDir, '.codex', 'auth.json'), JSON.stringify({
        tokens: {
          access_token: expiredWorkspaceAccess,
          refresh_token: 'rt-1',
          id_token: idToken,
          account_id: 'ws-team',
        },
      }));
      const storePath = join(configRoot, 'openai-subscription-oauth.json');
      const storedBeforeRefresh = JSON.parse(readFileSync(storePath, 'utf8')) as { accounts: Record<string, JsonObject>; defaultAccountId: string };
      storedBeforeRefresh.accounts['ws-team']!.accessToken = expiredWorkspaceAccess;
      storedBeforeRefresh.accounts['ws-team']!.accessTokenExpiresAt = (nowSec - 120) * 1000;
      writeFileSync(storePath, JSON.stringify(storedBeforeRefresh));

      refreshedAccess = testJwt({
        sub: 'user-123',
        iat: nowSec,
        exp: nowSec + 7200,
      });
      const afterRefresh = await auth.codexAccessToken();
      assertDeepEqual(afterRefresh, { accessToken: refreshedAccess, accountId: 'ws-team' }, 'token refresh preserves active workspace accountId instead of reverting to id_token personal account');

      // Also verify legacy stored entries without `source` follow newer workspace tokens of the same user.
      writeFileSync(storePath, JSON.stringify({
        defaultAccountId: 'acct-personal',
        accounts: {
          'acct-personal': {
            accountId: 'acct-personal',
            email: 'dev@team.example',
            refreshToken: 'rt-legacy',
            accessToken: personalAccess,
            idToken,
            accessTokenExpiresAt: (nowSec + 3600) * 1000,
          },
        },
      }));
      writeFileSync(join(homeDir, '.codex', 'auth.json'), JSON.stringify({
        tokens: {
          access_token: workspaceAccess,
          refresh_token: 'rt-legacy',
          id_token: idToken,
          account_id: 'ws-team',
        },
      }));
      const legacySynced = await auth.codexAccessToken();
      assertDeepEqual(legacySynced, { accessToken: workspaceAccess, accountId: 'ws-team' }, 'legacy entry without source follows newer workspace token for the same user');
    } finally {
      await auth.close();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  h.test('remote desktop execution exposes usage:subscriptions as a headless read without opening renewal browser tabs', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'klaus-remote-usage-'));
    const openedRenewals: string[] = [];
    const seenSessions: Array<string | undefined> = [];
    const seenForce: boolean[] = [];
    let currentMode = 'antigravity';
    const usage = service({
      authMode: sid => {
        seenSessions.push(sid);
        return currentMode;
      },
      onRenewal: url => { openedRenewals.push(url); },
      request: async (method, params) => {
        if (method === 'antigravity/usage') {
          seenForce.push(object(params).force === true);
          return {
            signedIn: true,
            accounts: [{ id: 'ag-win', label: 'win@example.test', isCurrent: true, state: 'ok', windows: [{ id: 'five-hour', groupLabel: 'Gemini Models', source: 'summary', windowKind: 'duration', windowToken: '5h', usedPercent: 24 }] }],
          };
        }
        if (method === 'bailian/usage') {
          return { state: 'expired', renewalUrl: 'https://bailian.console.example/renew' };
        }
        return {};
      },
    });
    const registry = new ChannelRegistry();
    registerUsageHandlers(registry, usage);
    const workspaces = new WorkspaceStore({
      configRoot: temp,
      onSessionWorkdirChanged: () => {},
      push: () => {},
      pickDirectory: async () => null,
    });
    const host = new RemoteExecutionHost({
      configRoot: temp,
      workspaces,
      headlessRegistry: registry,
      requestEngine: async () => ({}),
      push: () => {},
      sideQuestion: async () => ({ response: '' }),
    });
    try {
      const controller = new AbortController();
      const remoteResult = await host.invoke('usage:subscriptions', [{ sessionId: 'sess-win-1', force: true }], {
        owner: { engine: {}, generation: 1 },
        signal: controller.signal,
        desktopClientId: 'mac-client-1',
      });
      assertEqual(object(remoteResult).ok, true, 'remote usage:subscriptions returns ok envelope');
      assertEqual(snapshot(remoteResult).mode, 'antigravity', 'remote usage snapshot carries active mode');
      assertDeepEqual(seenSessions, ['sess-win-1'], 'unwrapped sessionId reaches remote UsageService');
      assertDeepEqual(seenForce, [true], 'force refresh flag reaches remote UsageService');

      currentMode = 'bailian';
      await host.invoke('usage:subscriptions', [{ sessionId: 'sess-win-1' }], {
        owner: { engine: {}, generation: 1 },
        signal: controller.signal,
        desktopClientId: 'mac-client-1',
      });
      assertDeepEqual(openedRenewals, [], 'remote headless usage query must not open browser tabs on the remote host');

      const localHandler = registry.lookup('usage:subscriptions')!;
      await localHandler({ role: 'main', senderId: 1, channel: 'usage:subscriptions', args: [{ sessionId: 'sess-local-1' }] });
      assertDeepEqual(openedRenewals, ['https://bailian.console.example/renew'], 'local main-window usage query still triggers console renewal');
    } finally {
      await host.close();
      await usage.close();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  h.test('account usage source and all-sources probes are strictly read-only without renewing, recovering, or changing active source', async () => {
    let upstreamCalls = 0, codexFetchCalls = 0, qwenRecoverCalls = 0;
    const openedRenewals: string[] = [];
    const activeMode = 'antigravity';
    const queriedStatuses: string[] = [];
    const usage = service({
      authMode: () => activeMode,
      codexAccessToken: async () => ({ accessToken: 'token', accountId: 'codex-account' }),
      onRenewal: url => openedRenewals.push(url),
      qwenworkRecover: async () => { qwenRecoverCalls++; return true; },
      fetch: async () => {
        codexFetchCalls++;
        return new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: 46 } } }), { status: 200 });
      },
      sourceStatus: async (source): Promise<Json> => {
        queriedStatuses.push(source);
        if (source === 'bailian') return { signedIn: true };
        if (source === 'qwenwork') return { loggedIn: true };
        if (source === 'kimi') return { loggedIn: true };
        if (source === 'trae') return { loggedIn: false, needsLogin: true, error: 'session_expired' };
        return { loggedIn: ['subscription', 'codex', 'antigravity'].includes(source), account: `${source}-account` };
      },
      request: async method => {
        upstreamCalls++;
        if (method === 'antigravity/usage') return allowance('ag-account', 13);
        if (method === 'claude/usage') return allowance('claude-account', 35);
        if (method === 'bailian/usage') return { signedIn: true, subscriptionState: 'active', renewalUrl: 'https://bailian.console.example/renew' };
        if (method === 'qwenwork/usage') throw new Error('qwenwork_login_expired');
        if (method === 'kimi/usage') return { signedIn: false };
        return {};
      },
    });
    try {
      // 1. Default call keeps the exact backward-compatible snapshot shape.
      const defaultResult = object(await usage.query('active-chat'));
      assertEqual(snapshot(defaultResult).mode, 'antigravity', 'default query returns active source snapshot');
      assertEqual(defaultResult.sources, undefined, 'default query omits cross-source map for backward compatibility');

      // 2. Explicit single-source probe is strictly read-only even when allowRenewal is omitted (e.g. main-role control caller).
      const singleBailian = object(await usage.query('active-chat', { source: 'bailian' }));
      assertEqual(snapshot(singleBailian).mode, 'bailian', 'single-source probe inspects requested source');
      assertDeepEqual(openedRenewals, [], 'single-source probe never opens interactive renewal tabs');

      const singleQwen = object(await usage.query('active-chat', { source: 'qwenwork' }));
      assertEqual(object(snapshot(singleQwen).provider).state, 'error', 'single-source probe surfaces error without mutating credentials');
      assertEqual(qwenRecoverCalls, 0, 'single-source probe never triggers qwenworkRecover mutation');

      // 3. Invalid source rejects asynchronously rather than throwing synchronously.
      let syncThrew = false;
      let rejected = false;
      try {
        const promise = usage.query('active-chat', { source: 'no-such-source' });
        await promise.catch(() => { rejected = true; });
      } catch {
        syncThrew = true;
      }
      assertEqual(syncThrew, false, 'unknown source does not throw synchronously');
      assertEqual(rejected, true, 'unknown source rejects the returned promise');

      // 4. source:"all" aggregates signed-in sources read-only, recognizes signedIn:true, and reconciles signed_out upstream.
      const result = object(await usage.query('active-chat', { source: 'all' }));
      const sources = object(result.sources);
      assertEqual(result.activeMode, 'antigravity', 'active mode remains the caller session source');
      assertEqual(snapshot(result).mode, 'antigravity', 'backward-compatible active snapshot remains present');
      assertEqual(object(object(sources.antigravity).provider).state, 'ok', 'Antigravity account allowance is included');
      assertEqual(object(object(sources.subscription).provider).state, 'ok', 'Claude account allowance is included');
      assertEqual(object(object(sources.codex).provider).state, 'ok', 'Codex account allowance is included');
      assertEqual(object(sources.bailian).loggedIn, true, 'signedIn:true source status is recognized as logged in');
      assertEqual(object(object(sources.bailian).provider).state, 'ok', 'signed-in Bailian allowance snapshot is retained');
      assertEqual(object(sources.trae).loggedIn, false, 'needsLogin source is reported as loggedIn:false');
      assertEqual(object(sources.trae).needsLogin, true, 'needsLogin flag is preserved for expired source login');
      assertEqual(object(object(sources.trae).provider).state, 'needs_login', 'needsLogin provider state is preserved');
      assertEqual(object(sources.kimi).loggedIn, false, 'upstream signed_out reconciles loggedIn to false');
      assertEqual(object(object(sources.kimi).provider).state, 'signed_out', 'upstream signed_out state is preserved');
      assertEqual(object(sources.cursor).loggedIn, false, 'signed-out sources are returned explicitly');
      assertEqual(object(object(sources.cursor).provider).state, 'signed_out', 'signed-out source state is clear');
      assert(queriedStatuses.includes('cursor'), 'source login status is checked across sources');
      assert(upstreamCalls + codexFetchCalls >= 3, 'live usage is requested for signed-in sources');
      assertDeepEqual(openedRenewals, [], 'all-sources probe never opens interactive renewal tabs');
      assertEqual(qwenRecoverCalls, 0, 'all-sources probe never runs credential recovery mutations');
      assertEqual(activeMode, 'antigravity', 'cross-source lookup does not mutate active auth mode');
    } finally {
      await usage.close();
    }
  });

  h.test('UsageService notifies onUsageRefreshed on live ok reads without firing on signed_out, errors, or cache hits', async () => {
    const refreshed: Array<{ mode: string; force: boolean }> = [];
    let codexStatus = 200;
    let signedIn = true;
    const usage = service({
      authMode: () => 'codex',
      codexAccessToken: async () => (signedIn ? { accessToken: 'tok', accountId: 'acct-1' } : undefined),
      fetch: async () => new Response(
        codexStatus === 200
          ? JSON.stringify({ rate_limit: { primary_window: { used_percent: 12 } } })
          : '{}',
        { status: codexStatus },
      ),
      request: async method => {
        if (method === 'antigravity/usage') {
          return {
            signedIn: true,
            accounts: [{ id: 'ag-1', label: 'ag@example.test', isCurrent: true, state: 'ok', windows: [{ id: 'five-hour', usedPercent: 10 }] }],
          };
        }
        return {};
      },
      onUsageRefreshed: (mode, options) => {
        refreshed.push({ mode, force: options.force });
        if (mode === 'codex' && options.force) throw new Error('background listener error must be swallowed');
      },
    });
    try {
      const okForced = provider(await usage.query(undefined, { force: true }));
      assertEqual(okForced.state, 'ok', 'throwing onUsageRefreshed never breaks quota result');
      assertDeepEqual(refreshed, [{ mode: 'codex', force: true }], 'forced ok read notifies listener with force:true');

      codexStatus = 500;
      const errored = provider(await usage.query(undefined, { force: true }));
      assertEqual(errored.state, 'error', 'upstream 500 yields error state');
      assertEqual(refreshed.length, 1, 'error quota read does not trigger catalog refresh');

      signedIn = false;
      const signedOut = provider(await usage.query(undefined, { force: true }));
      assertEqual(signedOut.state, 'signed_out', 'signed out yields signed_out state');
      assertEqual(refreshed.length, 1, 'signed_out quota read does not trigger catalog refresh');

      const agFirst = provider(await usage.query(undefined, { source: 'antigravity' }));
      assertEqual(agFirst.state, 'ok', 'initial Antigravity usage read succeeds');
      const agCached = provider(await usage.query(undefined, { source: 'antigravity' }));
      assertEqual(agCached.state, 'ok', 'second Antigravity usage read hits cache');
      const agForced = provider(await usage.query(undefined, { source: 'antigravity', force: true }));
      assertEqual(agForced.state, 'ok', 'forced Antigravity usage read bypasses cache');
      assertDeepEqual(
        refreshed.slice(1),
        [{ mode: 'antigravity', force: false }, { mode: 'antigravity', force: true }],
        'cache hit does not re-notify while live and forced reads notify with accurate force flag',
      );
    } finally {
      await usage.close();
    }
  });

  h.test('Codex auth lifecycle tags source:"codex", notifies on plan change during refresh, and cleans catalog cache on logout', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'klaus-codex-logout-'));
    const configRoot = join(temp, 'config');
    const homeDir = join(temp, 'home');
    mkdirSync(configRoot, { recursive: true });
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    const events: Array<{ signedOut?: boolean; source?: string } | undefined> = [];
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = testJwt({
      sub: 'user-plan',
      email: 'plan@example.test',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-same', chatgpt_user_id: 'user-plan', chatgpt_plan_type: 'free' },
    });
    const expiredFreeAccess = testJwt({
      sub: 'user-plan',
      iat: nowSec - 7200,
      exp: nowSec - 60,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-same', chatgpt_user_id: 'user-plan', chatgpt_plan_type: 'free' },
    });
    const upgradedProliteAccess = testJwt({
      sub: 'user-plan',
      iat: nowSec,
      exp: nowSec + 7200,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-same', chatgpt_user_id: 'user-plan', chatgpt_plan_type: 'prolite' },
    });
    writeFileSync(join(homeDir, '.codex', 'auth.json'), JSON.stringify({
      tokens: {
        access_token: expiredFreeAccess,
        refresh_token: 'rt-plan-1',
        id_token: idToken,
        account_id: 'acct-same',
      },
    }));
    const catalogCachePath = join(configRoot, 'codex-model-catalog.json');
    writeFileSync(catalogCachePath, JSON.stringify({ schemaVersion: 5, accountId: 'acct-same', clientVersion: '0.177.4', models: [] }));

    const auth = new SubscriptionAuthService({
      configRoot,
      homeDir,
      codexAuthUrl: 'https://auth.example.test',
      request: async () => ({}),
      openExternal: async () => {},
      onAuthChanged: change => { events.push(change); },
      fetch: async () => new Response(JSON.stringify({
        access_token: upgradedProliteAccess,
        refresh_token: 'rt-plan-2',
        id_token: idToken,
        expires_in: 7200,
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    try {
      const imported = object(await auth.codexImportLocal());
      assertEqual(imported.ok, true, 'import succeeds');
      assertDeepEqual(events, [{ source: 'codex' }], 'import notifies with source:"codex"');

      const refreshed = await auth.codexAccessToken();
      assertEqual(refreshed?.accountId, 'acct-same', 'refresh keeps same accountId');
      assertDeepEqual(
        events,
        [{ source: 'codex' }, { source: 'codex' }],
        'plan upgrade on OAuth refresh notifies auth listeners even when accountId stays identical',
      );

      assertEqual(existsSync(catalogCachePath), true, 'disk catalog cache exists prior to logout');
      const loggedOut = object(await auth.codexLogout());
      assertEqual(loggedOut.ok, true, 'logout succeeds');
      assertEqual(existsSync(catalogCachePath), false, 'logout removes stale codex-model-catalog.json');
      assertDeepEqual(
        events[events.length - 1],
        { signedOut: true, source: 'codex' },
        'logout notifies with signedOut:true and source:"codex"',
      );
    } finally {
      await auth.close();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  h.test('UsageService preserves proxy guard, DPAPI/credential, HTTP status, transport category, and timeout failures', async () => {
    const econnresetCause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const fetchReset = new TypeError('fetch failed');
    (fetchReset as { cause?: unknown }).cause = econnresetCause;
    const cases: Array<{ thrown: unknown; expected: string }> = [
      { thrown: new Error('proxy_guard_blocked'), expected: 'proxy_guard_blocked' },
      { thrown: new Error('app-server rpc error -32603: Proxy protection blocked the request because the configured proxy is disconnected'), expected: 'proxy_guard_blocked' },
      { thrown: new Error('app-server rpc error -32603: C:\\Users\\test\\.klaus\\.credentials.enc is a DPAPI-encrypted credential this engine cannot read'), expected: 'windows_dpapi_credentials_not_migrated' },
      { thrown: new Error('app-server rpc error -32603: claude-subscription-oauth.json does not hold a credential object'), expected: 'credential_record_unreadable' },
      { thrown: new Error('windows_credentials_key_conflict'), expected: 'windows_credentials_key_conflict' },
      { thrown: new Error('windows_credential_encryption_unavailable'), expected: 'windows_credential_encryption_unavailable' },
      { thrown: new Error('app-server rpc error -32603: Usage request failed (HTTP 403)'), expected: 'Usage request failed (HTTP 403)' },
      { thrown: new Error('app-server rpc error -32603: Usage request failed (HTTP 503)'), expected: 'Usage request failed (HTTP 503)' },
      { thrown: new Error('Usage request failed (connection reset)'), expected: 'Usage request failed (connection reset)' },
      { thrown: new Error('Usage request failed (connection refused)'), expected: 'Usage request failed (connection refused)' },
      { thrown: new Error('Usage request failed (DNS error)'), expected: 'Usage request failed (DNS error)' },
      { thrown: new Error('Usage request failed (TLS error)'), expected: 'Usage request failed (TLS error)' },
      { thrown: fetchReset, expected: 'Usage request failed (connection reset)' },
      { thrown: new Error('Usage request failed (timeout)'), expected: 'Usage request timed out; check your network or proxy' },
      { thrown: new Error('generic network failure'), expected: 'Usage request failed; check your network connection and retry' },
    ];
    for (const item of cases) {
      const usage = service({ request: async () => { throw item.thrown; } });
      try {
        const result = await usage.query('chat-err', { force: true });
        assertEqual(provider(result).state, 'error', `state is error for ${item.expected}`);
        assertEqual(provider(result).error, item.expected, `preserves error "${item.expected}"`);
      } finally {
        usage.close();
      }
    }

    // Per-account Claude usage errors from the engine must preserve transport and HTTP categories verbatim.
    for (const accountError of [
      'Usage request failed (HTTP 403)',
      'Usage request failed (HTTP 503)',
      'Usage request failed (connection reset)',
      'Usage request failed (connection refused)',
      'Usage request failed (timeout)',
    ]) {
      const usage = service({
        request: async () => ({
          signedIn: true,
          accounts: [{ id: 'a', label: 'a', state: 'error', error: accountError }],
        }),
      });
      try {
        const result = await usage.query('chat-acct-err', { force: true });
        const expected = accountError === 'Usage request failed (timeout)'
          ? 'Usage request timed out; check your network or proxy'
          : accountError;
        assertEqual(provider(result).error, expected, `per-account preserves "${expected}"`);
      } finally {
        usage.close();
      }
    }
  });
}
