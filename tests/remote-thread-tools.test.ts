import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import type { DelegationDeliveryRequest, DelegationDeliveryResult } from '../main/sessions/service';
import { parseDelegationEnvelope } from '../contracts/thread-delegation';
import type { RemoteThreadOperation } from '../main/services/remote-thread-client';
import { object, type JsonObject } from '../main/services/service-types';
import { DynamicTools, DynamicToolAbortError } from '../main/sessions/dynamic-tools';
import { ThreadToolsService, registerThreadTools, type ThreadCreateSessionOptions, type ThreadToolContext, type ThreadToolsDeps } from '../main/services/thread-tools';
import { createSidebarOrganizationController } from '../main/services/sidebar-organization';
import { BotsService } from '../main/services/bots';
import { GitService } from '../main/services/git';
import { withSettingsDb } from '../main/services/settings';
import { WorktreeService } from '../main/services/worktrees';
import { WorkspaceStore } from '../main/services/workspaces';
import { AttachmentService } from '../main/services/attachments';
import { Harness, waitFor } from './harness';

const h = new Harness(), root = mkdtempSync(join(tmpdir(), 'klaus-remote-thread-tools-'));
const vectors = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/remote-thread-tools-vectors.json'), 'utf8')) as JsonObject;
const services: ThreadToolsService[] = [];
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const nextTick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function bounded<T>(promise: Promise<T>, ms = 750): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The operation did not settle within its cancellation bound.')), ms);
    void promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason ?? new Error('Cancelled')); };
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    if (signal.aborted) abort();
  });
}
function responseText(value: Json, success = true): string {
  const result = object(value); assert.equal(result.success, success, JSON.stringify(value));
  const content = result.contentItems as JsonObject[];
  assert.equal(content.length, 1); assert.equal(content[0]!.type, 'inputText');
  return String(content[0]!.text);
}
const body = (value: Json): JsonObject => object(JSON.parse(responseText(value)));
const context = (overrides: Partial<ThreadToolContext> = {}): ThreadToolContext => ({
  sessionId: 'coordinator', unattended: false, signal: new AbortController().signal, assertCurrent: () => {}, ...overrides,
});
const successfulDelivery: DelegationDeliveryResult = { ok: true, route: 'turn', archived: false, overridesApplied: false };
function page(device: string, id = 'same', completed = device === 'device-b'): JsonObject {
  return { thread: { id, title: `${device} ${id}`, status: { type: completed ? 'idle' : 'active' } },
    page: { order: 'newest_first', limit: 1, hasMore: false, nextCursor: null },
    turns: [{ id: device === 'device-a' ? 'turn-a' : 'turn-b', status: completed ? 'completed' : 'inProgress',
      items: [{ type: 'agentMessage', id: 'message', text: device === 'device-a' ? 'Local working.' : 'Remote finished.' }] }] };
}
function fixture(hostId: string) {
  const hostRoot = mkdtempSync(join(root, `${hostId}-`));
  mkdirSync(join(hostRoot, 'uploads'));
  const attachments = new AttachmentService({ configRoot: hostRoot, withDirectoryOperation: async (_paths: unknown, op: () => Promise<unknown>) => op() } as any);
  const reads: JsonObject[] = [], delivered: Array<{ targetId: string; request: DelegationDeliveryRequest }> = [];
  const created: JsonObject[] = [];
  const events = new EventEmitter(), privateIds = new Set<string>();
  const model = {
    enabled: true, active: [] as Json[], archived: [] as Json[], pages: new Map<string, JsonObject>(),
    projects: [] as JsonObject[], projectRoots: [] as string[],
    read: undefined as ((params: JsonObject) => Promise<Json>) | undefined,
    deliver: undefined as ((targetId: string, request: DelegationDeliveryRequest) => Promise<DelegationDeliveryResult>) | undefined,
  };
  model.pages.set('same', page(hostId));
  const deps: ThreadToolsDeps = {
    enabled: () => model.enabled, isPrivateThread: id => privateIds.has(id),
    stageAttachment: (path, baseDir) => attachments.stageDelegatedFile(path, baseDir),
    verifyRemoteAttachment: (path, name, mime) => attachments.verifyUploadedAttachment(path, name, mime),
    sessions: {
      async request(_method, params) {
        reads.push(clone(params));
        if (model.read) return model.read(params);
        const result = model.pages.get(String(params.threadId));
        if (!result) throw new Error('The conversation was not found.');
        return clone(result);
      },
      async listSessions() { return clone(model.active); },
      async listArchivedSessions() { return clone(model.archived); },
      async deliverDelegation(targetId, request) {
        delivered.push({ targetId, request: clone(request) });
        return model.deliver ? model.deliver(targetId, request) : successfulDelivery;
      },
      async newSession(options) { created.push(object(JSON.parse(JSON.stringify(options)) as Json)); return { id: `created-${created.length}` }; },
      async forkSession() { throw new Error('Unexpected fork'); },
      async rename() { throw new Error('Unexpected rename'); },
      async setPinned() { throw new Error('Unexpected pin'); },
      async setArchived() { throw new Error('Unexpected archive'); },
      async directory() { return hostRoot; },
    },
    wait: {
      onChange: listener => { events.on('change', listener); return () => { events.off('change', listener); }; },
      onInput: (id, listener) => { events.on(`input:${id}`, listener); return () => { events.off(`input:${id}`, listener); }; },
    },
    projects: async () => clone(model.projects) as Array<{ path: string; label?: string; conversationCount?: number; isGitRepository: boolean }>,
    projectRoots: () => [...model.projectRoots],
  };
  const service = new ThreadToolsService(deps); services.push(service);
  return { hostId, hostRoot, attachments, deps, service, model, reads, delivered, created, privateIds, events };
}
type Fixture = ReturnType<typeof fixture>;
const remoteContext = (target: Fixture, signal = new AbortController().signal) => ({
  accountId: 'account-fixture', localHostId: target.hostId, signal, assertCurrent: () => {},
});
function incoming(requestId = 'request-1', prompt = 'Inspect the result.', threadId = 'same'): JsonObject {
  return { caller: { hostId: 'device-a', threadId: 'coordinator' }, requestId, arguments: { threadId, prompt } };
}
function pair(features: Record<string, JsonObject> = {}) {
  const uploads: Array<{ target: string; name: string }> = [];
  const a = fixture('device-a'), b = fixture('device-b'), peers = new Map([[a.hostId, a], [b.hostId, b]]);
  const statuses = new Map([[a.hostId, 'online'], [b.hostId, 'online']]);
  const requests: Array<{ source: string; target: string; operation: RemoteThreadOperation; args: JsonObject; signal: AbortSignal }> = [];
  let serial = 0;
  for (const source of [a, b]) source.deps.remote = {
    async discover(signal) {
      signal.throwIfAborted();
      return { localHostId: source.hostId, hosts: [...statuses].filter(([id]) => id !== source.hostId).map(([id, status]) => ({ id, name: id, status, features: features[id] ?? { threadCommunication: 1, threadAttachments: 1 } })) };
    },
    async uploadAttachment(hostId, file, signal) {
      signal.throwIfAborted();
      uploads.push({ target: hostId, name: file.name });
      const uploaded = object(await peers.get(hostId)!.attachments.upload({ name: file.name, type: file.mimeType, buffer: file.data }));
      return { path: String(uploaded.path), name: file.name, mimeType: file.mimeType, size: Number(uploaded.size) };
    },
    async request(hostId, operation, args, callerThreadId, signal) {
      requests.push({ source: source.hostId, target: hostId, operation, args: clone(args), signal });
      signal.throwIfAborted();
      const target = peers.get(hostId);
      if (!target) throw new Error('The computer is not available on this account.');
      if (statuses.get(hostId) !== 'online') throw new Error('The remote computer is offline.');
      const received = target.service.receiveRemote(operation, {
        caller: { hostId: source.hostId, threadId: callerThreadId }, requestId: `request-${++serial}`, arguments: clone(args),
      }, remoteContext(target, signal));
      return abortable(received, signal);
    },
  };
  return { a, b, peers, statuses, requests, uploads };
}
const cases = (key: string): JsonObject[] => (vectors[key] as Json[]).map(object);
const row = (id: string, title: string, updatedAt: number, extra: JsonObject = {}): JsonObject => ({ id, title, updatedAt, ...extra });

for (const item of cases('readRouting')) h.test(String(item.name), async () => {
  const f = pair(), result = body(await f.a.service.execute('read_thread', item.arguments!, context()));
  assert.equal(object(result.thread).hostId, item.expectedHost);
  assert.equal(object(result.thread).title, `${item.expectedDevice} same`);
  assert.equal(f.a.reads.length, item.expectedDevice === 'device-a' ? 1 : 0);
  assert.equal(f.b.reads.length, item.expectedDevice === 'device-b' ? 1 : 0);
});

