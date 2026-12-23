import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { ChannelSettingsStore } from '../main/services/channels/settings-store';
import { McpBuiltinService } from '../main/services/mcp/builtins';
import { dingTalkCatalog as entry, dingTalkServer as id } from '../main/services/mcp/dingtalk';
import { serverConfig } from '../main/services/mcp/entries';
import { mcpToolRequiresApproval } from '../main/services/mcp/runtime';
import { PermissionRulesService } from '../main/services/permission-rules';
import { object, type JsonObject } from '../main/services/service-types';
import { requiresConfirmation } from '../shared/connector-confirmation';
import { mcpConfigurationFixture, testSecretCipher } from './mcp-configuration';

const file = 'mcp-servers/dingtalk-mcp.cjs';
const operator = { DINGTALK_OPERATOR: 'unionId:fixture-union' };
const app = { DINGTALK_CLIENT_ID: 'fixture-client', DINGTALK_CLIENT_SECRET: 'fixture-secret' };
const chat = { client_id: 'chat-client', client_secret: 'chat-secret' };
const reads = ['list_calendars', 'list_events', 'get_event', 'list_workspaces', 'list_nodes', 'get_node', 'read_document'];
const writes = ['create_event', 'update_event', 'delete_event'];
const windowArgs = { start: '2027-03-05T11:00:00+08:00', end: '2027-03-05T12:00:00+08:00' };
const toolName = (name: string) => 'mcp__' + id + '__' + name;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'dingtalk-fixture-'));
  const channel = new ChannelSettingsStore(root);
  const rules = { ask: [] as string[], allow: ['mcp__' + id], deny: [] };
  const permissions = new PermissionRulesService({ request: async (method, args) => {
    if (method === 'engine/addPermissionRules') {
      assert.equal(object(args).behavior, 'ask');
      for (const rule of object(args).rules as JsonObject[]) rules.ask.push(String(rule.toolName));
    }
    return rules;
  } });
  const cipher = testSecretCipher();
  let decryptions = 0;
  const config = mcpConfigurationFixture(root, {}, {
    resourcesRoot: root,
    secretCipher: {
      isAvailable: () => cipher.isAvailable(), encrypt: cipher.encrypt,
      decrypt(bytes) { decryptions++; return cipher.decrypt(bytes); },
    },
    onBuiltinInstalled: name => permissions.ensureDefaultConnectorAskRules([name]),
  });
  const market = new McpBuiltinService({ configRoot: root, mcp: config.service, endpoint: () => undefined, seed: [entry], log: () => {} });
  t.after(async () => {
    await market.close();
    await config.service.close();
    await permissions.close();
    await rm(root, { recursive: true, force: true });
  });
  const install = async (env: JsonObject, clearSecrets: string[] = []) => object(await market.install({ id, env, clearSecrets }));
  const runtime = async () => (await config.service.resolvedServerSet('')).servers[0];
  return { ...config, root, channel, install, runtime, market, cipher, rules, permissions, decryptions: () => decryptions };
}

test('blank app fields reuse the current chat account only at launch and stop working on disconnect', async t => {
  const f = await fixture(t);
  assert.equal((await f.install(operator)).ok, false);
  f.channel.saveConfiguration('dingtalk', chat);
  assert.notEqual(f.channel.configuration('dingtalk').client_secret, chat.client_secret);
  assert.equal((await f.install({ ...operator, DINGTALK_CLIENT_ID: '', DINGTALK_CLIENT_SECRET: '' })).ok, true);
  const rows = await f.market.list() as JsonObject[];
  assert.deepEqual(rows[0]?.savedSecretKeys, ['DINGTALK_OPERATOR']);
  assert.equal(f.decryptions(), 0);
  assert.equal(object((await f.runtime())?.env).DINGTALK_CLIENT_SECRET, chat.client_secret);
  f.channel.saveConfiguration('dingtalk', { ...chat, client_secret: 'rotated-secret' });
  assert.equal(object((await f.runtime())?.env).DINGTALK_CLIENT_SECRET, 'rotated-secret');
  f.channel.disable('dingtalk');
  assert.equal(await f.runtime(), undefined);
  const serialized = JSON.stringify([rows, f.values(), f.calls, await readFile(join(f.root, 'mcp-secrets.bin'), 'utf8')]);
  for (const value of [...Object.values(chat), 'rotated-secret', 'fixture-union']) assert(!serialized.includes(value));
});

