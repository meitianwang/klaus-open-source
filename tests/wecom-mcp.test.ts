import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { McpBuiltinService } from '../main/services/mcp/builtins';
import { serverConfig } from '../main/services/mcp/entries';
import { mcpToolRequiresApproval } from '../main/services/mcp/runtime';
import { PermissionRulesService } from '../main/services/permission-rules';
import { object, type JsonObject } from '../main/services/service-types';
import { requiresConfirmation } from '../shared/connector-confirmation';
import { mcpConfigurationFixture, testSecretCipher } from './mcp-configuration';

const id = 'wecom-docs';
const file = 'mcp-servers/wecom-mcp.cjs';
const credentials = { WECOM_BOT_ID: 'fixture-bot-id', WECOM_BOT_SECRET: 'fixture-bot-secret' };
const entry = {
  id, auth: 'apikey', envKeys: Object.keys(credentials).map(key => ({ key, secret: true })),
  config: { type: 'stdio', command: '@klaus/runtime-node', args: ['@klaus/' + file],
    env: Object.fromEntries(Object.keys(credentials).map(key => [key, '$' + '{' + key + '}'])) },
};
const writes = ['create_document', 'append_document', 'overwrite_document', 'create_schedule', 'update_schedule', 'cancel_schedule'];
const reads = ['search_documents', 'read_document', 'list_schedules', 'get_schedule', 'search_schedules'];
const fullName = (name: string) => 'mcp__' + id + '__' + name;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'wecom-fixture-'));
  const rules = { ask: [] as string[], allow: ['mcp__wecom-docs'], deny: [] };
  const permissions = new PermissionRulesService({ request: async (method, args) => {
    if (method === 'engine/addPermissionRules') {
      assert.equal(object(args).behavior, 'ask');
      rules.ask.push(...(object(args).rules as JsonObject[]).map(rule => String(rule.toolName)));
    }
    return rules;
  } });
  const cipher = testSecretCipher();
  let decryptions = 0;
  const config = mcpConfigurationFixture(root, {}, {
    resourcesRoot: root,
    secretCipher: { ...cipher, decrypt(value) { decryptions++; return cipher.decrypt(value); } },
    onBuiltinInstalled: name => permissions.ensureDefaultConnectorAskRules([name]),
  });
  const market = new McpBuiltinService({ configRoot: root, mcp: config.service, endpoint: () => undefined, seed: [entry], log: () => {} });
  t.after(async () => {
    await market.close();
    await config.service.close();
    await permissions.close();
    await rm(root, { recursive: true, force: true });
  });
  return { ...config, root, market, rules, permissions, cipher, decryptions: () => decryptions };
}

test('reject invalid credentials, target substitution, aliases and cleartext downgrade before saving', async t => {
  const f = await fixture(t);
  const invalid: JsonObject[] = [{}, { WECOM_BOT_ID: 'bot' }, { ...credentials, WECOM_BOT_SECRET: ' ' },
    { ...credentials, WECOM_BOT_ID: 'bad\nid' }, { ...credentials, NODE_OPTIONS: 'fixture' }];
  for (const env of invalid) {
    assert.equal(object(await f.market.install({ id, env })).ok, false);
  }
  for (const bad of [
    { ...entry, envKeys: entry.envKeys.map(field => ({ ...field, secret: false })) },
    { ...entry, config: { ...entry.config, args: ['another.cjs'] } },
    { ...entry, config: { ...entry.config, env: { ...entry.config.env, NODE_OPTIONS: 'fixture' } } },
  ]) assert.equal(object(await f.service.installBuiltin(id, bad, credentials)).ok, false);
  assert.equal(serverConfig('alias', entry.config), undefined);
  assert.equal(object(await f.service.create({ name: id, ...entry.config, env: credentials })).ok, false);
  f.cipher.isAvailable = () => false;
  const unavailable = mcpConfigurationFixture(f.root, {}, { secretCipher: f.cipher });
  try {
    assert.equal(object(await unavailable.service.installBuiltin(id, entry, credentials)).ok, false);
    assert.deepEqual(unavailable.values(), {});
  } finally { await unavailable.service.close(); }
  assert.deepEqual(f.values(), {});
  assert.equal(f.changes.length, 0);
});

