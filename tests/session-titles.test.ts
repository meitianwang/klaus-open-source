import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import { requestAcknowledged, type AcknowledgedClient } from '../main/engine/acknowledged';
import {
  applySessionTitles, generatedSessionTitle, initialTitlePrompt, isGreetingOrTrivialTitleInput, normalizeSessionTitle, readSessionTitle,
  SessionTitles, TITLE_PROMPT_MAX_BYTES, TITLE_RETRY_INTERVAL_MS, truncateSessionTitle, visibleSeedText,
} from '../main/services/session-titles';
import { graphemeLength, splitGraphemes, truncateByGraphemes } from '../shared/grapheme-truncate';
import { notificationSummary } from '../main/services/notifications';
import { sanitizeMobilePushLabel } from '../main/services/mobile/push';
import { dingtalkTitle } from '../main/services/channels/dingtalk-wire';
import { transcriptTitle } from '../main/external-agent-import/transcripts';
import { withSettingsDb, withSettingsTransaction } from '../main/services/settings';
import { Harness, assert, assertDeepEqual, assertEqual, assertRejects } from './harness';

type Row = Record<string, Json>;
const h = new Harness();
const object = (value: Json): Row => value as Row;
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 25));
const generatedReply = (title = 'Generated title', threadId = 'thread'): Row => ({ generatedTitle: { threadId, title: { title, persisted: false, raw: title, usage: null } } });
interface FixtureState {
  engineTitles: Record<string, string>; liveId: string | undefined; current: boolean; authorized: boolean;
  clientReads: number; adaptive: boolean; firstUserContent: string | undefined; now: number;
}
interface Fixture {
  root: string;
  titles: SessionTitles;
  client: Client;
  state: FixtureState;
  events: Row[];
  logs: Array<{ kind: string; detail: string }>;
  serialize<T>(id: string, action: () => Promise<T>): Promise<T>;
}
class Client extends EventEmitter implements AcknowledgedClient {
  calls: Array<{ method: string; params: Json }> = [];
  readonly started = deferred<void>();
  generate: () => Promise<Json> = async () => generatedReply();
  updateFailure = false;
  updateGate: Promise<void> | undefined;
  constructor(private readonly state: FixtureState) { super(); }
  async requestWithTimeout(method: string, params: Json): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'session/generateTitle') { this.started.resolve(); return this.generate(); }
    if (method === 'session/updateTitle') {
      await this.updateGate;
      if (this.updateFailure) return { error: 'Title write rejected' };
      const row = object(params);
      this.state.engineTitles[String(row.threadId)] = String(row.title);
      return { title: { threadId: row.threadId, title: row.title } };
    }
    throw new Error(`Unexpected request: ${method}`);
  }
}
async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'klaus-session-titles-'));
  const state: FixtureState = { engineTitles: {}, liveId: 'live-thread', current: true, authorized: true, clientReads: 0, adaptive: false, firstUserContent: undefined, now: 100 };
  const client = new Client(state), events: Row[] = [], logs: Array<{ kind: string; detail: string }> = [], queues = new Map<string, Promise<unknown>>();
  const serialize = <T>(id: string, action: () => Promise<T>): Promise<T> => {
    const task = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    queues.set(id, task); return task;
  };
  const titles = new SessionTitles({
    configRoot: root, serialize, client: async () => { state.clientReads++; return client; },
    liveSession: () => state.liveId, ensureCurrent: () => { if (!state.current) throw new Error('Engine generation changed'); },
    authorizeGeneration: () => { if (!state.authorized) throw new Error('Source not authorized'); }, engineTitle: async id => state.engineTitles[id] ?? 'New Chat',
    publish: event => { events.push(event); }, adaptiveTitlesEnabled: () => state.adaptive,
    firstUserContent: async () => state.firstUserContent,
    log: (kind, detail) => logs.push({ kind, detail }), now: () => state.now,
  });
  return { root, titles, client, state, events, logs, serialize };
}
async function cleanup(f: Fixture): Promise<void> { f.titles.close(); await rm(f.root, { recursive: true, force: true }); }
const vectorPath = join(__dirname, '../../contracts/vectors/session-title-vectors.json');
interface Vector {
  truncation: { maxChars: number; ellipsis: string; cases: Array<{ text: string; expected: string }> };
  records: Array<{ id: string; title: string; source: string | null; attemptedAt: number | null; revision: number }>;
  rows: Json[];
  expectedTitles: string[];
  generation: { method: string; input: string; charLimit: number; instructionsFirstLine: string; instructionsJsonContract: string; prompt: string; params: Row; reply: Row; expectedTitle: string; updateMethod: string; updateParams: Row; updateReply: Row; expectedEvent: Row };
  rejectedGenerationReplies: Row[];
  refresh: { gate: string; interval: number; charLimit: number; cacheLimit: number; instructionsContains: string[] };
  retry: { quietPeriodMs: number; failedAttemptKeepsStampUntilQuietPeriodPasses: boolean; attemptVoidedImmediatelyWhenLiveSessionChanged: boolean; completedTurnRetriesUntitledConversation: boolean; openRecoveryClaimedOnlyWithVisibleContent: boolean };
}
const generations = (f: Fixture): Array<{ method: string; params: Row }> => f.client.calls.filter(call => call.method === 'session/generateTitle').map(call => ({ method: call.method, params: object(call.params) ?? {} }));
const cacheTitle = (f: Fixture, id: string): string | undefined => withSettingsDb(f.root, db => {
  db.exec('CREATE TABLE IF NOT EXISTS session_generated_titles (session_id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const row = db.prepare('SELECT title FROM session_generated_titles WHERE session_id = ?').get(id);
  return typeof row?.title === 'string' ? row.title : undefined;
});

h.test('committed title vectors preserve provenance without changing engine titles or recency', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    readSessionTitle('missing', f.root);
    withSettingsTransaction(f.root, db => {
      const put = db.prepare('INSERT INTO session_titles (session_id,title,source,ai_title_attempted_at,updated_at) VALUES (?,?,?,?,?)');
      for (const record of vector.records) put.run(record.id, record.title, record.source, record.attemptedAt, record.revision);
    });
    const before = withSettingsDb(f.root, db => db.prepare('SELECT * FROM session_titles ORDER BY session_id').all());
    const rows = f.titles.projectRows(vector.rows);
    assertDeepEqual(rows.map(row => object(row).title), vector.expectedTitles, 'explicit title precedence and conservative legacy seeds');
    assert(rows.every(row => object(row).updatedAt === 1000), 'title overlay never advances conversation recency');
    assertDeepEqual(withSettingsDb(f.root, db => db.prepare('SELECT * FROM session_titles ORDER BY session_id').all()), before, 'opening list does not rewrite any title record');
    assertDeepEqual(f.client.calls, [], 'opening list sends no engine or model request');
    assertEqual(f.state.clientReads, 0, 'opening list does not initialize an engine client');
    assertEqual(vector.truncation.maxChars, 60, 'display titles cap at sixty code points');
    for (const item of vector.truncation.cases) assertEqual(truncateSessionTitle(item.text) ?? null, item.expected, 'truncation vector');
    for (const title of [' New Chat ', 'New chat', 'Chat', '新对话', '新会话', '12345678-abcd-1234-abcd-123456789abc', '']) assertEqual(normalizeSessionTitle(title), undefined, 'placeholder title');
  } finally { await cleanup(f); }
});

