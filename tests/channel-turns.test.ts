import { join } from 'node:path';
import { ChannelTurns, type ChannelTurnsDeps } from '../main/services/channels/turns';
import type { ChannelTurnInput } from '../main/services/channels/service';
import type { JsonObject } from '../main/services/service-types';
import { Harness, assertDeepEqual, assertEqual, assertRejects, waitFor } from './harness';

const h = new Harness();
const input = (key = 'wechat:sender'): ChannelTurnInput => ({ sessionKey: key, text: 'incoming', channelContext: { channelId: 'wechat', targetId: 'sender', chatType: 'direct', senderLabel: 'Fixture Sender' } });
function fixture() {
  const rows: JsonObject[] = [], sent: string[] = [], order: string[] = [];
  const sessions: ChannelTurnsDeps['sessions'] = {
    channelThread: async key => rows.find(row => row.id === key || (row.hostMetadata as { channel: { sourceSessionKey: string } })?.channel.sourceSessionKey === key),
    newSession: async options => {
      const row: JsonObject = { id: 'portable-thread', hostMetadata: options?.hostMetadata ?? {}, title: options?.title ?? '' }; rows.push(row); order.push('create'); return row;
    },
    setArchived: async id => { rows.find(row => row.id === id)!.archived = false; order.push('restore'); return { ok: true }; },
    sendAndWait: async (id, _payload, signal) => { signal?.throwIfAborted(); sent.push(id); order.push('send'); return { reply: 'answer' }; },
  };
  return { rows, sessions, sent, order, turns: new ChannelTurns({ sessions }) };
}
h.test('new channel turns persist a portable engine thread mapping and reuse it after host restart', async () => {
  const f = fixture(); assertDeepEqual(await f.turns.run(input(), new AbortController().signal), { reply: 'answer' }, 'first reply');
  assertDeepEqual(f.rows[0]?.hostMetadata, { threadSource: 'channel', channel: { sourceSessionKey: 'wechat:sender', channelId: 'wechat', accountId: 'default', targetId: 'sender', chatType: 'direct' } }, 'durable binding without message text or credentials');
  assertEqual(f.rows[0]?.title, 'WeChat · Fixture Sender', 'meaningful conversation title');
  await f.turns.close(); const restarted = new ChannelTurns({ sessions: f.sessions }); await restarted.run(input(), new AbortController().signal);
  assertDeepEqual(f.sent, ['portable-thread', 'portable-thread'], 'same thread survives host reconstruction'); assertEqual(f.rows.length, 1, 'no duplicate conversation'); await restarted.close();
});
h.test('legacy channel thread identities and archived history are reused before admission', async () => {
  const f = fixture(); f.rows.push({ id: 'wechat:sender', archived: true });
  await f.turns.run(input(), new AbortController().signal);
  assertDeepEqual(f.order, ['restore', 'send'], 'incoming message restores archived history first'); assertDeepEqual(f.sent, ['wechat:sender'], 'legacy history preserved'); await f.turns.close();
});
h.test('current channel context is scoped to the actual desktop conversation and cleared after failure', async () => {
  const f = fixture(); f.sessions.sendAndWait = async id => {
    assertEqual(f.turns.contextFor(id)?.sourceSessionKey, 'wechat:sender', 'MCP resolves the current external target');
    throw new Error('provider failed');
  };
  await assertRejects(() => f.turns.run(input(), new AbortController().signal), 'engine failed');
  assertEqual(f.turns.contextFor('portable-thread'), undefined, 'no stale target on a later desktop turn'); await f.turns.close();
});
h.test('duplicate arrivals cannot race during thread lookup and shutdown stops late creation', async () => {
  const f = fixture(); let release!: () => void;
  f.sessions.channelThread = async () => { await new Promise<void>(resolve => { release = resolve; }); return undefined; };
  const first = f.turns.run(input(), new AbortController().signal); void first.catch(() => {});
  await waitFor(() => !!release, 1000, 'lookup holds admission');
  await assertRejects(() => f.turns.run(input(), new AbortController().signal), 'duplicate lookup');
  const closing = f.turns.close(); release(); await closing; await assertRejects(() => first, 'shutdown cancels lookup result'); assertEqual(f.rows.length, 0, 'late result creates no thread');
});
h.test('shutdown cancels a live channel turn and awaits its actual owner drain', async () => {
  const f = fixture(); let release!: () => void, aborted = false, closed = false;
  f.sessions.sendAndWait = async (_id, _payload, signal) => {
    await new Promise<void>(resolve => { release = resolve; signal!.addEventListener('abort', () => { aborted = true; }, { once: true }); });
    signal!.throwIfAborted(); return { reply: 'never sent' };
  };
  const first = f.turns.run(input(), new AbortController().signal); void first.catch(() => {});
  await waitFor(() => !!release, 1000, 'engine is running'); const closing = f.turns.close().then(() => { closed = true; });
  assertEqual(aborted, true, 'cancellation delivered immediately'); assertEqual(closed, false, 'shutdown still owns pending reply');
  release(); await closing; await assertRejects(() => first, 'cancelled turn'); assertEqual(f.turns.contextFor('portable-thread'), undefined, 'context drained');
});
h.test('invalid source identities are rejected before engine discovery', async () => {
  const f = fixture(); let reads = 0; f.sessions.channelThread = async () => { reads++; return undefined; };
  await assertRejects(() => f.turns.run(input('telegram:forged'), new AbortController().signal), 'cross-platform identity');
  assertEqual(reads, 0, 'no engine work'); await f.turns.close();
});
h.test('direct messages on a Bot-bound channel enter the Bot home session and serialize when busy', async () => {
  const payloads: Array<{ id: string; payload: JsonObject }> = [];
  let working = true;
  let settledListener: (() => void) | undefined;
  const sessions: ChannelTurnsDeps['sessions'] = {
    channelThread: async () => { throw new Error('direct Bot turn must not look up standalone channel threads'); },
    newSession: async () => { throw new Error('direct Bot turn must not create standalone channel threads'); },
    setArchived: async () => ({ ok: true }),
    canStartHostedTurn: () => !working,
    sendAndWait: async (id, payload, signal) => {
      signal?.throwIfAborted();
      payloads.push({ id, payload: payload as JsonObject });
      return { reply: `reply:${String(payload.text)}` };
    },
  };
  const turns = new ChannelTurns({
    sessions,
    resolveBot: () => ({ id: 'bot-exec', name: 'Exec Bot', tone: 'cobalt', glyph: 'bot', paused: false, botDir: '/tmp/bot-exec' }),
    ensureBotHomeSession: async () => 'bot-home-1',
    onTurnSettled: listener => { settledListener = listener; return () => { settledListener = undefined; }; },
  });
  const firstPromise = turns.run(
    { sessionKey: 'wechat:alice', text: 'first dm', channelContext: { channelId: 'wechat', targetId: 'alice', chatType: 'direct' } },
    new AbortController().signal,
  );
  const secondPromise = turns.run(
    { sessionKey: 'wechat:bob', text: 'second dm', channelContext: { channelId: 'wechat', targetId: 'bob', chatType: 'direct', senderLabel: 'Bob' } },
    new AbortController().signal,
  );
  await waitFor(() => !!settledListener, 1000, 'waits while desktop turn owns Bot home session');
  assertEqual(payloads.length, 0, 'blocked while working');
  working = false;
  settledListener?.();
  const [r1, r2] = await Promise.all([firstPromise, secondPromise]);
  assertDeepEqual(r1, { reply: 'reply:first dm' }, 'first DM delivered');
  assertDeepEqual(r2, { reply: 'reply:second dm' }, 'second DM serialized on same home session');
  assertEqual(payloads[0]?.id, 'bot-home-1', 'targets Bot home session');
  assertEqual(payloads[0]?.payload.preserveTitle, true, 'preserves Bot home title');
  assertDeepEqual(payloads[0]?.payload.displayMetadata, {
    origin: 'channel',
    channelId: 'wechat',
    channelName: 'WeChat',
    chatType: 'direct',
    displayText: 'first dm',
  }, 'stamps channel provenance without raw target id as sender');
  assertDeepEqual(payloads[1]?.payload.displayMetadata, {
    origin: 'channel',
    channelId: 'wechat',
    channelName: 'WeChat',
    chatType: 'direct',
    displayText: 'second dm',
    senderLabel: 'Bob',
  }, 'stamps distinct human sender label when present');
  assertEqual(turns.isChannelTurn('bot-home-1'), true, 'recent channel turn stays recognized within grace window');
  turns.noteDirectTurnStarted('bot-home-1');
  assertEqual(turns.isChannelTurn('bot-home-1'), false, 'a new direct turn clears the channel grace window');
  await turns.close();
});
void h.finish(join(__dirname, 'channel-turns-result.json'), 'channel-turns').then(code => { process.exitCode = code; });