test('encrypted overrides survive edits without echo, never mix apps and can switch back to chat', async t => {
  const f = await fixture(t);
  f.channel.saveConfiguration('dingtalk', chat);
  assert.equal((await f.install({ ...operator, ...app })).ok, true);
  assert.equal((await f.install({ DINGTALK_CLIENT_SECRET: '', DINGTALK_CLIENT_ID: '', DINGTALK_OPERATOR: '' })).ok, true);
  assert.equal((await f.install({ DINGTALK_CLIENT_ID: 'other-client' })).ok, false);
  assert.equal((await f.install({}, ['DINGTALK_CLIENT_SECRET'])).ok, false);
  const rows = await f.market.list() as JsonObject[];
  assert.deepEqual(rows[0]?.savedSecretKeys, Object.keys({ ...operator, ...app }));
  const disk = await readFile(join(f.root, 'mcp-secrets.bin'), 'utf8');
  const snapshot = JSON.stringify([f.values(), f.calls, disk, rows, await f.service.list(),
    await f.service.resolvedServerSet('', undefined, [], false)]);
  for (const value of [...Object.values(app), 'fixture-union', ...Object.values(chat)]) {
    assert(!snapshot.includes(value));
    assert(!disk.includes(Buffer.from(value).toString('base64')));
  }
  assert.equal(f.decryptions(), 0);
  const launch = object((await f.runtime())?.env);
  assert.equal(f.decryptions(), 3);
  for (const [key, value] of Object.entries({ ...operator, ...app })) assert.equal(launch[key], value);
  assert.equal((await f.install({ DINGTALK_CLIENT_SECRET: 'replaced-value' })).ok, true);
  assert.equal(object((await f.runtime())?.env).DINGTALK_CLIENT_SECRET, 'replaced-value');
  assert.equal((await f.install({}, Object.keys(app))).ok, true);
  assert.equal(object((await f.runtime())?.env).DINGTALK_CLIENT_ID, chat.client_id);
  assert.equal((await f.install({}, ['DINGTALK_OPERATOR'])).ok, true);
  assert.equal(await f.runtime(), undefined);
});

test('reject incomplete credentials, changed destinations, injected options, aliases and plaintext storage', async t => {
  const f = await fixture(t);
  f.channel.saveConfiguration('dingtalk', chat);
  const bad: JsonObject[] = [{}, app, { ...operator, DINGTALK_CLIENT_SECRET: 'single' },
    { DINGTALK_OPERATOR: 'mobile:invalid' }, { ...operator, NODE_OPTIONS: 'other' }, { ...operator, DINGTALK_CLIENT_ID: ' ' }];
  for (const values of bad) assert.equal((await f.install(values)).ok, false);
  for (const invalid of [
    { ...entry, deviceAuth: { provider: 'github' } },
    { ...entry, envKeys: entry.envKeys.map(row => ({ ...row, secret: false })) },
    { ...entry, config: { ...entry.config, args: ['other.cjs'] } },
    { ...entry, config: { ...entry.config, env: { ...entry.config.env, NODE_OPTIONS: 'injected' } } },
  ]) assert.equal(object(await f.service.installBuiltin(id, invalid, operator)).ok, false);
  assert.equal(serverConfig('alias', entry.config), undefined);
  assert.equal(serverConfig(id, { type: 'http', url: 'https://example.com' }), undefined);
  assert.equal(object(await f.service.create({ ...entry.config, name: id, env: app })).ok, false);
  assert.equal(object(await f.service.importJson({ json: JSON.stringify({ [id]: entry.config }) })).ok, false);
  f.cipher.isAvailable = () => false;
  assert.equal((await f.install({ ...app, ...operator })).ok, false);
  assert.deepEqual(f.values(), {});
});

test('workspace declarations cannot store app credentials or inherit the user account', async t => {
  const f = await fixture(t);
  const cwd = join(f.root, 'project');
  await mkdir(cwd);
  f.workspaces.projectsAdd({ path: cwd });
  f.channel.saveConfiguration('dingtalk', chat);
  assert.equal((await f.install(operator)).ok, true);
  for (const scope of ['local', 'project'] as const) {
    const payload = { cwd, name: id, config: { ...entry.config, env: app } };
    assert.equal(object(await f.service.scopeMutate(scope, 'create', payload)).ok, false);
    assert.equal(object(await f.service.scopeMutate(scope, 'import', payload)).ok, false);
  }
  const project = join(cwd, '.klaus');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'mcp.json'), JSON.stringify({ mcpServers: { [id]: { ...entry.config, env: {} } } }));
  const declarations = await f.service.resolvedServerSet(cwd);
  assert.equal(f.decryptions(), 0);
  assert(!JSON.stringify(declarations).includes(chat.client_secret));
  assert(!JSON.stringify(f.values()).includes(app.DINGTALK_CLIENT_SECRET));
});