h.test('first accepted content records a provisional display title without making an engine call', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    f.client.generate = async () => vector.generation.reply;
    assertEqual(await f.titles.seedFromSend('thread', vector.generation.input), vector.generation.input, 'accepted content records the provisional message title');
    assertDeepEqual(readSessionTitle('thread', f.root), { title: vector.generation.input, source: 'provisional', legacySeed: false, attemptedAt: null, revision: 100 }, 'provisional title stays eligible for AI generation');
    assertEqual(object(f.titles.projectRows([{ id: 'thread', title: 'New Chat' }])[0]!).title, vector.generation.input, 'untitled engine rows show the provisional message title');
    assertEqual(await f.titles.seedFromSend('thread', 'Later follow-up message'), undefined, 'later messages do not overwrite the first provisional title');
    assertDeepEqual(f.events, [], 'seeding emits no unverified title push before generation');
    assertDeepEqual(f.client.calls, [], 'accepted content makes no engine call');
  } finally { await cleanup(f); }
});

h.test('a friend mention is not part of the generation input', async () => {
  assertEqual(visibleSeedText('@friend-2158597b-d2f5-48a9-a883-4d7f809de5aa 你电脑配置是什么').trim(), '你电脑配置是什么', 'the routing token is stripped');
  assertEqual(visibleSeedText('@friend-2158597b-d2f5-48a9-a883-4d7f809de5aa').trim(), '', 'a mention-only send has no title input');
});

h.test('friend context tags keep only the written words as generation input', async () => {
  const owner = '<owner-message to="Nick" purpose="notice" at="2026-10-31 21:04">\n心情不好\n</owner-message>';
  assertEqual(visibleSeedText(owner).trim(), '心情不好', 'the owner message keeps its words, not its attributes');
  const friend = '<friend-message from="Nick" purpose="notice" answers="your message at 21:04: 心情不好" at="2026-10-31 21:05">\n为啥\n</friend-message>';
  assertEqual(visibleSeedText(friend).trim(), '为啥', 'the friend message keeps its words, not the quoted answer');
  assertEqual(visibleSeedText('<friend-status about="Nick" at="21:06">\nThe original conversation was deleted.\n</friend-status>').trim(), '', 'a note this computer wrote is not title input');
  assertEqual(visibleSeedText('<friend-context as-of="x">\nrules\n</friend-context>\n帮我看下日程').trim(), '帮我看下日程', 'the per-turn note is dropped and the message remains');
});

h.test('recovery attaches the conversation before generating and skips notes-only content', async () => {
  const f = await fixture();
  const attached: string[] = [];
  const titles = new SessionTitles({
    configRoot: f.root, serialize: f.serialize, client: async () => f.client,
    liveSession: id => attached.includes(id) ? 'live-' + id : undefined,
    ensureCurrent: () => {}, authorizeGeneration: () => {}, engineTitle: async () => '',
    publish: event => { f.events.push(event); }, adaptiveTitlesEnabled: () => false,
    firstUserContent: async id => id === 'notes' ? '<friend-status about="Nick" at="21:06">\nmoved\n</friend-status>' : '<friend-message from="Nick" purpose="notice" at="21:05">\n周末一起爬山吗\n</friend-message>',
    ensureLive: async id => { attached.push(id); },
    now: () => f.state.now,
  });
  try {
    f.client.generate = async () => generatedReply('约周末爬山', 'friend-thread');
    assertEqual(await titles.recoverUntitled('friend-thread'), true, 'an unattached friend conversation is attached and titled');
    assertDeepEqual(attached, ['friend-thread'], 'the conversation was attached before generation');
    assertEqual(readSessionTitle('friend-thread', f.root)?.title, '约周末爬山', 'the generated title is durable');
    const prompt = String(generations(f)[0]?.params.prompt);
    assert(prompt.includes('周末一起爬山吗') && !prompt.includes('friend-message') && !prompt.includes('Nick'), 'the friend tags are not title input');
    assertEqual(await titles.recoverUntitled('notes'), false, 'a conversation holding only notes is not titled');
    assertDeepEqual(attached, ['friend-thread'], 'nothing is attached for notes-only content');
  } finally { titles.close(); await cleanup(f); }
});

h.test('an untitled live conversation recovers its title from stored first content once', async () => {
  const f = await fixture();
  try {
    f.state.firstUserContent = '@friend-2158597b-d2f5-48a9-a883-4d7f809de5aa 你电脑配置是什么';
    f.client.generate = async () => generatedReply('查询电脑配置');
    assertEqual(await f.titles.recoverUntitled('thread'), true, 'the live conversation recovers its initial title');
    assertEqual(readSessionTitle('thread', f.root)?.title, '查询电脑配置', 'the generated title is durable');
    const prompt = String(generations(f)[0]?.params.prompt);
    assert(prompt.includes('你电脑配置是什么'), 'the stored human message is the input');
    assert(!prompt.includes('@friend-'), 'the friend routing token is not input');
    assertEqual(await f.titles.recoverUntitled('thread'), false, 'recovery runs once per process');
  } finally { await cleanup(f); }
});