test('only launch decrypts both credentials, rotation preserves the ID, clearing disables the connector', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.market.install({ id, env: credentials }), { ok: true });
  assert.deepEqual(await f.market.install({ id, env: { WECOM_BOT_ID: '', WECOM_BOT_SECRET: '' } }), { ok: true });
  assert.equal(object(await f.market.install({ id, env: { WECOM_BOT_ID: 'another-bot' } })).ok, false);
  const rows = await f.market.list() as JsonObject[];
  assert.deepEqual(rows[0]?.savedSecretKeys, Object.keys(credentials));
  const encrypted = await readFile(join(f.root, 'mcp-secrets.bin'), 'utf8');
  const output = JSON.stringify([f.values(), f.calls, rows, await f.service.list(), encrypted,
    await f.service.resolvedServerSet('', undefined, [], false)]);
  for (const value of Object.values(credentials)) {
    assert(!output.includes(value));
    assert(!encrypted.includes(Buffer.from(value).toString('base64')));
  }
  assert.equal(f.decryptions(), 0);
  assert.deepEqual(await f.market.install({ id, env: { WECOM_BOT_SECRET: 'replacement-value' } }), { ok: true });
  const runtime = await f.service.resolvedServerSet('');
  assert.equal(f.decryptions(), 2);
  const env = object(runtime.servers[0]?.env);
  assert.equal(env.WECOM_BOT_ID, credentials.WECOM_BOT_ID);
  assert.equal(env.WECOM_BOT_SECRET, 'replacement-value');
  assert.deepEqual(await f.market.install({ id, clearSecrets: ['WECOM_BOT_SECRET'] }), { ok: true });
  assert.deepEqual((await f.service.resolvedServerSet('')).servers, []);
  assert.deepEqual((await f.market.list() as JsonObject[])[0]?.savedSecretKeys, ['WECOM_BOT_ID']);
});

// The preload replaces fetch in the test process only. Production has no endpoint override.
function installGatewayFixture() {
  const verify = require('node:assert/strict');
  const { createHash } = require('node:crypto');
  const bot = process.env.WECOM_BOT_ID!;
  const secret = process.env.WECOM_BOT_SECRET!;
  let logins = 0, expiredReads = 0, expiredWrites = 0;
  const result = (value: unknown, extra = {}) => Response.json({ errcode: 0,
    results_json: JSON.stringify({ result: JSON.stringify(value), ...extra }) });
  globalThis.fetch = async (url, init) => {
    const { origin, pathname } = new URL(String(url));
    verify.equal(origin, 'https://qyapi.weixin.qq.com');
    verify.equal(init?.redirect, 'error');
    verify.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    const headers = new Headers(init?.headers);
    if (pathname === '/cgi-bin/aibot/cli/get_cli_config') {
      verify.equal(headers.has('authorization'), false);
      verify.equal(body.bot_id, bot);
      verify.equal(body.bind_source, 1);
      verify.equal(body.signature, createHash('sha256').update(secret + bot + body.time + body.nonce).digest('hex'));
      verify(!String(init?.body).includes(secret));
      return Response.json({ errcode: 0, token: 'temporary-token-' + ++logins });
    }
    verify.equal(headers.get('authorization'), 'Bearer temporary-token-' + logins);
    if (headers.get('x-long-poll-taskid') === 'task-1') {
      verify.deepEqual(body, {});
      return result({ content: 'reused endpoint' }, { long_task_poll: { done: true } });
    }
    const payload = JSON.parse(body.payload);
    if (pathname === '/cli/task/query') {
      verify.equal(body.method, 'PollClawLongTask');
      verify.deepEqual(payload, { taskid: 'task-0' });
      return result({ content: 'async document' }, { long_task_poll: { done: true } });
    }
    if (payload.docid === 'denied') return result(null, { error: { code: 403, message: secret } });
    if (payload.docid === 'expired-read' && !expiredReads++) return Response.json({ errcode: 853004 });
    if (payload.docid === 'expired-write') { expiredWrites++; return Response.json({ errcode: 853004 }); }
    if (payload.docid === 'async' || payload.docid === 'reuse') {
      const mode = payload.docid === 'async' ? 0 : 1;
      return result(null, { taskid: 'task-' + mode, poll_mode: mode });
    }
    if (payload.docid === 'corrupt') return new Response(secret);
    if (payload.docid === 'offline') return new Response(secret, { status: 503 });
    return result({ pathname, payload, logins, expiredWrites, echoed: [bot, secret, 'temporary-token-' + logins] });
  };
}