for (const item of cases('uncertainDelivery')) h.test(String(item.name), async () => {
  const f = pair(), removed = item.state === 'removed';
  f.b.model.deliver = async () => ({ ok: false, messageId: String(item.messageId), error: removed ? 'Owner removed input' : 'Admission unconfirmed',
    ...(removed ? { removed: true } : { unconfirmed: true }), notice: 'Check the recipient queue before resending' });
  const result = body(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Already issued' }, context()));
  assert.equal(result.ok, false); assert.equal(result.delivered, item.state); assert.equal(result.messageId, item.messageId);
  assert.equal(result.followUp, undefined, 'an uncertain or removed input does not claim a successful result-collection path');
  assert.equal(result[removed ? 'removed' : 'unconfirmed'], true); assert.equal(result.hostId, 'device-b');
  assert.equal(result.error, undefined, 'top-level error remains reserved for the HTTP relay envelope');
  assert.equal(result.deliveryError, removed ? 'Owner removed input' : 'Admission unconfirmed');
  assert.equal(f.a.delivered.length, 0, 'no local fallback or resend'); assert.equal(f.b.delivered.length, 1, 'one receiver delivery');
});

for (const item of cases('sendRouting')) h.test(String(item.name), async () => {
  const f = pair(), result = body(await f.a.service.execute('send_message_to_thread', item.arguments!, context()));
  assert.equal(result.ok, true); assert.equal(result.threadId, 'same');
  const targetHost = item.expectedDevice === 'device-a' ? 'local' : 'device-b';
  assert.deepEqual(object(object(result.followUp).wait).arguments, { targets: [{ threadId: 'same', hostId: targetHost }], timeoutMs: 120_000 });
  assert.equal(f.a.delivered.length, item.expectedDevice === 'device-a' ? 1 : 0);
  assert.equal(f.b.delivered.length, item.expectedDevice === 'device-b' ? 1 : 0);
});

h.test('a remote same-id caller can send and receive a reply without local self-delivery', async () => {
  const f = pair();
  responseText(await f.a.service.execute('send_message_to_thread', { threadId: 'same', prompt: 'No self send.' }, context({ sessionId: 'same' })), false);
  body(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Work remotely.' }, context({ sessionId: 'same' })));
  assert.equal(f.a.delivered.length, 0);
  const source = parseDelegationEnvelope(f.b.delivered[0]!.request.text)!;
  assert.deepEqual(source, { sourceThreadId: 'same', sourceHostId: 'device-a', input: 'Work remotely.' });
  body(await f.b.service.execute('send_message_to_thread', { threadId: source.sourceThreadId!, hostId: source.sourceHostId!, prompt: 'Done.' }, context({ sessionId: 'same' })));
  assert.equal(f.a.delivered.length, 1); assert.equal(f.a.delivered[0]!.request.displayText, 'Done.');
});

h.test('remote reads preserve opaque paging and output limits without local history reads', async () => {
  const f = pair();
  f.b.model.read = async params => ({ ...page('device-b'), page: { order: 'newest_first', limit: params.limit!, hasMore: true, nextCursor: 'older-page' },
    turns: [{ id: 'page-turn', status: 'completed', items: [{ type: 'commandExecution', id: 'command', command: 'test', status: 'completed', aggregatedOutput: 'abcdef' }] }] });
  const result = body(await f.a.service.execute('read_thread', { threadId: 'same', hostId: 'device-b', cursor: 'opaque-page', turnLimit: 2, includeOutputs: true, maxOutputCharsPerItem: 3 }, context()));
  assert.deepEqual(f.b.reads, [{ threadId: 'same', cursor: 'opaque-page', limit: 2 }]);
  assert.equal(f.a.reads.length, 0); assert.equal(object(result.page).nextCursor, 'older-page');
  const output = object(((object((result.turns as Json[])[0]).items as Json[])[0]));
  assert.deepEqual(output.output, { text: 'abc', truncated: true, originalChars: 6 });
});

h.test('ordinary pages preserve the read contract and ten large turns each keep their conclusion', async () => {
  const spec = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/thread-read-vectors.json'), 'utf8'));
  const f = pair();
  f.a.model.pages.set('thread-a', spec.input);
  assert.deepEqual(body(await f.a.service.execute('read_thread', { threadId: 'thread-a', turnLimit: 1 }, context())), spec.expectedWithoutOutputs);
  const large = 'x'.repeat(40000);
  const turns = Array.from({ length: 10 }, (_, i): JsonObject => ({
    id: 'turn-' + i, status: 'completed', items: [
      { type: 'agentMessage', text: 'Early' },
      { type: 'agentMessage', text: large + ' progress', phase: 'commentary' },
      { type: 'commandExecution', command: large },
      { type: 'agentMessage', text: large + ' conclusion ' + i, phase: 'final_answer' },
      { type: 'contextCompaction' },
    ] as JsonObject[],
  }));
  f.b.model.read = async () => ({ ...page('device-b'), turns,
    page: { order: 'newest_first', limit: 10, hasMore: true, nextCursor: 'older' },
  });
  const result = body(await f.a.service.execute('read_thread', { threadId: 'same', hostId: 'device-b', turnLimit: 10 }, context()));
  assert.ok(JSON.stringify(result).length <= spec.longTurn.budget);
  assert.equal((result.turns as JsonObject[]).length, 10);
  for (const [i, turn] of (result.turns as JsonObject[]).entries()) {
    const items = turn.items as JsonObject[];
    assert.equal(items.at(-1)?.type, 'contextCompaction');
    assert.ok(String(items.at(-2)?.text).endsWith(' conclusion ' + i));
    assert.equal(items.at(-3)?.type, 'commandExecution');
    assert.ok(String(items.at(-4)?.text).endsWith(' progress'));
  }
});

h.test('a remote follow-up registers as soon as delivery is confirmed without waiting for device discovery', async () => {
  const f = pair();
  const events: string[] = [];
  f.a.deps.botAttribution = () => ({ botId: 'bot', botName: 'Bot', botTone: 'slate', botGlyph: 'bot' });
  const remote = f.a.deps.remote!;
  const discover = remote.discover;
  remote.discover = async signal => {
    events.push('discover');
    return discover(signal);
  };
  f.b.model.deliver = async () => {
    events.push('deliver');
    return { ...successfulDelivery, route: 'steer', messageId: 'nudge' };
  };
  f.a.deps.onBotThreadFollowUp = (_botId, info) => {
    events.push([info.hostName, info.steered, info.messageId].join(':'));
  };
  body(await f.a.service.execute('send_message_to_thread', { hostId: 'device-b', threadId: 'same', prompt: 'Status?' }, context()));
  assert.deepEqual(events.slice(events.indexOf('deliver')), ['deliver', 'device-b:true:nudge']);
});

h.test('long local and remote pages keep progress, later activity, final answers and cursors', async () => {
  const spec = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/thread-read-vectors.json'), 'utf8')).longTurn;
  for (const remote of [false, true]) {
    const f = pair();
    const peer = remote ? f.b : f.a;
    const target = { threadId: 'same', ...(remote ? { hostId: 'device-b' } : {}) };
    const items: JsonObject[] = Array.from({ length: spec.records }, (_, index) => ({
      type: 'dynamicToolCall', id: String(index), tool: 'read', arguments: { path: 'x'.repeat(450) },
    }));
    items[237] = { type: 'agentMessage', text: 'Starting work', phase: 'commentary' };
    items[500] = { type: 'agentMessage', text: spec.progress, phase: 'commentary' };
    items[items.length - 1] = { type: 'commandExecution', command: 'private command', status: 'inProgress' };
    const wait = async () => {
      const result = body(await f.a.service.execute('wait_threads', { targets: [target], timeoutMs: 0 }, context()));
      return (result.polls as JsonObject[])[0]!;
    };
    let completed = false;
    peer.model.read = async () => ({ ...page(peer.hostId, 'same', completed),
      page: { order: 'newest_first', limit: 1, hasMore: true, nextCursor: 'older' },
      turns: [{ id: 'turn', status: completed ? 'completed' : 'inProgress', items }],
    });
    const active = await wait();
    assert.equal(active.text, spec.progress);
    assert.equal(active.latestActivity, spec.activity);
    assert.equal(active.textTruncated, true);
    assert.doesNotMatch(JSON.stringify(active), /private command/);
    completed = true;
    items.push({ type: 'agentMessage', phase: 'final_answer', text: spec.reply });
    items.push({ type: 'fileChange', changes: [{ path: 'file', diff: 'x'.repeat(150000) }] });
    assert.equal((await wait()).text, spec.reply);
    const read = body(await f.a.service.execute('read_thread', { ...target, turnLimit: 1, includeOutputs: true }, context()));
    assert.ok(JSON.stringify(read).length <= spec.budget);
    assert.equal(object(read.page).nextCursor, 'older');
    const turn = (read.turns as JsonObject[])[0]!;
    const retained = turn.items as JsonObject[];
    assert.equal(retained.length + Number(turn.omittedItems), items.length);
    assert.equal(retained.at(-1)?.type, 'fileChange');
    assert.deepEqual(retained.filter(item => item.type === 'agentMessage').map(item => item.text), [spec.progress, spec.reply]);
  }
});

h.test('single large reply preserves both ends across escaped JSON, wait and turn pages', async () => {
  const f = pair();
  const text = 'Opening ' + '🧪\n\t'.repeat(20000) + ' Conclusion';
  f.b.model.read = async () => ({ ...page('device-b'),
    turns: [{ id: 'turn', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text }] }],
  });
  const target = { threadId: 'same', hostId: 'device-b' };
  const data = body(await f.a.service.execute('read_thread', { ...target, turnLimit: 1 }, context()));
  const reply = ((data.turns as JsonObject[])[0]!.items as JsonObject[])[0]!;
  assert.equal(reply.phase, 'final_answer');
  assert.equal(reply.responseTruncated, true);
  assert.match(String(reply.text), /^Opening .*Conclusion$/s);
  assert.ok(JSON.stringify(reply).length <= 32 * 1024);
  const preview = body(await f.a.service.execute('wait_threads', { targets: [target], timeoutMs: 0 }, context()));
  assert.match(String((preview.polls as JsonObject[])[0]!.text), /^Opening .*Conclusion$/s);
});

h.test('legacy remote prefix is never used as current progress', async () => {
  const f = pair();
  f.a.deps.remote!.request = async () => ({ ...page('device-b', 'same', false),
    turns: [{ id: 'turn', status: 'inProgress', omittedItems: 614, items: [{ type: 'agentMessage', text: 'Early' }] }],
  });
  const result = body(await f.a.service.execute('wait_threads', { targets: [{ threadId: 'same', hostId: 'device-b' }], timeoutMs: 0 }, context()));
  const poll = (result.polls as JsonObject[])[0]!;
  assert.equal(poll.text, null);
  assert.equal(poll.textTruncated, true);
});

h.test('aggregate lists keep both same-id hosts, every pin, and unavailable hosts', async () => {
  const f = pair();
  f.a.model.active = [row('same', 'Local', 1000), row('pin', 'Local pin', 100, { sidebarPinnedAt: 10 })];
  f.b.model.active = [row('same', 'Remote', 2000), row('pin', 'Remote pin', 200, { sidebarPinnedAt: 20 })];
  f.statuses.set('device-offline', 'offline');
  const result = body(await f.a.service.execute('list_threads', { limit: 2 }, context()));
  assert.deepEqual((result.threads as JsonObject[]).map(value => [value.id, value.hostId]), [['same', 'device-b'], ['same', 'local']]);
  assert.deepEqual((result.pinnedThreads as JsonObject[]).map(value => [value.id, value.hostId, value.pinnedIndex]), [['pin', 'local', 1], ['pin', 'device-b', 2]]);
  assert.equal(object((result.unavailableHosts as Json[])[0]).hostId, 'device-offline');
});

h.test('explicit remote lists and archived cursors remain confined to that host', async () => {
  const f = pair();
  f.a.model.active = [row('local-only', 'Local', 9000)]; f.b.model.active = [row('same', 'Remote', 2000)];
  f.b.model.archived = [row('old-2', 'Second', 2000, { archived: true }), row('old-1', 'First', 1000, { archived: true })];
  const selected = body(await f.a.service.execute('list_threads', { hostId: 'device-b' }, context()));
  assert.deepEqual((selected.threads as JsonObject[]).map(value => [value.id, value.hostId]), [['same', 'device-b']]);
  const first = body(await f.a.service.execute('list_archived_threads', { hostId: 'device-b', limit: 1 }, context()));
  const next = body(await f.a.service.execute('list_archived_threads', { hostId: 'device-b', limit: 1, cursor: first.nextCursor! }, context()));
  assert.deepEqual((next.threads as JsonObject[]).map(value => [value.id, value.hostId]), [['old-1', 'device-b']]);
  assert.equal(next.nextCursor, null);
});

h.test('unknown and offline hosts never fall through to local reads or sends', async () => {
  const f = pair(); f.statuses.set('device-b', 'offline');
  for (const hostId of ['device-b', 'device-missing']) {
    responseText(await f.a.service.execute('read_thread', { hostId, threadId: 'same' }, context()), false);
    responseText(await f.a.service.execute('send_message_to_thread', { hostId, threadId: 'same', prompt: 'Do not deliver locally.' }, context()), false);
  }
  assert.equal(f.a.reads.length + f.b.reads.length + f.a.delivered.length + f.b.delivered.length, 0);
});

h.test('source and destination disabled gates and private targets stop remote access', async () => {
  const f = pair(); f.a.model.enabled = false;
  responseText(await f.a.service.execute('read_thread', { threadId: 'same', hostId: 'device-b' }, context()), false);
  assert.equal(f.requests.length, 0);
  f.a.model.enabled = true; f.b.model.enabled = false;
  responseText(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Disabled.' }, context()), false);
  f.b.model.enabled = true; f.b.privateIds.add('same');
  responseText(await f.a.service.execute('read_thread', { threadId: 'same', hostId: 'device-b' }, context()), false);
  responseText(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Private.' }, context()), false);
  assert.equal(f.a.reads.length + f.b.reads.length + f.a.delivered.length + f.b.delivered.length, 0);
});

h.test('an unattended caller cannot send to a remote computer', async () => {
  const f = pair();
  responseText(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'No unattended send.' }, context({ unattended: true })), false);
  assert.equal(f.requests.length, 0); assert.equal(f.b.delivered.length, 0);
});

h.test('caller ownership is rechecked after discovery and before remote delivery', async () => {
  const f = pair(), release = deferred<void>(); let current = true;
  const original = f.a.deps.remote!.discover;
  f.a.deps.remote!.discover = async signal => { await release.promise; return original(signal); };
  const pending = f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Stale caller.' }, context({ assertCurrent: () => { if (!current) throw new Error('Stale caller'); } }));
  await nextTick(); current = false; release.resolve();
  responseText(await pending, false); assert.equal(f.requests.length, 0);
});