// Run inside the isolated child before loading the packaged stdio entry.
function gateway() {
  const check = require('node:assert/strict');
  const appKey = process.env.DINGTALK_CLIENT_ID!;
  const appSecret = process.env.DINGTALK_CLIENT_SECRET!;
  const identity = process.env.DINGTALK_OPERATOR!;
  const counters = { logins: 0, mobile: 0, user: 0, reads: 0, writes: 0 };
  let now = 1800000000000;
  Date.now = () => now;
  globalThis.fetch = async (input, init) => {
    check.equal(init?.redirect, 'error');
    const url = new URL(String(input));
    const { origin, pathname } = url;
    const method = init?.method;
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const query = Object.fromEntries(url.searchParams);
    check.equal(process.env.DINGTALK_CLIENT_SECRET, undefined);
    if (pathname === '/v1.0/oauth2/accessToken') {
      check.equal(origin, 'https://api.dingtalk.com');
      check.equal(method, 'POST');
      check.deepEqual(body, { appKey, appSecret });
      check.equal(headers.has('x-acs-dingtalk-access-token'), false);
      return Response.json({ accessToken: 'fixture-token-' + ++counters.logins, expireIn: 7200 });
    }
    const token = 'fixture-token-' + counters.logins;
    if (origin === 'https://oapi.dingtalk.com') {
      check.equal(method, 'POST');
      check.equal(query.access_token, token);
      if (pathname === '/topapi/v2/user/getbymobile') {
        counters.mobile++;
        check.deepEqual(body, { mobile: identity.split(':')[1] });
        return Response.json({ errcode: 0, result: { userid: 'fixture-staff' } });
      }
      check.equal(pathname, '/topapi/v2/user/get');
      counters.user++;
      if (body.userid === 'blocked') return Response.json({ errcode: 60020, errmsg: token });
      if (body.userid === 'restricted') return Response.json({ errcode: 60011, errmsg: appSecret });
      check.deepEqual(body, { userid: 'fixture-staff' });
      return Response.json({ errcode: 0, result: { unionid: 'fixture-union' } });
    }
    check.equal(origin, 'https://api.dingtalk.com');
    check.equal(headers.get('x-acs-dingtalk-access-token'), token);
    check.equal(query.access_token, undefined);
    if (pathname.startsWith('/v1.0/calendar/')) check(pathname.startsWith('/v1.0/calendar/users/fixture-union/calendars'));
    else check.equal(query.operatorId, 'fixture-union');
    if (method === 'GET') counters.reads++;
    else counters.writes++;
    if (pathname.endsWith('/forbidden')) return Response.json({ code: 'Forbidden', message: appSecret }, { status: 403 });
    if (pathname.endsWith('/expired') && counters.logins === 1) return new Response(appSecret, { status: 401 });
    if (pathname.endsWith('/rejected') || body?.summary === 'rejected') return Response.json({ code: 'InvalidAuthentication', message: appSecret }, { status: 401 });
    if (pathname.endsWith('/invalid') && counters.logins === 1) return Response.json({ code: 'accessTokenExpired' }, { status: 400 });
    if (pathname.endsWith('/advance')) now += 7150000;
    if (pathname.endsWith('/corrupt')) return new Response(appSecret);
    if (pathname.endsWith('/queryDentryUuid')) {
      check.equal(query.idOrUrl, 'https://alidocs.dingtalk.com/i/nodes/doc');
      return Response.json({ dentryUuid: 'fixture-doc' });
    }
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ method, pathname, query, body, counters, sensitive: [appSecret, appKey, token, identity],
      sample: pathname.endsWith('/blocks') ? { result: { data: [{ text: '会议纪要' }] } } : undefined });
  };
}