h.test('the first turn generates once through the named wrappers and applies the title', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    f.client.generate = async () => vector.generation.reply;
    await f.titles.seedFromSend('thread', vector.generation.input);
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'the first turn carries the generation attempt');
    const call = generations(f)[0]!;
    assertEqual(call.method, vector.generation.method, 'only the named generateTitle wrapper');
    assertDeepEqual({ sessionId: call.params.sessionId, persist: call.params.persist }, vector.generation.params, 'generation params carry the session and the unpersisted flag');
    const instructions = String(call.params.instructions);
    const prompt = String(call.params.prompt);
    assert(instructions.startsWith(vector.generation.instructionsFirstLine), 'the host-owned instructions carry the character limit');
    assert(instructions.includes(vector.generation.instructionsJsonContract), 'instructions preserve the JSON output contract');
    assert(!instructions.includes('Do not use quotes'), 'instructions never ask for unquoted plain-text output');
    assertEqual(prompt, vector.generation.prompt, 'prompt carries only the capped user message without meta-instructions');
    assert(instructions.includes(`within ${vector.generation.charLimit} characters`), 'instructions carry the character limit');
    assertDeepEqual(f.client.calls[1], { method: vector.generation.updateMethod, params: vector.generation.updateParams }, 'the generated title syncs through updateTitle');
    assertDeepEqual(readSessionTitle('thread', f.root), { title: vector.generation.expectedTitle, source: 'ai', legacySeed: false, attemptedAt: 101, revision: 102 }, 'durable provenance and monotonic revisions');
    assertDeepEqual(f.events.at(-1), vector.generation.expectedEvent, 'AI completion pushes after persistence');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'later turns do not regenerate');
    assertEqual(generations(f).length, 1, 'one generation request');
  } finally { await cleanup(f); }
});

h.test('a failed generation preserves the provisional title without retrying inside the quiet period', async () => {
  const f = await fixture();
  try {
    f.client.generate = async () => { throw new Error('Provider unavailable'); };
    await f.titles.seedFromSend('thread', 'First prompt');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'a failed generation reports no generated title');
    const record = readSessionTitle('thread', f.root);
    assertEqual(record?.title, 'First prompt', 'the provisional message title remains visible');
    assertEqual(record?.source, 'provisional', 'the provisional provenance stays eligible for a later retry');
    assert(record?.attemptedAt !== null, 'the attempt stamp is durable');
    assert(f.logs.some(entry => entry.kind === 'session-title-generation-failed'), 'the failure is logged');
    assertEqual(f.events.length, 0, 'a failed generation pushes no generated title');
    assertEqual(f.client.calls.filter(call => call.method === 'session/updateTitle').length, 0, 'failure needs no engine write');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'a failed attempt is not repeated on later turns');
  } finally { await cleanup(f); }
});

h.test('a failed attempt becomes eligible again after the quiet period', async () => {
  const f = await fixture();
  try {
    f.client.generate = async () => { throw new Error('session/generateTitle: timed out waiting for generatedTitle'); };
    await f.titles.seedFromSend('thread', 'First prompt');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'the first attempt fails');
    const failed = readSessionTitle('thread', f.root);
    assertEqual(failed?.title, 'First prompt', 'the failed attempt keeps the provisional title');
    assertEqual(failed?.attemptedAt, 101, 'the failed attempt is still stamped');
    f.state.now = 101 + TITLE_RETRY_INTERVAL_MS - 1;
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'a retry inside the quiet period is refused');
    assertEqual(generations(f).length, 1, 'the quiet period sends no second request');
    f.state.now = 101 + TITLE_RETRY_INTERVAL_MS;
    f.client.generate = async () => generatedReply('Recovered title');
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'the attempt retries once the quiet period passes');
    assertEqual(generations(f).length, 2, 'the retry sends one more request');
    assertEqual(readSessionTitle('thread', f.root)?.title, 'Recovered title', 'the retry applies its title');
    assertEqual(readSessionTitle('thread', f.root)?.source, 'ai', 'the retry promotes provenance to ai');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'a titled conversation never retries');
  } finally { await cleanup(f); }
});

h.test('an attempt killed by a conversation rebuild is void and retries at once', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    assertEqual(vector.retry.attemptVoidedImmediatelyWhenLiveSessionChanged, true, 'the vector pins immediate voiding');
    assertEqual(vector.retry.quietPeriodMs, TITLE_RETRY_INTERVAL_MS, 'the vector pins the quiet period');
    assertEqual(vector.retry.failedAttemptKeepsStampUntilQuietPeriodPasses, true, 'the vector pins the transient-failure stamp');
    f.client.generate = async () => { f.state.liveId = 'live-rebuilt'; throw { code: -32000, message: 'conversation closed' }; };
    await f.titles.seedFromSend('thread', 'First prompt');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'the generation dies with its conversation');
    const voided = readSessionTitle('thread', f.root);
    assertEqual(voided?.title, 'First prompt', 'the voided attempt keeps the provisional title');
    assertEqual(voided?.attemptedAt, null, 'the dead attempt no longer claims the conversation');
    assert(f.logs.some(entry => entry.kind === 'session-title-attempt-voided'), 'the voiding is logged');
    const failed = f.logs.find(entry => entry.kind === 'session-title-generation-failed');
    assert(Boolean(failed && failed.detail.includes('-32000') && failed.detail.includes('conversation closed')), 'the structured rejection survives the log');
    f.client.generate = async () => generatedReply('Rebuilt title');
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'the rebuilt conversation retries without waiting out the quiet period');
    assertEqual(generations(f).length, 2, 'the voided attempt does not count against the retry gate');
    assertEqual(readSessionTitle('thread', f.root)?.title, 'Rebuilt title', 'the retry applies its title');
  } finally { await cleanup(f); }
});

h.test('a turn completing after a voided attempt titles a single-turn conversation', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    assertEqual(vector.retry.completedTurnRetriesUntitledConversation, true, 'the vector pins the turn-completion trigger');
    f.client.generate = async () => { f.state.liveId = 'live-rebuilt'; throw { code: -32000 }; };
    await f.titles.seedFromSend('thread', '帮我看一下今天的日程安排');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'the attempt dies with the rebuilt conversation');
    f.client.generate = async () => generatedReply('查看今日日程');
    f.titles.turnCompleted('thread', 'turn-1', true);
    await settle();
    assertEqual(generations(f).length, 2, 'the completed turn retries the voided attempt at once');
    assertEqual(readSessionTitle('thread', f.root)?.title, '查看今日日程', 'the single-turn conversation is titled inside the process');
    f.titles.turnCompleted('thread', 'turn-1', true);
    await settle();
    assertEqual(generations(f).length, 2, 'the same completed turn is not processed twice');
  } finally { await cleanup(f); }
});