h.test('disabling communication during discovery prevents a remote mutation', async () => {
  const f = pair(), release = deferred<void>();
  const original = f.a.deps.remote!.discover;
  f.a.deps.remote!.discover = async signal => { await release.promise; return original(signal); };
  const pending = f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Do not send after disabling.' }, context());
  await nextTick(); f.a.model.enabled = false; release.resolve();
  responseText(await pending, false); assert.equal(f.requests.length, 0); assert.equal(f.b.delivered.length, 0);
});

h.test('receiver preserves the remote source envelope and normalized delivery overrides', async () => {
  const f = fixture('device-b'), input = incoming();
  input.arguments = { ...object(input.arguments), model: 'model-test', thinking: 'minimal' };
  const result = await f.service.receiveRemote('send_message_to_thread', input, remoteContext(f));
  assert.equal(result.ok, true);
  assert.deepEqual(parseDelegationEnvelope(f.delivered[0]!.request.text), { sourceThreadId: 'coordinator', sourceHostId: 'device-a', input: 'Inspect the result.' });
  assert.deepEqual({ ...f.delivered[0]!.request, text: undefined }, { text: undefined, displayText: 'Inspect the result.', model: 'model-test', effort: 'low' });
});

h.test('receiver deduplicates in-flight and completed request ids and refuses changed payloads', async () => {
  const f = fixture('device-b'), release = deferred<DelegationDeliveryResult>();
  f.model.deliver = () => release.promise;
  const first = f.service.receiveRemote('send_message_to_thread', incoming(), remoteContext(f));
  const second = f.service.receiveRemote('send_message_to_thread', incoming(), remoteContext(f));
  try {
    await waitFor(() => f.delivered.length === 1, 500, 'one delivery started');
    await assert.rejects(Promise.resolve().then(() => f.service.receiveRemote('send_message_to_thread', incoming('request-1', 'Different.'), remoteContext(f))), /already used/);
    release.resolve(successfulDelivery);
    assert.deepEqual(await first, await second);
    assert.deepEqual(await f.service.receiveRemote('send_message_to_thread', incoming(), remoteContext(f)), await first);
    assert.equal(f.delivered.length, 1);
  } finally { release.resolve(successfulDelivery); await Promise.allSettled([first, second]); }
});

h.test('a cancelled original request cannot erase the committed delivery receipt', async () => {
  const f = fixture('device-b'), release = deferred<DelegationDeliveryResult>(), controller = new AbortController();
  f.model.deliver = () => release.promise;
  const first = f.service.receiveRemote('send_message_to_thread', incoming(), remoteContext(f, controller.signal));
  const observed = first.then(() => undefined, () => undefined);
  try {
    await waitFor(() => f.delivered.length === 1, 500, 'delivery started before disconnect');
    controller.abort(new Error('Original connection closed.')); release.resolve(successfulDelivery); await observed;
    const retried = await f.service.receiveRemote('send_message_to_thread', incoming(), remoteContext(f));
    assert.equal(retried.ok, true); assert.equal(retried.delivered, 'started'); assert.equal(f.delivered.length, 1);
  } finally { release.resolve(successfulDelivery); await observed; }
});

h.test('equal request ids from distinct source hosts are separate deliveries', async () => {
  const f = fixture('device-b');
  await f.service.receiveRemote('send_message_to_thread', incoming(), remoteContext(f));
  await f.service.receiveRemote('send_message_to_thread', { ...incoming(), caller: { hostId: 'device-c', threadId: 'coordinator' } }, remoteContext(f));
  assert.equal(f.delivered.length, 2);
});

for (const item of cases('snapshots')) h.test(String(item.name), async () => {
  const f = pair();
  if (item.offline) f.statuses.set('device-b', 'offline');
  if (item.localCompleted) f.a.model.pages.set('same', page('device-a', 'same', true));
  const result = body(await f.a.service.execute('wait_threads', item.arguments!, context()));
  const wake = result.wake === null ? null : { threadId: object(result.wake).threadId, hostId: object(result.wake).hostId, reason: object(result.wake).reason };
  assert.deepEqual(wake, item.expectedWake); assert.equal(result.timedOut, item.expectedTimedOut);
  assert.deepEqual((result.polls as JsonObject[]).map(value => ({ threadId: value.threadId, hostId: value.hostId, cursor: value.cursor, text: value.text, changed: value.changed,
    textTruncated: value.textTruncated, readResult: value.readResult ?? null })), item.expectedPolls);
  assert.deepEqual((result.errors as JsonObject[] | undefined)?.map(value => ({ threadId: value.threadId, hostId: value.hostId })) ?? [], item.expectedErrors ?? []);
});

h.test('wait aliases detect a duplicate local address and reject only the real self target', async () => {
  const f = pair();
  responseText(await f.a.service.execute('wait_threads', { targets: [{ threadId: 'same', hostId: 'local' }, { threadId: 'same', hostId: 'device-a' }], timeoutMs: 0 }, context()), false);
  responseText(await f.a.service.execute('wait_threads', { targets: [{ threadId: 'same', hostId: 'device-a' }], timeoutMs: 0 }, context({ sessionId: 'same' })), false);
  const remote = body(await f.a.service.execute('wait_threads', { targets: [{ threadId: 'same', hostId: 'device-b' }], timeoutMs: 0 }, context({ sessionId: 'same' })));
  assert.equal(object(remote.wake).hostId, 'device-b'); assert.equal(f.a.reads.length, 0);
});

for (const mixed of [false, true]) h.test(`${mixed ? 'mixed-host' : 'remote'} wait yields to caller input during a pending read`, async () => {
  const f = pair(), remote = deferred<Json>(), local = deferred<Json>();
  f.b.model.read = () => remote.promise;
  if (mixed) f.a.model.read = () => local.promise;
  const targets = [{ threadId: 'same', hostId: 'device-b' }, ...(mixed ? [{ threadId: 'same', hostId: 'local' }] : [])];
  const pending = f.a.service.execute('wait_threads', { targets, timeoutMs: 5000 }, context());
  try {
    await waitFor(() => f.b.reads.length > 0 && (!mixed || f.a.reads.length > 0), 500, 'wait reads started');
    f.a.events.emit('input:coordinator');
    assert.deepEqual(body(await bounded(pending)), { message: 'Wait interrupted by new input.', timedOut: false });
    assert(f.requests.some(request => request.signal.aborted), 'pending remote request was cancelled');
  } finally { remote.resolve(page('device-b')); local.resolve(page('device-a')); await pending; }
});

for (const mixed of [false, true]) h.test(`${mixed ? 'mixed-host' : 'remote'} wait deadline cancels pending reads and reports target errors`, async () => {
  const f = pair(), remote = deferred<Json>(), local = deferred<Json>();
  f.b.model.read = () => remote.promise;
  if (mixed) f.a.model.read = () => local.promise;
  const targets = [{ threadId: 'same', hostId: 'device-b' }, ...(mixed ? [{ threadId: 'same', hostId: 'local' }] : [])];
  const pending = f.a.service.execute('wait_threads', { targets, timeoutMs: 25 }, context());
  try {
    const result = body(await bounded(pending));
    assert.equal(result.timedOut, true);
    assert((result.errors as JsonObject[]).some(error => error.threadId === 'same' && error.hostId === 'device-b'));
    assert(f.requests.some(request => request.signal.aborted), 'deadline cancels the peer request');
  } finally { remote.resolve(page('device-b')); local.resolve(page('device-a')); await pending; }
});

h.test('shutdown drains every inbound read after one request rejects', async () => {
  const f = fixture('device-b'), one = deferred<Json>(), two = deferred<Json>();
  f.model.read = params => params.threadId === 'one' ? one.promise : two.promise;
  const read = (threadId: string) => f.service.receiveRemote('read_thread', { ...incoming(threadId), arguments: { threadId } }, remoteContext(f));
  const first = read('one'), second = read('two');
  const observed = Promise.allSettled([first, second]);
  await waitFor(() => f.reads.length === 2, 500, 'both inbound reads started');
  let settled = false;
  const closing = f.service.close(); void closing.then(() => { settled = true; }, () => { settled = true; });
  try {
    one.resolve(page('device-b', 'one')); await nextTick();
    assert.equal(settled, false, 'one rejection cannot release shutdown while the second read remains pending');
    two.resolve(page('device-b', 'two')); await closing;
  } finally { one.resolve(page('device-b', 'one')); two.resolve(page('device-b', 'two')); await observed; await closing.catch(() => {}); }
});

for (const item of cases('remoteCreation')) h.test(String(item.name), async () => {
  const f = pair();
  const path = String(item.path);
  const local = item.expectedCreatedOn === 'local';
  f.a.model.projectRoots = [path];
  if (item.expectedError === undefined) {
    f.b.model.projects = [{ path, isGitRepository: true }];
    f.b.model.projectRoots = [path];
  } else f.b.model.projectRoots = ['/registered/elsewhere'];
  if (item.offline === true) f.statuses.set('device-b', 'offline');
  const call = f.a.service.execute('create_thread',
    { prompt: 'Check the portal from that machine.', target: { type: 'project', projectId: JSON.stringify([item.host, path]), environment: { type: 'local' } } },
    context());
  if (typeof item.expectedError === 'string') {
    assert.match(responseText(await call, false), new RegExp(item.expectedError));
    assert.equal(f.a.created.length, 0); assert.equal(f.b.created.length, 0, 'a refused route creates nowhere');
    return;
  }
  const result = body(await call);
  assert.equal(result.ok, true);
  assert.equal(result.hostId, item.expectedCreatedOn, 'the creation reports the computer that runs it');
  if (local) {
    assert.equal(f.a.created.length, 1); assert.equal(f.b.created.length, 0);
    assert.equal(f.requests.length, 0, 'a local alias never touches the relay');
    assert.equal(f.a.created[0]!.workdir, path, 'the conversation lands in the project folder');
    return;
  }
  assert.equal(f.a.created.length, 0, 'the caller machine created nothing');
  assert.equal(f.b.created.length, 1, 'the destination created the conversation');
  assert.equal(f.b.created[0]!.workdir, path, 'the conversation lands in the project folder');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]!.operation, 'create_thread');
  assert.equal(f.requests[0]!.target, 'device-b');
  // The delivered prompt names the creating conversation across machines.
  const source = parseDelegationEnvelope(f.b.delivered[0]!.request.text)!;
  assert.deepEqual([source.sourceThreadId, source.sourceHostId], ['coordinator', 'device-a']);
});

h.test('list_projects reports peer projects with the host that runs them', async () => {
  const f = pair();
  f.a.model.projects = [{ path: '/local/repo', isGitRepository: true }];
  f.b.model.projects = [{ path: '/remote/repo', label: 'Remote', isGitRepository: false }];
  const result = body(await f.a.service.execute('list_projects', {}, context()));
  const rows = (result.projects as JsonObject[]).map(value => object(value));
  assert.deepEqual(rows.map(value => [value.hostId, value.path]), [['local', '/local/repo'], ['device-b', '/remote/repo']]);
  assert.deepEqual(JSON.parse(String(rows[1]!.projectId)), ['device-b', '/remote/repo'], 'the id a target carries back names the peer');
  assert.equal(rows[1]!.label, 'Remote');
});

h.test('a remote creation whose tuple names another computer is refused at the destination', async () => {
  const f = pair();
  f.a.model.projectRoots = ['/a/repo'];
  await assert.rejects(f.b.service.receiveRemote('create_thread', {
    caller: { hostId: 'device-a', threadId: 'coordinator' }, requestId: 'route-elsewhere',
    arguments: { prompt: 'Create here.', target: { type: 'project', projectId: JSON.stringify(['device-a', '/a/repo']), environment: { type: 'local' } } },
  }, remoteContext(f.b)), /does not live on this computer/);
  assert.equal(f.b.created.length, 0);
});

h.test('a remote creation into an unregistered destination folder is refused', async () => {
  const f = pair();
  f.b.model.projectRoots = ['/registered/repo'];
  await assert.rejects(f.b.service.receiveRemote('create_thread', {
    caller: { hostId: 'device-a', threadId: 'coordinator' }, requestId: 'unknown-folder',
    arguments: { prompt: 'Create here.', target: { type: 'project', projectId: JSON.stringify(['device-b', '/not/registered']), environment: { type: 'local' } } },
  }, remoteContext(f.b)), /Unknown projectId/);
  assert.equal(f.b.created.length, 0);
});