async function launch(t: TestContext, identity = operator.DINGTALK_OPERATOR) {
  const f = await fixture(t);
  const resources = JSON.parse(await readFile('packaging/resources.json', 'utf8'));
  assert(resources.requiredResourceFiles.includes(file));
  assert(resources.sharedRoots.includes('mcp-servers'));
  await mkdir(join(f.root, 'mcp-servers'));
  await copyFile(join('resources', file), join(f.root, file));
  assert.equal((await f.install({ ...app, DINGTALK_OPERATOR: identity })).ok, true);
  const server = (await f.runtime())!;
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args, [join(f.root, file)]);
  const preload = join(f.root, 'gateway.cjs');
  await writeFile(preload, '(' + gateway.toString() + ')();');
  const child = spawn(process.execPath, ['--require', preload, ...server.args as string[]], {
    cwd: f.root, env: { ...server.env as Record<string, string>, HOME: f.root, KLAUS_CONFIG_DIR: f.root, ELECTRON_RUN_AS_NODE: '1' },
  });
  let seq = 0, stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { child.kill(); assert.equal(stderr, ''); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function rpc(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
    const line = (await lines.next()).value;
    assert(line);
    for (const value of [...Object.values(app), 'fixture-token-', 'fixture-union', identity]) assert(!line.includes(value));
    const response = JSON.parse(line);
    assert.equal(response.id, seq);
    return response.result;
  }
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(initialized.serverInfo.name, id);
  const call = (name: string, args = {}) => rpc('tools/call', { name, arguments: args });
  async function ok(name: string, args = {}) {
    const result = await call(name, args);
    assert(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  async function failure(name: string, args = {}) {
    const result = await call(name, args);
    assert.equal(result.isError, true);
    return result.content[0].text;
  }
  return { ...f, rpc, ok, failure };
}

test('only the three event mutations require mandatory confirmation even with an existing automatic grant', { timeout: 15000 }, async t => {
  const { rpc, permissions, rules } = await launch(t);
  const { tools } = await rpc('tools/list');
  assert.deepEqual(tools.map((tool: JsonObject) => tool.name).sort(), [...reads, ...writes].sort());
  assert.deepEqual(rules.ask, writes.map(toolName));
  for (const tool of tools) {
    const write = writes.includes(tool.name);
    const name = toolName(tool.name);
    assert.deepEqual(tool.annotations, { readOnlyHint: !write, destructiveHint: write });
    assert.equal(mcpToolRequiresApproval(rules.ask, name), write);
    assert.equal(requiresConfirmation(name), write);
    if (write) assert.equal((await permissions.remove({ toolName: name, behavior: 'ask' })).ok, false);
  }
});

test('calendar list, UTC event view, details and confirmed mutations use exact routes and bodies', { timeout: 15000 }, async t => {
  const { ok } = await launch(t);
  assert.equal((await ok('list_calendars')).pathname, '/v1.0/calendar/users/[redacted]/calendars');
  const list = await ok('list_events', { ...windowArgs, maxResults: 4, nextToken: 'page' });
  assert.equal(list.pathname, '/v1.0/calendar/users/[redacted]/calendars/primary/eventsview');
  assert.deepEqual(list.query, { maxResults: '4', nextToken: 'page', timeMin: '2027-03-05T03:00Z', timeMax: '2027-03-05T04:00Z' });
  const item = await ok('get_event', { calendarId: 'work', eventId: 'meeting' });
  assert.equal(item.pathname, '/v1.0/calendar/users/[redacted]/calendars/work/events/meeting');
  const created = await ok('create_event', { summary: 'Meeting', location: 'Office', ...windowArgs });
  assert.equal(created.method, 'POST');
  assert.equal(created.pathname, '/v1.0/calendar/users/[redacted]/calendars/primary/events');
  assert.deepEqual(created.body, { summary: 'Meeting', location: { displayName: 'Office' },
    start: { dateTime: '2027-03-05T03:00:00Z', timeZone: 'UTC' }, end: { dateTime: '2027-03-05T04:00:00Z', timeZone: 'UTC' } });
  const changed = await ok('update_event', { eventId: 'meeting', description: 'Agenda' });
  assert.equal(changed.method, 'PUT');
  assert.deepEqual(changed.body, { id: 'meeting', description: 'Agenda' });
  assert.deepEqual(await ok('delete_event', { eventId: 'meeting' }), { deleted: true });
  assert.deepEqual((await ok('list_calendars')).counters, { logins: 1, mobile: 0, user: 0, reads: 4, writes: 3 });
});

test('knowledge base browsing and direct or URL-based document access use only GET', { timeout: 15000 }, async t => {
  const { ok } = await launch(t);
  const spaces = await ok('list_workspaces', { nextToken: 'next' });
  assert.equal(spaces.pathname, '/v2.0/wiki/workspaces');
  assert.equal(spaces.query.nextToken, 'next');
  const nodes = await ok('list_nodes', { parentNodeId: 'folder', maxResults: 3 });
  assert.equal(nodes.pathname, '/v2.0/wiki/nodes');
  assert.equal(nodes.query.parentNodeId, 'folder');
  assert.equal((await ok('get_node', { nodeId: 'node' })).pathname, '/v2.0/wiki/nodes/node');
  for (const document of ['fixture-doc', 'https://alidocs.dingtalk.com/i/nodes/doc']) {
    const data = await ok('read_document', { document, startIndex: 0, endIndex: 10 });
    assert.equal(data.pathname, '/v1.0/doc/suites/documents/fixture-doc/blocks');
    assert.equal(data.query.startIndex, '0');
    assert.equal(data.sample.result.data[0].text, '会议纪要');
    assert.equal(data.counters.writes, 0);
  }
});

for (const identity of ['userId:fixture-staff', 'mobile:00000000000']) {
  test('resolve and cache the configured ' + identity.split(':')[0] + ' without repeating directory lookups', { timeout: 15000 }, async t => {
    const { ok } = await launch(t, identity);
    await ok('list_calendars');
    const result = await ok('list_workspaces');
    assert.equal(result.counters.mobile, identity.startsWith('mobile:') ? 1 : 0);
    assert.equal(result.counters.user, 1);
    assert.equal(result.counters.logins, 1);
  });
}

test('refresh a cached token before expiry and retry failed reads only once', { timeout: 15000 }, async t => {
  const { ok, failure } = await launch(t);
  const result = await ok('get_event', { eventId: 'expired' });
  assert.equal(result.counters.logins, 2);
  assert.equal(result.counters.reads, 2);
  await ok('get_event', { eventId: 'advance' });
  assert.equal((await ok('list_calendars')).counters.logins, 3);
  await failure('get_event', { eventId: 'rejected' });
  const next = await ok('list_calendars');
  assert.equal(next.counters.reads, 7);
  assert.equal(next.counters.logins, 5);
});

test('handle token error codes and never replay a rejected create, update or delete', { timeout: 15000 }, async t => {
  const { ok, failure } = await launch(t);
  assert.equal((await ok('get_event', { eventId: 'invalid' })).counters.logins, 2);
  await failure('create_event', { ...windowArgs, summary: 'rejected' });
  await failure('update_event', { eventId: 'rejected', summary: 'Change' });
  await failure('delete_event', { eventId: 'rejected' });
  assert.equal((await ok('list_calendars')).counters.writes, 3);
});

test('reject unexpected commands, invalid dates, path traversal, extra fields and unsafe links before network access', { timeout: 15000 }, async t => {
  const { failure, ok } = await launch(t);
  for (const [name, args] of [
    ['create_document', {}], ['delete_document', {}], ['overwrite_document', {}], ['run', {}],
    ['list_calendars', { operatorId: 'substitute' }], ['list_events', { ...windowArgs, end: windowArgs.start }],
    ['list_events', { ...windowArgs, start: '2027-02-30T08:00:00Z' }], ['list_nodes', { parentNodeId: '..' }],
    ['read_document', { document: 'https://example.com/doc' }], ['get_event', { eventId: 'a/../b' }],
    ['update_event', { eventId: 'a' }], ['delete_event', {}], ['list_workspaces', { maxResults: 500 }],
  ] as const) await failure(name, args);
  assert.deepEqual((await ok('list_calendars')).counters, { logins: 1, mobile: 0, user: 0, reads: 1, writes: 0 });
});

test('missing app permissions identify the action and administrative fix without echoing diagnostics', { timeout: 15000 }, async t => {
  const { failure } = await launch(t);
  assert.match(await failure('get_event', { eventId: 'forbidden' }), /Calendar.Event.Read.*重新发布/);
  assert.match(await failure('delete_event', { eventId: 'forbidden' }), /Calendar.Event.Write/);
  assert.match(await failure('get_node', { nodeId: 'forbidden' }), /Wiki.Node.Read/);
  await failure('get_event', { eventId: 'corrupt' });
  const restricted = await launch(t, 'userId:restricted');
  assert.match(await restricted.failure('list_workspaces'), /qyapi_get_member/);
  const blocked = await launch(t, 'userId:blocked');
  assert.match(await blocked.failure('list_workspaces'), /unionId.*IP/);
});