h.test('a completed turn retries a titleless conversation only after the quiet period', async () => {
  const f = await fixture();
  try {
    f.client.generate = async () => { throw new Error('Provider unavailable'); };
    await f.titles.seedFromSend('thread', 'First prompt');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'the only attempt fails');
    f.titles.turnCompleted('thread', 'turn-1', true);
    await settle();
    assertEqual(generations(f).length, 1, 'a completed turn inside the quiet period sends nothing');
    f.state.now = 101 + TITLE_RETRY_INTERVAL_MS;
    f.client.generate = async () => generatedReply('Late title');
    f.titles.turnCompleted('thread', 'turn-2', true);
    await settle();
    assertEqual(generations(f).length, 2, 'the completed turn carries the retry');
    assertEqual(readSessionTitle('thread', f.root)?.title, 'Late title', 'the retry applies its title');
    f.titles.turnCompleted('thread', 'turn-3', true);
    await settle();
    assertEqual(generations(f).length, 2, 'a titled conversation is not retitled by turn completion');
  } finally { await cleanup(f); }
});

h.test('an open before content lands keeps the per-process recovery for later', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    assertEqual(vector.retry.openRecoveryClaimedOnlyWithVisibleContent, true, 'the vector pins the recovery claim');
    assertEqual(await f.titles.recoverUntitled('thread'), false, 'an open with no content yet recovers nothing');
    f.state.firstUserContent = '周末一起爬山吗';
    f.client.generate = async () => generatedReply('约周末爬山');
    assertEqual(await f.titles.recoverUntitled('thread'), true, 'the later open still carries the single recovery');
    assertEqual(readSessionTitle('thread', f.root)?.title, '约周末爬山', 'the recovered title is durable');
    assertEqual(await f.titles.recoverUntitled('thread'), false, 'recovery still runs once per process');
  } finally { await cleanup(f); }
});

h.test('a malformed attempt stamp stays a permanent claim', async () => {
  const f = await fixture();
  try {
    withSettingsDb(f.root, db => {
      db.exec('CREATE TABLE IF NOT EXISTS session_titles (session_id TEXT PRIMARY KEY, title TEXT, source TEXT, ai_title_attempted_at INTEGER, updated_at INTEGER NOT NULL)');
      db.prepare('INSERT INTO session_titles VALUES (?,?,?,?,?)').run('thread', null, 'seed', 0, 1);
    });
    await f.titles.seedFromSend('thread', 'First prompt');
    f.state.now = 10 * TITLE_RETRY_INTERVAL_MS;
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'an unstamped attempt cannot prove its age');
    assertEqual(generations(f).length, 0, 'no inference is fired for an unprovable stamp');
  } finally { await cleanup(f); }
});

h.test('empty and rejected generation replies keep the provisional title without publishing a generated title', async () => {
  const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
  for (const reply of [emptyReply(), { generatedTitle: { threadId: 'thread', title: { persisted: false, raw: 'No structured title' } } }]) {
    const f = await fixture();
    try {
      f.client.generate = async () => reply;
      await f.titles.seedFromSend('thread', 'First prompt');
      assertEqual(await f.titles.firstTurnReady('thread'), false, 'an unusable reply reports no generated title');
      assertEqual(readSessionTitle('thread', f.root)?.title, 'First prompt', 'the provisional title remains visible');
      assertEqual(readSessionTitle('thread', f.root)?.source, 'provisional', 'provenance stays provisional');
      assertEqual(f.events.length, 0, 'no generated title event is pushed');
    } finally { await cleanup(f); }
  }
  for (const reply of vector.rejectedGenerationReplies) await assertRejects(async () => generatedSessionTitle(reply, 'thread'), 'invalid title wrapper rejected');
  for (const reply of [emptyReply(), { generatedTitle: { threadId: 'thread', title: { persisted: false, raw: 'No structured title' } } }]) {
    assertEqual(generatedSessionTitle(reply, 'thread'), undefined, 'an omitted optional title and a null title are both empty generation');
  }
});

h.test('rename during inference wins in the same mutation queue even with a frozen clock', async () => {
  for (const rename of [false, true]) {
    const f = await fixture();
    try {
      await f.titles.seedFromSend('thread', 'First prompt');
      const pending = deferred<Json>(); f.client.generate = () => pending.promise;
      const ready = f.titles.firstTurnReady('thread');
      await f.client.started.promise;
      if (rename) await f.serialize('thread', async () => { f.titles.recordRename('thread', 'Manual title'); });
      let replaced = false;
      const admitted = deferred<void>();
      const replacement = f.serialize('thread', async () => {
        admitted.resolve(undefined);
        await f.titles.waitForInference('thread');
        replaced = true;
      });
      await admitted.promise;
      assertEqual(replaced, false, 'active title model use is fenced even after rename');
      pending.resolve(generatedReply('Late AI title'));
      await replacement;
      assertEqual(replaced, true, 'RPC settlement releases replacement before title persistence');
      assertEqual(await ready, !rename, 'only an unrenamed conversation applies the late title');
      if (rename) {
        assertDeepEqual(readSessionTitle('thread', f.root), { title: 'Manual title', source: 'custom', legacySeed: false, attemptedAt: 101, revision: 102 }, 'custom source and provenance survive');
        assert(!f.events.some(event => event.title === 'Late AI title'), 'no stale title push');
      }
    } finally { await cleanup(f); }
  }
});

h.test('duplicate first-turn events share one attempt and a late input still feeds the pipeline', async () => {
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    const pending = deferred<Json>(); f.client.generate = () => pending.promise;
    const first = f.titles.firstTurnReady('thread');
    await f.client.started.promise;
    assertEqual(readSessionTitle('thread', f.root)?.attemptedAt, 101, 'attempt committed before inference completes');
    assertEqual( await f.titles.firstTurnReady('thread'), false, 'a concurrent first-turn event shares the live attempt');
    pending.resolve(generatedReply());
    assertEqual(await first, true, 'the live attempt settles');
    assertEqual(generations(f).length, 1, 'one inference request');
    assertEqual(await f.titles.firstTurnReady('late'), false, 'a turn start before the send acknowledgement generates nothing');
    assertEqual(f.titles.consumePendingFirstTurn('late'), true, 'early turn start is remembered until send acknowledgement');
    assertEqual(f.titles.consumePendingFirstTurn('late'), false, 'pending first-turn marker is consumed once');
    await f.titles.seedFromSend('late', 'Late seed');
    f.client.generate = async () => generatedReply('Generated title', 'late');
    assertEqual(await f.titles.firstTurnReady('late'), true, 'the late input still feeds its own pipeline');
    assertEqual(readSessionTitle('late', f.root)?.title, 'Generated title', 'late conversation gets its generated title');
  } finally { await cleanup(f); }
});

