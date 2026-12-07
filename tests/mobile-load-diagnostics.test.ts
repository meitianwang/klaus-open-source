import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import WebSocket, { WebSocketServer } from 'ws';
import { diagnosticFrame, diagnosticMetadata, diagnosticRequest, diagnosticResponse, MOBILE_DIAGNOSTIC_PHASES, MobileLoadDiagnostics } from '../main/services/mobile/load-diagnostics';
import { MobileRelay } from '../main/services/mobile/relay';
import { MobileSettingsStore } from '../main/services/mobile/settings';
import { encodedSocketFrame, ReliableDelivery } from '../main/services/mobile/transport';
import { object, type JsonObject } from '../main/services/service-types';
import { Harness, sleep, waitFor } from './harness';
import { mobileFixture } from './mobile-fixture';
import { MobileDiagnosticLog, MobileDiagnosticsSwitch } from '../main/services/mobile/diagnostic-log';

const h = new Harness();
const request = (id: string = randomUUID(), operation = 'follow'): JsonObject => ({ type: operation === 'catalog' ? 'catalog_sync' : 'follow_task',
  diagnosticTraceId: id, diagnosticOperation: operation });

void (async () => {
  await h.test('loading diagnostic contract preserves normal transport and limits records', () => {
    const vector = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/mobile-load-diagnostics-vectors.json'), 'utf8'));
    assert.equal(vector.oldClientBehavior, 'unchanged-no-diagnostic-records');
    assert.equal(vector.crossDeviceClockSubtraction, false);
    assert.equal(vector.desktopMaxTracesPerPeer, 64);
    assert.equal(vector.desktopRecordWindowMs, 60_000);
    assert.equal(vector.crossLayerClockSubtraction, false);
    assert.deepEqual(vector.phases.desktop, [...MOBILE_DIAGNOSTIC_PHASES]);
    assert.equal(vector.desktopCurrentLogMaxBytes + vector.desktopPreviousLogMaxBytes, 4 * 1024 * 1024);
    // The phone app's phase list is checked against vector.phases.phone by the phone app's repository.
    assert(Array.isArray(vector.phases.phone) && vector.phases.phone.length > 0, 'the vector names the phone phases');
  });
  await h.test('only matching operations and random UUIDs admit diagnostic metadata', () => {
    assert.equal(diagnosticRequest({ type: 'catalog_sync', requestId: 'normal' }), undefined);
    assert.equal(diagnosticRequest({ ...request(), diagnosticTraceId: 'private-session-name' }), undefined);
    assert.equal(diagnosticRequest({ ...request(), diagnosticOperation: 'catalog' }), undefined);
    assert.equal(diagnosticRequest({ ...request(), type: 'send_message' }), undefined);
    const valid = request(randomUUID().toUpperCase());
    assert.equal(diagnosticRequest({ type: 'client_message', message: valid })?.diagnosticTraceId, String(valid.diagnosticTraceId).toLowerCase());
    assert.equal(diagnosticMetadata({ ...valid, diagnosticOperation: {} }), undefined);
  });
  await h.test('diagnostic records whitelist fields and measure monotonic elapsed time', () => {
    let now = 100;
    const records: JsonObject[] = [], log = new MobileLoadDiagnostics(row => records.push(row), () => now);
    const metadata = log.begin(request()); now += 45;
    log.record(metadata, 'history_prepared', { count: 4, bytes: 128, body: 'private-text', token: 'private-token', url: 'https://private',
      errorCode: 'raw-private-error', sequence: NaN, durationMs: Infinity, path: '/private', sessionId: 'private-session' });
    assert.equal(records[1]!.elapsedMs, 45);
    assert.equal(records[1]!.count, 4); assert.equal(records[1]!.bytes, 128);
    assert.equal(JSON.stringify(records).includes('private'), false);
    assert.equal('durationMs' in records[1]!, false); assert.equal('sequence' in records[1]!, false);
    now -= 200; log.record(metadata, 'request_admitted'); assert.equal(records.at(-1)!.elapsedMs, 0);
    log.record(metadata, 'private-phase'); assert.equal(records.length, 3);
  });
  await h.test('diagnostics cannot throw through transport and retain bounded trace state', () => {
    let now = 0; let emitted = 0;
    const log = new MobileLoadDiagnostics(() => { emitted++; throw new Error('unavailable logger'); }, () => now);
    assert.doesNotThrow(() => log.begin(request()));
    for (let index = 0; index < 63; index++) assert(log.begin(request()));
    assert(log.begin(request())); assert.equal(emitted, 66);
    assert.equal((log as unknown as { traces: Map<string, unknown> }).traces.size, 64);
    now = 600_000; assert(log.begin(request()));
    const records: JsonObject[] = [], bounded = new MobileLoadDiagnostics(row => records.push(row), () => now);
    const metadata = bounded.begin(request());
    for (let index = 0; index < 2000; index++) bounded.record(metadata, 'write_complete');
    assert.equal(records.length, 62);
    bounded.finish(metadata); bounded.close();
    assert.equal(records.length, 63);
    assert.equal(records.at(-1)!.phase, 'request_complete');
  });
  await h.test('a failed write cannot later be reported as a completed diagnostic request', () => {
    const records: JsonObject[] = [], log = new MobileLoadDiagnostics(row => records.push(row));
    const metadata = log.begin(request());
    log.finish(metadata, 'limit'); log.finish(metadata); log.close();
    assert.deepEqual(records.map(row => row.phase), ['request_received', 'failed']);
    assert.equal(records[1]!.errorCode, 'limit');
  });
  await h.test('disconnects identify unfinished traces without recording identifiers or reasons', () => {
    const records: JsonObject[] = [], log = new MobileLoadDiagnostics(row => records.push(row));
    const finished = log.begin(request()), pending = log.begin(request());
    log.finish(finished); log.close();
    assert.equal(records.filter(row => row.phase === 'disconnected').length, 1);
    assert.equal(records.at(-1)!.traceId, pending!.diagnosticTraceId);
  });
  await h.test('reliable response metadata survives physical chunking and replay without body logging', () => {
    const delivery = new ReliableDelivery(), metadata = diagnosticRequest(request())!;
    const body = diagnosticResponse({ type: 'task_history', text: 'private-body'.repeat(40_000) }, metadata);
    const frames = delivery.enqueue(body);
    assert(frames.length > 1);
    assert(frames.every(frame => frame.type === 'server_message_chunk' && frame.diagnosticTraceId === metadata.diagnosticTraceId && frame.diagnosticMessage === 'task_history'));
    assert.equal(JSON.parse(encodedSocketFrame(frames[0]!).text).diagnosticTraceId, metadata.diagnosticTraceId);
    assert.deepEqual(delivery.replay(0).frames, frames);
    const plain = new ReliableDelivery().enqueue({ type: 'task_snapshot', text: 'normal' });
    assert.equal('diagnosticTraceId' in plain[0]!, false);
    const records: JsonObject[] = [], log = new MobileLoadDiagnostics(row => records.push(row)); log.begin(request(metadata.diagnosticTraceId));
    log.record(metadata, 'send_queued', body);
    assert.equal(JSON.stringify(records).includes('private-body'), false);
  });
  await h.test('real mobile socket records history preparation and completed chunk writes for one trace', async () => {
    const records: JsonObject[] = [], f = await mobileFixture({ diagnosticsEnabled: () => true, log: (event, fields) => { if (event === 'load_diagnostic') records.push(fields); } });
    try {
      f.histories.set('s1', [{ type: 'assistant', text: 'private-transcript'.repeat(35_000) }]);
      f.intercept(async channel => { if (channel === 'session:read') await sleep(25); return undefined; });
      await f.enable(); const client = await f.connect(true); await client.next('hello');
      client.socket.send(JSON.stringify({ type: 'transport_resume', clientId: 'diagnostic-fixture', lastServerSeq: 0 })); await client.next('transport_ready');
      const metadata = request();
      client.socket.send(JSON.stringify({ type: 'client_message', seq: 1, message: { ...metadata, sessionId: 's1', transportRequestId: 'follow-fixture', historyRead: true, foreground: true } }));
      await waitFor(() => records.some(row => row.phase === 'request_complete'), 5000, 'Diagnostic follow completes');
      assert(records.some(row => row.phase === 'history_prepared'));
      assert(records.some(row => row.phase === 'snapshot_prepared'));
      assert(records.some(row => row.phase === 'write_complete' && row.messageKind === 'task_history' && Number(row.wireBytes) > 500_000));
      assert(records.every(row => row.traceId === metadata.diagnosticTraceId));
      assert.equal(JSON.stringify(records).includes('private-transcript'), false);
      assert.equal(JSON.stringify(records).includes('s1'), false);
      assert(client.messages.some(row => row.type === 'server_message_chunk' && row.diagnosticTraceId === metadata.diagnosticTraceId));
    } finally { await f.close(); }
  });
  await h.test('catalog diagnostics preserve pages and ordinary clients emit no diagnostic records', async () => {
    const records: JsonObject[] = [], f = await mobileFixture({
      catalogPage: async () => ({ rows: [], sourceWatermarks: {}, membershipFingerprint: 'empty', metadataFingerprint: 'empty' }),
      catalogRow: async () => null,
      diagnosticsEnabled: () => true,
      log: (event, fields) => { if (event === 'load_diagnostic') records.push(fields); },
    });
    try {
      await f.enable(); const client = await f.connect(true); await client.next('hello');
      client.socket.send(JSON.stringify({ type: 'catalog_sync', requestId: 'ordinary' })); await client.next('catalog_page');
      assert.equal(records.length, 0);
      const metadata = request(randomUUID(), 'catalog');
      client.socket.send(JSON.stringify({ ...metadata, requestId: 'diagnostic-catalog' }));
      const page = await client.next('catalog_page');
      assert.equal(page.diagnosticTraceId, metadata.diagnosticTraceId);
      await waitFor(() => records.some(row => row.phase === 'request_complete'), 2000, 'Diagnostic catalog completes');
      assert(records.some(row => row.phase === 'catalog_page_prepared'));
    } finally { await f.close(); }
  });
  await h.test('capture switch is quiet while preserving response correlation metadata', () => {
    let enabled = false, now = 10;
    const rows: JsonObject[] = [], log = new MobileLoadDiagnostics(row => rows.push(row), () => now, { enabled: () => enabled });
    const payload = request(), metadata = log.begin(payload);
    assert(metadata); log.record(metadata, 'history_prepared'); assert.equal(rows.length, 0);
    assert.equal(diagnosticResponse({ type: 'task_history' }, metadata).diagnosticTraceId, payload.diagnosticTraceId);
    enabled = true; log.begin(payload); now += 5; log.record(metadata, 'history_prepared');
    assert.equal(rows.length, 2);
    enabled = false; log.reset(); enabled = true;
    log.finish(metadata); log.record(metadata, 'write_complete'); assert.equal(rows.length, 2);
  });
  await h.test('bridge layer has its own monotonic origin and measures only observed pause overlap', () => {
    let now = 100;
    const rows: JsonObject[] = [], log = new MobileLoadDiagnostics(row => rows.push(row), () => now, { layer: 'outerRelay' });
    const metadata = log.begin(request())!;
    now = 125; log.flow(true); now = 150; log.flow(true); now = 225; log.flow(false);
    const resumed = rows.find(row => row.phase === 'bridge_flow_resumed')!;
    assert.equal(resumed.durationMs, 100); assert.equal(resumed.elapsedMs, 125);
    assert(rows.every(row => row.layer === 'outerRelay' && row.clockOrigin === 'request_received'));
    log.finish(metadata); log.close(); assert.equal(rows.at(-1)!.phase, 'bridge_transfer_complete');
    const replay = diagnosticMetadata({ ...request(), diagnosticMessage: 'task_history' })!;
    now = 400; log.observeResponse(replay); log.record(replay, 'bridge_response_received');
    assert.equal(rows.at(-1)!.clockOrigin, 'first_response_observed'); assert.equal(rows.at(-1)!.elapsedMs, 0);
  });
  await h.test('bridge collector close and lifetime limits are not loading failures', () => {
    let now = 1;
    const rows: JsonObject[] = [], log = new MobileLoadDiagnostics(row => rows.push(row), () => now, { layer: 'outerRelay' });
    const metadata = log.begin(request())!;
    for (let index = 0; index < 2000; index++) log.record(metadata, 'bridge_response_received');
    now = 60_002;
    const next = log.begin(request()); assert(next);
    assert.equal(rows.at(-1)!.phase, 'bridge_request_received');
    log.close();
    assert(rows.filter(row => row.phase === 'collection_closed').every(row => row.errorCode === undefined));
    assert.equal(rows.some(row => row.phase === 'failed' || row.phase === 'disconnected'), false);
  });
  await h.test('bridge parser rejects malformed chunks and never returns their body', () => {
    const metadata = diagnosticRequest(request())!;
    const text = JSON.stringify({ type: 'server_message_chunk', ...metadata, diagnosticMessage: 'task_history', seq: 7, index: 0, count: 2, data: 'private-base64' });
    const frame = diagnosticFrame(text)!;
    assert.equal(frame.fields.chunkCount, 2); assert.equal(frame.last, false);
    assert.equal(JSON.stringify(frame).includes('private'), false);
    assert.equal(diagnosticFrame(text.replace('"count":2', '"count":0')), undefined);
    assert.equal(diagnosticFrame('x'.repeat(200_000)), undefined);
    assert.equal(diagnosticFrame(JSON.stringify({ type: 'client_message', seq: 8, message: request() }), true)?.fields.sequence, 8);
  });
  await h.test('counter overflow is explicit and cannot fabricate saturated wire bytes', () => {
    const rows: JsonObject[] = [], log = new MobileLoadDiagnostics(row => rows.push(row));
    const metadata = log.begin(request())!;
    assert.equal(log.wrote(metadata, 512 * 1024 * 1024), 512 * 1024 * 1024);
    assert.equal(log.wrote(metadata, 1), undefined);
    log.record(metadata, 'write_complete', { wireBytes: 512 * 1024 * 1024 });
    assert.equal(rows.at(-1)!.counterLimited, true); assert.equal('wireBytes' in rows.at(-1)!, false);
    const unavailable = new MobileLoadDiagnostics(() => { throw new Error('sink'); }, () => { throw new Error('clock'); });
    assert.doesNotThrow(() => { unavailable.begin(request()); unavailable.close(); });
  });
  await h.test('captured bridge arrival is not moved by metadata inspection', () => {
    let now = 125;
    const rows: JsonObject[] = [], log = new MobileLoadDiagnostics(row => rows.push(row), () => now, { layer: 'outerRelay' });
    const metadata = log.begin(request(), 100)!;
    assert.equal(rows[0]!.elapsedMs, 0);
    now = 400; log.record(metadata, 'bridge_response_received', {}, 350);
    assert.equal(rows.at(-1)!.elapsedMs, 250);
  });
  await h.test('engine preference cache defaults off and rejects stale re-enable responses', async () => {
    const pending: ((value: unknown) => void)[] = []; let resets = 0;
    const setting = new MobileDiagnosticsSwitch(() => new Promise(resolve => pending.push(resolve)), () => { resets++; });
    assert.equal(setting.enabled(), false);
    const first = setting.refresh(), second = setting.refresh();
    pending[1]!(false); await second; pending[0]!('on'); await first;
    assert.equal(setting.enabled(), false); assert.equal(resets, 0);
    const third = setting.refresh(); pending[2]!('on'); await third;
    assert.equal(setting.enabled(), true); assert.equal(resets, 1);
    const last = setting.refresh(); setting.close(); pending[3]!('on'); await last;
    assert.equal(setting.enabled(), false);
  });
  await h.test('loading log creates no file when off and filters fields at the file boundary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'klaus-loading-log-'));
    try {
      let enabled = false;
      const sink = new MobileDiagnosticLog(root, () => enabled), rows: JsonObject[] = [];
      const log = new MobileLoadDiagnostics(row => rows.push(row));
      log.begin(request());
      sink.write(rows[0]!);
      await assert.rejects(lstat(sink.path));
      enabled = true;
      sink.write({ ...rows[0]!, body: 'private-body', url: 'https://private', token: 'private-token', path: '/private' });
      await sink.close();
      const text = await readFile(sink.path, 'utf8'), row = JSON.parse(text).record;
      assert.equal(text.includes('private'), false); assert.equal(row.layer, 'localService');
      assert.equal(row.phase, 'request_received');
      if (process.platform !== 'win32') assert.equal((await lstat(sink.path)).mode & 0o777, 0o600);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await h.test('loading log rotates two bounded files and drains accepted writes on close', async () => {
    const root = await mkdtemp(join(tmpdir(), 'klaus-loading-log-'));
    try {
      const sink = new MobileDiagnosticLog(root, () => true, 2048);
      const log = new MobileLoadDiagnostics(row => sink.write(row));
      for (let index = 0; index < 40; index++) log.begin(request());
      await sink.close();
      assert((await lstat(sink.path)).size <= 2048);
      assert((await lstat(sink.path + '.previous')).size <= 2048);
      for (const path of [sink.path, sink.path + '.previous']) {
        for (const line of (await readFile(path, 'utf8')).trim().split('\n')) assert.equal(JSON.parse(line).record.schemaVersion, 1);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await h.test('diagnostic file failures cannot overwrite a symlink target or affect transport', async () => {
    const root = await mkdtemp(join(tmpdir(), 'klaus-loading-log-'));
    try {
      const sink = new MobileDiagnosticLog(root, () => true), target = join(root, 'protected');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(root, 'logs')); await writeFile(target, 'unchanged');
      await symlink(target, sink.path);
      const log = new MobileLoadDiagnostics(row => sink.write(row));
      assert.doesNotThrow(() => log.begin(request()));
      await sink.close();
      assert.equal(await readFile(target, 'utf8'), 'unchanged');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await h.test('foreground follow preempts background hydration and snapshot sequencing without breaking monotonic reliable seq or dropping live patches', async () => {
    const f = await mobileFixture({
      catalogPage: async () => ({ rows: [], sourceWatermarks: {}, membershipFingerprint: 'empty', metadataFingerprint: 'empty' }),
      catalogRow: async sessionId => ({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1 }),
    });
    try {
      f.sessions.push(
        { id: 'fg', title: 'Foreground', createdAt: 1, updatedAt: 4 },
        { id: 'bg1', title: 'Background 1', createdAt: 1, updatedAt: 3 },
        { id: 'bg2', title: 'Background 2', createdAt: 1, updatedAt: 2 },
        { id: 'bg3', title: 'Background 3', createdAt: 1, updatedAt: 1 },
      );
      f.histories.set('fg', [{ id: 'fg-m1', type: 'assistant', text: 'foreground-saved-answer' }]);
      f.histories.set('bg1', [{ id: 'bg1-m1', type: 'assistant', text: 'bulk-bg1-'.repeat(24_000) }]);
      f.histories.set('bg2', [{ id: 'bg2-m1', type: 'assistant', text: 'bulk-bg2-'.repeat(24_000) }]);
      f.histories.set('bg3', [{ id: 'bg3-m1', type: 'assistant', text: 'bulk-bg3-'.repeat(24_000) }]);
      f.intercept(async (channel, payload) => {
        const sid = String(object(payload).sessionId ?? '');
        if (channel === 'session:read') {
          await sleep(sid === 'bg1' ? 18 : sid === 'fg' ? 40 : 65);
          return undefined;
        }
        if (channel === 'session:follow') {
          await sleep(sid === 'bg1' ? 10 : sid === 'fg' ? 10 : 30);
          return undefined;
        }
        return undefined;
      });
      await f.enable();
      f.bridge.publishEngineEvent({ type: 'stream_mode', mode: 'requesting', sessionId: 'bg1' }, f.owner());
      f.bridge.publishEngineEvent({ type: 'stream_mode', mode: 'requesting', sessionId: 'bg2' }, f.owner());
      f.bridge.publishEngineEvent({ type: 'stream_mode', mode: 'requesting', sessionId: 'bg3' }, f.owner());
      const client = await f.connect(true);
      await client.next('hello');
      client.socket.send(JSON.stringify({ type: 'transport_resume', clientId: 'priority-peer', lastServerSeq: 0 }));
      await client.next('transport_ready');

      // bg1 + bg2 occupy the 2 background slots; bg3 queues in pending; fg arrives at t=10ms.
      client.socket.send(JSON.stringify({ type: 'client_message', seq: 1, message: { type: 'follow_task', sessionId: 'bg1', transportRequestId: 'req-bg1', historyRead: true, foreground: false } }));
      client.socket.send(JSON.stringify({ type: 'client_message', seq: 2, message: { type: 'follow_task', sessionId: 'bg2', transportRequestId: 'req-bg2', historyRead: true, foreground: false } }));
      client.socket.send(JSON.stringify({ type: 'client_message', seq: 3, message: { type: 'follow_task', sessionId: 'bg3', transportRequestId: 'req-bg3', historyRead: true, foreground: false } }));
      await sleep(10);
      client.socket.send(JSON.stringify({ type: 'client_message', seq: 4, message: { type: 'follow_task', sessionId: 'fg', transportRequestId: 'req-fg', historyRead: true, foreground: true } }));
      // At t=35ms, bg1 has already finished session:follow (18+10=28ms) and is parked inside
      // yieldBackgroundSnapshotToForeground waiting for fg (~10+50=60ms). Emit a live delta on bg1!
      await sleep(25);
      f.bridge.publishEngineEvent({ type: 'text_delta', sessionId: 'bg1', turnId: 't-bg1', delta: 'live-during-foreground-yield' }, f.owner());

      const decodeDelivered = (): { seq: number; message: JsonObject }[] => {
        const chunks = new Map<number, { count: number; parts: Map<number, string> }>();
        const out: { seq: number; message: JsonObject }[] = [];
        for (const frame of client.messages) {
          if (frame.type === 'server_message' && typeof frame.seq === 'number') {
            out.push({ seq: frame.seq, message: object(frame.message) });
          } else if (frame.type === 'server_message_chunk' && typeof frame.seq === 'number') {
            let entry = chunks.get(frame.seq);
            if (!entry) { entry = { count: Number(frame.count), parts: new Map() }; chunks.set(frame.seq, entry); }
            entry.parts.set(Number(frame.index), String(frame.data));
            if (entry.parts.size === entry.count) {
              const joined = Buffer.concat([...Array(entry.count).keys()].map(idx => Buffer.from(entry.parts.get(idx)!, 'base64'))).toString('utf8');
              out.push({ seq: frame.seq, message: object(JSON.parse(joined)) });
            }
          }
        }
        return out;
      };

      await waitFor(() => {
        const delivered = decodeDelivered();
        return ['fg', 'bg1', 'bg2', 'bg3'].every(id => delivered.some(row => row.message.type === 'task_follow_ready' && row.message.sessionId === id));
      }, 3000, 'Foreground and background follows settle');
      await sleep(40);

      const delivered = decodeDelivered();
      for (let i = 0; i < delivered.length; i++) {
        assert.equal(delivered[i]!.seq, i + 1, `reliable sequence must stay strictly consecutive at index ${i}`);
      }
      const fgSnapshotSeq = delivered.find(row => row.message.type === 'task_snapshot' && row.message.sessionId === 'fg')!.seq;
      for (const bgId of ['bg1', 'bg2', 'bg3']) {
        const bgSnapshotSeq = delivered.find(row => row.message.type === 'task_snapshot' && row.message.sessionId === bgId)!.seq;
        assert(fgSnapshotSeq < bgSnapshotSeq,
          `expected foreground snapshot seq (${fgSnapshotSeq}) before ${bgId} snapshot (${bgSnapshotSeq})`);
      }
      const fgHistorySeq = delivered.find(row => row.message.type === 'task_history' && row.message.sessionId === 'fg')!.seq;
      const bg3HistorySeq = delivered.find(row => row.message.type === 'task_history' && row.message.sessionId === 'bg3')!.seq;
      assert(fgHistorySeq < bg3HistorySeq, `queued background hydration bg3 (${bg3HistorySeq}) must yield to foreground hydration fg (${fgHistorySeq})`);
      const bg1Serialized = JSON.stringify(delivered.filter(row => row.message.sessionId === 'bg1').map(row => row.message));
      assert(bg1Serialized.includes('live-during-foreground-yield'), 'live background delta emitted during foreground yield must not be dropped');
    } finally { await f.close(); }
  });
  await h.test('relay outbound scheduler prioritizes interactive mobile frames over bulk lanes under WAN backpressure and purges remotely closed lanes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'klaus-relay-scheduler-'));
    const localClients = new Map<string, WebSocket>();
    let nextLocalId = 0;
    const localServer = createServer();
    const localWss = new WebSocketServer({ server: localServer, maxPayload: 36 * 1024 * 1024 });
    const relayFrames: { atMs: number; frame: JsonObject }[] = [];
    let relayServerSocket: WebSocket | undefined;
    const cloudServer = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    const relayWss = new WebSocketServer({ server: cloudServer, maxPayload: 36 * 1024 * 1024 });
    let relay: MobileRelay | undefined;

    try {
      localWss.on('connection', socket => {
        const tag = `local-${++nextLocalId}`;
        localClients.set(tag, socket);
        socket.on('message', raw => {
          const msg = object(JSON.parse(raw.toString()));
          if (msg.type === 'burst_bulk') {
            const count = Number(msg.count ?? 12);
            const chunk = 'B'.repeat(Number(msg.bytes ?? 96_000));
            for (let index = 0; index < count; index++) {
              socket.send(JSON.stringify({ type: 'bulk_chunk', index, data: chunk }));
            }
          } else if (msg.type === 'interactive_read') {
            socket.send(JSON.stringify({ type: 'server_message', seq: 1, message: { type: 'task_history', sessionId: 's-fg', text: 'F'.repeat(24_000) } }));
            socket.send(JSON.stringify({ type: 'server_message', seq: 2, message: { type: 'task_snapshot', sessionId: 's-fg', revision: 1 } }));
            socket.send(JSON.stringify({ type: 'server_message', seq: 3, message: { type: 'task_follow_ready', sessionId: 's-fg' } }));
          } else if (msg.type === 'close_cleanly') {
            socket.send(JSON.stringify({ type: 'final_before_close', ok: true }));
            socket.close(1000, 'done');
          }
        });
      });
      localServer.listen(0, '127.0.0.1');
      await once(localServer, 'listening');
      const localPort = (localServer.address() as { port: number }).port;

      relayWss.on('connection', socket => {
        relayServerSocket = socket;
        socket.on('message', raw => {
          const frame = object(JSON.parse(raw.toString()));
          relayFrames.push({ atMs: performance.now(), frame });
          if (frame.type === 'desktop_hello') {
            socket.send(JSON.stringify({ type: 'desktop_hello_ack', friendsMessaging: 0, remoteAccessEnabled: true }));
          }
        });
      });
      cloudServer.listen(0, '127.0.0.1');
      await once(cloudServer, 'listening');
      const cloudPort = (cloudServer.address() as { port: number }).port;
      const relayURL = `http://127.0.0.1:${cloudPort}`;
      const baseSettings = new MobileSettingsStore(root, relayURL, {}).read();
      relay = new MobileRelay({ ...baseSettings, enabled: true, allowDesktopRemoteExecution: true, localBaseURL: `http://127.0.0.1:${localPort}` }, {
        configRoot: root,
        account: () => ({ token: 'tok', userId: 'u1' }),
        machineIdentifier: async () => 'sched-machine',
        outboundHighWaterBytes: 32 * 1024,
        outboundQuantumBytes: 32 * 1024,
        localBackpressureHighBytes: 256 * 1024,
        localBackpressureLowBytes: 128 * 1024,
      });

      relay.start();
      await waitFor(() => relay!.status().connected && Boolean(relayServerSocket), 3000, 'Relay connected');
      const clientRelaySocket = (relay as unknown as { socket: WebSocket }).socket;
      let simulatedBufferedBytes = 0;
      const originalSend = clientRelaySocket.send.bind(clientRelaySocket);
      Object.defineProperty(clientRelaySocket, 'bufferedAmount', { get: () => simulatedBufferedBytes, configurable: true });
      (clientRelaySocket as unknown as { send: (...args: unknown[]) => void }).send = (data: unknown, ...rest: unknown[]) => {
        const bytes = typeof data === 'string' ? Buffer.byteLength(data) : Buffer.isBuffer(data) ? data.length : 0;
        simulatedBufferedBytes += bytes;
        const drainMs = Math.max(4, Math.round((bytes / (320 * 1024)) * 1000));
        setTimeout(() => { simulatedBufferedBytes = Math.max(0, simulatedBufferedBytes - bytes); }, drainMs);
        return (originalSend as (...a: unknown[]) => void)(data, ...rest);
      };

      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_open', clientId: 'bulk-desktop', catalogSync: 0 }));
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_open', clientId: 'stale-mobile', catalogSync: 1 }));
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_open', clientId: 'phone-fg', catalogSync: 1 }));
      await waitFor(() => localClients.size === 3, 2000, 'Three virtual lanes opened');

      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_message', clientId: 'bulk-desktop', data: JSON.stringify({ type: 'burst_bulk', count: 14, bytes: 96_000 }) }));
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_message', clientId: 'stale-mobile', data: JSON.stringify({ type: 'burst_bulk', count: 10, bytes: 80_000 }) }));
      await waitFor(() => relayFrames.some(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'bulk-desktop'), 2000, 'Bulk transfer started');

      // Remotely disconnect stale-mobile while its remaining chunks are still queued in its lane.
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_close', clientId: 'stale-mobile', code: 1001 }));
      const staleCountAtClose = relayFrames.filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'stale-mobile').length;

      const requestAt = performance.now();
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_message', clientId: 'phone-fg', data: JSON.stringify({ type: 'interactive_read' }) }));
      await waitFor(() => relayFrames.filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'phone-fg').length === 3, 2000, 'Interactive phone frames delivered');

      const phoneDeliveredAt = relayFrames.filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'phone-fg').at(-1)!.atMs;
      const phoneLatencyMs = phoneDeliveredAt - requestAt;
      const bulkDeliveredBeforePhoneDone = relayFrames.filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'bulk-desktop' && row.atMs <= phoneDeliveredAt).length;
      assert(bulkDeliveredBeforePhoneDone < 6, `interactive phone frames should preempt queued bulk tail (bulk delivered before phone finished: ${bulkDeliveredBeforePhoneDone}/14)`);
      assert(phoneLatencyMs < 800, `expected interactive phone latency < 800ms on 320KB/s link, got ${Math.round(phoneLatencyMs)}ms`);

      await waitFor(() => relayFrames.filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'bulk-desktop').length === 14, 8000, 'All bulk frames still complete without loss');
      const bulkIndices = relayFrames
        .filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'bulk-desktop')
        .map(row => Number(object(JSON.parse(String(row.frame.data))).index));
      assert.deepEqual(bulkIndices, [...Array(14).keys()], 'per-client bulk lane must stay strictly FIFO without loss');

      const phoneSeqs = relayFrames
        .filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'phone-fg')
        .map(row => Number(object(JSON.parse(String(row.frame.data))).seq));
      assert.deepEqual(phoneSeqs, [1, 2, 3], 'per-client interactive lane must preserve monotonic reliable seq');

      const staleCountFinal = relayFrames.filter(row => row.frame.type === 'mobile_ws_message' && row.frame.clientId === 'stale-mobile').length;
      assert(staleCountFinal <= staleCountAtClose + 1 && staleCountFinal < 10, `expected remotely closed lane backlog to be purged immediately, got ${staleCountFinal}/10 sent`);

      // Verify local clean close still flushes mobile_ws_close AFTER the client's final message.
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_open', clientId: 'clean-close', catalogSync: 1 }));
      await waitFor(() => localClients.size === 4, 2000, 'Clean close lane opened');
      relayServerSocket!.send(JSON.stringify({ type: 'mobile_ws_message', clientId: 'clean-close', data: JSON.stringify({ type: 'close_cleanly' }) }));
      await waitFor(() => relayFrames.some(row => row.frame.type === 'mobile_ws_close' && row.frame.clientId === 'clean-close'), 2000, 'Clean close frame delivered');
      const cleanEvents = relayFrames.filter(row => row.frame.clientId === 'clean-close').map(row => String(row.frame.type));
      assert.deepEqual(cleanEvents, ['mobile_ws_message', 'mobile_ws_close']);
    } finally {
      await relay?.close();
      for (const s of localClients.values()) try { s.terminate(); } catch {}
      try { relayServerSocket?.terminate(); } catch {}
      await new Promise<void>(resolve => localWss.close(() => { localServer.close(() => resolve()); resolve(); }));
      await new Promise<void>(resolve => relayWss.close(() => { cloudServer.close(() => resolve()); resolve(); }));
      await rm(root, { recursive: true, force: true });
    }
  });
  process.exitCode = await h.finish(join(__dirname, '../mobile-load-diagnostics-result.json'), 'mobile-load-diagnostics');
})();