function binaryFiles(host: Fixture) {
  return [
    { name: 'diagram.png', bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) },
    { name: 'report.pdf', bytes: Buffer.from('%PDF-1.7\n%%EOF') },
    { name: 'archive.zip', bytes: Buffer.from([80, 75, 5, 6, ...Array(18).fill(0)]) },
  ].map(file => {
    const path = join(host.hostRoot, file.name);
    writeFileSync(path, file.bytes);
    return { ...file, path };
  });
}

function assertBinaryDelivery(f: ReturnType<typeof pair>, files: ReturnType<typeof binaryFiles>, index = 0) {
  const request = f.b.delivered[index]!.request;
  assert.deepEqual(request.attachments?.map(item => item.name), files.map(file => file.name));
  const envelope = parseDelegationEnvelope(request.text);
  assert.equal(envelope?.sourceHostId, 'device-a');
  assert.deepEqual(envelope?.attachments?.map(item => item.name), files.map(file => file.name));
  request.attachments!.forEach((item, i) => {
    assert.equal(join(join(realpathSync(f.b.hostRoot), 'uploads'), item.path.split('/').at(-1)!), item.path);
    assert.deepEqual(readFileSync(item.path), files[i]!.bytes);
  });
}

h.test('remote thread delivery transfers binary attachments unchanged', async () => {
  const f = pair(), files = binaryFiles(f.a);
  body(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Review files', attachments: files.map(file => file.path) }, context()));
  assert.deepEqual(f.uploads.map(item => item.name), files.map(file => file.name));
  assertBinaryDelivery(f, files);
});

h.test('attachment-only deliveries work locally and remotely but empty deliveries fail', async () => {
  const f = pair(), files = binaryFiles(f.a).slice(0, 1);
  body(await f.a.service.execute('send_message_to_thread', { threadId: 'same', attachments: [files[0]!.path] }, context()));
  assert.equal(parseDelegationEnvelope(f.a.delivered[0]!.request.text)?.input, '');
  assert.equal(f.a.delivered[0]!.request.attachments?.[0]?.name, files[0]!.name);
  body(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: '', attachments: [files[0]!.path] }, context()));
  assertBinaryDelivery(f, files);
  assert.equal(parseDelegationEnvelope(f.b.delivered[0]!.request.text)?.input, '');
  assert.match(responseText(await f.a.service.execute('send_message_to_thread', { threadId: 'same' }, context()), false), /requires prompt/i);
});

h.test('legacy peers receive uploaded file references in the prompt', async () => {
  const f = pair({ 'device-b': { threadCommunication: 1 } }), files = binaryFiles(f.a);
  body(await f.a.service.execute('send_message_to_thread', { threadId: 'same', hostId: 'device-b', prompt: 'Review files', attachments: files.map(file => file.path) }, context()));
  const args = f.requests.find(item => item.operation === 'send_message_to_thread')!.args;
  assert.equal(Object.hasOwn(args, 'uploadedAttachments'), false);
  const [prose, references] = String(args.prompt).split('\n\nAttached:\n');
  assert.equal(prose, 'Review files');
  const paths = references!.split('\n').map(line => line.replace(/^- /, ''));
  assert.equal(paths.length, files.length);
  paths.forEach((path, i) => {
    assert.ok(realpathSync(path).startsWith(join(realpathSync(f.b.hostRoot), 'uploads') + '/'));
    assert.deepEqual(readFileSync(path), files[i]!.bytes);
  });
});

h.test('remote projectless creation delivers its initial binary attachments', async () => {
  const f = pair(), files = binaryFiles(f.a).slice(0, 2);
  body(await f.a.service.execute('create_thread', { target: { type: 'projectless', hostId: 'device-b' }, prompt: 'Review files', attachments: files.map(file => file.path) }, context()));
  assert.equal(f.b.created.length, 1);
  assert.equal(f.b.delivered[0]?.targetId, 'created-1');
  assertBinaryDelivery(f, files);
});

h.test('incoming attachment descriptors cannot reference files outside the upload directory', async () => {
  const f = pair(), [file] = binaryFiles(f.b);
  const request = incoming();
  object(request.arguments).uploadedAttachments = [{ path: file!.path, name: file!.name, mimeType: 'image/png' }];
  await assert.rejects(f.b.service.receiveRemote('send_message_to_thread', request, remoteContext(f.b)), /uploads directory/i);
  assert.equal(f.b.delivered.length, 0);
});

h.test('sidebar organization and project tools manage custom sections, ordering, preferences, and 0/1/N-folder projects', async () => {
  const dir = mkdtempSync(join(root, 'sidebar-tools-'));
  const repoA = join(dir, 'repo-a'), repoB = join(dir, 'repo-b');
  mkdirSync(repoA); mkdirSync(repoB);
  const changedKeys: string[] = [];
  const workspaces = new WorkspaceStore({
    configRoot: dir,
    onSessionWorkdirChanged: async () => {},
    push: () => {},
    pickDirectory: async () => null,
  });
  workspaces.projectsAdd({ path: repoA, label: 'Repo A' });
  workspaces.save({ id: 'notes-only', name: 'Notes Only', roots: [] });
  workspaces.save({ id: 'dual-stack', name: 'Dual Stack', roots: [repoA, repoB] });

  const sessionMap = new Map<string, JsonObject>([
    ['t-1', { id: 't-1', title: 'First chat', pinned: false, updatedAt: 100, workdir: repoA, projectRoot: repoA }],
    ['t-2', { id: 't-2', title: 'Second chat', pinned: false, updatedAt: 200, workdir: '' }],
  ]);
  const createdSessions: JsonObject[] = [];
  const sidebarOrganization = createSidebarOrganizationController({
    configRoot: dir,
    workspaces,
    sessions: {
      async listSessions() { return workspaces.decorateSessionRows([...sessionMap.values()]); },
      async setPinned(id, pinned) {
        const cur = sessionMap.get(id);
        if (!cur) throw new Error('missing session');
        cur.pinned = pinned;
        return { ok: true, pinned };
      },
    },
    onPreferencesChanged: key => changedKeys.push(key),
  });

  const baseFixture = fixture('local-tools');
  const toolService = new ThreadToolsService({
    ...baseFixture.deps,
    sidebarOrganization,
    workspaceGroups: () => {
      const listed = object(workspaces.list());
      const groups = Array.isArray(listed.workspaces) ? listed.workspaces : [];
      return groups.map(g => ({ id: String(object(g).id), name: String(object(g).name), roots: (object(g).roots as string[]) ?? [] }));
    },
    sessions: {
      async request() { return page('local', 't-1', true); },
      async listSessions() { return workspaces.decorateSessionRows([...sessionMap.values()]); },
      async listArchivedSessions() { return []; },
      async deliverDelegation() { return successfulDelivery; },
      async newSession(options) {
        const id = `created-ws-${createdSessions.length + 1}`;
        createdSessions.push(object(JSON.parse(JSON.stringify(options)) as Json));
        if (typeof options.workspaceId === 'string' && options.workspaceId) {
          workspaces.bindSession(id, { workspaceId: options.workspaceId, ...(typeof options.workdir === 'string' && options.workdir ? { workdir: options.workdir } : {}) });
        } else if (typeof options.workdir === 'string' && options.workdir) {
          workspaces.bindSession(id, { workdir: options.workdir });
        }
        sessionMap.set(id, { id, title: 'Created', pinned: false, updatedAt: 300, workdir: String(options.workdir ?? '') });
        return { id };
      },
      async forkSession() { throw new Error('unexpected'); },
      async rename() { return null; },
      async setPinned(id, pinned) {
        const cur = sessionMap.get(id);
        if (cur) cur.pinned = pinned;
        return { ok: true, pinned };
      },
      async setArchived() { return { ok: true }; },
      async directory(id) { return workspaces.resolveSessionDirectory(id); },
    },
    projects: async () => workspaces.listUnifiedProjects().map(item => ({
      key: item.id,
      path: item.roots[0] ?? '',
      roots: item.roots,
      label: item.name,
      isGitRepository: false,
    })),
    projectRoots: () => workspaces.listUnifiedProjects().flatMap(item => item.roots),
  });
  services.push(toolService);

  const createdSec = body(await toolService.execute('create_sidebar_section', { name: 'Sprint Focus' }, context()));
  const sectionId = String(object(createdSec.section).id);
  assert.ok(sectionId.length > 0);
  const renamedSec = body(await toolService.execute('rename_sidebar_section', { sectionId, name: 'Active Sprint' }, context()));
  assert.equal(object(renamedSec.section).name, 'Active Sprint');

  body(await toolService.execute('move_thread_to_sidebar_section', { threadId: 't-2', sectionId }, context()));
  body(await toolService.execute('move_project_to_sidebar_section', { projectId: 'ws:notes-only', sectionId: 'pinned' }, context()));
  body(await toolService.execute('move_project_to_sidebar_section', { projectId: 'ws:dual-stack', sectionId }, context()));
  body(await toolService.execute('reorder_sidebar_section', {
    sectionId,
    itemIds: ['project:ws:dual-stack', 'thread:t-2'],
  }, context()));

  const listedProjects = body(await toolService.execute('list_projects', {}, context()));
  const projectEntries = listedProjects.projects as JsonObject[];
  const notesEntry = projectEntries.find(entry => entry.label === 'Notes Only');
  const dualEntry = projectEntries.find(entry => entry.label === 'Dual Stack');
  assert.ok(notesEntry && dualEntry);
  assert.deepEqual(notesEntry!.roots, []);
  assert.equal(notesEntry!.pinned, true);
  assert.deepEqual(dualEntry!.roots, [repoA, repoB]);
  assert.equal(dualEntry!.sectionId, sectionId);

  const createdInZero = body(await toolService.execute('create_thread', {
    target: { type: 'project', projectId: String(notesEntry!.projectId), environment: { type: 'local' } },
    prompt: 'Draft notes',
  }, context()));
  assert.equal(createdSessions[0]?.workspaceId, 'notes-only');
  assert.ok(String(createdInZero.threadId).startsWith('created-ws-'));

  body(await toolService.execute('move_thread_to_project', {
    threadId: 't-2',
    projectId: String(dualEntry!.projectId),
  }, context()));
  assert.equal(workspaces.workspaceId('t-2'), 'dual-stack');

  body(await toolService.execute('update_sidebar_preferences', {
    grouping: { mode: 'folder' },
    sorting: { chats: 'manual', pinned: 'updated_at' },
  }, context()));
  body(await toolService.execute('reorder_sidebar_sections', {
    sectionIds: ['pinned', `custom:${sectionId}`, 'recent', 'projects', 'channels'],
  }, context()));

  const listedWithSidebar = body(await toolService.execute('list_threads', {}, context()));
  const listedT2 = (listedWithSidebar.threads as JsonObject[]).find(item => item.id === 't-2');
  assert.ok(listedT2);
  assert.equal(listedT2!.sectionId, sectionId);
  assert.equal(listedT2!.projectId, String(dualEntry!.projectId));
  assert.equal(object(listedWithSidebar.sidebar).mode, 'folder');
  assert.equal(object(listedWithSidebar.sidebar).sortMode, 'manual');
  assert.equal(object(listedWithSidebar.sidebar).pinnedSortMode, 'updated_at');

  body(await toolService.execute('delete_sidebar_section', { sectionId }, context()));
  assert.equal(sidebarOrganization.snapshot().customSections.length, 0);
  assert.ok(changedKeys.includes('sidebar.preferences'));
});