h.test('the adaptive refresh stays inert while its gate is closed', async () => {
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'generation succeeds');
    for (let turn = 1; turn <= 5; turn++) f.titles.turnCompleted('thread', `turn-${turn}`, true);
    await settle();
    assertEqual(generations(f).length, 1, 'a closed gate schedules no refresh');
    assertEqual(cacheTitle(f, 'thread'), undefined, 'a closed gate writes no generated-title cache');
    f.titles.turnCompleted('thread', 'stopped', false);
    await settle();
    assertEqual(generations(f).length, 1, 'non-completed turns never refresh');
  } finally { await cleanup(f); }
});

h.test('the adaptive refresh revisits a cached generated title every fifth completed turn', async () => {
  const f = await fixture();
  try {
    const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
    f.state.adaptive = true;
    await f.titles.seedFromSend('thread', 'First prompt');
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'generation caches its title');
    assertEqual(cacheTitle(f, 'thread'), 'Generated title', 'the cache holds the generated title');
    for (let turn = 1; turn <= 4; turn++) f.titles.turnCompleted('thread', `turn-${turn}`, true);
    await settle();
    assertEqual(generations(f).length, 1, 'the refresh waits for the fifth completed turn');
    f.client.generate = async () => generatedReply('Sharper title');
    f.titles.turnCompleted('thread', 'turn-5', true);
    await settle();
    assertEqual(generations(f).length, 2, 'the fifth completed turn refreshes');
    const refresh = generations(f)[1]!;
    for (const fragment of vector.refresh.instructionsContains) assert(String(refresh.params.instructions).includes(fragment), `refresh instructions carry ${fragment}`);
    assert(!String(refresh.params.instructions).includes('description'), 'refresh instructions match the single-field title schema');
    assertEqual(refresh.params.prompt, undefined, 'refresh reads the session transcript rather than overwriting prompt');
    assert(String(refresh.params.instructions).includes(JSON.stringify('Generated title')), 'refresh instructions quote the cached title');
    assertEqual(readSessionTitle('thread', f.root)?.title, 'Sharper title', 'a better refresh title is applied');
    assertEqual(cacheTitle(f, 'thread'), 'Sharper title', 'the cache follows the applied title');
    await f.serialize('thread', async () => { f.titles.recordRename('thread', 'Manual name'); });
    f.client.generate = async () => generatedReply('Never applied');
    for (let turn = 6; turn <= 10; turn++) f.titles.turnCompleted('thread', `turn-${turn}`, true);
    await settle();
    assertEqual(generations(f).length, 2, 'a renamed title is never refreshed');
    assertEqual(vector.refresh.gate, 'adaptiveThreadTitles', 'the refresh rides the named gate');
    assertEqual(vector.refresh.interval, 5, 'the refresh interval is five completed turns');
    assertEqual(vector.refresh.cacheLimit, 1000, 'the cache is bounded');
  } finally { await cleanup(f); }
});

h.test('a failed engine title sync keeps the generated title in the host ledger', async () => {
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    f.client.updateFailure = true;
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'the generated title is applied before the engine sync');
    const record = readSessionTitle('thread', f.root);
    assertEqual(record?.source, 'ai', 'failed engine sync still leaves an AI title');
    assertEqual(record?.title, 'Generated title', 'the generated title is durable');
    assert(record?.attemptedAt !== null, 'attempt remains durable');
    await settle();
    assert(f.logs.some(entry => entry.kind === 'session-title-engine-sync-failed'), 'engine sync failure is logged');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'failure is not retried every turn');
    assertEqual(object(applySessionTitles([{ id: 'thread', title: 'New Chat' }], f.root)[0]!).title, 'Generated title', 'the generated title survives in the list');
  } finally { await cleanup(f); }
});

h.test('the generated title applies before the engine title write settles', async () => {
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    let release!: () => void;
    f.client.updateGate = new Promise<void>(resolve => { release = resolve; });
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'generation applies while the engine write is still pending');
    assertEqual(readSessionTitle('thread', f.root)?.source, 'ai', 'the host ledger owns the generated title');
    assertDeepEqual(f.events.at(-1), { type: 'session_title_updated', sessionId: 'thread', title: 'Generated title' }, 'the title pushes before the engine write settles');
    release();
    await settle();
    assertEqual(f.state.engineTitles.thread, 'Generated title', 'the engine sync still lands after the turn');
    assert(f.logs.every(entry => entry.kind !== 'session-title-engine-sync-failed'), 'a settled sync logs no failure');
  } finally { await cleanup(f); }
});

h.test('legacy and existing engine titles are not silently retitled without provenance', async () => {
  const f = await fixture();
  try {
    f.state.engineTitles.thread = 'Existing Electron user rename';
    await f.titles.seedFromSend('thread', 'Next user message');
    assertEqual(object(f.titles.projectRows([{ id: 'thread', title: f.state.engineTitles.thread }])[0]!).title, f.state.engineTitles.thread, 'provisional row never covers an existing engine title');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'unknown provenance is not treated as first conversation');
    withSettingsDb(f.root, db => db.prepare('INSERT OR REPLACE INTO session_titles VALUES (?,?,?,?,?)').run('thread', 'Legacy first prompt', null, null, 200));
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'legacy seed cannot authorize replacing an unclassified engine title');
    assertEqual(f.state.clientReads, 0, 'no provider or engine client acquired for protected titles');
    assertDeepEqual(f.client.calls, [], 'no inference or title write');
    assertEqual(object(f.titles.projectRows([{ id: 'thread', title: f.state.engineTitles.thread }])[0]!).title, f.state.engineTitles.thread, 'legacy seed does not cover prior rename');
  } finally { await cleanup(f); }
});

