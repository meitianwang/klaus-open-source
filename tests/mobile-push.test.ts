import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { MobileRelay } from "../main/services/mobile/relay";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MobilePushOutbox, sanitizeMobilePushLabel, sanitizeMobilePushPreviewText } from "../main/services/mobile/push.js";
import { DesktopNotifications } from "../main/services/notifications.js";
import { mobileFixture } from "./mobile-fixture.js";
import { waitFor } from "./harness.js";

const vector = JSON.parse(readFileSync(join(__dirname, "../../contracts/vectors/mobile-push-vectors.json"), "utf8"));

test("push outbox survives relay disconnection, stays account-scoped and acknowledges exactly one event", async () => {
  const root = await mkdtemp(join(tmpdir(), "klaus-push-outbox-"));
  try {
    const original = new MobilePushOutbox(root, "account-a");
    await original.enqueue({ kind: "done", eventId: "done:session-a:turn-a", sessionId: "session-a", occurredAt: Date.now() });
    await original.enqueue({ kind: "failed", eventId: "failed:session-b:turn-b", sessionId: "session-b", occurredAt: Date.now() });
    const restored = new MobilePushOutbox(root, "account-a"); await restored.ready;
    assert.equal(restored.notices().length, 2);
    await restored.acknowledge("done:session-a:turn-a");
    assert.equal(restored.notices()[0]!.sessionId, "session-b");
    const other = new MobilePushOutbox(root, "account-b"); await other.ready;
    assert.deepEqual(other.notices(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("push outbox deduplicates stable IDs, drops expired events and bounds retained records", async () => {
  const root = await mkdtemp(join(tmpdir(), "klaus-push-limit-"));
  try {
    const outbox = new MobilePushOutbox(root, "account-a");
    for (let i = 0; i < 140; i++) await outbox.enqueue({ kind: "permission", sessionId: "s", eventId: "permission:s:r-" + i, occurredAt: Date.now() });
    assert.equal(outbox.notices().length, 128);
    const last = outbox.notices().at(-1)!; await outbox.enqueue(last);
    assert.equal(outbox.notices().length, 128);
    await outbox.enqueue({ kind: "done", sessionId: "s", eventId: "done:s:expired", occurredAt: Date.now() - 3_700_000 });
    assert(!outbox.notices().some(row => row.eventId.endsWith("expired")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("task push eligibility ignores desktop focus but excludes private chats, empty completion and user stops", () => {
  const notices: unknown[] = [];
  const observer = new DesktopNotifications({ focused: () => true, setting: () => "on", rendererId: id => id,
    isBackground: () => false, isPrivate: id => id === "private", show: () => assert.fail("Focused desktop cannot show a banner"),
    sound: () => assert.fail("Focused desktop cannot sound"), log: () => {},
    mobileOutcome: (sessionId, turnId, failed) => notices.push({ sessionId, turnId, failed }) });
  const complete = (sessionId: string, turnId: string, stopReason: string, finalText: string) => observer.observeEngine({
    type: "turnCompleted", params: { sessionId, turnId, result: { stopReason, finalText } } });
  for (const row of vector.taskOutcomeCases) complete(row.sessionId, row.turnId, row.stopReason, row.finalText);
  assert.deepEqual(notices, vector.taskOutcomeCases.filter((row: { expected: string | null }) => row.expected !== null)
    .map((row: { sessionId: string; turnId: string; expected: string }) => ({ sessionId: row.sessionId, turnId: row.turnId, failed: row.expected === 'failed' })));
});

test("a late request acknowledgement cannot remove a newer resolved marker", async () => {
  const root = await mkdtemp(join(tmpdir(), "klaus-push-resolution-"));
  try {
    const outbox = new MobilePushOutbox(root, "account-a");
    const notice = { kind: "permission" as const, sessionId: "s", eventId: "permission:s:r", occurredAt: Date.now() };
    await outbox.enqueue(notice);
    await outbox.enqueue({ ...notice, resolved: true });
    await outbox.acknowledge(notice.eventId, false);
    assert.equal(outbox.notices()[0]?.resolved, true);
    await outbox.acknowledge(notice.eventId, true);
    assert.deepEqual(outbox.notices(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an unacknowledged durable push retries over the same healthy relay after temporary server failure", async () => {
  const root = await mkdtemp(join(tmpdir(), 'klaus-push-retry-'));
  const server = createServer(), ws = new WebSocketServer({ server });
  let connections = 0, attempts = 0;
  let accepted!: () => void;
  const acceptance = new Promise<void>(resolve => { accepted = resolve; });
  ws.on('connection', socket => {
    connections++;
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString());
      if (frame.type !== 'push_event') return;
      attempts++;
      if (attempts === 1) return;
      socket.send(JSON.stringify({ type: 'push_event_ack', eventId: frame.event.eventId })); accepted();
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const relay = new MobileRelay({ enabled: true, port: 0, token: 'local-token', relayURL: origin,
    relayOverride: null, relayId: 'fixture_relay_id', relaySecret: 'fixture-secret',
    allowLockedComputerUse: false, allowDesktopRemoteExecution: true, localBaseURL: origin }, {
    configRoot: root, account: () => ({ userId: 'account-a', token: 'account-token' }),
    platform: 'darwin', machineIdentifier: async () => 'fixture-machine', heartbeatMs: 20,
    retryDelaysMs: [20], fetch: async () => new Response('{}', { status: 200 }),
  });
  const deadline = setTimeout(() => accepted(), 3000);
  try {
    relay.start();
    relay.publishNotice({ sessionId: 's', eventId: 'permission:s:r', kind: 'permission', occurredAt: Date.now() });
    await acceptance; assert(attempts >= 2); assert.equal(connections, 1);
    let retained = 1;
    for (let i = 0; i < 100 && retained; i++) {
      const outbox = new MobilePushOutbox(root, 'account-a'); await outbox.ready;
      retained = outbox.notices().length; if (retained) await delay(10);
    }
    assert.equal(retained, 0, 'Durable server acknowledgement clears the persisted outbox');
  } finally {
    clearTimeout(deadline); await relay.close();
    for (const socket of ws.clients) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("push outbox persists preview metadata and mobile bridge recovers pending permissions on both hello and zero-delta cursor replay", async () => {
  const s1Row = { id: "s1", title: "One", updatedAt: 1 };
  const scope = await mobileFixture({
    catalogPage: async () => ({
      rows: [s1Row],
      sourceWatermarks: { s1: 1 },
      membershipFingerprint: "m1",
      metadataFingerprint: "d1",
    }),
    catalogRow: async id => (id === "s1" ? { ...s1Row } : null),
    catalogVisible: () => true,
  });
  try {
    scope.account({ userId: "account-preview", token: "token-preview" });
    const pendingCard = {
      sessionId: "s1",
      requestId: "perm-req-42",
      toolName: "bash",
      message: "Execute workspace test command",
      toolCallId: "call-42",
      toolInput: { command: "npm test" },
    };
    scope.intercept(async (channel, payload) => {
      if (channel === "permission:pending" && payload.sessionId === "s1") return [pendingCard];
      return undefined;
    });
    await scope.enable();
    await waitFor(() => scope.relays.length > 0, 3000, "Relay connection");

    // 1. Desktop publishes permission request while phone is asleep: push_event carries permissionPreview.
    scope.bridge.publishPermissionRequest(pendingCard, scope.owner());
    await waitFor(() => scope.relays.some(r => r.frames.some(f => f.type === "push_event")), 3000, "Permission push_event");
    const permPush = scope.relays.flatMap(r => r.frames).find(f => f.type === "push_event" && (f.event as { kind?: string })?.kind === "permission")!;
    assert.deepEqual((permPush.event as { permissionPreview?: unknown }).permissionPreview, {
      requestId: "perm-req-42",
      toolName: "bash",
      message: "Execute workspace test command",
      target: "npm test",
      toolCallId: "call-42",
    });

    // 2. Phone wakes and connects: `hello` immediately recovers `permission_pending` with suppressNotification: true.
    const peer1 = await scope.connect(true);
    await peer1.next("hello");
    const helloRecovered = await peer1.next("permission_pending");
    assert.equal(helloRecovered.requestId, "perm-req-42");
    assert.equal(helloRecovered.suppressNotification, true);

    // 3. Establish a snapshot cursor, then simulate cold wake reconnect using cursor replay (0 new stream deltas).
    peer1.socket.send(JSON.stringify({ type: "follow_task", sessionId: "s1" }));
    const snap = await peer1.next("task_snapshot");
    await peer1.next("task_follow_ready");

    const peer2 = await scope.connect(true);
    await peer2.next("hello");
    // Drain the hello-time recovery frame first so we isolate follow_task replay behavior.
    await peer2.next("permission_pending");
    peer2.socket.send(JSON.stringify({
      type: "follow_task",
      sessionId: "s1",
      cursor: { streamId: snap.streamId, revision: snap.revision },
    }));
    const replayRecovered = await peer2.next("permission_pending");
    const ready = await peer2.next("task_follow_ready");
    assert.equal(ready.mode, "replay");
    assert.equal(replayRecovered.requestId, "perm-req-42");
    assert.equal(replayRecovered.suppressNotification, true);

    // 4. Completion notice carries turnId and sanitized previewText.
    scope.bridge.publishTaskNotice("s1", "turn-99", false, {
      title: "One",
      previewText: "All verification suites passed.",
    });
    await waitFor(
      () => scope.relays.some(r => r.frames.some(f => f.type === "push_event" && (f.event as { kind?: string })?.kind === "done")),
      3000,
      "Completion push_event",
    );
    const donePush = scope.relays.flatMap(r => r.frames).find(f => f.type === "push_event" && (f.event as { kind?: string })?.kind === "done")!;
    assert.equal((donePush.event as { turnId?: string }).turnId, "turn-99");
    assert.equal((donePush.event as { previewText?: string }).previewText, "All verification suites passed.");
  } finally {
    await scope.close();
  }
});

test("mobile push sanitizers and outbox validation match shared escape vectors and preserve valid ZWJ emoji", async () => {
  const escapeVectors = JSON.parse(
    readFileSync(join(__dirname, "../../contracts/vectors/approval-display-escape-vectors.json"), "utf8"),
  ) as {
    cases: Array<{
      name: string;
      input: string;
      notificationLabel: string;
    }>;
  };
  for (const row of escapeVectors.cases) {
    assert.equal(
      sanitizeMobilePushLabel(row.input, 500),
      row.notificationLabel || undefined,
      `sanitizeMobilePushLabel vector ${row.name}`,
    );
  }
  assert.equal(sanitizeMobilePushLabel("\u200b\u202e\ufeff\r\x1b\u009b", 80), undefined);
  assert.equal(
    sanitizeMobilePushPreviewText("第一行\u202e\u200b\r\n第二行 👨‍👩‍👧‍👦\u009b\ufeff", 240),
    "第一行\n第二行 👨‍👩‍👧‍👦",
  );

  const root = await mkdtemp(join(tmpdir(), "klaus-push-sanitize-"));
  try {
    const outbox = new MobilePushOutbox(root, "account-a");
    await outbox.enqueue({
      kind: "permission",
      eventId: "permission:s:clean-emoji",
      sessionId: "s",
      occurredAt: Date.now(),
      sessionTitle: sanitizeMobilePushLabel("发布 👨‍👩‍👧‍👦 👩‍💻", 120),
      permissionPreview: {
        requestId: "req-clean",
        toolName: sanitizeMobilePushLabel("bash\x1b[2J", 80)!,
        target: sanitizeMobilePushLabel("rm -rf /tmp/a # \rls -la", 180),
        message: sanitizeMobilePushLabel("Allow /tmp/report_\u202etxt.sh?", 160),
      },
    });
    // Raw unsanitized bidi or C1 in an outbox record must be rejected by valid().
    await outbox.enqueue({
      kind: "permission",
      eventId: "permission:s:raw-bidi",
      sessionId: "s",
      occurredAt: Date.now(),
      sessionTitle: "spoof\u202etitle",
    });
    assert.equal(outbox.notices().length, 1);
    assert.equal(outbox.notices()[0]!.eventId, "permission:s:clean-emoji");
    assert.equal(outbox.notices()[0]!.permissionPreview?.target, "rm -rf /tmp/a # ls -la");
    assert.equal(outbox.notices()[0]!.permissionPreview?.message, "Allow /tmp/report_txt.sh?");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