h.test('create_thread preserves prototype receiver `this` on sessions.newSession across local worktree, local, legacy bot, and remote host paths', async () => {
  // Mirrors production `SessionService` where `newSession` is a class prototype method
  // that accesses `this.directories.run(...)`. Detaching `this.deps.sessions.newSession`
  // before calling it drops `this` in strict mode and throws
  // `TypeError: Cannot read properties of undefined (reading 'directories')`.
  class PrototypeBoundSessions {
    private readonly directories = {
      run: async <T>(paths: () => Promise<string[]>, op: () => Promise<T>): Promise<T> => {
        const resolved = await paths();
        this.leasedPaths.push(resolved);
        return op();
      },
    };
    readonly leasedPaths: string[][] = [];
    readonly created: Array<{ id: string; options: ThreadCreateSessionOptions }> = [];
    readonly delivered: Array<{ targetId: string; request: DelegationDeliveryRequest }> = [];
    private seq = 0;

    constructor(private readonly defaultDir: string) {}

    async request(): Promise<Json> { return page('local', 't-proto', true); }
    async listSessions(): Promise<Json[]> { return []; }
    async listArchivedSessions(): Promise<Json[]> { return []; }
    async deliverDelegation(targetId: string, request: DelegationDeliveryRequest): Promise<DelegationDeliveryResult> {
      this.delivered.push({ targetId, request });
      return successfulDelivery;
    }
    async newSession(options: ThreadCreateSessionOptions): Promise<Json> {
      const id = `proto-session-${++this.seq}`;
      return this.directories.run(
        async () => [options.workdir ?? this.defaultDir],
        async () => {
          options.beforeInit?.(id);
          this.created.push({ id, options });
          return { id };
        },
      );
    }
    async forkSession(): Promise<Json> { throw new Error('Unexpected fork'); }
    async rename(): Promise<null> { return null; }
    async setPinned(): Promise<Json> { return { ok: true }; }
    async setArchived(): Promise<Json> { return { ok: true }; }
    async directory(): Promise<string> { return this.defaultDir; }
  }

  const localRepo = join(root, 'proto-local-repo');
  const localWorktree = join(root, 'proto-local-wt-1');
  const remoteRepo = join(root, 'proto-remote-repo');
  mkdirSync(localRepo, { recursive: true });
  mkdirSync(localWorktree, { recursive: true });
  mkdirSync(remoteRepo, { recursive: true });

  const localSessions = new PrototypeBoundSessions(localRepo);
  const remoteSessions = new PrototypeBoundSessions(remoteRepo);
  const beforeInitCalls: Array<{ botId: string; threadId: string; title?: string }> = [];
  const dispatchedCalls: Array<{ botId: string; threadId: string; workdir?: string }> = [];

  const remoteService = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    sessions: remoteSessions,
    projectRoots: () => [remoteRepo],
    remote: {
      discover: async () => ({
        localHostId: 'device-win',
        hosts: [{ id: 'device-mac', name: 'LocalMac', status: 'online', features: { threadCommunication: 1 } }],
      }),
      request: async () => { throw new Error('Unexpected outbound remote request'); },
    },
  });
  services.push(remoteService);

  const localService = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    sessions: localSessions,
    projectRoots: () => [localRepo],
    createWorktree: async () => ({ ok: true, path: localWorktree, branch: 'wt/test', repoRoot: localRepo }),
    botAttribution: callerId => (callerId === 'bot-home' ? {
      botId: 'bot-dev',
      botName: 'Dev Bot',
      botTone: 'cobalt',
      botGlyph: 'code',
      homeSessionId: 'bot-home',
    } : null),
    botStandingRulesProvenanceLines: () => ['Local drafting: Act directly'],
    onBeforeBotWorkerInit: (botId, threadId, title) => {
      beforeInitCalls.push({ botId, threadId, title });
    },
    onBotThreadDispatched: (botId, info) => {
      dispatchedCalls.push({ botId, threadId: info.threadId, workdir: info.workdir });
    },
    remote: {
      discover: async () => ({
        localHostId: 'device-mac',
        hosts: [{ id: 'device-win', name: 'HomeWindows', status: 'online', features: { threadCommunication: 1 } }],
      }),
      request: async (hostId, operation, args, callerThreadId, signal) => {
        assert.equal(hostId, 'device-win');
        return remoteService.receiveRemote(operation, {
          caller: { hostId: 'device-mac', threadId: callerThreadId },
          requestId: `proto-req-${Date.now()}-${Math.random()}`,
          arguments: clone(args),
        }, { accountId: 'acct-proto', localHostId: 'device-win', signal, assertCurrent: () => {} });
      },
    },
  });
  services.push(localService);

  // 1. Bot-attributed local worktree target (invokes `beforeInit` + `this.directories.run`).
  const wtRes = body(await localService.execute('create_thread', {
    target: { type: 'project', projectId: JSON.stringify(['local', localRepo]), environment: { type: 'worktree' } },
    title: 'Worktree worker',
    prompt: 'Implement fix in isolated worktree',
  }, context({ sessionId: 'bot-home' })));
  assert.equal(wtRes.ok, true);
  assert.equal(wtRes.threadId, 'proto-session-1');
  assert.deepEqual(beforeInitCalls, [{ botId: 'bot-dev', threadId: 'proto-session-1', title: 'Worktree worker' }]);
  assert.deepEqual(dispatchedCalls, [{ botId: 'bot-dev', threadId: 'proto-session-1', workdir: localWorktree }]);
  assert.deepEqual(localSessions.leasedPaths[0], [localWorktree]);

  // 2. Plain local target without Bot attribution (regular chat caller).
  const localRes = body(await localService.execute('create_thread', {
    target: { type: 'project', projectId: JSON.stringify(['local', localRepo]), environment: { type: 'local' } },
    title: 'Plain local worker',
    prompt: 'Inspect repository',
  }, context({ sessionId: 'regular-chat' })));
  assert.equal(localRes.ok, true);
  assert.equal(localRes.threadId, 'proto-session-2');
  assert.deepEqual(localSessions.leasedPaths[1], [localRepo]);

  // 3. Bot-attributed local target with minimal/legacy wiring (no `onBeforeBotWorkerInit` or standing rules).
  const legacySessions = new PrototypeBoundSessions(localRepo);
  const legacyService = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    sessions: legacySessions,
    projectRoots: () => [localRepo],
    botAttribution: () => ({ botId: 'bot-legacy', botName: 'Legacy Bot', botTone: 'cobalt', botGlyph: 'code' }),
  });
  services.push(legacyService);
  const legacyRes = body(await legacyService.execute('create_thread', {
    target: { type: 'project', projectId: JSON.stringify(['local', localRepo]), environment: { type: 'local' } },
    prompt: 'Run legacy check',
  }, context({ sessionId: 'legacy-home' })));
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.threadId, 'proto-session-1');
  assert.deepEqual(legacySessions.leasedPaths[0], [localRepo]);

  // 4. Remote host target (`environment: { type: 'local' }`) where the remote host also uses `PrototypeBoundSessions`.
  const remoteRes = body(await localService.execute('create_thread', {
    target: { type: 'project', projectId: JSON.stringify(['device-win', remoteRepo]), environment: { type: 'local' } },
    title: 'Remote Windows worker',
    prompt: 'Run remote verification',
  }, context({ sessionId: 'bot-home' })));
  assert.equal(remoteRes.ok, true);
  assert.equal(remoteRes.hostId, 'device-win');
  assert.equal(remoteRes.threadId, 'proto-session-1');
  assert.deepEqual(remoteSessions.leasedPaths[0], [remoteRepo]);
});

h.test('continue_thread resumes locally and remotely without user bubbles, formats lightweight notices, re-arms Bot tracking, and enforces cross-model approval', async () => {
  const localContinuedCalls: Array<{ targetId: string; request: JsonObject }> = [];
  const remoteContinuedCalls: Array<{ targetId: string; request: JsonObject }> = [];
  const botContinuedCalls: Array<{ botId: string; info: JsonObject }> = [];
  const authChecks: Array<JsonObject> = [];
  let blockCrossModel = false;

  const makeContinueSessions = (log: Array<{ targetId: string; request: JsonObject }>) => ({
    request: async () => ({ thread: { id: 'worker-1', turns: [] } }),
    listSessions: async () => [],
    listArchivedSessions: async () => [],
    deliverDelegation: async () => {
      throw new Error('continue_thread must never call deliverDelegation');
    },
    continueDelegation: async (targetId: string, request: Record<string, unknown>) => {
      log.push({ targetId, request: request as unknown as JsonObject });
      const onAdmitted = request.onAdmitted as ((aliases?: readonly string[]) => void) | undefined;
      if (typeof onAdmitted === 'function') {
        onAdmitted(['turn-resumed-1']);
      }
      return { ok: true as const, route: 'continued' as const, overridesApplied: Boolean(request.model || request.thinkingLevel), archived: false };
    },
    newSession: async () => ({ id: 'unused' }),
    forkSession: async () => ({ id: 'unused' }),
    rename: async () => null,
    setPinned: async () => ({ ok: true }),
    setArchived: async () => ({ ok: true }),
    directory: async () => '/tmp/worker-repo',
  });

  const remoteService = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    isChineseLocale: () => true,
    sessions: makeContinueSessions(remoteContinuedCalls) as never,
  });
  services.push(remoteService);

  const localService = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    isChineseLocale: () => true,
    sessions: makeContinueSessions(localContinuedCalls) as never,
    botAttribution: caller => caller === 'bot-home'
      ? { botId: 'bot-media', botName: '内容与自媒体 Bot', botTone: 'emerald', botGlyph: 'sparkles' }
      : null,
    authorizeBotModelOverride: info => {
      authChecks.push(info as unknown as JsonObject);
      if (blockCrossModel) throw new Error('Safety floor blocked (continue_thread): approval required');
    },
    onBotThreadContinued: (botId, info) => {
      botContinuedCalls.push({ botId, info: info as unknown as JsonObject });
      return true;
    },
    remote: {
      discover: async () => ({
        localHostId: 'device-mac',
        hosts: [{ id: 'device-win', name: 'HomeWindows', status: 'online', features: { threadCommunication: 1 } }],
      }),
      request: async (hostId, operation, args, callerThreadId, signal) => {
        assert.equal(hostId, 'device-win');
        return remoteService.receiveRemote(operation, {
          caller: { hostId: 'device-mac', threadId: callerThreadId },
          requestId: 'fixed-continue-req-1',
          arguments: clone(args),
        }, { accountId: 'acct-cont', localHostId: 'device-win', signal, assertCurrent: () => {} });
      },
    },
  });
  services.push(localService);

  // 1. Local model-switch continuation formats zh notice, never calls deliverDelegation, and arms Bot wakeup.
  const localModelRes = body(await localService.execute('continue_thread', {
    threadId: 'worker-local-1',
    model: 'antigravity:gemini-4-neon-xhigh',
    thinking: 'high',
  }, context({ sessionId: 'bot-home' })));
  assert.equal(localModelRes.ok, true);
  assert.equal(localModelRes.continued, true);
  assert.equal(localModelRes.overridesApplied, true);
  assert.equal(localModelRes.transcriptNotice, '已由内容与自媒体 Bot切换为 antigravity:gemini-4-neon-xhigh 并继续');
  assert.equal(localContinuedCalls.length, 1);
  assert.equal(localContinuedCalls[0]!.request.model, 'antigravity:gemini-4-neon-xhigh');
  assert.equal(localContinuedCalls[0]!.request.transcriptNotice, '已由内容与自媒体 Bot切换为 antigravity:gemini-4-neon-xhigh 并继续');
  assert.equal(authChecks.length, 1);
  assert.equal(authChecks[0]!.toolName, 'continue_thread');
  assert.equal(botContinuedCalls.length, 1);
  assert.equal(botContinuedCalls[0]!.botId, 'bot-media');

  // 2. Local retry continuation without model change omits model override and writes retry notice.
  const retryRes = body(await localService.execute('continue_thread', {
    threadId: 'worker-local-1',
  }, context({ sessionId: 'bot-home' })));
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.transcriptNotice, '已由内容与自媒体 Bot重试继续');
  assert.equal(localContinuedCalls[1]!.request.model, undefined);

  // 3. Cross-model safety floor blocks unauthorized local AND remote model switches on continue_thread.
  blockCrossModel = true;
  const blockedLocal = await localService.execute('continue_thread', {
    threadId: 'worker-local-1',
    model: 'codex:gpt-5.4',
  }, context({ sessionId: 'bot-home' }));
  assert.equal(object(blockedLocal).success, false);
  const blockedRemote = await localService.execute('continue_thread', {
    threadId: 'worker-remote-1',
    hostId: 'device-win',
    model: 'codex:gpt-5.4',
  }, context({ sessionId: 'bot-home' }));
  assert.equal(object(blockedRemote).success, false);
  assert.equal(remoteContinuedCalls.length, 0);

  // 4. Approved remote continue_thread succeeds, formats notice with senderName, and deduplicates by requestId.
  blockCrossModel = false;
  const remoteContRes = body(await localService.execute('continue_thread', {
    threadId: 'worker-remote-1',
    hostId: 'device-win',
    model: 'antigravity:gemini-4-neon-xhigh',
  }, context({ sessionId: 'bot-home' })));
  assert.equal(remoteContRes.ok, true);
  assert.equal(remoteContRes.continued, true);
  assert.equal(remoteContRes.hostId, 'device-win');
  assert.equal(remoteContRes.transcriptNotice, '已由内容与自媒体 Bot切换为 antigravity:gemini-4-neon-xhigh 并继续');
  assert.equal(remoteContinuedCalls.length, 1);

  // Same requestId replay returns cached response without executing a second continuation.
  const replayRes = await remoteService.receiveRemote('continue_thread', {
    caller: { hostId: 'device-mac', threadId: 'bot-home' },
    requestId: 'fixed-continue-req-1',
    arguments: {
      threadId: 'worker-remote-1',
      model: 'antigravity:gemini-4-neon-xhigh',
      senderName: '内容与自媒体 Bot',
    },
  }, { accountId: 'acct-cont', localHostId: 'device-win', signal: new AbortController().signal, assertCurrent: () => {} });
  assert.equal(replayRes.ok, true);
  assert.equal(remoteContinuedCalls.length, 1, 'idempotency cache prevents duplicate remote continuation');
});