h.test('generation admission runs before any provider request or durable attempt claim', async () => {
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    f.state.authorized = false;
    await assertRejects(() => f.titles.firstTurnReady('thread'), 'host source authorization is required');
    assertDeepEqual(f.client.calls, [], 'unauthorized source sends no provider request');
    assertEqual(f.state.clientReads, 0, 'authorization precedes client acquisition');
    assertEqual(readSessionTitle('thread', f.root)?.attemptedAt, null, 'no attempt was claimed');
  } finally { await cleanup(f); }
});

h.test('interruption, shutdown, rebind and deletion cannot apply a stale title', async () => {
  for (const action of ['interrupt', 'close', 'rebind', 'delete']) {
    const f = await fixture();
    try {
      if (action === 'interrupt') {
        f.titles.turnCompleted('thread', 'stopped-turn', false);
        await settle();
        assertEqual(generations(f).length, 0, 'a stopped turn never refreshes');
        assertEqual(readSessionTitle('thread', f.root), undefined, 'a stopped turn consumes no title attempt');
        continue;
      }
      await f.titles.seedFromSend('thread', 'First prompt');
      const pending = deferred<Json>(); f.client.generate = () => pending.promise;
      const ready = f.titles.firstTurnReady('thread');
      await f.client.started.promise;
      if (action === 'close') f.titles.close();
      if (action === 'rebind') f.state.liveId = 'different-live-session';
      if (action === 'delete') await f.serialize('thread', async () => { withSettingsDb(f.root, db => db.prepare('DELETE FROM session_titles WHERE session_id = ?').run('thread')); });
      pending.resolve(generatedReply());
      assertEqual(await ready, false, `${action} invalidates pending result`);
      assertEqual(f.client.calls.filter(call => call.method === 'session/updateTitle').length, 0, 'no stale engine mutation');
      if (action === 'delete') assertEqual(readSessionTitle('thread', f.root), undefined, 'deleted title record is not recreated');
      if (action === 'close' || action === 'rebind') {
        assertEqual(readSessionTitle('thread', f.root)?.title, 'First prompt', 'the provisional title remains without applying the stale generated title');
        assertEqual(readSessionTitle('thread', f.root)?.source, 'provisional', 'provenance stays provisional');
      }
    } finally { await cleanup(f); }
  }
});

h.test('malformed generation wrappers and engine generation changes are rejected', async () => {
  const vector = JSON.parse(await readFile(vectorPath, 'utf8')) as Vector;
  for (const reply of vector.rejectedGenerationReplies) await assertRejects(async () => generatedSessionTitle(reply, 'thread'), 'invalid title wrapper rejected');
  for (const reply of [emptyReply(), { generatedTitle: { threadId: 'thread', title: { persisted: false, raw: 'No structured title' } } }]) {
    assertEqual(generatedSessionTitle(reply, 'thread'), undefined, 'an omitted optional title and a null title are both empty generation');
  }
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    const pending = deferred<Json>(); f.client.generate = () => pending.promise;
    const ready = f.titles.firstTurnReady('thread');
    await f.client.started.promise;
    f.state.current = false; pending.resolve(generatedReply());
    assertEqual(await ready, false, 'engine generation guard prevents stale write');
    assertEqual(f.client.calls.filter(call => call.method === 'session/updateTitle').length, 0, 'no write to replacement engine');
    assertEqual(readSessionTitle('thread', f.root)?.title, 'First prompt', 'the provisional title remains without applying the stale generated title');
    assertEqual(readSessionTitle('thread', f.root)?.source, 'provisional', 'provenance stays provisional');
  } finally { await cleanup(f); }
});

h.test('open recovery upgrades provisional titles while leaving historical seed rows untouched', async () => {
  const f = await fixture();
  try {
    f.state.firstUserContent = 'First prompt';
    withSettingsDb(f.root, db => {
      db.exec('CREATE TABLE IF NOT EXISTS session_titles (session_id TEXT PRIMARY KEY, title TEXT, source TEXT, ai_title_attempted_at INTEGER, updated_at INTEGER NOT NULL)');
      db.prepare('INSERT INTO session_titles VALUES (?,?,?,?,?)').run('historical-seed', 'Historical seeded title', 'seed', null, 50);
    });
    assertEqual(await f.titles.recoverUntitled('historical-seed'), false, 'historical seed rows do not fire inference on open');
    assertEqual(generations(f).length, 0, 'no generation request for historical seed rows');
    await f.titles.seedFromSend('provisional-open', 'First prompt');
    f.client.generate = async () => generatedReply('Recovered AI title', 'provisional-open');
    assertEqual(await f.titles.recoverUntitled('provisional-open'), true, 'provisional rows still recover an AI title on open');
    assertDeepEqual(readSessionTitle('provisional-open', f.root), { title: 'Recovered AI title', source: 'ai', legacySeed: false, attemptedAt: 101, revision: 102 }, 'provisional row upgrades to ai');
  } finally { await cleanup(f); }
});

h.test('a generated or custom title blocks a later generation', async () => {
  const f = await fixture();
  try {
    await f.titles.seedFromSend('thread', 'First prompt');
    f.client.generate = async () => generatedReply();
    assertEqual(await f.titles.firstTurnReady('thread'), true, 'generated title applied');
    assertEqual(await f.titles.seedFromSend('thread', 'Later content'), undefined, 'accepted content still publishes no title');
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'a generated title blocks later generation');
    await f.serialize('thread', async () => { f.titles.recordRename('thread', 'Manual name'); });
    assertEqual(await f.titles.firstTurnReady('thread'), false, 'a custom title blocks later generation');
    assertEqual(readSessionTitle('thread', f.root)?.title, 'Manual name', 'the custom title survives');
  } finally { await cleanup(f); }
});

