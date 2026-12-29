import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { NativeComputerUse, type DeltaFrameEvent } from '../main/native/computer-use';
import { DeltaFrameStreamController } from '../main/services/computer-use/delta-frame-stream';
import {
  StreamingDslExecutor,
  isHighRiskKeyCombo,
  isSafeHttpUrl,
  type CompactDslDispatchEnvelope,
} from '../main/services/computer-use/streaming-dsl-executor';
import {
  HotkeyDaemonSupervisor,
  installHotkeyDaemonLaunchAgent,
  uninstallHotkeyDaemonLaunchAgent,
} from '../main/app/hotkey-daemon-launch-agent';
import { createComputerUseRuntime } from '../main/app/computer-use-runtime';
import { ChannelRegistry } from '../main/ipc/registry';
import { DesktopPetRealtime } from '../main/pets/realtime';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const HELPER_PATH = join(
  __dirname,
  '../../native/artifacts/computer-use',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'klaus-computer-use-helper.exe' : 'klaus-computer-use-helper',
);
const LOG_DIR = resolve(__dirname, '../../dist/skydive-re-batch-cfix-logs');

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
  // Separate helper solely as visual screen stimulus so delta-stream RSS measurement
  // is not skewed by synthetic test-only Metal overlay panels in the stream process.
  const stimulusDriver = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
  });
  await native.initialize();
  await stimulusDriver.initialize();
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

    // Trigger controlled visible screen changes using the separate stimulus driver
    let rpcSeq = 1;
    const rawRpc = (method: 'overlayGuide' | 'overlayCompanionIsland' | 'overlayConfirmPill' | 'overlayCloseAll' | 'overlayStatus', args: Record<string, unknown> = {}) =>
      stimulusDriver.request({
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

    // FPS-only update must preserve target display aspect ratio (not snap to maxWidth x maxHeight)
    const beforeFpsStatus = await controller.status();
    const afterFpsStatus = await controller.update({ activeFps: 15 });
    assertEqual(afterFpsStatus.activeFps, 15, 'FPS-only update must update activeFps');
    assertEqual(
      afterFpsStatus.captureWidth,
      beforeFpsStatus.captureWidth,
      `FPS-only update must preserve captureWidth (${beforeFpsStatus.captureWidth} vs ${afterFpsStatus.captureWidth})`,
    );
    assertEqual(
      afterFpsStatus.captureHeight,
      beforeFpsStatus.captureHeight,
      `FPS-only update must preserve captureHeight (${beforeFpsStatus.captureHeight} vs ${afterFpsStatus.captureHeight})`,
    );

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

    // Verify stopping releases resources cleanly and respects <= 43.8 MB helper RSS budget
    await sleep(250);
    const streamStatusAfterStop = await controller.status();
    const rssMb = Number((((streamStatusAfterStop.rssBytes ?? stopRes.rssBytes ?? 0)) / 1048576).toFixed(2));
    const physFootprintMb = Number((((streamStatusAfterStop.physFootprintBytes ?? stopRes.physFootprintBytes ?? 0)) / 1048576).toFixed(2));
    assert(rssMb > 0 && rssMb <= 43.8, `helper RSS after delta stream stop must stay <= 43.8 MB, got ${rssMb} MB`);

    const latencies = receivedFrames.map(f => f.captureLatencyMs);
    const report = {
      measuredAt: new Date().toISOString(),
      streamId: 'batch-c-live-delta',
      totalReceivedFrames: receivedFrames.length,
      firstKeyframeLatencyMs: receivedFrames[0]!.captureLatencyMs,
      deltaLatencyP50Ms: percentile(latencies, 50),
      deltaLatencyP95Ms: percentile(latencies, 95),
      captureWidthPreserved: afterFpsStatus.captureWidth,
      captureHeightPreserved: afterFpsStatus.captureHeight,
      suppressedStatic: stopRes.suppressedStatic,
      dropped: stopRes.dropped,
      duplicateSeqCount: finalStatus.duplicateSeqCount,
      outOfOrderSeqCount: finalStatus.outOfOrderSeqCount,
      sequences: receivedFrames.map(f => f.seq),
      rssAfterStopMb: rssMb,
      physFootprintAfterStopMb: physFootprintMb,
    };
    writeFileSync(join(LOG_DIR, 'delta-frame-stream-benchmark.json'), `${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await controller.stop().catch(() => {});
    await stimulusDriver.close().catch(() => {});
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
    assertEqual(typeof hb1.listenerActive, 'boolean', 'listenerActive must be boolean');
    assert(hb1.listenerBackend.length > 0 && hb1.listenerBackend !== 'uninitialized', `listenerBackend must report real backend, got "${hb1.listenerBackend}"`);

    // Atomic state JSON permissions must be 0600 with zero leftover temp files
    const stateFiles = readdirSync(stateDir);
    assert(stateFiles.includes('daemon-state.json'), 'daemon-state.json must exist');
    assert(!stateFiles.some(f => f.includes('.tmp.')), `no leftover temp files allowed in stateDir: ${stateFiles.join(',')}`);
    const stateMode = statSync(join(stateDir, 'daemon-state.json')).mode & 0o777;
    assertEqual(stateMode, 0o600, `daemon-state.json must be 0600, got 0o${stateMode.toString(8)}`);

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
        listenerActive: hb1.listenerActive,
        listenerBackend: hb1.listenerBackend,
        listenerDegradedReason: hb1.listenerDegradedReason,
        stateFileModeOctal: `0o${stateMode.toString(8)}`,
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

h.test('RC-NEW-02: real helper delta-frame stream suppresses frames on SecureInput and redacts privacy windows before JPEG encoding', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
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
    // 1. SecureInput suppression: zero unredacted JPEG bytes leaked
    await controller.start({
      streamId: 'rc-new-02-secure-input',
      activeFps: 20,
      maxWidth: 640,
      maxHeight: 400,
      includeImage: true,
      simulateSecureInput: true,
    });
    const secDeadline = Date.now() + 2500;
    while (receivedFrames.length === 0 && Date.now() < secDeadline) await sleep(25);
    assert(receivedFrames.length >= 1, 'SecureInput delta stream must emit a protected metadata frame');
    const secFrame = receivedFrames[0]!;
    assertEqual(secFrame.secureInputProtected, true, 'frame must report secureInputProtected=true');
    assertEqual(secFrame.imageBytes, 0, 'SecureInput frame must emit 0 image bytes');
    assertEqual(secFrame.imageBase64, undefined, 'SecureInput frame must omit imageBase64');
    assertEqual(controller.getFreshFrame(5000), null, 'getFreshFrame must refuse to expose SecureInput frames');

    // 2. Privacy redaction rect painting: cover entire display so solid dark redaction fill replaces content
    const preRedactedCount = receivedFrames.length;
    await controller.update({
      simulateSecureInput: false,
      forceKeyframe: true,
      redactRects: [{ x: -10000, y: -10000, width: 30000, height: 30000 }],
    });
    const redDeadline = Date.now() + 2500;
    while (receivedFrames.length <= preRedactedCount && Date.now() < redDeadline) await sleep(25);
    const redFrame = receivedFrames.slice(preRedactedCount).find(f => f.secureInputProtected === false && f.redactedCount >= 1);
    assert(redFrame !== undefined, 'privacy redaction update must emit a redacted frame with redactedCount >= 1');
    assert(redFrame!.imageBytes > 0 && typeof redFrame!.imageBase64 === 'string', 'redacted frame must still produce a valid JPEG');
    // A uniformly redacted JPEG compresses extremely tightly (< 12 KB for 640x400 solid fill)
    assert(
      redFrame!.imageBytes < 16_384,
      `fully redacted solid-fill frame should compress tightly (< 16384 B), got ${redFrame!.imageBytes} B`,
    );

    await controller.stop();
  } finally {
    await controller.stop().catch(() => {});
    await native.close();
  }
});

h.test('RC-NEW-01/03/04/05: computer-use-runtime wires real delta stream lifecycle, connector security guards, bidirectional DSL cancel, and hotkey trigger', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const isoRoot = mkdtempSync(join(tmpdir(), 'klaus-cu-runtime-'));
  const registry = new ChannelRegistry();
  const cancelSignals: Array<{ sessionId: string; reason: string }> = [];
  const hotkeyTriggers: Array<{ hotkey: string; coldStart: boolean }> = [];

  // Verify DesktopPetRealtime.cancelCompanionDsl forwards session/realtimeInterrupt
  const engineRpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const realtime = new DesktopPetRealtime({
    owns: () => true,
    visible: () => true,
    availability: async () => ({ available: true }),
    prepare: async () => ({ sessionId: 'sess-live', engineId: 'eng-live' }),
    request: async (method, params) => {
      engineRpcCalls.push({ method, params: params as Record<string, unknown> });
      return { ok: true };
    },
    emit: () => {},
  });
  (realtime as unknown as { call?: Record<string, unknown> }).call = {
    ownerId: 1,
    requestId: 'req-dsl-1',
    generation: 1,
    abort: new AbortController(),
    offerSignature: '',
    finalTranscriptIds: new Set(),
    tasks: new Map(),
    sessionId: 'sess-live',
    engineId: 'eng-live',
    ready: true,
    engineReady: true,
    websocket: true,
    engineReadyPromise: Promise.resolve(),
    resolveEngineReady: () => {},
    rejectEngineReady: () => {},
  };

  const runtime = await createComputerUseRuntime(registry, {
    configRoot: isoRoot,
    command: { executable: HELPER_PATH, args: [] },
    currentTurn: () => 'turn-1',
    enabledChanged: async () => {},
    onCancelStreamingDsl: (sessionId, reason) => {
      cancelSignals.push({ sessionId, reason });
      return realtime.cancelCompanionDsl(reason);
    },
    onCompanionHotkeyTriggered: evt => {
      hotkeyTriggers.push({ hotkey: evt.hotkey, coldStart: evt.coldStart });
    },
    createRecorderWindow: () => { throw new Error('unused'); },
    registerRecorderOwner: () => {},
    unregisterRecorderOwner: () => {},
    recordingEnded: async () => {},
    pip: () => undefined,
    log: () => {},
  });

  try {
    // Enable Computer Use + deny Calculator to prove DSL routes through connector policy guards
    await runtime.policy.setEnabled({ enabled: true });
    await runtime.policy.setAppPolicy({ blocked_apps: ['Calculator'] });

    // RC-NEW-01: registerCompanionSession auto-starts REAL SCStream delta stream on compiled helper
    runtime.registerCompanionSession('sess-live');
    const streamReadyDeadline = Date.now() + 3000;
    while (runtime.deltaFrameStream.getFreshFrame(5000) === null && Date.now() < streamReadyDeadline) {
      await sleep(30);
    }
    const liveFrame = runtime.deltaFrameStream.getFreshFrame(5000);
    assert(liveFrame !== null, 'registerCompanionSession must auto-start real SCStream delta stream and receive a live frame');
    assertEqual(runtime.deltaFrameStream.isActive(), true, 'deltaFrameStream must report active=true');

    const firstFrame = await runtime.captureFastCompanionFirstFrame('sess-live');
    assert(firstFrame !== undefined, 'captureFastCompanionFirstFrame must succeed from live delta stream');
    assertEqual(firstFrame!.base64, liveFrame!.imageBase64, 'captureFastCompanionFirstFrame must reuse live delta stream frame');

    await runtime.pauseCompanionDeltaStream();
    assertEqual(runtime.deltaFrameStream.isPaused(), true, 'pauseCompanionDeltaStream must pause real stream');
    await runtime.resumeCompanionDeltaStream();
    assertEqual(runtime.deltaFrameStream.isPaused(), false, 'resumeCompanionDeltaStream must resume real stream');
    await runtime.retargetCompanionDeltaStream({ displayId: liveFrame!.displayId });

    // RC-NEW-03: Streaming DSL routes through connector -> denied app & unsafe URLs are blocked
    runtime.handleRealtimeDslEvent('sess-live', {
      type: 'companion.dsl.action',
      responseId: 'resp-guard',
      actionId: 'resp-guard:1',
      seq: 1,
      requiresConfirmation: false,
      action: { kind: 'open_app', payload: { app: 'Calculator' }, requiresConfirmation: false, rawLine: 'open app Calculator' },
    });
    const guardMetrics = await runtime.streamingDslExecutor.waitForResponse('resp-guard');
    assertEqual(guardMetrics.executedCount, 0, 'denied app in streaming DSL must be blocked by connector policy');
    assertEqual(guardMetrics.records[0]?.status, 'error', 'denied app record must fail with policy error');

    const unsafeAccepted = runtime.handleRealtimeDslEvent('sess-live', {
      type: 'companion.dsl.action',
      responseId: 'resp-unsafe-url',
      actionId: 'resp-unsafe-url:1',
      seq: 1,
      requiresConfirmation: false,
      action: { kind: 'open_url', payload: { url: 'javascript:alert(1)' }, requiresConfirmation: false, rawLine: 'open javascript:alert(1)' },
    });
    assertEqual(unsafeAccepted, false, 'unsafe javascript: URL must be rejected before enqueue');

    // RC-NEW-04: preemptPendingActions triggers onCancelStreamingDsl -> DesktopPetRealtime.cancelCompanionDsl -> session/realtimeInterrupt
    runtime.handleRealtimeDslEvent('sess-live', {
      type: 'companion.dsl.action',
      responseId: 'resp-cancel',
      actionId: 'resp-cancel:1',
      seq: 1,
      requiresConfirmation: false,
      action: { kind: 'wait', payload: { durationMs: 250 }, requiresConfirmation: false, rawLine: 'wait 250' },
    });
    runtime.preemptPendingActions('sess-live');
    await sleep(40);
    assert(cancelSignals.length >= 1, 'preemptPendingActions must invoke onCancelStreamingDsl');
    assert(
      engineRpcCalls.some(c => c.method === 'session/realtimeInterrupt' && c.params.sessionId === 'eng-live'),
      'onCancelStreamingDsl must forward session/realtimeInterrupt to engine',
    );

    // RC-NEW-05: startHotkeyDaemon wires real daemon status & onCompanionHotkeyTriggered callback
    const hkStatus = await runtime.startHotkeyDaemon({ stateDir: join(isoRoot, 'hk-state'), hotkey: 'Alt+Space' });
    assert(hkStatus !== null && hkStatus.running === true, 'runtime.startHotkeyDaemon must start real hotkey daemon');
    assert(typeof hkStatus!.listenerActive === 'boolean' && hkStatus!.listenerBackend.length > 0, 'runtime hotkey daemon must report real listener backend');
    await runtime.stopHotkeyDaemon();

    // clearCompanionSession must stop the live delta stream
    runtime.clearCompanionSession('sess-live');
    await sleep(150);
    assertEqual(runtime.deltaFrameStream.isActive(), false, 'clearCompanionSession must stop the real delta stream');
  } finally {
    await runtime.shutdown();
    rmSync(isoRoot, { recursive: true, force: true });
  }
});

h.test('RC-NEW-03/04: adversarial key permutations, forged confirmation flags, unsafe URLs, and 64 KiB line smuggling are blocked', async () => {
  const highRiskCombos = [
    'shift+cmd+delete',
    'Shift + Command + Backspace',
    'super+q',
    'Super+W',
    'option+f4',
    'opt+f4',
    'controlormeta+q',
    'cmdorctrl+w',
    'cmd+return',
    'ctrl+enter',
    'shift+delete',
    'Cmd\t+\tQ',
  ];
  for (const combo of highRiskCombos) {
    assertEqual(isHighRiskKeyCombo(combo), true, `high-risk key combo must be detected: ${JSON.stringify(combo)}`);
  }
  assertEqual(isHighRiskKeyCombo('cmd+c'), false, 'benign cmd+c must not be flagged high-risk');
  assertEqual(isSafeHttpUrl('https://example.com/path?q=1'), true, 'https URL must be allowed');
  assertEqual(isSafeHttpUrl('javascript:alert(1)'), false, 'javascript: URL must be rejected');
  assertEqual(isSafeHttpUrl('file:///etc/passwd'), false, 'file: URL must be rejected');
  assertEqual(isSafeHttpUrl('data:text/html,<h1>x</h1>'), false, 'data: URL must be rejected');

  const executed: string[] = [];
  let confirmCalls = 0;
  const executor = new StreamingDslExecutor({
    executeAction: async env => { executed.push(`${env.action.kind}:${env.action.rawLine}`); },
    confirmAction: async () => { confirmCalls += 1; return false; },
  });

  // 1. Forged requiresConfirmation=false from engine on high-risk key must STILL require host confirmation
  executor.handleEngineRealtimeEvent({
    type: 'companion.dsl.action',
    responseId: 'adv-forge',
    actionId: 'adv-forge:1',
    seq: 1,
    requiresConfirmation: false,
    action: { kind: 'key', payload: { combo: 'super+q' }, requiresConfirmation: false, rawLine: 'key super+q' },
  });
  const forgeMetrics = await executor.waitForResponse('adv-forge');
  assertEqual(confirmCalls, 1, 'host must independently re-enforce confirmation on forged requiresConfirmation=false');
  assertEqual(forgeMetrics.executedCount, 0, 'denied forged high-risk key must not execute');

  // 2. Oversized > 4 KiB line smuggling must discard through the newline (never execute smuggled click)
  const smuggled = `${'A'.repeat(5000)}click 10,10\nwait 15\n`;
  executor.pushTextDelta('adv-smuggle', smuggled);
  executor.markResponseCompleted('adv-smuggle');
  const smuggleMetrics = await executor.waitForResponse('adv-smuggle');
  assertEqual(smuggleMetrics.executedCount, 1, 'only the valid line after oversized newline must execute');
  assertEqual(executed.some(e => e.includes('click')), false, 'smuggled click suffix inside oversized line must never execute');
  assertEqual(executed.includes('wait:wait 15'), true, 'subsequent valid line must execute normally');
});

h.test('RC-NEW-06/07: crash-loop triggers exponential backoff + circuit breaker and LaunchAgent/socket guards block traversal & symlinks', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const isoRoot = mkdtempSync(join(tmpdir(), 'klaus-hk-hardening-'));
  const stateDir = join(isoRoot, 'state');
  const socketPath = join(isoRoot, 'hk.sock');
  const tokenFile = join(stateDir, 'hotkey-daemon.token');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  // RC-NEW-07: path traversal & symlink targeting ~/Library/LaunchAgents must be rejected
  const realLa = join(homedir(), 'Library', 'LaunchAgents');
  const traversalDir = join(realLa, '..', 'LaunchAgents');
  const symlinkToReal = join(isoRoot, 'la-link');
  if (existsSync(realLa)) {
    symlinkSync(realLa, symlinkToReal);
  }
  for (const badDir of [realLa, traversalDir, ...(existsSync(symlinkToReal) ? [symlinkToReal] : [])]) {
    let installBlocked = false;
    try {
      installHotkeyDaemonLaunchAgent({
        helperExecutable: HELPER_PATH,
        socketPath,
        tokenFilePath: tokenFile,
        stateDir,
        launchAgentsDir: badDir,
      });
    } catch {
      installBlocked = true;
    }
    assertEqual(installBlocked, true, `installHotkeyDaemonLaunchAgent must block ${badDir}`);

    let uninstallBlocked = false;
    try {
      uninstallHotkeyDaemonLaunchAgent({ launchAgentsDir: badDir });
    } catch {
      uninstallBlocked = true;
    }
    assertEqual(uninstallBlocked, true, `uninstallHotkeyDaemonLaunchAgent must block ${badDir}`);
  }

  // RC-NEW-07: real helper refuses to unlink a symlink placed at --socket
  const victimFile = join(isoRoot, 'victim.txt');
  writeFileSync(victimFile, 'keep-me', 'utf8');
  const symlinkSock = join(isoRoot, 'evil.sock');
  symlinkSync(victimFile, symlinkSock);
  writeFileSync(tokenFile, 'deadbeef\n', { mode: 0o600 });
  const symlinkRun = spawnSync(
    HELPER_PATH,
    ['--hotkey-daemon', '--socket', symlinkSock, '--token-file', tokenFile, '--state-dir', stateDir],
    { encoding: 'utf8', timeout: 5000 },
  );
  assert(symlinkRun.status !== 0, 'helper must refuse to start when --socket is a symlink');
  assertEqual(existsSync(victimFile), true, 'symlink target file must remain untouched');

  // RC-NEW-06: repeated SIGKILL triggers exponential backoff and trips circuit breaker
  const recoveryBackoffs: number[] = [];
  let breakerTripped: { restartCount: number; windowRestarts: number; reason: string } | null = null;
  const pidsSeen: number[] = [];

  const supervisor = new HotkeyDaemonSupervisor({
    helperExecutable: HELPER_PATH,
    stateDir,
    socketPath,
    hotkey: 'Alt+Space',
    autoRestart: true,
    heartbeatIntervalMs: 5000,
    backoffScheduleMs: [80, 160, 320],
    restartWindowMs: 30_000,
    maxRestartsInWindow: 3,
    onRecoveredFromCrash: info => {
      recoveryBackoffs.push(info.backoffMs);
      if (info.newPid) pidsSeen.push(info.newPid);
    },
    onCircuitBreakerTripped: info => {
      breakerTripped = info;
    },
  });

  try {
    const first = await supervisor.start();
    pidsSeen.push(first.pid);
    for (let killRound = 0; killRound < 4; killRound++) {
      const currentPid = supervisor.status().pid;
      if (currentPid && isProcessAlive(currentPid)) {
        process.kill(currentPid, 'SIGKILL');
      }
      const targetRestarts = Math.min(killRound + 1, 3);
      const deadline = Date.now() + 5000;
      while (
        (killRound < 3 ? recoveryBackoffs.length < targetRestarts : breakerTripped === null)
        && Date.now() < deadline
      ) {
        await sleep(30);
      }
    }
    assertEqual(recoveryBackoffs.length, 3, `expected 3 exponential-backoff restarts before circuit open, got ${recoveryBackoffs.length}`);
    assertEqual(recoveryBackoffs[0], 80, 'first backoff must be 80 ms');
    assertEqual(recoveryBackoffs[1], 160, 'second backoff must be 160 ms');
    assertEqual(recoveryBackoffs[2], 320, 'third backoff must be 320 ms');
    assert(breakerTripped !== null, '4th crash within window must trip circuit breaker');
    const tripped = breakerTripped as { restartCount: number; windowRestarts: number; reason: string };
    assertEqual(tripped.reason, 'crash_loop_circuit_open', 'circuit breaker reason must be crash_loop_circuit_open');
    const st = supervisor.status();
    assertEqual(st.circuitBreakerTripped, true, 'status must report circuitBreakerTripped=true');
    assertEqual(st.running, false, 'status must report running=false when circuit is open');
  } finally {
    await supervisor.stop().catch(() => {});
    for (const pid of pidsSeen) {
      if (pid > 0 && isProcessAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
    }
    rmSync(isoRoot, { recursive: true, force: true });
  }
});

void h.finish(join(__dirname, 'companion-batch-c-results.json'), 'companion-batch-c').then(code => {
  process.exitCode = code;
});