h.test('create_thread and fork_thread roll back newly created worktrees, empty sessions, and pending Bot ownership on cancellation or pre-delivery failure', async () => {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'klaus-thread-rollback-'));
  const rawProfile = join(isolatedRoot, 'profile');
  mkdirSync(rawProfile, { recursive: true });
  const configRoot = realpathSync(rawProfile);
  const repo = join(isolatedRoot, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), 'baseline\n');

  const workspaces = new WorkspaceStore({
    configRoot,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
  const git = new GitService({
    workspaces,
    openPath: async () => {},
    revealPath: () => {},
    sideQuestion: async () => ({ response: '' }),
    push: () => {},
    processOptions: {
      env: {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CEILING_DIRECTORIES: isolatedRoot,
      },
    },
  });
  const worktrees = new WorktreeService({
    git,
    workspaces,
    openPath: async () => {},
    beforeRemove: async () => {},
    onRemoved: path => {
      for (const sessionId of workspaces.sessionsInDirectory(path)) {
        workspaces.forgetSession(sessionId);
      }
    },
  });

  const liveSessions = new Map<string, { id: string; cwd: string; title?: string }>();
  const deletedSessionIds: string[] = [];
  const rollbackLogs: Array<Record<string, unknown>> = [];
  let nextId = 1;
  let newSessionHook: ((id: string) => Promise<void> | void) | undefined;
  let deliverHook: ((targetId: string, request: DelegationDeliveryRequest) => Promise<DelegationDeliveryResult>) | undefined;
  let setWorkdirHook: ((payload: JsonObject) => Promise<Json>) | undefined;

  const bots = new BotsService({
    configRoot,
    projectRoots: () => [repo],
    sessions: {
      async newSession(options) {
        const id = `bot-home-${nextId++}`;
        const cwd = options?.localWorkdir ?? repo;
        liveSessions.set(id, { id, cwd, title: options?.title });
        workspaces.bindSession(id, { workdir: cwd });
        return { id };
      },
      async rename() { return null; },
      async retireSession(id) {
        liveSessions.delete(id);
        workspaces.forgetSession(id);
        return null;
      },
      async deliverDelegation() {
        return { ok: true, route: 'turn', archived: false, overridesApplied: false };
      },
    },
  });

  try {
    assert.equal(object(await git.init({ workdir: repo })).ok, true);
    for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgSign', 'false']]) {
      assert.equal((await git.process.run(repo, ['config', key!, value!])).code, 0);
    }
    const canonicalRepo = realpathSync(repo);
    const bot = bots.get('default')!;
    const { sessionId: botHomeId } = await bots.ensureHomeSession(bot.id);

    // Pre-existing healthy worktree and session that rollback must never touch.
    const untouchedWt = object(await worktrees.create({ workdir: canonicalRepo }));
    assert.equal(untouchedWt.ok, true);
    const untouchedWorktreePath = String(untouchedWt.path);
    liveSessions.set('existing-healthy-worker', { id: 'existing-healthy-worker', cwd: untouchedWorktreePath, title: 'Healthy' });
    workspaces.bindSession('existing-healthy-worker', { workdir: untouchedWorktreePath });

    let createWorktreeHook: ((payload: JsonObject, assertCurrent?: () => void, signal?: AbortSignal) => Promise<Json>) | undefined;
    const threadTools = new ThreadToolsService({
      enabled: () => true,
      isPrivateThread: () => false,
      projectRoots: () => [canonicalRepo],
      projects: async () => [{ path: canonicalRepo, isGitRepository: true }],
      botAttribution: callerId => bots.attributionForCaller(callerId),
      botStandingRulesProvenanceLines: botId => bots.standingRulesProvenanceLinesForBot(botId),
      onBeforeBotWorkerInit: (botId, threadId, title) => bots.registerPendingWorkerSession(botId, threadId, title),
      onBotThreadDispatched: (botId, info) => bots.recordDispatchedThread(botId, info),
      createWorktree: (payload, assertCurrent, signal) =>
        createWorktreeHook ? createWorktreeHook(payload, assertCurrent, signal) : worktrees.create(payload, assertCurrent, signal),
      removeWorktree: payload => worktrees.remove(payload),
      setWorkdir: payload => setWorkdirHook ? setWorkdirHook(payload) : Promise.resolve(workspaces.setWorkdir(payload)),
      log: (_kind, detail) => {
        try { rollbackLogs.push(JSON.parse(detail) as Record<string, unknown>); } catch { /* ignore non-json */ }
      },
      sessions: {
        request: async () => ({ thread: { id: botHomeId, turns: [] } }),
        listSessions: async () => [...liveSessions.values()],
        listArchivedSessions: async () => [],
        newSession: async options => {
          const id = `spawned-worker-${nextId++}`;
          options.beforeInit?.(id);
          const cwd = options.workdir ?? canonicalRepo;
          liveSessions.set(id, { id, cwd, title: options.title });
          workspaces.bindSession(id, { workdir: cwd, projectRoot: options.projectRoot });
          await newSessionHook?.(id);
          return { id };
        },
        forkSession: async source => {
          const id = `forked-worker-${nextId++}`;
          const sourceDir = liveSessions.get(source)?.cwd ?? canonicalRepo;
          liveSessions.set(id, { id, cwd: sourceDir });
          workspaces.bindSession(id, { workdir: sourceDir });
          return { id };
        },
        deleteSession: async id => {
          deletedSessionIds.push(id);
          liveSessions.delete(id);
          workspaces.forgetSession(id);
          return { ok: true };
        },
        deliverDelegation: async (targetId, request) => {
          if (deliverHook) return deliverHook(targetId, request);
          return { ok: true, route: 'turn', archived: false, overridesApplied: false };
        },
        rename: async () => null,
        setPinned: async () => ({ ok: true }),
        setArchived: async () => ({ ok: true }),
        directory: async id => liveSessions.get(id)?.cwd ?? canonicalRepo,
      },
    });
    services.push(threadTools);

    const projectTarget = {
      type: 'project',
      projectId: JSON.stringify(['local', canonicalRepo]),
      environment: { type: 'worktree' },
    };
    const originCount = () => Number(
      withSettingsDb(configRoot, db => db.prepare('SELECT COUNT(*) AS count FROM managed_worktree_origins').get()?.count ?? 0),
    );
    const existsOnDisk = (targetPath: string) => {
      try { realpathSync(targetPath); return true; } catch { return false; }
    };

    // Case 1: `createWorktree` finishes slowly after caller already aborted -> rolls back worktree and never creates an empty session.
    const slowCreateAbort = new AbortController();
    let lateCreatedPath = '';
    let newSessionCalledOnSlowCreate = false;
    createWorktreeHook = async payload => {
      const created = object(await worktrees.create(payload));
      lateCreatedPath = String(created.path);
      slowCreateAbort.abort();
      return created;
    };
    newSessionHook = () => { newSessionCalledOnSlowCreate = true; };
    const case1 = object(await threadTools.execute('create_thread', {
      target: projectTarget,
      title: 'Aborted during slow worktree create',
      prompt: 'Should never create session',
    }, {
      sessionId: botHomeId,
      unattended: false,
      signal: slowCreateAbort.signal,
      assertCurrent: () => slowCreateAbort.signal.throwIfAborted(),
    }));
    assert.equal(case1.success, false);
    assert.equal(newSessionCalledOnSlowCreate, false, 'newSession must not run when aborted after slow createWorktree');
    assert.ok(lateCreatedPath.length > 0);
    assert.equal(existsOnDisk(lateCreatedPath), false, 'late worktree rolled back from disk');
    assert.equal(originCount(), 1, 'only the pre-existing healthy worktree origin remains');
    createWorktreeHook = undefined;
    newSessionHook = undefined;

    // Case 1b: `create_thread` queued behind a slow repository mutation exits immediately on abort without creating worktree or session.
    const unlockRepo = deferred<void>();
    let lockHeld = false;
    const blockingMutation = git.withRepositoryMutation(canonicalRepo, async () => {
      lockHeld = true;
      await unlockRepo.promise;
      return { ok: true };
    });
    await waitFor(() => lockHeld, 1000, 'repository lock held');
    const queuedAbort = new AbortController();
    const queuedExecution = threadTools.execute('create_thread', {
      target: projectTarget,
      title: 'Queued behind slow mutation',
      prompt: 'Abort while queued',
    }, {
      sessionId: botHomeId,
      unattended: false,
      signal: queuedAbort.signal,
      assertCurrent: () => queuedAbort.signal.throwIfAborted(),
    });
    await nextTick();
    queuedAbort.abort();
    const queuedResult = object(await bounded(queuedExecution, 500));
    assert.equal(queuedResult.success, false, 'aborted create_thread settles before blocking mutation releases');
    unlockRepo.resolve();
    await blockingMutation;
    assert.equal(originCount(), 1, 'queued abort created no worktree');

    // Case 2a: Abort occurs right after `newSession` returns and before `deliverDelegation` runs ->
    // deletes empty session, clears `bots.workerOwnerBySession`, and removes newly created worktree.
    const postSessionAbort = new AbortController();
    let abortedWorkerId = '';
    let abortedWorkerDir = '';
    let deliverCalledAfterAbort = false;
    newSessionHook = id => {
      abortedWorkerId = id;
      abortedWorkerDir = liveSessions.get(id)!.cwd;
      // Verify pending Bot pre-registration was active during `newSession`.
      assert.equal(bots.workerBotForSession(id)?.id, bot.id);
      postSessionAbort.abort();
    };
    deliverHook = async () => {
      deliverCalledAfterAbort = true;
      return { ok: true, route: 'turn', archived: false, overridesApplied: false };
    };
    const case2a = object(await threadTools.execute('create_thread', {
      target: projectTarget,
      title: 'Aborted after newSession',
      prompt: 'Never delivered',
    }, {
      sessionId: botHomeId,
      unattended: false,
      signal: postSessionAbort.signal,
      assertCurrent: () => postSessionAbort.signal.throwIfAborted(),
    }));
    assert.equal(case2a.success, false);
    assert.equal(deliverCalledAfterAbort, false, 'deliverDelegation skipped after post-newSession abort');
    assert.ok(deletedSessionIds.includes(abortedWorkerId), 'empty session deleted on abort');
    assert.equal(liveSessions.has(abortedWorkerId), false);
    assert.equal(bots.workerBotForSession(abortedWorkerId), null, 'workerOwnerBySession pre-registration cleaned up');
    assert.equal(existsOnDisk(abortedWorkerDir), false, 'newly created worktree removed on post-newSession abort');
    assert.equal(originCount(), 1, 'only healthy worktree remains');
    newSessionHook = undefined;

    // Case 2b: `deliverDelegation` throws an exception -> rolls back empty session, pending Bot ownership, and worktree without masking error.
    let failedDeliveryWorkerId = '';
    let failedDeliveryDir = '';
    newSessionHook = id => {
      failedDeliveryWorkerId = id;
      failedDeliveryDir = liveSessions.get(id)!.cwd;
      assert.equal(bots.workerBotForSession(id)?.id, bot.id);
    };
    deliverHook = async () => {
      throw new Error('simulated initial delivery crash');
    };
    const case2bText = responseText(await threadTools.execute('create_thread', {
      target: projectTarget,
      title: 'Delivery throws',
      prompt: 'Crash before turn starts',
    }, context({ sessionId: botHomeId })), false);
    assert.match(case2bText, /simulated initial delivery crash/);
    assert.ok(deletedSessionIds.includes(failedDeliveryWorkerId), 'empty session deleted when deliverDelegation throws');
    assert.equal(bots.workerBotForSession(failedDeliveryWorkerId), null, 'workerOwnerBySession cleaned when deliverDelegation throws');
    assert.equal(existsOnDisk(failedDeliveryDir), false, 'newly created worktree removed when deliverDelegation throws');
    assert.equal(originCount(), 1);
    assert.ok(rollbackLogs.some(entry => entry.event === 'create-thread-rollback'), 'structured rollback log recorded');
    newSessionHook = undefined;
    deliverHook = undefined;

    // Case 3: `fork_thread` in worktree mode rolls back both the forked session and new worktree if rebinding fails.
    setWorkdirHook = async () => ({ error: 'rebind denied' });
    const forkFailText = responseText(await threadTools.execute('fork_thread', {
      threadId: 'existing-healthy-worker',
      environment: { type: 'worktree' },
    }, context({ sessionId: botHomeId })), false);
    assert.match(forkFailText, /rebind denied/);
    assert.equal(originCount(), 1, 'fork_thread rollback removed newly created worktree');
    setWorkdirHook = undefined;

    // Pre-existing healthy worktree and session remain completely untouched.
    assert.equal(existsOnDisk(untouchedWorktreePath), true);
    assert.equal(liveSessions.has('existing-healthy-worker'), true);
  } finally {
    await bots.close();
    worktrees.close();
    await git.close();
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
});