h.test('a timed-out initial generation keeps the provisional message title and retries automatically during a long turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'klaus-session-titles-retry-'));
  const state: FixtureState = {
    engineTitles: {}, liveId: 'live-thread', current: true, authorized: true,
    clientReads: 0, adaptive: false, firstUserContent: undefined, now: 100,
  };
  const client = new Client(state);
  const events: Row[] = [];
  const logs: Array<{ kind: string; detail: string }> = [];
  const scheduled: Array<{ delayMs: number; callback: () => void; cancelled: boolean }> = [];
  const queues = new Map<string, Promise<unknown>>();
  const serialize = <T>(id: string, action: () => Promise<T>): Promise<T> => {
    const task = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    queues.set(id, task);
    return task;
  };
  const titles = new SessionTitles({
    configRoot: root,
    serialize,
    client: async () => client,
    liveSession: () => state.liveId,
    ensureCurrent: () => {},
    authorizeGeneration: () => {},
    engineTitle: async id => state.engineTitles[id] ?? 'New Chat',
    publish: event => { events.push(event); },
    adaptiveTitlesEnabled: () => false,
    firstUserContent: async () => state.firstUserContent,
    scheduleRetry: (callback, delayMs) => {
      const item = { delayMs, callback, cancelled: false };
      scheduled.push(item);
      return () => { item.cancelled = true; };
    },
    log: (kind, detail) => logs.push({ kind, detail }),
    now: () => state.now,
  });
  try {
    await titles.seedFromSend('thread', 'First user message shown while model thinks');
    client.generate = async () => { throw new Error('session/generateTitle: timed out waiting for generatedTitle'); };
    assertEqual(await titles.firstTurnReady('thread'), false, 'initial timeout resolves false');
    // Throughout the timeout and quiet period, the sidebar keeps the first user message instead of reverting to New Chat.
    assertEqual(
      (titles.projectRows([{ id: 'thread', title: 'New Chat' }])[0] as Row).title,
      'First user message shown while model thinks',
      'provisional message title remains visible after generation timeout',
    );
    assertEqual(scheduled.length, 1, 'one live retry timer is scheduled while the turn continues');
    assert(scheduled[0]!.delayMs >= TITLE_RETRY_INTERVAL_MS, 'retry waits for the full quiet period past attemptedAt');

    // Advance past the scheduled retry delay while the long first turn is still running (before turnCompleted).
    state.now += scheduled[0]!.delayMs;
    client.generate = async () => generatedReply('Generated mid-turn title', 'thread');
    scheduled[0]!.callback();
    await settle();
    await settle();

    assertEqual(readSessionTitle('thread', root)?.title, 'Generated mid-turn title', 'mid-turn retry settles the AI title without waiting for turnCompleted');
    assertEqual(readSessionTitle('thread', root)?.source, 'ai', 'provenance upgrades from provisional to ai');
    assertDeepEqual(events, [{ type: 'session_title_updated', sessionId: 'thread', title: 'Generated mid-turn title' }], 'mid-turn retry publishes the settled AI title');
  } finally {
    titles.close();
    await rm(root, { recursive: true, force: true });
  }
});

function emptyReply(): Row {
  return { generatedTitle: { threadId: 'thread', title: { title: null, persisted: false } } };
}

function assertWellFormedUnicode(value: string, label: string): void {
  assert(!value.includes('\uFFFD'), `${label} contains no replacement character U+FFFD`);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(i + 1);
      assert(next >= 0xDC00 && next <= 0xDFFF, `${label} has no unpaired high surrogate at index ${i}`);
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      assert(false, `${label} has no unpaired low surrogate at index ${i}`);
    }
  }
}

h.test('grapheme truncation preserves surrogate pairs, ZWJ emoji, skin tones, flags, combining marks, and CJK/ASCII mixes across title entry points', () => {
  const family = '👨‍👩‍👧‍👦';
  const waveSkin = '👋🏽';
  const flagCn = '🇨🇳';
  const flagUs = '🇺🇸';
  const combiningE = 'e\u0301';
  const grin = '😀';

  // Exact grapheme-cluster truncation across all complex Unicode classes.
  const samples = [
    { label: 'surrogate pairs', unit: grin },
    { label: 'ZWJ family emoji', unit: family },
    { label: 'skin-tone modifier', unit: waveSkin },
    { label: 'regional-indicator flag CN', unit: flagCn },
    { label: 'regional-indicator flag US', unit: flagUs },
    { label: 'combining diacritic', unit: combiningE },
  ];

  for (const { label, unit } of samples) {
    const input61 = unit.repeat(61);
    const out60 = truncateSessionTitle(input61)!;
    assertEqual(out60, `${unit.repeat(59)}…`, `${label} truncates to 59 clusters + ellipsis`);
    assertEqual(graphemeLength(out60), 60, `${label} output counts 60 grapheme clusters`);
    assertWellFormedUnicode(out60, label);

    const input60 = unit.repeat(60);
    assertEqual(truncateSessionTitle(input60), input60, `${label} at exact 60-cluster boundary is unchanged`);

    // 300-cluster no-ellipsis title cap (used by newSession, channels/turns, team-collaboration).
    const input305 = `任务${unit.repeat(303)}`;
    const out300 = truncateByGraphemes(input305, 300);
    assertEqual(graphemeLength(out300), 300, `${label} 300-cluster cap keeps exact cluster count`);
    assertEqual(out300, `任务${unit.repeat(298)}`, `${label} 300-cluster cap never splits final cluster`);
    assertWellFormedUnicode(out300, `${label} 300`);
  }

  // Mixed CJK + ASCII + ZWJ + flags + skin-tone + combining marks.
  const mixedClusters = ['发布', ' ', 'Release', ' ', family, waveSkin, flagCn, flagUs, combiningE, grin];
  const mixed = mixedClusters.join('');
  // Total clusters: '发','布',' ','R','e','l','e','a','s','e',' ', family, waveSkin, flagCn, flagUs, combiningE, grin = 17
  assertEqual(splitGraphemes(mixed).length, 17, 'mixed string splits into 17 grapheme clusters');
  const mixed15 = truncateByGraphemes(mixed, 15, { ellipsis: '…' });
  assertEqual(mixed15, `发布 Release ${family}${waveSkin}${flagCn}…`, 'mixed truncation stops cleanly on cluster boundary');
  assertWellFormedUnicode(mixed15, 'mixed15');

  // Other migrated title entry points keep their own max-length and ellipsis conventions.
  const notifOut = notificationSummary(`${flagCn.repeat(10)}`, 5);
  assertEqual(notifOut, `${flagCn.repeat(4)}…`, 'notificationSummary preserves limit and ellipsis');
  assertWellFormedUnicode(notifOut, 'notificationSummary');

  const pushOut = sanitizeMobilePushLabel(`${waveSkin.repeat(10)}`, 6)!;
  assertEqual(pushOut, `${waveSkin.repeat(5)}…`, 'sanitizeMobilePushLabel preserves limit and ellipsis');
  assertWellFormedUnicode(pushOut, 'sanitizeMobilePushLabel');

  const importOut = transcriptTitle(`${family.repeat(125)}`);
  assertEqual(importOut, `${family.repeat(117)}...`, 'transcriptTitle preserves 120-cluster cap and three-dot ellipsis');
  assertWellFormedUnicode(importOut, 'transcriptTitle');

  const dtOut = dingtalkTitle(`${family}${family}`);
  assertEqual(dtOut, family, 'dingtalkTitle keeps UTF-16 <= 20 without splitting a ZWJ cluster');
  assertWellFormedUnicode(dtOut, 'dingtalkTitle');

  // initialTitlePrompt byte-bounds without cutting a multi-byte grapheme cluster in half.
  const promptPrefix = 'A'.repeat(TITLE_PROMPT_MAX_BYTES - 4);
  const promptInput = `${promptPrefix}${family}`;
  const promptOut = initialTitlePrompt(promptInput);
  assertEqual(promptOut, promptPrefix, 'initialTitlePrompt drops whole ZWJ cluster instead of splitting its code points');
  assertWellFormedUnicode(promptOut, 'initialTitlePrompt');

  // Safe fallback when Intl.Segmenter is unavailable (segmenter = null): never produces lone surrogates.
  const fallbackOut = truncateByGraphemes(`${grin.repeat(5)}`, 4, { ellipsis: '…' }, null);
  assertEqual(fallbackOut, `${grin.repeat(3)}…`, 'code-point fallback keeps surrogate pairs intact');
  assertWellFormedUnicode(fallbackOut, 'fallback');
});