async function launchBridge(t: TestContext) {
  const f = await fixture(t);
  const resources = JSON.parse(await readFile('packaging/resources.json', 'utf8'));
  assert(resources.requiredResourceFiles.includes(file));
  assert(resources.sharedRoots.includes('mcp-servers'));
  await mkdir(join(f.root, 'mcp-servers'));
  await copyFile(join('resources', file), join(f.root, file));
  assert.deepEqual(await f.market.install({ id, env: credentials }), { ok: true });
  const launch = (await f.service.resolvedServerSet('')).servers[0]!;
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [join(f.root, file)]);
  const preload = join(f.root, 'gateway.cjs');
  await writeFile(preload, '(' + installGatewayFixture.toString() + ')();');
  const child = spawn(String(launch.command), ['--require', preload, ...launch.args as string[]], {
    cwd: f.root, env: { ...launch.env as Record<string, string>, ELECTRON_RUN_AS_NODE: '1' },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '', seq = 0;
  child.stderr.on('data', data => { stderr += data; });
  t.after(() => { child.kill(); assert.equal(stderr, ''); });
  async function rpc(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
    const line = (await lines.next()).value;
    assert(line);
    for (const value of [...Object.values(credentials), 'temporary-token-']) assert(!line.includes(value));
    const response = JSON.parse(line);
    assert.equal(response.id, seq);
    return response.result;
  }
  const initialized = await rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(initialized.serverInfo.name, id);
  return { ...f, rpc, call: (name: string, args: unknown) => rpc('tools/call', { name, arguments: args }) };
}

test('standalone bridge routes exactly five reads and six mandatory writes through the approved bot API', { timeout: 15000 }, async t => {
  const { rules, permissions, rpc, call } = await launchBridge(t);
  const { tools } = await rpc('tools/list');
  assert.deepEqual(tools.map((tool: JsonObject) => tool.name).sort(), [...reads, ...writes].sort());
  assert.deepEqual(rules.ask, writes.map(fullName));
  for (const tool of tools) {
    const write = writes.includes(tool.name);
    assert.deepEqual(tool.annotations, { readOnlyHint: !write, destructiveHint: write });
    assert.equal(mcpToolRequiresApproval(rules.ask, fullName(tool.name)), write);
    assert.equal(requiresConfirmation(fullName(tool.name)), write);
    if (write) assert.equal((await permissions.remove({ toolName: fullName(tool.name), behavior: 'ask' })).ok, false);
  }
  const range = { begin_time: '2027-01-01 10:00:00', end_time: '2027-01-01 11:00:00' };
  const cases = [
    ['search_documents', '/doc/search', { keywords: ['会议'] }, { limit: 10, doc_types: ['doc'], keywords: ['会议'] }],
    ['read_document', '/doc/contents/get', { docid: 'doc-1' }, { docid: 'doc-1', content_type: 'markdown' }],
    ['create_document', '/doc/create', { doc_name: 'Plan' }, { doc_name: 'Plan', doc_type: 'doc', content_type: 'text' }],
    ['append_document', '/doc/contents/append', { docid: 'doc-1', content: 'More' }],
    ['overwrite_document', '/doc/contents/overwrite', { docid: 'doc-1', content: 'New' }, { docid: 'doc-1', content: 'New', content_type: 'text' }],
    ['list_schedules', '/calendar/schedules/list', range],
    ['get_schedule', '/calendar/schedules/get', { schedule_id: 's' }, { schedule_ids: ['s'] }],
    ['search_schedules', '/calendar/schedules/search', { keywords: ['Planning'], limit: 2 }],
    ['create_schedule', '/calendar/schedules/create', { subject: 'Review', ...range }],
    ['update_schedule', '/calendar/schedules/update', { schedule_id: 's', location: 'Office' }],
    ['cancel_schedule', '/calendar/schedules/cancel', { schedule_id: 's' }],
  ] as const;
  for (const [name, path, args, expected] of cases) {
    const reply = await call(name, args);
    assert(!reply.isError, reply.content[0].text);
    const result = JSON.parse(reply.content[0].text);
    assert.equal(result.pathname, '/cli' + path);
    assert.deepEqual(result.payload, expected ?? args);
    assert.equal(result.logins, 1);
  }
});

test('reject unexpected commands and arguments, redact errors, poll reads, never retry writes', { timeout: 15000 }, async t => {
  const { call } = await launchBridge(t);
  for (const [name, args] of [
    ['read_document', { docid: 'doc' }], ['create_document', { doc_name: 'a/b' }],
    ['append_document', { docid: 'doc-1', content: 'x'.repeat(10001) }],
    ['run', { command: 'doc create' }], ['read_document', { docid: 'doc-1', method: 'overwrite' }],
    ['search_documents', { keywords: ['x'], limit: 1000 }], ['update_schedule', { schedule_id: 's' }],
    ['list_schedules', { begin_time: '2027-02-30 10:00:00', end_time: '2027-03-01 10:00:00' }],
    ['append_document', { docid: 'doc-1', file_path: 'file' }], ['cancel_schedule', {}],
  ] as const) assert.equal((await call(name, args)).isError, true);
  const read = (docid: string) => call('read_document', { docid });
  assert.match((await read('denied')).content[0].text, /403/);
  assert.equal((await read('corrupt')).isError, true);
  assert.match((await read('offline')).content[0].text, /HTTP 503/);
  assert.match((await read('async')).content[0].text, /async document/);
  assert.match((await read('reuse')).content[0].text, /reused endpoint/);
  assert.equal(JSON.parse((await read('expired-read')).content[0].text).logins, 2);
  assert.equal((await call('append_document', { docid: 'expired-write', content: 'once' })).isError, true);
  assert.equal(JSON.parse((await read('check')).content[0].text).expiredWrites, 1);
});