h.test('create_thread distinguishes 120s timeout rollback receipts (clean vs residual) from user cancellation, including through DynamicTools', async () => {
  const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'klaus-p2-timeout-vs-cancel-')));
  const configRoot = join(isolatedRoot, 'config');
  const repoDir = join(isolatedRoot, 'repo');
  mkdirSync(configRoot, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# timeout fixture\n', 'utf8');

  const workspaces = new WorkspaceStore({
    configRoot,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
  const git = new GitService({
    workspaces,
    openPath: async () => {},
    revealPath: () => {},
    sideQuestion: async () => ({ response: '' }),
    push: () => {},
    processOptions: {
      env: {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CEILING_DIRECTORIES: isolatedRoot,
      },
    },
  });
  assert.equal(object(await git.init({ workdir: repoDir })).ok, true);
  for (const [key, val] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgSign', 'false']]) {
    assert.equal((await git.process.run(repoDir, ['config', key!, val!])).code, 0);
  }

  const worktrees = new WorktreeService({
    git,
    workspaces,
    openPath: async () => {},
    beforeRemove: async () => {},
    onRemoved: () => {},
  });
  const liveSessions = new Map<string, { id: string; cwd: string }>();
  let nextSessionSeq = 0;
  let deliverHook: ((targetId: string, signal: AbortSignal) => Promise<DelegationDeliveryResult>) | undefined;
  let removeWorktreeOverride: ((payload: JsonObject) => Promise<Json>) | undefined;
  const residualWorktreesToClean: string[] = [];

  const bots = new BotsService({
    configRoot,
    projectRoots: () => [repoDir],
    sessions: {
      newSession: async options => {
        const id = `session-${++nextSessionSeq}`;
        const cwd = options?.localWorkdir ?? repoDir;
        liveSessions.set(id, { id, cwd });
        workspaces.bindSession(id, { workdir: cwd });
        options?.beforeInit?.(id);
        return { id };
      },
      rename: async () => null,
      retireSession: async id => {
        liveSessions.delete(id);
        workspaces.forgetSession(id);
        return null;
      },
      deliverDelegation: async () => successfulDelivery,
    },
  });
  const bot = bots.get('default')!;
  const { sessionId: botHomeId } = await bots.ensureHomeSession(bot.id);
  workspaces.bindSession(botHomeId, { workdir: repoDir });

  let activeSignalForDeliver: AbortSignal = new AbortController().signal;
  const threadTools = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    projectRoots: () => [repoDir],
    projects: async () => [{ path: repoDir, label: 'repo', isGitRepository: true }],
    createWorktree: (payload, assertCurrent, signal) => worktrees.create(payload, assertCurrent, signal),
    removeWorktree: payload => removeWorktreeOverride ? removeWorktreeOverride(payload) : worktrees.remove(payload),
    botAttribution: callerId => bots.attributionForCaller(callerId),
    onBeforeBotWorkerInit: (botId, threadId, title) => bots.registerPendingWorkerSession(botId, threadId, title),
    onBotThreadDispatched: (botId, info) => bots.recordDispatchedThread(botId, info),
    sessions: {
      request: async () => ({ turns: [] }),
      listSessions: async () => [...liveSessions.values()],
      listArchivedSessions: async () => [],
      newSession: async (options: ThreadCreateSessionOptions) => {
        const id = `worker-${++nextSessionSeq}`;
        const cwd = options.workdir ?? repoDir;
        liveSessions.set(id, { id, cwd });
        workspaces.bindSession(id, { workdir: cwd, ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}) });
        options.beforeInit?.(id);
        return { id };
      },
      deleteSession: async id => {
        liveSessions.delete(id);
        workspaces.forgetSession(id);
        return { ok: true };
      },
      deliverDelegation: async targetId => {
        if (deliverHook) return deliverHook(targetId, activeSignalForDeliver);
        return successfulDelivery;
      },
      forkSession: async () => { throw new Error('unused'); },
      rename: async () => null,
      setPinned: async () => ({ ok: true }),
      setArchived: async () => ({ ok: true }),
      directory: async id => liveSessions.get(id)?.cwd ?? repoDir,
    },
  });
  services.push(threadTools);

  const originCount = (): number => withSettingsDb(configRoot, db => {
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM managed_worktree_origins').get() as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  });
  const projectTarget = {
    type: 'project',
    projectId: JSON.stringify(['local', repoDir]),
    environment: { type: 'worktree' },
  };

  try {
    // 1. 120s timeout after partial creation rolls back cleanly and emits actionable 120s clean-rollback message.
    const timeoutController = new AbortController();
    activeSignalForDeliver = timeoutController.signal;
    deliverHook = async () => {
      timeoutController.abort(new DynamicToolAbortError(
        'The host tool "create_thread" timed out after 120s (120000ms).',
        { kind: 'timeout', source: 'timeout', toolName: 'create_thread', timeoutMs: 120_000 },
      ));
      timeoutController.signal.throwIfAborted();
      return successfulDelivery;
    };
    const cleanTimeoutRaw = object(await threadTools.execute('create_thread', {
      target: projectTarget,
      title: '120s clean timeout',
      prompt: 'Simulate 120s timeout right before initial turn starts',
    }, context({
      sessionId: botHomeId,
      signal: timeoutController.signal,
      assertCurrent: () => timeoutController.signal.throwIfAborted(),
    })));
    const cleanTimeoutText = responseText(cleanTimeoutRaw, false);
    assert.match(cleanTimeoutText, /create_thread exceeded the 120s \(120000ms\) timeout threshold and was rolled back cleanly/);
    assert.match(cleanTimeoutText, /no conversation or worktree was left behind/);
    assert.deepEqual(cleanTimeoutRaw.abortReason, {
      kind: 'timeout',
      source: 'timeout',
      toolName: 'create_thread',
      timeoutMs: 120_000,
    });
    assert.equal(originCount(), 0, 'worktree rolled back cleanly on 120s timeout');
    assert.equal([...liveSessions.keys()].filter(id => id.startsWith('worker-')).length, 0, 'empty session rolled back cleanly');

    // 2. Upstream user cancellation preserves cancellation copy and structured cancelled reason.
    const userCancelController = new AbortController();
    activeSignalForDeliver = userCancelController.signal;
    deliverHook = async () => {
      userCancelController.abort(new DynamicToolAbortError(
        'The host tool was cancelled by the caller.',
        { kind: 'cancelled', source: 'parent_signal', toolName: 'create_thread' },
      ));
      userCancelController.signal.throwIfAborted();
      return successfulDelivery;
    };
    const userCancelRaw = object(await threadTools.execute('create_thread', {
      target: projectTarget,
      title: 'User cancelled',
      prompt: 'Simulate user stop during thread creation',
    }, context({
      sessionId: botHomeId,
      signal: userCancelController.signal,
      assertCurrent: () => userCancelController.signal.throwIfAborted(),
    })));
    const userCancelText = responseText(userCancelRaw, false);
    assert.equal(userCancelText, 'The create_thread call was cancelled; no conversation or worktree was left behind.');
    assert.deepEqual(userCancelRaw.abortReason, {
      kind: 'cancelled',
      source: 'parent_signal',
      toolName: 'create_thread',
    });
    assert.equal(originCount(), 0);

    // 3. 120s timeout with failed worktree rollback explicitly lists residual resources and warns against blind retry.
    const residualTimeoutController = new AbortController();
    activeSignalForDeliver = residualTimeoutController.signal;
    removeWorktreeOverride = async payload => {
      residualWorktreesToClean.push(String(payload.path));
      return { ok: false, error: 'simulated EBUSY on worktree' };
    };
    deliverHook = async () => {
      residualTimeoutController.abort(new DynamicToolAbortError(
        'The host tool "create_thread" timed out after 120s (120000ms).',
        { kind: 'timeout', source: 'timeout', toolName: 'create_thread', timeoutMs: 120_000 },
      ));
      residualTimeoutController.signal.throwIfAborted();
      return successfulDelivery;
    };
    const residualTimeoutRaw = object(await threadTools.execute('create_thread', {
      target: projectTarget,
      title: 'Residual timeout',
      prompt: 'Simulate rollback failure on timeout',
    }, context({
      sessionId: botHomeId,
      signal: residualTimeoutController.signal,
      assertCurrent: () => residualTimeoutController.signal.throwIfAborted(),
    })));
    const residualTimeoutText = responseText(residualTimeoutRaw, false);
    assert.match(residualTimeoutText, /create_thread exceeded the 120s \(120000ms\) timeout threshold, and automatic rollback left residual resource\(s\):/);
    assert.match(residualTimeoutText, /worktree ".*" \(simulated EBUSY on worktree\)/);
    assert.match(residualTimeoutText, /Do not blindly retry create_thread/);
    removeWorktreeOverride = undefined;
    for (const leftover of residualWorktreesToClean.splice(0)) {
      await worktrees.remove({ path: leftover });
    }
    assert.equal(originCount(), 0);

    // 4. End-to-end through DynamicTools + registerThreadTools: real timer expiration triggers atomic rollback within grace window.
    const dynamicReplies: JsonObject[] = [];
    const dynamic = new DynamicTools({
      request: async (_method, params) => {
        dynamicReplies.push(params);
        return {};
      },
      knownSession: id => id === 'engine-bot-home',
      log: () => {},
    });
    registerThreadTools({
      register(spec, handler, options) {
        const name = String(object(spec).name);
        dynamic.register(spec, handler, {
          ...options,
          ...(name === 'create_thread' ? { timeoutMs: 90 } : {}),
        });
      },
    }, threadTools, (_engineId, signal) => {
      activeSignalForDeliver = signal;
      return context({
        sessionId: botHomeId,
        signal,
        assertCurrent: () => signal.throwIfAborted(),
      });
    });
    deliverHook = async (_targetId, signal) => new Promise<DelegationDeliveryResult>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    });
    dynamic.receive({
      type: 'sessionEvent',
      params: {
        sessionId: 'engine-bot-home',
        event: {
          dynamicToolCall: {
            callId: 'e2e-timeout-1',
            turnId: 'turn-timeout-1',
            namespace: 'threads',
            tool: 'create_thread',
            arguments: {
              target: projectTarget,
              title: 'E2E timer timeout',
              prompt: 'Hangs in deliverDelegation until DynamicTools timer fires',
            },
          },
        },
      },
    });
    await waitFor(() => dynamicReplies.length === 1, 3_000, 'DynamicTools resolved timed-out create_thread after rollback');
    const e2eResponse = object(dynamicReplies[0]!.response);
    const e2eText = responseText(e2eResponse, false);
    assert.match(e2eText, /create_thread exceeded the 90ms \(90ms\) timeout threshold and was rolled back cleanly: no conversation or worktree was left behind/);
    assert.deepEqual(e2eResponse.abortReason, {
      kind: 'timeout',
      source: 'timeout',
      toolName: 'create_thread',
      timeoutMs: 90,
    });
    assert.equal(originCount(), 0, 'E2E DynamicTools timeout left zero worktrees');
    assert.equal([...liveSessions.keys()].filter(id => id.startsWith('worker-')).length, 0, 'E2E DynamicTools timeout left zero sessions');
    await dynamic.close();
  } finally {
    removeWorktreeOverride = undefined;
    for (const leftover of residualWorktreesToClean.splice(0)) {
      await worktrees.remove({ path: leftover }).catch(() => {});
    }
    await bots.close();
    worktrees.close();
    await git.close();
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
});