h.test('shouldSuppressGeneration keeps the provisional title without issuing session/generateTitle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'klaus-titles-local-suppress-'));
  const state: FixtureState = { engineTitles: {}, liveId: 'thread', current: true, authorized: true, clientReads: 0, adaptive: true, firstUserContent: 'Explain local KV cache behavior', now: 100 };
  const client = new Client(state);
  let suppressed = true;
  const titles = new SessionTitles({
    configRoot: root,
    client: async () => client,
    liveSession: () => state.liveId,
    ensureCurrent: () => {},
    authorizeGeneration: () => {},
    engineTitle: async () => '',
    serialize: async (_id, action) => action(),
    publish: () => {},
    adaptiveTitlesEnabled: () => true,
    firstUserContent: async () => state.firstUserContent,
    shouldSuppressGeneration: async () => suppressed,
  });
  try {
    const provisional = await titles.seedFromSend('thread', 'Explain local KV cache behavior');
    assertEqual(provisional, 'Explain local KV cache behavior', 'provisional first-message title is still persisted');
    const ranWhileSuppressed = await titles.firstTurnReady('thread');
    assertEqual(ranWhileSuppressed, false, 'title pipeline skips generation when suppressed');
    assertDeepEqual(client.calls, [], 'no session/generateTitle RPC is sent while suppressed');

    // Once a dedicated auxiliary title model is configured, suppression lifts cleanly.
    suppressed = false;
    const ranAfterDedicated = await titles.firstTurnReady('thread');
    assertEqual(ranAfterDedicated, true, 'title pipeline runs normally once suppression lifts');
    assertEqual(client.calls.some(call => call.method === 'session/generateTitle'), true, 'session/generateTitle fires after dedicated target is configured');
  } finally {
    titles.close();
    await rm(root, { recursive: true, force: true });
  }
});

h.test('greeting and single non-code openers skip auto-titling without attachments, while attachments and actionable/code inputs proceed', async () => {
  for (const skipped of ['你好', '你好！', 'hi', 'Hello!', 'hey👋', '在吗？', '测试', 'test', 'ok', '好的', '早上好啊', 'ping', 'hmm', '聊聊']) {
    assertEqual(isGreetingOrTrivialTitleInput(skipped, false), true, `expected "${skipped}" without attachments to skip`);
    assertEqual(isGreetingOrTrivialTitleInput(skipped, true), false, `expected "${skipped}" with attachments to proceed`);
  }
  for (const kept of ['推送', '修复', 'commit', 'deploy', 'PR#123', 'session-titles.ts', 'src/main.rs', 'useEffect', 'HTTP 429', '帮我看一下今天的构建报错']) {
    assertEqual(isGreetingOrTrivialTitleInput(kept, false), false, `expected "${kept}" to proceed without attachments`);
  }

  const f = await fixture();
  try {
    // Pure greeting without attachments skips both provisional seeding and RPC.
    assertEqual(await f.titles.seedFromSend('greeting', '你好！', { hasAttachments: false }), undefined, 'greeting without attachments does not seed a provisional title');
    assertEqual(await f.titles.firstTurnReady('greeting'), false, 'greeting without attachments skips title generation');
    assertEqual(generations(f).length, 0, 'no session/generateTitle RPC is sent for a pure greeting');
    assertEqual(readSessionTitle('greeting', f.root), undefined, 'conversation remains untitled placeholder after pure greeting');

    // A later substantive message seeds and titles cleanly.
    f.client.generate = async () => generatedReply('修复标题跳过逻辑', 'greeting');
    assertEqual(await f.titles.seedFromSend('greeting', '帮我修复自动标题的寒暄过滤逻辑', { hasAttachments: false }), '帮我修复自动标题的寒暄过滤逻辑', 'substantive follow-up seeds provisional title');
    assertEqual(await f.titles.firstTurnReady('greeting'), true, 'substantive follow-up runs title generation');
    assertEqual(generations(f).length, 1, 'exactly one title RPC fires for the substantive follow-up');
    assertEqual(readSessionTitle('greeting', f.root)?.title, '修复标题跳过逻辑', 'generated title applies after skipping the greeting opener');

    // Same greeting WITH attachments runs title generation immediately.
    f.client.generate = async () => generatedReply('分析截图报错', 'with-file');
    assertEqual(await f.titles.seedFromSend('with-file', '你好', { hasAttachments: true }), '你好', 'greeting with attachment still seeds');
    assertEqual(await f.titles.firstTurnReady('with-file'), true, 'greeting with attachment runs title generation');
    assertEqual(generations(f).length, 2, 'title RPC fires when attachments are present');
    assertEqual(readSessionTitle('with-file', f.root)?.title, '分析截图报错', 'attached conversation receives generated title');
  } finally {
    await cleanup(f);
  }
});

void h.finish(join(__dirname, 'session-titles-result.json'), 'session-titles').then(code => { process.exitCode = code; });
