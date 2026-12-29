import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NativeComputerUse, type DeltaFrameEvent } from '../main/native/computer-use';
import { DeltaFrameStreamController } from '../main/services/computer-use/delta-frame-stream';
import { StreamingDslExecutor, type CompactDslDispatchEnvelope } from '../main/services/computer-use/streaming-dsl-executor';
import {
  HotkeyDaemonSupervisor,
  installHotkeyDaemonLaunchAgent,
  uninstallHotkeyDaemonLaunchAgent,
} from '../main/app/hotkey-daemon-launch-agent';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const HELPER_PATH = join(
  __dirname,
  '../../native/artifacts/computer-use',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'klaus-computer-use-helper.exe' : 'klaus-computer-use-helper',
);
const LOG_DIR = resolve(__dirname, '../../dist/skydive-re-batch-c-logs');

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

h.test('same-session SCStream delta-frame stream pushes dirty frames with monotonic seq, pause/resume, clean release and RSS <= 45 MB', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  mkdirSync(LOG_DIR, { recursive: true });
  const receivedFrames: DeltaFrameEvent[] = [];
  let controllerRef: DeltaFrameStreamController | undefined;
  const native = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
    onDeltaFrame: frame => {
      if (controllerRef?.handleIncomingFrame(frame)) {
        receivedFrames.push(frame);
      }
    },
  });
  await native.initialize();
  const controller = new DeltaFrameStreamController(native);
  controllerRef = controller;

  try {
    const startStatus = await controller.start({
      streamId: 'batch-c-live-delta',
      activeFps: 30,
      changeThreshold: 0.004,
      maxWidth: 960,
      maxHeight: 600,
      jpegQuality: 0.62,
      includeImage: true,
    });
    assertEqual(startStatus.active, true, 'delta frame stream must report active=true');
    assertEqual(startStatus.paused, false, 'delta frame stream must start unpaused');

    // Wait for initial keyframe (seq=1)
    const keyframeDeadline = Date.now() + 2500;
    while (receivedFrames.length === 0 && Date.now() < keyframeDeadline) {
      await sleep(25);
    }
    assert(receivedFrames.length >= 1, 'initial keyframe must be emitted on start');
    assertEqual(receivedFrames[0]!.seq, 1, 'first frame must have seq=1');
    assertEqual(receivedFrames[0]!.isKeyframe, true, 'first frame must be marked isKeyframe=true');
    assert(receivedFrames[0]!.imageBytes > 0 && typeof receivedFrames[0]!.imageBase64 === 'string', 'keyframe must include JPEG bytes');

    // Observe idle window: stationary screen must suppress static frames rather than flooding full frames
    await sleep(600);
    const idleStatus = await controller.status();
    const countAfterIdle = receivedFrames.length;
    assert(idleStatus.suppressedStatic > 0 || countAfterIdle <= 5, 'stationary screen should suppress static frames');

    // Trigger controlled visible screen changes using our own captureVisible native overlay surfaces
    let rpcSeq = 1;
    const rawRpc = (method: 'overlayGuide' | 'overlayCompanionIsland' | 'overlayConfirmPill' | 'overlayCloseAll' | 'overlayStatus', args: Record<string, unknown> = {}) =>
      native.request({
        resourceId: 'delta-visual-driver',
        operationId: `op-${rpcSeq}`,
        generation: 1,
        sequence: rpcSeq++,
        method,
        args,
      }, AbortSignal.timeout(4000));

    const preChangeCount = receivedFrames.length;
    for (let step = 0; step < 3; step++) {
      await rawRpc('overlayGuide', {
        visible: true,
        captureVisible: true,
        theme: step % 2 === 0 ? 'dark' : 'light',
        items: [
          {
            kind: 'box',
            x: 160 + step * 110,
            y: 160 + step * 70,
            width: 240,
            height: 80,
            color: step % 2 === 0 ? '#0ea5e9' : '#f59e0b',
            strokeWidth: 6,
            label: `Delta Probe Step ${step + 1}`,
          },
        ],
      });
      await sleep(160);
    }
    await rawRpc('overlayCloseAll');
    await sleep(160);

    assert(receivedFrames.length > preChangeCount, `controlled visual changes must trigger delta frames (before=${preChangeCount}, after=${receivedFrames.length})`);

    // Pause must stop frame emissions; resume(forceKeyframe=true) must resume with strictly higher seq
    await controller.pause();
    await sleep(120);
    const countWhilePausedStart = receivedFrames.length;
    await rawRpc('overlayCompanionIsland', { visible: true, captureVisible: true, form: 'collapsed', phase: 'controlling', label: 'Paused probe', theme: 'dark', animate: false });
    await sleep(250);
    const countWhilePausedEnd = receivedFrames.length;
    assertEqual(countWhilePausedEnd, countWhilePausedStart, 'paused delta stream must emit zero frames');

    await controller.resume(true);
    const resumeDeadline = Date.now() + 2000;
    while (receivedFrames.length === countWhilePausedEnd && Date.now() < resumeDeadline) {
      await sleep(25);
    }
    assert(receivedFrames.length > countWhilePausedEnd, 'resumed delta stream must emit fresh frame');

    // Retarget / update stream configuration in-place while running
    const retargeted = await controller.retarget({
      displayId: receivedFrames[0]!.displayId,
    });
    assertEqual(retargeted.active, true, 'retarget must keep delta stream active');
    const preRetargetCount = receivedFrames.length;
    const retargetDeadline = Date.now() + 2000;
    while (receivedFrames.length === preRetargetCount && Date.now() < retargetDeadline) {
      await sleep(25);
    }
    assert(receivedFrames.length > preRetargetCount, 'retarget with forceKeyframe must emit fresh frame');
    await rawRpc('overlayCloseAll');

    // Verify strict monotonic sequence numbers with zero duplicates
    for (let i = 1; i < receivedFrames.length; i++) {
      assert(
        receivedFrames[i]!.seq > receivedFrames[i - 1]!.seq,
        `delta frame seq must strictly increase (${receivedFrames[i - 1]!.seq} -> ${receivedFrames[i]!.seq})`,
      );
    }

    const finalStatus = await controller.status();
    assertEqual(finalStatus.duplicateSeqCount, 0, 'duplicateSeqCount must be 0');
    assertEqual(finalStatus.outOfOrderSeqCount, 0, 'outOfOrderSeqCount must be 0');

    const stopRes = await controller.stop();
    assertEqual(stopRes.stopped, true, 'stop must confirm stopped=true');
    const afterStopStatus = await controller.status();
    assertEqual(afterStopStatus.active, false, 'status after stop must report active=false');

    // Verify stopping releases resources cleanly and respects <= 45.0 MB helper RSS budget
    await sleep(250);
    const ovStatus = await rawRpc('overlayStatus') as Record<string, unknown>;
    const rssMb = Number(((typeof ovStatus.rssBytes === 'number' ? ovStatus.rssBytes : 0) / 1048576).toFixed(2));
    assert(rssMb > 0 && rssMb <= 45.0, `helper RSS after delta stream stop must stay <= 45.0 MB, got ${rssMb} MB`);

    const latencies = receivedFrames.map(f => f.captureLatencyMs);
    const report = {
      measuredAt: new Date().toISOString(),
      streamId: 'batch-c-live-delta',
      totalReceivedFrames: receivedFrames.length,
      firstKeyframeLatencyMs: receivedFrames[0]!.captureLatencyMs,
      deltaLatencyP50Ms: percentile(latencies, 50),
      deltaLatencyP95Ms: percentile(latencies, 95),
      suppressedStatic: stopRes.suppressedStatic,
      dropped: stopRes.dropped,
      duplicateSeqCount: finalStatus.duplicateSeqCount,
      outOfOrderSeqCount: finalStatus.outOfOrderSeqCount,
      sequences: receivedFrames.map(f => f.seq),
      rssAfterStopMb: rssMb,
    };
    writeFileSync(join(LOG_DIR, 'delta-frame-stream-benchmark.json'), `${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await controller.stop().catch(() => {});
    await native.close();
  }
});

h.test('compact-line DSL streams over real HTTP SSE and executes on real helper >= 300 ms before response.completed with zero dupes, emergency stop and confirmation gate', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  mkdirSync(LOG_DIR, { recursive: true });

  const native = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
  });
  await native.initialize();

  // Real local HTTP SSE streaming server (controllable mid-token chunking + 450 ms tail hold)
  const server = createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const mode = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('mode') ?? 'normal';
    const sendSse = (event: string, data: Record<string, unknown>) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    if (mode === 'normal') {
      const chunks = [
        'guide ring 340,',
        '230 42 Check Target\nwa',
        'it 20\n',
        'guide box 210,340 180,44 Review Field\n',
        'guide clear\n',
      ];
      let idx = 0;
      const sendNext = () => {
        if (idx < chunks.length) {
          sendSse('response.output_text.delta', { response_id: 'sse-resp-1', delta: chunks[idx++] });
          setTimeout(sendNext, 20);
        } else {
          // Hold 450 ms before sending full replay + response.completed
          setTimeout(() => {
            const fullText = 'guide ring 340,230 42 Check Target\nwait 20\nguide box 210,340 180,44 Review Field\nguide clear\n';
            sendSse('response.output_text.done', { response_id: 'sse-resp-1', text: fullText });
            sendSse('response.completed', { response: { id: 'sse-resp-1', status: 'completed' } });
            res.end();
          }, 450);
        }
      };
      sendNext();
    } else if (mode === 'stop') {
      sendSse('response.output_text.delta', { response_id: 'sse-resp-stop', delta: 'wait 15\n' });
      setTimeout(() => {
        sendSse('response.output_text.delta', { response_id: 'sse-resp-stop', delta: 'wait 80\nwait 20\nwait 20\n' });
      }, 90);
      setTimeout(() => {
        sendSse('response.completed', { response: { id: 'sse-resp-stop', status: 'completed' } });
        res.end();
      }, 240);
    }
  });

  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert(address && typeof address === 'object', 'SSE server must bind to ephemeral port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let rpcSeq = 1;
  const executedOnHelper: string[] = [];
  let confirmCalls = 0;
  let confirmShouldAllow = false;

  const executor = new StreamingDslExecutor({
    executeAction: async (envelope: CompactDslDispatchEnvelope, signal: AbortSignal) => {
      const { kind, payload } = envelope.action;
      if (kind === 'guide') {
        if (payload.clear === true) {
          await native.request({
            resourceId: 'dsl-sse',
            operationId: `op-${rpcSeq}`,
            generation: 1,
            sequence: rpcSeq++,
            method: 'overlayGuide',
            args: { visible: false, clear: true },
          }, signal);
        } else {
          await native.request({
            resourceId: 'dsl-sse',
            operationId: `op-${rpcSeq}`,
            generation: 1,
            sequence: rpcSeq++,
            method: 'overlayGuide',
            args: {
              visible: true,
              items: [
                payload.shape === 'ring'
                  ? { kind: 'ring', x: payload.x, y: payload.y, radius: payload.radius, label: payload.label ?? '' }
                  : { kind: 'box', x: payload.x, y: payload.y, width: payload.width, height: payload.height, label: payload.label ?? '' },
              ],
            },
          }, signal);
        }
      } else if (kind === 'wait') {
        await native.request({
          resourceId: 'dsl-sse',
          operationId: `op-${rpcSeq}`,
          generation: 1,
          sequence: rpcSeq++,
          method: 'batchExecute',
          args: { steps: [{ kind: 'wait', durationMs: payload.durationMs }], pointerBackend: 'auto', captureTailFrame: false },
        }, signal);
      }
      executedOnHelper.push(envelope.actionId);
    },
    confirmAction: async () => {
      confirmCalls += 1;
      return confirmShouldAllow;
    },
  });

  const consumeSse = async (mode: 'normal' | 'stop', onDeltaCount?: (count: number) => void) => {
    const resp = await fetch(`${baseUrl}/stream?mode=${mode}`);
    assert(resp.ok && resp.body, 'SSE response must be readable');
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    let dispatchedTotal = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      while (true) {
        const sep = sseBuf.indexOf('\n\n');
        if (sep === -1) break;
        const block = sseBuf.slice(0, sep);
        sseBuf = sseBuf.slice(sep + 2);
        let eventName = '';
        let dataLine = '';
        for (const l of block.split('\n')) {
          if (l.startsWith('event:')) eventName = l.slice(6).trim();
          else if (l.startsWith('data:')) dataLine = l.slice(5).trim();
        }
        if (!dataLine) continue;
        const parsed = JSON.parse(dataLine) as Record<string, unknown>;
        if (eventName === 'response.output_text.delta') {
          const n = executor.pushTextDelta(String(parsed.response_id), String(parsed.delta ?? ''));
          dispatchedTotal += n;
          if (n > 0) onDeltaCount?.(dispatchedTotal);
        } else if (eventName === 'response.output_text.done') {
          executor.markResponseCompleted(String(parsed.response_id), { fullText: String(parsed.text ?? '') });
        } else if (eventName === 'response.completed') {
          const rid = String((parsed.response as Record<string, unknown>)?.id ?? '');
          executor.markResponseCompleted(rid, { completedAtMs: Date.now() });
        }
      }
    }
  };

  try {
    // 1. Real SSE stream -> real helper execution ahead of response.completed by >= 300 ms
    await consumeSse('normal');
    const normalMetrics = await executor.waitForResponse('sse-resp-1');
    assertEqual(normalMetrics.executedCount, 4, 'all 4 streamed DSL actions must execute on real helper');
    assertEqual(normalMetrics.dedupedCount, 4, 'full replay on output_text.done must be 100% deduped');
    assert(
      normalMetrics.preemptionLeadMs !== null && normalMetrics.preemptionLeadMs >= 300,
      `first action must dispatch >= 300 ms before response.completed, got ${normalMetrics.preemptionLeadMs} ms`,
    );

    // 2. Real SSE stream + Esc emergency stop after action #1 executes -> 0 leaked post-cancel actions
    await consumeSse('stop', count => {
      if (count >= 2) {
        executor.cancelResponse('sse-resp-stop', 'escape_stop');
      }
    });
    const stopMetrics = await executor.waitForResponse('sse-resp-stop');
    assertEqual(stopMetrics.cancelled, true, 'stopped response must record cancelled=true');
    assertEqual(stopMetrics.executedCount, 1, `exactly 1 action before cancel must execute, got ${stopMetrics.executedCount}`);
    assertEqual(stopMetrics.leakedAfterCancelCount, 0, 'zero actions may leak after Esc cancellation');

    // 2b. Verify Rust engine companion.dsl.* event wire contract (camelCase `to_event_json()`) end-to-end on real helper
    const engineStartMs = Date.now();
    const acceptedEngineAction = executor.handleEngineRealtimeEvent({
      type: 'companion.dsl.action',
      responseId: 'engine-wire-1',
      actionId: 'engine-wire-1:1',
      seq: 1,
      dispatchedAtMs: engineStartMs,
      requiresConfirmation: false,
      action: { kind: 'wait', payload: { durationMs: 15 }, requiresConfirmation: false, rawLine: 'wait 15' },
    });
    assertEqual(acceptedEngineAction, true, 'handleEngineRealtimeEvent must accept companion.dsl.action');
    const duplicateEngineAction = executor.handleEngineRealtimeEvent({
      type: 'companion.dsl.action',
      responseId: 'engine-wire-1',
      actionId: 'engine-wire-1:1',
      seq: 1,
      dispatchedAtMs: engineStartMs + 5,
      requiresConfirmation: false,
      action: { kind: 'wait', payload: { durationMs: 15 }, requiresConfirmation: false, rawLine: 'wait 15' },
    });
    assertEqual(duplicateEngineAction, false, 'duplicate companion.dsl.action must be rejected');
    await sleep(320);
    executor.handleEngineRealtimeEvent({
      type: 'companion.dsl.completed',
      responseId: 'engine-wire-1',
      completedAtMs: Date.now(),
    });
    const engineWireMetrics = await executor.waitForResponse('engine-wire-1');
    assertEqual(engineWireMetrics.executedCount, 1, 'engine wire action must execute once');
    assert(engineWireMetrics.preemptionLeadMs !== null && engineWireMetrics.preemptionLeadMs >= 300, 'engine wire event must preserve >= 300 ms preemption lead');

    // 3. Confirmation gate must never be bypassed for `confirm` or high-risk `key Cmd+Q`
    confirmShouldAllow = false;
    executor.pushTextDelta('sse-confirm-1', 'confirm 1500 400,300 Submit payment\nwait 20\n');
    executor.markResponseCompleted('sse-confirm-1');
    const confirmMetrics = await executor.waitForResponse('sse-confirm-1');
    assertEqual(confirmCalls, 1, 'confirmation gate must be invoked');
    assertEqual(confirmMetrics.executedCount, 0, 'denied confirmation must execute zero actions');
    assertEqual(confirmMetrics.records[0]?.status, 'denied', 'first record must be denied');

    executor.pushTextDelta('sse-risk-key', 'key Cmd+Q\n');
    executor.markResponseCompleted('sse-risk-key');
    const riskKeyMetrics = await executor.waitForResponse('sse-risk-key');
    assertEqual(confirmCalls, 2, 'high-risk key Cmd+Q must invoke confirmation gate');
    assertEqual(riskKeyMetrics.executedCount, 0, 'denied high-risk key must not execute');

    writeFileSync(
      join(LOG_DIR, 'streaming-dsl-benchmark.json'),
      `${JSON.stringify({
        measuredAt: new Date().toISOString(),
        normalStream: {
          firstActionDispatchedAtMs: normalMetrics.firstActionDispatchedAtMs,
          firstActionStartedAtMs: normalMetrics.firstActionStartedAtMs,
          responseCompletedAtMs: normalMetrics.responseCompletedAtMs,
          preemptionLeadMs: normalMetrics.preemptionLeadMs,
          executedCount: normalMetrics.executedCount,
          dedupedCount: normalMetrics.dedupedCount,
          helperActionIds: executedOnHelper.filter(id => id.startsWith('sse-resp-1:')),
        },
        emergencyStop: {
          cancelled: stopMetrics.cancelled,
          executedCount: stopMetrics.executedCount,
          leakedAfterCancelCount: stopMetrics.leakedAfterCancelCount,
        },
        confirmationGate: {
          confirmCalls,
          confirmStatus: confirmMetrics.records[0]?.status,
          highRiskKeyStatus: riskKeyMetrics.records[0]?.status,
        },
      }, null, 2)}\n`,
    );
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    await native.close();
  }
});

h.test('isolated native hotkey daemon + LaunchAgent plist enforces auth, cold-start wakeup, SecureInput degradation, SIGKILL self-healing and zero orphans', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  mkdirSync(LOG_DIR, { recursive: true });
  const isoRoot = mkdtempSync(join(tmpdir(), 'klaus-hk-daemon-'));
  const launchAgentsDir = join(isoRoot, 'LaunchAgents');
  const stateDir = join(isoRoot, 'state');
  const socketPath = join(isoRoot, 'hk.sock');

  // Guard check: refusing to touch real ~/Library/LaunchAgents without explicit opt-in
  let refusedRealDir = false;
  try {
    installHotkeyDaemonLaunchAgent({
      helperExecutable: HELPER_PATH,
      socketPath,
      tokenFilePath: join(stateDir, 'hotkey-daemon.token'),
      stateDir,
    });
  } catch {
    refusedRealDir = true;
  }
  assertEqual(refusedRealDir, true, 'LaunchAgent installer must refuse real ~/Library/LaunchAgents without explicit opt-in');

  // Install & lint LaunchAgent plist inside isolated /tmp dir only
  const installed = installHotkeyDaemonLaunchAgent({
    label: 'ai.klaus.desktop.hotkey-daemon.test',
    helperExecutable: HELPER_PATH,
    socketPath,
    tokenFilePath: join(stateDir, 'hotkey-daemon.token'),
    stateDir,
    launchAgentsDir,
  });
  assertEqual(installed.valid, true, `plutil -lint must pass on generated LaunchAgent plist: ${installed.lintOutput}`);

  const triggeredEvents: Array<{ hotkey: string; atMs: number; coldStart: boolean }> = [];
  let borrowedRecoveries = 0;
  let crashRecovered: { previousPid: number | null; newPid: number | null; restartCount: number } | null = null;

  const supervisor = new HotkeyDaemonSupervisor({
    helperExecutable: HELPER_PATH,
    stateDir,
    socketPath,
    hotkey: 'Alt+Space',
    autoRestart: true,
    heartbeatIntervalMs: 1500,
    onHotkeyTriggered: evt => { triggeredEvents.push(evt); },
    onBorrowedRecoveryNeeded: () => { borrowedRecoveries += 1; },
    onRecoveredFromCrash: info => { crashRecovered = info; },
  });

  let initialPid = 0;
  let recoveredPid = 0;
  try {
    const started = await supervisor.start();
    initialPid = started.pid;
    assert(initialPid > 0, 'hotkey daemon must report a live PID');

    // Socket permissions must be private 0600
    const sockMode = statSync(socketPath).mode & 0o777;
    assertEqual(sockMode, 0o600, `Unix socket permissions must be 0600, got 0o${sockMode.toString(8)}`);

    // Unauthorized wrong-token client must be rejected immediately
    const rejected = await supervisor.connectRawClient('00000000000000000000000000000000');
    assertEqual(rejected.ok, false, 'wrong token must be rejected');

    // Authenticated heartbeat must verify UID and track rejected auth attempt
    const hb1 = await supervisor.heartbeat();
    assertEqual(hb1.running, true, 'heartbeat running must be true');
    assertEqual(hb1.authenticated, true, 'heartbeat authenticated must be true');
    assertEqual(hb1.uid, process.getuid?.() ?? hb1.uid, 'heartbeat uid must match current user');
    assert(hb1.rejectedAuthCount >= 1, 'daemon must record rejected unauthorized attempt');
    assertEqual(typeof hb1.secureInputActive, 'boolean', 'secureInputActive must be boolean');

    // Live hotkey delivery while host is attached
    const liveTrigger = await supervisor.simulateHotkey({ hotkey: 'Alt+Space' });
    assertEqual(liveTrigger.delivered, true, 'live hotkey must deliver when host attached');
    const waitEvtDeadline = Date.now() + 1500;
    while (triggeredEvents.length === 0 && Date.now() < waitEvtDeadline) await sleep(20);
    assert(triggeredEvents.length >= 1 && triggeredEvents[0]!.coldStart === false, 'host must receive live hotkeyTriggered event');

    // SecureInput degradation check
    const secRes = await supervisor.simulateHotkey({ hotkey: 'Alt+Space', simulateSecureInput: true });
    assertEqual(secRes.delivered, false, 'SecureInput active must suppress hotkey delivery');
    assertEqual(secRes.degraded, true, 'SecureInput active must report degraded=true');
    assertEqual(secRes.reason, 'secure_input_active', 'SecureInput reason must be secure_input_active');

    // Cold-start wakeup intent persistence when host detached, then replay on attachHost
    await supervisor.detachHost();
    const coldTrigger = await supervisor.simulateHotkey({ hotkey: 'Alt+Space' });
    assertEqual(coldTrigger.queuedForColdStart, true, 'detached host must queue cold-start wakeup intent');
    const wakeupFile = String(coldTrigger.wakeupIntentPath ?? '');
    assert(wakeupFile.length > 0 && existsSync(wakeupFile), 'wakeup-intent.json must be persisted while host detached');
    const persistedIntent = JSON.parse(readFileSync(wakeupFile, 'utf8')) as Record<string, unknown>;
    assertEqual(persistedIntent.coldStart, true, 'persisted wakeup intent must have coldStart=true');

    const replayed = await supervisor.attachHost();
    assertEqual(replayed.length, 1, 'attachHost must replay queued cold-start wakeup intent');
    assertEqual(replayed[0]!.coldStart, true, 'replayed wakeup intent must have coldStart=true');
    assertEqual(existsSync(wakeupFile), false, 'wakeup-intent.json must be cleared after host re-attaches');

    // SIGKILL crash simulation -> automatic self-healing restart + borrowed hotkey recovery
    process.kill(initialPid, 'SIGKILL');
    const recoverDeadline = Date.now() + 5000;
    while (!crashRecovered && Date.now() < recoverDeadline) {
      await sleep(50);
    }
    assert(crashRecovered !== null, 'supervisor must detect SIGKILL and recover automatically');
    recoveredPid = crashRecovered!.newPid ?? 0;
    assert(recoveredPid > 0 && recoveredPid !== initialPid, `recovered PID (${recoveredPid}) must differ from killed PID (${initialPid})`);
    assert(borrowedRecoveries >= 1, 'crash recovery must invoke borrowed hotkey cleanup');

    const hbAfterCrash = await supervisor.heartbeat();
    assertEqual(hbAfterCrash.running, true, 'heartbeat after crash recovery must pass');
    assertEqual(hbAfterCrash.pid, recoveredPid, 'heartbeat PID must match recovered daemon');
    assertEqual(hbAfterCrash.restartCount, 1, 'restartCount must increment to 1');

    // Clean shutdown -> zero orphan processes and removed socket
    await supervisor.stop();
    await sleep(150);
    assertEqual(isProcessAlive(initialPid), false, 'killed initial daemon must not be alive');
    assertEqual(isProcessAlive(recoveredPid), false, 'stopped recovered daemon must not leave orphan process');
    assertEqual(existsSync(socketPath), false, 'Unix socket must be cleaned up on shutdown');

    const uninstalled = uninstallHotkeyDaemonLaunchAgent({
      label: 'ai.klaus.desktop.hotkey-daemon.test',
      launchAgentsDir,
    });
    assertEqual(uninstalled.removed, true, 'isolated LaunchAgent plist must uninstall cleanly');

    writeFileSync(
      join(LOG_DIR, 'hotkey-daemon-report.json'),
      `${JSON.stringify({
        measuredAt: new Date().toISOString(),
        isolatedTempDir: true,
        refusedRealLaunchAgentsDir: refusedRealDir,
        launchAgentLintValid: installed.valid,
        launchAgentLintOutput: installed.lintOutput,
        socketModeOctal: `0o${sockMode.toString(8)}`,
        wrongTokenRejected: rejected.ok === false,
        initialPid,
        recoveredPid,
        borrowedRecoveries,
        liveHotkeyDelivered: triggeredEvents.length >= 1,
        secureInputDegraded: secRes.degraded === true,
        coldStartWakeupReplayed: replayed.length === 1,
        orphanProcessesRemaining: Number(isProcessAlive(initialPid)) + Number(isProcessAlive(recoveredPid)),
      }, null, 2)}\n`,
    );
  } finally {
    await supervisor.stop().catch(() => {});
    if (initialPid > 0 && isProcessAlive(initialPid)) { try { process.kill(initialPid, 'SIGKILL'); } catch { /* ignore */ } }
    if (recoveredPid > 0 && isProcessAlive(recoveredPid)) { try { process.kill(recoveredPid, 'SIGKILL'); } catch { /* ignore */ } }
    rmSync(isoRoot, { recursive: true, force: true });
  }
});

void h.finish(join(__dirname, 'companion-batch-c-results.json'), 'companion-batch-c').then(code => {
  process.exitCode = code;
});