h.test('create_thread deduplicates identical short-window calls from the same parent session without blocking distinct parallel dispatches', async () => {
  const isolatedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'klaus-p2-create-dedup-')));
  const configRoot = join(isolatedRoot, 'config');
  const repoDir = join(isolatedRoot, 'repo');
  const attachmentA = join(isolatedRoot, 'spec-a.txt');
  const attachmentB = join(isolatedRoot, 'spec-b.txt');
  mkdirSync(configRoot, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# dedup fixture\n', 'utf8');
  writeFileSync(attachmentA, 'spec A\n', 'utf8');
  writeFileSync(attachmentB, 'spec B\n', 'utf8');

  const workspaces = new WorkspaceStore({
    configRoot,
    push: () => {},
    onSessionWorkdirChanged: () => {},
    pickDirectory: async () => null,
  });
  const attachments = new AttachmentService({
    configRoot,
    withDirectoryOperation: async (_paths: unknown, op: () => Promise<unknown>) => op(),
  } as any);
  const git = new GitService({
    workspaces,
    openPath: async () => {},
    revealPath: () => {},
    sideQuestion: async () => ({ response: '' }),
    push: () => {},
    processOptions: {
      env: {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CEILING_DIRECTORIES: isolatedRoot,
      },
    },
  });
  assert.equal(object(await git.init({ workdir: repoDir })).ok, true);
  for (const [key, val] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgSign', 'false']]) {
    assert.equal((await git.process.run(repoDir, ['config', key!, val!])).code, 0);
  }

  const worktrees = new WorktreeService({
    git,
    workspaces,
    openPath: async () => {},
    beforeRemove: async () => {},
    onRemoved: () => {},
  });
  const createdSessions: Array<{ id: string; cwd: string; title?: string }> = [];
  let deliverDelayMs = 25;
  let shouldFailNextDeliver = false;
  let nowMs = 1_000_000;

  const threadTools = new ThreadToolsService({
    enabled: () => true,
    isPrivateThread: () => false,
    now: () => nowMs,
    createThreadDedupWindowMs: 15_000,
    stageAttachment: (path, baseDir) => attachments.stageDelegatedFile(path, baseDir),
    projectRoots: () => [repoDir],
    projects: async () => [{ path: repoDir, label: 'repo', isGitRepository: true }],
    createWorktree: (payload, assertCurrent, signal) => worktrees.create(payload, assertCurrent, signal),
    removeWorktree: payload => worktrees.remove(payload),
    sessions: {
      request: async () => ({ turns: [] }),
      listSessions: async () => [...createdSessions],
      listArchivedSessions: async () => [],
      newSession: async (options: ThreadCreateSessionOptions) => {
        const id = `dedup-worker-${createdSessions.length + 1}`;
        const cwd = options.workdir ?? repoDir;
        createdSessions.push({ id, cwd, ...(options.title ? { title: options.title } : {}) });
        workspaces.bindSession(id, { workdir: cwd, ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}) });
        return { id };
      },
      deleteSession: async id => {
        const idx = createdSessions.findIndex(item => item.id === id);
        if (idx >= 0) createdSessions.splice(idx, 1);
        workspaces.forgetSession(id);
        return { ok: true };
      },
      deliverDelegation: async () => {
        if (deliverDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, deliverDelayMs));
        }
        if (shouldFailNextDeliver) {
          shouldFailNextDeliver = false;
          throw new Error('transient delivery failure');
        }
        return successfulDelivery;
      },
      forkSession: async () => { throw new Error('unused'); },
      rename: async () => null,
      setPinned: async () => ({ ok: true }),
      setArchived: async () => ({ ok: true }),
      directory: async () => repoDir,
    },
  });
  services.push(threadTools);

  const originCount = (): number => withSettingsDb(configRoot, db => {
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM managed_worktree_origins').get() as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  });
  const worktreeTarget = {
    type: 'project',
    projectId: JSON.stringify(['local', repoDir]),
    environment: { type: 'worktree' },
  };
  const localTarget = {
    type: 'project',
    projectId: JSON.stringify(['local', repoDir]),
    environment: { type: 'local' },
  };

  try {
    // 1. Concurrent identical calls from the same parent session coalesce into 1 session + 1 worktree.
    const identicalPayload = {
      target: worktreeTarget,
      title: 'Fix P0 cancellation',
      prompt: 'Implement mutex abort and rollback',
      attachments: [attachmentA],
    };
    const [firstRaw, duplicateInFlightRaw] = await Promise.all([
      threadTools.execute('create_thread', identicalPayload, context({ sessionId: 'parent-1' })),
      threadTools.execute('create_thread', identicalPayload, context({ sessionId: 'parent-1' })),
    ]);
    const first = body(firstRaw);
    const duplicateInFlight = body(duplicateInFlightRaw);
    assert.equal(first.ok, true);
    assert.equal(duplicateInFlight.ok, true);
    assert.equal(duplicateInFlight.threadId, first.threadId, 'in-flight duplicate reuses the single created threadId');
    assert.equal(duplicateInFlight.deduplicated, true, 'in-flight duplicate is flagged as deduplicated');
    assert.equal(createdSessions.length, 1, 'only 1 session created for concurrent identical calls');
    assert.equal(originCount(), 1, 'only 1 worktree created for concurrent identical calls');

    // 2. Post-completion retry within the 15s window also reuses the single created conversation without creating a second worktree.
    nowMs += 4_000;
    const duplicateAfterCompletion = body(
      await threadTools.execute('create_thread', identicalPayload, context({ sessionId: 'parent-1' })),
    );
    assert.equal(duplicateAfterCompletion.ok, true);
    assert.equal(duplicateAfterCompletion.threadId, first.threadId);
    assert.equal(duplicateAfterCompletion.deduplicated, true);
    assert.equal(createdSessions.length, 1, 'post-completion retry within window created 0 extra sessions');
    assert.equal(originCount(), 1, 'post-completion retry within window created 0 extra worktrees');

    // 3. Parallel calls with ANY distinct parameter (title, prompt, environment, attachment, or caller session) are never blocked.
    deliverDelayMs = 10;
    const { attachments: _omitAttachments, ...payloadWithoutAttachments } = identicalPayload;
    const distinctRaw = await Promise.all([
      threadTools.execute('create_thread', { ...identicalPayload, title: 'Fix P1 compression' }, context({ sessionId: 'parent-1' })),
      threadTools.execute('create_thread', { ...payloadWithoutAttachments, prompt: 'Different task instructions' }, context({ sessionId: 'parent-1' })),
      threadTools.execute('create_thread', { ...payloadWithoutAttachments, target: localTarget }, context({ sessionId: 'parent-1' })),
      threadTools.execute('create_thread', { ...identicalPayload, attachments: [attachmentB] }, context({ sessionId: 'parent-1' })),
      threadTools.execute('create_thread', identicalPayload, context({ sessionId: 'parent-2' })),
    ] as const);
    const diffTitle = body(distinctRaw[0]);
    const diffPrompt = body(distinctRaw[1]);
    const diffEnv = body(distinctRaw[2]);
    const diffAttachment = body(distinctRaw[3]);
    const diffCaller = body(distinctRaw[4]);
    const distinctThreadIds = new Set([
      String(first.threadId),
      String(diffTitle.threadId),
      String(diffPrompt.threadId),
      String(diffEnv.threadId),
      String(diffAttachment.threadId),
      String(diffCaller.threadId),
    ]);
    assert.equal(distinctThreadIds.size, 6, 'all 5 distinct parallel calls created separate conversations');
    assert.equal(diffTitle.deduplicated, undefined);
    assert.equal(diffPrompt.deduplicated, undefined);
    assert.equal(diffEnv.deduplicated, undefined);
    assert.equal(diffAttachment.deduplicated, undefined);
    assert.equal(diffCaller.deduplicated, undefined);
    assert.equal(createdSessions.length, 6);
    assert.equal(originCount(), 5, '4 new worktree targets + 1 local target = 5 total worktrees');

    // 4. Advancing past the 15s window expires the settled entry, and a rolled-back failure never poisons subsequent retries.
    nowMs += 20_000;
    shouldFailNextDeliver = true;
    const failedAttemptText = responseText(
      await threadTools.execute('create_thread', identicalPayload, context({ sessionId: 'parent-1' })),
      false,
    );
    assert.match(failedAttemptText, /transient delivery failure/);
    assert.equal(createdSessions.length, 6, 'failed attempt rolled back its session');
    assert.equal(originCount(), 5, 'failed attempt rolled back its worktree');

    const retryAfterRolledBackFailure = body(
      await threadTools.execute('create_thread', identicalPayload, context({ sessionId: 'parent-1' })),
    );
    assert.equal(retryAfterRolledBackFailure.ok, true);
    assert.notEqual(retryAfterRolledBackFailure.threadId, first.threadId, 'post-window call created a fresh conversation');
    assert.equal(retryAfterRolledBackFailure.deduplicated, undefined);
    assert.equal(createdSessions.length, 7);
    assert.equal(originCount(), 6);
  } finally {
    worktrees.close();
    await git.close();
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
});

void h.finish(join(root, 'result.json'), 'remote-thread-tools').then(async code => {
  process.exitCode = 1;
  try { await Promise.all(services.map(service => service.close())); }
  finally { rmSync(root, { recursive: true, force: true }); }
  process.exitCode = code;
}).catch(error => { process.stderr.write(String(error) + '\n'); process.exitCode = 1; });
